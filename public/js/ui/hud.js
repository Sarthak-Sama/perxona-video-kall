import { SIM_RATES } from '../protocol.js';

const VIDEO_KBPS = 2000;
const WINDOW_SECONDS = 60;
const CLOCK_TOLERANCE_MS = 25;
const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const segments = [
  { key: 'stt', label: 'STT', start: 'tEnd', end: 'tCommit', hint: 'End of speech to transcript commit' },
  { key: 'uplink', label: 'Uplink', start: 'tCommit', end: 'tRecv', crossClock: true, hint: 'Transcript commit to relay receipt' },
  { key: 'llm', label: 'LLM', start: 'tRecv', end: 'tLlm', hint: 'Relay receipt to translation ready' },
  { key: 'tts', label: 'TTS', start: 'tLlm', end: 'tTts', hint: 'Translation ready to synthesized speech ready' },
  { key: 'queue', label: 'Relay queue', start: 'tTts', end: 'tSend', hint: 'Synthesized speech ready to downlink enqueue' },
  { key: 'downlink', label: 'Downlink', start: 'tSend', end: 'tReceived', crossClock: true, hint: 'Downlink enqueue to complete audio received' },
  { key: 'play', label: 'Audio start', start: 'tReceived', end: 'playStart', hint: 'Complete audio received to playback start' },
];
let updateLatency;

function duration(latency, start, end, crossClock = false) {
  const from = latency?.[start];
  const to = latency?.[end];
  if (!Number.isFinite(from) || !Number.isFinite(to)) return '—';
  const delta = to - from;
  const minimum = crossClock ? -CLOCK_TOLERANCE_MS : 0;
  return delta >= minimum ? `${integer.format(Math.max(0, delta))} ms` : '—';
}

