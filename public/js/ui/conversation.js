export function mountConversation(panel, { clarify, confirm }) {
  const history = panel.querySelector('#line-history');
  const empty = panel.querySelector('#line-empty');
  const flagged = panel.querySelector('#flagged-line');
  const meeting = panel.querySelector('#meeting-card');
  const button = panel.querySelector('#confirm-meeting');
  const lines = new Map();
  let revision;
  let agreement;

  function caption(line) {
    if (lines.has(line.lineId)) return;
    const row = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = line.own ? 'You' : line.speaker;
    const text = document.createElement('p');
    text.lang = line.lang;
    text.textContent = line.text;
    const original = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Original';
    const source = document.createElement('p');
    source.lang = line.srcLang;
    source.textContent = line.src;
    original.append(summary, source);
    const status = document.createElement('span');
    status.className = 'line-status';
    status.textContent = line.own ? '' : 'Audio pending';
    const flag = document.createElement('button');
    flag.type = 'button';
    flag.textContent = 'Clarify';
    flag.addEventListener('click', () => clarify(line.lineId));
    row.append(name);
    if (line.fallback) {
      const label = document.createElement('span');
      label.className = 'line-fallback';
      label.textContent = line.srcLang === 'ja' ? 'Original Japanese · translation unavailable' : 'Original English · translation unavailable';
      row.append(label);
    }
    row.append(text, original, status, flag);
    lines.set(line.lineId, { row, status, pending: !line.own });
    history.prepend(row);
    if (lines.size > 12) {
      const oldest = lines.keys().next().value;
      lines.get(oldest).row.remove();
      lines.delete(oldest);
    }
    empty.hidden = true;
  }

  function audio(lineId, state) {
    const entry = lines.get(lineId);
    if (!entry) return;
    entry.pending = state === 'playing';
    entry.status.textContent = {
      playing: 'Playing', played: 'Played', unavailable: 'Audio unavailable', skipped: 'Audio skipped',
    }[state] || '';
  }

  function clarification(message) {
    for (const [id, entry] of lines) {
      if (entry.pending) audio(id, 'skipped');
      entry.row.classList.toggle('is-flagged', id === message.lineId);
    }
    flagged.textContent = message.by + ' asked to clarify: ' + message.text;
    flagged.hidden = false;
  }

  function updateMeeting(state) {
    revision = state.revision;
    if (state.confirmedCount === 2 && state.place && state.time) agreement = state;
    else if (agreement && state.revision !== agreement.revision) agreement = undefined;
    for (const field of ['place', 'time']) {
      for (const language of ['en', 'ja']) {
        meeting.querySelector('[data-field="' + field + '-' + language + '"]').textContent = state[field]?.[language] || '—';
      }
    }
    meeting.querySelector('#meeting-status').textContent = state.updating ? 'Checking the latest reply…'
      : state.confirmedCount === 2 ? 'Agreed by both callers'
      : state.youConfirmed ? 'Waiting for the other caller'
      : state.confirmedCount === 1 ? 'The other caller confirmed' : '';
    button.disabled = !state.place || !state.time || state.youConfirmed || state.updating;
  }

  button.addEventListener('click', () => confirm(revision));

  return {
    caption, audio, clarification, updateMeeting,
    hasAgreement: () => Boolean(agreement),
    clear({ keepAgreement = false } = {}) {
      lines.clear();
      history.replaceChildren();
      flagged.hidden = true;
      empty.hidden = false;
      if (!keepAgreement) agreement = undefined;
      updateMeeting(agreement ? { ...agreement, updating: false, youConfirmed: true } : { confirmedCount: 0 });
    },
  };
}
