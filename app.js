// صوت صافي — UI and job orchestration.
// Audio is decoded/recorded to disk (OPFS), cleaned segment by segment, and the
// result is assembled on disk. Memory stays flat no matter how long the lecture.

import { VERSION, resampleFloat, floatToInt16, DEFAULTS, postProcess, wavHeader } from './pipeline.js';
import * as store from './storage.js';

const $ = (id) => document.getElementById(id);
const SR = 48000;
const SEG = 60 * SR;          // 60 s per segment
const CTX = Math.round(0.5 * SR); // 0.5 s of context on each side
// ?atten= still forces a cap for experiments; otherwise each strength level
// carries its own measured setting in the worker.
const ATTN = Number(new URLSearchParams(location.search).get('atten')) || null;
const BETA = Number(new URLSearchParams(location.search).get('beta'));
const STRENGTHS = ['natural', 'medium', 'strong'];
const URL_STRENGTH = new URLSearchParams(location.search).get('mode');
const DEFAULT_STRENGTH = STRENGTHS.includes(URL_STRENGTH) ? URL_STRENGTH : 'medium';

const el = {
  ver: $('ver'), ver2: $('ver2'), status: $('status'), statusDot: $('statusDot'), statusTxt: $('statusTxt'),
  fatal: $('fatal'), pick: $('pick'), rec: $('rec'), loaded: $('loaded'), resume: $('resume'), resumeTxt: $('resumeTxt'),
  btnMic: $('btnMic'), btnFile: $('btnFile'), file: $('file'), btnStop: $('btnStop'), recTime: $('recTime'),
  abOrig: $('abOrig'), abClean: $('abClean'), play: $('play'), playIcon: $('playIcon'),
  seek: $('seek'), tCur: $('tCur'), tDur: $('tDur'), meta: $('meta'),
  btnClean: $('btnClean'), prog: $('prog'), barFill: $('barFill'), pct: $('pct'), eta: $('eta'), stage: $('stage'),
  dl: $('dl'), dlMp3: $('dlMp3'), result: $('result'),
};

const state = {
  total: 0, dur: 0, name: '', mode: 'orig', busy: false,
  origUrl: null, cleanUrl: null, mp3Url: null, modelReady: false, strength: DEFAULT_STRENGTH,
  startedAt: 0, job: null, source: null,
};

const players = { orig: new Audio(), clean: new Audio() };
for (const p of Object.values(players)) {
  p.preload = 'auto';
  p.playsInline = true;
}

el.ver.textContent = 'v' + VERSION;
el.ver2.textContent = VERSION;

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
const fmtLong = (s) => {
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h ? `${h} ساعة و${m} دقيقة` : `${m} دقيقة`;
};

function setStatus(text, on = false) {
  el.statusTxt.textContent = text;
  el.statusDot.className = 'dot' + (on ? ' on' : '');
}

function fatal(msg) {
  el.fatal.textContent = msg;
  el.fatal.classList.remove('hidden');
  setStatus('مش شغال', false);
  // طبيعي does not need the model, so it stays available even if that failed.
  el.btnClean.disabled = state.strength !== 'natural' || !state.source;
}

// طبيعي works without the model; the other two need it.
function canRun() {
  return !!state.source && (state.modelReady || state.strength === 'natural');
}

function refreshCleanButton() {
  if (state.busy) return;
  if (!state.source) return;
  const ready = state.modelReady || state.strength === 'natural';
  el.btnClean.disabled = !ready;
  el.btnClean.textContent = ready ? (state.cleanUrl ? 'نقّي تاني' : 'نقّي') : 'بنجهّز الموديل…';
}

function setStrength(s) {
  if (!STRENGTHS.includes(s)) return;
  state.strength = s;
  for (const b of document.querySelectorAll('#strength .seg3 button')) {
    b.classList.toggle('on', b.dataset.mode === s);
  }
  refreshCleanButton();
}

for (const b of document.querySelectorAll('#strength .seg3 button')) {
  b.addEventListener('click', () => { if (!state.busy) setStrength(b.dataset.mode); });
}
setStrength(DEFAULT_STRENGTH);

/* ---------- noise floor, measured on this file only ---------- */