function drawTraffic(canvas, context, samples) {
  const { width, height } = canvas;
  context.clearRect(0, 0, width, height);
  context.strokeStyle = '#29343e';
  context.lineWidth = 1;
  for (const fraction of [0.25, 0.5, 0.75]) {
    context.beginPath();
    context.moveTo(0, height * fraction);
    context.lineTo(width, height * fraction);
    context.stroke();
  }

  if (!samples.length) return;
  const end = samples.at(-1).elapsedSeconds;
  const scale = Math.max(1, ...samples.map(({ inKbps, outKbps }) => Math.max(inKbps, outKbps)));
  for (const [metric, color] of [['inKbps', '#bdfb79'], ['outKbps', '#77ccef']]) {
    context.beginPath();
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = 3;
    context.lineJoin = 'round';
    context.lineCap = 'round';
    samples.forEach((sample, index) => {
      const x = 3 + (1 - (end - sample.elapsedSeconds) / WINDOW_SECONDS) * (width - 6);
      const y = height - 4 - sample[metric] / scale * (height - 8);
      if (samples.length === 1) context.arc(x, y, 3, 0, Math.PI * 2);
      else if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    if (samples.length === 1) context.fill();
    else context.stroke();
  }
}

export function hudLatency(latency) {
  updateLatency?.(latency);
}

export function mountHud(el, net) {
  el.innerHTML = `
    <div class="hud-card">
      <header class="hud-header">
        <h2>Call metrics</h2>
        <span class="hud-status"><span data-slot="connection">Offline</span></span>
      </header>
      <section class="hud-section hud-comparison" aria-labelledby="hud-bandwidth">
        <h3 id="hud-bandwidth">Received bandwidth</h3>
        <p class="hud-saving"><strong data-slot="saved">—</strong> <span>saved</span></p>
        <div class="hud-bar-label"><span>This call (average)</span><strong data-slot="in">—</strong></div>
        <div class="hud-bar" aria-hidden="true"><span data-slot="bar"></span></div>
        <div class="hud-bar-label"><span>720p WebRTC</span><strong>2,000 kbps</strong></div>
        <div class="hud-bar hud-bar-baseline" aria-hidden="true"><span></span></div>
        <div class="hud-transfer"><span>Received so far</span><strong data-slot="cumulative">—</strong></div>
        <p class="hud-note">Relay traffic only. Microphone-to-provider traffic is excluded.</p>
      </section>
      <section class="hud-section" aria-labelledby="hud-traffic">
        <div class="hud-section-heading">
          <h3 id="hud-traffic">Live traffic</h3>
          <span>Last 60 s</span>
        </div>
        <div class="hud-traffic-values">
          <div class="traffic-in"><span>Inbound</span><strong data-slot="live-in">—</strong></div>
          <div class="traffic-out"><span>Outbound</span><strong data-slot="out">—</strong></div>
        </div>
        <canvas class="hud-sparkline" width="640" height="104" role="img"
          aria-label="Inbound and outbound traffic over the last 60 seconds. Waiting for samples."></canvas>
        <dl class="hud-details">
          <div><dt>Text</dt><dd data-slot="text">—</dd></div>
          <div><dt>Audio</dt><dd data-slot="audio">—</dd></div>
          <div><dt>Relay RTT</dt><dd data-slot="rtt">—</dd></div>
        </dl>
      </section>
      <section class="hud-section" aria-labelledby="hud-latency">
        <div class="hud-section-heading">
          <h3 id="hud-latency">Utterance latency</h3>
          <span>Latest</span>
        </div>
        <p class="hud-latency"><strong data-slot="latency">—</strong> <span>speech end to playback</span></p>
        <dl class="hud-details hud-latency-steps">
          ${segments.map(({ key, label, hint }) => `
            <div title="${hint}"><dt>${label}</dt><dd data-slot="${key}">—</dd></div>
          `).join('')}
        </dl>
      </section>
      <div class="hud-section hud-simulator">
        <label for="hud-sim">Link simulator</label>
        <select id="hud-sim" aria-describedby="hud-sim-hint" disabled>
          ${SIM_RATES.map((rate) => `<option value="${rate}">${rate ? `${rate} kbps` : 'Off'}</option>`).join('')}
        </select>
        <span id="hud-sim-hint" class="visually-hidden">Limits the relay downlink to this device.</span>
      </div>
    </div>
  `;

  const slots = Object.fromEntries([...el.querySelectorAll('[data-slot]')].map((slot) => [slot.dataset.slot, slot]));
  const canvas = el.querySelector('canvas');
  const context = canvas.getContext('2d');
  const simulator = el.querySelector('select');
  let simulatorRate = 0;
  let samples = [];

  const showLatency = (latency) => {
    const total = duration(latency, 'tEnd', 'playStart', true);
    slots.latency.textContent = latency?.estimated && total !== '—' ? `≈${total}` : total;
    for (const { key, start, end, crossClock } of segments) {
      slots[key].textContent = duration(latency, start, end, crossClock);
    }
  };
  updateLatency = showLatency;

  function renderStats(stats) {
    const inKbps = stats ? `${decimal.format(stats.inKbps)} kbps` : '—';
    const outKbps = stats ? `${decimal.format(stats.outKbps)} kbps` : '—';
    const averageKbps = stats?.elapsedSeconds > 0 ? stats.inBytes * 8 / (1000 * stats.elapsedSeconds) : 0;
    slots.in.textContent = stats ? `${decimal.format(averageKbps)} kbps` : '—';
    slots['live-in'].textContent = inKbps;
    slots.out.textContent = outKbps;
    slots.saved.textContent = stats ? `${decimal.format((1 - averageKbps / VIDEO_KBPS) * 100)}%` : '—';
    slots.bar.style.width = stats ? `${Math.min(100, averageKbps / VIDEO_KBPS * 100)}%` : '0%';
    slots.cumulative.textContent = stats
      ? `${decimal.format(stats.inBytes / 1000)} KB / ${decimal.format(VIDEO_KBPS * stats.elapsedSeconds / 8)} KB`
      : '—';
    slots.text.textContent = stats ? `${integer.format(stats.textBytes)} B` : '—';
    slots.audio.textContent = stats ? `${integer.format(stats.audioBytes)} B` : '—';
    slots.rtt.textContent = Number.isFinite(stats?.rtt) ? `${integer.format(stats.rtt)} ms` : '—';

    if (stats) {
      samples = samples.filter((sample) => stats.elapsedSeconds - sample.elapsedSeconds <= WINDOW_SECONDS);
      samples.push(stats);
    } else {
      samples = [];
    }
    if (context) drawTraffic(canvas, context, samples);
    canvas.setAttribute('aria-label', stats
      ? `Inbound and outbound traffic over the last 60 seconds. Latest inbound ${inKbps}, outbound ${outKbps}.`
      : 'Inbound and outbound traffic over the last 60 seconds. Waiting for samples.');
  }

  simulator.addEventListener('change', () => {
    const kbps = Number(simulator.value);
    if (!SIM_RATES.includes(kbps)) {
      simulator.value = String(simulatorRate);
      return;
    }
    simulatorRate = kbps;
    net.send({ t: 'sim', kbps });
  });

  const unsubscribeStats = net.onStats(renderStats);
  const unsubscribeState = net.onState?.((state) => {
    const connected = state === 'open';
    simulator.disabled = !connected;
    slots.connection.textContent = connected ? 'Connected' : state === 'connecting' ? 'Connecting' : 'Offline';
    slots.connection.parentElement.classList.toggle('is-connected', connected);
    if (connected && simulatorRate) net.send({ t: 'sim', kbps: simulatorRate });
    if (state === 'connecting' || state === 'closed') {
      renderStats(null);
      showLatency(null);
    }
  });
  simulator.disabled = Boolean(net.onState);
  renderStats(null);

  return {
    resetLatency: () => showLatency(null),
    resetSimulator() {
      simulatorRate = 0;
      simulator.value = '0';
      net.send({ t: 'sim', kbps: 0 });
    },
    dispose() {
      unsubscribeStats?.();
      unsubscribeState?.();
      if (updateLatency === showLatency) updateLatency = undefined;
    },
  };
}
