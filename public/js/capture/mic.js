export async function openMic({ signal, onChunk, onError }) {
  const AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!navigator.mediaDevices?.getUserMedia || !AudioContext || !globalThis.AudioWorkletNode) {
    throw new Error('Microphone capture requires a supported browser on HTTPS or localhost.');
  }
  signal.throwIfAborted();
  const context = new AudioContext();
  let stream;
  let source;
  let worklet;
  let closed = false;
  let resumeTimer;
  const stopTracks = (media) => media?.getTracks().forEach((track) => track.stop());

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(resumeTimer);
    source?.disconnect();
    worklet?.disconnect();
    worklet?.port.close();
    stopTracks(stream);
    if (context.state !== 'closed') void context.close().catch(() => {});
  }

  let rejectAborted;
  const aborted = new Promise((_, reject) => { rejectAborted = reject; });
  function abort() {
    close();
    rejectAborted(signal.reason);
  }
  signal.addEventListener('abort', abort, { once: true });

  try {
    const microphone = navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    }).then((media) => {
      if (closed) stopTracks(media);
      else stream = media;
    });
    const module = context.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
    await Promise.race([Promise.all([microphone, module]), aborted]);

    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => onError(new Error('The microphone disconnected.')), { signal });
    }
    source = context.createMediaStreamSource(stream);
    worklet = new AudioWorkletNode(context, 'mic-pcm', { channelCount: 1, channelCountMode: 'explicit' });
    worklet.addEventListener('processorerror', () => onError(new Error('Microphone audio processing stopped.')), { signal });
    worklet.port.onmessage = ({ data: { buffer, activeEnd } }) => {
      const lastSound = activeEnd === null ? undefined : Date.now() - Math.max(0, (context.currentTime - activeEnd) * 1000);
      if (!signal.aborted) onChunk(buffer, lastSound);
    };
    // The worklet writes no output. Connecting it keeps the input graph rendering without monitoring the mic.
    source.connect(worklet).connect(context.destination);
    await Promise.race([context.resume(), aborted, new Promise((_, reject) => {
      resumeTimer = setTimeout(() => reject(new Error('Could not start microphone audio.')), 4000);
    })]);
    clearTimeout(resumeTimer);
    signal.throwIfAborted();
  } catch (error) {
    close();
    throw error;
  }
}
