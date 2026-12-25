// صوت صافي — the denoiser behind «قوة التنقية».
//
// One engine = one object in ENGINES. Swapping models means adding an entry
// here and pointing a strength level at it in worker.js; nothing in the UI,
// the storage layer or the job pipeline changes.
//
// An engine is created with:
//     create({ attenuation, beta, post })  ->  { frameLength, process(frame), destroy() }
// `frameLength` and `process(Float32Array) -> Float32Array` are the only shape
// pipeline.js needs (see denoiseInt16).

import { DeepFilter } from './df.js';

export const MODEL_CACHE = 'sawt-safi-model-1';

const DF_URLS = [
  'https://cdn.jsdelivr.net/npm/@lofcz/deepfilternet-web@0.1.0/dist/df_bg.wasm',
  'https://unpkg.com/@lofcz/deepfilternet-web@0.1.0/dist/df_bg.wasm',
];

// One wasm binary per engine, cached once so the second visit is offline.
const loaded = new Map();

async function cachedWasm(urls, cacheName, post) {
  if (!('caches' in self)) return null;
  try {
    const cache = await caches.open(cacheName);
    for (const url of urls) {
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        post && post({ type: 'log', text: `model from cache ${Math.round(buf.byteLength / 1e6)}MB` });
        return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
      }
    }
  } catch (e) {}
  return null;
}

async function downloadWasm(urls, cacheName, post) {
  for (const url of urls) {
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
        if (total) post && post({ type: 'modelProgress', pct: Math.min(99, Math.round((got / total) * 100)) });
      }
      const buf = await new Blob(chunks).arrayBuffer();
      post && post({ type: 'modelProgress', pct: 100 });
      post && post({ type: 'log', text: `model ${Math.round(got / 1e6)}MB from ${new URL(url).host}` });
      if ('caches' in self) {
        try {
          const cache = await caches.open(cacheName);
          await cache.put(url, new Response(buf, { headers: { 'Content-Type': 'application/wasm' } }));
        } catch (e) {}
      }
      return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
    } catch (e) {
      post && post({ type: 'log', text: `cdn failed: ${e.message}` });
    }
  }
  return null;
}

async function localWasm(post) {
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
      post && post({ type: 'modelProgress', pct: 100 });
      return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
    } catch (e) {}
  }
  return null;
}

export const ENGINES = {
  // DeepFilterNet3 — 48 kHz, frame 480. The default.
  deepfilter: {
    label: 'DeepFilterNet3',
    async create({ attenuation = 20, beta = 0, post } = {}) {
      if (!loaded.has('deepfilter')) {
        const url = (await cachedWasm(DF_URLS, MODEL_CACHE, post)) || (await downloadWasm(DF_URLS, MODEL_CACHE, post)) || (await localWasm(post));
        if (!url) throw new Error('مش قادر أجيب الموديل — محتاج نت أول مرة بس');
        loaded.set('deepfilter', url);
      }
      const df = await DeepFilter.create({ wasmUrl: loaded.get('deepfilter'), attenuationLimit: attenuation });
      df.setPostFilterBeta(beta);
      return {
        id: 'deepfilter',
        frameLength: df.frameLength,
        process: (frame) => df.process(frame),
        destroy: () => df.destroy(),
      };
    },
  },
};

export async function createEngine(id, opts = {}) {
  const e = ENGINES[id];
  if (!e) throw new Error('مفيش موديل اسمه ' + id);
  return e.create(opts);
}
