package app.agentrun

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/** The turn the app is following right now, shared by the voice panel and the background service. */
object DotLive {
    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArrayList<(DotTurn) -> Unit>()

    @Volatile var turn: DotTurn? = null
        private set

    /** True while the voice panel is on screen; the service then leaves questions to the panel. */
    @Volatile var panelOpen = false

    fun publish(t: DotTurn) {
        val cur = turn
        if (cur != null && cur.id == t.id && t.updatedAt < cur.updatedAt) return
        turn = t
        main.post { listeners.forEach { it(t) } }
    }

    fun listen(l: (DotTurn) -> Unit) { listeners += l }
    fun unlisten(l: (DotTurn) -> Unit) { listeners -= l }
}

/**
 * Follows one Dot turn in the background (polling the backend every 1.5 s) so it keeps going when the
 * voice panel is closed. While the panel is closed it posts notifications: progress, questions with answer
 * actions, the send confirmation, and the result. Sending from a notification needs the device unlocked.
 */
class DotTurnService : Service() {
    private val io = Executors.newSingleThreadExecutor()
    private val nm by lazy { getSystemService(NotificationManager::class.java) }
    @Volatile private var turnId: String? = null
    @Volatile private var loop: Thread? = null
    private var notifiedKey: String? = null
    private var lastOngoing: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        channels(this)
        startForeground(ONGOING_ID, ongoing(DotLive.turn?.takeIf { it.id == turnId }?.say ?: "Working on it…"), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        val id = intent?.getStringExtra(EXTRA_TURN)
        val api = DotApi.from(this)
        if (intent == null || id == null || api == null) {
            if (turnId == null) { stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() }
            return START_NOT_STICKY
        }
        watch(id, api)
        when (intent.action) {
            ACTION_ANSWER -> {
                val typed = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(KEY_TEXT)?.toString()?.trim()?.takeIf { it.isNotEmpty() }
                val qid = intent.getStringExtra(EXTRA_QUESTION) ?: return START_NOT_STICKY
                val opt = intent.getStringExtra(EXTRA_OPTION)
                if (opt == null && typed == null) return START_NOT_STICKY
                nm.cancel(ASK_ID)
                showOngoing("Got it. Working on it…")
                act { it.answer(id, qid, optionId = opt, text = if (opt == null) typed else null) }
            }
            ACTION_CONFIRM -> {
                val actionId = intent.getStringExtra(EXTRA_ACTION_ID) ?: return START_NOT_STICKY
                val send = intent.getBooleanExtra(EXTRA_SEND, false)
                // Belt and braces: the Send action is built to require unlock, but never send from a locked device.
                if (send && getSystemService(KeyguardManager::class.java).isDeviceLocked) {
                    notifiedKey = null
                    return START_NOT_STICKY
                }
                nm.cancel(ASK_ID)
                showOngoing(if (send) "Sending…" else "Cancelling…")
                act { it.confirm(id, actionId, send) }
            }
            ACTION_CANCEL -> act { it.cancel(id) }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() { turnId = null; io.shutdownNow(); super.onDestroy() }

    private fun watch(id: String, api: DotApi) {
        if (turnId != id) { turnId = id; notifiedKey = null }
        if (loop?.isAlive == true) return
        loop = Thread { poll(api) }.also { it.start() }
    }

    private fun poll(api: DotApi) {
        var failures = 0
        val deadline = System.currentTimeMillis() + 30 * 60_000
        while (true) {
            val id = turnId ?: break
            var wait = 1500L
            try {
                val t = api.getTurn(id)
                failures = 0
                DotLive.publish(t)
                render(DotLive.turn?.takeIf { it.id == t.id } ?: t)
                if (t.finished) break
                if (t.waiting) wait = 3000
            } catch (e: DotException) {
                if (e.status == 401 || e.status == 404) { notifyResult("Dot stopped", DotApi.errorText(e)); break }
                if (++failures >= 20) { notifyResult("Lost touch with Dot", "Open the app to check on your request."); break }
            } catch (e: Exception) {
                if (++failures >= 20) { notifyResult("Lost touch with Dot", "Open the app to check on your request."); break }
                wait = 3000
            }
            if (System.currentTimeMillis() > deadline) break
            try { Thread.sleep(wait) } catch (_: InterruptedException) { break }
        }
        turnId = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun act(f: (DotApi) -> DotTurn) = io.execute {
        val api = DotApi.from(this) ?: return@execute
        try {
            val t = f(api)
            DotLive.publish(t)
            render(DotLive.turn?.takeIf { it.id == t.id } ?: t)
        } catch (e: Exception) {
            notifiedKey = null
            notifyResult("Dot couldn't do that", DotApi.errorText(e))
        }
    }

    @Synchronized
    private fun render(t: DotTurn) {
        if (DotLive.panelOpen) {
            nm.cancel(ASK_ID)
            notifiedKey = null
            showOngoing(t.say.ifEmpty { "Working on it…" })
            return
        }
        if (t.errorCode == "needs_unlock") {
            if (notifiedKey != t.key) { notifiedKey = t.key; nm.notify(ASK_ID, unlockNotice(t)) }
            return
        }
        when {
            t.working -> showOngoing(t.say.ifEmpty { "Working on it…" })
            t.status == "needs_input" && t.question != null -> if (notifiedKey != t.key) { notifiedKey = t.key; showOngoing("Waiting for your answer"); nm.notify(ASK_ID, questionNotice(t, t.question)) }
            t.status == "needs_confirm" && t.confirm != null -> if (notifiedKey != t.key) { notifiedKey = t.key; showOngoing("Waiting for your OK"); nm.notify(ASK_ID, confirmNotice(t, t.confirm)) }
            t.finished -> if (notifiedKey != t.key) {
                notifiedKey = t.key
                nm.cancel(ASK_ID)
                val text = t.resultSummary ?: t.errorMessage ?: t.say
                notifyResult(when (t.status) { "done" -> "Dot: done"; "cancelled" -> "Dot: cancelled"; else -> "Dot couldn't finish" }, text)
            }
        }
    }

    // ---------- notifications ----------

    private fun panel(turnId: String, req: Int): PendingIntent = PendingIntent.getActivity(this, req,
        Intent(this, VoicePanelActivity::class.java).putExtra(VoicePanelActivity.EXTRA_TURN, turnId).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun self(action: String, req: Int, mutable: Boolean = false, extras: Intent.() -> Unit): PendingIntent = PendingIntent.getForegroundService(this, req,
        Intent(this, DotTurnService::class.java).setAction(action).apply(extras),
        (if (mutable) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE) or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun base(channel: String, title: String, text: String) = Notification.Builder(this, channel)
        .setSmallIcon(R.drawable.ic_dot).setColor(ACCENT).setContentTitle(title).setContentText(text)
        .setVisibility(Notification.VISIBILITY_PRIVATE)

    /** What the lock screen shows when the user hides sensitive content: no names, no message text. */
    private fun public(channel: String, text: String) = Notification.Builder(this, channel)
        .setSmallIcon(R.drawable.ic_dot).setColor(ACCENT).setContentTitle("Dot").setContentText(text).build()

    private fun ongoing(text: String): Notification = base(CH_PROGRESS, "Dot", text)
        .setPublicVersion(public(CH_PROGRESS, "Working on your request"))
        .setOngoing(true).setOnlyAlertOnce(true)
        .apply { turnId?.let { setContentIntent(panel(it, 10)) } }
        .build()

    private fun showOngoing(text: String) {
        if (text == lastOngoing) return
        lastOngoing = text
        nm.notify(ONGOING_ID, ongoing(text))
    }

    private fun questionNotice(t: DotTurn, q: DotQuestion): Notification {
        val b = base(CH_ASK, q.prompt, q.options.joinToString(" · ") { it.label }.ifEmpty { t.say })
            .setPublicVersion(public(CH_ASK, "Dot needs an answer"))
            .setCategory(Notification.CATEGORY_MESSAGE).setAutoCancel(true)
            .setContentIntent(panel(t.id, 11))
        val actions = mutableListOf<Notification.Action>()
        q.options.take(2).forEachIndexed { i, o ->
            actions += Notification.Action.Builder(null, o.label, self(ACTION_ANSWER, 20 + i) {
                putExtra(EXTRA_TURN, t.id).putExtra(EXTRA_QUESTION, q.id).putExtra(EXTRA_OPTION, o.id)
            }).build()
        }
        if (q.allowFreeText) {
            val input = RemoteInput.Builder(KEY_TEXT).setLabel("Type a name").build()
            actions += Notification.Action.Builder(null, "Type a name", self(ACTION_ANSWER, 22, mutable = true) {
                putExtra(EXTRA_TURN, t.id).putExtra(EXTRA_QUESTION, q.id)
            }).addRemoteInput(input).build()
        }
        // Android shows at most three actions; tapping the notification itself also opens the voice panel.
        if (actions.size < 3) actions += Notification.Action.Builder(null, "Answer by voice", panel(t.id, 23)).build()
        actions.forEach { b.addAction(it) }
        return b.build()
    }

    private fun confirmNotice(t: DotTurn, c: DotConfirm): Notification {
        val b = base(CH_ASK, "Send to ${c.toName}?", "“${c.message}”")
            .setStyle(Notification.BigTextStyle().bigText("WhatsApp to ${c.toName}\n“${c.message}”"))
            .setPublicVersion(public(CH_ASK, "A message is ready to send. Unlock to review."))
            .setCategory(Notification.CATEGORY_MESSAGE).setAutoCancel(true)
            .setContentIntent(panel(t.id, 12))
        val send = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            Notification.Action.Builder(null, "Send", self(ACTION_CONFIRM, 30) {
                putExtra(EXTRA_TURN, t.id).putExtra(EXTRA_ACTION_ID, c.actionId).putExtra(EXTRA_SEND, true)
            }).setAuthenticationRequired(true).build()
        } else {
            // No way to require unlock for an action before Android 12: confirm in the panel instead.
            Notification.Action.Builder(null, "Send", panel(t.id, 31)).build()
        }
        b.addAction(Notification.Action.Builder(null, "Cancel", self(ACTION_CONFIRM, 32) {
            putExtra(EXTRA_TURN, t.id).putExtra(EXTRA_ACTION_ID, c.actionId).putExtra(EXTRA_SEND, false)
        }).build())
        b.addAction(send)
        b.addAction(Notification.Action.Builder(null, "Confirm by voice", panel(t.id, 33)).build())
        return b.build()
    }

    private fun unlockNotice(t: DotTurn): Notification = base(CH_ASK, "Unlock to continue", "This step needs your phone unlocked.")
        .setPublicVersion(public(CH_ASK, "Unlock to continue"))
        .setAutoCancel(true).setContentIntent(panel(t.id, 13)).build()

    private fun notifyResult(title: String, text: String) {
        if (DotLive.panelOpen) return
        val n = base(CH_ASK, title, text).setStyle(Notification.BigTextStyle().bigText(text))
            .setPublicVersion(public(CH_ASK, "Dot finished a request"))
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(this, 14, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
            .build()
        runCatching { nm.notify(DONE_ID, n) }
    }

    companion object {
        const val ACTION_WATCH = "app.agentrun.dot.WATCH"
        const val ACTION_ANSWER = "app.agentrun.dot.ANSWER"
        const val ACTION_CONFIRM = "app.agentrun.dot.CONFIRM"
        const val ACTION_CANCEL = "app.agentrun.dot.CANCEL"
        const val EXTRA_TURN = "turn"; const val EXTRA_QUESTION = "question"; const val EXTRA_OPTION = "option"
        const val EXTRA_ACTION_ID = "action_id"; const val EXTRA_SEND = "send"
        private const val KEY_TEXT = "dot_text"
        private const val CH_PROGRESS = "dot_progress"
        private const val CH_ASK = "dot_ask"
        private const val ONGOING_ID = 11
        private const val ASK_ID = 12
        private const val DONE_ID = 13
        private val ACCENT = Color.parseColor("#5B7CFF")

        fun channels(ctx: Context) {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(CH_PROGRESS, "Dot progress", NotificationManager.IMPORTANCE_LOW))
            nm.createNotificationChannel(NotificationChannel(CH_ASK, "Dot questions and results", NotificationManager.IMPORTANCE_HIGH).apply {
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            })
        }

        /** Call while an activity is visible: Android only lets a foreground app start this service. */
        fun watch(ctx: Context, turnId: String) = runCatching {
            ctx.startForegroundService(Intent(ctx, DotTurnService::class.java).setAction(ACTION_WATCH).putExtra(EXTRA_TURN, turnId))
        }.isSuccess
    }
}
