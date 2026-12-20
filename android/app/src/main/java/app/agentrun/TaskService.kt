package app.agentrun

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent as AndroidIntent
import android.content.pm.ServiceInfo
import android.os.IBinder
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Runs one errand or WhatsApp send in the background, so it keeps going when the app is closed,
 * and posts a notification with the result. Progress and the last result live in prefs ("task").
 */
class TaskService : Service() {
    private val io = Executors.newSingleThreadExecutor()
    private val prefs by lazy { getSharedPreferences("agentrun", Context.MODE_PRIVATE) }

    override fun onBind(intent: AndroidIntent?): IBinder? = null

    override fun onStartCommand(intent: AndroidIntent?, flags: Int, startId: Int): Int {
        if (intent == null || isRunning(this)) { stopSelfResult(startId); return START_NOT_STICKY }
        channels(this)
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "Task"
        startForeground(ONGOING_ID, ongoing(title, "Waking your cloud phone…"), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        save(JSONObject().put("state", "running").put("title", title).put("status", "Waking your cloud phone (about 30 s)…"))
        io.execute {
            val (say, output) = try { work(intent, title) } catch (e: Exception) { "Something went wrong: ${e.message}" to null }
            save(JSONObject().put("state", "done").put("title", title).put("status", say).put("output", output ?: JSONObject.NULL).put("at", System.currentTimeMillis()))
            notifyDone(title, say)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() { io.shutdownNow(); super.onDestroy() }

    private fun progress(title: String, msg: String) {
        save(task(this).put("status", msg))
        getSystemService(NotificationManager::class.java).notify(ONGOING_ID, ongoing(title, msg))
    }

    private fun work(intent: AndroidIntent, title: String): Pair<String, JSONObject?> {
        val key = SecurePrefs(this).get("mobilerun_key") ?: return "Your Mobilerun key is missing. Open the app to add it." to null
        val id = prefs.getString("device_id", null) ?: return "No cloud phone chosen. Open the app to pick one." to null
        val c = Mobilerun(key)
        var taskId: String? = null
        try {
            c.wake(id)
            if (intent.hasExtra(EXTRA_LAT)) runCatching { c.setLocation(id, intent.getDoubleExtra(EXTRA_LAT, 0.0), intent.getDoubleExtra(EXTRA_LNG, 0.0)) }
            return when (intent.action) {
                ACTION_WHATSAPP -> {
                    progress(title, "Sending…")
                    val r = WhatsApp.send(c, id, Contact(intent.getStringExtra(EXTRA_NAME)!!, intent.getStringExtra(EXTRA_PHONE)!!), intent.getStringExtra(EXTRA_TEXT)!!)
                    r.say to JSONObject().put("whatsapp", r.status)
                }
                else -> {
                    val kind = ErrandKind.valueOf(intent.getStringExtra(EXTRA_KIND)!!)
                    progress(title, "Working on it…")
                    taskId = c.runTask(Errands.taskBody(id, kind, intent.getStringExtra(EXTRA_QUERY)!!, intent.getStringExtra(EXTRA_CITY)), "agentrun-beta-${UUID.randomUUID()}")
                    val deadline = System.currentTimeMillis() + 11 * 60_000
                    var st = JSONObject().put("status", "queued")
                    while (st.optString("status") !in setOf("completed", "failed", "cancelled") && System.currentTimeMillis() < deadline) {
                        Thread.sleep(5000)
                        st = c.taskStatus(taskId)
                        progress(title, "Working on it… step ${st.optInt("steps")}")
                    }
                    val s = st.optString("status")
                    when {
                        s == "completed" && st.opt("succeeded") != false -> {
                            val out = st.optJSONObject("output")
                            (out?.optString("summary")?.takeIf { it.isNotEmpty() } ?: st.optString("message", "Done.")) to out
                        }
                        s in setOf("failed", "cancelled") -> "The errand didn't finish: ${st.optString("message", s)}" to null
                        else -> { runCatching { c.cancelTask(taskId!!) }; "The errand took too long and was stopped." to null }
                    }
                }
            }
        } catch (e: Exception) {
            taskId?.let { t -> runCatching { c.cancelTask(t) } }
            val msg = if (e is MobilerunException) "${e.message} (${e.code})" else e.message ?: e.javaClass.simpleName
            return (if (intent.action == ACTION_WHATSAPP) "Couldn't reach your cloud phone: $msg. Nothing was sent." else "Couldn't run the errand: $msg") to null
        } finally {
            // Leave the phone on while someone is watching it live; otherwise stop it to save minutes.
            if (!prefs.getBoolean("live_open", false)) runCatching { c.stop(id) }
        }
    }

    private fun save(t: JSONObject) = prefs.edit().putString("task", t.toString()).apply()

    private fun openApp() = PendingIntent.getActivity(this, 0, AndroidIntent(this, MainActivity::class.java).addFlags(AndroidIntent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)

    private fun ongoing(title: String, text: String): Notification = Notification.Builder(this, CH_ONGOING)
        .setSmallIcon(android.R.drawable.stat_notify_sync).setContentTitle(title).setContentText(text)
        .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(openApp()).build()

    private fun notifyDone(title: String, say: String) {
        val n = Notification.Builder(this, CH_DONE)
            .setSmallIcon(android.R.drawable.stat_notify_more).setContentTitle("$title: done").setContentText(say)
            .setStyle(Notification.BigTextStyle().bigText(say)).setAutoCancel(true).setContentIntent(openApp()).build()
        runCatching { getSystemService(NotificationManager::class.java).notify(DONE_ID, n) }
    }

    companion object {
        const val ACTION_ERRAND = "app.agentrun.ERRAND"
        const val ACTION_WHATSAPP = "app.agentrun.WHATSAPP"
        const val EXTRA_TITLE = "title"; const val EXTRA_KIND = "kind"; const val EXTRA_QUERY = "query"; const val EXTRA_CITY = "city"
        const val EXTRA_LAT = "lat"; const val EXTRA_LNG = "lng"
        const val EXTRA_NAME = "name"; const val EXTRA_PHONE = "phone"; const val EXTRA_TEXT = "text"
        private const val CH_ONGOING = "task_running"
        private const val CH_DONE = "task_done"
        private const val ONGOING_ID = 1
        private const val DONE_ID = 2

        fun task(ctx: Context): JSONObject = runCatching { JSONObject(ctx.getSharedPreferences("agentrun", Context.MODE_PRIVATE).getString("task", "{}")!!) }.getOrDefault(JSONObject())
        fun isRunning(ctx: Context) = task(ctx).optString("state") == "running"

        fun channels(ctx: Context) {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(CH_ONGOING, "Running tasks", NotificationManager.IMPORTANCE_LOW))
            nm.createNotificationChannel(NotificationChannel(CH_DONE, "Task results", NotificationManager.IMPORTANCE_HIGH))
        }

        fun start(ctx: Context, intent: AndroidIntent) = ctx.startForegroundService(intent.setClass(ctx, TaskService::class.java))
    }
}
