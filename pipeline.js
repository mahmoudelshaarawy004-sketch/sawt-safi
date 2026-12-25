// صوت صافي — core audio pipeline.
// Runs inside a Web Worker. No DOM, no network, no uploads.
//
// Chain:  Int16 PCM (48 kHz mono)  ->  DeepFilterNet3, one 480-sample frame at a
// time  ->  20 ms delay alignment  ->  soft silence gate  ->  loudness match
// ->  peak limiter  ->  WAV bytes.
//
// Everything is done in place on two Int16 buffers, so a 30-minute lecture needs
// ~350 MB instead of the ~1 GB a float pipeline would need.

export const SR = 48000;
export const VERSION = '1.2.0';

// DeepFilterNet3 latency in samples at 48 kHz (2 frames). Measured, not assumed:
// cross-correlation of input vs output on the shipped wasm build.
export const DF_DELAY = 1440;

export const DEFAULTS = {
  attenuationDb: 20, // measured: 30 dB loses words, 20 keeps them (see report)
  postFilterBeta: 0.02,
  padSec: 0.3, // lead-in so the opening word is not swallowed
  gate: { extraDb: 6, floorOffsetDb: 4, holdMs: 400, closeMs: 400, openMs: 20 },
  levelMatch: true,
};

// Catmull-Rom cubic resampler. Only used when the browser gives us a rate other
// than 48 kHz (44.1 kHz mp3, some Android decoders).
export function resampleFloat(x, srIn, srOut) {
  if (srIn === srOut) return x;
  const ratio = srOut / srIn;
  const n = Math.floor(x.length * ratio);
  const out = new Float32Array(n);
  const last = x.length - 1;
  for (let i = 0; i < n; i++) {
    const t = i / ratio;
    const i1 = Math.floor(t);
    const f = t - i1;
    const p0 = x[Math.min(Math.max(i1 - 1, 0), last)];
    const p1 = x[Math.min(Math.max(i1, 0), last)];
    const p2 = x[Math.min(Math.max(i1 + 1, 0), last)];
    const p3 = x[Math.min(Math.max(i1 + 2, 0), last)];
    out[i] = p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
  }
  return out;
}

export function floatToInt16(x) {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let v = x[i];
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    out[i] = Math.round(v * 32767);
  }
  return out;
}

function writeWavHeader(view, dataBytes, sampleRate) {
  const set = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  set(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  set(8, 'WAVE');
  set(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  set(36, 'data');
  view.setUint32(40, dataBytes, true);
}

function levelDbOfFrames(view, hop) {
  const nF = Math.ceil(view.length / hop);
  const lvl = new Float32Array(nF);
  for (let f = 0; f < nF; f++) {
    const a = f * hop;
    const b = Math.min(a + hop, view.length);
    let s = 0;
    for (let i = a; i < b; i++) {
      const v = view[i] / 32768;
      s += v * v;
    }
    lvl[f] = 10 * Math.log10(s / Math.max(1, b - a) + 1e-12);
  }
  return lvl;
}

function percentile(arr, p) {
  const s = Float32Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))];
}

// Soft silence gate. Closes slowly over long pauses that sit under the measured
// noise floor, opens in ~20 ms so word onsets are never clipped. It never mutes
// outright: extra attenuation is capped at extraDb.
function applyGate(view, opts) {
  const { extraDb, floorOffsetDb, holdMs, closeMs, openMs } = opts;
  const hop = 240; // 5 ms
  const lvl = levelDbOfFrames(view, hop);
  const floorDb = percentile(lvl, 0.2);
  const thrDb = floorDb + floorOffsetDb;
  const gMin = Math.pow(10, -extraDb / 20);
  const holdFrames = Math.round(holdMs / (hop / (SR / 1000)));

  const target = new Float32Array(lvl.length);
  let hold = 0;
  for (let f = 0; f < lvl.length; f++) {
    const below = lvl[f] < thrDb;
    if (!below) hold = holdFrames;
    else if (hold > 0) hold--;
    target[f] = below && hold === 0 ? gMin : 1;
  }

  const openCoef = Math.exp(-1 / ((SR * openMs) / 1000));
  const closeCoef = Math.exp(-1 / ((SR * closeMs) / 1000));
  let g = 1;
  for (let i = 0; i < view.length; i++) {
    const f = Math.min(target.length - 1, (i / hop) | 0);
    const t = target[f];
    const c = t > g ? openCoef : closeCoef;
    g = c * g + (1 - c) * t;
    if (g !== 1) view[i] = Math.max(-32768, Math.min(32767, Math.round(view[i] * g)));
  }
  return { floorDb, thrDb };
}

