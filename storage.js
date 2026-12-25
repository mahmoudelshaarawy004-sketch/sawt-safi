// صوت صافي — OPFS storage.
// Long recordings live on disk, not in memory: every segment is written as soon
// as it is done, so a 90-minute lecture never has to fit in RAM.

const DIR = 'sawt-safi';

export async function jobDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create: true });
}

export async function writer(name, append = false) {
  const dir = await jobDir();
  const fh = await dir.getFileHandle(name, { create: true });
  const existing = append ? (await fh.getFile()).size : 0;
  const ws = await fh.createWritable({ keepExistingData: append });
  if (existing) await ws.seek(existing);
  let written = existing;
  return {
    async write(data) {
      await ws.write(data);
      written += data.byteLength;
    },
    async seek(pos) {
      await ws.seek(pos);
      written = pos;
    },
    async close() {
      await ws.close();
      return written;
    },
    async abort() {
      try { await ws.abort(); } catch (e) {}
    },
  };
}

export async function readSlice(name, offset, length) {
  const dir = await jobDir();
  const fh = await dir.getFileHandle(name);
  const f = await fh.getFile();
  const end = Math.min(f.size, offset + length);
  if (offset >= f.size) return new Uint8Array(0);
  const buf = await f.slice(offset, end).arrayBuffer();
  return new Uint8Array(buf);
}

export async function sizeOf(name) {
  try {
    const dir = await jobDir();
    const fh = await dir.getFileHandle(name);
    const f = await fh.getFile();
    return f.size;
  } catch (e) {
    return 0;
  }
}

export async function blobOf(name) {
  const dir = await jobDir();
  const fh = await dir.getFileHandle(name);
  return await fh.getFile();
}

export async function remove(name) {
  try {
    const dir = await jobDir();
    await dir.removeEntry(name);
  } catch (e) {}
}

export async function saveManifest(obj) {
  const dir = await jobDir();
  const fh = await dir.getFileHandle('job.json', { create: true });
  const ws = await fh.createWritable();
  await ws.write(new TextEncoder().encode(JSON.stringify(obj)));
  await ws.close();
}

export async function loadManifest() {
  try {
    const dir = await jobDir();
    const fh = await dir.getFileHandle('job.json');
    const f = await fh.getFile();
    return JSON.parse(await f.text());
  } catch (e) {
    return null;
  }
}

export async function clearJob() {
  try {
    const dir = await jobDir();
    for await (const [name] of dir.entries()) {
      await dir.removeEntry(name);
    }
  } catch (e) {}
}

export async function usage() {
  try {
    const est = await navigator.storage.estimate();
    return { usedMB: Math.round(est.usage / 1e6), quotaMB: Math.round(est.quota / 1e6) };
  } catch (e) {
    return null;
  }
}
