// صوت صافي — model worker.
// Loads DeepFilterNet3 once (pinned CDN, then Cache) and cleans one segment at a
// time. The page keeps audio on disk; this worker holds one segment in memory.

import { DeepFilter } from './df.js';
import { DEFAULTS, denoiseInt16, dspOnly, modelGate } from './pipeline.js';
import { Mp3Encoder } from './lamejs.js';

const CDN_URLS = [
  'https://cdn.jsdelivr.net/npm/@lofcz/deepfilternet-web@0.1.0/dist/df_bg.wasm',
  'https://unpkg.com/@lofcz/deepfilternet-web@0.1.0/dist/df_bg.wasm',
];
const MODEL_CACHE = 'sawt-safi-model-1';

// Per-mode model settings, all measured on a real lecture recording.
//   medium: the model capped at 8 dB, mixed 40% into the original -> the noise
//           floor barely moves but the voice is untouched (best word retention).
//   strong: the model at full 20 dB, no mix -> biggest noise cut, costs words.
const MODES = {
  medium: { atten: 8, mix: 0.4 },
  strong: { atten: 20, mix: 1.0 },
  gated: { atten: 20, mix: 1.0, gate: true },
};

let wasmModuleUrl = null;
let mp3 = null;

const post = (m, t) => (t && t.length ? self.postMessage(m, t) : self.postMessage(m));

async function cachedModel() {
  if (!('caches' in self)) return null;
  try {
    const cache = await caches.open(MODEL_CACHE);
    for (const url of CDN_URLS) {
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        post({ type: 'log', text: `model from cache ${Math.round(buf.byteLength / 1e6)}MB` });
        return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
      }
    }
  } catch (e) {}
  return null;
}

async function downloadModel() {
  for (const url of CDN_URLS) {
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) continue;
      const total = Number(res.headers.get('content-length') || 0);
      const reader = res.body.getReader();
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        if (total) post({ type: 'modelProgress', pct: Math.min(99, Math.round((got / total) * 100)) });
      }
      const buf = await new Blob(chunks).arrayBuffer();
      post({ type: 'modelProgress', pct: 100 });
      post({ type: 'log', text: `model ${Math.round(got / 1e6)}MB from ${new URL(url).host}` });
      if ('caches' in self) {
        try {
          const cache = await caches.open(MODEL_CACHE);
          await cache.put(url, new Response(buf, { headers: { 'Content-Type': 'application/wasm' } }));
        } catch (e) {}
      }
      return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
    } catch (e) {
      post({ type: 'log', text: `cdn failed: ${e.message}` });
    }
  }
  return null;
}

async function localModel() {
  for (const name of ['./df_bg.wasm.gz', './df_bg.wasm']) {
    try {
      const res = await fetch(name);
      if (!res.ok) continue;
      let buf;
      if (name.endsWith('.gz')) {
        if (typeof DecompressionStream !== 'function') continue;
        buf = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      } else {
        buf = await res.arrayBuffer();
      }
      post({ type: 'modelProgress', pct: 100 });
      return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
    } catch (e) {}
  }
  return null;
}

async function loadWasm() {
  if (wasmModuleUrl) return wasmModuleUrl;
  wasmModuleUrl = (await cachedModel()) || (await downloadModel()) || (await localModel());
  if (!wasmModuleUrl) throw new Error('مش قادر أجيب الموديل — محتاج نت أول مرة بس');
  return wasmModuleUrl;
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'warmup') {
      const url = await loadWasm();
      const t0 = performance.now();
      const df = await DeepFilter.create({ wasmUrl: url, attenuationLimit: DEFAULTS.attenuationDb });
      df.setPostFilterBeta(DEFAULTS.postFilterBeta);
      df.destroy();
      post({ type: 'log', text: `model ready in ${Math.round(performance.now() - t0)}ms frame=${df.frameLength}` });
      post({ type: 'ready' });
      return;
    }

    // Clean one segment. `pcm` already carries the context padding; the reply is
    // the whole processed buffer plus where the useful part starts.
    if (msg.type === 'seg') {
      const { id, index, pcm, trimStart, trimLen, atten, beta, mode } = msg;

      // طبيعي: DSP only. No model, so it works offline-first time and cannot
      // damage a word — it only turns the level down where it is already quiet.
      if (mode === 'natural') {
        const t0 = performance.now();
        const seg = pcm.slice(trimStart, trimStart + trimLen);
        dspOnly(seg);
        post(
          {
            type: 'segDone',
            id,
            index,
            pcm: seg,
            trimStart: 0,
            trimLen,
            stats: { mode: 'natural', ms: Math.round(performance.now() - t0) },
          },
          [seg.buffer]
        );
        return;
      }

      const cfg = MODES[mode] || MODES.strong;
      const limit = atten ?? cfg.atten ?? DEFAULTS.attenuationDb;
      const url = await loadWasm();
      const df = await DeepFilter.create({ wasmUrl: url, attenuationLimit: limit });
      df.setPostFilterBeta(beta ?? DEFAULTS.postFilterBeta);
      const { pcm: out, stats } = await denoiseInt16(
        df,
        pcm,
        {
          attenuationDb: atten,
          postFilterBeta: beta,
          gate: null,
          levelMatch: false,
          padSec: DEFAULTS.padSec,
          rawPcm: true,
        },
        null
      );
      df.destroy();

      // متوسط: the model's take mixed back into the original, sample by sample.
      let gate = null;
      const mix = cfg.mix ?? 1.0;
      if (mix < 1) {
        const n = Math.min(pcm.length, out.length);
        const a = mix;
        const b = 1 - mix;
        for (let i = 0; i < n; i++) out[i] = Math.round(a * out[i] + b * pcm[i]);
      } else if (mode === 'gated') {
        // Kept for measurement: model only on frames it is sure are noise.
        gate = modelGate(pcm, out, { thresholdDb: -10, rampMs: 35 });
      }

      post(
        { type: 'segDone', id, index, pcm: out, trimStart, trimLen, stats: { ...stats, mode: mode || 'strong', gate } },
        [out.buffer]
      );
      return;
    }

    if (msg.type === 'mp3init') {
      mp3 = new Mp3Encoder(1, 48000, msg.bitrate || 96);
      post({ type: 'mp3init', id: msg.id });
      return;
    }
    if (msg.type === 'mp3') {
      const bytes = mp3.encodeBuffer(msg.pcm);
      post({ type: 'mp3', id: msg.id, bytes }, bytes.length ? [bytes.buffer] : []);
      return;
    }
    if (msg.type === 'mp3end') {
      const bytes = mp3 ? mp3.flush() : new Int8Array(0);
      mp3 = null;
      post({ type: 'mp3', id: msg.id, bytes, last: true }, bytes.length ? [bytes.buffer] : []);
      return;
    }
  } catch (e) {
    post({ type: 'error', id: msg.id, message: (e && e.message) || String(e) });
  }
};

post({ type: 'boot' });
