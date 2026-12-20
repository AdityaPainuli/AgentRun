# AgentRun backend

The agent layer for the walk MVP. Any client (Android app or web) talks to this API. It owns each user's Mobilerun cloud phone and sends WhatsApp messages from it.

Node 22.18+, no runtime dependencies (TypeScript runs directly, SQLite is built in).

## Run

```bash
cp .env.example .env   # add MOBILERUN_API_KEY and INVITE_CODES
npm install            # dev tools only (TypeScript, Node types)
npm test               # uses a fake phone, costs no credits
npm start              # http://127.0.0.1:8787
```

## Flow for "WhatsApp Kabir that I'm leaving now"

1. Client sends the transcript and the user's 3 contacts to `POST /v1/intents/parse`. It gets a read-back or a refusal (unknown or ambiguous contact). A good parse starts waking the phone.
2. Client speaks the read-back. Only after the user says "Send" it calls `POST /v1/actions/whatsapp-send` with a fresh `requestId` and `confirmed: true`.
3. Backend wakes the phone, opens the chat with the text filled in, checks the chat name and the text, taps Send once, then checks for the Sent tick. The phone is stopped afterwards, whatever happened.
4. The answer is `sent`, `submitted_unconfirmed`, `not_sent` or `uncertain`, plus a `say` line for the earbuds. A repeated `requestId` never sends again.

All routes are listed at the top of `src/server.ts`.

## Rules the code enforces

- Nothing is tapped unless the chat and the text match exactly. After the one tap, no retries.
- One action per user at a time. Phones stop after every action; a 5-minute idle timeout is the backstop.
- The database holds statuses, reasons and timings only. No message text, phone numbers, audio or secrets.
- Creating or deleting a cloud phone needs `confirm: true`, because both cost minutes or erase the WhatsApp link.
