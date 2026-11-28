import { decodeAudioFrame, FRAME_OVERHEAD_BYTES, parseMessage, WS_PATH } from './protocol.js';

const encoder = new TextEncoder();
const wireBytes = (payload) => payload + FRAME_OVERHEAD_BYTES;

export function createNet() {
  let socket;
  let pingTimer;
  let statsTimer;
  let clockOffset = 0;
  let pingSamples = [];
  let rtt = null;
  let started;
  let sampledAt;
  let inbound = 0;
  let outbound = 0;
  let previousIn = 0;
  let previousOut = 0;
  let textBytes = 0;
  let audioBytes = 0;
  const messages = new Set();
  const audioFrames = new Set();
  const stats = new Set();
  const states = new Set();

  function subscribe(set, fn) {
    set.add(fn);
    return () => set.delete(fn);
  }

  function send(message) {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    const data = JSON.stringify(message);
    const bytes = wireBytes(encoder.encode(data).byteLength);
    socket.send(data);
    outbound += bytes;
    textBytes += bytes;
    return true;
  }

  function receive(event) {
    if (event.currentTarget !== socket || socket.readyState !== WebSocket.OPEN) return;
    if (typeof event.data !== 'string') {
      const bytes = wireBytes(event.data.byteLength);
      inbound += bytes;
      audioBytes += bytes;
      const frame = decodeAudioFrame(event.data);
      if (frame) audioFrames.forEach((fn) => fn(frame));
      return;
    }
    const bytes = wireBytes(encoder.encode(event.data).byteLength);
    inbound += bytes;
    textBytes += bytes;
    const message = parseMessage(event.data);
    if (!message) return;
    if (message.t === 'pong' && Number.isFinite(message.ts)) {
      const now = Date.now();
      rtt = now - message.ts;
      if (Number.isFinite(message.now)) {
        pingSamples = [...pingSamples.slice(-9), { rtt, offset: message.now - (now + message.ts) / 2 }];
        clockOffset = pingSamples.reduce((best, sample) => sample.rtt < best.rtt ? sample : best).offset;
      }
    }
    messages.forEach((fn) => fn(message));
  }

  function sample() {
    const now = performance.now();
    const elapsed = Math.max(1, now - sampledAt);
    const snapshot = {
      inKbps: (inbound - previousIn) * 8 / elapsed,
      outKbps: (outbound - previousOut) * 8 / elapsed,
      textBytes, audioBytes, inBytes: inbound, outBytes: outbound,
      elapsedSeconds: (now - started) / 1000, rtt,
    };
    [sampledAt, previousIn, previousOut] = [now, inbound, outbound];
    stats.forEach((fn) => fn(snapshot));
  }

  function connect() {
    if (socket && socket.readyState < WebSocket.CLOSING) {
      return Promise.reject(new Error('The relay is already connecting or connected.'));
    }
    clearInterval(pingTimer);
    clearInterval(statsTimer);
    const url = new URL(WS_PATH, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = new WebSocket(url);
    socket = connection;
    connection.binaryType = 'arraybuffer';
    connection.addEventListener('message', receive);
    inbound = outbound = textBytes = audioBytes = previousIn = previousOut = 0;
    clockOffset = 0;
    pingSamples = [];
    rtt = null;
    states.forEach((fn) => fn('connecting'));
    return new Promise((resolve, reject) => {
      const ping = () => send({ t: 'ping', ts: Date.now() });
      let opened = false;
      let diagnosing = false;
      async function connectionError(fallback) {
        try {
          const response = await fetch('/api/relay-health', { signal: AbortSignal.timeout(2000) });
          if (response.status === 503) {
            const { error } = await response.json();
            if (typeof error === 'string' && error) return new Error(error);
          }
        } catch {}
        return new Error(fallback);
      }
      function fail(fallback) {
        if (opened || diagnosing) return;
        diagnosing = true;
        void connectionError(fallback).then(reject);
      }
      const timeout = setTimeout(() => {
        fail('The relay connection timed out.');
        connection.close();
      }, 5000);
      connection.addEventListener('open', () => {
        clearTimeout(timeout);
        if (socket !== connection) return;
        opened = true;
        started = sampledAt = performance.now();
        ping();
        pingTimer = setInterval(ping, 3000);
        statsTimer = setInterval(sample, 1000);
        states.forEach((fn) => fn('open'));
        resolve();
      }, { once: true });
      connection.addEventListener('close', () => {
        clearTimeout(timeout);
        connection.removeEventListener('message', receive);
        fail('Could not connect to the relay.');
        if (socket !== connection) return;
        clearInterval(pingTimer);
        clearInterval(statsTimer);
        socket = undefined;
        states.forEach((fn) => fn('closed'));
      }, { once: true });
    });
  }

  return {
    connect, send,
    close() { socket?.close(); },
    onMessage: (fn) => subscribe(messages, fn),
    onAudio: (fn) => subscribe(audioFrames, fn),
    onStats: (fn) => subscribe(stats, fn),
    onState: (fn) => subscribe(states, fn),
    toServerTime: (timestamp = Date.now()) => Math.round(timestamp + clockOffset),
  };
}
