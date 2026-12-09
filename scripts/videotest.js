// Exploded-view video (영상 만들기): the MP4 writer (app/mp4mux.js) in Node, then in headless Edge: encoding, the file
// decoded again (size, duration, frames that show the motion), saving through the local server (MCP command and dialog),
// cancelling, what is locked meanwhile, and that the view and the plan's time come back as they were.
// usage: node scripts/videotest.js      Exit code 1 on any failed check.
'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const puppeteer = require('puppeteer-core');
const M = require('../app/mp4mux.js');

const root = path.join(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 48450 + Math.floor(Math.random() * 50);
const fails = [];
const check = (cond, msg, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${extra ? '  ' + extra : ''}`); if (!cond) fails.push(msg); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const throws = (f) => { try { f(); return false; } catch { return true; } };

// ---------------------------------------------------------------- the MP4 writer
/** boxes of an MP4 buffer: [{ type, start, size, body }] (body: offset of the content) */
function boxes(b, from = 0, to = b.length) {
  const out = [];
  for (let o = from; o + 8 <= to;) {
    const size = b.readUInt32BE(o), type = b.toString('latin1', o + 4, o + 8);
    if (size < 8 || o + size > to) throw new Error(`bad box ${type} at ${o}`);
    out.push({ type, start: o, size, body: o + 8 });
    o += size;
  }
  return out;
}
const find = (b, list, pathTypes) => {
  let cur = list, hit = null;
  for (const t of pathTypes) {
    hit = cur.find((x) => x.type === t);
    if (!hit) return null;
    const skip = t === 'stsd' ? 8 : t === 'avc1' ? 78 : 0;
    cur = ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'avc1', 'dinf'].includes(t) ? boxes(b, hit.body + skip, hit.start + hit.size) : [];
  }
  return hit;
};
{
  const samples = [10, 20, 30, 40, 50].map((len, i) => ({ data: Buffer.alloc(len, i + 1), key: i === 0 || i === 3, timestamp: Math.round((i * 1e6) / 30) }));
  const desc = Buffer.from([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80]);
  const file = Buffer.concat(M.mux({ width: 320, height: 240, fps: 30, description: desc, samples }).map((p) => Buffer.from(p.buffer, p.byteOffset, p.length)));
  const top = boxes(file);
  check(top.map((x) => x.type).join() === 'ftyp,moov,mdat', 'MP4: ftyp, moov (before the data: fast start), mdat');
  const mdat = top[2], stco = find(file, top, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stco']);
  const off = file.readUInt32BE(stco.body + 8);
  check(off === mdat.body && file[off] === 1 && file[off + 10] === 2 && file[mdat.start + mdat.size - 1] === 5, 'MP4: the chunk offset points at the first frame; frames follow in order', `offset ${off}`);
  const stsz = find(file, top, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsz']);
  const sizes = [...Array(file.readUInt32BE(stsz.body + 8)).keys()].map((i) => file.readUInt32BE(stsz.body + 12 + i * 4));
  check(sizes.join() === '10,20,30,40,50', 'MP4: frame sizes (stsz)');
  const stss = find(file, top, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stss']);
  check(file.readUInt32BE(stss.body + 4) === 2 && file.readUInt32BE(stss.body + 8) === 1 && file.readUInt32BE(stss.body + 12) === 4, 'MP4: key frames (stss) 1 and 4');
  const mdhd = find(file, top, ['moov', 'trak', 'mdia', 'mdhd']), mvhd = find(file, top, ['moov', 'mvhd']);
  check(file.readUInt32BE(mdhd.body + 12) === 90000 && file.readUInt32BE(mdhd.body + 16) === 5 * 3000 && file.readUInt32BE(mvhd.body + 16) === 167, 'MP4: durations (5 frames at 30 fps = 15000 / 90000, 167 ms)');
  const avcC = find(file, top, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'avc1', 'avcC']);
  check(!!avcC && file.subarray(avcC.body, avcC.start + avcC.size).equals(desc), 'MP4: the decoder configuration (avcC) as the encoder gave it');
  check(!find(file, top, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'ctts']), 'MP4: no composition offsets when frames are in order');
  const re = Buffer.concat(M.mux({ width: 320, height: 240, fps: 30, description: desc, samples: [{ ...samples[0], timestamp: 0 }, { ...samples[1], timestamp: 66667 }, { ...samples[2], timestamp: 33333 }] }).map((p) => Buffer.from(p)));
  check(!!find(re, boxes(re), ['moov', 'trak', 'mdia', 'minf', 'stbl', 'ctts']), 'MP4: reordered frames get composition offsets (ctts)');
  check(throws(() => M.mux({ width: 320, height: 240, fps: 7, description: desc, samples })) && throws(() => M.mux({ width: 320, height: 240, fps: 30, description: desc, samples: [{ ...samples[1], key: false }] }))
    && throws(() => M.mux({ width: 320, height: 240, fps: 30, description: new Uint8Array(0), samples })) && throws(() => M.mux({ width: 320, height: 240, fps: 30, description: desc, samples: [] })),
  'MP4: refused: a frame rate 90000 is not a multiple of, no key frame first, no decoder configuration, no frames');
}

(async () => {
  const srv = spawn(process.execPath, [path.join(root, 'server.js'), `--port=${PORT}`],
    { env: { ...process.env, STEPVIEWER_NO_BROWSER: '1', STEPVIEWER_KEEPALIVE: '1', STEPVIEWER_PARENT_PID: String(process.pid) }, stdio: 'pipe' });
  await wait(600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-video-prof-'));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-video-out-'));
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: 'new', pipe: true, userDataDir: profile,
    args: ['--use-angle=d3d11', '--enable-webgl', '--ignore-gpu-blocklist', '--window-size=1600,1000'] });
  const errors = [];
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1000 });
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__sv);
    const ev = (fn, ...a) => page.evaluate(fn, ...a);

    // a grey plate and a red block on it; the plan lifts the block 60 mm in 1 s
    await ev(() => {
      const sv = window.__sv;
      const box = (x0, y0, z0, x1, y1, z1, color) => {
        const P = [], N = [], I = [], E = [];
        const faces = [
          [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0]], [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [-1, 0, 0]],
          [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [0, 1, 0]], [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]],
          [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]], [[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0], [0, 0, -1]]];
        faces.forEach((f, k) => {
          for (let i = 0; i < 4; i++) { P.push(...f[i]); N.push(...f[4]); E.push(...f[i], ...f[(i + 1) % 4]); }
          I.push(k * 4, k * 4 + 1, k * 4 + 2, k * 4, k * 4 + 2, k * 4 + 3);
        });
        return { name: '', color, position: new Float32Array(P), normal: new Float32Array(N), index: new Uint16Array(I), colors: null,
          edges: new Float32Array(E), faceFirst: new Int32Array([0, 2, 4, 6, 8, 10]), faceLast: new Int32Array([1, 3, 5, 7, 9, 11]) };
      };
      sv.loadResult('jig', { tree: { name: 'jig', meshes: [], children: [{ name: 'plate', meshes: [0], children: [] }, { name: 'block', meshes: [1], children: [] }] },
        meshes: [box(-50, -50, 0, 50, 50, 10, [0.6, 0.6, 0.6]), box(-15, -15, 10, 15, 15, 30, [0.95, 0.1, 0.1])] });
      sv.setView(sv.active, 'front', false);
    });
    await ev(() => window.__sv.runCommand('explode_set', { steps: [{ parts: [1], axis: '+z', distance_mm: 60 }], show: 'assembled' }));

    // ---- encode, decode again, look at the frames
    const before = await ev(() => { const t = window.__sv.active; return { pos: t.camera.position.toArray(), t: t.explode.t, sel: t.selection.size }; });
    await ev(() => { const sv = window.__sv; sv.selectParts([sv.active.parts[0]]); });
    const res = await ev(async () => {
      const sv = window.__sv, t = sv.active;
      const o = sv.video.options({ width: 320, height: 240, fps: 10, hold: 0.2 });
      const v = await sv.video.run(t, o, null);
      window.__blob = v.blob;
      return { frames: v.frames, duration: v.duration, codec: v.codec, size: v.blob.size, head: Array.from(new Uint8Array(await v.blob.slice(4, 8).arrayBuffer())) };
    });
    check(res.frames === 15 && Math.abs(res.duration - 1.5) < 1e-9 && /^avc1\./.test(res.codec) && res.size > 1000 && String.fromCharCode(...res.head) === 'ftyp',
      'a 1 s plan with 0.2 s holds at 10 fps: 15 frames, 1.5 s of H.264 MP4', JSON.stringify(res));
    const after = await ev(() => { const t = window.__sv.active; return { pos: t.camera.position.toArray(), t: t.explode.t, sel: t.selection.size, job: !!window.__sv.video.job }; });
    const moved = Math.max(...after.pos.map((v, i) => Math.abs(v - before.pos[i])));
    check(moved < 1e-6 && after.t === before.t && after.sel === 1 && !after.job, 'afterwards the view, the plan time and the selection are as they were', JSON.stringify({ before, after }));
    const decoded = await ev(async () => {
      const v = document.createElement('video');
      v.muted = true; v.src = URL.createObjectURL(window.__blob);
      await new Promise((r, j) => { v.onloadeddata = r; v.onerror = () => j(new Error('cannot play: ' + (v.error && v.error.message))); });
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
      const g = c.getContext('2d', { willReadFrequently: true });
      const at = async (s) => {
        await new Promise((r) => { v.onseeked = r; v.currentTime = s; });
        g.drawImage(v, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data;
        let n = 0, sy = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] < 90 && d[i + 2] < 90) { n++; sy += Math.floor(i / 4 / c.width); }
        return { red: n, y: n ? sy / n : null, corner: [d[0], d[1], d[2]] };
      };
      const f0 = await at(0.05), f1 = await at(1.45);
      return { w: v.videoWidth, h: v.videoHeight, dur: v.duration, f0, f1 };
    });
    check(decoded.w === 320 && decoded.h === 240 && Math.abs(decoded.dur - 1.5) < 0.05, 'the file plays back: 320 × 240, 1.5 s', JSON.stringify({ w: decoded.w, h: decoded.h, dur: decoded.dur }));
    check(decoded.f0.red > 50 && decoded.f1.red > 50 && decoded.f1.y < decoded.f0.y - 10, 'the red block is lower in the first frame than in the last (it was lifted)', JSON.stringify([decoded.f0, decoded.f1]));
    const [r, g, b] = decoded.f0.corner;
    check(Math.abs(r - 0x3a) < 14 && Math.abs(g - 0x42) < 14 && Math.abs(b - 0x50) < 14, "the background is the viewport's (dark blue-grey at the top)", decoded.f0.corner.join());

    // ---- the MCP command: saving through the local server
    const file = path.join(outDir, 'jig.mp4');
    const mcp = await ev((p) => window.__sv.runCommand('video', { path: p, width: 320, height: 240, fps: 10, hold_s: 0, orbit_deg: 90, round_trip: true }), file);
    const head = fs.existsSync(file) ? fs.readFileSync(file).subarray(4, 8).toString('latin1') : '';
    check(mcp.path === file && mcp.bytes === fs.statSync(file).size && head === 'ftyp' && mcp.frames === 21, 'export_video writes the file (round trip: 2 s, 21 frames)', JSON.stringify(mcp));
    const again = await ev((p) => window.__sv.runCommand('video', { path: p, width: 320, height: 240, fps: 10 }).then(() => null, (e) => e.message), file);
    check(!!again && /이미 있는/.test(again), 'an existing file is not replaced without overwrite', again);
    const over = await ev((p) => window.__sv.runCommand('video', { path: p, width: 320, height: 240, fps: 10, hold_s: 0, overwrite: true }), file);
    check(over.frames === 11 && fs.statSync(file).size === over.bytes, 'overwrite: true replaces it');
    const leftovers = fs.readdirSync(outDir).filter((f) => f.endsWith('.tmp'));
    check(!leftovers.length, 'no temporary files left behind', leftovers.join());
    const bad = await ev((d) => Promise.all([
      window.__sv.runCommand('video', { path: 'jig.mp4' }), window.__sv.runCommand('video', { path: d + '\\jig.avi' }),
      window.__sv.runCommand('video', { path: d + '\\nope\\jig.mp4' }), window.__sv.runCommand('video', { path: d + '\\x.mp4', width: 333 }),
      window.__sv.runCommand('video', { path: d + '\\x.mp4', fps: 7 }),
    ].map((p) => p.then(() => 'ok', (e) => e.message))), outDir);
    check(bad.every((m) => m !== 'ok') && !fs.existsSync(path.join(outDir, 'x.mp4')), 'refused: a relative path, another extension, a missing folder, an odd width, an unknown frame rate', JSON.stringify(bad));

    // ---- while a video is made: other commands wait their turn; cancelling stops it and restores
    const busy = await ev(async () => {
      const sv = window.__sv, t = sv.active;
      const job = sv.video.run(t, sv.video.options({ width: 640, height: 480, fps: 30, hold: 2 }), null).then(() => 'done', (e) => e.message);
      await new Promise((r) => setTimeout(r, 50));
      const other = await sv.runCommand('model', {}).then(() => 'ok', (e) => e.message);
      const status = await sv.runCommand('status', {}).then(() => 'ok', (e) => e.message);
      sv.video.cancel();
      return { other, status, job: await job, t: t.explode.t, left: !!sv.video.job };
    });
    check(/영상을 만드는 중/.test(busy.other) && busy.status === 'ok', 'while a video is made other commands are refused (status still answers)', JSON.stringify(busy));
    check(/취소/.test(busy.job) && busy.t === 0 && !busy.left, 'cancelling stops the video and puts the plan back at its time', JSON.stringify(busy));
    const run = { cancelled: false, onCancel: [] };
    const cancelled = await ev(async (p) => {
      const sv = window.__sv;
      const r = { cancelled: false, onCancel: [] };
      const pr = sv.runCommand('video', { path: p, width: 640, height: 480, fps: 30, hold_s: 2 }, r).then(() => 'done', (e) => e.message);
      await new Promise((res) => setTimeout(res, 80));
      r.cancelled = true; for (const f of r.onCancel) f(); // what the server's rpc-cancel does
      return pr;
    }, path.join(outDir, 'cancelled.mp4'));
    check(/취소/.test(cancelled) && !fs.existsSync(path.join(outDir, 'cancelled.mp4')), 'an MCP call cancelled by its caller stops the video, nothing is written', cancelled);
    void run;

    // ---- the last frame is the end, also when the plan does not fall on the frame grid
    const grid = await ev(() => {
      const sv = window.__sv, a = sv.video.timeline(0.14, { fps: 10, hold: 0, roundTrip: false }), b = sv.video.timeline(0.14, { fps: 30, hold: 0, roundTrip: true });
      const c = sv.video.timeline(0.01, { fps: 30, hold: 0, roundTrip: false });
      return { a: [a.n, a.at(a.n - 1)], b: [b.n, b.at(b.n - 1), b.at(Math.round((b.n - 1) / 2))], c: [c.n, c.at(0), c.at(c.n - 1)] };
    });
    check(grid.a[0] === 3 && grid.a[1] === 0.14 && grid.b[1] === 0 && grid.c[0] === 2 && grid.c[1] === 0 && grid.c[2] === 0.01,
      'the first frame shows the start and the last the end, whatever the frame rate (at least two frames)', JSON.stringify(grid));

    // ---- a video started by automation covers the window: no clicks, drops or other tabs meanwhile
    const cover = await ev(async (p) => {
      const sv = window.__sv, t = sv.active;
      const r = { cancelled: false, onCancel: [] };
      const pr = sv.runCommand('video', { path: p, width: 640, height: 480, fps: 30, hold_s: 3 }, r).then(() => 'done', (e) => e.message);
      while (!sv.video.job) await new Promise((res) => setTimeout(res, 10));
      await new Promise((res) => setTimeout(res, 300)); // (encoding by now)
      return { shown: !document.getElementById('videoBusy').classList.contains('hidden'), steps: t.explode.steps.length, pr: !!pr };
    }, path.join(outDir, 'covered.mp4'));
    await page.click('#btnExClear').catch(() => {}); // under the cover
    const tabsBefore = await ev(() => window.__sv.tabs.length);
    await ev(() => window.__sv.openFiles([new File([new Uint8Array(84)], 'x.stl')]));
    const during = await ev(() => ({ steps: window.__sv.active.explode.steps.length, tabs: window.__sv.tabs.length, job: !!window.__sv.video.job }));
    await page.click('#btnVideoBusyCancel');
    await page.waitForFunction(() => !window.__sv.video.job, { timeout: 20000 });
    const coverGone = await ev(() => document.getElementById('videoBusy').classList.contains('hidden'));
    check(cover.shown && during.job && during.steps === 1 && during.tabs === tabsBefore && coverGone && !fs.existsSync(path.join(outDir, 'covered.mp4')),
      'a video made by automation covers the window (clicks and dropped files do nothing), its 취소 stops it', JSON.stringify({ cover, during, coverGone }));

    // ---- a renderer that cannot be made: everything is put back
    const broken = await ev(async () => {
      const sv = window.__sv, t = sv.active, P = HTMLCanvasElement.prototype, get = P.getContext;
      sv.selectParts([t.parts[0]]);
      P.getContext = function (kind, ...a) { if (kind === 'webgl2' && this !== sv.renderer.domElement) { P.getContext = get; throw new Error('injected context failure'); } return get.call(this, kind, ...a); };
      const err = await sv.video.run(t, sv.video.options({ width: 320, height: 240, fps: 10 }), null).then(() => null, (e) => e.message);
      P.getContext = get;
      return { err, sel: t.selection.size, job: !!sv.video.job, t: t.explode.t };
    });
    errors.length = 0; // (three.js reports the injected failure)
    check(/injected/.test(broken.err) && broken.sel === 1 && !broken.job && broken.t === 0, 'when the video renderer cannot be made, the selection and the plan time come back', JSON.stringify(broken));

    // ---- videos leave nothing on the tab's materials
    const listeners = () => ev(() => window.__sv.active.parts.map((p) => (p.material._listeners && p.material._listeners.dispose || []).length).join());
    const l0 = await listeners();
    for (let k = 0; k < 3; k++) await ev(() => { const sv = window.__sv; return sv.video.run(sv.active, sv.video.options({ width: 160, height: 120, fps: 10, hold: 0 }), null).then(() => 0); });
    const l1 = await listeners();
    check(l0 === l1, 'making videos leaves no listeners on the parts\' materials', `${l0} -> ${l1}`);

    // ---- cancelling while it is being saved: the upload stops, nothing is written, no other video meanwhile
    const upload = await ev(async (p) => {
      const sv = window.__sv, orig = window.fetch;
      let hit = false, open = null;
      window.fetch = (u, o = {}) => (String(u).endsWith('/api/save/video') ? new Promise((res, rej) => {
        hit = true;
        o.signal && o.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
        open = () => orig(u, o).then(res, rej);
      }) : orig(u, o));
      const r = { cancelled: false, onCancel: [] };
      const pr = sv.runCommand('video', { path: p, width: 320, height: 240, fps: 10, hold_s: 0 }, r).then(() => 'done', (e) => e.message);
      while (!hit) await new Promise((res) => setTimeout(res, 10));
      const second = await sv.video.run(sv.active, sv.video.options({ width: 160, height: 120, fps: 10 }), null).then(() => 'ran', (e) => e.message);
      r.cancelled = true; for (const f of r.onCancel) f();
      if (open) open();
      const res = await pr;
      window.fetch = orig;
      return { res, second, job: !!sv.video.job };
    }, path.join(outDir, 'upload.mp4'));
    await wait(300);
    check(/취소/.test(upload.res) && /이미/.test(upload.second) && !upload.job && !fs.existsSync(path.join(outDir, 'upload.mp4')),
      'cancelled while saving: the upload stops and nothing is written; no second video starts meanwhile', JSON.stringify(upload));

    // ---- parts being added: no video until they are loaded and put down
    const adding = await ev(async () => {
      const sv = window.__sv, t = sv.active, o = sv.video.options({ width: 160, height: 120, fps: 10 });
      t.imports++; // a file still being read for this tab
      const whileReading = await sv.video.run(t, o, null).then(() => 'ran', (e) => e.message);
      t.imports--;
      const m = t.parts[0].mesh.geometry;
      sv.importResult(t, 'extra.stl', { tree: { name: 'extra', meshes: [0], children: [] }, meshes: [{ name: 'extra', position: m.getAttribute('position').array.slice(), index: m.getIndex().array.slice(),
        edges: new Float32Array(0), faceFirst: new Int32Array([0]), faceLast: new Int32Array([0]) }] });
      const placing = !!sv.place.placing;
      const whilePlacing = await sv.video.run(t, o, null).then(() => 'ran', (e) => e.message);
      sv.cancelPlacing();
      return { whileReading, placing, whilePlacing, parts: t.parts.length, job: !!sv.video.job };
    });
    check(/추가하는 중/.test(adding.whileReading) && adding.placing && /위치를 먼저/.test(adding.whilePlacing) && adding.parts === 2 && !adding.job,
      'no video while parts are being added or placed (the model would change while it is filmed)', JSON.stringify(adding));

    // ---- closing the tab while its video is being saved: the upload stops, nothing is written
    // (done at the end, it closes the tab; see below)

    // ---- the web build's save (file handle): a cancel aborts the write, nothing is kept
    const web = await ev(async () => {
      const sv = window.__sv, log = [];
      let release = null;
      const handle = { createWritable: async () => ({
        write: () => new Promise((res, rej) => { log.push('write'); release = res; window.__rej = rej; }),
        close: async () => { log.push('close'); }, abort: async () => { log.push('abort'); if (window.__rej) window.__rej(new DOMException('aborted', 'AbortError')); },
      }) };
      const job = sv.video.begin(sv.active, null);
      const pr = sv.video.saveWeb(new Blob([new Uint8Array(10)]), handle, job).then(() => 'saved', (e) => e.message);
      while (!release) await new Promise((r) => setTimeout(r, 5));
      sv.video.cancel(job);
      const res = await pr;
      sv.video.end(job);
      return { res, log };
    });
    check(/취소/.test(web.res) && web.log.includes('abort') && !web.log.includes('close'), 'web: cancelling while the file is written aborts it (never closed = never kept)', JSON.stringify(web));

    // ---- a part being dragged (its pointer captured) when a video starts: the drag ends there, the video's model stays
    const pt = await ev(() => {
      const sv = window.__sv, T = sv.THREE, t = sv.active;
      sv.setView(t, 'front', false);
      sv.setMode('move');
      sv.selectParts([t.parts[1]]);
      const v = new T.Vector3(0, -15, 20).project(sv.viewCam(t)), r = sv.renderer.domElement.getBoundingClientRect();
      return [r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height];
    });
    await page.mouse.move(pt[0], pt[1]);
    await page.mouse.down();
    await page.mouse.move(pt[0] + 40, pt[1], { steps: 6 });
    const tBefore = await ev(() => { const p = window.__sv.active.parts[1]; return p.T ? Array.from(p.T.elements).join() : 'none'; });
    await ev(() => { const sv = window.__sv; window.__vp = sv.video.run(sv.active, sv.video.options({ width: 640, height: 480, fps: 30, hold: 3 }), null).then(() => 'done', (e) => e.message); });
    await page.waitForFunction(() => !!window.__sv.video.job);
    await page.mouse.move(pt[0] + 160, pt[1], { steps: 6 }); // still pressed, over the cover
    await page.mouse.up();
    const tAfter = await ev(() => { const p = window.__sv.active.parts[1]; return p.T ? Array.from(p.T.elements).join() : 'none'; });
    await ev(() => { window.__sv.video.cancel(); return window.__vp; });
    await ev(() => { const sv = window.__sv; sv.undo(); sv.setMode('select'); sv.setView(sv.active, 'front', false); }); // the drag taken back
    check(tBefore !== 'none' && tAfter === tBefore, 'a drag in progress when a video starts ends there: moving on over the cover changes nothing', `${tBefore === 'none' ? 'no drag' : 'dragged'} / ${tAfter === tBefore ? 'unchanged' : 'changed'}`);

    // ---- a section on: no video
    await ev(() => window.__sv.runCommand('section', { axis: 'z', position_mm: 5 }));
    const sec = await ev(() => { const sv = window.__sv; return sv.video.run(sv.active, sv.video.options({ width: 320, height: 240, fps: 10 }), null).then(() => 'ok', (e) => e.message); });
    check(/단면/.test(sec), 'with a section on there is no video', sec);
    await ev(() => window.__sv.runCommand('section', { axis: 'off' }));

    // ---- the dialog
    await page.keyboard.press('b');
    await page.click('#btnExVideo');
    await page.waitForFunction(() => !document.getElementById('videoDlg').classList.contains('hidden'));
    const dlg = await ev(() => ({ open: !document.getElementById('videoDlg').classList.contains('hidden'), name: document.getElementById('vidName').value, info: document.getElementById('vidInfo').textContent }));
    check(dlg.open && dlg.name === 'jig_분해도.mp4' && /2초|61프레임/.test(dlg.info), '🎬 영상 opens the dialog: file name, length and frames', JSON.stringify(dlg));
    await ev((d) => { document.getElementById('vidDir').value = d; document.getElementById('vidSize').value = '720'; }, outDir);
    await page.click('#btnVidCreate');
    await page.waitForFunction(() => /저장했습니다|못했|취소/.test(document.getElementById('vidMsg').textContent), { timeout: 120000 });
    const ui = await ev(() => ({ msg: document.getElementById('vidMsg').textContent, ok: document.getElementById('vidMsg').classList.contains('ok') }));
    const uiFile = path.join(outDir, 'jig_분해도.mp4');
    check(ui.ok && fs.existsSync(uiFile) && fs.readFileSync(uiFile).subarray(4, 8).toString('latin1') === 'ftyp', 'the dialog makes the video and saves it in the folder', ui.msg);
    const confirmed = () => new Promise((r) => page.once('dialog', async (d) => { const m = d.message(); await d.accept(); r(m); }));
    let asked = confirmed();
    await page.click('#btnVidCreate');
    const q = await asked;
    await page.waitForFunction(() => !window.__sv.video.job && !document.getElementById('btnVidCreate').disabled && document.getElementById('vidMsg').classList.contains('ok'), { timeout: 120000 });
    check(/덮어쓸까요/.test(q), 'making it again asks before replacing the file', q);
    // Esc while it is being made cancels; then Esc closes the dialog
    asked = confirmed();
    await page.click('#btnVidCreate');
    await asked;
    await page.waitForFunction(() => !!window.__sv.video.job, { timeout: 20000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !window.__sv.video.job, { timeout: 20000 });
    const esc = await ev(() => document.getElementById('vidMsg').textContent);
    await page.keyboard.press('Escape');
    check(/취소/.test(esc) && await ev(() => document.getElementById('videoDlg').classList.contains('hidden')), 'Esc cancels a video being made, and then closes the dialog', esc);

    // ---- closing the tab stops its video: while it is encoded, and while it is saved
    const closed = await ev(async (p) => {
      const sv = window.__sv, t = sv.active, orig = window.fetch;
      let hit = false, open = null;
      window.fetch = (u, o = {}) => (String(u).endsWith('/api/save/video') ? new Promise((res, rej) => {
        hit = true;
        o.signal && o.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
        open = () => orig(u, o).then(res, rej);
      }) : orig(u, o));
      const pr = sv.runCommand('video', { path: p, width: 320, height: 240, fps: 10, hold_s: 0 }).then(() => 'done', (e) => e.message);
      while (!hit) await new Promise((r) => setTimeout(r, 10));
      document.querySelector('#tabs .tab .x').click(); // (the cover blocks the pointer; the tab's own close path)
      if (open) open();
      const res = await pr;
      window.fetch = orig;
      return { res, tabs: sv.tabs.length, left: !!sv.video.job };
    }, path.join(outDir, 'closed.mp4'));
    await wait(300);
    check(/취소/.test(closed.res) && closed.tabs === 0 && !closed.left && !fs.existsSync(path.join(outDir, 'closed.mp4')), 'closing the tab while its video is saved stops the upload (nothing written)', JSON.stringify(closed));
    await wait(200);
    check(!errors.length, 'no console errors', errors.join(' | '));
  } catch (e) {
    console.error(e);
    fails.push('exception: ' + e.message);
  } finally {
    await browser.close();
    srv.kill();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  // ---- saving on a drive without hard links (a copy that never replaces a file it was not told to)
  await (async () => {
    const port = PORT + 60, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-video-nolink-'));
    const s2 = spawn(process.execPath, [path.join(root, 'server.js'), `--port=${port}`],
      { env: { ...process.env, STEPVIEWER_NO_BROWSER: '1', STEPVIEWER_KEEPALIVE: '1', STEPVIEWER_PARENT_PID: String(process.pid), STEPVIEWER_TEST_NO_HARD_LINKS: '1' }, stdio: 'pipe' });
    await wait(600);
    const post = (body, overwrite) => new Promise((res, rej) => {
      const req = require('node:http').request({ host: '127.0.0.1', port, method: 'POST', path: '/api/save/video',
        headers: { 'X-StepViewer': '1', 'X-Save-Dir': encodeURIComponent(dir), 'X-Save-Name': encodeURIComponent('v.mp4'), ...(overwrite ? { 'X-Overwrite': '1' } : {}), 'Content-Length': body.length } }, (r) => {
        const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => res(JSON.parse(Buffer.concat(c).toString())));
      });
      req.on('error', rej); req.end(body);
    });
    try {
      const a = await post(Buffer.from('AAA'), false), b = await post(Buffer.from('BBB'), false);
      const kept = fs.readFileSync(path.join(dir, 'v.mp4'), 'utf8');
      const c = await post(Buffer.from('CCC'), true);
      const now = fs.readFileSync(path.join(dir, 'v.mp4'), 'utf8'), left = fs.readdirSync(dir).filter((f) => f !== 'v.mp4');
      check(a.ok && b.exists && kept === 'AAA' && c.ok && now === 'CCC' && !left.length, 'without hard links: saved, an existing file kept unless overwrite, no temporary files', JSON.stringify({ a, b, c, left }));
    } finally { s2.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
  })().catch((e) => { fails.push('no-link test: ' + e.message); console.error(e); });
  console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
  process.exit(fails.length ? 1 : 0);
})();
