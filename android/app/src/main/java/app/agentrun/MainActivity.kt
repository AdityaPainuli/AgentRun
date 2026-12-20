package app.agentrun

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Beta app. Onboarding: paste your own Mobilerun key -> pick or create a cloud phone -> optional location.
 * Then run read-only errands on that phone, routed through India. Talks to Mobilerun directly with the
 * tester's key; this moves onto our backend once keys are ours.
 */
class MainActivity : Activity() {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private lateinit var secure: SecurePrefs
    private val prefs by lazy { getSharedPreferences("agentrun", Context.MODE_PRIVATE) }
    private var running = false

    private val apiKey get() = secure.get("mobilerun_key")
    private val deviceId get() = prefs.getString("device_id", null)
    private val client get() = Mobilerun(apiKey!!)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        secure = SecurePrefs(this)
        route()
    }

    override fun onDestroy() {
        io.shutdownNow()
        super.onDestroy()
    }

    private fun route(): Unit = when {
        apiKey == null -> keyScreen()
        deviceId == null -> phoneScreen()
        else -> homeScreen()
    }

    // ---------- tiny view helpers ----------

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun page(build: LinearLayout.() -> Unit) {
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(28), dp(20), dp(40))
            build()
        }
        setContentView(ScrollView(this).apply { setBackgroundColor(Color.parseColor("#F5F5F7")); addView(col) })
    }

    private fun LinearLayout.title(t: String) = addView(TextView(context).apply { text = t; textSize = 24f; setTypeface(typeface, Typeface.BOLD); setTextColor(Color.BLACK) })
    private fun LinearLayout.body(t: String, muted: Boolean = false): TextView = TextView(context).apply {
        text = t; textSize = if (muted) 14f else 16f; setTextColor(if (muted) Color.parseColor("#6E6E73") else Color.BLACK)
        setPadding(0, dp(8), 0, dp(8))
    }.also { addView(it) }
    private fun LinearLayout.input(hint: String, secret: Boolean = false): EditText = EditText(context).apply {
        this.hint = hint; textSize = 16f; isSingleLine = true
        inputType = if (secret) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD else InputType.TYPE_CLASS_TEXT
    }.also { addView(it) }
    private fun LinearLayout.button(t: String, onClick: () -> Unit): Button = Button(context).apply {
        text = t; isAllCaps = false; setOnClickListener { onClick() }
    }.also { addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) }) }

    private fun bg(work: () -> Unit) = io.execute { work() }
    private fun ui(work: () -> Unit) = main.post { if (!isDestroyed) work() }
    private fun errorText(e: Throwable) = when (e) {
        is MobilerunException -> "${e.message} (${e.code})"
        else -> e.message ?: e.javaClass.simpleName
    }

    // ---------- 1. Key ----------

    private fun keyScreen(): Unit = page {
        title("AgentRun beta")
        body("This beta runs on your own Mobilerun account. Create an API key at cloud.mobilerun.ai under API keys and paste it here.")
        body("The key is stored encrypted on this phone and only sent to Mobilerun. Usage is billed to your Mobilerun account.", muted = true)
        val field = input("dr_sk_…", secret = true)
        val status = body("", muted = true)
        button("Continue") {
            val key = field.text.toString().trim()
            if (!key.startsWith("dr_sk_")) { status.text = "That doesn't look like a Mobilerun key (it starts with dr_sk_)."; return@button }
            status.text = "Checking the key…"
            bg {
                try {
                    Mobilerun(key).cloudPhones()
                    secure.put("mobilerun_key", key)
                    ui { route() }
                } catch (e: Exception) {
                    ui { status.text = if (e is MobilerunException && e.status == 401) "Mobilerun rejected that key. Check it at cloud.mobilerun.ai." else "Couldn't check the key: ${errorText(e)}" }
                }
            }
        }
    }

    // ---------- 2. Cloud phone ----------

    private fun phoneScreen(): Unit = page {
        title("Your cloud phone")
        body("Errands run on a cloud Android phone in your Mobilerun account. It stops itself when idle, so it only uses minutes while working.")
        val list = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        addView(list)
        val status = body("Looking for your cloud phones…", muted = true)
        val create = button("Create a new cloud phone") {
            AlertDialog.Builder(this@MainActivity)
                .setTitle("Create a cloud phone?")
                .setMessage("This adds a pay-as-you-go cloud Android phone to your Mobilerun account. It uses phone minutes while it runs.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Create") { _, _ ->
                    status.text = "Creating your phone (under a minute)…"
                    bg {
                        try {
                            val c = client
                            val d = c.createCloudPhone("agentrun-beta", "agentrun-beta-${UUID.randomUUID()}")
                            c.waitFor(d.id, "ready")
                            c.setIdleTimeout(d.id, 5)
                            c.stop(d.id)
                            ui { choosePhone(d.id) }
                        } catch (e: Exception) {
                            ui { status.text = "Couldn't create the phone: ${errorText(e)}" }
                        }
                    }
                }.show()
        }
        create.isEnabled = false
        button("Use a different key") { secure.put("mobilerun_key", null); route() }
        bg {
            try {
                val phones = client.cloudPhones()
                ui {
                    status.text = if (phones.isEmpty()) "No cloud phones yet." else "Pick one, or create a new one."
                    phones.forEach { p -> list.button("${p.name} · ${p.state}") { choosePhone(p.id) } }
                    create.isEnabled = true
                }
            } catch (e: Exception) {
                ui { status.text = "Couldn't list phones: ${errorText(e)}"; create.isEnabled = true }
            }
        }
    }

    private fun choosePhone(id: String) {
        prefs.edit().putString("device_id", id).apply()
        bg { runCatching { client.setIdleTimeout(id, 5) } }
        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            AlertDialog.Builder(this)
                .setTitle("Use your location?")
                .setMessage("Errands like pharmacy prices and tickets work better when the cloud phone knows your city. Your location is sent to your cloud phone only when an errand runs.")
                .setNegativeButton("Not now") { _, _ -> route() }
                .setPositiveButton("Allow") { _, _ -> requestPermissions(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION), 1) }
                .setOnCancelListener { route() }
                .show()
        } else route()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        prefs.edit().putBoolean("use_location", grantResults.any { it == PackageManager.PERMISSION_GRANTED }).apply()
        route()
    }

    // ---------- 3. Errands ----------

    private var kind = ErrandKind.PRICE_COMPARE

    private fun homeScreen(): Unit = page {
        title("Errands")
        body("Read-only: the cloud phone looks things up through an Indian connection. It never buys, books or signs in.", muted = true)
        val phone = body("Phone: checking…", muted = true)
        bg { val s = runCatching { client.getDevice(deviceId!!).state }.getOrElse { "unavailable (${errorText(it)})" }; ui { phone.text = "Phone: $s" } }

        val kinds = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        addView(kinds)
        val query = input(kind.hint)
        val city = input("City (optional)")
        val useLoc = CheckBox(context).apply {
            text = "Use my location on the cloud phone"
            isChecked = prefs.getBoolean("use_location", false)
            setOnCheckedChangeListener { _, on ->
                if (on && checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION), 1)
                } else prefs.edit().putBoolean("use_location", on).apply()
            }
        }
        addView(useLoc)

        fun renderKinds() {
            kinds.removeAllViews()
            ErrandKind.entries.forEach { k ->
                kinds.button(if (k == kind) "● ${k.label}" else k.label) { kind = k; query.hint = k.hint; city.visibility = if (k.needsCity) View.VISIBLE else View.GONE; renderKinds() }
            }
        }
        renderKinds()
        city.visibility = if (kind.needsCity) View.VISIBLE else View.GONE

        val status = body("", muted = true)
        val result = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        lateinit var run: Button
        run = button("Run errand") {
            val q = query.text.toString().trim()
            if (q.isEmpty() || running) return@button
            running = true
            run.isEnabled = false
            result.removeAllViews()
            status.text = "Waking your cloud phone (about 30 s)…"
            runErrand(kind, q, city.text.toString(), useLoc.isChecked,
                progress = { msg -> ui { status.text = msg } },
                done = { msg, out -> ui { running = false; run.isEnabled = true; status.text = msg; out?.let { renderResult(result, it) } } })
        }
        addView(result)

        button("WhatsApp (test accounts only)") { whatsAppScreen() }
        button("Stop the cloud phone now") { bg { runCatching { client.stop(deviceId!!) }; ui { phone.text = "Phone: stopping" } } }
        button("Change cloud phone") { prefs.edit().remove("device_id").apply(); route() }
        button("Remove my key") {
            AlertDialog.Builder(this@MainActivity).setMessage("Remove your Mobilerun key from this phone? Your cloud phone stays in your Mobilerun account.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Remove") { _, _ -> secure.put("mobilerun_key", null); prefs.edit().clear().apply(); route() }.show()
        }
    }

    private fun lastLocation(): Pair<Double, Double>? {
        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) return null
        val lm = getSystemService(LocationManager::class.java)
        return try {
            lm.getProviders(true).mapNotNull { lm.getLastKnownLocation(it) }.maxByOrNull { it.time }?.let { it.latitude to it.longitude }
        } catch (_: SecurityException) { null }
    }

    /** Wake -> place the phone at the user's location -> run the task through India -> poll -> always stop. */
    private fun runErrand(kind: ErrandKind, query: String, city: String, useLocation: Boolean, progress: (String) -> Unit, done: (String, JSONObject?) -> Unit): Unit = bg {
        val c = client
        val id = deviceId!!
        var taskId: String? = null
        try {
            c.wake(id)
            if (useLocation) lastLocation()?.let { (lat, lng) -> c.setLocation(id, lat, lng) }
            progress("Working on it…")
            taskId = c.runTask(Errands.taskBody(id, kind, query, city), "agentrun-beta-${UUID.randomUUID()}")
            val deadline = System.currentTimeMillis() + 11 * 60_000
            var st = JSONObject().put("status", "queued")
            while (st.optString("status") !in setOf("completed", "failed", "cancelled") && System.currentTimeMillis() < deadline) {
                Thread.sleep(5000)
                st = c.taskStatus(taskId)
                progress("Working on it… step ${st.optInt("steps")}")
            }
            val s = st.optString("status")
            when {
                s == "completed" && st.opt("succeeded") != false -> {
                    val out = st.optJSONObject("output")
                    done(out?.optString("summary")?.takeIf { it.isNotEmpty() } ?: st.optString("message", "Done."), out)
                }
                s in setOf("failed", "cancelled") -> done("The errand didn't finish: ${st.optString("message", s)}", null)
                else -> { runCatching { c.cancelTask(taskId) }; done("The errand took too long and was stopped.", null) }
            }
        } catch (e: Exception) {
            taskId?.let { t -> runCatching { c.cancelTask(t) } }
            done("Couldn't run the errand: ${errorText(e)}", null)
        } finally {
            runCatching { c.stop(id) }
        }
    }

    private fun renderResult(into: LinearLayout, out: JSONObject) {
        val rows = out.optJSONArray("results") ?: out.optJSONArray("orders") ?: return
        for (i in 0 until rows.length()) {
            val r = rows.optJSONObject(i) ?: continue
            val head = r.optString("source").ifEmpty { r.optString("item") }
            val lines = r.keys().asSequence().filter { it != "source" && it != "item" && !r.isNull(it) }
                .map { k -> "$k: ${r.get(k).let { v -> if (v is Number) "₹" + "%,.0f".format(v.toDouble()) else v.toString() }.takeIf { k.lowercase().contains("price") } ?: r.get(k).toString()}" }
            into.addView(TextView(this).apply {
                text = "$head\n" + lines.joinToString("\n")
                textSize = 15f; setTextColor(Color.BLACK)
                setBackgroundColor(Color.WHITE)
                setPadding(dp(12), dp(10), dp(12), dp(10))
                gravity = Gravity.START
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) })
        }
    }

    // ---------- 4. WhatsApp ----------

    private fun loadContacts(): MutableList<Contact> {
        val a = runCatching { org.json.JSONArray(prefs.getString("contacts", "[]")) }.getOrDefault(org.json.JSONArray())
        return (0 until a.length()).map { a.getJSONObject(it) }.map { Contact(it.optString("name"), it.optString("phone")) }.toMutableList()
    }

    private fun saveContacts(list: List<Contact>) {
        val a = org.json.JSONArray()
        list.forEach { a.put(JSONObject().put("name", it.name).put("phone", it.phone)) }
        prefs.edit().putString("contacts", a.toString()).apply()
    }

    private fun whatsAppScreen(): Unit = page {
        title("WhatsApp")
        body("Test accounts only. Linking WhatsApp to the cloud phone gives that phone access to all chats of that account.", muted = true)
        body("Setup once: install WhatsApp on the cloud phone and link it as a companion device (scan its QR code from the real phone). Use the web console's live phone view for this.", muted = true)

        val contacts = loadContacts()
        val list = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        addView(list)
        fun render() {
            list.removeAllViews()
            if (contacts.isEmpty()) list.body("No contacts yet. Add up to 3.", muted = true)
            contacts.forEachIndexed { i, c ->
                list.button("${c.name} · ${c.phone}   (remove)") { contacts.removeAt(i); saveContacts(contacts); render() }
            }
        }
        render()
        val name = input("Contact name")
        val phone = input("+91 98765 43210")
        button("Add contact") {
            val n = name.text.toString().trim()
            val p = phone.text.toString().trim()
            when {
                contacts.size >= 3 -> toastLike("Up to 3 contacts.")
                n.isEmpty() || WhatsApp.waNumber(p) == null -> toastLike("Enter a name and a full number with country code.")
                else -> { contacts += Contact(n, p); saveContacts(contacts); name.setText(""); phone.setText(""); render() }
            }
        }

        val ask = input("WhatsApp Kabir that I'm leaving now")
        val status = body("", muted = true)
        lateinit var prepare: Button
        prepare = button("Prepare message") {
            when (val intent = WhatsApp.parse(ask.text.toString(), contacts)) {
                is Intent.Refuse -> status.text = intent.say
                is Intent.Send -> AlertDialog.Builder(this@MainActivity)
                    .setTitle("Send this?")
                    .setMessage(intent.readback + "\n\nNumber: " + intent.contact.phone)
                    .setNegativeButton("Cancel", null)
                    .setPositiveButton("Send") { _, _ ->
                        prepare.isEnabled = false
                        status.text = "Waking your cloud phone (about 30 s)…"
                        bg {
                            val c = client
                            val id = deviceId!!
                            val r = try {
                                c.wake(id)
                                ui { status.text = "Sending…" }
                                WhatsApp.send(c, id, intent.contact, intent.text)
                            } catch (e: Exception) {
                                SendResult("not_sent", "Couldn't reach your cloud phone: ${errorText(e)}. Nothing was sent.")
                            } finally {
                                runCatching { c.stop(id) }
                            }
                            ui { status.text = r.say; prepare.isEnabled = true; if (r.status == "sent") ask.setText("") }
                        }
                    }.show()
            }
        }
        button("Back") { route() }
    }

    private fun toastLike(msg: String) = android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_SHORT).show()
}
