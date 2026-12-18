# whats-al-majma-bridge

WhatsApp bridge + shared-inbox API for **واتس المجمع** (Diriyah Polyclinic).

- Links the complex number as a WhatsApp linked device (Baileys) using a **pairing code** (no QR needed).
- Stores the WhatsApp session in Supabase (`wa_auth`) so restarts reconnect without a new code.
- Serves the staff inbox API: conversations, messages, reply.
- Polls the outbox and sends staff replies from the complex number.

## Endpoints

| method | path | notes |
| --- | --- | --- |
| GET | `/api/health` | open, for uptime pingers |
| GET | `/api/status` | connection state |
| GET | `/api/pairing` | current 8-digit pairing code + seconds left |
| POST | `/api/pairing/restart` | drop the socket and request a fresh code |
| POST | `/api/logout` | unlink the device and clear the session |
| GET | `/api/conversations` | inbox list |
| GET | `/api/messages?conv=inbox_conv_<phone>` | one thread |
| POST | `/api/reply` `{conv,text,by}` | queue + send a reply |

All `/api/*` except `/api/health` need the header `x-staff-token: $STAFF_TOKEN`.

## Run

```bash
cp .env.example .env      # fill SUPABASE_SERVICE_KEY, STAFF_TOKEN, WA_PHONE
npm install
node src/index.js
```

Database: run `sql/schema.sql` once in the Supabase SQL editor.

## Linking the number

1. Start the service with `WA_PHONE=201023027966`.
2. `GET /api/pairing` → 8-digit code (valid ~60s; `POST /api/pairing/restart` for a new one).
3. On the phone that owns the number: WhatsApp Business → Settings → Linked devices → Link with phone number → type the code.
4. `GET /api/status` turns `connected`; the session is already saved in `wa_auth`.

## Notes

- Unofficial client (linked device). WhatsApp's terms forbid this; the number can be banned. Keep it to replying to patients who message first, no bulk sending.
- The service-role key must never be shipped to the browser; the web app talks to this API instead.

<!-- redeploy trigger: 2026-12-18 19:54 EET -->