function rmsInt16(view) {
  let sum = 0;
  for (let i = 0; i < view.length; i++) {
    const v = view[i] / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / Math.max(1, view.length));
}

function speechRms(view) {
  const hop = 480;
  const lvl = levelDbOfFrames(view, hop);
  const peak = Math.max(...lvl.subarray(0, Math.min(lvl.length, 20000)));
  let sum = 0;
  let n = 0;
  for (let f = 0; f < lvl.length; f++) {
    if (lvl[f] > peak - 35) {
      const a = f * hop;
      const b = Math.min(a + hop, view.length);
      for (let i = a; i < b; i++) {
        const v = view[i] / 32768;
        sum += v * v;
      }
      n += b - a;
    }
  }
  return n ? Math.sqrt(sum / n) : 0;
}

function peakLimit(view, knee = 0.89, ceiling = 0.98) {
  let peak = 0;
  for (let i = 0; i < view.length; i++) {
    const a = Math.abs(view[i]) / 32768;
    if (a > peak) peak = a;
  }
  if (peak <= ceiling) return 0;
  const k = knee * 32768;
  const c = ceiling * 32768;
  for (let i = 0; i < view.length; i++) {
    const v = view[i];
    const a = Math.abs(v);
    if (a > k) {
      const shaped = k + (c - k) * Math.tanh((a - k) / (c - k));
      view[i] = Math.round(v < 0 ? -shaped : shaped);
    }
  }
  return peak;
}

// Gate + loudness + limiter for one finished segment. Used by the long-file
// path, where each segment is written to disk as soon as it is clean.
export function postProcess(view, { gainDb = 0, gate = null } = {}) {
  const lvl = levelDbOfFrames(view, 240);
  const separationDb = percentile(lvl, 0.5) - percentile(lvl, 0.2);
  let gateUsed = false;
  if (gate && separationDb >= 12) {
    applyGate(view, gate);
    gateUsed = true;
  }
  if (gainDb) {
    const g = Math.pow(10, gainDb / 20);
    for (let i = 0; i < view.length; i++) {
      const v = Math.round(view[i] * g);
      view[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    }
  }
  peakLimit(view);
  return { gateUsed, separationDb: Math.round(separationDb * 10) / 10 };
}

export function wavHeader(dataBytes, sampleRate = SR) {
  const buf = new ArrayBuffer(44);
  writeWavHeader(new DataView(buf), dataBytes, sampleRate);
  return new Uint8Array(buf);
}

// ---------- DSP-only path (no model) ----------
// Safe by construction: it can lower noise but it cannot invent or eat words.
function biquadCoefs(type, f0, Q, gainDb) {
  const w0 = (2 * Math.PI * f0) / SR;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * Q);
  const A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'highpass') {
    b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  } else if (type === 'highshelf') {
    const sA = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cos + sA);
    b1 = -2 * A * (A - 1 + (A + 1) * cos);
    b2 = A * (A + 1 + (A - 1) * cos - sA);
    a0 = A + 1 - (A - 1) * cos + sA;
    a1 = 2 * (A - 1 - (A + 1) * cos);
    a2 = A + 1 - (A - 1) * cos - sA;
  } else { // notch
    b0 = 1; b1 = -2 * cos; b2 = 1;
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function runBiquad(x, c) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = c.b0 * xi + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = xi; y2 = y1; y1 = y; x[i] = y;
  }
}

