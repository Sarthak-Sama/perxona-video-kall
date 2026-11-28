# Two-window demo runbook

## Before going on stage

1. Follow the [README setup](../README.md#run-locally) and keep `npm start` running. Run `npm run smoke` to check the offline relay and `npm run smoke -- --live` to check Japanese translation and audio delivery with your credentials.
2. Set Chrome and the system to the intended output device. Use headphones if A and B share a computer or room so B’s Japanese audio stays out of A’s microphone.
3. Open [the call page](http://127.0.0.1:8083/) in two Chrome windows. Keep both visible and use the same Room ID, for example `stage-demo`, with distinct display names. Start with the **Link simulator** set to **Off**.

## Stage sequence

1. In window A, leave **Use my microphone** checked and **I speak** set to **English**. Click **Join call**.
2. In window B, uncheck **Use my microphone**. Leave **I hear** set to **Japanese**, then click **Join call**.
3. Allow microphone access in A when Chrome asks. Wait for A’s **Microphone live** status and **Avatar ready** in B. Say one short line in A with throttling off. Confirm B hears Japanese, the mouth moves with playback, and **Utterance latency** updates.
4. In B’s **Call metrics**, set **Link simulator** to **64 kbps**. This limits B’s relay downlink. Keep Chrome’s network throttling off for this run.
5. In A, say these five lines. Pause for B’s playback after the first three. Say lines 4 and 5 in quick succession, with a brief speech pause between them so Scribe can commit each one.

   | Delivery | Line |
   | --- | --- |
   | Statement | “I’m presenting from Tokyo today.” |
   | Question | “Would you like to grab coffee in Shibuya tomorrow?” |
   | With a laugh | “I practiced all morning and still forgot my first line!” |
   | Longer sentence | “If we finish the rehearsal before lunch, I’ll send a summary and meet everyone at the station.” |
   | Quick follow-up | “I’ll bring the tickets.” |

6. On B, point to **Received bandwidth**. **This call** is the average inbound relay rate since connection, shown against a fixed 2,000 kbps 720p WebRTC reference. **Live traffic** shows recent inbound and outbound relay rates separately. These figures cover the call WebSocket. A’s microphone-to-Scribe connection and the browser’s avatar asset downloads sit outside that measurement.
7. Point to **Utterance latency**. It estimates the interval from the end of A’s speech to the start of B’s playback. Read the latest value after each playback starts. **Downlink** includes simulator pacing. **Audio start** includes any client queue and playback setup after the MP3 arrives.
8. Keep talking at a natural pace for at least three minutes with the simulator on. Include a few closely spaced lines while watching for stalls, skipped phrases, growing delays, or loss of sync.

## Go or no-go

Use the live Chrome run to make the call. For a pass, each of the five lines must play in Japanese with an estimated speech-end-to-playback time under 1.6 seconds. B’s average inbound relay rate must stay under 50 kbps during the conversation. Playback must stay audibly continuous within clips, preserve phrase order without overlap or skipped lines, and keep the avatar mouth visibly in sync. Complete at least three minutes of conversation without a stall. Record the five latency readings, B’s average inbound rate at the end, and any audible or visual failure.

The relay sends whole MP3 clips. At 64 kbps, moving 32 kbps audio takes roughly half a second per second of audio, before metadata, framing, provider work, and playback setup. A longer sentence can miss the latency target on transfer time alone. An offline or live relay smoke result leaves the browser gate open.

## Bilingual handoff

Use two laptops and headphones. Set up both approved identity presets and leave the microphone on for both people. Caller A speaks and listens in English. Caller B speaks and listens in Japanese. Join the same room with the simulator off, then repeat with the listener capped at 64 kbps.

Ask the callers to agree on a place and time and change one detail. The listener can open **Original** or tap **Clarify** on a recent translation. Both callers should see the flagged line. Each confirms the meeting card once the place and time match their understanding. A correction clears both confirmations. Check that both screens show the same confirmed plan and let one caller leave to see the final agreement remain on screen.

For the failure rehearsal, use a fixture or controlled test relay that rejects synthesis on the middle of three lines. Verify that the middle translation stays readable, its audio status shows the failure, and the third line plays. Record each of the five scripted lines and one three-minute exchange at both speeds, including the largest recorded delay, any skipped lines, and visible mouth sync.

In one Chrome avatar-lab experiment with a long Japanese line and modeled 64 kbps transfer, the first decoded sound arrived after 7.81 seconds for the whole MP3 and 1.20 seconds for gradual MP3 playback. Both clips finished without a reported buffer underrun. The avatar still responded to the audio envelope near the end. Keep the standard delivery path until streamed character timing and visible sync are verified on the live call.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| A has no transcript | Check Chrome’s microphone permission and input device. On [Capture test](http://127.0.0.1:8083/capture-test.html), select **ElevenLabs Scribe**, click **Start microphone**, and verify partial and committed transcripts. If Scribe fails, try the call with `?stt=webspeech` in window A. |
| B hears English or silence | Verify **I hear** is **Japanese**. **Playing source text** means translation fell back. Check the relay terminal and run `npm run smoke -- --live` to isolate translation and synthesis. If it passes, check tab mute, output volume, and the browser console. |
| B stays on **Audio-only mode** or the avatar never loads | Set the simulator to **Off**. Check Studio avatar and scene IDs, the publishable Connect key, CDN access, and requests to `/api/config` and `/api/connect-key`. Reload and rejoin, then use [Avatar lab](http://127.0.0.1:8083/avatar-lab.html) to isolate loading and playback. |
| Long delay or missing lines at 64 kbps | Check the STT, LLM, TTS, relay queue, downlink, and audio start times. Retry a short line at the same rate to check whether clip length and queueing explain the delay. Keep the original measurements for the gate. |
| Chrome shows a network error or unexpected requests | Check that both windows use the same relay URL. In the avatar lab, use Chrome DevTools **Network** to compare requests after the avatar has loaded. **Try catalog nod** appears if `PERXONA_NOD_MOTION_ID` is configured and can be exercised on its own. |

To run a separate Chrome throttle check, turn the simulator **Off**, let the avatar load, and choose a custom DevTools Network profile in B, such as 100 kbps down, 50 kbps up, and 300 ms latency. Use the **WS** filter and the socket’s **Messages** tab to observe frame timing. [Chrome DevTools WebSocket throttling reference](https://developer.chrome.com/docs/devtools/network/reference/#throttle-websocket)
