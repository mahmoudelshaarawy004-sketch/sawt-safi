// صوت صافي — model worker.
// Loads DeepFilterNet3 once, then cleans recordings frame by frame.
// Nothing leaves the phone except the one-time model download from a
// version-pinned CDN; after that the model lives in the local Cache.

import { DeepFilter } from './df.js';
import { SR, DEFAULTS, denoiseInt16 } from './pipeline.js';

// Pinned to the exact published build. Never use @latest: the weights must not
// change under the app.
const CDN_URLS = [
  'https://cdn.jsdelivr.net/npm/@lofcz/deepfilternet-web@0.1.0/dist/df_bg.wasm',
  'https://unpkg.com/@lofcz/deepfilternet-web@0.1.0/dist/df_bg.wasm',
];
const MODEL_CACHE = 'sawt-safi-model-1';

let wasmModuleUrl = null;
let df = null;
let ready = false;

function post(msg) {
  self.postMessage(msg);
}

async function cachedModel() {
  if (!('caches' in self)) return null;
  try {
    const cache = await caches.open(MODEL_CACHE);
    for (const url of CDN_URLS) {
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        post({ type: 'log', text: `model from cache ${Math.round(buf.byteLength / 1e6)}MB` });
        post({ type: 'modelProgress', pct: 100 });
        return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
      }
    }
  } catch (e) {
    post({ type: 'log', text: 'cache read failed: ' + e.message });
  }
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
        } catch (e) {
          post({ type: 'log', text: 'cache write failed: ' + e.message });
        }
      }
      return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
    } catch (e) {
      post({ type: 'log', text: `cdn failed (${new URL(url).host}): ${e.message}` });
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
        buf = await new Response(
          res.body.pipeThrough(new DecompressionStream('gzip'))
        ).arrayBuffer();
      } else {
        buf = await res.arrayBuffer();
      }
      post({ type: 'modelProgress', pct: 100 });
      post({ type: 'log', text: 'model from local file ' + name });
      return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
    } catch (e) {}
  }
  return null;
}

async function loadWasm() {
  if (wasmModuleUrl) return wasmModuleUrl;
  wasmModuleUrl = (await cachedModel()) || (await downloadModel()) || (await localModel());
  if (!wasmModuleUrl) throw new Error('مش قادر أجيب الموديل — اتأكد من النت أول مرة');
  return wasmModuleUrl;
}

async function getModel({ attenuationDb, postFilterBeta }) {
  if (!df) {
    const url = await loadWasm();
    const t0 = performance.now();
    df = await DeepFilter.create({ wasmUrl: url, attenuationLimit: attenuationDb });
    post({ type: 'log', text: `model ready in ${Math.round(performance.now() - t0)}ms, frame=${df.frameLength}` });
  }
  df.setAttenuationLimit(attenuationDb);
  df.setPostFilterBeta(postFilterBeta);
  return df;
}

function resetModel() {
  if (df) {
    try {
      df.destroy();
    } catch (e) {}
    df = null;
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'warmup') {
      await getModel({
        attenuationDb: DEFAULTS.attenuationDb,
        postFilterBeta: DEFAULTS.postFilterBeta,
      });
      ready = true;
      post({ type: 'ready' });
      return;
    }

    if (msg.type === 'run') {
      const { id, pcm, params } = msg;
      const cfg = { ...DEFAULTS, ...(params || {}) };
      resetModel(); // the model's state must not leak between recordings
      post({ type: 'stage', id, stage: 'model' });
      const model = await getModel(cfg);
      post({ type: 'stage', id, stage: 'denoise' });

      const { wav, stats } = await denoiseInt16(model, pcm, cfg, (done, total) => {
        post({ type: 'progress', id, done, total });
      });

      resetModel();
      post({ type: 'done', id, wav, stats }, [wav]);
      return;
    }
  } catch (e) {
    post({ type: 'error', id: msg.id, message: (e && e.message) || String(e) });
  }
};

post({ type: 'boot', sampleRate: SR });
