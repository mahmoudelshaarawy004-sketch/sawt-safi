// صوت صافي — model worker.
// Runs the denoiser (engines.js) one segment at a time. The page keeps audio on
// disk; this worker holds one segment in memory.

import { createEngine } from './engines.js';
import { DEFAULTS, denoiseInt16, dspOnly, modelGate } from './pipeline.js';
import { Mp3Encoder } from './lamejs.js';

const post = (m, t) => (t && t.length ? self.postMessage(m, t) : self.postMessage(m));

let mp3 = null; // the MP3 encoder, alive for one job

// Per strength level. `engine` names an entry in engines.js, so a new model is
// one line here plus one object there — the UI never changes.
//   medium: the model capped at 8 dB, mixed 40% into the original -> the noise
//           floor barely moves but the voice is untouched (best word retention).
//   strong: the model at full 20 dB, no mix -> biggest noise cut, costs words.
const MODES = {
  medium: { engine: 'deepfilter', atten: 8, mix: 0.4 },
  strong: { engine: 'deepfilter', atten: 20, mix: 1.0 },
  gated: { engine: 'deepfilter', atten: 20, mix: 1.0, gate: true },
};

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'warmup') {
      const t0 = performance.now();
      const def = MODES.medium;
      const eng = await createEngine(def.engine, { attenuation: def.atten, beta: DEFAULTS.postFilterBeta, post });
      post({ type: 'log', text: `model ready in ${Math.round(performance.now() - t0)}ms frame=${eng.frameLength}` });
      eng.destroy();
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
      const engine = await createEngine(msg.engine || cfg.engine, {
        attenuation: limit,
        beta: beta ?? DEFAULTS.postFilterBeta,
        post,
      });
      const { pcm: out, stats } = await denoiseInt16(
        engine,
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
      engine.destroy();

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
        { type: 'segDone', id, index, pcm: out, trimStart, trimLen, stats: { ...stats, mode: mode || 'strong', engine: engine.id, gate } },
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
