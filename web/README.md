# AgentRun web test console

Tests the backend from a browser: cloud phone status and controls, live phone view, read-only errands, the WhatsApp flow, and metrics. Uses the backend's own keys from `backend/.env`.

```bash
# terminal 1: backend (add INVITE_CODES=... to backend/.env first)
cd backend && npm start
# terminal 2: web app on http://localhost:5173
cd web && npm install && npm run dev
```

Sign in with one of the invite codes. Each code works once and makes a separate user.
Set `BACKEND_URL` if the backend isn't on 127.0.0.1:8787.
