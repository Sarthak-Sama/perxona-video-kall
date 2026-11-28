import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createRelay } from '../server/index.js';
import { wireBytes } from '../server/throttle.js';
import { decodeAudioFrame, WS_PATH } from '../shared/protocol.js';

const room = `smoke-${Date.now().toString(36)}`;
const clients = [];

async function open(url) {
  const socket = new WebSocket(url);
  const entries = [];
  let pairId;
  socket.binaryType = 'arraybuffer';
  function record(data, binary) {
    const message = binary ? decodeAudioFrame(data) : JSON.parse(data.toString());
    if (message?.t === 'peer') pairId = message.state === 'joined' ? message.pairId : undefined;
    entries.push({ data: message, at: performance.now(), bytes: wireBytes(data) });
  }
  socket.on('message', record);
  socket.on('error', () => {});
  clients.push(socket);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });

  return {
    socket, entries,
    get pairId() { return pairId; },
    send(message) { socket.send(JSON.stringify(message)); },
    async next(match, after = 0) {
      const until = Date.now() + 15000;
      while (Date.now() < until) {
        const found = entries.slice(after).find(({ data }) => match(data));
        if (found) return found;
        await delay(10);
      }
      throw new Error('Timed out waiting for relay data.');
    },
  };
}

const type = (t) => (message) => message?.t === t;
const speech = (id) => (message) => message?.t === 'say' && message.id === id;
const audio = (id) => (message) => message?.audio && message.id === id;
const peer = (state) => (message) => type('peer')(message) && message.state === state;
const speaking = (on) => (message) => type('speaking')(message) && message.on === on;

function join(client, name, capture = false) {
  client.send({ t: 'join', room, name, lang: 'en', listenLang: 'ja', capture });
  return client.next(type('joined'));
}

function utterance(client, id, text, pairId = client.pairId) {
  const now = Date.now();
  client.send({ t: 'utt', id, pairId, text, tEnd: now - 40, tCommit: now, estimated: true });
}

function printTiming(say) {
  const { tEnd, tCommit, tRecv, tLlm, tTts, tSend } = say.data.lat;
  console.log(`Utterance ${say.data.id} (${say.data.lang}): STT ${tCommit - tEnd} ms, uplink ${tRecv - tCommit} ms, LLM ${tLlm - tRecv} ms, TTS ${tTts - tLlm} ms, order wait ${tSend - tTts} ms`);
}

function makeSilentMp3(frames = 192) {
  // MPEG-2 Layer III, 22.05 kHz mono, 32 kbps, with zeroed side-information and samples.
  return Buffer.concat(Array.from({ length: frames }, (_, index) => {
    const padded = index % 2 === 0;
    const frame = Buffer.alloc(padded ? 105 : 104);
    frame.set([0xff, 0xf3, padded ? 0x42 : 0x40, 0xc4]);
    return frame;
  }));
}

function fixtureRelay() {
  const mp3Buffer = makeSilentMp3();
  const env = {
    PERXONA_CONNECT_PUBLISHABLE_KEY: 'fixture-publishable',
    PERXONA_CONNECT_SECRET_KEY: 'fixture-secret',
    PERXONA_AVATAR_ID: 'fixture-avatar',
  };
  return createRelay({
    env,
    logger: { warn() {} },
    translate: async ({ text, targetLang }) => {
      if (text === 'Waiting for a replacement peer.') await delay(300);
      if (text === 'First sentence.') await delay(100);
      return { text: text === 'Make TTS fail.' ? text : 'こんにちは。', emo: 'neutral', lang: targetLang, fallback: false };
    },
    synthesize: async ({ text }) => {
      if (text === 'Make TTS fail.') throw new Error('Fixture failure.');
      return {
        mp3Buffer, durMs: 5016,
        align: { characters: ['こ'], character_start_times_seconds: [0], character_end_times_seconds: [0.2] },
      };
    },
    mintToken: async () => 'fixture-single-use-token',
  });
}

