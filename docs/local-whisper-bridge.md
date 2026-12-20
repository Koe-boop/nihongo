# Local Whisper Bridge

The companion bridge is an optional local process. It binds only to `127.0.0.1:43187`, accepts requests only from the configured NIHONGO Studio production and development origins, and requires a fresh 256-bit bearer token each time it starts. The bridge token is printed once in its terminal. Paste it into Listening Studio; the app keeps it in component memory only and does not put it in source, local storage, or IndexedDB.

The bridge accepts only authenticated `GET /health` and `POST /transcribe` requests. Transcription accepts a user-selected supported media file as an octet stream, capped at 2 GB. It uses the file extension only to choose a generated temporary filename, runs fixed FFmpeg and `whisper-cli` arguments with `shell: false`, converts to mono 16 kHz PCM WAV, requests Japanese output, and returns timestamped SRT. Temporary input, WAV, and SRT files are removed after completion, failure, or cancellation. The media file and transcript are not sent to the app's Express server, Gemini, or another cloud service.

## Start on this Windows installation

Open PowerShell in the project folder and run:

```powershell
$env:WHISPER_CLI_PATH = 'C:\Users\user\whisper.cpp\build\bin\Release\whisper-cli.exe'
$env:WHISPER_MODEL_PATH = 'C:\Users\user\whisper.cpp\models\ggml-tiny.bin'
$env:FFMPEG_PATH = 'C:\Users\user\Downloads\ffmpeg-9.1-essentials_build\ffmpeg-9.1-essentials_build\bin\ffmpeg.exe'
node .\scripts\localWhisperBridge.mjs
```

Keep that terminal open while using local transcription. Copy the one-time token from that terminal into Listening Studio, then use **Connect**. Stop the bridge with `Ctrl+C`. Paths are local setup values; change them if the executables or model move. The bridge checks that all three configured paths exist and are regular files before it listens.

## Browser access

The frontend makes requests to the fixed loopback address and includes Chrome's `targetAddressSpace: 'loopback'` fetch hint. Current Chrome may prompt for Local Network Access permission for an HTTPS website. The user must allow that permission. A browser, extension, managed-device policy, or operating system may still block loopback requests; the UI reports connection failures so the existing transcript workflow remains available. This implementation has not been verified in an actual Chrome production-origin session, so browser interoperability must be confirmed on the target device.

## Security boundaries

- Exact allowed origins: `https://nihongo-wxkg.onrender.com` and `http://127.0.0.1:3000`.
- No wildcard CORS, arbitrary origin reflection, LAN binding, or user-provided command/path.
- `Host` must match the actual loopback listener and port.
- Authentication uses a fresh process token; token values are not logged per request.
- One transcription can run at a time. Requests have bounded upload/transcript sizes and process timeouts.
- The bridge cannot fetch URLs or extract audio from YouTube. Select a local file the user is authorized to process.