// 90 Hz high-pass, gentle downward expander, small 300 Hz dip, +3 dB presence.
export function dspOnly(view) {
  const n = view.length;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = view[i] / 32768;

  runBiquad(x, biquadCoefs('highpass', 90, 0.707, 0));

  const fl = Math.round(0.01 * SR);
  const nf = Math.floor(n / fl);
  const env = new Float32Array(nf);
  for (let f = 0; f < nf; f++) {
    let s = 0;
    for (let i = f * fl; i < (f + 1) * fl; i++) s += x[i] * x[i];
    env[f] = 10 * Math.log10(s / fl + 1e-20);
  }
  const sorted = Float32Array.from(env).sort();
  const thr = sorted[Math.floor(sorted.length * 0.35)];
  const g = new Float32Array(nf);
  for (let f = 0; f < nf; f++) {
    const gd = Math.max(-8, Math.min(0, (env[f] - thr) * 1.5));
    g[f] = Math.pow(10, gd / 20);
  }
  const ramp = Math.round(0.03 * SR);
  let acc = 1;
  const coef = Math.exp(-1 / ramp);
  for (let i = 0; i < n; i++) {
    const f = Math.min(nf - 1, (i / fl) | 0);
    acc = coef * acc + (1 - coef) * g[f];
    x[i] *= acc;
  }

  runBiquad(x, biquadCoefs('notch', 300, 1.0, 0));
  const t = Float32Array.from(x);
  runBiquad(t, biquadCoefs('highshelf', 3500, 0.707, 3));
  for (let i = 0; i < n; i++) x[i] = x[i] * 0.65 + t[i] * 0.35;

  for (let i = 0; i < n; i++) {
    const v = Math.round(x[i] * 32767);
    view[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
}

// Model-gated blend: keep the model's output only where it is confident the
// frame is noise (it pulled the level down a lot); elsewhere keep the original.
export function modelGate(input, out, { thresholdDb = -10, rampMs = 35 } = {}) {
  const n = Math.min(input.length, out.length);
  const hop = Math.round(0.02 * SR);
  const nf = Math.floor(n / hop);
  const mask = new Float32Array(nf);
  for (let f = 0; f < nf; f++) {
    let si = 0, so = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) {
      const a = input[i] / 32768, b = out[i] / 32768;
      si += a * a; so += b * b;
    }
    const gain = 10 * Math.log10((so + 1e-20) / (si + 1e-20));
    mask[f] = gain < thresholdDb ? 1 : 0;
  }
  const r = Math.max(1, Math.round((rampMs / 1000) * SR));
  const coef = Math.exp(-1 / r);
  let acc = 0;
  let confFrames = 0;
  for (let f = 0; f < nf; f++) confFrames += mask[f];
  for (let i = 0; i < n; i++) {
    const f = Math.min(nf - 1, (i / hop) | 0);
    acc = coef * acc + (1 - coef) * mask[f];
    out[i] = Math.round(input[i] * (1 - acc) + out[i] * acc);
  }
  return { confidentNoiseFrac: nf ? confFrames / nf : 0 };
}

/**
 * Process a whole recording.
 * @param df  a DeepFilter instance (fresh per file: its state is recurrent)
 * @param input Int16Array, mono, 48 kHz
 * @returns {{wav: ArrayBuffer, stats: object}}
 */
export async function denoiseInt16(df, input, opts = {}, onProgress) {
  const t0 = performance.now();
  const cfg = { ...DEFAULTS, ...opts, gate: { ...DEFAULTS.gate, ...(opts.gate || {}) } };
  const L = df.frameLength;
  const n = input.length;
  const pad = Math.round(cfg.padSec * SR);
  const D = pad + (opts.delay ?? DF_DELAY);

  const raw = !!cfg.rawPcm;
  const outBuf = new ArrayBuffer((raw ? 0 : 44) + n * 2);
  const header = raw ? null : new DataView(outBuf, 0, 44);
  const out = new Int16Array(outBuf, raw ? 0 : 44);

  // The model delays its output by `delay` samples; combined with the lead-in
  // that is D samples we simply drop. Two spare frames are fed at the end so
  // the tail is not lost.
  const totalFrames = Math.ceil((pad + n) / L) + 2;
  let skipped = 0;
  let produced = 0;
  const frame = new Float32Array(L);

  for (let f = 0; f < totalFrames; f++) {
    const base = f * L - pad;
    for (let i = 0; i < L; i++) {
      const s = base + i;
      frame[i] = s >= 0 && s < n ? input[s] / 32768 : 0;
    }
    const o = df.process(frame);
    for (let i = 0; i < L; i++) {
      if (skipped < D) {
        skipped++;
        continue;
      }
      if (produced >= n) break;
      let v = Math.round(o[i] * 32767);
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out[produced++] = v;
    }
    if (onProgress && f % 2400 === 0) {
      onProgress(f, totalFrames);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  while (produced < n) out[produced++] = 0;
  if (onProgress) onProgress(totalFrames, totalFrames);

  const msDf = performance.now() - t0;
  const noiseBefore = percentile(levelDbOfFrames(input, 240), 0.2);
  const noiseAfterRaw = percentile(levelDbOfFrames(out, 240), 0.2);

  // The gate only makes sense when the recording has real quiet gaps. With
  // continuous noise (a full lecture hall, no pauses) a level gate would start
  // chopping speech, so it stays off.
  const inLevels = levelDbOfFrames(input, 240);
  const gateSeparationDb = percentile(inLevels, 0.5) - percentile(inLevels, 0.2);
  let gateInfo = null;
  let gateUsed = false;
  if (cfg.gate && gateSeparationDb >= 12) {
    gateInfo = applyGate(out, cfg.gate);
    gateUsed = true;
  }

  let gainDb = 0;
  if (cfg.levelMatch) {
    // Match the overall level of the file: removing the noise bed drops the
    // level a lot, and an A/B where the cleaned take is 7 dB quieter reads as
    // "worse" even when it is cleaner. Capped so residual noise is not lifted
    // into audibility, then the limiter catches the peaks.
    const before = rmsInt16(input);
    const after = rmsInt16(out);
    if (before > 0 && after > 0) {
      let peak = 0;
      for (let i = 0; i < out.length; i++) {
        const a = Math.abs(out[i]) / 32768;
        if (a > peak) peak = a;
      }
      // Never lift the file into clipping: the loudest allowed gain is the one
      // that keeps the peak under -0.7 dBFS.
      const peakSafe = peak > 0 ? 0.92 / peak : 4;
      let gain = Math.min(before / after, peakSafe);
      if (gain > 4) gain = 4;
      if (gain < 0.5) gain = 0.5;
      gainDb = 20 * Math.log10(gain);
      if (Math.abs(gainDb) > 0.2) {
        for (let i = 0; i < out.length; i++) {
          const v = Math.round(out[i] * gain);
          out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
        }
      }
    }
  }

  peakLimit(out);
  if (!raw) writeWavHeader(header, n * 2, SR);

  // Report the floor of the file the user actually gets (after level matching).
  const noiseAfter = noiseAfterRaw + gainDb;
  return {
    wav: raw ? null : outBuf,
    pcm: raw ? out : null,
    stats: {
      ms: Math.round(performance.now() - t0),
      msModel: Math.round(msDf),
      seconds: n / SR,
      noiseBeforeDb: Math.round(noiseBefore * 10) / 10,
      noiseAfterDb: Math.round(noiseAfter * 10) / 10,
      reductionDb: Math.round((noiseBefore - noiseAfter) * 10) / 10,
      gainDb: Math.round(gainDb * 10) / 10,
      gateUsed,
      gateSeparationDb: Math.round(gateSeparationDb * 10) / 10,
      gateFloorDb: gateInfo ? Math.round(gateInfo.floorDb * 10) / 10 : null,
      attenuationLimitDb: cfg.attenuationDb,
      postFilterBeta: cfg.postFilterBeta,
      padSec: cfg.padSec,
    },
  };
}
