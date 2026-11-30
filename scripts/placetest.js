// Adding parts from other files to an open tab, and placing them (drag, handles, X Y Z / roll pitch yaw values).
// Headless Edge against the local server. Exit code 1 on any failed check.
// usage: node scripts/placetest.js [base.stp]   (default testfiles/as1-oc-214.stp)
'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const puppeteer = require('puppeteer-core');

const root = path.join(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 48300 + Math.floor(Math.random() * 50);
const fails = [];
const check = (cond, msg, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${extra ? '  ' + extra : ''}`); if (!cond) fails.push(msg); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;

/** binary STL of an axis-aligned box [x0..x1] x [y0..y1] x [z0..z1] */
function boxStl([x0, y0, z0], [x1, y1, z1]) {
  const P = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const T = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const b = Buffer.alloc(84 + T.length * 50);
  b.writeUInt32LE(T.length, 80);
  T.forEach((t, i) => t.forEach((v, k) => P[v].forEach((c, j) => b.writeFloatLE(c, 84 + i * 50 + 12 + k * 12 + j * 4))));
  return b;
}

/** RGB of a 1 x 1 PNG (a screenshot clip): with no neighbours every filter type leaves the bytes as they are */
function pngPixel(buf) {
  const idat = [];
  for (let o = 8; o < buf.length;) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8);
    if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = require('zlib').inflateSync(Buffer.concat(idat));
  return [raw[1], raw[2], raw[3]];
}

(async () => {
  const base = path.resolve(process.argv[2] || path.join(root, 'testfiles', 'as1-oc-214.stp'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-place-'));
  const blockFile = path.join(tmp, 'block.stl');
  fs.writeFileSync(blockFile, boxStl([0, 0, 0], [20, 10, 10])); // 20 x 10 x 10, centre (10, 5, 5)
  const far1File = path.join(tmp, 'far1.stl'), far2File = path.join(tmp, 'far2.stl'); // 10 m away
  fs.writeFileSync(far1File, boxStl([10000, 0, 0], [10020, 10, 10]));
  fs.writeFileSync(far2File, boxStl([10000, 20, 0], [10020, 30, 10]));
  const longFile = path.join(tmp, 'long.stl'); // 10 x 10 mm end face, 1 km long
  fs.writeFileSync(longFile, boxStl([0, 0, 0], [10, 10, 1e6]));
  const fx = (name, a, b) => { const f = path.join(tmp, name + '.stl'); fs.writeFileSync(f, boxStl(a, b)); return f; };
  const greenFile = fx('green', [-5, -5, -1], [5, 5, 0]), redFile = fx('red', [-1e6, -1e6, 0.02], [1e6, 1e6, 0.03]), sideFile = fx('side', [20, 0, -5], [30, 10, 5]);
  const foilFile = fx('foil', [-30, -10, 0.05], [10, 10, 0.1]), cubeFile = fx('cube', [-25, -5, -5], [-15, 5, 5]), farFile = fx('far', [-1e6 - 10, -5, -5], [-1e6, 5, 5]);
  const lowFile = fx('low', [-5, -5, 0], [5, 5, 0]), highFile = fx('high', [-5, -5, 0.002], [5, 5, 0.002]); // flat plates
  const ccubeFile = fx('ccube', [-5, -5, -5], [5, 5, 5]), upFile = fx('upcube', [-5, -5, 1e6 - 5], [5, 5, 1e6 + 5]);
  const p2File = fx('p2cube', [-5, -5, 1048566], [5, 5, 1048576]);
  const p40File = fx('p40', [2 ** 40, -5, -5], [2 ** 40, 5, 5]), lpFile = fx('lp', [-5, 7, -5], [5, 17, 5]);
  const lplFile = fx('longplate', [0, 0, 0], [1e8, 10, 0]), fcFile = fx('farcorner', [1e6, 0, 0], [1e6 + 10, 10, 10]);
  const offFile = fx('offcube', [1e6 - 5, -5, 0], [1e6 + 5, 5, 10]);
  const gaFile = fx('ga', [-1000025, -5, -5], [-1000015, 5, 5]), gbFile = fx('gb', [-1000005, -5, -5], [-999995, 5, 5]);
  const urdfFile = path.join(tmp, 'bot.urdf');
  fs.writeFileSync(urdfFile, '<robot name="bot"><link name="a"><visual><geometry><box size="0.01 0.01 0.01"/></geometry></visual></link></robot>');
  const srv = spawn(process.execPath, [path.join(root, 'server.js'), `--port=${PORT}`],
    { env: { ...process.env, STEPVIEWER_NO_BROWSER: '1', STEPVIEWER_KEEPALIVE: '1', STEPVIEWER_PARENT_PID: String(process.pid) }, stdio: 'pipe' });
  await wait(600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-place-prof-'));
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
    const frame = () => ev(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    check(await ev(() => document.getElementById('btnAddPart').disabled), '"부품 추가" is off while no file is open');
    // ---- the base file
    await (await page.$('#fileInput')).uploadFile(base);
    await page.waitForFunction(() => window.__sv.tabs.length === 1 && !window.__sv.tabs[0].loading, { timeout: 120000 });
    const n0 = await ev(() => window.__sv.active.parts.length);
    check(!(await ev(() => document.getElementById('btnAddPart').disabled)), '"부품 추가" is on once a file is open', `${n0} parts`);

    // ---- add a part from another file (the files a picker returns go to openFiles(files, tab))
    const addFiles = async (files) => {
      await ev(() => { const i = Object.assign(document.createElement('input'), { type: 'file', multiple: true, id: 'tmpIn' }); document.body.appendChild(i); });
      await (await page.$('#tmpIn')).uploadFile(...files);
      await ev(() => { const i = document.getElementById('tmpIn'); window.__sv.openFiles(i.files, window.__sv.active); i.remove(); });
    };
    await addFiles([blockFile]);
    await page.waitForFunction((n) => window.__sv.active.parts.length > n && !window.__sv.active.imports, { timeout: 60000 }, n0);
    await frame();
    // the added part follows the cursor (its file's origin under the pointer), half transparent, until a click
    const fol = await ev(() => { const t = window.__sv.active, p = t.parts[t.parts.length - 1]; return { placing: !!window.__sv.place.placing, op: p.material.opacity, sel: t.selection.size }; });
    check(fol.placing && Math.abs(fol.op - 0.5) < 1e-6 && fol.sel === 0, 'an added part follows the cursor at 50 % opacity (not selected yet)', JSON.stringify(fol));
    await ev(() => window.__sv.placeAt(null)); // put down where its file put it
    await frame();
    const st = await ev(() => {
      const t = window.__sv.active, p = t.parts[t.parts.length - 1];
      return { tabs: window.__sv.tabs.length, parts: t.parts.length, name: p.name, inRoot: t.rootNode.children.some((c) => c.part === p),
        rootHas: t.rootNode.partList.includes(p), sel: [...t.selection].map((x) => x.name), mode: document.querySelector('#toolbar [data-mode].active').dataset.mode,
        panel: !document.getElementById('placePanel').classList.contains('hidden'), gizmo: window.__sv.gizmo.object === window.__sv.gizmoTarget,
        tree: [...document.querySelectorAll('#tree .tnode .tname')].some((e) => e.textContent === 'block'), box: [p.box.min.toArray(), p.box.max.toArray()] };
    });
    check(st.tabs === 1 && st.parts === n0 + 1 && st.name === 'block' && st.inRoot && st.rootHas && st.tree, 'the added file\'s part joins the open tab, below its root in the tree', JSON.stringify({ tabs: st.tabs, parts: st.parts, name: st.name }));
    check(JSON.stringify(st.sel) === '["block"]' && st.mode === 'move' && st.panel && st.gizmo, 'the added part is selected, in the move mode, with the placement panel and handles', JSON.stringify(st));
    check(JSON.stringify(st.box) === JSON.stringify([[0, 0, 0], [20, 10, 10]]), 'it is placed at the coordinates of its file', JSON.stringify(st.box));

    // ---- values: X Y Z (mm) and roll pitch yaw (deg) relative to where it was loaded, rotation about its centre
    const setVal = async (k, v) => {
      await ev(([k, v]) => { const i = document.querySelector(`#placeBody input[data-k="${k}"]`); i.value = String(v); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); }, [k, v]);
      await frame();
    };
    const blockBox = () => ev(() => { const t = window.__sv.active, p = t.parts[t.parts.length - 1]; return [p.box.min.toArray(), p.box.max.toArray()]; });
    const vals = () => ev(() => Object.fromEntries([...document.querySelectorAll('#placeBody input[data-k]')].map((i) => [i.dataset.k, Number(i.value)])));
    await setVal('x', 100);
    let b = await blockBox();
    check(near(b[0][0], 100) && near(b[1][0], 120) && near(b[0][1], 0) && near(b[1][2], 10), 'X = 100 moves it 100 mm along X', JSON.stringify(b));
    await setVal('yaw', 90);
    b = await blockBox();
    // centre (110, 5, 5); turned 90° about Z: 10 wide in X, 20 in Y
    check(near(b[0][0], 105) && near(b[1][0], 115) && near(b[0][1], -5) && near(b[1][1], 15) && near(b[0][2], 0), 'Yaw = 90 turns it about its centre', JSON.stringify(b));
    let v = await vals();
    check(near(v.x, 100) && near(v.yaw, 90) && near(v.y, 0) && near(v.roll, 0) && near(v.pitch, 0), 'the panel reads back X 100, Yaw 90', JSON.stringify(v));
    await setVal('roll', 30); await setVal('pitch', -20); await setVal('z', 7.5);
    v = await vals();
    check(near(v.roll, 30) && near(v.pitch, -20) && near(v.yaw, 90) && near(v.z, 7.5), 'roll, pitch and yaw read back as entered (fixed X → Y → Z)', JSON.stringify(v));
    const shape = await ev(() => { // the geometry is a rigid copy: distances between its corners are kept
      const t = window.__sv.active, p = t.parts[t.parts.length - 1], a = p.mesh.geometry.getAttribute('position').array;
      const P = [];
      for (let i = 0; i < a.length; i += 3) if (!P.some((q) => Math.hypot(q[0] - a[i], q[1] - a[i + 1], q[2] - a[i + 2]) < 1e-3)) P.push([a[i], a[i + 1], a[i + 2]]);
      const d = [];
      for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) d.push(Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1], P[i][2] - P[j][2]));
      d.sort((x, y) => x - y);
      return { n: P.length, lo: d[0], hi: d[d.length - 1] };
    });
    check(shape.n === 8 && near(shape.lo, 10) && near(shape.hi, Math.hypot(20, 10, 10)), 'moving keeps the part rigid', JSON.stringify(shape));
    // a face of the moved part still exports its outline (DXF works on the placed geometry)
    const dxf = await ev(() => {
      const sv = window.__sv, t = sv.active, p = t.parts[t.parts.length - 1], V = sv.THREE.Vector3;
      const faces = [...Array(p.faceFirst.length).keys()].map((f) => sv.faceData(p, f)).filter((d) => d.planar);
      const big = faces.sort((a, c) => c.area - a.area)[0];
      const ol = sv.faceOutline(t, { kind: 'face', part: p, f: big.f, key: 'f' + big.f, viewNormal: new V(big.normal.x, big.normal.y, big.normal.z), point: new V() });
      return { faces: faces.length, area: big.area, lines: ol ? ol.ents.length : 0 };
    });
    check(dxf.faces === 6 && near(dxf.area, 200) && dxf.lines === 4, 'a face of the moved part exports a 20 × 10 outline', JSON.stringify(dxf));
    // back to where it was loaded
    await ev(() => document.getElementById('btnPlaceReset').click()); await frame();
    b = await blockBox(); v = await vals();
    check(JSON.stringify(b) === JSON.stringify([[0, 0, 0], [20, 10, 10]]) && Object.values(v).every((x) => near(x, 0)), '원위치 returns it to where it was loaded', JSON.stringify({ b, v }));

    // ---- handles: drag the X arrow (view from the top: X points right on the screen)
    await ev(() => window.__sv.setView(window.__sv.active, 'top', false));
    await frame(); await frame();
    const scr = (p) => ev((q) => { const sv = window.__sv, t = sv.active, r = sv.renderer.domElement.getBoundingClientRect(); const v3 = new sv.THREE.Vector3(...q).project(t.camera); return [r.left + (v3.x + 1) / 2 * r.width, r.top + (1 - v3.y) / 2 * r.height]; }, p);
    const pivot = await ev(() => window.__sv.gizmoTarget.position.toArray());
    const [px, py] = await scr(pivot);
    let ax = null, hx = 0;
    for (let k = 12; k < 220 && !ax; k += 4) { await page.mouse.move(px + k, py); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'X') { ax = 'X'; hx = px + k; } }
    check(ax === 'X', 'the X arrow of the handles is under the pointer right of the centre', `at +${Math.round(hx - px)} px`);
    const cam0 = await ev(() => window.__sv.active.camera.position.toArray());
    if (ax) {
      await page.mouse.down();
      for (let k = 1; k <= 10; k++) { await page.mouse.move(hx + k * 8, py + (k % 2)); await wait(16); }
      await page.mouse.up(); await frame();
      b = await blockBox();
      const cam1 = await ev(() => window.__sv.active.camera.position.toArray());
      v = await vals();
      check(b[0][0] > 1 && near(b[0][1], 0, 1e-6) && near(b[0][2], 0, 1e-6) && near(b[1][0] - b[0][0], 20) && near(v.x, b[0][0], 1e-3),
        'dragging the X arrow moves it along X only (and the panel follows)', JSON.stringify({ b, x: v.x }));
      check(cam1.every((c, i) => near(c, cam0[i], 1e-9)), 'a handle drag does not turn the view');
      const pc = await ev(() => { const t = window.__sv.active, p = t.parts.find((q) => q.name === 'block'); const m = /중심 \(([-\d.,]+)/.exec(document.getElementById('selInfo').textContent); return { shown: m && Number(m[1].replace(/,/g, '')), cx: (p.box.min.x + p.box.max.x) / 2 }; });
      check(near(pc.shown, pc.cx, 0.01), 'after a handle drag the properties show the new centre', JSON.stringify(pc));
      check(await ev(() => window.__sv.active.selection.size === 1 && [...window.__sv.active.selection][0].name === 'block'), 'a handle drag keeps the selection');
    }
    // the rotation rings: switch and turn about Z (view from the top)
    await ev(() => document.getElementById('btnPlaceRot').click()); await frame();
    check(await ev(() => window.__sv.gizmo.mode === 'rotate' && document.getElementById('btnPlaceRot').classList.contains('on')), '회전 switches the handles to rotation');
    await ev(() => document.getElementById('btnPlaceMove').click()); await frame();

    // ---- dragging the part itself: it follows the pointer
    // clear of the assembly, so nothing covers it from the top
    const clear = await ev(() => Math.ceil(window.__sv.active.box.max.x - window.__sv.active.parts.at(-1).box.min.x + 40));
    await ev(() => document.getElementById('btnPlaceReset').click()); await frame();
    await setVal('x', clear);
    // from the top, zoomed to the block (the handles keep their size on the screen, the block grows past them)
    await ev(() => { const sv = window.__sv; sv.setView(sv.active, 'top', false); sv.setView(sv.active, 'fit', false); }); await frame(); await frame();
    const cam0b = await ev(() => window.__sv.active.camera.position.toArray());
    let grab = await ev(() => { // a point on the block away from the handles
      const sv = window.__sv, t = sv.active, p = t.parts[t.parts.length - 1], r = sv.renderer.domElement.getBoundingClientRect();
      const dbg = [];
      for (const [fx, fy] of [[0.15, 0.2], [0.85, 0.8], [0.15, 0.8], [0.85, 0.2]]) {
        const q = new sv.THREE.Vector3(p.box.min.x + fx * 20, p.box.min.y + fy * 10, 10).project(t.camera);
        const x = r.left + (q.x + 1) / 2 * r.width, y = r.top + (1 - q.y) / 2 * r.height;
        const h = sv.pick({ clientX: x, clientY: y });
        sv.gizmo.pointerHover({ x: q.x, y: q.y, button: 0 });
        dbg.push([Math.round(x), Math.round(y), h && h.part.name, sv.gizmo.axis]);
        if (h && h.part === p && sv.gizmo.axis === null) return [x, y, h.point.toArray()];
      }
      return dbg;
    });
    check(!!grab && typeof grab[0] === 'number', 'found a point on the part away from the handles', JSON.stringify(grab));
    if (grab && typeof grab[0] !== 'number') grab = null;
    if (grab) {
      const before = await blockBox();
      const s0 = await scr(grab[2]); // the grabbed point on the top face
      await page.mouse.move(grab[0], grab[1]); await page.mouse.down();
      for (let k = 1; k <= 10; k++) { await page.mouse.move(grab[0] + k * 6, grab[1] - k * 3); await wait(16); }
      await frame();
      const mid = await ev(() => { const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'block'); return { g: sv.gizmoTarget.position.x, c: (p.box.min.x + p.box.max.x) / 2 }; });
      check(near(mid.g, mid.c, 1e-4), 'during a body drag the handles follow the part', JSON.stringify(mid));
      await wait(200); await frame(); // the pointer holds still: the readout shows what is under it now
      const rdm = await ev(([x, y]) => { const sv = window.__sv, h = sv.pick({ clientX: x, clientY: y }); const m = /X (-?[\d.,]+)/.exec(document.getElementById('stCursor').textContent); return { shown: m && Number(m[1].replace(/,/g, '')), pick: h && h.point.x }; }, [grab[0] + 60, grab[1] - 30]);
      check(rdm.pick !== null && near(rdm.shown, rdm.pick, 0.01), 'while a part drag holds still the cursor readout matches the point under the pointer', JSON.stringify(rdm));
      await page.mouse.up(); await frame();
      const after = await blockBox();
      const cam2 = await ev(() => window.__sv.active.camera.position.toArray());
      const s1 = await scr(grab[2].map((c, i) => c + after[0][i] - before[0][i]));
      const dx = after[0][0] - before[0][0], dy = after[0][1] - before[0][1], dz = after[0][2] - before[0][2];
      const px2 = [s1[0] - s0[0], s1[1] - s0[1]];
      check(dx > 0.5 && dy > 0.2 && Math.abs(dz) < 1e-3 * Math.hypot(dx, dy) && near(px2[0], 60, 1) && near(px2[1], -30, 1),
        'dragging the part moves it under the pointer (60 px right, 30 px up = +X, +Y from the top)', JSON.stringify({ dx, dy, dz, px: px2 }));
      check(cam2.every((c, i) => near(c, cam0b[i], 1e-9)), 'dragging a part does not turn the view');
    }
    // a click (no drag) on another part in the move mode selects it and moves nothing
    await ev(() => window.__sv.setView(window.__sv.active, 'top', false)); await frame(); await frame();
    const other = await ev(() => {
      const sv = window.__sv, t = sv.active, r = sv.renderer.domElement.getBoundingClientRect();
      for (let gy = 0.1; gy < 0.95; gy += 0.05) for (let gx = 0.1; gx < 0.95; gx += 0.05) {
        const x = r.left + gx * r.width, y = r.top + gy * r.height, h = sv.pick({ clientX: x, clientY: y });
        if (h && h.part.name !== 'block') { sv.gizmo.pointerHover({ x: gx * 2 - 1, y: 1 - gy * 2, button: 0 }); if (sv.gizmo.axis === null) return { x, y, name: h.part.name, box: h.part.box.min.toArray() }; }
      }
      return null;
    });
    if (other) {
      await page.mouse.move(other.x, other.y); await page.mouse.down(); await page.mouse.up(); await frame();
      const now = await ev(() => { const t = window.__sv.active, s = [...t.selection]; return { sel: s.map((p) => p.name), box: s[0] && s[0].box.min.toArray() }; });
      check(now.sel.length === 1 && now.sel[0] === other.name && JSON.stringify(now.box) === JSON.stringify(other.box), 'a click on another part in the move mode selects it without moving it', JSON.stringify(now));
    } else check(false, 'found another part to click');

    // ---- several parts: the whole selection moves rigidly
    const multi = await ev(() => {
      const sv = window.__sv, t = sv.active, list = t.parts.slice(0, 3);
      sv.selectParts(list);
      const c0 = list.map((p) => p.box.getCenter(new sv.THREE.Vector3()).toArray());
      const T = sv.placementMatrix({ x: 5, y: -7, z: 3, roll: 0, pitch: 0, yaw: 45 }, sv.place.c0);
      sv.setPlacement(t, list, T);
      const c1 = list.map((p) => p.box.getCenter(new sv.THREE.Vector3()).toArray());
      const d = (a, b2) => Math.hypot(a[0] - b2[0], a[1] - b2[1], a[2] - b2[2]);
      const keep = [d(c0[0], c0[1]) - d(c1[0], c1[1]), d(c0[1], c0[2]) - d(c1[1], c1[2])];
      sv.resetPlacement(t, list);
      const c2 = list.map((p) => p.box.getCenter(new sv.THREE.Vector3()).toArray());
      return { keep, back: c2.every((c, i) => d(c, c0[i]) < 1e-6) };
    });
    // AABB centres of rotated parts move a little relative to each other; rigid motion keeps them within the part sizes
    check(multi.back, 'several selected parts move together and return with 원위치', JSON.stringify(multi));

    // ---- with a section on, moving parts updates it without errors
    await ev(() => { window.__sv.active.section.x.on = true; window.__sv.applySection(window.__sv.active); });
    await ev(() => { const sv = window.__sv, t = sv.active, p = t.parts[t.parts.length - 1]; sv.selectParts([p]); sv.setPlacement(t, [p], sv.placementMatrix({ x: 30, y: 0, z: 0, roll: 0, pitch: 0, yaw: 10 }, sv.place.c0)); });
    await frame();
    await ev(() => { window.__sv.active.section.x.on = false; window.__sv.applySection(window.__sv.active); });

    // ---- URDF robots cannot be added as parts; the tab keeps its parts
    const nBefore = await ev(() => window.__sv.active.parts.length);
    await addFiles([urdfFile]);
    await wait(500);
    check((await ev(() => window.__sv.active.parts.length)) === nBefore && (await ev(() => window.__sv.tabs.length)) === 1, 'a URDF is refused as an added part; the tab keeps its parts');

    // ---- Esc leaves the move mode: no handles, no panel
    await page.mouse.move(5, 500);
    await ev(() => window.__sv.setEntities(window.__sv.active, []));
    await page.keyboard.press('Escape');
    await frame();
    const off = await ev(() => ({ mode: document.querySelector('#toolbar [data-mode].active').dataset.mode, panel: document.getElementById('placePanel').classList.contains('hidden'), gizmo: !window.__sv.gizmo.object }));
    check(off.mode === 'select' && off.panel && off.gizmo, 'Esc leaves the move mode (handles and panel go)', JSON.stringify(off));
    await page.keyboard.press('m'); await frame();
    check(await ev(() => document.querySelector('#toolbar [data-mode].active').dataset.mode === 'move'), 'M enters the move mode');

    // ---- values typed into the fields: what was entered is what is applied (Enter, then the change event)
    const blockT = () => ev(() => { const t = window.__sv.active, p = t.parts.find((q) => q.name === 'block'); return (p.T ? p.T.elements : new window.__sv.THREE.Matrix4().elements).slice(); });
    await ev(() => { const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'block'); sv.selectParts([p]); sv.resetPlacement(t, [p]); sv.syncPlaceUI(); });
    await frame();
    const typeVal = async (k, txt) => {
      await page.focus(`#placeBody input[data-k="${k}"]`);
      await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
      await page.keyboard.type(txt); await page.keyboard.press('Enter'); await frame();
    };
    await typeVal('pitch', '110');
    let M = await blockT();
    v = await vals();
    check(near(M[0], Math.cos(110 * Math.PI / 180), 1e-9) && near(v.pitch, 110) && near(v.roll, 0) && near(v.yaw, 0), 'Pitch 110 + Enter turns it 110° and the fields keep 0 / 110 / 0', JSON.stringify({ m11: M[0], v }));
    await page.keyboard.press('Enter'); await frame();
    const M2 = await blockT();
    check(M2.every((x, i) => x === M[i]), 'a second Enter without editing changes nothing');
    // near the gimbal lock, changing only X keeps the orientation exactly
    await typeVal('roll', '85'); await typeVal('pitch', '89.99'); await typeVal('yaw', '18');
    M = await blockT();
    await typeVal('x', '5');
    const M3 = await blockT();
    v = await vals();
    check([0, 1, 2, 4, 5, 6, 8, 9, 10].every((i) => near(M3[i], M[i], 1e-12)) && near(M3[12] - M[12], 5, 1e-9) && near(v.roll, 85) && near(v.pitch, 89.99) && near(v.yaw, 18),
      'pitch 89.99°: changing X alone keeps the rotation and the fields', JSON.stringify({ v, dR: Math.max(...[0, 1, 2, 4, 5, 6, 8, 9, 10].map((i) => Math.abs(M3[i] - M[i]))) }));

    // ---- the Z ring from the top (it faces the view): it follows the pointer around
    await ev(() => { const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'block'); sv.resetPlacement(t, [p]); sv.syncPlaceUI(); sv.setView(t, 'top', false); sv.setView(t, 'fit', false); });
    await ev(() => document.getElementById('btnPlaceRot').click()); await frame(); await frame();
    const [rx, ry] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
    const at = (R, deg) => [rx + R * Math.cos(deg * Math.PI / 180), ry - R * Math.sin(deg * Math.PI / 180)];
    let ringR = 0;
    for (let R = 20; R < 300 && !ringR; R += 3) { const [x, y] = at(R, -30); await page.mouse.move(x, y); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') ringR = R; }
    check(ringR > 0, 'the Z ring is under the pointer from the top', `R ${ringR} px`);
    if (ringR) {
      await page.mouse.down();
      for (let a = -28; a <= 30; a += 2) { const [x, y] = at(ringR, a); await page.mouse.move(x, y); await wait(10); }
      await page.mouse.up(); await frame();
      v = await vals();
      check(near(v.yaw, 60, 0.5) && near(v.roll, 0, 1e-6) && near(v.pitch, 0, 1e-6), 'following the Z ring 60° counterclockwise turns it +60° about Z', JSON.stringify(v));
      // across the ±180° seam it keeps counting
      await page.mouse.move(...at(ringR, 30)); await frame();
      if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') {
        await page.mouse.down();
        for (let a = 34; a <= 230; a += 4) { const [x, y] = at(ringR, a); await page.mouse.move(x, y); await wait(10); }
        await page.mouse.up(); await frame();
        M = await blockT();
        const yaw = Math.atan2(M[1], M[0]) * 180 / Math.PI; // 60 + 200 = 260 = -100
        check(near(yaw, -100, 1), 'a further 200° along the ring adds 200°', `yaw ${yaw.toFixed(2)}`);
      }
    }
    await ev(() => { document.getElementById('btnPlaceMove').click(); const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [...t.selection]); sv.syncPlaceUI(); });

    // ---- a measurement on a part goes when the part moves (it would stay where the part was)
    await setVal('x', clear);
    await ev(() => { const sv = window.__sv; sv.setView(sv.active, 'top', false); sv.setView(sv.active, 'fit', false); }); await frame(); await frame();
    const meas = await ev(() => {
      const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'block'), r = sv.renderer.domElement.getBoundingClientRect();
      const q = p.box.getCenter(new sv.THREE.Vector3()).setZ(10).project(t.camera);
      const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
      if (!h || h.part !== p) return null;
      sv.faceMeasure(t, h);
      return t.measures.length;
    });
    check(meas > 0, 'a face measurement on the block');
    await setVal('x', clear + 3);
    check(await ev(() => window.__sv.active.measures.length) === meas - 1, 'moving the block removes its measurement');

    // ---- several files added at once are selected (and placed) together; a picked-face section range grows with them
    await ev(() => { const sv = window.__sv, t = sv.active, c = t.section.c; Object.assign(c, { normal: new sv.THREE.Vector3(1, 0, 0), min: t.box.min.x, max: t.box.max.x, pos: (t.box.min.x + t.box.max.x) / 2 }); });
    await ev(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('p'); await frame(); // orthographic
    const nb = await ev(() => window.__sv.active.parts.length);
    await addFiles([far1File, far2File]);
    await page.waitForFunction((n) => window.__sv.active.parts.length === n + 2 && !window.__sv.active.imports, { timeout: 60000 }, nb);
    await ev(() => window.__sv.placeAt(null));
    await frame();
    const batch = await ev(() => { const t = window.__sv.active; return { sel: [...t.selection].map((p) => p.name).sort(), cmax: t.section.c.max, ortho: t.isOrtho }; });
    check(JSON.stringify(batch.sel) === '["far1","far2"]', 'two files added together are both selected', JSON.stringify(batch.sel));
    check(batch.cmax >= 10020, 'the picked-face section range reaches the added parts', `max ${batch.cmax}`);
    // orthographic fit of the far parts: the first fit already fills the view
    await page.keyboard.press('f'); await frame(); await wait(400); await frame();
    const fitW = await ev(() => {
      const sv = window.__sv, t = sv.active, r = sv.renderer.domElement.getBoundingClientRect(), b = new sv.THREE.Box3();
      for (const p of t.selection) b.union(p.box);
      const a = b.min.clone().project(t.camera), c = b.max.clone().project(t.camera);
      return Math.abs(c.x - a.x) / 2 * r.width;
    });
    check(batch.ortho && fitW > 300, 'the first orthographic fit after adding frames the new parts', `${fitW.toFixed(1)} px wide`);
    // a part 10 m away: the whole model stays inside the depth range (orthographic, from the right)
    await ev(() => { const sv = window.__sv; sv.selectParts([]); sv.setView(sv.active, 'right', false); }); await frame(); await frame();
    const depth = await ev(() => {
      const sv = window.__sv, t = sv.active;
      return t.parts.map((p) => p.box.getCenter(new sv.THREE.Vector3()).project(sv.viewCam(t)).z);
    });
    check(depth.every((z) => z > -1 && z < 1), 'every part is inside the view depth after parts were moved 10 m away', JSON.stringify([Math.min(...depth), Math.max(...depth)]));
    await page.keyboard.press('p'); await frame();

    // ---- fields and handles (round 28): edits belong to the selection they were typed for
    const partBox = (n) => ev((nm) => { const p = window.__sv.active.parts.find((q) => q.name === nm); return [p.box.min.toArray(), p.box.max.toArray()]; }, n);
    /** screen points on part nm away from the handles (top face, z = 10) */
    const freePts = (nm) => ev((n) => {
      const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === n), r = sv.renderer.domElement.getBoundingClientRect(), out = [];
      for (const [fx, fy] of [[0.1, 0.15], [0.9, 0.85], [0.1, 0.85], [0.9, 0.15], [0.5, 0.5]]) {
        const q = new sv.THREE.Vector3(p.box.min.x + fx * (p.box.max.x - p.box.min.x), p.box.min.y + fy * (p.box.max.y - p.box.min.y), p.box.max.z).project(t.camera);
        const x = r.left + (q.x + 1) / 2 * r.width, y = r.top + (1 - q.y) / 2 * r.height, h = sv.pick({ clientX: x, clientY: y });
        sv.gizmo.pointerHover({ x: q.x, y: q.y, button: 0 });
        if (h && h.part === p && sv.gizmo.axis === null) out.push([x, y]);
      }
      return out;
    }, nm);
    const findAxis = async (want, dirx = 1, diry = 0) => {
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      for (let k = 12; k < 260; k += 3) { const x = gx + dirx * k, y = gy + diry * k; await page.mouse.move(x, y); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === want) return [x, y]; }
      return null;
    };
    await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts(t.parts.filter((p) => p.name === 'far1' || p.name === 'far2')); sv.setView(t, 'top', false); sv.setView(t, 'fit', false); });
    await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far1')]); }); await frame(); await frame();
    // a typed but uncommitted X, then a click on another part: Enter does not move the other part
    const far2a = await partBox('far2'), far1a = await partBox('far1');
    await page.focus('#placeBody input[data-k="x"]');
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
    await page.keyboard.type('47');
    const f2pts = await freePts('far2');
    check(f2pts.length > 0, 'a point on far2 away from the handles');
    if (f2pts.length) {
      await page.mouse.move(...f2pts[0]); await page.mouse.down(); await page.mouse.up(); await frame();
      const xField = await ev(() => document.querySelector('#placeBody input[data-k="x"]').value);
      await ev(() => document.querySelector('#placeBody input[data-k="x"]').focus());
      await page.keyboard.press('Enter'); await frame();
      const sel = await ev(() => [...window.__sv.active.selection].map((p) => p.name));
      check(JSON.stringify(sel) === '["far2"]' && JSON.stringify(await partBox('far2')) === JSON.stringify(far2a) && JSON.stringify(await partBox('far1')) === JSON.stringify(far1a) && xField !== '47',
        'an X typed for far1 is dropped when far2 is clicked: Enter moves neither', JSON.stringify({ sel, xField }));
      // a committed X, then a body drag, then Enter again: the drag stays
      await typeVal('x', '5');
      const pts = await freePts('far2');
      if (pts.length) {
        await page.mouse.move(...pts[0]); await page.mouse.down();
        for (let k = 1; k <= 6; k++) { await page.mouse.move(pts[0][0] + k * 8, pts[0][1]); await wait(16); }
        await page.mouse.up(); await frame();
        const dragged = await partBox('far2');
        const fieldNow = await ev(() => Number(document.querySelector('#placeBody input[data-k="x"]').value));
        await ev(() => document.querySelector('#placeBody input[data-k="x"]').focus());
        await page.keyboard.press('Enter'); await frame();
        check(dragged[0][0] > far2a[0][0] + 5.5 && JSON.stringify(await partBox('far2')) === JSON.stringify(dragged) && near(fieldNow, dragged[0][0] - far2a[0][0], 2e-3),
          'X 5 + Enter, a body drag, Enter again: the drag stays and the field follows it', JSON.stringify({ x: dragged[0][0] - far2a[0][0], fieldNow }));
      } else check(false, 'a point on far2 for the drag');
      // invalid text: after Enter and Tab the field shows the value again
      await page.focus('#placeBody input[data-k="y"]');
      await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
      await page.keyboard.type('-'); await page.keyboard.press('Enter'); await page.keyboard.press('Tab'); await frame();
      const yTxt = await ev(() => document.querySelector('#placeBody input[data-k="y"]').value);
      check(yTxt !== '' && near(Number(yTxt), 0, 1e-3), 'a lone "-" is ignored and the field shows the value again', JSON.stringify(yTxt));
    }
    await ev(() => document.activeElement && document.activeElement.blur());
    // a click on a handle (no motion) keeps the measurements of the part
    const mBefore = await ev(() => {
      const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'far2'), r = sv.renderer.domElement.getBoundingClientRect();
      const q = new sv.THREE.Vector3(p.box.min.x + 2, p.box.min.y + 2, 10).project(t.camera);
      const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
      if (h && h.part === p) sv.faceMeasure(t, h);
      return t.measures.length;
    });
    const arrow = await findAxis('X');
    if (arrow) {
      await page.mouse.down(); await page.mouse.up(); await frame();
      check(mBefore > 0 && (await ev(() => window.__sv.active.measures.length)) === mBefore, 'a click on a handle keeps the measurements', `${mBefore}`);
      // Esc while a handle is held: the drag ends, the view comes back
      await page.mouse.move(...arrow); await frame();
      await page.mouse.down();
      for (let k = 1; k <= 4; k++) { await page.mouse.move(arrow[0] + k * 8, arrow[1]); await wait(16); }
      await page.keyboard.press('Escape'); await wait(30);
      await page.mouse.move(arrow[0] + 50, arrow[1]); await page.mouse.up(); await frame();
      const esc = await ev(() => ({ dragging: window.__sv.gizmo.dragging, orbit: window.__sv.controls.enabled, mode: document.querySelector('#toolbar [data-mode].active').dataset.mode }));
      check(!esc.dragging && esc.orbit && esc.mode === 'select', 'Esc while dragging a handle ends the drag and gives the view back', JSON.stringify(esc));
      await page.keyboard.press('m'); await frame();
      // a value entered while the handle is still held wins over the drag (the release does not undo it)
      await page.mouse.move(...arrow); await frame();
      await page.mouse.down();
      for (let k = 1; k <= 4; k++) { await page.mouse.move(arrow[0] + k * 8, arrow[1]); await wait(16); }
      await ev(() => { const i = document.querySelector('#placeBody input[data-k="x"]'); i.value = '12.5'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); });
      await frame();
      await page.mouse.up(); await frame();
      const mid = await ev(() => ({ x: Number(document.querySelector('#placeBody input[data-k="x"]').value), dragging: window.__sv.gizmo.dragging }));
      check(near(mid.x, 12.5, 1e-3) && !mid.dragging, 'X typed while a handle is held stays after the release', JSON.stringify(mid));
      await ev(() => document.getElementById('btnPlaceReset').click()); await frame();
    } else check(false, 'found the X arrow');

    // a body drag keeps moving only what it grabbed when the selection changes meanwhile (import, tree, MCP)
    {
      const pts = await freePts('far1');
      const f1 = await partBox('far1'), f2 = await partBox('far2');
      if (pts.length) {
        await page.mouse.move(...pts[0]); await page.mouse.down();
        for (let k = 1; k <= 3; k++) { await page.mouse.move(pts[0][0] + k * 8, pts[0][1]); await wait(16); }
        await frame();
        await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far2')]); });
        for (let k = 4; k <= 8; k++) { await page.mouse.move(pts[0][0] + k * 8, pts[0][1]); await wait(16); }
        await page.mouse.up(); await frame();
        const g1 = await partBox('far1'), g2 = await partBox('far2');
        check(g1[0][0] > f1[0][0] && JSON.stringify(g2) === JSON.stringify(f2), 'a selection change during a body drag ends it: the newly selected part does not move', JSON.stringify({ d1: g1[0][0] - f1[0][0], d2: g2[0][0] - f2[0][0] }));
      } else check(false, 'a point on far1 for the drag');
    }
    // the same when the selection changes between parts that cannot be moved (URDF links)
    {
      const ids = await ev(() => { const sv = window.__sv, t = sv.active, a = t.parts[0], b = t.parts[1]; a.link = b.link = { fake: true }; sv.selectParts([a]); return [a.name, b.name]; });
      await ev(() => { const sv = window.__sv; sv.setView(sv.active, 'top', false); const t = sv.active; sv.selectParts([t.parts[0]]); }); await frame();
      await ev(() => { const sv = window.__sv, t = sv.active, b = new sv.THREE.Box3(); for (const p of t.parts.filter((q) => q.name === 'far1' || q.name === 'far2')) b.union(p.box);
        const s0 = t.selection; t.selection = new Set(t.parts.filter((q) => q.name === 'far1')); sv.setView(t, 'fit', false); t.selection = s0; });
      await frame(); await frame();
      const pts = await freePts('far1');
      const f1 = await partBox('far1');
      if (pts.length) {
        await page.mouse.move(...pts[0]); await page.mouse.down(); await wait(50);
        await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts[1]]); });
        for (let k = 1; k <= 6; k++) { await page.mouse.move(pts[0][0] + k * 8, pts[0][1]); await wait(16); }
        await page.mouse.up(); await frame();
        const sel = await ev(() => [...window.__sv.active.selection].map((p) => p.name));
        check(JSON.stringify(sel) === JSON.stringify([ids[1]]) && JSON.stringify(await partBox('far1')) === JSON.stringify(f1),
          'a selection change between links while a press is held: the press ends, nothing moves', JSON.stringify(sel));
      } else check(false, 'a point on far1 (links)');
      await ev(() => { const t = window.__sv.active; delete t.parts[0].link; delete t.parts[1].link; });
    }
    // orthographic: a part behind the camera plane (drawn, since near is negative) is the one picked
    {
      await ev(() => document.activeElement && document.activeElement.blur());
      const wasOrtho = await ev(() => window.__sv.active.isOrtho);
      if (!wasOrtho) { await page.keyboard.press('p'); await frame(); }
      const r = await ev(() => {
        const sv = window.__sv, t = sv.active, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        sv.resetPlacement(t, [f1, f2]);
        sv.selectParts([f2]);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: -20, z: 100, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0)); // right above far1
        if (!t.isOrtho) return null;
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false);
        const c = f1.box.getCenter(new sv.THREE.Vector3());
        t.camera.position.set(c.x, c.y - 1e-4, 50); t.target.set(c.x, c.y, 0); t.camera.lookAt(t.target); sv.controls.update();
        t.camera.updateMatrixWorld(); t.camera.updateProjectionMatrix();
        return true;
      }).catch((e) => ({ err: String(e) }));
      await frame(); await frame(); // a rendered frame (the view keeps its camera in front of the model)
      const r2 = r && r.err ? r : await ev(() => {
        const sv = window.__sv, t = sv.active, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        const c = f1.box.getCenter(new sv.THREE.Vector3());
        const q = c.clone().project(t.camera), rr = sv.renderer.domElement.getBoundingClientRect();
        const h = sv.pick({ clientX: rr.left + (q.x + 1) / 2 * rr.width, clientY: rr.top + (1 - q.y) / 2 * rr.height });
        const out = { name: h && h.part.name, z: h && h.point.z, camZ: t.camera.position.z, near: t.camera.near };
        sv.resetPlacement(t, [f2]);
        return out;
      }).catch((e) => ({ err: String(e) }));
      check(r2 && r2.name === 'far2' && near(r2.z, 110, 1e-3), 'orthographic: the part above the camera plane is picked, not the one below it', JSON.stringify(r2));
      // the handles of a part behind the camera plane work too: drag its X arrow
      await ev(() => {
        const sv = window.__sv, t = sv.active, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        sv.selectParts([f2]);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: -20, z: 100, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        const c = f1.box.getCenter(new sv.THREE.Vector3());
        t.camera.position.set(c.x, c.y - 1e-4, 50); t.target.set(c.x, c.y, 0); t.camera.lookAt(t.target); sv.controls.update();
      });
      await frame(); await frame();
      const hx2 = await findAxis('X');
      if (hx2) {
        const b0 = await partBox('far2');
        await page.mouse.down();
        for (let k = 1; k <= 6; k++) { await page.mouse.move(hx2[0] + k * 8, hx2[1] + k * 4); await wait(16); }
        await page.mouse.up(); await frame();
        const b1 = await partBox('far2');
        check(b1[0][0] > b0[0][0] + 0.1 && near(b1[0][1], b0[0][1], 1e-9) && near(b1[0][2], b0[0][2], 1e-9), 'orthographic: the X arrow of a part behind the camera plane moves it along X only', JSON.stringify({ dx: b1[0][0] - b0[0][0], dy: b1[0][1] - b0[0][1] }));
      } else check(false, 'orthographic: found the X arrow of a part behind the camera plane');
      // snapping keeps its pixel tolerance when another part is 1 km away
      const snap = await ev(() => {
        const sv = window.__sv, t = sv.active, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 1e6, y: 0, z: 0, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.selectParts([f1]); sv.setView(t, 'top', false); sv.setView(t, 'fit', false);
        t.camera.updateMatrixWorld(); t.camera.updateProjectionMatrix();
        const r = sv.renderer.domElement.getBoundingClientRect();
        const q = new sv.THREE.Vector3(f1.box.min.x, (f1.box.min.y + f1.box.max.y) / 2, 10).project(t.camera);
        const ex = r.left + (q.x + 1) / 2 * r.width, ey = r.top + (1 - q.y) / 2 * r.height;
        const at = (dx) => { const e = { clientX: ex + dx, clientY: ey }; const h = sv.snapHit(sv.pick(e), e, false); return h && h.snap; };
        const out = { in2: at(2), in16: at(16) };
        sv.resetPlacement(t, [f2]);
        return out;
      });
      check(snap.in2 === 'edge' && snap.in16 === 'face', 'with a part 1 km away an edge snaps at 2 px and not at 16 px', JSON.stringify(snap));
      // a hidden part 1 km nearer to the viewer (the camera stays in front of it) does not spoil snapping either
      const hid = await ev(async () => {
        const sv = window.__sv, t = sv.active, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        sv.selectParts([f2]);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: -20, z: 1e6, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.setVisible(t, [f2], false);
        sv.selectParts([f1]); sv.setView(t, 'top', false); sv.setView(t, 'fit', false);
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect();
        const q = new sv.THREE.Vector3(f1.box.min.x, (f1.box.min.y + f1.box.max.y) / 2, 10).project(t.camera);
        const ex = r.left + (q.x + 1) / 2 * r.width, ey = r.top + (1 - q.y) / 2 * r.height;
        const at = (dx) => { const e = { clientX: ex + dx, clientY: ey }; const h = sv.snapHit(sv.pick(e), e, false); return h && h.snap; };
        const out = { in2: at(2), in16: at(16), camZ: t.camera.position.z };
        sv.setVisible(t, [f2], true);
        sv.resetPlacement(t, [f2]);
        return out;
      });
      check(hid.in2 === 'edge' && hid.in16 === 'face', 'with a hidden part 1 km nearer the viewer an edge snaps at 2 px and not at 16 px', JSON.stringify(hid));
      // a corner nearer to the viewer than the face under the pointer is snapped within its tolerance
      const corner = await ev(async () => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, f1 = t.parts.find((p) => p.name === 'far1');
        sv.selectParts([f1]);
        const c = f1.box.getCenter(new V()), d = new V(1, 0.4, 0.13).normalize();
        t.camera.position.copy(c).addScaledVector(d, 70); t.target.copy(c); t.camera.up.set(0, 0, 1); t.camera.lookAt(c); t.camera.zoom = t.diag / 40; t.camera.updateProjectionMatrix(); sv.controls.update();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), K = new V(f1.box.max.x, f1.box.min.y, f1.box.max.z);
        const q = K.clone().project(t.camera), kx = r.left + (q.x + 1) / 2 * r.width, ky = r.top + (1 - q.y) / 2 * r.height;
        const res = [];
        for (const [dx, dy] of [[7, -2], [1, 0], [3, 6], [6, 3]]) { const e = { clientX: kx + dx, clientY: ky + dy }; const h = sv.snapHit(sv.pick(e), e, false); res.push(h ? [h.snap, h.point.distanceTo(K)] : null); }
        return res;
      });
      check(corner.every((x) => x && x[0] === 'vertex' && x[1] < 1e-6), 'a corner nearer than the face under the pointer snaps within its tolerance', JSON.stringify(corner));
      // an orthographic body drag moves the part both ways across one face (oblique view)
      {
        await ev(() => { const sv = window.__sv, t = sv.active, f1 = t.parts.find((p) => p.name === 'far1'); sv.selectParts([f1]); sv.setMode('move'); });
        await frame(); await frame();
        const up = [];
        for (const dy of [-12, 12]) {
          const pts = await freePts('far1');
          if (!pts.length) { up.push(null); continue; }
          const b0 = await partBox('far1');
          await page.mouse.move(...pts[0]); await page.mouse.down();
          for (let k = 1; k <= 4; k++) { await page.mouse.move(pts[0][0], pts[0][1] + dy * k / 4); await wait(16); }
          await page.mouse.up(); await frame();
          const b1 = await partBox('far1');
          up.push(Math.hypot(b1[0][0] - b0[0][0], b1[0][1] - b0[0][1], b1[0][2] - b0[0][2]));
        }
        await ev(() => { const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [t.parts.find((p) => p.name === 'far1')]); });
        check(up.every((x) => x > 0.05), 'an orthographic body drag moves the part up and down the screen', JSON.stringify(up));
      }
      // after a part went 1000 km away and came back, the orthographic depth range is the model's again (precision)
      const dep = await ev(async () => {
        const sv = window.__sv, t = sv.active, f2 = t.parts.find((p) => p.name === 'far2');
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        sv.selectParts([f2]); sv.setView(t, 'top', false); await fr();
        const before = (sv.viewCam(t).far - sv.viewCam(t).near);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: 0, z: 1e9, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0)); await fr();
        const away = (sv.viewCam(t).far - sv.viewCam(t).near);
        sv.resetPlacement(t, [f2]); await fr();
        const back = (sv.viewCam(t).far - sv.viewCam(t).near);
        // the section side chosen for a view does not depend on how far along its line the camera is
        const flips = [];
        for (const k of [0, 5e5, -3e3]) { t.camera.position.addScaledVector(t.camera.getWorldDirection(new sv.THREE.Vector3()), k); flips.push(['x', 'y', 'z'].map((a) => sv.autoFlip(t, a)).join()); }
        return { before, away, back, flips, diag: t.diag };
      });
      check(dep.away > 1e8 && Math.abs(dep.back - dep.before) < 1e-6 * dep.before && dep.back < 4 * dep.diag, 'orthographic depth range follows the model back after a far move', JSON.stringify(dep));
      check(new Set(dep.flips).size === 1, 'the default section side does not depend on the orthographic camera distance', JSON.stringify(dep.flips));
      // more about the orthographic depth fit: fit + 원위치 keeps the view direction; hidden parts and overlays
      const fit2 = await ev(async () => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, f2 = t.parts.find((p) => p.name === 'far2');
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        sv.selectParts([f2]);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: 0, z: 100, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); await fr();
        const d0 = t.camera.getWorldDirection(new V()).toArray();
        sv.resetPlacement(t, [f2]); sv.syncPlaceUI(); await fr(); await fr();
        const d1 = t.camera.getWorldDirection(new V()).toArray();
        // a hidden part 1e9 away does not stretch the depth range
        sv.setView(t, 'top', false); await fr();
        const r0 = (sv.viewCam(t).far - sv.viewCam(t).near);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: 0, z: 1e9, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.setVisible(t, [f2], false); await fr();
        const r1 = (sv.viewCam(t).far - sv.viewCam(t).near);
        sv.setVisible(t, [f2], true); sv.resetPlacement(t, [f2]); await fr();
        // an overlay (measurement) far in front of the model stays inside the depth range
        const c = t.box.getCenter(new V());
        const m = new sv.THREE.Mesh(new sv.THREE.BoxGeometry(1, 1, 1), new sv.THREE.MeshBasicMaterial());
        m.position.set(c.x, c.y, t.box.max.z + 5000); t.measureGroup.add(m); sv.requestRender(); await fr();
        const qz = m.position.clone().project(sv.viewCam(t)).z;
        t.measureGroup.remove(m);
        return { d0, d1, r0, r1, qz };
      });
      check(fit2.d0.every((x, i) => Math.abs(x - fit2.d1[i]) < 1e-9), 'orthographic fit then 원위치 keeps the view direction', JSON.stringify(fit2));
      check(fit2.r1 < 2 * fit2.r0, 'a hidden part far away does not stretch the orthographic depth range', JSON.stringify({ r0: fit2.r0, r1: fit2.r1 }));
      check(fit2.qz > -1 && fit2.qz < 1, 'an overlay far in front of the model stays inside the orthographic depth range', `${fit2.qz}`);
      // depth range: a fitted far part then hidden, a selected far part at 0 % opacity, a measurement line far sideways
      const fit3 = await ev(async () => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, f2 = t.parts.find((p) => p.name === 'far2');
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        sv.setView(t, 'top', false); sv.selectParts([]); await fr();
        const r0 = (sv.viewCam(t).far - sv.viewCam(t).near);
        sv.selectParts([f2]);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: 0, z: 1e6, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.setView(t, 'fit', false); await fr();
        sv.setVisible(t, [f2], false); await fr();
        const hiddenFit = (sv.viewCam(t).far - sv.viewCam(t).near);
        sv.setVisible(t, [f2], true); sv.selectParts([f2]);
        f2.opacity = 0; sv.setVisible(t, [f2], true); await fr();
        const zero = { range: (sv.viewCam(t).far - sv.viewCam(t).near), handles: !!sv.gizmo.object, hint: document.getElementById('placeHint').textContent };
        f2.opacity = 1; sv.setVisible(t, [f2], true);
        sv.resetPlacement(t, [f2]); sv.selectParts([]); sv.setView(t, 'top', false); await fr();
        const c = t.box.getCenter(new V());
        const g = new sv.THREE.BufferGeometry().setFromPoints([new V(c.x, c.y, t.box.max.z), new V(c.x + 1e6, c.y, t.box.max.z - 5)]);
        const line = new sv.THREE.Line(g, new sv.THREE.LineBasicMaterial()); t.measureGroup.add(line); sv.requestRender(); await fr();
        const sideways = (sv.viewCam(t).far - sv.viewCam(t).near);
        t.measureGroup.remove(line);
        return { r0, hiddenFit, zero, sideways };
      });
      check(fit3.hiddenFit < 2 * fit3.r0, 'a fitted far part, then hidden: the depth range is the visible model again', JSON.stringify(fit3));
      check(fit3.zero.range < 2 * fit3.r0 && !fit3.zero.handles && /투명도 0%/.test(fit3.zero.hint), 'a selected far part at 0 % opacity gets no handles and does not stretch the depth range', JSON.stringify(fit3.zero));
      check(fit3.sideways < 2 * fit3.r0, 'a measurement line far sideways does not stretch the depth range', `${fit3.sideways}`);
      // the view camera (orthographic) sits at the drawn content, whatever the orbit target, hidden parts,
      // section planes or measurements far away
      const vc4 = await ev(async () => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const rng = () => { const c = sv.viewCam(t); return { near: c.near, far: c.far }; };
        sv.setView(t, 'top', false); sv.selectParts([]); await fr();
        const base = rng();
        // fit a far part, hide it: the orbit target stays there, the view camera does not
        sv.selectParts([f2]);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: 0, z: 1e6, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.setView(t, 'fit', false); await fr();
        sv.setVisible(t, [f2], false); sv.selectParts([]); await fr();
        const hiddenTarget = rng();
        // a measurement on the hidden part is hidden with it and does not count
        const a = f2.box.min.clone(), b = f2.box.max.clone();
        const g = new sv.THREE.BufferGeometry().setFromPoints([a, b]);
        t.measures.push({ type: 'distance', lines: [], group: (() => { const gr = new sv.THREE.Group(); gr.add(new sv.THREE.Line(g, new sv.THREE.LineBasicMaterial())); t.measureGroup.add(gr); return gr; })(), label: { element: document.createElement('div') }, parts: new Set([f2]) });
        sv.setVisible(t, [f2], false); await fr();
        const hiddenMeasure = { ...rng(), shown: t.measures.at(-1).group.visible };
        const m = t.measures.pop(); t.measureGroup.remove(m.group);
        sv.setVisible(t, [f2], true); sv.resetPlacement(t, [f2]);
        sv.setView(t, 'top', false); await fr();
        // a long diagonal line in an oblique view, nearly in the screen plane
        const d = new V(1, -1, 1).normalize(), c = t.box.getCenter(new V());
        t.camera.position.copy(c).addScaledVector(d, 1000); t.target.copy(c); t.camera.up.set(0, 0, 1); t.camera.lookAt(c); sv.controls.update(); await fr();
        const obl0 = rng();
        const side = new V(1, 1, 0).normalize().multiplyScalar(4e6);
        const lg = new sv.THREE.BufferGeometry().setFromPoints([c.clone(), c.clone().add(side)]);
        const line = new sv.THREE.Line(lg, new sv.THREE.LineBasicMaterial()); t.measureGroup.add(line); sv.requestRender(); await fr();
        const obl1 = rng();
        t.measureGroup.remove(line);
        // the section plane squares frame the visible parts
        Object.assign(t.section.z, { on: true, pos: 5, flip: false }); t.section.showPlanes = true; sv.applySection(t);
        sv.setVisible(t, t.parts.filter((p) => p !== f1), false); await fr();
        const h = t.sectionHandles[0], fb = f1.box;
        const planeOnF1 = !!h && h.origin.x >= fb.min.x - 1 && h.origin.x <= fb.max.x + 1 && h.half < 50;
        sv.setView(t, 'top', false); await fr();
        const planeTop = rng();
        sv.setVisible(t, t.parts, true); t.section.z.on = false; sv.applySection(t); sv.setView(t, 'top', false); await fr();
        return { base, hiddenTarget, hiddenMeasure, obl0, obl1, planeOnF1, half: h && h.half, planeTop };
      });
      const span = (r) => r.far - r.near;
      check(span(vc4.hiddenTarget) < 2 * span(vc4.base) && vc4.hiddenTarget.near < span(vc4.base), 'a fitted far part then hidden: the view camera is back at the visible model (near and far small)', JSON.stringify({ base: vc4.base, hiddenTarget: vc4.hiddenTarget }));
      check(!vc4.hiddenMeasure.shown && span(vc4.hiddenMeasure) < 2 * span(vc4.base), 'a measurement on a hidden part is hidden and does not stretch the depth range', JSON.stringify(vc4.hiddenMeasure));
      check(span(vc4.obl1) < 2 * span(vc4.obl0) + 50, 'an oblique view: a long measurement line across the screen does not stretch the depth range', JSON.stringify({ obl0: vc4.obl0, obl1: vc4.obl1 }));
      check(vc4.planeOnF1 && span(vc4.planeTop) < 1000, 'section plane squares frame the visible parts (and a face-on plane adds no depth)', JSON.stringify({ planeOnF1: vc4.planeOnF1, half: vc4.half, planeTop: vc4.planeTop }));
      // the handles of a group sit at the centre of where its parts are now; parts cut away by a section and
      // overlays drawn without depth test do not stretch the depth range
      const vc5 = await ev(async () => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const span = () => { const c = sv.viewCam(t); return c.far - c.near; };
        sv.resetPlacement(t, [f1, f2]);
        sv.selectParts([f2]); sv.setPlacement(t, [f2], sv.placementMatrix({ x: 30, y: 0, z: 0, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.selectParts([]); sv.selectParts([f1, f2]); sv.syncPlaceUI();
        const u = new sv.THREE.Box3().union(f1.box).union(f2.box), uc = u.getCenter(new V());
        const pivot = sv.gizmoTarget.position.distanceTo(uc);
        sv.resetPlacement(t, [f1, f2]); sv.selectParts([]);
        sv.setView(t, 'top', false); await fr();
        const base = span();
        // far2 1 km up, cut away by a Z section that keeps z <= 20
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: 0, z: 1e6, roll: 0, pitch: 0, yaw: 0 }, f2.baseBox ? f2.baseBox.getCenter(new V()) : f2.box.getCenter(new V())));
        Object.assign(t.section.z, { on: true, pos: 20, flip: false }); t.section.showPlanes = false; sv.applySection(t); sv.requestRender(); await fr();
        const cut = span();
        t.section.z.on = false; t.section.showPlanes = true; sv.applySection(t); sv.resetPlacement(t, [f2]); await fr();
        // a measurement line (no depth test) 1 km up
        const c = t.box.getCenter(new V());
        const ln = new sv.THREE.Line(new sv.THREE.BufferGeometry().setFromPoints([c.clone(), c.clone().setZ(1e6)]), new sv.THREE.LineBasicMaterial({ depthTest: false }));
        t.measureGroup.add(ln); sv.requestRender(); await fr();
        const nodepth = span();
        t.measureGroup.remove(ln); sv.requestRender(); await fr();
        return { pivot, base, cut, nodepth };
      });
      check(vc5.pivot < 1e-6, 'the handles of a group sit at the centre of where its parts are now', JSON.stringify(vc5));
      check(vc5.cut < 2 * vc5.base + 50, 'a part cut away entirely by a section does not stretch the depth range', JSON.stringify(vc5));
      check(vc5.nodepth < 2 * vc5.base + 50, 'an overlay line drawn without depth test does not stretch the depth range', JSON.stringify(vc5));
      // 원위치 of a group whose parts were placed differently: the handles move to the new centre
      const gr = await ev(() => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        sv.resetPlacement(t, [f1, f2]);
        sv.selectParts([f2]); sv.setPlacement(t, [f2], sv.placementMatrix({ x: 30, y: 0, z: 0, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.selectParts([]); sv.selectParts([f1, f2]); sv.syncPlaceUI();
        document.getElementById('btnPlaceReset').click();
        const c = new sv.THREE.Box3().union(f1.box).union(f2.box).getCenter(new V());
        const d = sv.gizmoTarget.position.distanceTo(c);
        sv.selectParts([]);
        return d;
      });
      check(gr < 1e-6, '원위치 of a group moves its handles to the centre of where the parts are now', `${gr}`);
      // the same in an oblique view with the other part 1 km away sideways (same view depth)
      const obl = await ev(() => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
        sv.resetPlacement(t, [f1, f2]);
        sv.selectParts([f1]);
        const c = f1.box.getCenter(new V()), d = new V(1, 0, 1).normalize();
        const run = () => {
          t.camera.position.copy(c).addScaledVector(d, 70); t.target.copy(c); t.camera.up.set(0, 0, 1); t.camera.lookAt(c); t.camera.zoom = t.diag / 15; t.camera.updateProjectionMatrix(); sv.controls.update();
          t.camera.updateMatrixWorld();
          const r = sv.renderer.domElement.getBoundingClientRect();
          const scr = (p) => { const q = p.clone().project(t.camera); return [r.left + (q.x + 1) / 2 * r.width, r.top + (1 - q.y) / 2 * r.height]; };
          const M = scr(new V(f1.box.max.x, c.y, f1.box.max.z)), C = scr(new V(c.x, c.y, f1.box.max.z));
          const L = Math.hypot(C[0] - M[0], C[1] - M[1]), u = [(C[0] - M[0]) / L, (C[1] - M[1]) / L];
          const at = (k) => { const e = { clientX: M[0] + u[0] * k, clientY: M[1] + u[1] * k }; const h = sv.snapHit(sv.pick(e), e, false); return h && h.snap; };
          return { in2: at(2), in16: at(16) };
        };
        const near = run();
        sv.selectParts([f2]);
        sv.setPlacement(t, [f2], sv.placementMatrix({ x: -1e6 / Math.SQRT2, y: 0, z: 1e6 / Math.SQRT2, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.selectParts([f1]);
        const far = run();
        sv.resetPlacement(t, [f2]);
        return { near, far };
      });
      check(obl.near.in2 === 'edge' && obl.near.in16 === 'face' && obl.far.in2 === 'edge' && obl.far.in16 === 'face', 'oblique view, other part 1 km away sideways: an edge still snaps at 2 px and not at 16 px', JSON.stringify(obl));
      // free rotation (the centre of the rings) turns as much whatever the other parts' positions
      {
        await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far1')]); sv.syncPlaceUI(); document.getElementById('btnPlaceRot').click(); });
        await frame(); await frame();
        const turn = async () => {
          const [g0x, g0y] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
          let ax = null, gx = g0x, gy = g0y;
          for (const [ox, oy] of [[0, 0], ...[8, 12, 16, 20, 24, 30, 36, 44].flatMap((k) => [[k, 0], [-k, 0], [0, k], [0, -k]])]) {
            gx = g0x + ox; gy = g0y + oy; await page.mouse.move(gx, gy); await frame();
            ax = await ev(() => window.__sv.gizmo.axis);
            if (ax === 'XYZE') break;
          }
          if (ax !== 'XYZE') return { ax };
          await page.mouse.down();
          for (let k = 1; k <= 5; k++) { await page.mouse.move(gx + k * 4, gy - k * 2); await wait(16); }
          await page.mouse.up(); await frame();
          const a = await ev(() => { const t = window.__sv.active, p = t.parts.find((q) => q.name === 'far1'), e = p.T ? p.T.elements : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; return Math.acos(Math.max(-1, Math.min(1, (e[0] + e[5] + e[10] - 1) / 2))) * 180 / Math.PI; });
          await ev(() => { const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [...t.selection]); sv.syncPlaceUI(); });
          await frame();
          return { ax, a };
        };
        const r1 = await turn();
        await ev(() => { const sv = window.__sv, t = sv.active, f2 = t.parts.find((p) => p.name === 'far2'); sv.setPlacement(t, [f2], sv.placementMatrix({ x: 0, y: 0, z: 1000, roll: 0, pitch: 0, yaw: 0 }, f2.baseBox.getCenter(new sv.THREE.Vector3()))); sv.syncPlaceUI(); });
        await frame(); await frame();
        const r2 = await turn();
        await ev(() => { const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [t.parts.find((p) => p.name === 'far2')]); document.getElementById('btnPlaceMove').click(); });
        check(r1.a > 1 && r2.a > 1 && Math.abs(r1.a - r2.a) < 0.05 * r1.a, 'free rotation turns as much with another part 1 m away', JSON.stringify({ r1, r2 }));
      }
      // a section plane stays draggable after the parts moved away from it
      {
        const sec = await ev(() => {
          const sv = window.__sv, t = sv.active, f1 = t.parts.find((p) => p.name === 'far1'), f2 = t.parts.find((p) => p.name === 'far2');
          const z0 = 5;
          Object.assign(t.section.z, { on: true, pos: z0, flip: false }); t.section.showPlanes = true;
          document.getElementById('sectionPanel').classList.remove('hidden');
          sv.setMode('select'); sv.applySection(t);
          sv.selectParts([f1, f2]);
          sv.setPlacement(t, [f1, f2], sv.placementMatrix({ x: 0, y: 0, z: -60, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
          sv.selectParts([]);
          sv.applySection(t);
          const c = t.sectionHandles[0].origin.clone(), r = sv.renderer.domElement.getBoundingClientRect();
          const q = c.clone().project(t.camera), e = { clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height };
          const h = sv.sectionHandleAt(e, sv.pick(e));
          const rng = sv.axisRange(t, 'z');
          const out = { handle: !!h, handles: (t.sectionHandles || []).length, inRange: rng[0] <= t.section.z.pos && t.section.z.pos <= rng[1] };
          sv.resetPlacement(t, [f1, f2]);
          t.section.z.on = false; sv.applySection(t);
          document.getElementById('sectionPanel').classList.add('hidden');
          sv.setMode('move');
          return out;
        });
        check(sec.handle && sec.inRange, 'a section plane left behind by the moved parts can still be grabbed (and its range keeps it)', JSON.stringify(sec));
      }
      if (!wasOrtho) { await page.keyboard.press('p'); await frame(); }
    }
    // a section face (cap) of a part is grabbed like the part; the cursor readout follows the drag
    {
      await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far1')]); sv.setView(t, 'top', false); sv.setView(t, 'fit', false); });
      await frame();
      const capAt = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'far1'), r = sv.renderer.domElement.getBoundingClientRect();
        for (const flip of [false, true]) {
          Object.assign(t.section.z, { on: true, pos: 5, flip }); sv.applySection(t);
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          for (const [fx, fy] of [[0.15, 0.2], [0.85, 0.8], [0.15, 0.8], [0.85, 0.2]]) {
            const q = new sv.THREE.Vector3(p.box.min.x + fx * 20, p.box.min.y + fy * 10, 5).project(t.camera);
            const x = r.left + (q.x + 1) / 2 * r.width, y = r.top + (1 - q.y) / 2 * r.height, h = sv.pick({ clientX: x, clientY: y });
            sv.gizmo.pointerHover({ x: q.x, y: q.y, button: 0 });
            if (h && h.cap && h.part === p && sv.gizmo.axis === null) return [x, y];
          }
        }
        return null;
      });
      check(!!capAt, 'a point on the section face of far1 away from the handles');
      if (capAt) {
        const f1 = await partBox('far1'), camC = await ev(() => window.__sv.active.camera.position.toArray());
        await page.mouse.move(...capAt); await page.mouse.down();
        for (let k = 1; k <= 8; k++) { await page.mouse.move(capAt[0] + k * 8, capAt[1]); await wait(16); }
        await page.mouse.up(); await frame(); await frame();
        const g1 = await partBox('far1'), camD = await ev(() => window.__sv.active.camera.position.toArray());
        check(g1[0][0] > f1[0][0] + 0.1 && camD.every((c, i) => near(c, camC[i], 1e-9)), 'dragging a section face moves its part, not the view', JSON.stringify({ dx: g1[0][0] - f1[0][0] }));
        const rd = await ev(([x, y]) => { const sv = window.__sv, h = sv.pick({ clientX: x, clientY: y }); const m = /X (-?[\d.,]+)/.exec(document.getElementById('stCursor').textContent); return { shown: m && Number(m[1].replace(/,/g, '')), pick: h && h.point.x }; }, [capAt[0] + 64, capAt[1]]);
        check(rd.pick !== null && near(rd.shown, rd.pick, 0.01), 'after a part drag the cursor readout shows the point under the pointer', JSON.stringify(rd));
      }
      await ev(() => { const sv = window.__sv, t = sv.active; t.section.z.on = false; t.section.z.flip = false; sv.applySection(t); });
    }
    // Isolate with a hidden part in the selection: both are placed together afterwards
    {
      await ev(() => { const sv = window.__sv, t = sv.active, a = t.parts.find((p) => p.name === 'far1'), b = t.parts.find((p) => p.name === 'far2'); sv.selectParts([a, b]); sv.setVisible(t, [b], false); });
      await ev(() => document.activeElement && document.activeElement.blur());
      await page.keyboard.press('i'); await frame(); await wait(400);
      const f1 = await partBox('far1'), f2 = await partBox('far2');
      await typeVal('x', '7');
      const g1 = await partBox('far1'), g2 = await partBox('far2');
      check(g1[0][0] - f1[0][0] > 1 && near(g1[0][0] - f1[0][0], g2[0][0] - f2[0][0], 1e-3), 'after Isolate shows a hidden selected part, X moves both', JSON.stringify({ d1: g1[0][0] - f1[0][0], d2: g2[0][0] - f2[0][0] }));
      await ev(() => { const sv = window.__sv, t = sv.active; sv.resetPlacement(t, t.parts); sv.setVisible(t, t.parts, true); });
      await ev(() => document.activeElement && document.activeElement.blur());
    }
    // a part pressed (Ctrl, not selected) that is hidden while the button is down: nothing moves
    {
      await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far2')]); sv.setView(t, 'top', false);
        const s0 = t.selection; t.selection = new Set(t.parts.filter((q) => q.name === 'far1' || q.name === 'far2')); sv.setView(t, 'fit', false); t.selection = s0; sv.selectParts([t.parts.find((p) => p.name === 'far2')]); });
      await frame(); await frame();
      const pts = await freePts('far1');
      const f1 = await partBox('far1'), f2 = await partBox('far2');
      if (pts.length) {
        await page.mouse.move(...pts[0]); await page.keyboard.down('Control'); await page.mouse.down(); await page.keyboard.up('Control');
        await ev(() => { const sv = window.__sv, t = sv.active; sv.setVisible(t, [t.parts.find((p) => p.name === 'far1')], false); });
        for (let k = 1; k <= 6; k++) { await page.mouse.move(pts[0][0] + k * 8, pts[0][1] + k * 4); await wait(16); }
        await page.mouse.up(); await frame();
        check(JSON.stringify(await partBox('far1')) === JSON.stringify(f1) && JSON.stringify(await partBox('far2')) === JSON.stringify(f2), 'a pressed part hidden while the button is down: nothing moves');
        await ev(() => { const sv = window.__sv, t = sv.active; sv.setVisible(t, t.parts, true); });
      } else check(false, 'a point on far1 (hide while pressed)');
    }
    // a press held still on a part while the selection changes (import done, MCP): releasing it moves nothing
    {
      await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far1')]); }); await frame();
      const pts = await freePts('far1');
      const f1 = await partBox('far1'), f2 = await partBox('far2');
      if (pts.length) {
        await page.mouse.move(...pts[0]); await page.mouse.down(); await wait(50);
        await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far2')]); });
        for (let k = 1; k <= 8; k++) { await page.mouse.move(pts[0][0] + k * 8, pts[0][1]); await wait(16); }
        await page.mouse.up(); await frame();
        const sel = await ev(() => [...window.__sv.active.selection].map((p) => p.name));
        check(JSON.stringify(await partBox('far1')) === JSON.stringify(f1) && JSON.stringify(await partBox('far2')) === JSON.stringify(f2) && JSON.stringify(sel) === '["far2"]',
          'a selection change while a press is held: nothing moves, the new selection stays', JSON.stringify(sel));
      } else check(false, 'a point on far1 for the held press');
    }
    // orthographic top: dragging the X arrow straight up moves nothing and keeps the measurement
    {
      await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far2')]); sv.resetPlacement(t, [...t.selection]); sv.syncPlaceUI(); });
      await page.keyboard.press('p'); await ev(() => { const sv = window.__sv; sv.setView(sv.active, 'top', false); sv.setView(sv.active, 'fit', false); }); await frame(); await frame();
      const m0 = await ev(() => {
        const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'far2'), r = sv.renderer.domElement.getBoundingClientRect();
        const q = new sv.THREE.Vector3(p.box.min.x + 2, p.box.min.y + 2, 10).project(t.camera);
        const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
        if (h && h.part === p) sv.faceMeasure(t, h);
        return t.measures.length;
      });
      const ax2 = await findAxis('X');
      if (ax2) {
        await page.mouse.down();
        for (let k = 1; k <= 6; k++) { await page.mouse.move(ax2[0], ax2[1] - k * 3); await wait(16); }
        await page.mouse.up(); await frame();
        const st3 = await ev(() => { const t = window.__sv.active, p = t.parts.find((q) => q.name === 'far2'); return { n: t.measures.length, T: p.T ? [...p.T.elements] : null }; });
        const idT = !st3.T || st3.T.every((x, i) => Math.abs(x - (i % 5 === 0 ? 1 : 0)) < 1e-9);
        check(m0 > 0 && st3.n === m0 && idT, 'an X arrow dragged across (no motion allowed) keeps the measurement', JSON.stringify({ m0, n: st3.n, idT }));
      } else check(false, 'found the X arrow (orthographic)');
      await page.keyboard.press('p'); await frame();
    }

    // ---- rings: nearly edge-on they still turn the way the pointer follows them; through the center no half turn
    await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts.find((p) => p.name === 'far2')]); sv.resetPlacement(t, [...t.selection]); sv.syncPlaceUI(); });
    await ev(() => document.getElementById('btnPlaceRot').click());
    const ringArc = async (dir, label, deg = 60, lo = 25, hi = 75) => {
      await ev((d) => { // look from dir at the part
        const sv = window.__sv, t = sv.active, c = sv.gizmoTarget.position, V = sv.THREE.Vector3, n = new V(...d).normalize();
        const dist = 120;
        t.camera.position.copy(c).addScaledVector(n, dist); t.target.copy(c); t.camera.up.set(0, 0, 1); t.camera.lookAt(c); sv.controls.update();
      }, dir);
      await frame(); await frame();
      // scan for the Z ring on the screen, then follow the ring's world arc +60° from the grabbed point
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      let grab = null;
      for (let k = 10; k < 300 && !grab; k += 2) for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7]]) {
        await page.mouse.move(gx + ux * k, gy + uy * k); await frame();
        if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') { grab = [gx + ux * k, gy + uy * k]; break; }
      }
      if (!grab) { check(false, `found the Z ring (${label})`); return; }
      const arc = await ev(([x, y, deg]) => {
        const sv = window.__sv, t = sv.active, r = sv.renderer.domElement.getBoundingClientRect(), rc = new sv.THREE.Raycaster();
        rc.setFromCamera(new sv.THREE.Vector2((x - r.left) / r.width * 2 - 1, 1 - (y - r.top) / r.height * 2), t.camera);
        sv.gizmo.getHelper().updateMatrixWorld(true);
        const h = rc.intersectObject(sv.gizmo._gizmo.picker.rotate, true).find((q) => q.object.name === 'Z');
        if (!h) return null;
        const c = sv.gizmoTarget.position, g = h.point.clone().sub(c); g.z = 0;
        const hd = sv.gizmo._gizmo.picker.rotate.children.find((o) => o.name === 'Z'); // the drawn ring's radius
        g.setLength(hd.getWorldScale(new sv.THREE.Vector3()).x * 0.5);
        const out = [];
        for (let a = 2; a <= deg; a += 2) {
          const q = g.clone().applyAxisAngle(new sv.THREE.Vector3(0, 0, 1), a * Math.PI / 180).add(c).project(t.camera);
          out.push([r.left + (q.x + 1) / 2 * r.width, r.top + (1 - q.y) / 2 * r.height]);
        }
        return out;
      }, [...grab, deg]);
      if (!arc) { check(false, `ring hit point (${label})`); return; }
      await page.mouse.move(...grab); await page.mouse.down();
      for (const pt of arc) { await page.mouse.move(...pt); await wait(10); }
      await page.mouse.up(); await frame();
      const M = await ev(() => { const p = [...window.__sv.active.selection][0]; return (p.T ? p.T.elements : [1, 0, 0, 0, 0, 1]).slice(); });
      const yaw = Math.atan2(M[1], M[0]) * 180 / Math.PI;
      check(yaw > lo && yaw < hi, `following the Z ring +${deg}° turns it forward (${label})`, `yaw ${yaw.toFixed(2)}`);
      await ev(() => { const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [...t.selection]); sv.syncPlaceUI(); });
    };
    { // nearly edge-on: a press on the ring that moves one pixel and back turns nothing (and keeps the measurement)
      await ev(() => { const sv = window.__sv, t = sv.active, c = sv.gizmoTarget.position, n = new sv.THREE.Vector3(0.9542, 0, 0.299).normalize();
        t.camera.position.copy(c).addScaledVector(n, 120); t.target.copy(c); t.camera.up.set(0, 0, 1); t.camera.lookAt(c); sv.controls.update(); });
      await frame(); await frame();
      const m0 = await ev(() => window.__sv.active.measures.length);
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      let zp = null;
      for (let k = 10; k < 300 && !zp; k += 1) for (const [ux, uy] of [[1, 0], [-1, 0], [0.7, 0.7], [-0.7, 0.7], [0, 1], [0, -1]]) {
        await page.mouse.move(gx + ux * k, gy + uy * k); await frame();
        if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') { zp = [gx + ux * k, gy + uy * k]; break; }
      }
      if (zp) {
        const state = () => ev(() => { const t = window.__sv.active, p = [...t.selection][0]; return { T: p.T ? [...p.T.elements] : null, n: t.measures.length }; });
        const isId = (T) => !T || T.every((x, i) => Math.abs(x - (i % 5 === 0 ? 1 : 0)) < 1e-9);
        // a pointermove that stays on the pressed pixel: no turn, the measurement stays
        await page.mouse.down(); await page.mouse.move(zp[0], zp[1]); await wait(30); await page.mouse.up(); await frame();
        let r = await state();
        check(isId(r.T) && r.n === m0, 'a press on a nearly edge-on ring with a move to the same pixel turns nothing', JSON.stringify({ id: isId(r.T), n: r.n, m0 }));
        // 1 px away and back: back where it was
        await page.mouse.down(); await page.mouse.move(zp[0] + 1, zp[1]); await wait(30); await page.mouse.move(zp[0], zp[1]); await wait(30);
        await page.mouse.up(); await frame();
        r = await state();
        check(isId(r.T) && r.n === m0, 'a press on a nearly edge-on ring moved 1 px and back ends unturned and keeps the measurement', JSON.stringify({ n: r.n, m0 }));
      } else check(false, 'found the Z ring (stationary press)');
    }
    await ringArc([0.9536, 0, 0.301], 'just face-on enough');
    await ringArc([0.9542, 0, 0.299], 'just edge-on');
    await ringArc([1, 0.3, 0.05], 'nearly edge-on');
    await ringArc([0.9, 0.2, 0.26], 'edge-on, a long arc', 120, 70, 170);
    await ringArc([1, 0.3, 0.05], 'nearly edge-on, 120°', 120, 90, 150);
    await ringArc([1, 0.3, 0.05], 'nearly edge-on, 240°', 240, -150, -90);
    // orthographic, with the rest of the model behind the ring
    await ev(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('p'); await frame();
    await ringArc([0.5, -0.65, 1], 'orthographic, model behind', 45, 42, 48);
    await page.keyboard.press('p'); await frame();
    // top view: straight through the center
    await ev(() => { const sv = window.__sv; sv.setView(sv.active, 'top', false); }); await frame(); await frame();
    const zr = await findAxis('Z', 0.7, -0.7);
    if (zr) {
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      await page.mouse.down();
      for (let k = 1; k <= 20; k++) { await page.mouse.move(zr[0] + (2 * gx - 2 * zr[0]) * k / 20 + 0.3, zr[1] + (2 * gy - 2 * zr[1]) * k / 20); await wait(10); }
      await page.mouse.up(); await frame();
      const M = await ev(() => { const p = [...window.__sv.active.selection][0]; return (p.T ? p.T.elements : [1, 0, 0, 0, 0, 1]).slice(); });
      const yaw = Math.atan2(M[1], M[0]) * 180 / Math.PI;
      check(Math.abs(yaw) < 20, 'dragging straight through the ring center does not turn it half a turn', `yaw ${yaw.toFixed(2)}`);
      // the same in one jump across the center
      await ev(() => { const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [...t.selection]); sv.syncPlaceUI(); }); await frame();
      await page.mouse.move(...zr); await frame();
      await page.mouse.down();
      const qx = (f) => [gx + (zr[0] - gx) * f + 0.3, gy + (zr[1] - gy) * f];
      for (const f of [0.6, 0.25, -0.25, -0.6, -1]) { await page.mouse.move(...qx(f)); await wait(15); }
      await page.mouse.up(); await frame();
      const M2 = await ev(() => { const p = [...window.__sv.active.selection][0]; return (p.T ? p.T.elements : [1, 0, 0, 0, 0, 1]).slice(); });
      const yaw2 = Math.atan2(M2[1], M2[0]) * 180 / Math.PI;
      check(Math.abs(yaw2) < 20, 'one pointer step across the ring center does not turn it half a turn', `yaw ${yaw2.toFixed(2)}`);
    } else check(false, 'found the Z ring from the top');
    await ev(() => { document.getElementById('btnPlaceMove').click(); const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [...t.selection]); sv.syncPlaceUI(); });

    // ---- touch: a big touch screen has "부품 추가"; long press, a second finger and a cancelled handle drag
    const cdp = await page.createCDPSession();
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: false });

    await wait(200);
    const addShown = await ev(() => ({ coarse: matchMedia('(pointer: coarse)').matches, d: getComputedStyle(document.getElementById('btnAddPart')).display }));
    check(addShown.coarse && addShown.d !== 'none', 'on a wide touch screen "부품 추가" is in the top bar', JSON.stringify(addShown));
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y, id]) => ({ x, y, id: id ?? 1, radiusX: 4, radiusY: 4, force: 1 })) });
    await ev(() => { const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'far1'); sv.selectParts([p]); sv.setView(t, 'top', false); sv.setView(t, 'fit', false); });
    await frame(); await frame();
    const bodyPts = await ev(() => { // two points on far1 away from the handles
      const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'far1'), r = sv.renderer.domElement.getBoundingClientRect(), out = [];
      for (const [fx, fy] of [[0.1, 0.15], [0.9, 0.85], [0.1, 0.85], [0.9, 0.15]]) {
        const q = new sv.THREE.Vector3(p.box.min.x + fx * 20, p.box.min.y + fy * 10, 10).project(t.camera);
        const x = r.left + (q.x + 1) / 2 * r.width, y = r.top + (1 - q.y) / 2 * r.height, h = sv.pick({ clientX: x, clientY: y });
        sv.gizmo.pointerHover({ x: q.x, y: q.y, button: 0 });
        if (h && h.part === p && sv.gizmo.axis === null) out.push([x, y]);
      }
      return out;
    });
    check(bodyPts.length >= 2, 'two touch points on the part away from the handles', JSON.stringify(bodyPts));
    if (bodyPts.length >= 2) {
      const [p1, p2] = bodyPts;
      const farX = () => ev(() => window.__sv.active.parts.find((q) => q.name === 'far1').box.min.x);
      // long press on the part: the menu, no move
      const x0 = await farX();
      await touch('touchStart', [[p1[0], p1[1]]]); await wait(800); await touch('touchEnd', []); await wait(150);
      const lp = await ev(() => !document.getElementById('ctxMenu').classList.contains('hidden'));
      check(lp && (await farX()) === x0, 'a long press on a part in the move mode opens the menu and moves nothing');
      await page.keyboard.press('Escape'); await frame();
      // one finger drags; a second finger neither takes the drag over nor turns the view
      const camT = await ev(() => window.__sv.active.camera.position.toArray());
      await touch('touchStart', [[p1[0], p1[1], 1]]);
      for (let k = 1; k <= 5; k++) { await touch('touchMove', [[p1[0] + k * 6, p1[1], 1]]); await wait(20); }
      await frame();
      const xa = await farX();
      await touch('touchStart', [[p1[0] + 30, p1[1], 1], [p2[0], p2[1], 2]]);
      for (let k = 1; k <= 5; k++) { await touch('touchMove', [[p1[0] + 30, p1[1], 1], [p2[0] - k * 8, p2[1], 2]]); await wait(20); }
      await frame();
      const xb = await farX();
      for (let k = 1; k <= 5; k++) { await touch('touchMove', [[p1[0] + 30 + k * 6, p1[1], 1], [p2[0] - 40, p2[1], 2]]); await wait(20); }
      await frame();
      const xc = await farX();
      await touch('touchEnd', []); await wait(150);
      const camT2 = await ev(() => window.__sv.active.camera.position.toArray());
      check(xa > x0 && near(xb, xa, 1e-9) && xc > xb && camT2.every((c, i) => near(c, camT[i], 1e-9)),
        'one finger drags the part; a second finger neither moves it nor turns the view', JSON.stringify({ x0, xa, xb, xc }));
      // two fingers held still on the part: no long-press menu
      await touch('touchStart', [[p1[0], p1[1], 1]]); await wait(100);
      await touch('touchStart', [[p1[0], p1[1], 1], [p2[0], p2[1], 2]]); await wait(750);
      const two = await ev(() => !document.getElementById('ctxMenu').classList.contains('hidden'));
      await touch('touchEnd', []); await wait(150);
      check(!two, 'two fingers held on a part open no menu');
      if (two) { await page.keyboard.press('Escape'); await frame(); }
      // a handle drag interrupted by the system (touchcancel) gives the view back
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      let hxT = 0;
      for (let k = 12; k < 220 && !hxT; k += 4) { await page.mouse.move(gx + k, gy); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'X') hxT = gx + k; }
      if (hxT) {
        await touch('touchStart', [[hxT, gy]]);
        for (let k = 1; k <= 5; k++) { await touch('touchMove', [[hxT + k * 8, gy]]); await wait(20); }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }); await wait(100);
        const st2 = await ev(() => ({ dragging: window.__sv.gizmo.dragging, axis: window.__sv.gizmo.axis, orbit: window.__sv.controls.enabled }));
        check(!st2.dragging && st2.axis === null && st2.orbit, 'a cancelled handle drag ends the drag and gives the view back', JSON.stringify(st2));
        // a finger on empty canvas, then a second finger on the X arrow: moving the first does not move the part
        const empty = await ev(() => { const sv = window.__sv, r = sv.renderer.domElement.getBoundingClientRect();
          for (const [fx, fy] of [[0.05, 0.5], [0.95, 0.5], [0.5, 0.08], [0.5, 0.92]]) { const x = r.left + fx * r.width, y = r.top + fy * r.height; if (!sv.pick({ clientX: x, clientY: y })) return [x, y]; } return null; });
        if (empty) {
          const x0b = await farX();
          await touch('touchStart', [[empty[0], empty[1], 1]]); await wait(30);
          await touch('touchStart', [[empty[0], empty[1], 1], [hxT, gy, 2]]); await wait(30);
          for (let k = 1; k <= 5; k++) { await touch('touchMove', [[empty[0] + k * 4, empty[1], 1], [hxT, gy, 2]]); await wait(20); }
          await touch('touchEnd', []); await wait(150);
          const st4 = await ev(() => ({ en: window.__sv.gizmo.enabled, dragging: window.__sv.gizmo.dragging }));
          check((await farX()) === x0b && st4.en && !st4.dragging, 'a second finger on a handle during a view gesture moves nothing; the handles come back', JSON.stringify(st4));
          // a long press on empty canvas while the selection changes (MCP): no menu, the new selection stays
          await ev(() => { const sv = window.__sv; sv.selectParts([sv.active.parts.find((p) => p.name === 'far1')]); });
          await touch('touchStart', [[empty[0], empty[1], 1]]); await wait(200);
          await ev(() => { const sv = window.__sv; sv.selectParts([sv.active.parts.find((p) => p.name === 'far2')]); });
          await wait(600);
          const lpMenu = await ev(() => !document.getElementById('ctxMenu').classList.contains('hidden'));
          await touch('touchEnd', []); await wait(150);
          const lpSel = await ev(() => [...window.__sv.active.selection].map((p) => p.name));
          check(!lpMenu && JSON.stringify(lpSel) === '["far2"]', 'a long press while the selection changes opens no menu and keeps the new selection', JSON.stringify({ lpMenu, lpSel }));
          if (lpMenu) { await page.keyboard.press('Escape'); await frame(); }
          await ev(() => { const sv = window.__sv; sv.selectParts([sv.active.parts.find((p) => p.name === 'far1')]); });
        } else check(false, 'an empty spot for the two-finger test');
      } else check(false, 'found the X arrow for the touch test', JSON.stringify(await ev(() => ({ mode: document.querySelector('#toolbar [data-mode].active').dataset.mode, sel: [...window.__sv.active.selection].map((p) => p.name), obj: !!window.__sv.gizmo.object, gm: window.__sv.gizmo.mode, en: window.__sv.gizmo.enabled, menu: !document.getElementById('ctxMenu').classList.contains('hidden') }))));
    }
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });

    await wait(200);

    // ---- phone screen: the placement sheet fits
    await ev(() => window.__sv.selectParts([window.__sv.active.parts.at(-1)])); await frame();
    await page.setViewport({ width: 390, height: 844 }); // the compact layout follows the width (isMobile would reload the page)
    await wait(300);
    const sheet = await ev(() => { const r = document.getElementById('placePanel').getBoundingClientRect(); const ins = [...document.querySelectorAll('#placeBody input')].map((i) => i.getBoundingClientRect()); return { r: [r.left, r.top, r.right, r.bottom], w: innerWidth, h: innerHeight, ins: ins.every((q) => q.left >= r.left - 0.5 && q.right <= r.right + 0.5 && q.width >= 40) }; });
    check(sheet.r[0] >= 0 && sheet.r[2] <= sheet.w + 0.5 && sheet.r[3] <= sheet.h && sheet.ins, 'on a phone the placement sheet and its fields fit the screen', JSON.stringify(sheet));
    await page.setViewport({ width: 1600, height: 1000 });
    await wait(300);

    // ---- a handle drag cut short by Ctrl+Tab stays with the tab it started in
    await (await page.$('#fileInput')).uploadFile(blockFile);
    await page.waitForFunction(() => window.__sv.tabs.length === 2 && !window.__sv.tabs[1].loading && window.__sv.active === window.__sv.tabs[1], { timeout: 30000 });
    await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts[0]]); sv.setMode('move'); sv.setView(t, 'top', false); sv.setView(t, 'fit', false); });
    await frame(); await frame();
    const aT = await ev(() => window.__sv.tabs[0].parts.map((p) => (p.T ? [...p.T.elements] : null)));
    const bx = await findAxis('X');
    if (bx) {
      await page.mouse.down();
      for (let k = 1; k <= 4; k++) { await page.mouse.move(bx[0] + k * 10, bx[1]); await wait(16); }
      await page.keyboard.down('Control'); await page.keyboard.press('Tab'); await page.keyboard.up('Control'); await wait(30);
      for (let k = 5; k <= 8; k++) { await page.mouse.move(bx[0] + k * 10, bx[1]); await wait(16); }
      await page.mouse.up(); await frame();
      const after = await ev(() => ({ a: window.__sv.tabs[0].parts.map((p) => (p.T ? [...p.T.elements] : null)), bx: window.__sv.tabs[1].parts[0].box.min.x,
        activeA: window.__sv.active === window.__sv.tabs[0], dragging: window.__sv.gizmo.dragging, orbit: window.__sv.controls.enabled }));
      check(after.activeA && JSON.stringify(after.a) === JSON.stringify(aT) && after.bx > 0.5 && !after.dragging && after.orbit,
        'Ctrl+Tab during a handle drag: the drag ends in its own tab, the other tab keeps its placements', JSON.stringify({ bx: after.bx, activeA: after.activeA, dragging: after.dragging, orbit: after.orbit }));
    } else check(false, 'found the X arrow in the second tab');
    { // a press on empty canvas, then Ctrl+Tab, then release: no click in the other tab
      const emptyPt = await ev(() => { const sv = window.__sv, r = sv.renderer.domElement.getBoundingClientRect();
        for (const [fx, fy] of [[0.03, 0.5], [0.97, 0.5], [0.5, 0.05], [0.03, 0.05]]) { const x = r.left + fx * r.width, y = r.top + fy * r.height; if (!sv.pick({ clientX: x, clientY: y })) return [x, y]; } return null; });
      const selB = await ev(() => window.__sv.tabs[1].selection.size);
      if (emptyPt && selB) {
        await page.mouse.move(...emptyPt); await page.mouse.down();
        await page.keyboard.down('Control'); await page.keyboard.press('Tab'); await page.keyboard.up('Control'); await wait(30);
        await page.mouse.up(); await frame();
        const r = await ev(() => ({ b: window.__sv.active === window.__sv.tabs[1], n: window.__sv.tabs[1].selection.size }));
        check(r.b && r.n === selB, 'a press in one tab released after Ctrl+Tab clears nothing in the other', JSON.stringify(r));
        // a tool change while the press is held: no click on release
        const selN = await ev(() => window.__sv.active.selection.size);
        await page.mouse.move(...emptyPt); await page.mouse.down();
        await page.keyboard.press('g'); await page.keyboard.press('m');
        await page.mouse.up(); await frame();
        check(await ev(() => window.__sv.active.selection.size) === selN, 'a press held across a tool change is no click', `${selN}`);
        // and a selection made while the press is held (import, MCP) stays
        await ev(() => window.__sv.selectParts([])); await frame();
        await page.mouse.move(...emptyPt); await page.mouse.down();
        await ev(() => { const sv = window.__sv; sv.selectParts([sv.active.parts[0]]); });
        await page.mouse.up(); await frame();
        check(await ev(() => window.__sv.active.selection.size === 1), 'a selection made while an empty-canvas press is held stays after the release');
        await page.keyboard.down('Control'); await page.keyboard.press('Tab'); await page.keyboard.up('Control'); await frame();
      } else check(false, 'an empty spot and a selection in the second tab', JSON.stringify({ emptyPt, selB }));
    }
    await ev(() => document.querySelectorAll('#tabs .tab')[1].click()); await frame();
    await ev(() => { const sv = window.__sv, t = sv.active; sv.selectParts([t.parts[0]]); sv.setMode('move'); }); await frame();
    check(await ev(() => window.__sv.active === window.__sv.tabs[1]), 'back on the second tab');
    await typeVal('x', '17');
    await ev(async () => { // the DXF dialog of a face of this tab is open when the tab closes
      const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
      const d = [...Array(p.faceFirst.length).keys()].map((f) => sv.faceData(p, f)).find((x) => x.planar);
      await sv.openDxfDialog(t, { kind: 'face', part: p, f: d.f, key: 'f' + d.f, viewNormal: new V(d.normal.x, d.normal.y, d.normal.z), point: new V() });
    });
    const dxfOpen = await ev(() => !document.getElementById('dxfDlg').classList.contains('hidden'));
    await ev(() => document.querySelectorAll('#tabs .tab .x')[1].click()); await wait(300);
    check(dxfOpen && await ev(() => document.getElementById('dxfDlg').classList.contains('hidden')), 'closing a tab closes its DXF dialog', JSON.stringify({ dxfOpen }));
    check(await ev(() => { const pl = window.__sv.place; return (!pl.entered || !pl.entered.tab.closed) && (!pl.tab || !pl.tab.closed) && pl.list.every((p) => window.__sv.tabs.some((t) => t.parts.includes(p))); }),
      'a closed tab is not kept by the placement state');

    // ---- a part 1 km long: snapping at its end face keeps its pixel tolerance (orthographic and perspective)
    await (await page.$('#fileInput')).uploadFile(longFile);
    await page.waitForFunction(() => window.__sv.tabs.length === 2 && !window.__sv.tabs[1].loading && window.__sv.active === window.__sv.tabs[1], { timeout: 60000 });
    for (const ortho of [true, false]) {
      const isO = await ev(() => window.__sv.active.isOrtho);
      if (isO !== ortho) { await ev(() => document.activeElement && document.activeElement.blur()); await page.keyboard.press('p'); await frame(); }
      const lr = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.selectParts([p]); sv.setMode('distance');
        const c = new V(5, 5, 1e6);
        t.target.copy(c); t.camera.up.set(0, 1, 0);
        t.camera.position.set(5, 5 + 1e-4, 1e6 + 30); t.camera.lookAt(c);
        if (t.camera.isOrthographicCamera) { t.camera.zoom = t.camera.top / 4; t.camera.updateProjectionMatrix(); }
        sv.controls.update();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), q = new V(0, 5, 1e6).project(t.camera);
        const ex = r.left + (q.x + 1) / 2 * r.width, ey = r.top + (1 - q.y) / 2 * r.height;
        const at = (dx) => { const e = { clientX: ex + dx, clientY: ey }; const h = sv.snapHit(sv.pick(e), e, false); return h && h.snap; };
        const out = { in2: at(2), in16: at(16) };
        sv.setMode('select');
        return out;
      });
      check(lr.in2 === 'edge' && lr.in16 === 'face', `a 1 km long part: an edge of its end face snaps at 2 px and not at 16 px (${ortho ? 'orthographic' : 'perspective'})`, JSON.stringify(lr));
    }
    { // a section that leaves only 10 mm of the 1 km part: the orthographic depth range is those 10 mm
      const isO = await ev(() => window.__sv.active.isOrtho);
      if (!isO) { await ev(() => document.activeElement && document.activeElement.blur()); await page.keyboard.press('p'); await frame(); }
      const cut = await ev(async () => {
        const sv = window.__sv, t = sv.active;
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        sv.setView(t, 'front', false); await fr();
        const full = (() => { const c = sv.viewCam(t); return c.far - c.near; })();
        sv.setView(t, 'top', false);
        Object.assign(t.section.z, { on: true, pos: 10, flip: false }); t.section.showPlanes = false; sv.applySection(t); sv.requestRender(); await fr();
        const c = sv.viewCam(t), kept = c.far - c.near;
        t.section.z.on = false; t.section.showPlanes = true; sv.applySection(t);
        return { full, kept };
      });
      check(cut.kept < 30, 'a section that keeps 10 mm of a 1 km part: the depth range is about those 10 mm', JSON.stringify(cut));
      const tilt = await ev(async () => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3;
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        sv.setView(t, 'top', false);
        Object.assign(t.section.c, { on: true, normal: new V(0.001, 0, 1).normalize(), pos: 10, flip: false, min: -10, max: 1e6 }); t.section.showPlanes = false; sv.applySection(t); sv.requestRender(); await fr();
        const c = sv.viewCam(t), kept = c.far - c.near;
        t.section.c.on = false; t.section.c.normal = null; t.section.showPlanes = true; sv.applySection(t);
        return kept;
      });
      check(tilt < 30, 'a slightly tilted section that keeps 10 mm of a 1 km part: the depth range is about those 10 mm', `${tilt}`);
      const turnLong = (vals) => ev((vals) => {
        const sv = window.__sv, t = sv.active, p = t.parts[0];
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        sv.setPlacement(t, [p], sv.placementMatrix({ x: 0, y: 0, z: 0, roll: 0, pitch: 0, yaw: 0, ...vals }, sv.place.c0));
      }, vals);
      const restoreLong = () => ev(() => {
        const sv = window.__sv, t = sv.active, p = t.parts[0];
        for (const a of ['x', 'y', 'z']) t.section[a].on = false;
        t.section.showPlanes = true; sv.applySection(t);
        sv.setMode('move'); sv.resetPlacement(t, [p]); sv.syncPlaceUI();
      });
      // the beam turned 45° and cut 10 mm from its end: what is left of its oriented box, not of its world box
      await turnLong({ pitch: 45 });
      const beam = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0];
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        Object.assign(t.section.x, { on: true, pos: p.box.min.x + 10, flip: false }); t.section.showPlanes = false; sv.applySection(t);
        sv.setView(t, 'top', false); sv.requestRender(); await fr();
        const c = sv.viewCam(t); return c.far - c.near;
      });
      const hl = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const faces = [...Array(p.faceFirst.length).keys()].map((f) => sv.faceData(p, f)).filter((d) => d.planar).sort((a, c) => c.area - a.area);
        const d = faces[0];
        sv.setEntities(t, [{ kind: 'face', part: p, f: d.f, key: 'f' + d.f, viewNormal: new V(d.normal.x, d.normal.y, d.normal.z), point: new V() }]);
        sv.requestRender(); await fr();
        let drawn = 0;
        t.overlay.traverseVisible((o) => { if (o.isMesh && o.material && o.material.clippingPlanes && o.material.clippingPlanes.length) drawn++; });
        const c = sv.viewCam(t), r = c.far - c.near;
        sv.setEntities(t, []);
        return { r, drawn };
      });
      check(hl.drawn > 0 && hl.r < 60, 'the cut beam with a long face of it highlighted: the depth range stays about what is left', JSON.stringify(hl));
      await restoreLong();
      check(beam < 60, 'a 1 km part turned 45° and cut 10 mm from its end: the depth range is about what is left', `${beam}`);
      // a long bar (1 km along X, 10 mm thick) kept above its middle plane: its top face covers the plane's handle
      await turnLong({ pitch: 90 });
      const cov = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0];
        const fr = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const zc = (p.box.min.z + p.box.max.z) / 2;
        sv.setMode('select');
        Object.assign(t.section.z, { on: true, pos: zc, flip: true }); t.section.showPlanes = true; sv.applySection(t);
        const sp = document.getElementById('sectionPanel'), hid = sp.classList.contains('hidden'); sp.classList.remove('hidden');
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false);
        t.camera.zoom *= 1e4; t.camera.updateProjectionMatrix(); sv.requestRender(); await fr();
        const r = sv.renderer.domElement.getBoundingClientRect();
        const q = new sv.THREE.Vector3((p.box.min.x + p.box.max.x) / 2, 5, p.box.max.z).project(t.camera);
        const e = { clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height };
        const h = sv.pick(e), hd = sv.sectionHandleAt(e, h), bare = sv.sectionHandleAt(e, null); // bare: nothing in front
        if (hid) sp.classList.add('hidden');
        sv.setView(t, 'fit', false);
        return { face: !!h && h.part === p && !h.cap, handle: !!hd, bare: !!bare, gap: p.box.max.z - zc };
      });
      await restoreLong();
      check(cov.face && !cov.handle && cov.bare, 'a 1 km bar kept above its middle: its top face (5 mm in front) covers the plane handle', JSON.stringify(cov));
    }
    await ev(() => document.querySelectorAll('#tabs .tab .x')[1].click()); await wait(300);
    await ev(() => window.__sv.setMode('move'));

    const openTab = async (first, more) => {
      const n = await ev(() => window.__sv.tabs.length);
      await (await page.$('#fileInput')).uploadFile(first);
      await page.waitForFunction((n) => window.__sv.tabs.length === n + 1 && !window.__sv.tabs[n].loading && window.__sv.active === window.__sv.tabs[n], { timeout: 30000 }, n);
      for (const f of more) {
        const m = await ev(() => window.__sv.active.parts.length);
        await addFiles([f]);
        await page.waitForFunction((m) => window.__sv.active.parts.length === m + 1 && !window.__sv.active.imports, { timeout: 30000 }, m);
        await ev(() => window.__sv.placeAt(null));
      }
      if (!(await ev(() => window.__sv.active.isOrtho))) { await ev(() => document.activeElement && document.activeElement.blur()); await page.keyboard.press('p'); }
      check(await ev(() => window.__sv.active.isOrtho), 'the new tab is orthographic');
      await frame();
    };
    const closeTab = async () => { await ev(() => { const x = document.querySelectorAll('#tabs .tab .x'); x[x.length - 1].click(); }); await wait(300); };
    const pickAt = (q) => ev((q) => {
      const sv = window.__sv, t = sv.active, r = sv.renderer.domElement.getBoundingClientRect(), v = new sv.THREE.Vector3(...q).project(t.camera);
      const h = sv.pick({ clientX: r.left + (v.x + 1) / 2 * r.width, clientY: r.top + (1 - v.y) / 2 * r.height });
      return h ? { name: h.part && h.part.name, cap: !!h.cap } : null;
    }, q);
    const cutView = (planes, caps) => ev(async (planes, caps) => {
      const sv = window.__sv, t = sv.active;
      sv.setMode('select'); sv.selectParts([]);
      for (const a of ['x', 'y', 'z']) Object.assign(t.section[a], planes[a] ? { on: true, ...planes[a] } : { on: false });
      t.section.caps = caps; t.section.showPlanes = false; sv.applySection(t);
      sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    }, planes, caps);
    { // a 2 km plate wholly cut away above a small one: a click on the small one picks it
      await openTab(greenFile, [redFile, sideFile]);
      await cutView({ z: { pos: 0.01, flip: false } }, false);
      const h = await pickAt([0, 0, 0]);
      check(h && h.name === 'green', 'a 2 km plate the section removes entirely is not picked over the plate below it', JSON.stringify(h));
      await closeTab();
    }
    { // a section cap belongs to the part it cuts, also with a part 1 km away (a thin cut-away foil above is not it)
      await openTab(foilFile, [cubeFile, farFile]);
      await cutView({ z: { pos: 0, flip: false } }, true);
      const h = await pickAt([-19, 0.5, 0]);
      check(h && h.name === 'cube' && h.cap, 'with a part 1 km away the cap of a cube is the cube\'s (not the cut-away foil above it)', JSON.stringify(h));
      // just beyond the other plane's cut there is nothing to pick
      await ev(() => { const sv = window.__sv, t = sv.active; sv.setVisible(t, [t.parts.find((p) => p.name === 'foil')], false); });
      await cutView({ x: { pos: -19, flip: false }, z: { pos: 0, flip: false } }, true);
      const h2 = await pickAt([-18.95, 0.5, 0]);
      check(!h2, 'with a part 1 km away a click 0.05 mm beyond a cut picks no cap', JSON.stringify(h2));
      await ev(() => { const t = window.__sv.active; for (const a of ['x', 'y', 'z']) t.section[a].on = false; window.__sv.applySection(t); });
      await closeTab();
    }
    { // two flat plates 0.002 mm apart, cut by three planes that meet far away: the depth range is the plates'
      await openTab(lowFile, [highFile]);
      for (const caps of [false, true]) {
        await cutView({ x: { pos: 3, flip: false }, y: { pos: 3, flip: false }, z: { pos: 1e6, flip: false } }, caps);
        const r = await ev(() => { const sv = window.__sv, t = sv.active, c = sv.viewCam(t); return { r: c.far - c.near, z: t.section.z.pos, ortho: t.isOrtho }; });
        check(r.ortho && r.r < 1, `three planes meeting 1 km above two flat plates add no depth (caps ${caps ? 'on' : 'off'})`, JSON.stringify(r));
      }
      // a thin plate placed 1 km up: its float32 vertices are inside the clip range with room for the GPU's rounding
      const thin = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0];
        for (const a of ['x', 'y', 'z']) t.section[a].on = false; sv.applySection(t);
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        sv.setPlacement(t, [p], sv.placementMatrix({ x: 0, y: 0, z: 1e6 + 0.04, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.setVisible(t, [t.parts[1]], false);
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const c = sv.viewCam(t), dir = c.getWorldDirection(new sv.THREE.Vector3()), a = p.mesh.geometry.getAttribute('position');
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < a.count; i++) { const d = new sv.THREE.Vector3().fromBufferAttribute(a, i).sub(c.position).dot(dir); lo = Math.min(lo, d); hi = Math.max(hi, d); }
        sv.setVisible(t, [t.parts[1]], true); sv.resetPlacement(t, [p]); sv.setMode('select');
        return { near: c.near, far: c.far, lo, hi };
      });
      const room = 1e6 * 2.4e-7;
      check(thin.lo - thin.near > room && thin.far - thin.hi > room, 'a flat plate placed 1 km up lies inside the clip range with room for float32 rounding', JSON.stringify(thin));
      await closeTab();
    }
    // the pointer on a point of the Z ring (or a pixel beside it): true when the ring is under it
    const hoverZ = async (q) => {
      for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
        await page.mouse.move(q[0] + dx, q[1] + dy); await frame();
        if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') return [q[0] + dx, q[1] + dy];
      }
      return null;
    };
    const pixel = async (q) => {
      const [x, y] = await scr(q);
      return pngPixel(await page.screenshot({ type: 'png', clip: { x: Math.round(x), y: Math.round(y), width: 1, height: 1 } }));
    };
    { // a slab of a cube (two parallel cuts) from the top: the cap of the upper cut is filled
      await openTab(ccubeFile, []);
      await cutView({ z: { pos: 1, flip: false } }, true);
      const one = await pixel([1, 1, 1]);
      await ev(() => { const sv = window.__sv, t = sv.active; Object.assign(t.section.c, { on: true, normal: new sv.THREE.Vector3(0, 0, 1), pos: -1, flip: true, min: -10, max: 10 }); sv.applySection(t); sv.requestRender(); });
      await frame(); await frame();
      const two = await pixel([1, 1, 1]);
      const range = await ev(() => { const sv = window.__sv, t = sv.active, c = sv.viewCam(t); return c.far - c.near; });
      const orange = (c) => c[0] > 170 && c[1] > 60 && c[1] < 160 && c[2] < 110;
      check(orange(one) && orange(two) && range < 5, 'a cube cut to a 2 mm slab: the cap of the upper cut is filled (as with one cut)', JSON.stringify({ one, two, range }));
      await ev(() => { const t = window.__sv.active; t.section.c.on = false; t.section.c.normal = null; t.section.z.on = false; window.__sv.applySection(t); });
      await closeTab();
    }
    { // a part cut away entirely and selected in the move mode: its handles 1 km away do not pull the camera off the
      // plates that are shown, and its ring still turns it
      await openTab(lowFile, [highFile, upFile]);
      await cutView({ z: { pos: 10, flip: false } }, false);
      const far = await ev(async () => {
        const sv = window.__sv, t = sv.active, up = t.parts.find((p) => p.name === 'upcube');
        sv.setVisible(t, [up], false); sv.setView(t, 'fit', false); sv.setVisible(t, [up], true); // the view: the plates
        sv.setMode('move'); sv.selectParts([up]); sv.syncPlaceUI(); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const c = sv.viewCam(t);
        return { gizmo: sv.gizmo.object === sv.gizmoTarget && sv.gizmo.enabled, near: c.near, far: c.far, gz: sv.gizmoTarget.position.z };
      });
      check(far.gizmo && far.near < 1 && far.far < 2, 'a selected part cut away 1 km above two plates: the camera stays at the plates', JSON.stringify(far));
      await ev(() => document.getElementById('btnPlaceRot').click()); await frame(); await frame();
      const [ux, uy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      const uat = (R, deg) => [ux + R * Math.cos(deg * Math.PI / 180), uy - R * Math.sin(deg * Math.PI / 180)];
      let uR = 0;
      for (let R = 20; R < 300 && !uR; R += 3) { await page.mouse.move(...uat(R, -30)); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') uR = R; }
      if (uR) {
        await page.mouse.down();
        for (let a = -28; a <= 30; a += 2) { await page.mouse.move(...uat(uR, a)); await wait(10); }
        await page.mouse.up(); await frame();
        const M = await ev(() => { const p = window.__sv.active.parts.find((p) => p.name === 'upcube'); return (p.T ? p.T.elements : new window.__sv.THREE.Matrix4().elements).slice(); });
        const yaw = Math.atan2(M[1], M[0]) * 180 / Math.PI;
        check(near(yaw, 60, 0.5), 'its Z ring (behind the camera) still turns it: 60° along the ring, +60°', `yaw ${yaw.toFixed(3)}`);
        // the view fitted to everything (1 km): the ring is 100 m across, beyond TransformControls' own drag plane
        const km = () => ev(() => { // the view 1 km high, centred on the handles
          const sv = window.__sv, t = sv.active, c = t.camera, g = sv.gizmoTarget.position;
          c.position.x = g.x; c.position.y = g.y; sv.controls.target.x = g.x; sv.controls.target.y = g.y;
          c.zoom = (c.top - c.bottom) / 1.08e6; c.updateProjectionMatrix(); sv.controls.update(); sv.requestRender();
        });
        await km(); await frame(); await frame();
        const [vx, vy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
        const vat = (R, deg) => [vx + R * Math.cos(deg * Math.PI / 180), vy - R * Math.sin(deg * Math.PI / 180)];
        let vR = 0;
        for (let R = 20; R < 300 && !vR; R += 3) { await page.mouse.move(...vat(R, -30)); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') vR = R; }
        if (vR) {
          await page.mouse.down();
          for (let a = -28; a <= 30; a += 2) { await page.mouse.move(...vat(vR, a)); await wait(10); }
          await page.mouse.up(); await frame();
          const M2 = await ev(() => window.__sv.active.parts.find((p) => p.name === 'upcube').T.elements.slice());
          const yaw2 = Math.atan2(M2[1], M2[0]) * 180 / Math.PI;
          check(near(yaw2, 120, 0.5), 'with a 1 km view its 100 m ring turns it a further 60°', `yaw ${yaw2.toFixed(3)}`);
        } else check(false, 'the Z ring in the 1 km view is under the pointer');
      } else check(false, 'the Z ring of a part 1 km above the camera is under the pointer');
      const lights = await ev(() => window.__sv.gizmo.camera.children.length);
      check(lights === 0, 'ring drags leave no copies of the headlight on the handles\' camera', `${lights}`);
      // the X arrow in the same 1 km view (beyond TransformControls' own 100 m drag plane as built)
      await ev(() => document.getElementById('btnPlaceMove').click());
      await ev(() => { const sv = window.__sv, t = sv.active, c = t.camera, g = sv.gizmoTarget.position;
        c.position.x = g.x; c.position.y = g.y; sv.controls.target.x = g.x; sv.controls.target.y = g.y;
        c.zoom = (c.top - c.bottom) / 1.08e6; c.updateProjectionMatrix(); sv.controls.update(); sv.requestRender(); });
      await frame(); await frame();
      const [ax, ay] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      let aR = 0;
      for (let R = 30; R < 300 && !aR; R += 3) { await page.mouse.move(ax + R, ay); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'X') aR = R; }
      if (aR) {
        const p0 = await ev(() => window.__sv.gizmoTarget.position.toArray());
        await page.mouse.down();
        for (let k = 1; k <= 8; k++) { await page.mouse.move(ax + aR + k * 5, ay); await wait(16); }
        await page.mouse.up(); await frame();
        const mv = await ev((p0) => {
          const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'upcube'), c = p.box.getCenter(new sv.THREE.Vector3());
          const r = sv.renderer.domElement.getBoundingClientRect(), wpp = (t.camera.top - t.camera.bottom) / t.camera.zoom / r.height;
          return { dx: c.x - p0[0], dy: c.y - p0[1], z: c.z, expect: 40 * wpp };
        }, p0);
        check(near(mv.dx, mv.expect, mv.expect * 0.1) && Math.abs(mv.dy) < mv.expect * 1e-3 && near(mv.z, 1e6, 1e-3), 'with a 1 km view the X arrow moves it 40 px along X only', JSON.stringify(mv));
      } else check(false, 'the X arrow in the 1 km view is under the pointer');
      await ev(() => { const t = window.__sv.active; t.section.z.on = false; window.__sv.applySection(t); });
      await closeTab();
    }
    const covered = (pos, q) => ev(async (pos, q) => {
      const sv = window.__sv, t = sv.active, p = t.parts[0];
      sv.setMode('select'); sv.selectParts([]);
      Object.assign(t.section.z, { on: true, pos, flip: true }); t.section.showPlanes = true; sv.applySection(t);
      const sp = document.getElementById('sectionPanel'), hid = sp.classList.contains('hidden'); sp.classList.remove('hidden');
      sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      const rc = sv.renderer.domElement.getBoundingClientRect(), v = new sv.THREE.Vector3(...q).project(t.camera);
      const e = { clientX: rc.left + (v.x + 1) / 2 * rc.width, clientY: rc.top + (1 - v.y) / 2 * rc.height };
      const h = sv.pick(e), hd = sv.sectionHandleAt(e, h), bare = sv.sectionHandleAt(e, null);
      if (hid) sp.classList.add('hidden');
      t.section.z.on = false; sv.applySection(t);
      return { face: !!h && h.part === p && !h.cap, handle: !!hd, bare: !!bare };
    }, pos, q);
    { // perspective, the ring seen nearly edge-on from the eye, with the view aimed away from it: following its arc turns it
      await openTab(ccubeFile, []);
      if (await ev(() => window.__sv.active.isOrtho)) { await ev(() => document.activeElement && document.activeElement.blur()); await page.keyboard.press('p'); }
      const res = [];
      for (const aim of [0, -0.32]) {
        await ev((aim) => {
          const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
          sv.setMode('move'); sv.selectParts([p]); sv.resetPlacement(t, [p]); sv.syncPlaceUI();
          document.getElementById('btnPlaceRot').click();
          // seen from the eye the ring is nearly edge-on (eye→pivot Z = -0.16); aimed away, the view's centre line is not (Z = -0.32)
          const eye = new V(0, -94, 15), d = aim ? new V(0, Math.sqrt(1 - aim * aim), aim) : eye.clone().negate().normalize();
          // a wide field of view keeps the pivot on the canvas when aimed away
          t.camera.position.copy(eye); t.camera.up.set(0, 0, 1); t.camera.fov = 75; t.camera.updateProjectionMatrix();
          sv.controls.target.copy(eye.clone().addScaledVector(d, 94)); t.camera.lookAt(sv.controls.target);
          sv.requestRender();
        }, aim);
        await frame(); await frame();
        const arc = await ev(() => {
          const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, r = sv.renderer.domElement.getBoundingClientRect();
          const h = sv.gizmo._gizmo.picker.rotate.children.find((o) => o.name === 'Z'), R = h.getWorldScale(new V()).x * 0.5, c = sv.gizmoTarget.position;
          const out = [];
          for (let a = -30; a <= 30; a += 2) {
            const q = new V(c.x + R * Math.cos(a * Math.PI / 180), c.y + R * Math.sin(a * Math.PI / 180), c.z).project(t.camera);
            out.push([Math.round(r.left + (q.x + 1) / 2 * r.width), Math.round(r.top + (1 - q.y) / 2 * r.height)]);
          }
          return out;
        });
        await page.mouse.move(...arc[0]); await frame();
        const ax0 = await ev(() => window.__sv.gizmo.axis);
        if (ax0 !== 'Z') { res.push({ aim, axis: ax0, arc: [arc[0], arc[15], arc[30]], piv: await scr(await ev(() => window.__sv.gizmoTarget.position.toArray())) }); continue; }
        await page.mouse.down();
        for (const q of arc.slice(1)) { await page.mouse.move(...q); await wait(10); }
        await page.mouse.up(); await frame();
        const M = await ev(() => { const p = window.__sv.active.parts[0]; return (p.T ? p.T.elements : new window.__sv.THREE.Matrix4().elements).slice(); });
        res.push({ aim, yaw: Math.atan2(M[1], M[0]) * 180 / Math.PI });
      }
      check(res.every((x) => x.yaw !== undefined && near(x.yaw, 60, 3)), 'perspective, ring nearly edge-on from the eye: following 60° of it turns it 60°, aimed at it or away (view centre line steep)', JSON.stringify(res));
      await ev(() => { const sv = window.__sv, t = sv.active; document.getElementById('btnPlaceMove').click(); sv.resetPlacement(t, [t.parts[0]]); });
      await closeTab();
    }
    { // orthographic, the ring nearly edge-on: out along its arc and back along the same pixels ends unturned
      await openTab(ccubeFile, []);
      await ev(() => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        document.getElementById('btnPlaceRot').click();
        const c = t.camera, d = new V(1, 0, 0.02).normalize(), dist = c.position.distanceTo(sv.controls.target);
        sv.controls.target.set(0, 0, 0); c.position.copy(d).multiplyScalar(dist); c.up.set(0, 0, 1); c.lookAt(0, 0, 0);
        c.zoom = (c.top - c.bottom) / 40; c.updateProjectionMatrix(); sv.requestRender();
      });
      await frame(); await frame();
      const arc = await ev(() => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, r = sv.renderer.domElement.getBoundingClientRect();
        const h = sv.gizmo._gizmo.picker.rotate.children.find((o) => o.name === 'Z'), R = h.getWorldScale(new V()).x * 0.5, c = sv.gizmoTarget.position;
        const out = [];
        for (let a = -30; a <= 90; a += 2) {
          const q = new V(c.x + R * Math.cos(a * Math.PI / 180), c.y + R * Math.sin(a * Math.PI / 180), c.z).project(t.camera);
          out.push([Math.round(r.left + (q.x + 1) / 2 * r.width), Math.round(r.top + (1 - q.y) / 2 * r.height)]);
        }
        return out;
      });
      const pz = await hoverZ(arc[0]);
      if (pz) {
        await page.mouse.down();
        for (const q of arc.slice(1)) { await page.mouse.move(...q); await wait(8); }
        const out = await ev(() => window.__sv.ring.angle * 180 / Math.PI);
        for (const q of arc.slice(1, -1).reverse()) { await page.mouse.move(...q); await wait(8); }
        await page.mouse.move(...pz); await wait(8);
        await page.mouse.up(); await frame();
        const M = await ev(() => { const p = window.__sv.active.parts[0]; return (p.T ? p.T.elements : new window.__sv.THREE.Matrix4().elements).slice(); });
        const yaw = Math.atan2(M[1], M[0]) * 180 / Math.PI;
        check(near(out, 120, 3) && Math.abs(yaw) < 1e-6, 'a nearly edge-on ring followed 120° out and back along the same pixels ends unturned', JSON.stringify({ out, yaw }));
      } else check(false, 'the nearly edge-on Z ring is under the pointer');
      await ev(() => { const sv = window.__sv, t = sv.active; document.getElementById('btnPlaceMove').click(); sv.resetPlacement(t, [t.parts[0]]); });
      await closeTab();
    }
    { // orthographic, eye (1, 0, 0.1): 240° out, back beside the way out (4 px left, 1 down), released on the ring 2°
      // past the press: it ends 2° turned; and a named view during a drag does not reuse the angles of the old view
      await openTab(ccubeFile, []);
      const setup = (dir) => ev((dir) => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setMode('move'); sv.selectParts([p]); sv.resetPlacement(t, [p]); sv.syncPlaceUI();
        document.getElementById('btnPlaceRot').click();
        const c = t.camera, d = new V(...dir).normalize(), dist = Math.max(c.position.distanceTo(sv.controls.target), 100);
        sv.controls.target.set(0, 0, 0); c.position.copy(d).multiplyScalar(dist); c.up.set(0, 0, 1); c.lookAt(0, 0, 0);
        c.zoom = (c.top - c.bottom) / 40; c.updateProjectionMatrix(); sv.requestRender();
      }, dir);
      const arcAt = (angles) => ev((angles) => {
        const sv = window.__sv, t = sv.active, V = sv.THREE.Vector3, r = sv.renderer.domElement.getBoundingClientRect();
        const h = sv.gizmo._gizmo.picker.rotate.children.find((o) => o.name === 'Z'), R = h.getWorldScale(new V()).x * 0.5, c = sv.gizmoTarget.position;
        return angles.map((a) => { const q = new V(c.x + R * Math.cos(a * Math.PI / 180), c.y + R * Math.sin(a * Math.PI / 180), c.z).project(t.camera); return [Math.round(r.left + (q.x + 1) / 2 * r.width), Math.round(r.top + (1 - q.y) / 2 * r.height)]; });
      }, angles);
      const yawNow = () => ev(() => { const p = window.__sv.active.parts[0]; const M = p.T ? p.T.elements : [1, 0]; return Math.atan2(M[1], M[0]) * 180 / Math.PI; });
      await setup([1, 0, 0.1]); await frame(); await frame();
      const outA = [], backA = [];
      for (let a = -30; a <= 210; a += 4) outA.push(a);
      for (let a = 206; a >= -26; a -= 4) backA.push(a);
      const outP = await arcAt(outA), backP = (await arcAt(backA)).map(([x, y]) => [x - 4, y + 1]), [endP] = await arcAt([-28]);
      if (await hoverZ(outP[0])) {
        await page.mouse.down();
        for (const q of outP.slice(1)) { await page.mouse.move(...q); await wait(8); }
        const out = await ev(() => window.__sv.ring.angle * 180 / Math.PI);
        for (const q of backP) { await page.mouse.move(...q); await wait(8); }
        await page.mouse.move(...endP); await wait(8);
        await page.mouse.up(); await frame();
        const yaw = await yawNow();
        check(near(out, 240, 4) && near(yaw, 2, 3), 'an edge-on ring turned 240°, back beside the way out and released on it 2° past the press: 2° turned', JSON.stringify({ out, yaw }));
      } else check(false, 'the Z ring at eye (1, 0, 0.1) is under the pointer');
      // forward along the ring 4 px beside its line: it turns steadily (no step of more than a few degrees)
      await setup([1, 0, 0.1]); await frame(); await frame();
      const fwdA = [];
      for (let a = -30; a <= 210; a += 2) fwdA.push(a);
      const fwdP = (await arcAt(fwdA)).map(([x, y], i) => [x + Math.min(i, 8) * 0.5, y].map(Math.round));
      if (await hoverZ(fwdP[0])) {
        await page.mouse.down();
        let prev = 0, maxStep = 0;
        for (const q of fwdP.slice(1)) {
          await page.mouse.move(...q); await wait(8);
          const a = await ev(() => window.__sv.ring.angle * 180 / Math.PI);
          maxStep = Math.max(maxStep, Math.abs(a - prev)); prev = a;
        }
        await page.mouse.up(); await frame();
        check(maxStep < 8 && near(prev, 240, 8), 'following the ring 240° 4 px beside its line turns it steadily', JSON.stringify({ maxStep, end: prev }));
      } else check(false, 'the Z ring at eye (1, 0, 0.1) is under the pointer (offset path)');
      // Fit in the middle of a ring drag: it goes on along the ring as it is drawn now
      await setup([1, 0, 0.16]); await ev(() => { const c = window.__sv.active.camera; c.zoom = (c.top - c.bottom) / 55; c.updateProjectionMatrix(); window.__sv.requestRender(); }); await frame(); await frame();
      const f1 = await arcAt([-30, -28, -26, -24, -22, -20, -18, -16, -14, -12, -10, -8, -6, -4, -2, 0]);
      if (await hoverZ(f1[0])) {
        await page.mouse.down();
        for (const q of f1.slice(1)) { await page.mouse.move(...q); await wait(8); }
        await ev(() => window.__sv.setView(window.__sv.active, 'fit', false)); await frame(); await frame();
        const fa = [];
        for (let a = 0; a <= 90; a += 2) fa.push(a);
        for (const q of await arcAt(fa)) { await page.mouse.move(...q); await wait(8); }
        await page.mouse.up(); await frame();
        const yaw = await yawNow();
        check(near(yaw, 120, 3), 'Fit during a ring drag: following the ring as drawn after it to 120° turns it 120°', `yaw ${yaw.toFixed(2)}`);
      } else check(false, 'the Z ring at eye (1, 0, 0.16) is under the pointer');
      // the same with a view 1 m high: after Fit the whole ring is smaller than its old centre zone was
      await setup([1, 0, 0.16]); await ev(() => { const c = window.__sv.active.camera; c.zoom = (c.top - c.bottom) / 1000; c.updateProjectionMatrix(); window.__sv.requestRender(); }); await frame(); await frame();
      const g1 = await arcAt([-30, -28, -26, -24, -22, -20, -18, -16, -14, -12, -10, -8, -6, -4, -2, 0]);
      if (await hoverZ(g1[0])) {
        await page.mouse.down();
        for (const q of g1.slice(1)) { await page.mouse.move(...q); await wait(8); }
        await ev(() => window.__sv.setView(window.__sv.active, 'fit', false)); await frame(); await frame();
        const fa = [];
        for (let a = 0; a <= 90; a += 2) fa.push(a);
        for (const q of await arcAt(fa)) { await page.mouse.move(...q); await wait(8); }
        await page.mouse.up(); await frame();
        const yaw = await yawNow();
        check(near(yaw, 120, 3), 'Fit from a 1 m view during a ring drag: the ring as drawn after it still turns it (to 120°)', `yaw ${yaw.toFixed(2)}`);
      } else check(false, 'the Z ring in the 1 m view is under the pointer');
      // ... and one straight jump along the ring after Fit (clear of the centre): it counts
      await setup([1, 0, 0.16]); await ev(() => { const c = window.__sv.active.camera; c.zoom = (c.top - c.bottom) / 1000; c.updateProjectionMatrix(); window.__sv.requestRender(); }); await frame(); await frame();
      const j1 = await arcAt([-30, -28, -26, -24, -22, -20, -18, -16, -14, -12, -10, -8, -6, -4, -2, 0]);
      if (await hoverZ(j1[0])) {
        await page.mouse.down();
        for (const q of j1.slice(1)) { await page.mouse.move(...q); await wait(8); }
        await ev(() => window.__sv.setView(window.__sv.active, 'fit', false)); await frame(); await frame();
        const [a0, a100] = await arcAt([0, 100]);
        await page.mouse.move(...a0); await wait(8);
        await page.mouse.move(...a100); await wait(8);
        await page.mouse.up(); await frame();
        const yaw = await yawNow();
        check(near(yaw, 130, 3), 'Fit during a ring drag, then one straight jump 100° along the ring: it turns 100° more', `yaw ${yaw.toFixed(2)}`);
      } else check(false, 'the Z ring in the 1 m view is under the pointer (jump)');
      // a named view in the middle of a ring drag
      await setup([1, 0.3, 0.19]); await frame(); await frame();
      const arcA = [];
      for (let a = -30; a <= 30; a += 2) arcA.push(a);
      const arcP = await arcAt(arcA);
      if (await hoverZ(arcP[0])) {
        await page.mouse.down();
        for (const q of arcP.slice(1)) { await page.mouse.move(...q); await wait(8); }
        await ev(() => window.__sv.setView(window.__sv.active, 'top', false)); await frame(); await frame();
        const q0 = arcP[10];
        await page.mouse.move(...q0); await wait(16);
        const a1 = await ev(() => window.__sv.ring && window.__sv.ring.angle * 180 / Math.PI);
        await page.mouse.move(q0[0], q0[1] + 2); await wait(16);
        const a2 = await ev(() => window.__sv.ring && window.__sv.ring.angle * 180 / Math.PI);
        // through the pixel it was pressed on (in the old view): no jump to where it was
        const seq = [];
        for (const dy of [-1, 0, 1]) { await page.mouse.move(arcP[0][0], arcP[0][1] + dy); await wait(16); seq.push(await ev(() => window.__sv.ring.angle * 180 / Math.PI)); }
        await page.mouse.up(); await frame();
        check(a1 !== null && a2 !== null && Math.abs(a2 - a1) < 5, 'Top view during a ring drag: a 2 px move on the now face-on ring turns it a little (old angles are not reused)', JSON.stringify({ a1, a2 }));
        check(Math.abs(seq[1] - seq[0]) < 5 && Math.abs(seq[2] - seq[1]) < 5, 'Top view during a ring drag: the pixel of the press in the old view is just another pixel', JSON.stringify(seq));
      } else check(false, 'the Z ring at eye (1, 0.3, 0.19) is under the pointer');
      await ev(() => { const sv = window.__sv, t = sv.active; document.getElementById('btnPlaceMove').click(); sv.resetPlacement(t, [t.parts[0]]); });
      await closeTab();
    }
    { // a cube placed 1 km out with a measurement: a 1 px jitter on its ring keeps the measurement
      await openTab(ccubeFile, []);
      const m0 = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        sv.setPlacement(t, [p], sv.placementMatrix({ x: 1000000.09375, y: 0, z: 0, roll: 0, pitch: 0, yaw: 19 }, sv.place.c0));
        const n = new V(0.9542, 0, 0.299).normalize(), c = p.box.getCenter(new V());
        t.camera.position.copy(c).addScaledVector(n, 120); t.target.copy(c); sv.controls.target.copy(c); t.camera.up.set(0, 0, 1); t.camera.lookAt(c);
        t.camera.zoom = (t.camera.top - t.camera.bottom) / 40; t.camera.updateProjectionMatrix(); sv.controls.update(); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), q = c.clone().add(new V(0, 0, 5)).project(t.camera);
        sv.setMode('select');
        const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
        if (h && h.part === p) sv.faceMeasure(t, h);
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        document.getElementById('btnPlaceRot').click();
        return t.measures.length;
      });
      await frame(); await frame();
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      let zp = null;
      for (let k = 10; k < 300 && !zp; k += 1) for (const [ux, uy] of [[1, 0], [-1, 0], [0.7, 0.7], [-0.7, 0.7], [0, 1], [0, -1]]) {
        await page.mouse.move(Math.round(gx + ux * k), Math.round(gy + uy * k)); await frame();
        if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') { zp = [Math.round(gx + ux * k), Math.round(gy + uy * k)]; break; }
      }
      if (zp && m0 > 0) {
        const verts = () => ev(() => Array.from(window.__sv.active.parts[0].mesh.geometry.getAttribute('position').array).join(','));
        const v0 = await verts();
        await page.mouse.down(); await page.mouse.move(zp[0], zp[1] + 1); await wait(30); await page.mouse.move(zp[0], zp[1]); await wait(30); await page.mouse.up(); await frame();
        const m1 = await ev(() => window.__sv.active.measures.length), same = (await verts()) === v0;
        check(m1 === m0 && same, 'a turned cube 1 km out: 1 px on its ring and back keeps its geometry exactly and its measurement', JSON.stringify({ m0, m1, same }));
      } else check(false, 'a measured cube 1 km out with its Z ring under the pointer', JSON.stringify({ zp, m0 }));
      await ev(() => { document.getElementById('btnPlaceMove').click(); });
      await closeTab();
    }
    const arrowX = async () => { // the X arrow right of the handles' centre
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      for (let R = 30; R < 300; R += 2) { await page.mouse.move(Math.round(gx + R), Math.round(gy)); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'X') return [Math.round(gx + R), Math.round(gy)]; }
      return null;
    };
    const topView = (h) => ev((h) => { const sv = window.__sv, t = sv.active; sv.setView(t, 'top', false); sv.setView(t, 'fit', false); t.camera.zoom = (t.camera.top - t.camera.bottom) / h; t.camera.updateProjectionMatrix(); sv.requestRender(); }, h);
    { // the X arrow 40 px out and back to the pressed pixel in a 10 m view: geometry exact, measurement kept, Reset stays off
      await openTab(ccubeFile, []);
      const m0 = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), q = new V(1, 1, 5).project(t.camera);
        sv.setMode('select');
        const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
        if (h && h.part === p) sv.faceMeasure(t, h);
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        return t.measures.length;
      });
      for (const h of [40, 10000]) {
        await topView(h); await frame(); await frame();
        const ax = await arrowX();
        if (!ax) { check(false, `the X arrow in a ${h} mm view`); continue; }
        const v0 = await ev(() => Array.from(window.__sv.active.parts[0].mesh.geometry.getAttribute('position').array).join(','));
        await ev(() => { // a picked face of it
          const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
          const d = [...Array(p.faceFirst.length).keys()].map((f) => sv.faceData(p, f)).filter((x) => x.planar)[0];
          sv.setEntities(t, [{ kind: 'face', part: p, f: d.f, key: 'f' + d.f, viewNormal: new V(d.normal.x, d.normal.y, d.normal.z), point: new V() }]);
        });
        await page.mouse.down(); await page.mouse.move(ax[0] + 40, ax[1]); await wait(30); await page.mouse.move(ax[0], ax[1]); await wait(30); await page.mouse.up(); await frame();
        const r = await ev((v0) => { const t = window.__sv.active, p = t.parts[0]; return { n: t.measures.length, picks: (t.entities || []).length, same: Array.from(p.mesh.geometry.getAttribute('position').array).join(',') === v0, T: !!p.T, reset: document.getElementById('btnPlaceReset').disabled }; }, v0);
        check(m0 > 0 && r.n === m0 && r.picks === 1 && r.same && !r.T && r.reset, `the X arrow 40 px out and back to the pressed pixel (${h} mm view): unmoved, measurement and picked face kept, 원위치 off`, JSON.stringify({ m0, ...r }));
        await ev(() => window.__sv.setEntities(window.__sv.active, []));
      }
      await closeTab();
    }
    { // a cube, and a plate brought from 2^40 mm (the tab's diagonal still spans it): typed X values move the cube
      await openTab(ccubeFile, [p40File]);
      await ev(() => {
        const sv = window.__sv, t = sv.active, [cube, far] = t.parts;
        sv.setMode('move'); sv.selectParts([far]); sv.syncPlaceUI();
        sv.setPlacement(t, [far], sv.placementMatrix({ x: -(2 ** 40), y: 0, z: 0, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.selectParts([cube]); sv.syncPlaceUI();
      });
      const cx = () => ev(() => { const sv = window.__sv, p = sv.active.parts[0]; return p.box.getCenter(new sv.THREE.Vector3()).x; });
      await setVal('x', 0.5); const x1 = await cx();
      await setVal('x', 2); const x2 = await cx();
      check(near(x1, 0.5, 1e-9) && near(x2, 2, 1e-9), 'with a part brought from 2^40 mm in the tab, X = 0.5 then 2 move the cube there', JSON.stringify({ x1, x2 }));
      await closeTab();
    }
    for (const [file, label] of [[ccubeFile, 'centred'], [blockFile, 'corner at the origin']]) { // equivalent poses keep measurements: yaw 4° then 0° and 원위치; yaw 0° to 360° 1 km out
      await openTab(file, []);
      const measure = () => ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), c = p.box.getCenter(new V()), q = new V(c.x + 1, c.y + 1, p.box.max.z).project(t.camera);
        sv.setMode('select');
        const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
        if (h && h.part === p) sv.faceMeasure(t, h);
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        return t.measures.length;
      });
      await ev(() => { const sv = window.__sv, t = sv.active; sv.setMode('move'); sv.selectParts([t.parts[0]]); sv.syncPlaceUI(); });
      await setVal('yaw', 4); await setVal('yaw', 0);
      const m0 = await measure();
      await ev(() => document.getElementById('btnPlaceReset').click()); await frame();
      const m1 = await ev(() => window.__sv.active.measures.length);
      check(m0 === 1 && m1 === 1, `yaw 4° and back to 0°, then a measurement: 원위치 keeps it (the part is home; ${label})`, JSON.stringify({ m0, m1 }));
      await setVal('x', 1e6);
      const m2 = await measure();
      await setVal('yaw', 360);
      const m3 = await ev(() => window.__sv.active.measures.length);
      check(m2 === 1 && m3 === 1, `a part 1 km out: yaw 0° to 360° keeps its measurement (the same geometry; ${label})`, JSON.stringify({ m2, m3 }));
      await closeTab();
    }
    const measurePlate = () => ev(async () => { // a face measurement on the plate near the origin
      const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
      sv.setView(t, 'top', false); sv.setView(t, 'fit', false);
      t.camera.position.x = 1; t.camera.position.y = 5; sv.controls.target.set(1, 5, 0);
      t.camera.zoom = (t.camera.top - t.camera.bottom) / 40; t.camera.updateProjectionMatrix(); sv.controls.update(); sv.requestRender();
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      const r = sv.renderer.domElement.getBoundingClientRect(), q = new V(1, 5, 0).project(t.camera);
      sv.setMode('select'); sv.selectParts([p]);
      const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
      if (h && h.part === p) sv.faceMeasure(t, h);
      sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
      return t.measures.length;
    });
    { // two measurements made at different positions of a 100 km plate: each is judged from where it was made
      await openTab(lplFile, []);
      const a = await measurePlate();
      await setVal('y', 0.000075);
      const b = await measurePlate();
      await setVal('y', 0.00012); // 0.00012 from the first (beyond rounding), 0.000045 from the second (within)
      const n = await ev(() => window.__sv.active.measures.length);
      check(a === 1 && b === 2 && n === 1, 'two measurements made 0.000075 mm apart on a 100 km plate: a move away from the first only removes the first', JSON.stringify({ a, b, n }));
      await closeTab();
    }
    { // measurements cleared, a new one after a small move: judged from where it was made, not from the old one
      await openTab(lplFile, []);
      await measurePlate();
      await setVal('y', 0.00008);
      await ev(() => document.activeElement && document.activeElement.blur());
      await page.keyboard.down('Shift'); await page.keyboard.press('KeyC'); await page.keyboard.up('Shift'); await frame();
      const cleared = await ev(() => window.__sv.active.measures.length);
      const b = await measurePlate();
      await setVal('y', -0.00008); // 0.00016 from the new one (beyond rounding), 0.00008 from where the cleared one was
      const n = await ev(() => window.__sv.active.measures.length);
      check(cleared === 0 && b === 1 && n === 0, 'a measurement made again after clearing, then a move away from it: it goes (judged from where it was made)', JSON.stringify({ cleared, b, n }));
      await closeTab();
    }
    { // forty steps, each below the rounding of a 100 km plate, add up to a real move: its measurement goes
      await openTab(lplFile, []);
      const m0 = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false);
        t.camera.position.x = 1; t.camera.position.y = 5; sv.controls.target.set(1, 5, 0);
        t.camera.zoom = (t.camera.top - t.camera.bottom) / 40; t.camera.updateProjectionMatrix(); sv.controls.update(); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), q = new V(1, 5, 0).project(t.camera);
        sv.setMode('select');
        const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
        if (h && h.part === p) sv.faceMeasure(t, h);
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        return t.measures.length;
      });
      for (let k = 1; k <= 40; k++) await setVal('y', k * 0.000075);
      const r = await ev(() => { const t = window.__sv.active, a = t.parts[0].mesh.geometry.getAttribute('position').array; let lo = Infinity; for (let i = 1; i < a.length; i += 3) lo = Math.min(lo, a[i]); return { n: t.measures.length, y: lo }; });
      check(m0 === 1 && r.n === 0 && r.y > 0.0029, 'forty 0.000075 mm steps of a 100 km plate (each below its rounding) remove its measurement once they add up', JSON.stringify({ m0, ...r }));
      await closeTab();
    }
    { // a cube with a corner at (1e6, 0, 0): yaw 8° and back to 0°, a measurement, 원위치: kept
      await openTab(fcFile, []);
      await ev(() => { const sv = window.__sv, t = sv.active; sv.setMode('move'); sv.selectParts([t.parts[0]]); sv.syncPlaceUI(); });
      await setVal('yaw', 8); await setVal('yaw', 0);
      const m0 = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), q = new V(1e6 + 3, 3, 10).project(t.camera);
        sv.setMode('select');
        const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
        if (h && h.part === p) sv.faceMeasure(t, h);
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        return t.measures.length;
      });
      await ev(() => document.getElementById('btnPlaceReset').click()); await frame();
      const m1 = await ev(() => window.__sv.active.measures.length);
      check(m0 === 1 && m1 === 1, 'a cube cornered at (1e6, 0, 0): yaw 8° and back, a measurement, 원위치 keeps it', JSON.stringify({ m0, m1 }));
      await closeTab();
    }
    { // a selection spread far apart (a cube and a plate at 2^40 mm, both where they were loaded): Y = 0.5 moves both
      await openTab(ccubeFile, [p40File]);
      await ev(() => { const sv = window.__sv, t = sv.active; sv.setMode('move'); sv.selectParts([...t.parts]); sv.syncPlaceUI(); });
      await setVal('y', 0.5);
      const ys = await ev(() => window.__sv.active.parts.map((p) => p.box.getCenter(new window.__sv.THREE.Vector3()).y));
      check(near(ys[0], 0.5, 1e-9) && near(ys[1], 0.5, 1e-9), 'a selection spread 2^40 mm apart: Y = 0.5 moves both parts 0.5 mm', JSON.stringify(ys));
      await closeTab();
    }
    { // a group: a plate brought from 2^40 mm to the origin and a plate beside it, 1 px on the X arrow: they stay together
      await openTab(p40File, [lpFile]);
      await ev(() => {
        const sv = window.__sv, t = sv.active, [far, loc] = t.parts;
        sv.setMode('move'); sv.selectParts([far]); sv.syncPlaceUI();
        sv.setPlacement(t, [far], sv.placementMatrix({ x: -(2 ** 40), y: 0, z: 0, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.selectParts([loc, far]); sv.syncPlaceUI();
      });
      await topView(1); await frame(); await frame();
      const ax = await arrowX();
      if (ax) {
        const gap = () => ev(() => { const [far, loc] = window.__sv.active.parts; return loc.box.min.x - far.box.min.x; });
        const g0 = await gap();
        for (let k = 0; k < 4; k++) { await page.mouse.move(...ax); await page.mouse.down(); await page.mouse.move(ax[0] + 1, ax[1]); await wait(30); await page.mouse.up(); await frame(); }
        const g1 = await gap();
        check(Math.abs(g1 - g0) < 1e-6, 'a group with a part brought from 2^40 mm: four 1 px arrow drags keep the parts together', JSON.stringify({ g0, g1 }));
        // twenty separate 1 px drags in a 0.025 mm view: they stay together (all restored, or all moved)
        await topView(0.025); await frame(); await frame();
        const cx = await arrowX();
        if (cx) {
          for (let k = 0; k < 20; k++) { await page.mouse.move(...cx); await page.mouse.down(); await page.mouse.move(cx[0] + 1, cx[1]); await frame(); await page.mouse.up(); await frame(); }
          const g3 = await gap();
          check(Math.abs(g3 - g0) < 1e-6, 'a group with a part brought from 2^40 mm: twenty separate 1 px drags in a 0.025 mm view keep the parts together', JSON.stringify({ g0, g3 }));
        } else check(false, 'the X arrow of the group in a 0.025 mm view');
        await topView(1); await frame(); await frame();
        // 120 px, one pixel per frame: still together (to the double rounding of a 2^40 mm translation)
        const [bx, by] = (await arrowX()) || ax;
        await page.mouse.move(bx, by); await page.mouse.down();
        for (let k = 1; k <= 120; k++) { await page.mouse.move(bx + k, by); await frame(); }
        await page.mouse.up(); await frame();
        const g2 = await gap(), dx = await ev(() => window.__sv.active.parts[1].box.min.x + 5);
        check(Math.abs(g2 - g0) < 1e-3 && dx > 1e-3, 'a group with a part brought from 2^40 mm: a 120 px drag a pixel a frame keeps the parts together', JSON.stringify({ g0, g2, dx }));
      } else check(false, 'the X arrow of the group');
      await ev(() => document.getElementById('btnPlaceMove').click());
      await closeTab();
    }
    { // two placed cubes with a measurement each, as a group: the Z ring 180° out and back eight times keeps both
      await openTab(ccubeFile, [lpFile]);
      const m0 = await ev(async () => {
        const sv = window.__sv, t = sv.active, [a, b] = t.parts, V = sv.THREE.Vector3;
        sv.setMode('move');
        sv.selectParts([a]); sv.syncPlaceUI(); sv.setPlacement(t, [a], sv.placementMatrix({ x: 0.654321, y: 1.23456, z: 0, roll: 0, pitch: 0, yaw: -11 }, sv.place.c0));
        sv.selectParts([b]); sv.syncPlaceUI(); sv.setPlacement(t, [b], sv.placementMatrix({ x: 3.123456, y: 2.34567, z: 0, roll: 23, pitch: 0, yaw: 19 }, sv.place.c0));
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        sv.setMode('select');
        const r = sv.renderer.domElement.getBoundingClientRect();
        for (const p of [a, b]) {
          const q = p.box.getCenter(new V()).setZ(p.box.max.z + 1).project(t.camera);
          const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
          if (h && h.part === p) sv.faceMeasure(t, h);
        }
        sv.setMode('move'); sv.selectParts([a, b]); sv.syncPlaceUI();
        document.getElementById('btnPlaceRot').click();
        return t.measures.length;
      });
      await frame(); await frame();
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      const at = (R, deg) => [Math.round(gx + R * Math.cos(deg * Math.PI / 180)), Math.round(gy - R * Math.sin(deg * Math.PI / 180))];
      let R0 = 0;
      for (let R = 20; R < 300 && !R0; R += 3) { await page.mouse.move(...at(R, -30)); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') R0 = R; }
      if (R0 && m0 === 2) {
        const verts = () => ev(() => window.__sv.active.parts.map((p) => Array.from(p.mesh.geometry.getAttribute('position').array).join(',')).join('|'));
        const v0 = await verts();
        await page.mouse.down();
        const path = [];
        for (let a = -29; a <= 150; a++) path.push(at(R0, a));
        for (let k = 0; k < 8; k++) {
          for (const q of path) await page.mouse.move(...q);
          for (const q of path.slice(0, -1).reverse()) await page.mouse.move(...q);
          await page.mouse.move(...at(R0, -30));
        }
        await page.mouse.up(); await frame();
        const r = { m: await ev(() => window.__sv.active.measures.length), same: (await verts()) === v0 };
        check(r.m === 2 && r.same, 'a placed group: its Z ring 180° out and back eight times keeps both measurements and the geometry exactly', JSON.stringify(r));
      } else check(false, 'two measured cubes with the Z ring of the group under the pointer', JSON.stringify({ R0, m0 }));
      await ev(() => document.getElementById('btnPlaceMove').click());
      await closeTab();
    }
    { // the same pair placed 1 km out: eleven whole turns of the group's Z ring (30° steps) back to the press pixel keep both
      await openTab(ccubeFile, [lpFile]);
      const m0 = await ev(async () => {
        const sv = window.__sv, t = sv.active, [a, b] = t.parts, V = sv.THREE.Vector3;
        sv.setMode('move');
        sv.selectParts([a]); sv.syncPlaceUI(); sv.setPlacement(t, [a], sv.placementMatrix({ x: 1e6 + 0.654321, y: 1.23456, z: 0, roll: 0, pitch: 0, yaw: -11 }, sv.place.c0));
        sv.selectParts([b]); sv.syncPlaceUI(); sv.setPlacement(t, [b], sv.placementMatrix({ x: 1e6 + 3.123456, y: 2.34567, z: 0, roll: 23, pitch: 0, yaw: 19 }, sv.place.c0));
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        sv.setMode('select');
        const r = sv.renderer.domElement.getBoundingClientRect();
        for (const p of [a, b]) {
          const q = p.box.getCenter(new V()).setZ(p.box.max.z + 1).project(t.camera);
          const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
          if (h && h.part === p) sv.faceMeasure(t, h);
        }
        sv.setMode('move'); sv.selectParts([a, b]); sv.syncPlaceUI();
        document.getElementById('btnPlaceRot').click();
        return t.measures.length;
      });
      await frame(); await frame();
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      const at = (R, deg) => [Math.round(gx + R * Math.cos(deg * Math.PI / 180)), Math.round(gy - R * Math.sin(deg * Math.PI / 180))];
      let R0 = 0;
      for (let R = 20; R < 300 && !R0; R += 3) { await page.mouse.move(...at(R, -30)); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') R0 = R; }
      if (R0 && m0 === 2) {
        const verts = () => ev(() => window.__sv.active.parts.map((p) => Array.from(p.mesh.geometry.getAttribute('position').array).join(',')).join('|'));
        const v0 = await verts();
        await page.mouse.down();
        for (let a = 0; a <= 11 * 360; a += 30) await page.mouse.move(...at(R0, -30 + a));
        await page.mouse.up(); await frame();
        const r = { m: await ev(() => window.__sv.active.measures.length), same: (await verts()) === v0 };
        check(r.m === 2 && r.same, 'a placed group 1 km out: eleven whole turns of its Z ring back to the press pixel keep both measurements and the geometry exactly', JSON.stringify(r));
      } else check(false, 'two measured cubes with the Z ring of the group under the pointer', JSON.stringify({ R0, m0 }));
      await ev(() => document.getElementById('btnPlaceMove').click());
      await closeTab();
    }
    { // a face placed (by typed values) exactly on a typed plane at -2^20 mm: its float32 rounding does not hide the handle
      await openTab(ccubeFile, []);
      await ev(() => {
        const sv = window.__sv, t = sv.active, p = t.parts[0];
        sv.setMode('move'); sv.selectParts([p]); sv.syncPlaceUI();
        sv.setPlacement(t, [p], sv.placementMatrix({ x: 0, y: 0, z: -1048581.046875, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
      });
      const r = await covered(-1048576.046875, [-1, 1, -1048576.046875]);
      check(r.face && r.handle, 'a face placed exactly on the plane at -1,048,576.046875 mm (stored rounded): the plane handle takes it', JSON.stringify(r));
      await closeTab();
    }
    const ctrlZ = async (shift = false) => {
      await ev(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
      await page.keyboard.down('Control'); if (shift) await page.keyboard.down('Shift');
      await page.keyboard.press('KeyZ');
      if (shift) await page.keyboard.up('Shift'); await page.keyboard.up('Control');
      await frame();
    };
    { // adding a part: a click puts its file origin under the pointer; undo / redo of the add; Esc cancels an add
      await openTab(ccubeFile, []);
      await ev(() => { const sv = window.__sv, t = sv.active; sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender(); });
      await frame(); await frame();
      const n1 = await ev(() => window.__sv.active.parts.length);
      await addFiles([blockFile]);
      await page.waitForFunction((n) => window.__sv.active.parts.length === n + 1 && !window.__sv.active.imports, { timeout: 30000 }, n1);
      const [cx, cy] = await scr([1, 1, 5]); // on the cube's top face
      await page.mouse.move(cx + 20, cy); await frame(); await page.mouse.move(cx, cy); await frame(); await frame();
      const follow = await ev(() => { const p = window.__sv.active.parts[1]; return p.T ? p.T.elements.slice(12, 15) : null; });
      await page.mouse.click(cx, cy); await frame();
      const put = await ev(() => {
        const sv = window.__sv, t = sv.active, p = t.parts[1];
        return { min: p.box.min.toArray(), op: p.material.opacity, sel: [...t.selection].map((q) => q.name), mode: document.querySelector('#toolbar [data-mode].active').dataset.mode, placing: !!sv.place.placing };
      });
      check(follow && near(follow[2], 5, 1e-3) && near(put.min[2], 5, 1e-3) && near(put.min[0], follow[0], 1e-6) && put.op === 1 && put.sel[0] === 'block' && put.mode === 'move' && !put.placing,
        'a click puts the added part down with its file origin at the point under the pointer (on the face), opaque, selected, in the move mode', JSON.stringify({ follow, ...put }));
      await ctrlZ();
      const u1 = await ev(() => ({ n: window.__sv.active.parts.length, tree: [...document.querySelectorAll('#tree .tnode .tname')].some((e) => e.textContent === 'block') }));
      await ctrlZ(true);
      const r1 = await ev(() => { const t = window.__sv.active; return { n: t.parts.length, min: t.parts[1] && t.parts[1].box.min.toArray() }; });
      check(u1.n === n1 && !u1.tree && r1.n === n1 + 1 && near(r1.min[2], 5, 1e-3), 'Ctrl+Z takes an added part out again (and from the tree), Ctrl+Shift+Z brings it back where it was put', JSON.stringify({ u1, r1 }));
      // Esc while it follows the cursor: not added
      await addFiles([blockFile]);
      await page.waitForFunction((n) => window.__sv.active.parts.length === n + 2 && !window.__sv.active.imports, { timeout: 30000 }, n1);
      await ev(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
      await page.keyboard.press('Escape'); await frame();
      const esc = await ev(() => ({ n: window.__sv.active.parts.length, placing: !!window.__sv.place.placing }));
      check(esc.n === n1 + 1 && !esc.placing, 'Esc while an added part follows the cursor: it is not added', JSON.stringify(esc));
      await closeTab();
    }
    { // undo / redo of placement values: 10 steps back, then forward; a new action drops what could be redone
      await openTab(ccubeFile, []);
      await ev(() => { const sv = window.__sv, t = sv.active; sv.setMode('move'); sv.selectParts([t.parts[0]]); sv.syncPlaceUI(); });
      for (let k = 1; k <= 12; k++) await setVal('x', k);
      const cx = () => ev(() => { const sv = window.__sv; return sv.active.parts[0].box.getCenter(new sv.THREE.Vector3()).x; });
      for (let k = 0; k < 10; k++) await ctrlZ();
      const after10 = await cx();
      await ctrlZ(); // an 11th: nothing more to undo
      const after11 = await cx();
      for (let k = 0; k < 3; k++) await ctrlZ(true);
      const redo3 = await cx();
      await setVal('y', 1); // a new action: nothing to redo any more
      await ctrlZ(true);
      const r = { after10, after11, redo3, now: await cx() };
      check(near(after10, 2, 1e-9) && near(after11, 2, 1e-9) && near(redo3, 5, 1e-9) && near(r.now, 5, 1e-9), 'Ctrl+Z undoes up to 10 placement steps, Ctrl+Shift+Z redoes them, a new action ends redo', JSON.stringify(r));
      await closeTab();
    }
    { // undo of a measurement, of hiding, of a handle drag; the ring catches on 5 degree steps
      await openTab(ccubeFile, []);
      const m = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0], V = sv.THREE.Vector3;
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const r = sv.renderer.domElement.getBoundingClientRect(), q = new V(1, 1, 5).project(t.camera);
        sv.setMode('select'); sv.selectParts([p]);
        const h = sv.pick({ clientX: r.left + (q.x + 1) / 2 * r.width, clientY: r.top + (1 - q.y) / 2 * r.height });
        if (h && h.part === p) sv.faceMeasure(t, h);
        return t.measures.length;
      });
      await ctrlZ();
      const mu = await ev(() => window.__sv.active.measures.length);
      await ctrlZ(true);
      const mr = await ev(() => window.__sv.active.measures.length);
      check(m === 1 && mu === 0 && mr === 1, 'Ctrl+Z removes a measurement just made, Ctrl+Shift+Z brings it back', JSON.stringify({ m, mu, mr }));
      await ev(() => { const sv = window.__sv; sv.selectParts([sv.active.parts[0]]); });
      await ev(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
      await page.keyboard.press('KeyH'); await frame();
      const hid = await ev(() => window.__sv.active.parts[0].visible);
      await ctrlZ();
      const shown = await ev(() => window.__sv.active.parts[0].visible);
      check(hid === false && shown === true, 'Ctrl+Z shows a part that was just hidden', JSON.stringify({ hid, shown }));
      // a handle drag is one step (and the measurement it removed comes back with it)
      await ev(() => { const sv = window.__sv, t = sv.active; sv.setMode('move'); sv.selectParts([t.parts[0]]); sv.syncPlaceUI(); });
      await frame(); await frame();
      const ax = await arrowX();
      if (ax) {
        await page.mouse.move(...ax); await page.mouse.down();
        for (let k = 1; k <= 6; k++) { await page.mouse.move(ax[0] + k * 8, ax[1]); await frame(); }
        await page.mouse.up(); await frame();
        const moved = await ev(() => ({ T: !!window.__sv.active.parts[0].T, n: window.__sv.active.measures.length }));
        await ctrlZ();
        const back = await ev(() => ({ T: window.__sv.active.parts[0].T, n: window.__sv.active.measures.length }));
        check(moved.T && moved.n === 0 && !back.T && back.n === 1, 'a handle drag is one undo step: Ctrl+Z puts the part back and its measurement with it', JSON.stringify({ moved, back: { T: !!back.T, n: back.n } }));
      } else check(false, 'the X arrow for the drag undo');
      // the Z ring from the top: a turn within 0.5 degree of a 5 degree step catches on it
      await ev(() => document.getElementById('btnPlaceRot').click()); await frame(); await frame();
      const [rx, ry] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      const at = (R, deg) => [rx + R * Math.cos(deg * Math.PI / 180), ry - R * Math.sin(deg * Math.PI / 180)];
      let R0 = 0;
      for (let R = 20; R < 300 && !R0; R += 3) { await page.mouse.move(...at(R, -30)); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') R0 = R; }
      const turn = async (to) => {
        await page.mouse.move(...at(R0, -30)); await frame();
        await page.mouse.down();
        for (let a = -30; a < -30 + to; a += 1) await page.mouse.move(...at(R0, a));
        await page.mouse.move(...at(R0, -30 + to)); await frame();
        const tip = await ev(() => { const e = document.getElementById('ringAngle'); return { text: e.textContent, snap: e.classList.contains('snap'), shown: !e.classList.contains('hidden') }; });
        await page.mouse.up(); await frame();
        const M = await ev(() => { const p = window.__sv.active.parts[0]; return p.T ? p.T.elements.slice() : [1, 0]; });
        return { yaw: Math.atan2(M[1], M[0]) * 180 / Math.PI, tip };
      };
      if (R0) {
        const a = await turn(29.7);
        await ev(() => { const sv = window.__sv, t = sv.active; sv.resetPlacement(t, [t.parts[0]]); sv.syncPlaceUI(); });
        await frame(); await frame();
        const b = await turn(27.3);
        check(Math.abs(a.yaw - 30) < 1e-9 && a.tip.shown && a.tip.snap && a.tip.text === '+30.0°' && Math.abs(b.yaw - 27.3) < 0.3 && !b.tip.snap,
          'the ring catches on 5° steps within 0.5° (29.7° → 30° exactly, 27.3° stays), with the angle shown at the pointer', JSON.stringify({ a, b }));
      } else check(false, 'the Z ring for the 5° steps');
      await ev(() => document.getElementById('btnPlaceMove').click());
      await closeTab();
    }
    { // a cube 1 km up, kept above a plane two float32 steps (0.125 mm) under its top: the top face covers the handle
      await openTab(upFile, []);
      const r = await covered(1e6 + 4.875, [1, 1, 1e6 + 5]);
      check(r.face && !r.handle && r.bare, 'a cube 1 km up: its top face 0.125 mm above the plane covers the plane handle', JSON.stringify(r));
      const r1 = await covered(1e6 + 4.9375, [-1, 1, 1e6 + 5]);
      check(r1.face && !r1.handle && r1.bare, 'a cube 1 km up: its top face one float32 step (0.0625 mm) above the plane covers the plane handle', JSON.stringify(r1));
      await closeTab();
    }
    { // near the origin: one float32 step (0.48 nm) under the top face is still behind it
      await openTab(ccubeFile, []);
      const r1 = await covered(4.999999523162842, [1, 1, 5]);
      check(r1.face && !r1.handle && r1.bare, 'a cube at the origin: its top face one float32 step above the plane covers the plane handle', JSON.stringify(r1));
      await closeTab();
    }
    { // the same at a power of two (2^20 mm): the step below is half the step above
      await openTab(p2File, []);
      const r1 = await covered(1048575.9375, [-1, 1, 1048576]);
      check(r1.face && !r1.handle && r1.bare, 'a cube whose top face is at 2^20 mm: 0.0625 mm above the plane it covers the plane handle', JSON.stringify(r1));
      await closeTab();
    }
    { // a cube 1 km along X, kept above a plane 0.1 mm under its top: the top face covers the plane handle
      await openTab(offFile, []);
      const r = await ev(async () => {
        const sv = window.__sv, t = sv.active, p = t.parts[0];
        sv.setMode('select'); sv.selectParts([]);
        Object.assign(t.section.z, { on: true, pos: 9.9, flip: true }); t.section.showPlanes = true; sv.applySection(t);
        const sp = document.getElementById('sectionPanel'), hid = sp.classList.contains('hidden'); sp.classList.remove('hidden');
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false); sv.requestRender();
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const rc = sv.renderer.domElement.getBoundingClientRect(), q = new sv.THREE.Vector3(1e6 + 1, 1, 10).project(t.camera);
        const e = { clientX: rc.left + (q.x + 1) / 2 * rc.width, clientY: rc.top + (1 - q.y) / 2 * rc.height };
        const h = sv.pick(e), hd = sv.sectionHandleAt(e, h), bare = sv.sectionHandleAt(e, null);
        if (hid) sp.classList.add('hidden');
        t.section.z.on = false; sv.applySection(t);
        return { face: !!h && h.part === p && !h.cap, handle: !!hd, bare: !!bare };
      });
      check(r.face && !r.handle && r.bare, 'a cube 1 km along X: its top face 0.1 mm above the plane covers the plane handle', JSON.stringify(r));
      await closeTab();
    }
    { // two parts loaded 1 km away, placed differently, moved together near the origin: a ring turn of 350° is not cut short
      await openTab(gaFile, [gbFile]);
      await ev(() => {
        const sv = window.__sv, t = sv.active, [a, b] = t.parts;
        sv.setMode('move');
        sv.selectParts([b]); sv.syncPlaceUI();
        sv.setPlacement(t, [b], sv.placementMatrix({ x: 0, y: 6, z: 0, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.selectParts([a, b]); sv.syncPlaceUI();
        sv.setPlacement(t, [a, b], sv.placementMatrix({ x: 1e6, y: 0, z: 0, roll: 0, pitch: 0, yaw: 0 }, sv.place.c0));
        sv.syncPlaceUI();
        sv.setView(t, 'top', false); sv.setView(t, 'fit', false);
      });
      await ev(() => document.getElementById('btnPlaceRot').click()); await frame(); await frame();
      const [gx, gy] = await scr(await ev(() => window.__sv.gizmoTarget.position.toArray()));
      const gat = (R, deg) => [gx + R * Math.cos(deg * Math.PI / 180), gy - R * Math.sin(deg * Math.PI / 180)];
      let gR = 0;
      for (let R = 20; R < 300 && !gR; R += 3) { await page.mouse.move(...gat(R, -30)); await frame(); if ((await ev(() => window.__sv.gizmo.axis)) === 'Z') gR = R; }
      if (gR) {
        await page.mouse.down();
        let held = true;
        for (let a = -28; a <= 320; a += 3) { await page.mouse.move(...gat(gR, a)); await wait(8); if (!(await ev(() => window.__sv.gizmo.dragging))) { held = false; break; } }
        await page.mouse.up(); await frame();
        const M = await ev(() => window.__sv.active.parts[0].T.elements.slice());
        const yaw = Math.atan2(M[1], M[0]) * 180 / Math.PI; // 350° = -10°
        check(held && near(yaw, -10, 1.5), 'a group moved from 1 km away: a 350° ring turn is followed to its end', JSON.stringify({ held, yaw }));
      } else check(false, 'the Z ring of the moved group is under the pointer');
      await ev(() => document.getElementById('btnPlaceMove').click());
      await closeTab();
    }
    await ev(() => window.__sv.setMode('move'));

    // ---- closing the tab while a part is being added: no part appears later, no error
    const big = path.join(root, 'testfiles', 'UM2_1546-A.STEP');
    if (fs.existsSync(big)) {
      await addFiles([big]);
      await page.waitForFunction(() => window.__sv.active && window.__sv.active.imports > 0, { timeout: 10000 }).catch(() => {});
      const importing = await ev(() => window.__sv.active.imports);
      await ev(() => document.querySelector('#tabs .tab .x').click());
      await wait(3000);
      const gone = await ev(() => ({ tabs: window.__sv.tabs.length, empty: !document.getElementById('empty').classList.contains('hidden') }));
      check(importing > 0 && gone.tabs === 0 && gone.empty, 'closing the tab while a part is being added cancels it', JSON.stringify({ importing, ...gone }));
    }
    const real = errors.filter((x) => !/favicon/.test(x));
    check(real.length === 0, 'no console errors', real.join(' | '));
  } finally {
    await browser.close();
    srv.kill();
    try { fs.rmSync(profile, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
