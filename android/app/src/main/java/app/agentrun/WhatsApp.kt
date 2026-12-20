package app.agentrun

import org.json.JSONObject
import java.net.URLEncoder
import java.text.Normalizer

/**
 * WhatsApp text send from the cloud phone. Same rules as backend/src/intent.ts and whatsapp.ts:
 * only the user's saved contacts, refuse anything ambiguous, check the chat and the text before
 * tapping Send exactly once, never retry, report only what the screen confirms.
 */
data class Contact(val name: String, val phone: String)

sealed class Intent {
    data class Send(val contact: Contact, val text: String) : Intent() {
        val readback get() = "WhatsApp to ${contact.name}: \"$text\""
    }
    data class Refuse(val say: String) : Intent()
}

data class SendResult(val status: String, val say: String)

object WhatsApp {
    const val PKG = "com.whatsapp"

    private val patterns = listOf(
        Regex("""^(?:send\s+(?:a\s+)?)?whats\s?app\s+(?:to\s+)?(.+?)\s+(?:that|saying|to say)\s+(.+)$""", RegexOption.IGNORE_CASE),
        Regex("""^(?:send\s+(?:a\s+)?)?(?:message|text)\s+(?:to\s+)?(.+?)\s+(?:that|saying|to say)\s+(.+)$""", RegexOption.IGNORE_CASE),
        Regex("""^tell\s+(.+?)\s+(?:that\s+)?(.+)$""", RegexOption.IGNORE_CASE),
    )

    private fun norm(s: String) = Normalizer.normalize(s.lowercase(), Normalizer.Form.NFKD)
        .replace(Regex("""[^\p{L}\p{N} ]"""), "").replace(Regex("""\s+"""), " ").trim()

    /** Full-name or first-name matches. More than one is ambiguous, even if one is exact. */
    fun match(who: String, contacts: List<Contact>): List<Contact> {
        val q = norm(who)
        if (q.isEmpty()) return emptyList()
        return contacts.filter { norm(it.name) == q || norm(it.name).split(" ").first() == q }
    }

    fun parse(utterance: String, contacts: List<Contact>): Intent {
        if (contacts.isEmpty()) return Intent.Refuse("Add a contact first.")
        val u = utterance.trim().trimEnd('.', '!')
        for (p in patterns) {
            val m = p.find(u) ?: continue
            val who = m.groupValues[1].trim()
            val text = m.groupValues[2].trim()
            if (text.isEmpty()) return Intent.Refuse("I didn't catch the message. Nothing was sent.")
            val found = match(who, contacts)
            return when (found.size) {
                0 -> Intent.Refuse("$who isn't one of your contacts here. Nothing was sent.")
                1 -> Intent.Send(found[0], text.replaceFirstChar { it.uppercase() })
                else -> Intent.Refuse("More than one contact matches $who. Nothing was sent.")
            }
        }
        return Intent.Refuse("Try: WhatsApp Kabir that I'm leaving now")
    }

    fun waNumber(phone: String): String? {
        val d = phone.replace(Regex("""\D"""), "").removePrefix("00")
        return d.takeIf { it.length in 10..15 }
    }

    // ---- screen reading ----

    private class Node(val j: JSONObject) {
        val text = j.optString("text").trim()
        val desc = j.optString("contentDescription").trim()
        val label = text.ifEmpty { desc }
        val editable = j.optBoolean("isEditable")
        val clickable = j.optBoolean("isClickable", true)
        val resId = j.optString("resourceId")
        val b = j.optJSONObject("boundsInScreen")
        val top = b?.optInt("top") ?: 0
        val bottom = b?.optInt("bottom") ?: 0
        val cx = b?.let { (it.optInt("left") + it.optInt("right")) / 2 } ?: 0
        val cy = (top + bottom) / 2
    }

    private fun flatten(state: JSONObject): List<Node> {
        val out = mutableListOf<Node>()
        fun walk(o: JSONObject?) {
            if (o == null) return
            out += Node(o)
            val ch = o.optJSONArray("children") ?: return
            for (i in 0 until ch.length()) walk(ch.optJSONObject(i))
        }
        walk(state.optJSONObject("a11y_tree"))
        return out
    }

