// Read-only errands run by Mobilerun's agent on the user's cloud phone: price comparison, order
// tracking, medicine prices, ticket availability. The agent looks things up and reports back.
// It never logs in, buys, books or pays: anything that needs that stops and comes back to the user.

export type ErrandKind = "price_compare" | "track_order" | "medicine_prices" | "ticket_options";

export interface ErrandInput {
  /** What to look up: "iPhone 17 128GB", "my latest Amazon order", "Dolo 650", "Dhurandhar 2 tonight". */
  query: string;
  /** City for local results (tickets, pharmacy delivery). */
  city?: string;
}

export interface TaskSpec {
  task: string;
  systemPrompt: string;
  outputSchema: Record<string, unknown>;
  maxSteps: number;
  executionTimeout: number;
}

export const ERRAND_KINDS: ErrandKind[] = ["price_compare", "track_order", "medicine_prices", "ticket_options"];

/** Local results depend on the city; websites' own location detection fails on the cloud phone, so the city is required. */
export const NEEDS_CITY: ErrandKind[] = ["medicine_prices", "ticket_options"];

const cityStep = (city: string) =>
  `First set the city to ${city} using the site's own city or location picker. Do not wait for automatic location detection: if the browser asks for location, tap "Don't allow" and pick ${city} by hand.`;

const SAFETY = `You are running a read-only errand on a phone in India for a user who is away from their screen.
Hard rules, in priority order:
1. Never buy, order, book, reserve, pay, add to cart, start checkout, subscribe, or confirm anything.
2. Never sign in, sign up, enter passwords or one-time codes, or type any personal details. If a page needs a login, skip that source and say so.
3. Never solve CAPTCHAs or bypass bot checks. Skip that source and say so.
4. Dismiss pop-ups and choose the least-permissive option for cookie, location and notification prompts. When a site needs a location, set the city by hand instead.
5. Report only what you saw on screen, exactly as shown (prices in INR with the ₹ amount). Never guess or fill in a value you did not see. If a source fails, include it with status "unavailable" and the reason.
6. Prefer the Chrome browser with mobile websites. Use an installed app only if the task names it.`;

const price = { type: ["number", "null"], description: "Price in INR as a number, null if not shown" };

const sourcesSchema = (extra: Record<string, unknown>) => ({
  type: "object",
  properties: {
    summary: { type: "string", description: "One or two plain sentences answering the question" },
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          source: { type: "string" },
          status: { type: "string", enum: ["ok", "unavailable"] },
          note: { type: "string" },
          ...extra,
        },
        required: ["source", "status"],
      },
    },
  },
  required: ["summary", "results"],
});

export function buildErrand(kind: ErrandKind, input: ErrandInput): TaskSpec {
  const q = input.query.trim();
  const city = input.city?.trim();
  switch (kind) {
    case "price_compare":
      return {
        task: `Find the current price of "${q}" in India on Amazon.in, Flipkart, Croma, Reliance Digital and apple.com/in (skip apple.com/in if the product isn't an Apple product). For each site, open the product page for that exact model and variant and note the selling price, whether it is in stock, and any bank or exchange offer shown. Then say which is cheapest.`,
        systemPrompt: SAFETY,
        outputSchema: sourcesSchema({ product: { type: "string" }, price, inStock: { type: ["boolean", "null"] }, offers: { type: "string" } }),
        maxSteps: 60,
        executionTimeout: 600,
      };
    case "medicine_prices":
      return {
        task: `Find the price of "${q}" on the Tata 1mg, PharmEasy, Apollo Pharmacy and Netmeds websites${city ? ` for delivery in ${city}. On each site: ${cityStep(city)}` : "."} For each, note the exact product and pack size, price, and whether a prescription is required. Then say which is cheapest for the same pack size.`,
        systemPrompt: SAFETY,
        outputSchema: sourcesSchema({ product: { type: "string" }, packSize: { type: "string" }, price, prescriptionRequired: { type: ["boolean", "null"] } }),
        maxSteps: 50,
        executionTimeout: 540,
      };
    case "ticket_options":
      return {
        task: `The user wants: "${q}". Find matching events${city ? ` in ${city}` : ""} (movies, stand-up comedy, plays, concerts or other events, whichever fits) for today unless they named another date, on the BookMyShow and District by Zomato websites.${city ? ` On each site: ${cityStep(city)}` : ""} Use the site's search or category pages (for example Comedy) rather than location-based "near me" features. List up to 5 events per site with the event name, venue, date and show times, and lowest ticket price you can see. Do not select seats or start a booking.`,
        systemPrompt: SAFETY,
        outputSchema: sourcesSchema({ event: { type: "string" }, venue: { type: "string" }, date: { type: "string" }, showTimes: { type: "array", items: { type: "string" } }, lowestPrice: price }),
        maxSteps: 50,
        executionTimeout: 540,
      };
    case "track_order":
      return {
        task: `Check the status of ${q}. Only use the app if it is already installed and already signed in on this phone. Report the item, current status and expected delivery date. If the app is not installed or not signed in, stop and say so.`,
        systemPrompt: SAFETY,
        outputSchema: {
          type: "object",
          properties: {
            summary: { type: "string" },
            signedIn: { type: "boolean" },
            orders: { type: "array", items: { type: "object", properties: { item: { type: "string" }, status: { type: "string" }, expectedDelivery: { type: "string" } } } },
          },
          required: ["summary", "signedIn"],
        },
        maxSteps: 30,
        executionTimeout: 300,
      };
  }
}
