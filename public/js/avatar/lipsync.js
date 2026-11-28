import { applyAvatarEffect, startEmotion } from './emotions.js';
import { buildVisemeTimeline, mouthAt, VISEMES } from './visemes.js';

const START_LEAD_SECONDS = 0.012;
const MOUTH_THRESHOLD = 0.08;
const INTERRUPT_LIMIT_MS = 1200;

function notify(callback, timestamp) {
  try {
    callback?.(timestamp);
  } catch {
    // Observers must not affect playback completion.
  }
}

function outputTime(context, audioTime) {
  const timestamp = context.getOutputTimestamp?.();
  if (timestamp?.performanceTime > 0) {
    return timestamp.performanceTime + (audioTime - timestamp.contextTime) * 1000;
  }
  const seconds = audioTime - context.currentTime + (context.baseLatency || 0)
    + (context.outputLatency || 0);
  return performance.now() + seconds * 1000;
}

function signalLevel(analyser, samples) {
  analyser.getFloatTimeDomainData(samples);
  const energy = samples.reduce((total, sample) => total + sample * sample, 0);
  const rms = Math.sqrt(energy / samples.length);
  return Math.min(1, Math.max(0, (rms - 0.009) * 4.8));
}

export function createLipSync(presenter) {
  let context;
  let current;

  function unlock() {
    const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
    try {
      if (AudioContext && (!context || context.state === 'closed')) {
        context = new AudioContext({ latencyHint: 'interactive' });
      }
      return context?.resume().catch(() => undefined) ?? Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  }

  function signalStart(clip, timestamp) {
    if (clip !== current || clip.started) return;
    clip.started = true;
    notify(clip.onStart, performance.timeOrigin + timestamp);
  }

  function complete(clip, error) {
    if (clip !== current) return;
    current = undefined;
    clip.cleanup?.();
    if (error) clip.reject(error);
    else clip.resolve();
  }

  function stop() {
    if (current) complete(current);
  }

  function playMedia(bytes, clip) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
    const media = new Audio(url);
    clip.cleanup = () => {
      media.onplaying = null;
      media.onended = null;
      media.onerror = null;
      media.pause();
      media.removeAttribute('src');
      media.load();
      URL.revokeObjectURL(url);
    };
    media.onplaying = () => signalStart(clip, performance.now());
    media.onended = () => complete(clip);
    media.onerror = () => complete(clip, new Error('Could not play the received MP3'));
    media.play().catch((error) => complete(clip, error));
  }

  function playDecoded(context, buffer, clip, { align, emo }) {
    const source = context.createBufferSource();
    source.buffer = buffer;
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser).connect(context.destination);

    const timeline = buildVisemeTimeline(align);
    const samples = new Float32Array(analyser.fftSize);
    const weights = VISEMES.map(() => 0);
    let frame;
    let onsetTimer;
    let endTimer;
    let interruptTimer;
    let mouthReported = false;
    applyAvatarEffect(presenter, 'muteAudio', true);
    const resetEmotion = startEmotion(presenter, emo);
    const start = context.currentTime + START_LEAD_SECONDS;
    const end = start + buffer.duration;

    function animate() {
      const seconds = context.currentTime - start;
      if (seconds >= 0 && seconds < buffer.duration) {
        const mouth = mouthAt(timeline, seconds) ?? 'aa';
        const level = signalLevel(analyser, samples);
        let strongest = 0;
        for (let index = 0; index < VISEMES.length; index++) {
          const viseme = VISEMES[index];
          const target = viseme === mouth ? level * 0.9 : 0;
          const weight = weights[index] + (target - weights[index]) * (target > weights[index] ? 0.72 : 0.55);
          if (weight > 0.004 || weights[index] > 0) {
            weights[index] = weight > 0.004 ? weight : 0;
            applyAvatarEffect(presenter, 'setExpressionWeight', viseme, weights[index]);
          }
          strongest = Math.max(strongest, weights[index]);
        }
        if (!mouthReported && strongest >= MOUTH_THRESHOLD) {
          mouthReported = true;
          notify(clip.onMouth, performance.timeOrigin + performance.now());
        }
      }
      if (seconds < buffer.duration) frame = requestAnimationFrame(animate);
    }

    function reportOnset() {
      if (clip !== current || clip.started || context.state !== 'running') return;
      const estimate = outputTime(context, start);
      const delay = estimate - performance.now();
      if (delay > 3) onsetTimer = setTimeout(reportOnset, delay);
      else signalStart(clip, estimate);
    }

    function contextChanged() {
      if (context.state === 'running') {
        clearTimeout(interruptTimer);
        clearTimeout(onsetTimer);
        interruptTimer = undefined;
        reportOnset();
        return;
      }
      if (context.state === 'closed') {
        complete(clip, new Error('Audio context closed during playback'));
        return;
      }
      if (interruptTimer !== undefined) return;
      const error = new Error('Audio output was interrupted');
      interruptTimer = setTimeout(() => complete(clip, error), INTERRUPT_LIMIT_MS);
      context.resume().catch(() => complete(clip, error));
    }

    clip.cleanup = () => {
      clearTimeout(onsetTimer);
      clearTimeout(endTimer);
      clearTimeout(interruptTimer);
      cancelAnimationFrame(frame);
      context.removeEventListener('statechange', contextChanged);
      source.onended = null;
      try { source.stop(); } catch { /* The source may already have ended. */ }
      source.disconnect();
      analyser.disconnect();
      for (const viseme of VISEMES) applyAvatarEffect(presenter, 'setExpressionWeight', viseme, 0);
      resetEmotion();
    };
    context.addEventListener('statechange', contextChanged);
    source.onended = () => {
      const delay = Math.max(0, outputTime(context, end) - performance.now());
      endTimer = setTimeout(() => {
        signalStart(clip, outputTime(context, start));
        complete(clip);
      }, delay);
    };
    source.start(start);
    contextChanged();
    frame = requestAnimationFrame(animate);
  }

  async function play(bytes, clip, options) {
    if (context?.state === 'running') {
      // decodeAudioData may detach its input. Keep the original for the media fallback.
      const decoded = await context.decodeAudioData(bytes.slice(0)).catch(() => null);
      if (clip !== current) return;
      if (decoded && context.state === 'running') {
        playDecoded(context, decoded, clip, options);
        return;
      }
    }
    playMedia(bytes, clip);
  }

  function speak(bytes, options = {}) {
    stop();
    return new Promise((resolve, reject) => {
      const clip = { resolve, reject, onStart: options.onStart, onMouth: options.onMouth };
      current = clip;
      play(bytes, clip, options).catch((error) => complete(clip, error));
    });
  }

  return { unlock, speak, stop };
}
