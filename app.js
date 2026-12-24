// صوت صافي — UI logic.
// Decoding, playback and A/B live here; the model runs in worker.js.

import { VERSION, resampleFloat, floatToInt16, DEFAULTS } from './pipeline.js';

// Optional tuning hook (?atten=20) — used for A/B evaluation, not shown in the UI.
const ATTN = Number(new URLSearchParams(location.search).get('atten')) || DEFAULTS.attenuationDb;

const $ = (id) => document.getElementById(id);
const SR = 48000;

const el = {
  ver: $('ver'), ver2: $('ver2'), status: $('status'), statusDot: $('statusDot'), statusTxt: $('statusTxt'),
  fatal: $('fatal'), pick: $('pick'), rec: $('rec'), loaded: $('loaded'),
  btnMic: $('btnMic'), btnFile: $('btnFile'), file: $('file'), btnStop: $('btnStop'), recTime: $('recTime'),
  abOrig: $('abOrig'), abClean: $('abClean'), play: $('play'), playIcon: $('playIcon'),
  seek: $('seek'), tCur: $('tCur'), tDur: $('tDur'), meta: $('meta'),
  btnClean: $('btnClean'), prog: $('prog'), barFill: $('barFill'), pct: $('pct'), eta: $('eta'), stage: $('stage'),
  dl: $('dl'), result: $('result'),
};

const state = {
  pcm: null, blob: null, name: '', duration: 0,
  mode: 'orig', busy: false, runId: 0,
  origUrl: null, cleanUrl: null, cleanBlob: null,
  worker: null, modelReady: false, startedAt: 0,
};

const players = { orig: new Audio(), clean: new Audio() };
for (const p of Object.values(players)) {
  p.preload = 'auto';
  p.playsInline = true;
}

el.ver.textContent = 'v' + VERSION;
el.ver2.textContent = VERSION;

/* ---------- helpers ---------- */

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
};

function setStatus(text, on = false) {
  el.statusTxt.textContent = text;
  el.statusDot.className = 'dot' + (on ? ' on' : '');
}

function fatal(msg) {
  el.fatal.textContent = msg;
  el.fatal.classList.remove('hidden');
  setStatus('مش شغال', false);
  el.btnClean.disabled = true;
}

/* ---------- wasm capability ---------- */

const SIMD_TEST = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

function hasSimd() {
  try {
    return WebAssembly.validate(SIMD_TEST);
  } catch (e) {
    return false;
  }
}

/* ---------- worker ---------- */

function ensureWorker() {
  if (state.worker) return state.worker;
  const w = new Worker('worker.js', { type: 'module' });
  w.onmessage = onWorkerMessage;
  w.onerror = (e) => fatal('حصلت مشكلة في تشغيل الموديل: ' + (e.message || 'خطأ غير معروف'));
  state.worker = w;
  return w;
}

function onWorkerMessage(ev) {
  const m = ev.data;
  if (m.type === 'boot') return;

  if (m.type === 'modelProgress') {
    setStatus(`بنزّل الموديل… ${m.pct}%`);
    return;
  }
  if (m.type === 'ready') {
    state.modelReady = true;
    setStatus('الموديل جاهز · كله على تليفونك', true);
    return;
  }
  if (m.type === 'log') {
    console.log('[worker]', m.text);
    return;
  }
  if (m.id !== state.runId) return;

  if (m.type === 'stage') {
    el.stage.textContent = m.stage === 'model' ? 'بنجهّز الموديل…' : 'بننقّي الصوت…';
    return;
  }
  if (m.type === 'progress') {
    const frac = m.total ? m.done / m.total : 0;
    const pctNum = Math.min(99.5, frac * 100);
    el.barFill.style.width = pctNum.toFixed(1) + '%';
    el.pct.textContent = Math.round(pctNum) + '%';
    const elapsed = (performance.now() - state.startedAt) / 1000;
    if (frac > 0.02) {
      const total = elapsed / frac;
      const left = Math.max(0, total - elapsed);
      el.eta.textContent = left >= 60 ? `باقي ~${Math.ceil(left / 60)} دقيقة` : `باقي ~${Math.max(1, Math.round(left))} ثانية`;
    }
    return;
  }
  if (m.type === 'done') {
    finishRun(m.wav, m.stats);
    return;
  }
  if (m.type === 'error') {
    state.busy = false;
    el.btnClean.disabled = false;
    el.btnClean.textContent = 'نقّي';
    el.prog.classList.add('hidden');
    el.result.textContent = 'التنقية وقفت: ' + m.message;
    el.result.classList.remove('hidden');
    console.error('[worker error]', m.message);
  }
}

