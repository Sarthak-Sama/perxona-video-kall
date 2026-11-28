export function applyAvatarEffect(presenter, method, ...args) {
  try {
    presenter?.[method]?.(...args);
  } catch {
    // A broken avatar must not interrupt audible playback.
  }
}

export function startEmotion(presenter, emotion) {
  const happy = emotion === 'happy';
  // Acknowledge a nod with a local expression. playMotion may resolve an asset over the network.
  const relaxed = emotion === 'nod';
  if (happy) applyAvatarEffect(presenter, 'setExpressionWeight', 'happy', 0.55);
  if (relaxed) applyAvatarEffect(presenter, 'setExpressionWeight', 'relaxed', 0.3);
  if (emotion === 'thinking') applyAvatarEffect(presenter, 'setThinking', true);

  return () => {
    if (happy) applyAvatarEffect(presenter, 'setExpressionWeight', 'happy', 0);
    if (relaxed) applyAvatarEffect(presenter, 'setExpressionWeight', 'relaxed', 0);
    if (emotion === 'thinking') applyAvatarEffect(presenter, 'setThinking', false);
  };
}
