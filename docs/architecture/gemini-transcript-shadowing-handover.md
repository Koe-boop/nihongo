# NIHONGO STUDIO — Gemini-Only Transcript & Built-in Shadowing Architecture Handover

## 1. Final Architecture

- **AI Engine:** Google Gemini API (`@google/genai`), strictly server-side (`GEMINI_API_KEY` never exposed to browser or Android).
- **Local Hiragana:** Kuromoji/IPAdic (`src/services/transcriptHiragana.ts` & `src/services/japaneseMorphology.ts`, dictionary served via `/kuromoji-dict/:filename`).
- **Transcript Input Methods:**
  1. **File Upload:** `.srt` / `.vtt` / `.txt` parsed locally (`src/utils/subtitleParser.ts`) without unnecessary AI calls; audio/video files transcribed server-side via Gemini (`/api/transcribe` & `/api/jobs/video-transcribe`).
  2. **Copy & Paste / Direct Text Input:** `POST /api/transcribe-text` (`server/transcriptTextService.ts`) supporting Japanese (`ja`), Burmese (`my`), English (`en`), and `mixed` text, returning segmented sentences with `timestampsAvailable: false`, local Hiragana, and Japanese ↔ Burmese translations.
  3. **Listening Studio Direct Input:** Integrated in `src/features/listening/ListeningStudio.tsx` with preview, edit, retry, and local persistence.
- **YouTube Video Import & Playback (Preserved, Independent):**
  - `GET /api/youtube/metadata` (`server/youtubeMetadataService.ts`) + `src/components/YouTubeSyncPlayer.tsx` + `VideoDetailPlayer`. Works without `yt-dlp` or automatic subtitle extraction.
- **Built-in Sentence Shadowing (`src/features/listening/LyricsPanel.tsx` & `SentenceShadowingPanel.tsx`):**
  - Per-sentence **Shadow** (`Mic`) button opens an inline practice panel: Listen Original (timed segment or TTS), Start/Stop Recording (`MediaRecorder` with strict track release), Replay recording, Submit to Gemini (`POST /api/speaking/evaluate`), word diff (`compareJapaneseSentences`), Retry, and Next Sentence.
  - Records practice counts and sessions into existing IndexedDB `shadowingSessions` (no schema changes).
  - Android permission `android.permission.RECORD_AUDIO` added to `android/app/src/main/AndroidManifest.xml`.

## 2. Removed Legacy Components

- **Cloud Whisper:** `POST /api/cloud-whisper/transcribe`, `CLOUDFLARE_WHISPER_WORKER_URL`, `CLOUDFLARE_WHISPER_API_SECRET`.
- **Local Whisper:** `scripts/localWhisperBridge.mjs`, `src/services/localWhisperBridge.ts`, UI controls in `ListeningStudio.tsx`, and tests `localWhisperBridge.test.mjs`, `localWhisperBridgeClient.test.ts`.
- **yt-dlp & Automatic YouTube Subtitle Extraction:** `server/youtubeSubtitleService.ts`, `server/youtubeCookieDiagnostic.ts`, `POST /api/listening-studio/youtube/subtitles`, `youtube-subtitles` rate-limit bucket, `render.yaml` `yt-dlp` binary download & `YT_DLP_*` / `YOUTUBE_COOKIES_FILE` vars, `src/services/listeningSubtitleWorkflow.ts`, and 5 legacy test files.

## 3. Gemini Model Configuration & Verified Limitations

- Text segmentation/translation (`server/transcriptTextService.ts`, `server/subtitleTranslationService.ts`): `GEMINI_MODEL` (default `gemini-3.5-flash-lite`), max `12,000` characters per paste request, 45s timeout with bounded retries (max 2 retries on transient 429/503/500/timeout; no retry on 401/403/400).
- Audio/video transcription (`/api/transcribe`): 50 MB server limit; formats limited to `audio/*`, `video/mp4`, `video/webm`, `video/quicktime`.
- Speaking/Shadowing evaluation (`/api/speaking/evaluate`): 15 MB recording limit; evaluates recognized text, pronunciation/grammar notes, and natural suggestion (no fabricated phoneme-level scores).

## 4. Required Environment Variables (No Secrets Stored Here)

- `GEMINI_API_KEY` (required server-side secret)
- `GEMINI_MODEL` (optional, default `gemini-3.5-flash-lite`)
- `DATABASE_URL`, `DATABASE_EXPECTED_HOST`, `DATABASE_CA_CERT`, `PG_SSL_MODE` (PostgreSQL/Supabase)
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_EXPECTED_BUCKET_NAME`, `R2_REGION` (Cloudflare R2)
- `APP_URL`, `ALLOWED_ORIGINS`, `NODE_ENV`, `DEPLOYMENT_ENV`, `DATABASE_TARGET`, `R2_TARGET`

## 5. Production Deployment Steps Requiring User Approval

1. Review `git status` and commit/push local changes to GitHub (`master`).
2. Verify Render Dashboard environment variables (remove any obsolete `YT_DLP_*`, `YOUTUBE_COOKIES_FILE`, or `CLOUDFLARE_WHISPER_*` entries if present).
3. Complete Supabase role bootstrap and migrations `001`–`007` (staging first, then production).
4. Trigger manual Render deploy and verify `/api/health`, auth, Copy & Paste text transcription, and Shadowing in live browser/mobile.