function bootModel() {
  if (!hasSimd()) {
    fatal('المتصفح ده مش بيدعم WebAssembly SIMD، والموديل محتاجه. جرّب تحدّث Chrome أو استخدم Chrome على أندرويد.');
    return;
  }
  ensureWorker().postMessage({ type: 'warmup' });
}

/* ---------- input ---------- */

el.btnFile.addEventListener('click', () => el.file.click());
el.file.addEventListener('change', async () => {
  const f = el.file.files && el.file.files[0];
  if (!f) return;
  await loadBlob(f, f.name);
  el.file.value = '';
});

let recorder = null;
let recTimer = null;
let recStart = 0;

el.btnMic.addEventListener('click', async () => {
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    alert('التسجيل من الميكروفون مش متاح على المتصفح ده. استخدم «اختار ملف» بدل منه.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const types = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];
    const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const chunks = [];
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recorder.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(recTimer);
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      el.rec.classList.add('hidden');
      await loadBlob(blob, 'تسجيل ' + new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }));
    };
    recorder.start();
    recStart = Date.now();
    el.pick.classList.add('hidden');
    el.loaded.classList.add('hidden');
    el.rec.classList.remove('hidden');
    el.recTime.textContent = '0:00';
    recTimer = setInterval(() => {
      el.recTime.textContent = fmt((Date.now() - recStart) / 1000);
    }, 250);
  } catch (e) {
    alert('مش قادر أفتح الميكروفون: ' + e.message);
  }
});

el.btnStop.addEventListener('click', () => {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
});

/* ---------- decode ---------- */

async function decodeToInt16(blob) {
  const ab = await blob.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try {
    ctx = new AC({ sampleRate: SR });
  } catch (e) {
    ctx = new AC();
  }
  let buf;
  try {
    buf = await ctx.decodeAudioData(ab);
  } finally {
    // keep the context open until decode resolves, then free it
  }
  let mono;
  const n = buf.length;
  if (buf.numberOfChannels === 1) {
    mono = buf.getChannelData(0);
  } else {
    mono = new Float32Array(n);
    const nc = buf.numberOfChannels;
    for (let c = 0; c < nc; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / nc;
    }
  }
  if (buf.sampleRate !== SR) mono = resampleFloat(mono, buf.sampleRate, SR);
  const pcm = floatToInt16(mono);
  const dur = pcm.length / SR;
  try { await ctx.close(); } catch (e) {}
  return { pcm, dur };
}

async function loadBlob(blob, name) {
  setStatus('بنقرا الملف…');
  el.result.classList.add('hidden');
  el.dl.classList.add('hidden');
  el.prog.classList.add('hidden');
  try {
    const { pcm, dur } = await decodeToInt16(blob);
    if (!pcm.length) throw new Error('الملف فاضي');

    if (state.origUrl) URL.revokeObjectURL(state.origUrl);
    if (state.cleanUrl) URL.revokeObjectURL(state.cleanUrl);
    state.cleanUrl = null;
    state.cleanBlob = null;

    state.pcm = pcm;
    state.blob = blob;
    state.name = name || 'تسجيل';
    state.duration = dur;
    state.origUrl = URL.createObjectURL(blob);
    players.orig.src = state.origUrl;
    players.clean.removeAttribute('src');
    players.clean.load();

    el.pick.classList.add('hidden');
    el.rec.classList.add('hidden');
    el.loaded.classList.remove('hidden');
    el.abClean.disabled = true;
    el.btnClean.disabled = !state.modelReady;
    el.btnClean.textContent = state.modelReady ? 'نقّي' : 'بنجهّز الموديل…';
    setMode('orig');
    el.tDur.textContent = fmt(dur);
    el.tCur.textContent = '0:00';
    el.seek.value = 0;
    el.meta.textContent = `${fmt(dur)} · ${Math.round(pcm.length / SR / 60) >= 1 ? Math.round(dur / 60) + ' دقيقة' : Math.round(dur) + ' ثانية'}`;

    if (dur > 30 * 60) {
      el.result.textContent = `الملف طويل (${Math.round(dur / 60)} دقيقة). سيب التطبيق مفتوح في المقدمة ومتقلبش لتطبيق تاني لحد ما يخلص، وبطّاري التليفون يبقى فوق 20%.`;
      el.result.classList.remove('hidden');
    } else {
      el.result.classList.add('hidden');
    }
    setStatus(state.modelReady ? 'جاهز · اضغط نقّي' : 'بنجهّز الموديل…', state.modelReady);
  } catch (e) {
    console.error(e);
    el.pick.classList.remove('hidden');
    el.loaded.classList.add('hidden');
    setStatus('الملف مش مقروء', false);
    alert('مش عارف أقرا الملف ده على المتصفح: ' + (e.message || e.name));
  }
}