const floorHist = { in: new Float64Array(101), out: new Float64Array(101) };

function addFloor(hist, pcm) {
  const hop = 480; // 10 ms
  for (let i = 0; i + hop <= pcm.length; i += hop) {
    let s = 0;
    for (let j = i; j < i + hop; j++) {
      const v = pcm[j] / 32768;
      s += v * v;
    }
    const db = 10 * Math.log10(s / hop + 1e-20);
    const b = Math.round(db) + 100;
    hist[b < 0 ? 0 : b > 100 ? 100 : b]++;
  }
}

function percentile(hist, p) {
  let total = 0;
  for (const v of hist) total += v;
  if (!total) return null;
  const target = total * p;
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= target) return i - 100;
  }
  return null;
}

/* ---------- worker ---------- */

let worker = null;
let reqId = 0;
const pending = new Map();

const SIMD_TEST = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

function hasSimd() {
  try { return WebAssembly.validate(SIMD_TEST); } catch (e) { return false; }
}

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker('worker.js', { type: 'module' });
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => fatal('حصلت مشكلة في تشغيل الموديل: ' + (e.message || 'خطأ'));
  return worker;
}

function call(msg, transfer) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer || []);
  });
}

function onWorkerMessage(ev) {
  const m = ev.data;
  if (m.type === 'modelProgress') { setStatus(`بنزّل الموديل… ${m.pct}%`); return; }
  if (m.type === 'ready') {
    state.modelReady = true;
    setStatus('الموديل جاهز · كله على تليفونك', true);
    refreshCleanButton();
    return;
  }
  if (m.type === 'log') { console.log('[worker]', m.text); return; }
  if (m.type === 'segDone' || m.type === 'mp3' || m.type === 'mp3init') {
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); p.resolve(m); }
    return;
  }
  if (m.type === 'error') {
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); p.reject(new Error(m.message)); }
    else {
      console.error('[worker error]', m.message);
      // The model could not be fetched (first run without internet). Say it
      // plainly instead of sitting on "getting the model ready" forever, and
      // keep طبيعي usable because it does not need the model.
      if (!state.modelReady) {
        setStatus('الموديل محتاج نت أول مرة · «طبيعي» شغال من غيره', false);
        el.fatal.textContent = 'مش قادر أنزّل الموديل. جرّب «طبيعي» — بيشتغل من غير نت.';
        el.fatal.classList.remove('hidden');
        refreshCleanButton();
      }
    }
  }
}

function bootModel() {
  if (!hasSimd()) {
    fatal('المتصفح ده مش بيدعم WebAssembly SIMD، والموديل محتاجه. حدّث Chrome.');
    return;
  }
  ensureWorker().postMessage({ type: 'warmup' });
}

/* ---------- sources ---------- */

async function wavInfo(file) {
  const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
  const dv = new DataView(head.buffer);
  if (dv.getUint32(0, true) !== 0x46464952) return null;
  let off = 12;
  let fmt = null;
  let dataOff = -1;
  let dataLen = 0;
  while (off + 8 <= head.length) {
    const id = String.fromCharCode(head[off], head[off + 1], head[off + 2], head[off + 3]);
    const size = dv.getUint32(off + 4, true);
    if (id === 'fmt ') {
      fmt = {
        format: dv.getUint16(off + 8, true),
        channels: dv.getUint16(off + 10, true),
        rate: dv.getUint32(off + 12, true),
        bits: dv.getUint16(off + 22, true),
      };
    } else if (id === 'data') {
      dataOff = off + 8;
      dataLen = size;
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || dataOff < 0) return null;
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.rate !== SR || (fmt.channels !== 1 && fmt.channels !== 2)) return null;
  const frames = Math.floor(dataLen / (2 * fmt.channels));
  return { dataOff, frames, channels: fmt.channels, total: Math.min(frames, Math.floor((file.size - dataOff) / (2 * fmt.channels))) };
}

