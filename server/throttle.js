import { WebSocket } from 'ws';

const MAX_BUFFERED_BYTES = 512 * 1024;
const MAX_QUEUED_SPEECH = 2;

export function wireBytes(data) {
  const length = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  const header = length < 126 ? 2 : length <= 0xffff ? 4 : 10;
  return header + length;
}

export function createDownlink(socket) {
  const queue = [];
  let bytesQueued = 0;
  let speechQueued = 0;
  let bytesPerMs = 0;
  let credit = 0;
  let updatedAt = performance.now();
  let timer;

  function updateCredit() {
    const now = performance.now();
    credit = Math.min(queue[0]?.bytes ?? 0, credit + (now - updatedAt) * bytesPerMs);
    updatedAt = now;
  }

  function write(data) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount >= MAX_BUFFERED_BYTES) {
      socket.close(1008, 'Downlink could not keep up');
      return false;
    }
    socket.send(data, () => {});
    return true;
  }

  function pump() {
    clearTimeout(timer);
    updateCredit();
    while (queue.length) {
      const next = queue[0];
      const valid = next.current();
      if (valid && bytesPerMs && credit < next.bytes) {
        timer = setTimeout(pump, Math.max(1, Math.ceil((next.bytes - credit) / bytesPerMs)));
        return;
      }
      queue.shift();
      bytesQueued -= next.bytes;
      if (next.speechEnd) speechQueued--;
      if (valid && write(next.data) && bytesPerMs) credit -= next.bytes;
    }
    credit = Math.min(0, credit);
  }

  function enqueue(frames, current, speech = false, priority = false) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    pump();
    if (speech && speechQueued >= MAX_QUEUED_SPEECH) return false;
    const entries = frames.map((data) => ({ data, bytes: wireBytes(data), current, speech }));
    const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (bytesQueued + bytes > MAX_BUFFERED_BYTES) return false;
    if (speech) {
      entries.at(-1).speechEnd = true;
      speechQueued++;
    }
    const firstSpeech = priority ? queue.findIndex((entry) => entry.speech) : -1;
    if (firstSpeech < 0) queue.push(...entries);
    else queue.splice(firstSpeech, 0, ...entries);
    bytesQueued += bytes;
    pump();
    return true;
  }

  return {
    send(data, current = () => true) {
      return enqueue([data], current);
    },

    sendCaption(data, current) {
      return enqueue([data], current, false, true);
    },

    sendSpeech(metadata, audio, current) {
      return enqueue([metadata, audio], current, true);
    },

    sendUrgent(data) {
      updateCredit();
      // Clock and failure notifications bypass the speech queue but consume link capacity.
      if (write(data) && bytesPerMs) credit -= wireBytes(data);
      pump();
    },

    setRate(kbps) {
      const nextRate = kbps / 8;
      if (bytesPerMs === nextRate) return;
      updateCredit();
      bytesPerMs = nextRate;
      if (!bytesPerMs) credit = 0;
      pump();
    },

    discardStale() {
      pump();
    },

    close() {
      clearTimeout(timer);
      queue.length = 0;
      bytesQueued = 0;
      speechQueued = 0;
    },
  };
}
