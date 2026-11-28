const MAX_WAITING = 2;

function notify(callback, ...args) {
  try {
    callback(...args);
  } catch {
    // A status observer cannot block audio playback.
  }
}

export function createPlaybackQueue({ play, onError = () => {}, onDrop = () => {} }) {
  const pending = [];
  let playing = false;

  async function drain() {
    if (playing) return;
    playing = true;
    try {
      while (pending.length) {
        const item = pending.shift();
        try {
          await play(item);
        } catch (error) {
          notify(onError, error, item);
        }
      }
    } finally {
      playing = false;
    }
  }

  return {
    push(item) {
      pending.push(item);
      if (pending.length > MAX_WAITING) notify(onDrop, pending.shift());
      void drain();
    },
    clear() { pending.length = 0; },
  };
}
