package app.agentrun

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class DotException(val status: Int, val code: String, message: String) : Exception(message)

// Mirrors backend/src/contracts.ts. Only the fields the app reads.

data class DotStep(val id: String, val skill: String, val title: String, val detail: String?, val risk: String, val status: String)
data class DotOption(val id: String, val label: String, val detail: String?)
data class DotQuestion(val id: String, val prompt: String, val options: List<DotOption>, val allowFreeText: Boolean, val expiresAt: Long)
data class DotConfirm(val actionId: String, val toName: String, val toPhone: String, val message: String, val summary: String, val expiresAt: Long)
data class DotProposal(val id: String, val title: String, val detail: String?)

data class DotTurn(
    val id: String,
    val status: String,
    val say: String,
    val steps: List<DotStep>,
    val question: DotQuestion?,
    val confirm: DotConfirm?,
    val remember: DotProposal?,
    val resultSummary: String?,
    val errorCode: String?,
    val errorMessage: String?,
    val updatedAt: Long,
) {
    val working get() = status == "planning" || status == "running"
    val waiting get() = status == "needs_input" || status == "needs_confirm"
    val finished get() = status == "done" || status == "failed" || status == "cancelled"

    /** Changes whenever something the user would see or act on changes. */
    val key get() = "$id|$status|${question?.id}|${confirm?.actionId}|$updatedAt"

    companion object {
        private fun JSONObject.str(k: String) = if (isNull(k)) null else optString(k).takeIf { it.isNotEmpty() }
        private fun <T> JSONArray?.items(f: (JSONObject) -> T): List<T> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it)?.let(f) }

        fun parse(j: JSONObject): DotTurn = DotTurn(
            id = j.getString("id"),
            status = j.optString("status"),
            say = j.optString("say"),
            steps = j.optJSONArray("steps").items { DotStep(it.optString("id"), it.optString("skill"), it.optString("title"), it.str("detail"), it.optString("risk"), it.optString("status")) },
            question = j.optJSONObject("question")?.let { q ->
                DotQuestion(q.optString("id"), q.optString("prompt"), q.optJSONArray("options").items { DotOption(it.optString("id"), it.optString("label"), it.str("detail")) },
                    q.optBoolean("allowFreeText"), q.optLong("expiresAt"))
            },
            confirm = j.optJSONObject("confirm")?.let { c ->
                val to = c.optJSONObject("to") ?: JSONObject()
                DotConfirm(c.optString("actionId"), to.optString("name"), to.optString("phone"), c.optString("message"), c.optString("summary"), c.optLong("expiresAt"))
            },
            remember = j.optJSONObject("remember")?.let { DotProposal(it.optString("id"), it.optString("title"), it.str("detail")) },
            resultSummary = j.optJSONObject("result")?.str("summary"),
            errorCode = j.optJSONObject("error")?.str("code"),
            errorMessage = j.optJSONObject("error")?.str("message"),
            updatedAt = j.optLong("updatedAt"),
        )
    }
}

/**
 * Client for the Dot backend (backend/src/contracts.ts). Blocking calls: run them off the main thread.
 */
class DotApi(private val baseUrl: String, private val token: String?) {

    private fun call(method: String, path: String, body: JSONObject? = null): JSONObject {
        val conn = URL(baseUrl.trimEnd('/') + path).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
        }
        try {
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                val err = runCatching { JSONObject(text).optJSONObject("error") }.getOrNull()
                throw DotException(code, err?.optString("code")?.takeIf { it.isNotEmpty() } ?: "http_$code",
                    err?.optString("message")?.takeIf { it.isNotEmpty() } ?: "Request failed ($code)")
            }
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }

    private fun turn(method: String, path: String, body: JSONObject? = null) = DotTurn.parse(call(method, path, body))

    fun signIn(inviteCode: String): String = call("POST", "/v1/auth", JSONObject().put("inviteCode", inviteCode)).getString("token")

    fun createTurn(requestId: String, text: String, source: String, latitude: Double? = null, longitude: Double? = null): DotTurn {
        val b = JSONObject().put("requestId", requestId).put("text", text).put("source", source)
        if (latitude != null && longitude != null) b.put("location", JSONObject().put("latitude", latitude).put("longitude", longitude))
        return turn("POST", "/v1/turns", b)
    }

    fun getTurn(id: String) = turn("GET", "/v1/turns/$id")

    fun activeTurns(): List<DotTurn> {
        val a = call("GET", "/v1/turns?active=1").optJSONArray("turns") ?: JSONArray()
        return (0 until a.length()).map { DotTurn.parse(a.getJSONObject(it)) }
    }

    fun answer(id: String, questionId: String, optionId: String? = null, text: String? = null): DotTurn {
        val b = JSONObject().put("questionId", questionId)
        optionId?.let { b.put("optionId", it) }
        text?.let { b.put("text", it) }
        return turn("POST", "/v1/turns/$id/answer", b)
    }

    /** [send] false cancels the action. Only call with true after an explicit user yes. */
    fun confirm(id: String, actionId: String, send: Boolean) =
        turn("POST", "/v1/turns/$id/confirm", JSONObject().put("actionId", actionId).put("decision", if (send) "send" else "cancel"))

    fun cancel(id: String) = turn("POST", "/v1/turns/$id/cancel")

    fun remember(id: String, proposalId: String, accept: Boolean) =
        turn("POST", "/v1/turns/$id/remember", JSONObject().put("proposalId", proposalId).put("accept", accept))

    companion object {
        const val PREF_URL = "dot_url"
        const val SECURE_TOKEN = "dot_token"

        /** Null when not signed in to the Dot backend. */
        fun from(ctx: Context): DotApi? {
            val url = ctx.getSharedPreferences("agentrun", Context.MODE_PRIVATE).getString(PREF_URL, null) ?: return null
            val token = SecurePrefs(ctx).get(SECURE_TOKEN) ?: return null
            return DotApi(url, token)
        }

        fun errorText(e: Throwable): String = when (e) {
            is DotException -> if (e.status == 401) "Sign in to Dot again in the app." else e.message ?: e.code
            is java.io.IOException -> "Can't reach Dot. Check your connection."
            else -> e.message ?: e.javaClass.simpleName
        }
    }
}
