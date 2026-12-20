package app.agentrun

import org.json.JSONArray
import org.json.JSONObject

/**
 * Read-only errands. Same prompts and rules as the backend (backend/src/errands.ts): look things up,
 * never log in, buy, book or pay. Keep the two in step until the app moves onto the backend.
 */
enum class ErrandKind(val label: String, val hint: String, val needsCity: Boolean) {
    PRICE_COMPARE("Compare prices", "iPhone 17 128GB", false),
    MEDICINE_PRICES("Medicine prices", "Dolo 650 15 tablets", true),
    TICKET_OPTIONS("Ticket options", "Movie or event, tonight", true),
    TRACK_ORDER("Track an order", "my latest Amazon order", false),
}

object Errands {
    const val COUNTRY = "IN"
    const val MODEL = "mobilerun/mobile-agent-fast"

    private const val SAFETY = """You are running a read-only errand on a phone in India for a user who is away from their screen.
Hard rules, in priority order:
1. Never buy, order, book, reserve, pay, add to cart, start checkout, subscribe, or confirm anything.
2. Never sign in, sign up, enter passwords or one-time codes, or type any personal details. If a page needs a login, skip that source and say so.
3. Never solve CAPTCHAs or bypass bot checks. Skip that source and say so.
4. Dismiss pop-ups, choose the least-permissive option for cookies, location and notification prompts unless the location is needed for the result.
5. Report only what you saw on screen, exactly as shown (prices in INR with the ₹ amount). Never guess or fill in a value you did not see. If a source fails, include it with status "unavailable" and the reason.
6. Prefer the Chrome browser with mobile websites. Use an installed app only if the task names it."""

    private fun str() = JSONObject().put("type", "string")
    private fun price() = JSONObject().put("type", JSONArray().put("number").put("null"))

    private fun sources(extra: JSONObject): JSONObject {
        val props = JSONObject().put("source", str()).put("status", JSONObject().put("type", "string").put("enum", JSONArray().put("ok").put("unavailable"))).put("note", str())
        extra.keys().forEach { props.put(it, extra.get(it)) }
        return JSONObject().put("type", "object")
            .put("properties", JSONObject().put("summary", str()).put("results", JSONObject().put("type", "array")
                .put("items", JSONObject().put("type", "object").put("properties", props).put("required", JSONArray().put("source").put("status")))))
            .put("required", JSONArray().put("summary").put("results"))
    }

    /** Builds the POST /tasks body for [deviceId]. */
    fun taskBody(deviceId: String, kind: ErrandKind, query: String, city: String?): JSONObject {
        val c = city?.trim()?.takeIf { it.isNotEmpty() }
        val (task, schema, steps, timeout) = when (kind) {
            ErrandKind.PRICE_COMPARE -> Quad(
                "Find the current price of \"$query\" in India on Amazon.in, Flipkart, Croma, Reliance Digital and apple.com/in (skip apple.com/in if the product isn't an Apple product). For each site, open the product page for that exact model and variant and note the selling price, whether it is in stock, and any bank or exchange offer shown. Then say which is cheapest.",
                sources(JSONObject().put("product", str()).put("price", price()).put("inStock", JSONObject().put("type", JSONArray().put("boolean").put("null"))).put("offers", str())), 60, 600)
            ErrandKind.MEDICINE_PRICES -> Quad(
                "Find the price of \"$query\" on Tata 1mg, PharmEasy, Apollo Pharmacy and Netmeds websites${c?.let { " for delivery in $it" } ?: ""}. For each, note the exact product and pack size, price, and whether a prescription is required. Then say which is cheapest for the same pack size.",
                sources(JSONObject().put("product", str()).put("packSize", str()).put("price", price()).put("prescriptionRequired", JSONObject().put("type", JSONArray().put("boolean").put("null")))), 50, 540)
            ErrandKind.TICKET_OPTIONS -> Quad(
                "Find ticket options for \"$query\"${c?.let { " in $it" } ?: ""} on BookMyShow and District by Zomato. List the venues, show times and lowest ticket price you can see. Do not select seats or start a booking.",
                sources(JSONObject().put("venue", str()).put("showTimes", JSONObject().put("type", "array").put("items", str())).put("lowestPrice", price())), 50, 540)
            ErrandKind.TRACK_ORDER -> Quad(
                "Check the status of $query. Only use the app if it is already installed and already signed in on this phone. Report the item, current status and expected delivery date. If the app is not installed or not signed in, stop and say so.",
                JSONObject().put("type", "object").put("properties", JSONObject().put("summary", str()).put("signedIn", JSONObject().put("type", "boolean"))
                    .put("orders", JSONObject().put("type", "array").put("items", JSONObject().put("type", "object")
                        .put("properties", JSONObject().put("item", str()).put("status", str()).put("expectedDelivery", str())))))
                    .put("required", JSONArray().put("summary").put("signedIn")), 30, 300)
        }
        return JSONObject()
            .put("deviceId", deviceId).put("task", task).put("systemPrompt", SAFETY).put("outputSchema", schema)
            .put("maxSteps", steps).put("executionTimeout", timeout).put("llmModel", MODEL).put("vpnCountry", COUNTRY)
    }

    private data class Quad(val task: String, val schema: JSONObject, val steps: Int, val timeout: Int)
}
