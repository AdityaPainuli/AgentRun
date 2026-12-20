# Walk MVP: build plan on Mobilerun

Goal: a user keeps their phone locked on a 30-minute walk, hears WhatsApp messages from up to three chosen people, replies by voice, and starts a new WhatsApp message by voice. The physical phone handles alerts and replies. A private Mobilerun cloud Android phone sends new messages.

Status: plan, 20 Dec 2026. Nothing built or tested yet.

## 1. Feasibility, part by part

| MVP part | Verdict | How | Main risk |
|---|---|---|---|
| Announce priority WhatsApp messages | Feasible | Notification listener (reuse V2 `NotificationReader`). Filter to `com.whatsapp`, skip group chats (`isGroupConversation`), match sender to the 3 saved contacts, dedupe by message timestamp. | Sender names in notifications may not match saved contact names. Ambiguous match = flag, never guess. |
| Speak only through earbuds | Feasible | Check a Bluetooth audio output is active before speaking. Listen for disconnect, then stop speech and post a visible warning. | Varies by phone model. Test on both models. |
| Listen while locked | Feasible | Start a microphone foreground service when the user taps Start walk (Android only allows this while the app is open). Reuse V2 `Voice`/`Mic`/Whisper. Short listening window only, no always-on mic. | Earbud mic quality over Bluetooth call mode. Music pauses while listening. |
| Reply without unlocking | Feasible | Fire the notification's own reply action (V2 `NotificationReader.reply`). Read back recipient and text, act only on "Send". | Some phones may block reply actions while locked. If the action is gone, stop and explain. |
| Earbud trigger to start a new message | Risky | Make the app the default digital assistant (V2 already has the assistant service). The earbuds' "voice assistant" gesture then opens our session, even on the lock screen. | Many earbuds send this gesture to Google or Bixby only, and a single tap goes to the music player. Must pick earbud models that work. |
| Cloud phone per user | Feasible | Mobilerun API: create one `android_cloud_phone` per user, stop between tasks (apps and logins kept, no charge while stopped). | Phones are hosted in the EU. Resume time is not documented ("within a few minutes"). |
| Link WhatsApp to the cloud phone | Feasible with a workaround | WhatsApp companion mode: the cloud phone shows a QR code and the user's real phone scans it. The QR can't be scanned on the same screen, so setup shows the cloud phone on a laptop (web page with Mobilerun's stream). | WhatsApp may log out linked devices it doesn't trust. The real phone must open WhatsApp at least every 14 days. |
| Send a new message from the cloud phone | Feasible | Fixed script, no AI agent: open `wa.me/<number>?text=<text>`, check the chat header and text on screen, tap Send once, check the message appears, stop the phone. | WhatsApp screen layout changes. Use visible labels, not internal IDs. |
| Within 60 s of "Send" | Unknown | Resume the cloud phone the moment the user triggers a new message, before they finish speaking. | If resume takes over ~45 s, keep the phone running during walks (about $0.90 per 30-min walk). Measure first. |
| Exactly once, never auto-retry | Feasible | Backend rejects repeat request IDs. Mobilerun calls use idempotency keys. Uncertain outcome is reported as uncertain. | None beyond discipline. |

## 2. Free tier limits

- 60 phone minutes a month, 1 running phone, $5 of AI credits.
- On the free plan a phone is deleted (not parked) when minutes run out. That would wipe the WhatsApp link. Watch usage and stop at 40 minutes.
- Free is enough for the cloud spike with one test account. The pilot needs the $20 Developer plan (600 minutes, 5 running phones; stopped phones don't count).
- Estimated pilot use: about 150 min setup + 90 min scripted trials + 100 min voluntary use = about 350 minutes. Fits Developer.

## 3. Architecture

```
Physical phone (Android app)                Backend (small Node service)          Mobilerun
- walk session + priority contacts          - invite-code auth, user -> device    - one cloud phone per user
- notification listener, reply action       - POST /send (idempotent)             - resume / stop / delete
- voice in/out over earbuds                 - runs the fixed WhatsApp script      - screen state, tap, deep link
- earbud trigger (assistant role)           - stops idle phones, logs cost        - live stream for setup
```

- Alerts and replies never touch the backend. Only task 3 goes to the cloud.
- The app sends the backend only: request ID, contact phone number, message text. Contacts stay on the phone.
- Logs hold counts, timings, charges and failure reasons. No audio, message text or login secrets.

## 4. Repo layout (AgentRun)

```
android/   Kotlin app. Copy only the V2 parts we need: NotificationReader, Voice, Mic, WhisperEngine, assist/*.
backend/   TypeScript, Mobilerun SDK (@mobilerun/sdk), Fastify, SQLite.
setup-web/ One page showing the cloud phone (Mobilerun React stream) for WhatsApp linking.
docs/      This plan, test matrix, pilot results.
```

## 5. Build order

**Step 0. Setup (Aditya)**
- Mobilerun free account and API key.
- Two test WhatsApp numbers (spare SIMs) and two consenting recipient phones.
- Two Android models and two pairs of earbuds, one known to support an assistant gesture.

**Step 1. Cloud spike (2 to 3 days). Go or no-go for the whole cloud part.**
- Script: create phone, link test WhatsApp via the setup page, send with the fixed script, stop.
- Measure: resume time x20, send time, minutes billed.
- Leave it stopped overnight and resume. Check WhatsApp is still linked and the real phone is still signed in.
- Gates: resume + send under 60 s, link survives overnight, exactly one message every time.

**Step 2. Phone app (4 to 5 days, in parallel with step 1)**
- Setup screen: pick up to 3 contacts, earbud check, test alert, coverage explanation, Start walk.
- Walk session: foreground service, 30-minute auto end, Stop button.
- Alerts: "Aditya messaged. Read it?" then read, skip or silence.
- Reply flow: read back, explicit "Send" within the window, fire reply action, report result.
- Earbud trigger: assistant session, "WhatsApp <name> that <text>", read back, "Send".
- Safety: stop on earbud disconnect, flag missed or unidentified senders, session summary.

**Step 3. Backend (2 to 3 days)**
- Invite-code sign-in, user-to-phone mapping, `/send` with duplicate rejection.
- Unlink and delete device. Idle stop after errors. Cost and timing log per attempt.

**Step 4. First engineering test (2 days)**
- Both phone models, locked, music playing, mobile data. Repeat with another app open.
- Cancel, a second sender mid-reply, earbud disconnect, sign-in expiry.

**Step 5. Cloud readiness test**
- Two isolated test accounts. Each cloud phone sees only its own account. Unlink and delete work.
- Written confirmation from Mobilerun that one phone per end user is allowed.
- Decision on WhatsApp terms risk before any personal account is used.

**Step 6. Pilot week** with 10 users, using the pass rules in the MVP brief.

Rough total before the pilot: about 2 to 3 weeks for one engineer.

## 6. Open questions

1. Mobilerun: is one phone per end user allowed under the terms? Resume time? Does WhatsApp stay linked on their phones?
2. WhatsApp: does a cloud-hosted linked device get logged out or flagged? Terms risk for user-triggered sends.
3. Which earbuds reliably send the assistant gesture to a third-party assistant on our two phone models?
4. Is EU hosting of a linked WhatsApp device acceptable under India's data protection law for the pilot consent form?

## 7. Cloud spike results (20 Dec 2026)

| Check | Result |
|---|---|
| New phone ready | 10 s |
| Stop | about 14 s |
| Resume from stopped to ready | 27 to 28 s (4 runs) |
| First screen read after resume | about 3.5 s |
| Google Play and Play services | Installed |
| Hosting | EU (eu-central) |
| Backend live run (WhatsApp not installed) | Refused safely in 30 s, phone stopped after |

Resume plus the send script should fit in 60 s. Waking the phone as soon as the request is parsed hides most of the 28 s behind the read-back.

Still to test: WhatsApp linking, a real send, and staying linked overnight and after 7 days.
