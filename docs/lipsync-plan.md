# Avatar lip-sync

The call decodes each received MP3 into an AudioBuffer and schedules it on a Web Audio clock. A browser animation frame reads that same audio context to set VRM `aa`, `ih`, `ou`, `ee` and `oh` weights. The call sends no Perxona presentation command for a translated line.

ElevenLabs character times are in seconds. Hiragana and katakana map to their vowel shapes. Small `っ` and `ん` close the mouth, and `ー` can continue the preceding vowel. The AnalyserNode RMS controls how far the mouth opens. Kanji, punctuation gaps and absent alignment use an RMS-driven `aa` shape. Character timestamps approximate phoneme timing, especially for digraphs and kanji. Each frame consults the audio clock, so frames skipped by the browser resume at the current position. The decoder determines the real clip duration.

The presenter loads the Catalog widget, retrieves a same-origin publishable key and waits for `PRESENTER_STATUS` to reach `Ready`. Preload the configured avatar before enabling the link simulator or DevTools throttling. A different peer avatar ID may require additional assets. The receiving call continues with audio while the avatar loads or if Perxona is unavailable. Web Audio handles playback independent of the SDK’s audio context. If Web Audio cannot decode or play the clip, the player attempts browser media playback.

Happy uses the local `happy` weight, nod uses `relaxed`, and thinking and listening use their corresponding SDK state methods. The SDK does not document whether Catalog `playMotion` needs an asset lookup on each invocation, so the call uses a facial acknowledgment for nod to preserve the local playback path.

## Integration contract

- `createPresenter(stage, config)` accepts the `/api/config` response. `preload()` and `init(avatarId)` resolve to ready or unavailable. Call `unlock()` inside a direct user gesture. `setListening(on)` and `setThinking(on)` remember the current signal during asset initialization.
- `createLipSync(presenter)` provides `unlock()`, `speak(bytes, {text, align, emo, dur, onStart})` and `stop()`. Unlock in the same gesture as joining. `speak` resolves after playback ends or is stopped and rejects if audio cannot play. `onStart` receives estimated Unix milliseconds for audio onset. The media fallback uses the browser's `playing` event.
- `createPlaybackQueue({play, onError, onDrop})` plays complete clips in submission order. It keeps the two newest waiting utterances and drops the oldest waiting clip when needed. `clear()` removes waiting clips. Call `lipsync.stop()` to interrupt the active clip as well.

## Compare the three modes

Open `/avatar-lab.html`. Upload a probe MP3 and its JSON or select a probe URL. Use the same sample for Perxona Direct, Perxona With Audio, and local Web Audio with Perxona speech muted. Direct passes a complete MP3 with an empty motion manifest. With Audio uses the SDK Motion Director with supplied audio. The local player records its first mouth command over threshold when the avatar is ready. A configured nod motion ID enables a separate catalog motion experiment.

The lab reports SDK `PERFORMANCE_START` for native onset and an output timestamp estimate for local onset. `AUDIO_PLAYBACK_STATE` reports the state of the SDK audio context. For visible sync and drift, record the stage with system audio at high frame rate and compare consonant or vowel onset early and late in the clip. Use DevTools Network with Preserve log to check SDK traffic per run. Resource Timing in the lab only lists entries available to the page by playback completion. It can include background traffic and omits WebSocket frames and requests still in flight.

Live measurements require a configured Perxona avatar and probe audio. The choice of the local path is based on its playback architecture. Audible onset offset, visible drift and native SDK traffic still require the live comparison.
