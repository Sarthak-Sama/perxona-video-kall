# Perxona Semantic Call

In this local demo, caller A speaks English and caller B hears a Japanese translation in A’s cloned voice. B’s browser renders a Perxona avatar and animates its mouth locally. The relay sends translation metadata and compressed audio over one WebSocket per browser.

## Run locally

Use Node.js 22 or later and Chrome. From the repository root, install the locked dependencies and create a local `.env` if you don’t already have one.

```sh
npm ci
test -f .env || cp .env.example .env
```

Fill in `.env` with your provider credentials and Studio IDs.

| Service | Settings |
| --- | --- |
| AIAND | `AIAND_API_KEY` with access to DeepSeek V4.1 Flash (`deepseek-ai/deepseek-v4.1-flash-1017`). `AIAND_MODEL` defaults to this model. |
| ElevenLabs | `ELEVENLABS_API_KEY` for realtime transcription and speech synthesis. Set `ELEVEN_VOICE_ID` after cloning your voice. |
| Perxona | Set the distinct `PERXONA_CONNECT_PUBLISHABLE_KEY` and `PERXONA_CONNECT_SECRET_KEY` values and copy `PERXONA_AVATAR_ID` and `PERXONA_SCENE_ID` from Studio. Set `PERXONA_VOICE_ID` if your Perxona configuration calls for one. |

For the two-person rehearsal, set `CALL_IDENTITIES` with the two approved voice and avatar pairs shown in `.env.example`. Each caller picks a preset at join. The relay resolves that preset to its ElevenLabs voice ID. The first preset defaults to English and the second to Japanese. Each caller can adjust their languages before joining.

The relay’s Perxona setup follows the Connect Kit Express sample’s key and presenter configuration pattern. `/api/config` provides the presenter URL and public IDs, and `/api/connect-key` provides the publishable key. Keep the secret key and your API keys in `.env`.

Record 60–90 seconds of your own clear English speech in a quiet room and save it as `voice.m4a` in the repository root. With `ELEVENLABS_API_KEY` set, run the voice clone script, then copy the printed `ELEVEN_VOICE_ID` assignment into `.env`. Complete voice verification in ElevenLabs if prompted.

```sh
bash scripts/clone-voice.sh voice.m4a
npm start
```

Open [the call page](http://127.0.0.1:8083/) in two Chrome windows. The [demo runbook](docs/demo-runbook.md) covers the rehearsal, bandwidth test, and troubleshooting.

The relay binds to `127.0.0.1:8083` by default. For a private HTTPS host you control, set `APP_ORIGIN` to its exact origin, such as `https://call.example.com`, and configure the reverse proxy to preserve the public `Host` header and forward WebSocket upgrades for `/ws`. Keep access to the demo private.

### Deploy on Vercel

The Vercel configuration serves `public/` and routes `/ws` and the relay API to `api/relay.js`. Vercel serves each caller's WebSocket on a function instance. The relay coordinates rooms and microphone sessions across instances using Redis. [Vercel WebSocket state guidance](https://vercel.com/docs/functions/websockets#manage-persistent-state)

Connect a Redis instance with TCP and Pub/Sub access. Add its `rediss://` connection string as `REDIS_URL` in Vercel's Production environment variables, along with the provider settings in `.env.example`. Add `APP_ORIGIN` if you use a custom domain, set the Perxona publishable key's domain allowlist to include the hosted origin, and redeploy after changing environment variables. The Vercel-provided domains are recognized automatically when Vercel exposes its system environment variables.

Visit `/api/relay-health` on the deployment before joining a call. It returns `{"ready":true}` when the shared relay is reachable.

## Checks

| Check | What it exercises |
| --- | --- |
| `npm run smoke` | Offline fixture relay and two test WebSocket clients. It starts its own local relay and uses no provider credentials. |
| `npm run smoke -- --live` | Japanese translation and MP3 delivery through an already running, credentialed relay. The default target is `ws://127.0.0.1:8083/ws`. For a custom endpoint, use `npm run smoke -- --live <ws-url>`. |
| `npm run probe` | Synthesizes two Japanese lines using Flash with and without an explicit Japanese language code and tries V4 Turbo. It prints timing and byte counts and writes successful MP3s and alignment JSON under `scripts/out/`. Listen to the clips to check your clone in Japanese. |
| [Capture test](http://127.0.0.1:8083/capture-test.html) | Start the microphone and inspect partial and committed transcripts for ElevenLabs Scribe or Chrome Web Speech. |
| [Avatar lab](http://127.0.0.1:8083/avatar-lab.html) | Compare Perxona’s two audio methods and the call’s local Web Audio playback using a local file or a probe clip served under `/probes/`. |

The relay defaults to `ELEVEN_MODEL=eleven_flash_v2_5` with `ELEVEN_FORCE_LANGUAGE=true` and 32 kbps MP3. Use the probe results to select a different model or language setting if needed. The call uses local VRM expressions for mouth animation and reactions. `PERXONA_NOD_MOTION_ID` optionally enables a catalog-motion network test in the avatar lab.
