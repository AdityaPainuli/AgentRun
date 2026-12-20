package app.agentrun

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class MobilerunException(val status: Int, val code: String, message: String) : Exception(message)

/**
 * Direct client for the Mobilerun Cloud API, using the tester's own key (beta only).
 * Blocking calls: run them off the main thread.
 */
class Mobilerun(private val apiKey: String) {
    private val base = "https://api.mobilerun.ai/v1"

    private fun call(method: String, path: String, body: JSONObject? = null, headers: Map<String, String> = emptyMap()): String {
        val conn = URL(base + path).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 20_000
        conn.readTimeout = 60_000
        conn.setRequestProperty("Authorization", "Bearer $apiKey")
        headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        conn.disconnect()
        if (code !in 200..299) {
            val j = runCatching { JSONObject(text) }.getOrNull()
            val errCode = j?.optString("code")?.takeIf { it.isNotEmpty() } ?: "http_$code"
            val msg = j?.optString("detail")?.takeIf { it.isNotEmpty() } ?: j?.optString("message")?.takeIf { it.isNotEmpty() } ?: "Request failed ($code)"
            throw MobilerunException(code, errCode, msg)
        }
        return text
    }

    data class Device(val id: String, val name: String, val state: String, val type: String)

    private fun device(j: JSONObject) = Device(j.optString("id"), j.optString("name"), j.optString("state"), j.optString("type"))

    /** Also the key check: a bad key fails here with 401. */
    fun cloudPhones(): List<Device> {
        val items = JSONObject(call("GET", "/devices?type=android_cloud_phone&state=creating,assigned,ready,stopped,stopping,rebooting,migrating")).optJSONArray("items") ?: JSONArray()
        return (0 until items.length()).map { device(items.getJSONObject(it)) }
    }

    fun getDevice(id: String) = device(JSONObject(call("GET", "/devices/$id")))

    fun createCloudPhone(name: String, idempotencyKey: String) = device(JSONObject(call(
        "POST", "/devices?deviceType=android_cloud_phone&billing=minute",
        JSONObject().put("name", name).put("timezone", "Asia/Kolkata"),
        mapOf("Idempotency-Key" to idempotencyKey),
    )))

    fun stop(id: String) { call("POST", "/devices/$id/stop") }
    fun resume(id: String) { call("POST", "/devices/$id/resume") }
    fun setIdleTimeout(id: String, minutes: Int) { call("PUT", "/devices/$id/idle-timeout", JSONObject().put("minutes", minutes)) }
    fun setLocation(id: String, lat: Double, lng: Double) { call("POST", "/devices/$id/location", JSONObject().put("latitude", lat).put("longitude", lng)) }

    fun runTask(req: JSONObject, idempotencyKey: String): String =
        JSONObject(call("POST", "/tasks", req, mapOf("Idempotency-Key" to idempotencyKey))).getString("id")

    fun taskStatus(taskId: String) = JSONObject(call("GET", "/tasks/$taskId/status"))

    fun packages(id: String): List<String> = JSONArray(call("GET", "/devices/$id/packages")).let { a -> (0 until a.length()).map { a.getString(it) } }
    fun uiState(id: String) = JSONObject(call("GET", "/devices/$id/ui-state?filter=false"))
    fun openDeepLink(id: String, link: String, pkg: String) { call("POST", "/devices/$id/apps/open-deep-link", JSONObject().put("deepLink", link).put("packageName", pkg)) }
    /** Single-use stream key for one live-view connection. Native app: no allowedOrigins. */
    fun streamKey(id: String): String =
        JSONObject(call("POST", "/identity/stream-keys", JSONObject().put("deviceId", id).put("ttlSeconds", 120))).getString("key")

    fun tap(id: String, x: Int, y: Int) { call("POST", "/devices/$id/tap", JSONObject().put("x", x).put("y", y)) }
    fun cancelTask(taskId: String) { call("POST", "/tasks/$taskId/cancel") }

    /** Polls until the phone reaches [want]. Reading state is not activity, so this never keeps a phone awake. */
    fun waitFor(id: String, want: String, timeoutMs: Long = 120_000) {
        val end = System.currentTimeMillis() + timeoutMs
        var last = ""
        while (System.currentTimeMillis() < end) {
            last = getDevice(id).state
            if (last == want) return
            if (last == "terminated") throw MobilerunException(410, "DEVICE_TERMINATED", "The cloud phone was removed.")
            Thread.sleep(1000)
        }
        throw MobilerunException(504, "DEVICE_WAIT_TIMEOUT", "The phone didn't become $want in time (last: $last).")
    }

    /** Wakes the phone if needed. Returns milliseconds spent waking (0 if it was already awake). */
    fun wake(id: String): Long {
        val t0 = System.currentTimeMillis()
        when (getDevice(id).state) {
            "ready" -> return 0
            "stopping" -> { waitFor(id, "stopped"); resume(id) }
            "stopped" -> resume(id)
        }
        waitFor(id, "ready")
        return System.currentTimeMillis() - t0
    }
}
