export function readIdentities(env) {
  if (!env.CALL_IDENTITIES) {
    return [{ id: 'default', name: 'Default avatar', avatarId: env.PERXONA_AVATAR_ID || '', voiceId: env.ELEVEN_VOICE_ID }];
  }
  const values = JSON.parse(env.CALL_IDENTITIES);
  if (!Array.isArray(values) || values.length !== 2) throw new Error('CALL_IDENTITIES must contain two presets.');
  const ids = new Set();
  for (const item of values) {
    if (!/^[a-z0-9-]{1,32}$/.test(item?.id ?? '') || ids.has(item.id)
      || ![item.name, item.avatarId, item.voiceId].every((value) => typeof value === 'string' && value.trim() && value.length <= 128)) {
      throw new Error('Each call preset needs a unique id, name, avatarId and voiceId.');
    }
    ids.add(item.id);
  }
  if (values[0].avatarId === values[1].avatarId || values[0].voiceId === values[1].voiceId) {
    throw new Error('The two call presets must use distinct avatars and voices.');
  }
  return values;
}
