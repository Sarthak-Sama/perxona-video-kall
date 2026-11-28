import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import Redis from 'ioredis';
import { WebSocket } from 'ws';
import { parseMessage, ROOM_PATTERN } from '../shared/protocol.js';

const LEASE_MS = 20_000;
const HEARTBEAT_MS = 5_000;
const MAX_PENDING_BYTES = 512 * 1024;
const CLAIM = "local owner = redis.call('GET', KEYS[1]); if owner then return owner end; redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]); return ARGV[1]";
const RENEW = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end; return 0";

export function createRedisBridge(url, logger = console) {
  const instance = randomUUID();
  const prefix = 'perxona:relay:v1:';
  const redis = new Redis(url, {
    lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false, connectTimeout: 3500, commandTimeout: 3500,
  });
  const subscriber = redis.duplicate();
  const edges = new Map();
  const sessions = new Map();
  const owned = new Map();
  let attach;
  let preparation;

  function report(error) { logger.warn('Shared relay:', error.code ?? error.name); }
  redis.on('error', report);
  subscriber.on('error', report);

  function ready(client) {
    if (client.status === 'ready') return Promise.resolve();
    if (client.status === 'wait' || client.status === 'end') return client.connect();
    return once(client, 'ready', { signal: AbortSignal.timeout(3500) });
  }

  function prepare() {
    preparation ??= Promise.all([ready(redis), ready(subscriber)])
      .then(() => subscriber.subscribe(prefix + instance))
      .catch((error) => { preparation = undefined; throw error; });
    return preparation;
  }

  async function publish(target, message) {
    if (target === instance) {
      dispatch(message);
      return 1;
    }
    return redis.publish(prefix + target, JSON.stringify(message));
  }

  function removeRemote(record) {
    if (!sessions.delete(record.id)) return;
    const group = owned.get(record.room);
    group?.delete(record);
    if (!group?.size) owned.delete(record.room);
    record.socket.readyState = WebSocket.CLOSED;
    record.socket.emit('close');
  }

  function closeRemote(record, code = 1012, reason = 'Relay reconnecting') {
    if (!sessions.has(record.id)) return;
    removeRemote(record);
    void publish(record.edge, { t: 'close', id: record.id, code, reason }).catch(report);
  }

  function openRemote(message) {
    if (sessions.has(message.id)) return;
    const socket = new EventEmitter();
    const record = { id: message.id, room: message.room, edge: message.edge, socket, seen: Date.now() };
    socket.readyState = WebSocket.OPEN;
    socket.bufferedAmount = 0;
    socket.send = (data, callback) => {
      const binary = typeof data !== 'string';
      const payload = binary ? Buffer.from(data).toString('base64') : data;
      socket.bufferedAmount += Buffer.byteLength(payload);
      void publish(record.edge, { t: 'data', id: record.id, payload, binary }).then((count) => {
        if (!count) closeRemote(record);
      }).catch((error) => {
        report(error);
        closeRemote(record);
      }).finally(() => {
        socket.bufferedAmount -= Buffer.byteLength(payload);
        callback?.();
      });
    };
    socket.close = (code, reason) => closeRemote(record, code, reason);
    socket.terminate = () => closeRemote(record);
    sessions.set(record.id, record);
    const group = owned.get(message.room) ?? new Set();
    group.add(record);
    owned.set(message.room, group);
    attach(socket, { headers: { origin: message.origin } });
    socket.emit('message', message.join, false);
  }

  function dispatch(message) {
    const edge = edges.get(message.id);
    const record = sessions.get(message.id);
    switch (message.t) {
      case 'open': openRemote(message); break;
      case 'input': record?.socket.emit('message', message.payload, false); break;
      case 'leave': if (record) removeRemote(record); break;
      case 'heartbeat': if (record) record.seen = Date.now(); break;
      case 'close': edge?.socket.close(message.code, message.reason); break;
      case 'data':
        if (edge?.socket.readyState !== WebSocket.OPEN) break;
        if (edge.socket.bufferedAmount >= MAX_PENDING_BYTES) {
          edge.socket.close(1008, 'Downlink could not keep up');
          break;
        }
        edge.socket.send(message.binary ? Buffer.from(message.payload, 'base64') : message.payload);
        break;
    }
  }

  subscriber.on('message', (_channel, payload) => {
    try { dispatch(JSON.parse(payload)); } catch (error) { report(error); }
  });

  function accept(socket, req) {
    const id = randomUUID();
    const edge = { socket, owner: null, room: null, joining: false, pendingRate: null, misses: 0 };
    edges.set(id, edge);
    const fail = (error) => {
      if (error) report(error);
      if (socket.readyState === WebSocket.OPEN) socket.close(1013, 'Shared relay unavailable');
    };
    const pass = (message) => publish(edge.owner, { ...message, id }).then((count) => { if (!count) fail(); }).catch(fail);

    socket.on('error', () => socket.terminate());
    socket.on('message', (raw, binary) => {
      if (binary) return;
      const payload = raw.toString();
      if (edge.owner) { void pass({ t: 'input', payload }); return; }
      const message = parseMessage(payload);
      if (message?.t === 'ping' && Number.isFinite(message.ts)) {
        socket.send(JSON.stringify({ t: 'pong', ts: message.ts, now: Date.now() }));
      } else if (message?.t === 'sim') {
        edge.pendingRate = payload;
      } else if (message?.t === 'join' && !edge.joining) {
        const room = typeof message.room === 'string' ? message.room.trim().toLowerCase() : '';
        if (!ROOM_PATTERN.test(room)) {
          socket.send(JSON.stringify({ t: 'error', code: 'invalid_join', message: 'Choose a valid room ID.' }));
          return;
        }
        edge.joining = true;
        const roomKey = prefix + 'room:' + req.headers.host + ':' + room;
        void prepare().then(() => redis.eval(CLAIM, 1, roomKey, instance, LEASE_MS)).then(async (owner) => {
          if (socket.readyState !== WebSocket.OPEN) return;
          edge.room = roomKey;
          edge.owner = owner;
          // Publish open first. Later frames on this socket follow the same Redis connection.
          await pass({ t: 'open', room: roomKey, edge: instance, origin: req.headers.origin, join: payload });
          if (edge.pendingRate && socket.readyState === WebSocket.OPEN) {
            await pass({ t: 'input', payload: edge.pendingRate });
          }
        }).catch(fail);
      }
    });
    socket.once('close', () => {
      edges.delete(id);
      if (edge.owner) void publish(edge.owner, { t: 'leave', id }).catch(report);
    });
  }

  let checking = false;
  const timer = setInterval(async () => {
    if (checking || (!edges.size && !owned.size)) return;
    checking = true;
    try {
      for (const [room, records] of owned) {
        if (!await redis.eval(RENEW, 1, room, instance, LEASE_MS)) {
          for (const record of records) closeRemote(record);
          continue;
        }
        for (const record of records) if (Date.now() - record.seen > LEASE_MS) closeRemote(record);
      }
      for (const [id, edge] of edges) {
        if (!edge.owner) continue;
        const owner = await redis.get(edge.room);
        if (owner !== edge.owner || !await publish(edge.owner, { t: 'heartbeat', id })) {
          edge.socket.close(1012, 'Relay reconnecting');
        }
      }
    } catch (error) { report(error); }
    finally { checking = false; }
  }, HEARTBEAT_MS);
  timer.unref();

  return {
    accept,
    attach(handler) { attach = handler; },
    async store() { await prepare(); return redis; },
    async close() {
      clearInterval(timer);
      await Promise.allSettled([...owned.keys()].map((room) =>
        redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end; return 0", 1, room, instance)));
      redis.disconnect();
      subscriber.disconnect();
    },
  };
}