    private fun pkg(state: JSONObject) = state.optJSONObject("phone_state")?.optString("packageName")

    private val signedOut = listOf("agree and continue", "link a device", "link as companion device", "enter your phone number", "verify your phone number", "restore backup")

    private fun composer(nodes: List<Node>) = nodes.filter { it.editable && it.b != null }.maxByOrNull { it.bottom }

    private fun headerMatches(state: JSONObject, nodes: List<Node>, name: String, number: String): Boolean {
        val h = state.optJSONObject("device_context")?.optJSONObject("screen_bounds")?.optInt("height") ?: 2400
        val want = name.lowercase().trim()
        return nodes.filter { it.b != null && it.bottom <= h * 0.2 && it.label.isNotEmpty() }.any { n ->
            val t = n.label.lowercase()
            val digits = t.filter { it.isDigit() }
            (want.isNotEmpty() && t.contains(want)) || (digits.length >= 10 && number.endsWith(digits.takeLast(10)))
        }
    }

    private fun delivery(nodes: List<Node>, text: String): String {
        val boxTop = composer(nodes)?.top ?: Int.MAX_VALUE
        val bubble = nodes.filter { it.text == text.trim() && !it.editable && it.b != null && it.bottom <= boxTop }.maxByOrNull { it.bottom } ?: return "missing"
        val status = nodes.firstOrNull { it.b != null && it.top >= bubble.top - 4 && it.bottom <= bubble.bottom + 40 && it.desc.lowercase() in setOf("pending", "sent", "delivered", "read") }
        return status?.desc?.lowercase() ?: "pending"
    }

    /** Runs on a phone that is already awake. Blocking. */
    fun send(c: Mobilerun, deviceId: String, to: Contact, text: String): SendResult {
        fun notSent(say: String) = SendResult("not_sent", "$say Nothing was sent.")
        val number = waNumber(to.phone) ?: return notSent("${to.name}'s number doesn't look right.")
        if (PKG !in c.packages(deviceId)) return notSent("WhatsApp isn't installed on your cloud phone.")

        c.openDeepLink(deviceId, "https://wa.me/$number?text=" + URLEncoder.encode(text, "UTF-8").replace("+", "%20"), PKG)
        Thread.sleep(2500)
        var state = c.uiState(deviceId)
        var nodes = flatten(state)
        if (pkg(state) != PKG) return notSent("WhatsApp didn't open on your cloud phone.")
        if (nodes.any { n -> signedOut.any { n.label.lowercase().contains(it) } }) return notSent("WhatsApp on your cloud phone isn't linked.")
        if (!headerMatches(state, nodes, to.name, number)) return notSent("I couldn't confirm the chat is with ${to.name}.")
        if (composer(nodes)?.text != text.trim()) return notSent("The message text didn't match.")
        val btn = nodes.firstOrNull { it.b != null && it.clickable && (it.desc.equals("send", true) || it.resId.endsWith(":id/send")) }
            ?: return notSent("I couldn't find WhatsApp's send button.")

        // Point of no return: one tap, never repeated.
        try {
            c.tap(deviceId, btn.cx, btn.cy)
        } catch (e: Exception) {
            return SendResult("uncertain", "I'm not sure it went. Check WhatsApp before trying again.")
        }
        var seen = "missing"
        val end = System.currentTimeMillis() + 15_000
        while (System.currentTimeMillis() < end) {
            Thread.sleep(1500)
            state = runCatching { c.uiState(deviceId) }.getOrNull() ?: continue
            nodes = flatten(state)
            seen = delivery(nodes, text)
            if (seen in setOf("sent", "delivered", "read")) return SendResult("sent", "Sent to ${to.name} ($seen).")
        }
        return if (seen == "pending") SendResult("submitted_unconfirmed", "Waiting to send to ${to.name}. I won't send it again.")
        else SendResult("uncertain", "I'm not sure it went. Check WhatsApp before trying again.")
    }
}
