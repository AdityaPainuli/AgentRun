package app.agentrun

import ai.mobilerun.stream.android.DeviceStreamSession
import ai.mobilerun.stream.android.DeviceStreamView
import ai.mobilerun.stream.android.StreamConfig
import ai.mobilerun.stream.android.SystemKey
import ai.mobilerun.stream.core.StreamCredentials
import ai.mobilerun.stream.core.StreamCredentialsProvider
import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** Live, touchable view of the cloud phone. Wakes it on open; stops it on close unless a task is running. */
class LiveActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var session: DeviceStreamSession? = null
    private val prefs by lazy { getSharedPreferences("agentrun", Context.MODE_PRIVATE) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val key = SecurePrefs(this).get("mobilerun_key")
        val id = prefs.getString("device_id", null)
        if (key == null || id == null) { finish(); return }
        val client = Mobilerun(key)
        prefs.edit().putBoolean("live_open", true).apply()

        val status = TextView(this).apply { text = "Waking your cloud phone (about 30 s)…"; setTextColor(Color.WHITE); setPadding(24, 16, 24, 16) }
        val view = DeviceStreamView(this, null, 0).apply { hasControl = true }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            listOf("Back" to SystemKey.Back, "Home" to SystemKey.Home, "Apps" to SystemKey.Recent).forEach { (t, k) ->
                addView(Button(context).apply { text = t; isAllCaps = false; setOnClickListener { view.sendSystemKey(k) } }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            }
            addView(Button(context).apply { text = "Keyboard"; isAllCaps = false; setOnClickListener { view.showKeyboard() } }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            addView(Button(context).apply { text = "Close"; isAllCaps = false; setOnClickListener { finish() } }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            addView(status)
            addView(view, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
            addView(bar)
        })

        scope.launch {
            try {
                withContext(Dispatchers.IO) { client.wake(id) }
            } catch (e: Exception) {
                status.text = "Couldn't wake the phone: ${e.message}"
                return@launch
            }
            status.text = "Live. Tap and type on the phone below."
            val creds = StreamCredentialsProvider {
                // One fresh, short-lived key per connection; the SDK asks again when it reconnects.
                StreamCredentials("wss://api.mobilerun.ai/v1/devices/$id/stream", "") {
                    withContext(Dispatchers.IO) { client.streamKey(id) }
                }
            }
            session = DeviceStreamSession(this@LiveActivity, creds, scope, StreamConfig()).also {
                view.attach(it)
                it.start()
            }
        }
    }

    override fun onDestroy() {
        session?.close()
        scope.cancel()
        prefs.edit().putBoolean("live_open", false).apply()
        if (!TaskService.isRunning(this)) {
            val key = SecurePrefs(this).get("mobilerun_key")
            val id = prefs.getString("device_id", null)
            if (key != null && id != null) Thread { runCatching { Mobilerun(key).stop(id) } }.start()
        }
        super.onDestroy()
    }
}