/* ---------- run ---------- */

el.btnClean.addEventListener('click', async () => {
  if (state.busy || !state.pcm) return;
  state.busy = true;
  state.runId++;
  state.startedAt = performance.now();
  el.btnClean.disabled = true;
  el.btnClean.textContent = 'بينقّي…';
  el.prog.classList.remove('hidden');
  el.dl.classList.add('hidden');
  el.result.classList.add('hidden');
  el.barFill.style.width = '0%';
  el.pct.textContent = '0%';
  el.eta.textContent = '';
  el.stage.textContent = 'بنجهّز الموديل…';
  setStatus('بينقّي…', true);

  const pcm = state.pcm;
  state.pcm = null; // transferred to the worker; re-decoded if needed again
  ensureWorker().postMessage(
    { type: 'run', id: state.runId, pcm, params: { attenuationDb: ATTN, postFilterBeta: DEFAULTS.postFilterBeta, padSec: DEFAULTS.padSec } },
    [pcm.buffer]
  );
});

function finishRun(wav, stats) {
  state.busy = false;
  el.barFill.style.width = '100%';
  el.pct.textContent = '100%';

  const blob = new Blob([wav], { type: 'audio/wav' });
  state.cleanBlob = blob;
  if (state.cleanUrl) URL.revokeObjectURL(state.cleanUrl);
  state.cleanUrl = URL.createObjectURL(blob);
  players.clean.src = state.cleanUrl;

  el.btnClean.disabled = false;
  el.btnClean.textContent = 'نقّي تاني';
  el.abClean.disabled = false;
  el.prog.classList.add('hidden');

  const base = (state.name || 'تسجيل').replace(/\.[^.]+$/, '');
  el.dl.href = state.cleanUrl;
  el.dl.download = `صوت-صافي-${base}.wav`;
  el.dl.classList.remove('hidden');

  const speed = stats.ms > 0 ? stats.seconds / (stats.ms / 1000) : 0;
  const parts = [`خلص في ${(stats.ms / 1000).toFixed(1)} ثانية`];
  if (stats.reductionDb >= 2) parts.push(`الدوشة قلّت ${stats.reductionDb} ديسيبل`);
  parts.push(`${speed.toFixed(0)}× أسرع من الوقت الحقيقي`);
  el.result.textContent = parts.join(' · ');
  el.result.classList.remove('hidden');
  setStatus('خلص · اسمع الفرق', true);

  setMode('clean');
  console.log('[stats]', JSON.stringify(stats));
  window.__lastStats = stats;
}

/* ---------- player ---------- */

function setMode(mode) {
  if (mode === 'clean' && !state.cleanUrl) return;
  const from = players[state.mode];
  const to = players[mode];
  const t = from && !isNaN(from.currentTime) ? from.currentTime : 0;
  const playing = from && !from.paused && !from.ended;
  state.mode = mode;
  el.abOrig.classList.toggle('on', mode === 'orig');
  el.abClean.classList.toggle('on', mode === 'clean');
  if (from === to) return;
  try {
    to.currentTime = Math.min(t, (to.duration || state.duration || 0) - 0.05);
  } catch (e) {}
  from.pause();
  if (playing) to.play().catch(() => {});
  updatePlayIcon();
}

el.abOrig.addEventListener('click', () => setMode('orig'));
el.abClean.addEventListener('click', () => setMode('clean'));

el.play.addEventListener('click', () => {
  const p = players[state.mode];
  if (p.paused) {
    if (state.mode === 'clean' && !state.cleanUrl) return;
    p.play().catch(() => {});
  } else {
    p.pause();
  }
});

function updatePlayIcon() {
  const p = players[state.mode];
  const playing = p && !p.paused && !p.ended;
  el.playIcon.innerHTML = playing
    ? '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>'
    : '<path d="M8 5v14l11-7z"/>';
}

el.seek.addEventListener('input', () => {
  const p = players[state.mode];
  const d = p.duration || state.duration || 0;
  if (!d) return;
  const t = (Number(el.seek.value) / 1000) * d;
  p.currentTime = t;
  el.tCur.textContent = fmt(t);
});

for (const [name, p] of Object.entries(players)) {
  p.addEventListener('timeupdate', () => {
    if (state.mode !== name) return;
    const d = p.duration || state.duration || 0;
    el.seek.value = d ? Math.round((p.currentTime / d) * 1000) : 0;
    el.tCur.textContent = fmt(p.currentTime);
  });
  p.addEventListener('play', updatePlayIcon);
  p.addEventListener('pause', updatePlayIcon);
  p.addEventListener('ended', updatePlayIcon);
}

/* ---------- pwa ---------- */

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('sw', e));
  });
}

bootModel();