// WAV 16-bit/48k reads straight off the file: no decode, no copy, no memory.
function wavSource(file, info) {
  return {
    totalSamples: info.total,
    async read(offset, length) {
      const start = info.dataOff + offset * 2 * info.channels;
      const bytes = length * 2 * info.channels;
      const buf = await file.slice(start, start + bytes).arrayBuffer();
      const raw = new Int16Array(buf);
      if (info.channels === 1) return raw;
      const out = new Int16Array(Math.floor(raw.length / 2));
      for (let i = 0; i < out.length; i++) out[i] = (raw[2 * i] + raw[2 * i + 1]) >> 1;
      return out;
    },
  };
}

// Reads duration without decoding the audio (cheap, works for any container).
function probeDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    a.preload = 'metadata';
    const done = (d) => { URL.revokeObjectURL(url); resolve(d); };
    a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => done(0);
    a.src = url;
  });
}

async function decodedSource(blob) {
  const ab = await blob.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try { ctx = new AC({ sampleRate: SR }); } catch (e) { ctx = new AC(); }
  const buf = await ctx.decodeAudioData(ab);
  const n = buf.length;
  let mono;
  if (buf.numberOfChannels === 1) mono = buf.getChannelData(0);
  else {
    mono = new Float32Array(n);
    const nc = buf.numberOfChannels;
    for (let c = 0; c < nc; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / nc;
    }
  }
  if (buf.sampleRate !== SR) mono = resampleFloat(mono, buf.sampleRate, SR);
  const pcm = floatToInt16(mono);
  try { await ctx.close(); } catch (e) {}
  // park it on disk so the rest of the pipeline never needs it in memory again
  const w = await store.writer('input.pcm');
  const CH = 1 << 21;
  for (let i = 0; i < pcm.length; i += CH) {
    await w.write(new Uint8Array(pcm.buffer, i * 2, Math.min(CH, pcm.length - i) * 2));
  }
  await w.close();
  return {
    totalSamples: pcm.length,
    async read(offset, length) {
      const b = await store.readSlice('input.pcm', offset * 2, length * 2);
      return new Int16Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 2));
    },
  };
}

async function pcmFileSource() {
  const size = await store.sizeOf('input.pcm');
  const totalSamples = Math.floor(size / 2);
  return {
    totalSamples,
    async read(offset, length) {
      const b = await store.readSlice('input.pcm', offset * 2, length * 2);
      return new Int16Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 2));
    },
  };
}

/* ---------- input ---------- */

el.btnFile.addEventListener('click', () => el.file.click());
el.file.addEventListener('change', async () => {
  const f = el.file.files && el.file.files[0];
  if (f) await loadFile(f);
  el.file.value = '';
});

async function loadFile(file) {
  setStatus('بنقرا الملف…');
  el.result.classList.add('hidden');
  el.dl.classList.add('hidden');
  el.dlMp3.classList.add('hidden');
  el.prog.classList.add('hidden');
  try {
    const fp = `${file.name}|${file.size}|${file.lastModified}`;
    let prev = await store.loadManifest();
    let resume = !!(prev && prev.fingerprint === fp && prev.done > 0 && (await store.sizeOf('segs.pcm')) > 0);
    if (!resume) {
      await store.clearJob();
      prev = null;
    }

    let src = null;
    const info = await wavInfo(file);
    if (info) {
      src = wavSource(file, info);
    } else {
      // a compressed file has to be decoded again, so the segments from a
      // previous run would not line up: start clean
      if (resume) {
        await store.clearJob();
        prev = null;
        resume = false;
      }
      // A compressed file is decoded in one go, so a very long one can run the
      // phone out of memory. Say so before spending the battery on it.
      const d = await probeDuration(file);
      if (d > 20 * 60) {
        const mins = Math.round(d / 60);
        const go = confirm(
          `الملف ${mins} دقيقة ومسجّل بصيغة مضغوطة (m4a/mp3). الملفات الطويلة بالصيغة دي بتتفك مرة واحدة في الذاكرة، وممكن التطبيق يقف في النص.\n\nالأضمن: سجّل من جوه التطبيق (بيتكتب على القرص جزء جزء) أو حوّل الملف لـWAV الأول.\n\nنكمّل برضه؟`
        );
        if (!go) {
          setStatus('اتلغى', false);
          el.pick.classList.remove('hidden');
          el.loaded.classList.add('hidden');
          return;
        }
      }
      src = await decodedSource(file);
    }

    const dur = src.totalSamples / SR;
    state.source = src;
    state.total = src.totalSamples;
    state.dur = dur;
    state.name = file.name || 'تسجيل';
    state.job = resume
      ? { ...prev, totalSamples: src.totalSamples }
      : { fingerprint: fp, totalSamples: src.totalSamples, done: 0, atten: ATTN || undefined };
    await store.saveManifest(state.job);

    if (state.origUrl) URL.revokeObjectURL(state.origUrl);
    state.origUrl = URL.createObjectURL(file);
    players.orig.src = state.origUrl;
    players.clean.removeAttribute('src');
    players.clean.load();
    if (state.cleanUrl) URL.revokeObjectURL(state.cleanUrl);
    state.cleanUrl = null;

    showLoaded(dur);
    if (resume) {
      const segCount = Math.ceil(src.totalSamples / SEG);
      el.result.textContent = prev.done >= segCount
        ? 'الأجزاء كلها اتعالجت — هيكمّل ضبط الصوت والترميز بس.'
        : `هيبدأ يكمّل من الجزء ${prev.done + 1} — فيه ${prev.done} جزء خلصوا قبل كده.`;
      el.result.classList.remove('hidden');
    }
  } catch (e) {
    console.error(e);
    setStatus('الملف مش مقروء', false);
    alert('مش عارف أقرا الملف ده: ' + (e.message || e.name));
  }
}

