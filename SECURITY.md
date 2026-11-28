# Action endpoint authentication

`/ghl/action` previously ran with no authentication, and CORS reflected every origin (`Access-Control-Allow-Origin: *`). A live check against `https://synvia-backend.onrender.com/ghl/action` (a non-SMS action, with no phone or email) returned the handler's own `404` instead of `401`, and both that response and the preflight carried `access-control-allow-origin: *`. No message was sent by that check.

The same process also exposed other side-effect routes with no authentication, or with a secret check that did nothing when the environment variable was unset: `/send-sms`, `/api/claude`, `/sheets-write`, `/ehr/save`, `/ehr/load/:patientId`, `/ehr/all`, `/ehr/delete/:patientId`, `/ghl/status`, `/revenue/summary`, `/revenue/patient/:id`, and `/revenue/manual`.

## Who calls `/ghl/action`

No caller of `/ghl/action` exists in this repository. The current SYNVIA Workspace at `https://frabjous-dragon-78f880.netlify.app/` does not call it either. Workspace texting talks to GoHighLevel from the browser. The only request that bundle makes to this backend is `POST /revenue/sheet-live` with `Authorization: Bearer <supabase access token>`.

That leaves two legitimate caller shapes:

- A staff browser session, using the same Supabase session the Workspace already uses for the revenue sheet.
- A server or HighLevel workflow webhook, which can send a shared secret header. HighLevel's webhook action can set a static header; it cannot compute an HMAC. Callers that can sign may send the HMAC instead.

The public intake form (`/intake-submit`, `/intake-pdf`) stays unauthenticated because patients do not have a staff session. It is rate limited and restricted by the CORS allowlist. `/revenue/sheet-live` keeps its existing session check.

`synvia-backend/server.js` is an older SMS app. The live error body matches the root `server.js`, so that is the process on Render. The older app is locked down too in case it is started.

## Render environment

Set these on the Render service **before merging**. The current deploy ignores unknown headers, so callers can start sending the secret first and keep working until this code is deployed. Merging to the connected branch is what starts enforcing the check. Do not merge until the callers below are updated.

| Variable | Required | Purpose |
| --- | --- | --- |
| `ACTION_WEBHOOK_SECRET` | Yes, for webhooks and for reconnecting HighLevel | Shared secret. At least 16 characters. If it is missing or shorter, webhook and setup-token auth fail closed. |
| `SUPABASE_URL` | Only for browser session auth | `https://tuxqiqqwqahnrpflpfug.supabase.co` |
| `SUPABASE_ANON_KEY` | Only for browser session auth | Publishable (anon) key from the Supabase dashboard. Not the service role key. |
| `CORS_ALLOWED_ORIGINS` | No | Comma-separated list. If unset, these origins are allowed: `https://frabjous-dragon-78f880.netlify.app`, `https://synviajointandspine.netlify.app`, `https://synviaintakeform.netlify.app`. Setting the variable **replaces** that list. |
| `SMS_ALLOWED_NUMBERS` | Only for direct Twilio SMS | Comma-separated E.164 numbers. `/send-sms` and legacy `/notify` may text only these numbers. |
| `SMS_ALLOW_ARBITRARY_RECIPIENTS` | Only if direct SMS must text any number | Set to `true` to allow any E.164 destination on `/send-sms` and legacy `/notify`. Leave unset otherwise. |
| `PUBLIC_BASE_URL` | Only for the legacy inbound Twilio webhook | `https://synvia-backend.onrender.com` with no path. |
| `SMS_RATE_MAX` | No | Default `5` messages per recipient per window. |
| `SMS_RATE_WINDOW_MS` | No | Default `600000` (10 minutes). |

`SHARED_SECRET`, if already set and at least 16 characters, is still accepted in `X-Shared-Secret` on the protected routes. `EHR_API_KEY` is accepted only in `X-Api-Key` on the chart and revenue routes (`/ehr/*`, `/revenue/summary`, `/revenue/patient/:id`, `/revenue/manual`). It does not authorize `/ghl/action` or `/send-sms`. A missing key no longer leaves a route open. Query-string keys and a `secret` field in the JSON body are not accepted.

Generate the secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Caller changes

HighLevel workflow webhook (or any script) that POSTs to `/ghl/action`, `/send-sms`, `/sheets-write`, `/ehr/*`, `/revenue/summary`, `/revenue/patient/:id`, `/revenue/manual`, `/api/claude`, or `/ghl/status`:

- Add header `X-Synvia-Action-Secret: <ACTION_WEBHOOK_SECRET>`.
- Do not put the secret in the JSON body.

HMAC alternative, for a caller that can sign the raw body:

- `X-Synvia-Timestamp`: unix seconds.
- `X-Synvia-Signature`: hex HMAC-SHA256 of `<timestamp>.<raw request body>` using `ACTION_WEBHOOK_SECRET`.
- The timestamp must be within five minutes.

Workspace browser, only if a page is later pointed at these routes:

- Send `Authorization: Bearer <supabase access token>`, the same header already used for `/revenue/sheet-live`.
- No Workspace change is required for texting that already goes straight to GoHighLevel, and none is required for the revenue sheet, as long as the Workspace origin stays on the CORS allowlist.

Direct Twilio SMS (`/send-sms`, and `/notify` on the legacy server) returns `403` for an authenticated caller until `SMS_ALLOWED_NUMBERS` or `SMS_ALLOW_ARBITRARY_RECIPIENTS=true` is set. `/ghl/action` with `type: send_sms` does not use that switch. It looks up a HighLevel contact and sends only when that contact's phone or email matches the request. A `to` field on that action is ignored.

Reconnect HighLevel after deploy by opening this URL once in a browser (it sets a short-lived cookie, then GoHighLevel redirects back):

```text
https://synvia-backend.onrender.com/ghl/auth?setup_token=<ACTION_WEBHOOK_SECRET>
```

Treat that URL like the secret. `/ghl/callback` rejects a code that does not carry the matching one-time state.

## Suggested order

1. Generate `ACTION_WEBHOOK_SECRET` and save every new variable on Render. Do not deploy yet.
2. Update HighLevel webhooks and any other scripts to send `X-Synvia-Action-Secret`.
3. Decide whether direct Twilio SMS should stay disabled, be limited to `SMS_ALLOWED_NUMBERS`, or be opened with `SMS_ALLOW_ARBITRARY_RECIPIENTS=true`.
4. Merge. Render's auto-deploy is what turns enforcement on.
5. Open the `/ghl/auth?setup_token=...` URL once if this process still holds the clinic's HighLevel OAuth connection.

The patient intake form does not need a secret. Preview or additional Netlify origins do: add them to `CORS_ALLOWED_ORIGINS` before merging if a browser on another origin calls this service.