async function testFixture({ a, b, url, capability, httpUrl }) {
  const tokenUrl = new URL('/api/scribe-token', httpUrl);
  const auth = { authorization: `Bearer ${capability}` };
  assert.equal((await fetch(tokenUrl)).status, 401);
  assert.equal((await fetch(tokenUrl, { headers: { ...auth, origin: 'https://other.example' } })).status, 403);
  const token = await fetch(tokenUrl, { headers: auth });
  assert.equal(token.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await token.json(), { token: 'fixture-single-use-token' });
  assert.equal((await fetch(tokenUrl, { headers: auth })).status, 429);

  const third = await open(url);
  third.send({ t: 'join', room, name: 'Third', lang: 'en', listenLang: 'ja' });
  assert.equal((await third.next(type('error'))).data.code, 'room_full');
  third.socket.close();

  a.send({ t: 'partial', pairId: a.pairId, text: 'This text stays on the caller.' });
  assert.deepEqual((await b.next(speaking(true))).data, { t: 'speaking', on: true });
  utterance(a, 1, 'First sentence.');
  utterance(a, 2, 'Second sentence.');
  const first = await b.next(speech(1));
  const second = await b.next(speech(2));
  const firstAudio = await b.next(audio(1));
  const secondAudio = await b.next(audio(2));
  await b.next(speaking(false));
  assert(second.data.lat.tTts < first.data.lat.tTts, 'Provider jobs should have completed out of order');
  assert(first.at <= firstAudio.at && firstAudio.at <= second.at && second.at <= secondAudio.at);
  assert.equal(first.data.src, 'First sentence.');
  assert.equal(first.data.lat.estimated, true);
  assert.equal(new Uint8Array(firstAudio.data.audio)[0], 0xff);
  printTiming(first);
  printTiming(second);

  const afterFailure = b.entries.length;
  utterance(a, 3, 'Make TTS fail.');
  utterance(a, 4, 'The queue should recover.');
  const failed = await b.next(type('error'), afterFailure);
  assert.equal(failed.data.code, 'speech_unavailable');
  assert.equal(failed.data.direction, 'receive');
  await b.next(audio(4), afterFailure);
  utterance(a, 4, 'Duplicate ID.');
  assert.equal((await a.next((m) => m?.code === 'invalid_utterance')).data.code, 'invalid_utterance');

  b.send({ t: 'sim', kbps: 64 });
  const sync = Date.now();
  b.send({ t: 'ping', ts: sync });
  await b.next((m) => m?.t === 'pong' && m.ts === sync);
  const start = performance.now();
  utterance(a, 5, 'Meter all bytes.');
  const throttledSay = await b.next(speech(5));
  const clock = Date.now();
  b.send({ t: 'ping', ts: clock });
  const pong = await b.next((m) => m?.t === 'pong' && m.ts === clock);
  const throttledAudio = await b.next(audio(5));
  const elapsed = throttledAudio.at - start;
  const bytes = throttledSay.bytes + throttledAudio.bytes + pong.bytes;
  assert(Number.isFinite(pong.data.now) && pong.at < throttledAudio.at);
  assert(elapsed >= bytes / 8 - 30, '64 kbps must meter the full frames');
  console.log(`64 kbps simulator delivered ${bytes} bytes in ${Math.round(elapsed)} ms with an in-flight pong.`);

  const beforeBacklog = b.entries.length;
  utterance(a, 6, 'First queued clip.');
  utterance(a, 7, 'Second queued clip.');
  utterance(a, 8, 'This clip exceeds the queue limit.');
  const dropped = await b.next((m) => m?.code === 'downlink_busy', beforeBacklog);
  assert.equal(dropped.data.id, 8);
  assert.equal(dropped.data.direction, 'receive');
  b.send({ t: 'sim', kbps: 0 });
  await b.next(audio(6), beforeBacklog);
  await b.next(audio(7), beforeBacklog);
  assert(!b.entries.some(({ data }) => speech(8)(data) || audio(8)(data)));

  const originalPairId = a.pairId;
  utterance(a, 9, 'Waiting for a replacement peer.');
  b.socket.close();
  await a.next(peer('left'));
  const replacement = await open(url);
  await join(replacement, 'Replacement listener');
  await replacement.next(peer('joined'));
  await a.next((message) => peer('joined')(message) && message.pairId !== originalPairId);
  assert.equal(a.pairId, replacement.pairId);
  utterance(a, 10, 'Late transcript for prior peer.', originalPairId);
  utterance(a, 11, 'A fresh peer only hears new speech.');
  await replacement.next(audio(11));
  await delay(350);
  assert(!replacement.entries.some(({ data }) => speech(9)(data) || audio(9)(data)));
  assert(!replacement.entries.some(({ data }) => speech(10)(data) || audio(10)(data)));
  a.socket.close();
  await replacement.next(peer('left'));
  assert.equal((await fetch(tokenUrl, { headers: auth })).status, 401);
}

async function run() {
  const live = process.argv[2] === '--live';
  if (process.argv[2] && !live) throw new Error('Usage: node scripts/smoke-ws.mjs [--live [ws-url]]');
  const relay = live ? null : fixtureRelay();
  try {
    if (relay) {
      relay.server.listen(0, '127.0.0.1');
      await once(relay.server, 'listening');
    }
    const port = relay ? relay.server.address().port : process.env.PORT || 8083;
    const url = process.argv[3] || `ws://127.0.0.1:${port}${WS_PATH}`;
    const httpUrl = new URL(url.replace(/^ws/, 'http'));
    assert((await fetch(new URL('/api/config', httpUrl))).ok);

    const a = await open(url);
    const { data: { scribeSession: capability } } = await join(a, 'Caller', !live);
    const b = await open(url);
    const joined = await join(b, 'Listener');
    assert.equal(joined.data.scribeSession, undefined);
    await Promise.all([a.next(peer('joined')), b.next(peer('joined'))]);

    if (live) {
      utterance(a, 1, 'Hello, I am glad to speak with you today.');
      const outcome = await b.next((message) => speech(1)(message) || type('error')(message));
      assert.equal(outcome.data.t, 'say', outcome.data.message);
      assert.equal(outcome.data.lang, 'ja', 'The live smoke requires Japanese translation.');
      assert.equal(outcome.data.fallback, false);
      const frame = await b.next(audio(1));
      printTiming(outcome);
      console.log(`Live audio received: ${frame.data.audio.byteLength} MP3 bytes.`);
    } else {
      assert(capability);
      assert.deepEqual(await (await fetch(new URL('/api/connect-key', httpUrl))).json(), { connect_key: 'fixture-publishable' });
      await testFixture({ a, b, url, capability, httpUrl });
      console.log('Offline relay smoke passed.');
    }
  } finally {
    clients.forEach((socket) => socket.terminate());
    await relay?.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