function showLoaded(dur) {
  el.pick.classList.add('hidden');
  el.rec.classList.add('hidden');
  el.resume.classList.add('hidden');
  el.loaded.classList.remove('hidden');
  el.abClean.disabled = true;
  refreshCleanButton();
  setMode('orig');
  el.tDur.textContent = fmt(dur);
  el.tCur.textContent = '0:00';
  el.seek.value = 0;
  el.meta.textContent = dur >= 60 ? `${fmt(dur)} · ${fmtLong(dur)}` : `${fmt(dur)} · ${Math.round(dur)} ثانية`;
  setStatus(state.modelReady ? 'جاهز · اضغط نقّي' : 'بنجهّز الموديل…', state.modelReady);
  if (dur > 12 * 60) {
    el.result.textContent = `تسجيل طويل (${fmtLong(dur)}). هيتحسب جزء جزء على التليفون — سيب التطبيق مفتوح في المقدمة، وبطّاري فوق 20%.`;
    el.result.classList.remove('hidden');
  }
}

/* ---------- recording ---------- */

let recCtx = null;
let recNode = null;
let recStream = null;
let recWriter = null;
let recTimer = null;
let recStart = 0;
let recSamples = 0;

el.btnMic.addEventListener('click', async () => {
  if (!navigator.mediaDevices || !window.AudioWorkletNode) {
    alert('التسجيل مش متاح على المتصفح ده. استخدم «اختار ملف».');
    return;
  }
  try {
    await store.clearJob();
    recStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    recCtx = new AudioContext({ sampleRate: SR });
    await recCtx.audioWorklet.addModule('recorder-worklet.js');
    recNode = new AudioWorkletNode(recCtx, 'pcm-recorder');
    const micSource = recCtx.createMediaStreamSource(recStream);
    micSource.connect(recNode);
    const mute = recCtx.createGain();
    mute.gain.value = 0;
    recNode.connect(mute).connect(recCtx.destination);
    recWriter = await store.writer('input.pcm');
    recSamples = 0;
    let chain = Promise.resolve();
    let sinceRotate = 0;
    const ROTATE = 30 * SR; // commit to disk every 30 s so a killed tab keeps the take
    recNode.port.onmessage = (e) => {
      window.__recBlocks = (window.__recBlocks || 0) + 1;
      const f = e.data;
      const i16 = new Int16Array(f.length);
      for (let i = 0; i < f.length; i++) {
        const v = f[i];
        i16[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
      recSamples += i16.length;
      const bytes = new Uint8Array(i16.buffer);
      chain = chain.then(async () => {
        if (!recWriter) return;
        await recWriter.write(bytes);
        sinceRotate += i16.length;
        if (sinceRotate >= ROTATE) {
          sinceRotate = 0;
          await recWriter.close();
          recWriter = await store.writer('input.pcm', true);
        }
      }).catch(() => {});
    };
    await recCtx.resume();
    console.log('[rec] ctx state', recCtx.state, 'sr', recCtx.sampleRate);
    recStart = Date.now();
    el.pick.classList.add('hidden');
    el.loaded.classList.add('hidden');
    el.resume.classList.add('hidden');
    el.rec.classList.remove('hidden');
    el.recTime.textContent = '0:00';
    recTimer = setInterval(() => {
      el.recTime.textContent = fmt((Date.now() - recStart) / 1000);
    }, 250);
  } catch (e) {
    alert('مش قادر أفتح الميكروفون: ' + e.message);
  }
});

el.btnStop.addEventListener('click', async () => {
  if (!recWriter) return;
  clearInterval(recTimer);
  try {
    recNode.port.onmessage = null;
    recNode.disconnect();
    recStream.getTracks().forEach((t) => t.stop());
    await recCtx.close();
    await new Promise((r) => setTimeout(r, 250));
    const w = recWriter;
    recWriter = null;
    await w.close();
  } catch (e) {}
  recCtx = null;
  const src = await pcmFileSource();
  state.source = src;
  state.total = src.totalSamples;
  state.dur = src.totalSamples / SR;
  state.name = 'تسجيل ' + new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  state.job = { fingerprint: 'rec|' + Date.now(), totalSamples: src.totalSamples, done: 0, atten: ATTN || undefined };
  await store.saveManifest(state.job);
  // playback of the raw take comes from disk, not memory
  if (state.origUrl) URL.revokeObjectURL(state.origUrl);
  state.origUrl = URL.createObjectURL(await store.blobOf('input.pcm'));
  players.orig.src = state.origUrl;
  showLoaded(state.dur);
});

/* ---------- the job ---------- */

el.btnClean.addEventListener('click', async () => {
  if (state.busy || !state.source) return;
  if (state.dur > 12 * 60) {
    const mins = Math.round(state.dur / 60);
    if (!confirm(`التسجيل ${mins} دقيقة. التنقية بتاخد وقت قد ما الملف طويل — تقريباً ${Math.max(1, Math.round(mins / 8))} دقيقة على تليفون متوسط. نبدأ؟`)) return;
  }
  runJob().catch((e) => {
    console.error(e);
    state.busy = false;
    el.btnClean.disabled = false;
    el.btnClean.textContent = 'نقّي';
    el.prog.classList.add('hidden');
    el.result.textContent = 'التنقية وقفت: ' + (e.message || e);
    el.result.classList.remove('hidden');
  });
});

async function runJob() {
  const src = state.source;
  const total = src.totalSamples;
  const segs = Math.ceil(total / SEG);
  const segBytes = await store.sizeOf('segs.pcm');
  let startSeg = Math.min(state.job && state.job.done ? state.job.done : 0, Math.floor(segBytes / (SEG * 2)));
  if (startSeg < 0) startSeg = 0;

  state.busy = true;
  state.startedAt = performance.now();
  el.btnClean.disabled = true;
  el.btnClean.textContent = 'بينقّي…';
  el.prog.classList.remove('hidden');
  el.dl.classList.add('hidden');
  el.dlMp3.classList.add('hidden');
  el.result.classList.add('hidden');
  setStatus('بينقّي…', true);

  ensureWorker();
  const atten = (state.job && state.job.atten) || ATTN || undefined;

  // ---- pass 1: model, one segment at a time, straight to disk
  let sumIn = 0;
  let sumOut = 0;
  let countIn = 0;
  let countOut = 0;
  let peakOut = 0;

  if (startSeg === 0) {
    await store.remove('segs.pcm');
    floorHist.in.fill(0);
    floorHist.out.fill(0);
  }

  for (let k = startSeg; k < segs; k++) {
    const start = k * SEG;
    const len = Math.min(SEG, total - start);
    const c0 = Math.max(0, start - CTX);
    const c1 = Math.min(total, start + len + CTX);
    const chunk = await src.read(c0, c1 - c0);
    const trimStart = start - c0;

    for (let i = 0; i < len; i++) {
      const v = chunk[trimStart + i] / 32768;
      sumIn += v * v;
    }
    countIn += len;

    addFloor(floorHist.in, chunk.subarray(trimStart, trimStart + len));

    const r = await call(
      {
        type: 'seg',
        index: k,
        pcm: chunk,
        trimStart,
        trimLen: len,
        atten,
        beta: Number.isFinite(BETA) ? BETA : undefined,
        mode: state.strength,
      },
      [chunk.buffer]
    );
    const out = r.pcm;
    const slice = new Uint8Array(out.buffer, trimStart * 2, len * 2);
    // One writer per segment, closed immediately: if the tab dies, every
    // finished segment is already on disk and the manifest matches it.
    const w = await store.writer('segs.pcm', k > 0);
    await w.write(slice);
    await w.close();

    for (let i = 0; i < len; i++) {
      const v = out[trimStart + i] / 32768;
      sumOut += v * v;
      const a = v < 0 ? -v : v;
      if (a > peakOut) peakOut = a;
    }
    countOut += len;

    const frac = (k + 1 - startSeg) / (segs - startSeg);
    updateProgress(frac * 0.85, `بننقّي الصوت… جزء ${k + 1} من ${segs}`);
    if (state.job) {
      state.job.done = k + 1;
      await store.saveManifest(state.job);
    }
    await new Promise((r2) => setTimeout(r2, 0));
  }
  // ---- pass 1 done; segments are on disk and the manifest matches them

  // ---- level: match the whole file, never into clipping
  let gainDb = 0;
  if (countIn && countOut) {
    const rmsIn = Math.sqrt(sumIn / countIn);
    const rmsOut = Math.sqrt(sumOut / countOut);
    if (rmsOut > 0) {
      let gain = rmsIn / rmsOut;
      if (peakOut > 0) gain = Math.min(gain, 0.92 / peakOut);
      gain = Math.min(4, Math.max(0.5, gain));
      gainDb = 20 * Math.log10(gain);
      if (Math.abs(gainDb) < 0.2) gainDb = 0;
    }
  }

  // ---- pass 2: gate + level + limiter + encode, still one segment at a time
  const wantMp3 = true;
  let wavW = await store.writer('out.wav');
  await wavW.write(wavHeader(total * 2, SR));
  let mp3W = null;
  if (wantMp3) {
    mp3W = await store.writer('out.mp3');
    await call({ type: 'mp3init', bitrate: 96 });
  }

  let offset = 0;
  for (let k = 0; k < segs; k++) {
    const len = Math.min(SEG, total - offset);
    const raw = await store.readSlice('segs.pcm', offset * 2, len * 2);
    const view = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 2));
    postProcess(view, { gainDb, gate: DEFAULTS.gate });
    addFloor(floorHist.out, view);
    await wavW.write(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    if (mp3W) {
      const r = await call({ type: 'mp3', pcm: view }, [view.buffer]);
      if (r.bytes && r.bytes.length) await mp3W.write(new Uint8Array(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength));
    }
    offset += len;
    updateProgress(0.85 + 0.15 * ((k + 1) / segs), `بنظبط الصوت… جزء ${k + 1} من ${segs}`);
  }
  if (mp3W) {
    const r = await call({ type: 'mp3end' });
    if (r.bytes && r.bytes.length) await mp3W.write(new Uint8Array(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength));
    await mp3W.close();
  }
  await wavW.close();
  await store.remove('segs.pcm');

  const ms = performance.now() - state.startedAt;
  const wavFile = await store.blobOf('out.wav');
  const mp3File = wantMp3 ? await store.blobOf('out.mp3') : null;
  if (state.cleanUrl) URL.revokeObjectURL(state.cleanUrl);
  state.cleanUrl = URL.createObjectURL(wavFile);
  players.clean.src = state.cleanUrl;

  const base = (state.name || 'تسجيل').replace(/\.[^.]+$/, '');
  el.dl.href = state.cleanUrl;
  el.dl.download = `صوت-صافي-${base}.wav`;
  el.dl.classList.remove('hidden');
  if (mp3File) {
    if (state.mp3Url) URL.revokeObjectURL(state.mp3Url);
    state.mp3Url = URL.createObjectURL(mp3File);
    el.dlMp3.href = state.mp3Url;
    el.dlMp3.download = `صوت-صافي-${base}.mp3`;
    el.dlMp3.classList.remove('hidden');
  }

  state.busy = false;
  el.btnClean.disabled = false;
  el.btnClean.textContent = 'نقّي تاني';
  el.abClean.disabled = false;
  el.prog.classList.add('hidden');
  setMode('clean');

  const speed = ms > 0 ? state.dur / (ms / 1000) : 0;
  const mb = mp3File ? Math.round(mp3File.size / 1e6) : 0;
  // The reduction number belongs to this file: it is the drop in its own noise
  // floor, input vs output. If either floor could not be measured, say nothing.
  const fin = percentile(floorHist.in, 0.1);
  const fout = percentile(floorHist.out, 0.1);
  let dropDb = null;
  if (fin !== null && fout !== null && fin < -20 && fout < 0) {
    const d = Math.round(fin - fout);
    if (d >= 3) dropDb = d;
  }
  const dropText = dropDb !== null ? ` · الدوشة قلّت ${dropDb} ديسيبل` : '';

  el.result.textContent = `خلص في ${fmt(Math.round(ms / 1000))} · ${speed.toFixed(0)}× أسرع من الوقت الحقيقي` +
    (mp3File ? ` · MP3 ${mb} ميجا` : '') + dropText;
  el.result.classList.remove('hidden');
  setStatus('خلص · اسمع الفرق', true);
  window.__lastStats = {
    ms: Math.round(ms), gainDb: Math.round(gainDb * 10) / 10, segments: segs, speed: Math.round(speed),
    mp3Bytes: mp3File ? mp3File.size : 0, wavBytes: wavFile.size,
    strength: state.strength, floorInDb: fin, floorOutDb: fout, dropDb,
  };
  console.log('[stats]', JSON.stringify(window.__lastStats));
  await store.remove('input.pcm');
}

function updateProgress(frac, stage) {
  const pct = Math.min(99.5, frac * 100);
  el.barFill.style.width = pct.toFixed(1) + '%';
  el.pct.textContent = Math.round(pct) + '%';
  const elapsed = (performance.now() - state.startedAt) / 1000;
  if (frac > 0.02) {
    const left = Math.max(0, elapsed / frac - elapsed);
    el.eta.textContent = left >= 90 ? `باقي ~${Math.round(left / 60)} دقيقة` : `باقي ~${Math.max(1, Math.round(left))} ثانية`;
  }
  if (stage) el.stage.textContent = stage;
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
  try { to.currentTime = Math.min(t, (to.duration || state.dur || 0) - 0.05); } catch (e) {}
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
  } else p.pause();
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
  const d = p.duration || state.dur || 0;
  if (!d) return;
  const t = (Number(el.seek.value) / 1000) * d;
  p.currentTime = t;
  el.tCur.textContent = fmt(t);
});

for (const [name, p] of Object.entries(players)) {
  p.addEventListener('timeupdate', () => {
    if (state.mode !== name) return;
    const d = p.duration || state.dur || 0;
    el.seek.value = d ? Math.round((p.currentTime / d) * 1000) : 0;
    el.tCur.textContent = fmt(p.currentTime);
  });
  p.addEventListener('play', updatePlayIcon);
  p.addEventListener('pause', updatePlayIcon);
  p.addEventListener('ended', updatePlayIcon);
}

/* ---------- resume ---------- */

async function checkResume() {
  const m = await store.loadManifest();
  if (!m || !m.done || !m.totalSamples) return;
  const segs = Math.ceil(m.totalSamples / SEG);
  if (m.done >= segs) return;
  const size = await store.sizeOf('segs.pcm');
  if (!size) return;
  el.resumeTxt.textContent = `فيه شغل متوقف (${m.done} من ${segs} جزء). اختار نفس الملف عشان نكمّل من غير ما نبدأ من الأول.`;
  el.resume.classList.remove('hidden');
}

/* ---------- pwa ---------- */

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('sw', e));
  });
}

bootModel();
checkResume();
