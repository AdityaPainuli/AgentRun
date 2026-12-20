package app.agentrun

import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors

/**
 * "Tell Dot" sheet. Opens over the lock screen without unlocking: listen, create a turn, follow it, answer
 * questions and confirm sends by voice or tap. Never sends on silence or timeout: only an explicit "send"
 * (tap or spoken) confirms, and on a locked phone only after the owner unlocks. Audio is never stored; the recognizer hands back text only.
 */
class VoicePanelActivity : Activity() {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val prefs by lazy { getSharedPreferences("agentrun", Context.MODE_PRIVATE) }
    private var api: DotApi? = null

    private lateinit var sheet: LinearLayout
    private var recognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var mode = Listen.NONE
    private var transcript: TextView? = null
    private var level: ProgressBar? = null
    private var hint: TextView? = null

    private var turnId: String? = null
    private var shownKey: String? = null
    private var spokenKey: String? = null
    private var closing = false

    private enum class Listen { NONE, REQUEST, ANSWER, CONFIRM }

    private val onTurn: (DotTurn) -> Unit = { t -> if (t.id == turnId) render(t) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)

        sheet = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isClickable = true
            setPadding(dp(22), dp(16), dp(22), dp(28))
            background = GradientDrawable().apply { setColor(PANEL); cornerRadii = FloatArray(8) { i -> if (i < 4) dp(24).toFloat() else 0f } }
        }
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(BG)
            setOnClickListener { if (turnId == null && mode == Listen.REQUEST) finish() }
            addView(ScrollView(context).apply { isFillViewport = false; addView(sheet) },
                FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        })

        tts = TextToSpeech(this) { st ->
            ttsReady = st == TextToSpeech.SUCCESS
            if (ttsReady) tts?.language = Locale("en", "IN")
        }
        tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String?) {}
            @Deprecated("Deprecated in Java") override fun onError(id: String?) {}
            override fun onDone(id: String?) {
                if (id == UTT_CONFIRM) main.post { val t = current(); if (t?.status == "needs_confirm") listen(Listen.CONFIRM) }
                if (id == UTT_QUESTION) main.post { val t = current(); if (t?.status == "needs_input") listen(Listen.ANSWER) }
            }
        })
        DotLive.listen(onTurn)
        start(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        start(intent)
    }

    override fun onStart() { super.onStart(); DotLive.panelOpen = true }

    override fun onStop() {
        DotLive.panelOpen = false
        stopListening()
        tts?.stop()
        super.onStop()
    }

    override fun onDestroy() {
        DotLive.unlisten(onTurn)
        main.removeCallbacksAndMessages(null)
        recognizer?.destroy()
        tts?.shutdown()
        io.shutdownNow()
        super.onDestroy()
    }

    private fun start(i: Intent) {
        api = DotApi.from(this)
        if (api == null) { message("Sign in to Dot first", "Open AgentRun and sign in with your invite code.", unlockToApp = true); return }
        val wanted = i.getStringExtra(EXTRA_TURN)
        val live = DotLive.turn
        when {
            wanted != null -> follow(wanted)
            live != null && !live.finished -> follow(live.id)
            else -> listeningView()
        }
    }

    private fun follow(id: String) {
        turnId = id
        shownKey = null
        DotTurnService.watch(this, id)
        val t = DotLive.turn?.takeIf { it.id == id }
        if (t != null) render(t) else {
            working("Checking…", emptyList())
            bg({ it.getTurn(id) }) { DotLive.publish(it); render(it) }
        }
    }

    private fun current() = DotLive.turn?.takeIf { it.id == turnId }

    // ---------- views ----------

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun clear() { sheet.removeAllViews(); transcript = null; level = null; hint = null }

    private fun grabber() = sheet.addView(View(this).apply {
        background = GradientDrawable().apply { setColor(Color.parseColor("#3A4256")); cornerRadius = dp(3).toFloat() }
    }, LinearLayout.LayoutParams(dp(40), dp(5)).apply { gravity = Gravity.CENTER_HORIZONTAL; bottomMargin = dp(14) })

    private fun label(t: String, size: Float = 15f, color: Int = MUTED, bold: Boolean = false, into: LinearLayout = sheet): TextView = TextView(this).apply {
        text = t; textSize = size; setTextColor(color); if (bold) setTypeface(typeface, Typeface.BOLD)
        setPadding(0, dp(4), 0, dp(4))
    }.also { into.addView(it) }

    private fun pill(t: String, primary: Boolean, into: LinearLayout = sheet, weight: Boolean = false, onClick: () -> Unit): Button = Button(this).apply {
        text = t; isAllCaps = false; textSize = 16f
        setTextColor(Color.WHITE)
        background = GradientDrawable().apply { setColor(if (primary) ACCENT else Color.parseColor("#2A3144")); cornerRadius = dp(26).toFloat() }
        setOnClickListener { onClick() }
    }.also {
        val lp = if (weight) LinearLayout.LayoutParams(0, dp(52), 1f) else LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52))
        lp.setMargins(if (weight) dp(4) else 0, dp(8), if (weight) dp(4) else 0, 0)
        into.addView(it, lp)
    }

    private fun row(): LinearLayout = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }.also { sheet.addView(it) }

    private fun field(hintText: String, onSubmit: (String) -> Unit): EditText = EditText(this).apply {
        hint = hintText; textSize = 16f; isSingleLine = true; setTextColor(Color.WHITE); setHintTextColor(MUTED)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        imeOptions = EditorInfo.IME_ACTION_SEND
        setOnEditorActionListener { v, _, _ -> v.text.toString().trim().takeIf { it.isNotEmpty() }?.let(onSubmit); true }
    }.also { sheet.addView(it, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) }) }

    private fun card(build: LinearLayout.() -> Unit) = sheet.addView(LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(16), dp(12), dp(16), dp(12))
        background = GradientDrawable().apply { setColor(Color.parseColor("#252B3B")); cornerRadius = dp(16).toFloat() }
        build()
    }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) })

    private fun micRow() {
        transcript = label("", 18f, Color.WHITE)
        level = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100; progress = 0
            progressTintList = android.content.res.ColorStateList.valueOf(ACCENT)
        }.also { sheet.addView(it, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(6)).apply { topMargin = dp(6) }) }
        hint = label("", 13f)
    }

    // ---------- 1. listening for the request ----------

    private fun listeningView() {
        turnId = null
        clear(); grabber()
        label("Listening…", 20f, Color.WHITE, bold = true)
        micRow()
        val typed = field("Or type it") { submitRequest(it) }
        val r = row()
        pill("Cancel", false, r, weight = true) { finish() }
        pill("Done talking", true, r, weight = true) {
            val t = typed.text.toString().trim()
            when {
                t.isNotEmpty() -> submitRequest(t)
                mode == Listen.REQUEST -> recognizer?.stopListening()
                else -> listen(Listen.REQUEST)
            }
        }
        listen(Listen.REQUEST)
    }

    private fun submitRequest(text: String) {
        stopListening()
        val a = api ?: return
        clear(); grabber()
        label("“$text”", 17f, Color.WHITE)
        label("Working on it…", 15f)
        val loc = location()
        bg({ a.createTurn(UUID.randomUUID().toString(), text, intent.getStringExtra(EXTRA_SOURCE) ?: "lock_screen", loc?.first, loc?.second) }) { t ->
            turnId = t.id
            DotLive.publish(t)
            DotTurnService.watch(this, t.id)
            render(t)
        }
    }

    // ---------- 2. following the turn ----------

    private fun render(t: DotTurn) {
        if (closing || t.key == shownKey) return
        shownKey = t.key
        if (t.errorCode == "needs_unlock") { message("Unlock to continue", t.errorMessage ?: "This step needs your phone unlocked.", unlock = true); return }
        when {
            t.working -> working(t.say.ifEmpty { "Working on it…" }, t.steps)
            t.status == "needs_input" && t.question != null -> question(t, t.question)
            t.status == "needs_confirm" && t.confirm != null -> confirm(t, t.confirm)
            t.status == "done" -> done(t)
            else -> message(if (t.status == "cancelled") "Cancelled" else "Couldn't finish", t.errorMessage ?: t.say.ifEmpty { "Nothing was sent." })
        }
    }

    private fun working(say: String, steps: List<DotStep>) {
        stopListening()
        clear(); grabber()
        label(say, 19f, Color.WHITE, bold = true)
        if (steps.isNotEmpty()) card {
            steps.forEach { s ->
                val mark = when (s.status) { "done" -> "✓"; "active" -> "●"; "failed" -> "✕"; "skipped" -> "–"; else -> "○" }
                label("$mark  ${s.title}", 15f, if (s.status == "active") Color.WHITE else MUTED, into = this)
            }
        }
        val r = row()
        pill("Stop", false, r, weight = true) { cancelTurn() }
        pill("Hide", false, r, weight = true) { finish() }
        label("You can close this. Dot keeps going and will notify you.", 13f)
    }

    private fun question(t: DotTurn, q: DotQuestion) {
        stopListening()
        clear(); grabber()
        label(q.prompt, 21f, Color.WHITE, bold = true)
        q.options.forEach { o ->
            pill(if (o.detail != null) "${o.label}  ·  ${o.detail}" else o.label, false) { answer(t, q, o.id, null) }
        }
        if (q.allowFreeText) {
            val f = field("Type a name") { answer(t, q, null, it) }
            pill("Answer", false) { f.text.toString().trim().takeIf { it.isNotEmpty() }?.let { answer(t, q, null, it) } }
        }
        micRow()
        val r = row()
        pill("Cancel", false, r, weight = true) { cancelTurn() }
        pill("Speak", true, r, weight = true) { listen(Listen.ANSWER) }
        speakOnce(t.key, q.prompt, UTT_QUESTION)
    }

    private fun confirm(t: DotTurn, c: DotConfirm) {
        stopListening()
        clear(); grabber()
        label("Send this?", 21f, Color.WHITE, bold = true)
        card {
            label("WhatsApp to ${c.toName}", 15f, Color.WHITE, bold = true, into = this)
            maskPhone(c.toPhone)?.let { label(it, 13f, into = this) }
            label("“${c.message}”", 17f, Color.WHITE, into = this)
        }
        micRow()
        hint?.text = if (getSystemService(KeyguardManager::class.java).isDeviceLocked) "Say “send” or “cancel”, or tap. Sending asks you to unlock." else "Say “send” or “cancel”, or tap."
        val r = row()
        pill("Cancel", false, r, weight = true) { decide(t, c, false) }
        pill("Send", true, r, weight = true) { decide(t, c, true) }
        speakOnce(t.key, c.summary, UTT_CONFIRM)
    }

    private fun done(t: DotTurn) {
        stopListening()
        clear(); grabber()
        label("✓  " + (t.resultSummary ?: t.say.ifEmpty { "Done" }), 20f, Color.WHITE, bold = true)
        val p = t.remember
        if (p == null) { closeSoon(2000); return }
        card {
            label("Remember this?", 13f, into = this)
            label(p.title, 16f, Color.WHITE, into = this)
        }
        val r = row()
        pill("Not now", false, r, weight = true) { remember(t, p, false) }
        pill("Remember", true, r, weight = true) { remember(t, p, true) }
        closeSoon(10_000)
    }

    private fun message(title: String, body: String, unlock: Boolean = false, unlockToApp: Boolean = false) {
        stopListening()
        clear(); grabber()
        label(title, 20f, Color.WHITE, bold = true)
        label(body, 15f)
        if (unlock || unlockToApp) pill(if (unlockToApp) "Open AgentRun" else "Unlock", true) {
            getSystemService(KeyguardManager::class.java).requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                override fun onDismissSucceeded() {
                    if (unlockToApp) startActivity(Intent(this@VoicePanelActivity, MainActivity::class.java))
                    finish()
                }
            })
        }
        pill("Close", false) { finish() }
    }

    private fun closeSoon(ms: Long) {
        closing = true
        main.postDelayed({ finish() }, ms)
    }

    // ---------- actions ----------

    private fun answer(t: DotTurn, q: DotQuestion, optionId: String?, text: String?) {
        stopListening()
        working("Got it…", t.steps)
        bg({ it.answer(t.id, q.id, optionId, text) }) { DotLive.publish(it) }
    }

    /** The only path that sends. Called from the Send button or a recognized "send", never on a timer. */
    private fun decide(t: DotTurn, c: DotConfirm, send: Boolean) {
        stopListening(); tts?.stop()
        // Over the lock screen anyone holding the phone could say "send": sending needs the owner to unlock.
        val km = getSystemService(KeyguardManager::class.java)
        if (send && km.isDeviceLocked) {
            hint?.text = "Unlock to send."
            km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                override fun onDismissSucceeded() {
                    if (!isDestroyed && current()?.confirm?.actionId == c.actionId && !km.isDeviceLocked) decide(t, c, true)
                }
                override fun onDismissCancelled() { hint?.text = "Nothing sent. Unlock, then tap Send." }
                override fun onDismissError() { hint?.text = "Nothing sent. Unlock, then tap Send." }
            })
            return
        }
        working(if (send) "Sending…" else "Cancelling…", t.steps)
        bg({ it.confirm(t.id, c.actionId, send) }) { DotLive.publish(it) }
    }

    private fun remember(t: DotTurn, p: DotProposal, accept: Boolean) {
        main.removeCallbacksAndMessages(null)
        bg({ it.remember(t.id, p.id, accept) }) { finish() }
    }

    private fun cancelTurn() {
        val id = turnId ?: return finish()
        stopListening(); tts?.stop()
        bg({ it.cancel(id) }) { DotLive.publish(it) }
    }

    private fun <T> bg(call: (DotApi) -> T, done: (T) -> Unit) {
        val a = api ?: return
        io.execute {
            try {
                val r = call(a)
                main.post { if (!isDestroyed) done(r) }
            } catch (e: Exception) {
                main.post {
                    if (isDestroyed) return@post
                    shownKey = null
                    val t = current()
                    if (t != null && !t.finished) { render(t); hint?.text = DotApi.errorText(e) }
                    else message("Something went wrong", DotApi.errorText(e))
                }
            }
        }
    }

    // ---------- speech ----------

    private fun speakOnce(key: String, text: String, utterance: String) {
        if (spokenKey == key) return
        spokenKey = key
        if (ttsReady) tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, utterance)
        else main.postDelayed({ if (ttsReady && current()?.key == key) tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, utterance) }, 600)
    }

    private fun listen(m: Listen) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            hint?.text = "Microphone is off for AgentRun. Type instead, or allow it in the app."
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 3)
            return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) { hint?.text = "Speech recognition isn't available on this phone. Type instead."; return }
        tts?.stop()
        mode = m
        val rec = recognizer ?: SpeechRecognizer.createSpeechRecognizer(this).also { recognizer = it }
        rec.setRecognitionListener(listener)
        rec.cancel()
        rec.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "en-IN")
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, packageName))
        hint?.text = when (m) { Listen.CONFIRM -> "Listening… say “send” or “cancel”."; Listen.ANSWER -> "Listening…"; else -> "" }
    }

    private fun stopListening() {
        mode = Listen.NONE
        recognizer?.cancel()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 3 && grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED && turnId == null) listen(Listen.REQUEST)
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) { level?.progress = ((rmsdB + 2f) * 8f).toInt().coerceIn(0, 100) }
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() { level?.progress = 0 }
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onPartialResults(partial: Bundle?) {
            partial?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.takeIf { it.isNotBlank() }?.let { transcript?.text = it }
        }

        override fun onResults(results: Bundle?) {
            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
            val m = mode
            mode = Listen.NONE
            level?.progress = 0
            if (text.isEmpty()) { heardNothing(m); return }
            transcript?.text = text
            when (m) {
                Listen.REQUEST -> submitRequest(text)
                Listen.ANSWER -> current()?.let { t -> t.question?.let { q -> voiceAnswer(t, q, text) } }
                Listen.CONFIRM -> current()?.let { t ->
                    val c = t.confirm ?: return@let
                    when (spokenDecision(text)) {
                        true -> decide(t, c, true)
                        false -> decide(t, c, false)
                        null -> hint?.text = "Didn't catch “send” or “cancel”. Tap a button, or say it again."
                    }
                }
                Listen.NONE -> {}
            }
        }

        override fun onError(error: Int) {
            // Our own cancel() before a restart can report ERROR_CLIENT; that isn't the user's silence.
            if (error == SpeechRecognizer.ERROR_CLIENT) return
            val m = mode
            mode = Listen.NONE
            level?.progress = 0
            if (m != Listen.NONE) heardNothing(m)
        }
    }

    /** Silence or a recognizer error never acts: it only says so and waits for a tap. */
    private fun heardNothing(m: Listen) {
        hint?.text = when (m) {
            Listen.REQUEST -> "Didn't catch that. Type it, or tap Done talking to try again."
            Listen.CONFIRM -> "Nothing sent. Tap Send or Cancel."
            else -> "Didn't catch that. Tap an answer or Speak."
        }
    }

    private fun voiceAnswer(t: DotTurn, q: DotQuestion, said: String) {
        val s = said.lowercase(Locale.ROOT)
        val opt = q.options.firstOrNull { it.label.lowercase(Locale.ROOT) == s }
            ?: q.options.firstOrNull { s.contains(it.label.lowercase(Locale.ROOT)) }
            ?: ordinal(s)?.let { q.options.getOrNull(it) }
        when {
            opt != null -> answer(t, q, opt.id, null)
            q.allowFreeText -> answer(t, q, null, said)
            else -> hint?.text = "That didn't match an option. Tap one."
        }
    }

    private fun location(): Pair<Double, Double>? {
        if (!prefs.getBoolean("use_location", false)) return null
        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) return null
        val lm = getSystemService(LocationManager::class.java)
        return try {
            lm.getProviders(true).mapNotNull { lm.getLastKnownLocation(it) }.maxByOrNull { it.time }?.let { it.latitude to it.longitude }
        } catch (_: SecurityException) { null }
    }

    companion object {
        const val EXTRA_TURN = "turn"
        const val EXTRA_SOURCE = "source"
        private const val UTT_CONFIRM = "dot_confirm"
        private const val UTT_QUESTION = "dot_question"
        private val BG = Color.parseColor("#10131A")
        private val PANEL = Color.parseColor("#1C2130")
        private val ACCENT = Color.parseColor("#5B7CFF")
        private val MUTED = Color.parseColor("#9AA3B8")

        /** true = send, false = cancel, null = unclear. Any negation wins, so "don't send" cancels. */
        fun spokenDecision(said: String): Boolean? {
            val words = said.lowercase(Locale.ROOT).split(Regex("[^a-z']+")).filter { it.isNotEmpty() }.toSet()
            if (words.any { it in NEGATIONS }) return false
            // Only a short, plain "send it" sends; a longer sentence that merely contains "send" never does.
            val phrase = said.lowercase(Locale.ROOT).split(Regex("[^a-z']+")).filter { it.isNotEmpty() && it != "please" }.joinToString(" ")
            return if (phrase in SEND_PHRASES) true else null
        }

        private val SEND_PHRASES = setOf("send", "send it", "yes", "yes send", "yes send it", "send the message", "send message",
            "go ahead", "go ahead and send", "ok send", "okay send", "ok send it", "okay send it")

        private val NEGATIONS = setOf("cancel", "no", "don't", "dont", "not", "stop", "nope", "wait", "never", "edit", "change")

        private fun ordinal(s: String): Int? = when {
            Regex("\\b(first|one|1st|1)\\b").containsMatchIn(s) -> 0
            Regex("\\b(second|two|2nd|2)\\b").containsMatchIn(s) -> 1
            Regex("\\b(third|three|3rd|3)\\b").containsMatchIn(s) -> 2
            else -> null
        }

        fun maskPhone(p: String): String? {
            val d = p.filter { it.isDigit() }
            return if (d.length < 4) null else "•••• " + d.takeLast(4)
        }
    }
}
