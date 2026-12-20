# AgentRun backend

The agent layer for the walk MVP. Any client (Android app or web) talks to this API. It owns each user's Mobilerun cloud phone and sends WhatsApp messages from it.

Node 22.18+, no runtime dependencies (TypeScript runs directly, SQLite is built in).

## Run

```bash
cp .env.example .env   # add MOBILERUN_API_KEY and INVITE_CODES (ANTHROPIC_API_KEY optional)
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

## Dot: turns and memory

A turn is one spoken or typed request. Shapes live in `src/contracts.ts`.

| Route | Does |
| --- | --- |
| `POST /v1/turns` `{ requestId, text, source, location? }` | Starts a turn, returns it at once (202 while working) |
| `GET /v1/turns?active=1` | The user's turns, newest first (only unfinished with `active=1`) |
| `GET /v1/turns/:id` | One turn. Poll every 1.5 s while `planning` or `running` |
| `POST /v1/turns/:id/answer` `{ questionId, optionId?, text? }` | Answers the waiting question |
| `POST /v1/turns/:id/confirm` `{ actionId, decision, editedMessage? }` | `send` or `cancel` the waiting action |
| `POST /v1/turns/:id/cancel` | Cancels, nothing is sent |
| `POST /v1/turns/:id/remember` `{ proposalId, accept }` | Keeps or drops a "remember this?" offer |
| `GET/POST /v1/memory`, `PATCH/DELETE /v1/memory/:id` | The user's people, preferences, places and rules |

Errors: 400 bad input, 404 not found (or another user's), 409 wrong state (no question or confirm waiting, stale id, double confirm).

How a turn runs:

1. The brain plans up to 3 steps (`send_message`, `lookup`, `remember`, `answer`). With `ANTHROPIC_API_KEY` it uses the model, otherwise (or if the model fails) simple rules. The phone starts waking if the request looks like it needs it.
2. Read-only steps run straight away. A lookup runs a read-only errand; ticket and medicine lookups ask "Which city?" if there is no location or city.
3. A message resolves the person from memory first, then by searching WhatsApp on the cloud phone. Several matches: `needs_input` with options. None: asks who it is.
4. Every send stops at `needs_confirm`. Only `decision: "send"` sends, through the same exactly-once WhatsApp script as above. Questions and confirms expire after 10 minutes and cancel the turn.
5. After a send to someone found on the phone, the turn offers to remember them.

Turns are kept in memory for 24 h and are lost on restart. Memory is stored in SQLite.

## Rules the code enforces

- Nothing is tapped unless the chat and the text match exactly. After the one tap, no retries.
- One action per user at a time. Phones stop after every action; a 5-minute idle timeout is the backstop.
- The database holds statuses, reasons and timings only, plus memory items the user saved or accepted. No message text, audio or secrets.
- Sends, spends and bookings always wait for an explicit confirm. Nothing is sent on silence or timeout.
- Creating or deleting a cloud phone needs `confirm: true`, because both cost minutes or erase the WhatsApp link.
