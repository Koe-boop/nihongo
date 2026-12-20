# Cloudflare Whisper Worker foundation

This isolated Worker exposes `POST /api/transcribe` and calls the official `env.AI` binding with `@cf/openai/whisper`. It does not alter the Express/Gemini pipeline or Local Whisper Bridge.

## Request and response

Send raw audio bytes (`application/octet-stream`) with `X-File-Name`, `X-Mime-Type`, and `Authorization: Bearer <service credential>`. Supported extensions and MIME types are MP3, M4A, WAV, OGG, FLAC, and WEBM. Files are capped at 25 MiB. The response is JSON containing `text`, model `vtt` where available, and `words` (word text and start/end times where supplied), ready for a later subtitle conversion step.

The endpoint is intentionally server-to-server: do not put `TRANSCRIPTION_API_SECRET` in browser code. Express proxies authenticated `/api/cloud-whisper/transcribe` requests and reads `CLOUDFLARE_WHISPER_WORKER_URL` plus `CLOUDFLARE_WHISPER_API_SECRET` from its server environment. `ALLOWED_ORIGIN` controls browser-origin responses but is not an authentication mechanism.

## Configure and run

From this directory, install the package, then run `npm run typecheck` and `npm run dev`. Wrangler's local AI binding uses Cloudflare's development emulation and should not be treated as evidence the hosted model/account is available.

## Worker configuration and URL

The Worker is named `nihongo-studio-whisper`, with entry point `src/index.ts`, the `AI` binding, model `@cf/openai/whisper`, and `workers_dev = true`. Its standard URL format is `https://nihongo-studio-whisper.<account-subdomain>.workers.dev`; the account subdomain is not recorded in this repository. The Worker endpoint is `/api/transcribe`, while Express calls it through its authenticated `/api/cloud-whisper/transcribe` route.

Wrangler OAuth is already authenticated. These commands are read-only and can inspect account/deployment metadata; the deployment list may not show the account's `workers.dev` subdomain:

```powershell
npx wrangler whoami
npx wrangler deployments list
```

## Deployment and secret order

For an approved first deployment:

1. Confirm the account remains on Workers Free, then run `npx wrangler deploy` from this directory. This creates the Worker and deploys the configured code. Until its secret is configured, transcription requests receive 401.
2. Set `CLOUDFLARE_WHISPER_WORKER_URL` in the Express server environment to the Worker origin, without `/api/transcribe`. Set `CLOUDFLARE_WHISPER_API_SECRET` there to the server-held credential.
3. Run `npx wrangler secret put TRANSCRIPTION_API_SECRET` and enter that same credential when prompted. **This command creates and deploys a new Worker version immediately.** It is not a secret-only change. Express can authenticate to the Worker after this completes.

If a Worker already exists and the secret needs staging without immediate activation, `npx wrangler versions secret put TRANSCRIPTION_API_SECRET` creates a version; `npx wrangler versions deploy` activates a selected version. Both commands change Cloudflare state and must only be run as part of an approved deployment. Never put either credential in frontend code or `wrangler.toml`. `ALLOWED_ORIGIN` is set to `https://nihongo-wxkg.onrender.com` above.

These steps do not require a billing-plan change. Keep Workers Free; there is no paid fallback or automatic upgrade in the Worker. Quota exhaustion returns HTTP 429 `AI_DAILY_QUOTA_EXHAUSTED`.

Workers AI currently documents a 10,000 Neuron daily free allocation (resetting at 00:00 UTC); exceeding it fails requests. This Worker maps Cloudflare error 3036 / quota wording to HTTP 429 `AI_DAILY_QUOTA_EXHAUSTED`, without retry or paid fallback. Temporary capacity exhaustion maps to 503.

## Verification status

Local TypeScript validation and Wrangler dry-run pass. Hosted binding/model availability, actual Japanese audio output, and live quota exhaustion have not been verified. The model documentation describes `text`, `word_count`, `words`, and `vtt`; actual account response shape still needs a deployed authorized audio test.
