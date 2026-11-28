export function createRooms() {
  const rooms = new Map();
  let nextPairId = 1;

  return {
    join(client, room) {
      const members = rooms.get(room) ?? new Set();
      if (members.size === 2) return false;
      const [peer] = members;
      members.add(client);
      rooms.set(room, members);
      client.room = room;

      if (peer) {
        const call = { id: nextPairId++, lifetime: new AbortController() };
        client.call = peer.call = call;
        client.peer = peer;
        peer.peer = client;
      }
      return true;
    },

    leave(client) {
      const members = rooms.get(client.room);
      if (!members) return null;
      members.delete(client);
      if (members.size === 0) rooms.delete(client.room);

      const peer = client.peer;
      client.call?.lifetime.abort();
      client.room = client.peer = client.call = null;
      client.utterances = [];
      if (peer) {
        peer.peer = peer.call = null;
        peer.utterances = [];
      }
      return peer;
    },
  };
}
