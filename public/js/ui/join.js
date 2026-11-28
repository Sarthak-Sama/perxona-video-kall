import { LANGUAGES, ROOM_PATTERN } from '../protocol.js';

const languageOptions = Object.entries(LANGUAGES)
  .map(([code, language]) => `<option value="${code}">${language}</option>`)
  .join('');

export function mountJoin(el, onJoin) {
  el.innerHTML = `
    <form class="join-card" aria-labelledby="join-heading">
      <h1 id="join-heading">Join a call</h1>
      <p class="join-intro">Enter a shared room ID to talk through a live translated avatar.</p>
      <div class="join-fields">
        <label>Room ID
          <input name="room" placeholder="e.g. studio" autocomplete="off" autocapitalize="none"
            spellcheck="false" maxlength="40" required aria-describedby="join-room-hint">
          <span id="join-room-hint" class="field-hint">Letters, numbers, and hyphens</span>
        </label>
        <label>Display name
          <input name="name" placeholder="Your name" autocomplete="nickname" maxlength="40" required>
        </label>
        <label id="identity-option" hidden>Voice and avatar
          <select name="identityId"></select>
        </label>
        <div class="join-languages">
          <label><span data-speak-label>I speak</span>
            <select name="lang">${languageOptions}</select>
          </label>
          <label>I hear
            <select name="listenLang">${languageOptions}</select>
          </label>
        </div>
        <label class="join-mic">
          <input name="capture" type="checkbox" checked>
          <span>Use my microphone <span class="field-hint">Uncheck to join in listen-only mode.</span></span>
        </label>
      </div>
      <p class="join-error" role="alert" hidden></p>
      <button class="join-button" type="submit">Join call <span aria-hidden="true">↗</span></button>
    </form>
  `;

  const form = el.querySelector('form');
  const { room, name, lang, listenLang, capture, identityId } = form.elements;
  const speakLabel = form.querySelector('[data-speak-label]');
  const error = form.querySelector('.join-error');
  const button = form.querySelector('.join-button');
  const query = new URLSearchParams(location.search);
  const invitedRoom = query.get('room');
  if (invitedRoom && ROOM_PATTERN.test(invitedRoom)) room.value = invitedRoom;
  let storedIdentity = '';
  try { storedIdentity = localStorage.getItem('perxona-identity') || ''; } catch {}
  function setIdentities(identities) {
    identityId.replaceChildren();
    identities.forEach(({ id, name }) => identityId.add(new Option(name, id)));
    if (identities.some(({ id }) => id === storedIdentity)) identityId.value = storedIdentity;
    form.querySelector('#identity-option').hidden = identities.length < 2;
    if (identities.length === 2 && !form.matches('[aria-busy="true"]')) {
      lang.value = listenLang.value = identityId.selectedIndex === 1 ? 'ja' : 'en';
    }
  }
  identityId.addEventListener('change', () => {
    try { localStorage.setItem('perxona-identity', identityId.value); } catch {}
    const language = identityId.selectedIndex === 1 ? 'ja' : 'en';
    lang.value = listenLang.value = language;
  });
  lang.value = 'en';
  listenLang.value = 'ja';

  function setError(message) {
    error.textContent = message || '';
    error.hidden = !message;
  }

  function setBusy(busy) {
    form.setAttribute('aria-busy', busy);
    for (const control of form.elements) control.disabled = busy;
    button.firstChild.textContent = busy ? 'Joining… ' : 'Join call ';
    lang.disabled = busy || !capture.checked;
  }

  room.addEventListener('input', () => room.setCustomValidity(''));
  name.addEventListener('input', () => name.setCustomValidity(''));
  capture.addEventListener('change', () => {
    lang.disabled = !capture.checked;
    speakLabel.textContent = capture.checked ? 'I speak' : 'Microphone off';
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    setError('');
    const roomId = room.value.trim();
    const displayName = name.value.trim();

    room.setCustomValidity(ROOM_PATTERN.test(roomId) ? '' : 'Enter a room ID using letters, numbers, and hyphens.');
    name.setCustomValidity(displayName ? '' : 'Enter a display name.');
    if (!form.reportValidity()) return;

    if (identityId.value) {
      try { localStorage.setItem('perxona-identity', identityId.value); } catch {}
    }
    onJoin({ identityId: identityId.value || undefined, room: roomId, name: displayName, lang: lang.value, listenLang: listenLang.value, capture: capture.checked });
  });

  return { setBusy, setError, setIdentities };
}
