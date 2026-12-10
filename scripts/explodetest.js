// Exploded view (분해도): the plan maths (app/explode.js) in Node, then the viewer in headless Edge against the
// local server: steps, pose by matrices only, edges, picking, camera fit, locks, undo, playback, MCP commands.
// usage: node scripts/explodetest.js      Exit code 1 on any failed check.
'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const puppeteer = require('puppeteer-core');
const X = require('../app/explode.js');

const root = path.join(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 48400 + Math.floor(Math.random() * 50);
const fails = [];
const check = (cond, msg, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${extra ? '  ' + extra : ''}`); if (!cond) fails.push(msg); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
const throws = (f) => { try { f(); return false; } catch { return true; } };

// ---------------------------------------------------------------- the plan maths
{
  check(X.direction('+Z').join() === '0,0,1' && X.direction([0, 3, 4]).map((v) => v.toFixed(3)).join() === '0.000,0.600,0.800', 'direction: axis names and normalized vectors');
  check(throws(() => X.direction([0, 0, 0])) && throws(() => X.direction('up')) && throws(() => X.direction([1, NaN, 0])), 'direction: zero, unknown and NaN are refused');
  check(X.axisName([0, 0, -1]) === '-z' && X.axisName([0.6, 0.8, 0]) === null, 'axisName');
  const plan = X.checkPlan([{ parts: [1, 2, 2], dir: '+z', dist: 10 }, { parts: [3], dir: '+x', dist: 20, dur: 2 }, { parts: [1], dir: '+x', dist: 5, start: 0.5, dur: 1 }]);
  check(plan[0].parts.join() === '1,2' && plan[0].start === 0 && plan[0].dur === 1 && plan[1].start === 1 && plan[2].start === 0.5,
    'checkPlan: repeats dropped, a step without start begins when the ones before end, duration 1 s by default', JSON.stringify(plan.map((s) => [s.start, s.dur])));
  check(X.duration(plan) === 3, 'duration = last end');
  check(X.offsets(plan, 0).get(1).every((v) => v === 0), 'nothing has moved at t = 0');
  const o = X.offsets(plan, 3);
  check(near(o.get(1)[2], 10) && near(o.get(1)[0], 5) && near(o.get(3)[0], 20), 'at the end every step has gone all the way; a part in two steps moves by their sum', JSON.stringify([...o]));
  check(near(X.offsets(plan, 0.5).get(2)[2], 5), 'half way through a step: half its distance (eased in and out, symmetric)');
  const a = X.offsets(plan, 1.7).get(1), b = (X.offsets(plan, 2.9), X.offsets(plan, 0.2), X.offsets(plan, 1.7).get(1));
  check(a.every((v, i) => v === b[i]), 'the pose depends on the time only (seeking back and forth gives the same)');
  check(throws(() => X.checkPlan([{ parts: [1], dir: '+y', dist: 7, start: 1, dur: 0 }])) && !throws(() => X.checkPlan([{ parts: [1], dir: '+y', dist: 7, dur: X.MIN_S }])),
    'a step takes time (no duration is refused: it would never be done at the end)');
  check(throws(() => X.checkPlan([{ parts: [], dir: '+z', dist: 1 }])) && throws(() => X.checkPlan([{ parts: [1], dir: '+z', dist: NaN }]))
    && throws(() => X.checkPlan([{ parts: [1], dir: '+z', dist: 1, start: -1 }])) && throws(() => X.checkPlan([{ parts: [1], dir: '+z', dist: 1, dur: -2 }])),
  'invalid steps are refused (no parts, no number, negative start or duration)');
  const v = X.checkStep({ parts: [1], dir: [2, 0, 0], dist: 1 });
  check(v.vec.join() === '2,0,0' && v.dir.join() === '1,0,0', 'a step keeps the vector as given (vec) and its unit direction (dir)');
}

(async () => {
  const srv = spawn(process.execPath, [path.join(root, 'server.js'), `--port=${PORT}`],
    { env: { ...process.env, STEPVIEWER_NO_BROWSER: '1', STEPVIEWER_KEEPALIVE: '1', STEPVIEWER_PARENT_PID: String(process.pid) }, stdio: 'pipe' });
  await wait(600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-explode-prof-'));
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

    // base plate, a "board" sub-assembly of three chips on it (two with the same name), a cap on top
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
      sv.loadResult('asm', {
        tree: { name: 'asm', meshes: [], children: [
          { name: 'base', meshes: [0], children: [] },
          { name: 'board', meshes: [], children: [{ name: 'chip', meshes: [1], children: [] }, { name: 'chip', meshes: [2], children: [] }, { name: 'led', meshes: [3], children: [] }] },
          { name: 'cap', meshes: [4], children: [] }] },
        meshes: [box(0, 0, 0, 100, 100, 10, [0.7, 0.7, 0.7]), box(10, 10, 10, 30, 30, 12, [0.2, 0.6, 0.2]), box(40, 10, 10, 60, 30, 12, [0.2, 0.6, 0.2]),
          box(70, 10, 10, 80, 20, 12, [0.9, 0.2, 0.2]), box(30, 40, 12, 70, 80, 20, [0.3, 0.5, 0.9])] });
    });
    await frame();
    const snap0 = await ev(() => window.__sv.active.parts.map((p) => Array.from(p.mesh.geometry.getAttribute('position').array).join(',')));

    // ---- the model tree: Shift+click selects the rows between the last one clicked and this one
    {
      const row = (name, k = 0) => page.evaluateHandle((n, i) => [...document.querySelectorAll('#tree .tnode')].filter((r) => r.querySelector('.tname').textContent === n)[i], name, k);
      const click = async (name, k = 0, mods = [], sel = '.tname') => {
        for (const m of mods) await page.keyboard.down(m);
        await (await row(name, k)).asElement().$(sel).then((e) => e.click());
        for (const m of mods.reverse()) await page.keyboard.up(m);
      };
      const selNames = () => ev(() => { const t = window.__sv.active; return t.parts.filter((p) => t.selection.has(p)).map((p) => p.name).join(); });
      await ev(() => window.__sv.selectParts([]));
      await click('base');
      await click('cap', 0, ['Shift']);
      check(await selNames() === 'base,chip,chip,led,cap' && await ev(() => window.getSelection().toString() === ''),
        'tree: Shift+click selects every row from the last one clicked (a closed assembly row brings all its parts), without selecting text', await selNames());
      await click('board', 0, [], '.tw'); // open it
      await click('base');
      await click('chip', 0, ['Shift']);
      check(await selNames() === 'base,chip', 'tree: an open assembly row inside the range brings only its rows that are in it', await selNames());
      await click('cap', 0, ['Control']);
      await click('led', 0, ['Control', 'Shift']);
      check(await selNames() === 'base,chip,led,cap', 'tree: Ctrl+click adds and moves the start; Ctrl+Shift+click adds the range to the selection', await selNames());
      await click('led', 0, ['Control', 'Shift']);
      check(await selNames() === 'base,chip,led,cap', 'tree: Ctrl+Shift+click on a selected row keeps it (a range is never taken out)', await selNames());
      await click('chip', 1, ['Shift']);
      check(await selNames() === 'chip,led,cap', 'tree: Shift+click (the start where it was) replaces the selection with the range', await selNames());
      await ev(() => { const f = document.getElementById('treeFilter'); f.value = 'chip'; f.dispatchEvent(new Event('input')); });
      await click('chip', 0, ['Shift']); // the start (cap) is not shown: an ordinary click
      check(await selNames() === 'chip', 'tree: when the last row clicked is not shown (filtered out), Shift+click selects only this row', await selNames());
      await page.focus('#treeFilter');
      await click('chip', 1, ['Shift']);
      check(await selNames() === 'chip,chip', 'tree: a range in the filtered list', await selNames());
      check(await ev(() => document.activeElement !== document.getElementById('treeFilter')), 'tree: Shift+click takes the focus off the filter (the keys go to the shortcuts again)');
      await ev(() => { const f = document.getElementById('treeFilter'); f.value = ''; f.dispatchEvent(new Event('input')); window.__sv.selectParts([]); });
      // a part clicked in the view (in Move mode too: a click that does not drag) is where the range starts
      await click('base');
      await ev(() => { window.__sv.setView(window.__sv.active, 'top', false); window.__sv.setMode('move'); window.__sv.selectParts([]); });
      await frame();
      const capAt = await ev(() => { const sv = window.__sv, t = sv.active, p = t.parts.find((q) => q.name === 'cap'), r = sv.renderer.domElement.getBoundingClientRect();
        const v = p.box.getCenter(new sv.THREE.Vector3()).setZ(p.box.max.z).project(t.camera); return [r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height]; });
      await page.mouse.click(capAt[0], capAt[1]);
      const picked = await selNames();
      await click('led', 0, ['Shift']);
      check(picked === 'cap' && await selNames() === 'led,cap', 'tree: a part clicked in the view in Move mode starts the Shift+click range', `${picked} / ${await selNames()}`);
      await ev(() => { window.__sv.setMode('select'); window.__sv.selectParts([]); window.__sv.setView(window.__sv.active, 'iso', false); });
    }

    // ---- the panel and adding a step from the selection
    await page.keyboard.press('b');
    check(await ev(() => !document.getElementById('explodePanel').classList.contains('hidden')), 'B opens the exploded-view panel');
    check(await ev(() => window.__sv.explode.add(window.__sv.active) === null && window.__sv.explode.state(window.__sv.active).steps.length === 0), 'adding a step needs a selection');
    const step1 = await ev(() => {
      const sv = window.__sv, t = sv.active;
      const board = t.rootNode.children[0].children.find((n) => n.name === 'board') || t.nodes.find((n) => n.name === 'board');
      sv.selectParts(board.partList);
      const s = sv.explode.add(t);
      return { parts: s.parts.length, name: s.name, dir: s.dir, dist: s.dist, start: s.start, dur: s.dur, t: t.explode.t, exploded: t.explode.exploded };
    });
    check(step1.parts === 3 && step1.name === 'board' && step1.dir.join() === '0,0,1' && step1.start === 0 && step1.dur === 1,
      'a step from a selected sub-assembly: its 3 parts, named after the tree node, +Z, 0 s, 1 s', JSON.stringify(step1));
    check(step1.exploded && step1.t === 1 && step1.dist > 2, 'after adding, the plan is shown at its end (exploded)', `dist ${step1.dist}`);
    await frame();
    const pose = await ev(() => {
      const t = window.__sv.active, chip = t.parts[1], base = t.parts[0];
      const e = chip.mesh.matrixWorld.elements;
      const edges = t.edgeObjs.map((o) => ({ steps: o.userData.exSteps, z: o.matrixWorld.elements[14] }));
      return { z: e[14], baseZ: base.mesh.matrixWorld.elements[14], T: t.parts.map((p) => !!p.T), boxZ: chip.box.max.z, edges };
    });
    check(near(pose.z, step1.dist) && pose.baseZ === 0, 'moved parts are drawn moved by their matrix, others stay', `chip z ${pose.z}`);
    check(pose.T.every((x) => !x) && pose.boxZ === 12, 'placements and boxes stay as assembled (only a view)');
    const snap1 = await ev(() => window.__sv.active.parts.map((p) => Array.from(p.mesh.geometry.getAttribute('position').array).join(',')));
    check(snap1.every((s, i) => s === snap0[i]), 'the geometry buffers are not touched');
    check(pose.edges.some((e) => e.steps && near(e.z, step1.dist)) && pose.edges.some((e) => !e.steps && e.z === 0), 'CAD edges of the moved parts follow them (their own draw call), the others stay', JSON.stringify(pose.edges));

    // ---- picking, fit, measurements and locks while exploded
    const pickAt = (pt) => ev((pt) => {
      const sv = window.__sv, T = sv.THREE, t = sv.active;
      const cam = sv.viewCam(t), r = sv.renderer.domElement.getBoundingClientRect();
      const v = new T.Vector3(...pt).project(cam);
      const h = sv.pick({ clientX: r.left + ((v.x + 1) / 2) * r.width, clientY: r.top + ((1 - v.y) / 2) * r.height });
      return h ? h.part.id : null;
    }, pt);
    await ev(() => window.__sv.setView(window.__sv.active, 'iso', false));
    await frame();
    const dz = step1.dist;
    check(await pickAt([20, 20, 12 + dz]) === 1, 'a click on an exploded part where it is drawn picks it');
    const inView = await ev(() => {
      const sv = window.__sv, T = sv.THREE, t = sv.active, cam = sv.viewCam(t);
      let ok = true;
      for (const p of t.parts) {
        const b = sv.explode.visibleBox(t, [p]);
        for (let i = 0; i < 8; i++) {
          const v = new T.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).project(cam);
          if (Math.abs(v.x) > 1.0001 || Math.abs(v.y) > 1.0001 || v.z < -1 || v.z > 1) ok = false;
        }
      }
      return { ok, top: sv.explode.visibleBox(t, t.parts).max.z };
    });
    check(inView.ok && near(inView.top, 12 + dz), 'fitting the view takes the exploded parts where they are (all inside the view and its clip range)', JSON.stringify(inView));
    for (const m of ['distance', 'move', 'face']) await ev((m) => window.__sv.setMode(m), m);
    check(await ev(() => window.__sv.mode) === 'select', 'measuring and moving tools stay off while exploded');
    const secErr = await ev(() => window.__sv.runCommand('section', { axis: 'z', position_mm: 5 }).then(() => null, (e) => e.message));
    check(!!secErr && await ev(() => window.__sv.active.clipPlanes.length === 0), 'a section cannot be turned on while exploded', secErr);
    check(await ev(() => document.getElementById('btnAddPart').disabled), 'adding parts is off while exploded');

    // ---- back to assembled: measurements come back, tools work
    await ev(() => window.__sv.explode.setTime(window.__sv.active, 0));
    const asm = await ev(() => { const t = window.__sv.active; return { ex: t.explode.exploded, z: t.parts[1].mesh.matrixWorld.elements[14], edges: t.edgeObjs.map((o) => [o.userData.exSteps, o.matrixWorld.elements[14], o.matrix.elements[14]]) }; });
    check(!asm.ex && asm.z === 0 && asm.edges.every((e) => e[1] === 0), '⏮: everything is back in its place (meshes and edges)', JSON.stringify(asm));
    check(await pickAt([20, 20, 12]) === 1, 'picking the assembled part again');
    const meas = await ev(() => {
      const sv = window.__sv, t = sv.active, base = t.parts[0];
      const f = [...Array(base.faceFirst.length).keys()].find((k) => sv.faceData(base, k).normal.z > 0.99);
      sv.faceMeasure(t, { part: base, tri: base.faceFirst[f], point: new sv.THREE.Vector3(5, 5, 10), normal: new sv.THREE.Vector3(0, 0, 1) });
      return t.measures.length;
    });
    await ev(() => window.__sv.explode.setTime(window.__sv.active, 1));
    const hid = await ev(() => window.__sv.active.measures.every((m) => !m.group.visible));
    await ev(() => window.__sv.explode.setTime(window.__sv.active, 0));
    const back = await ev(() => window.__sv.active.measures.every((m) => m.group.visible));
    check(meas === 1 && hid && back, 'measurements are hidden while exploded and shown again when assembled');

    // ---- seeking is exact
    const at = (t) => ev((t) => { const sv = window.__sv; sv.explode.setTime(sv.active, t); return sv.active.parts.map((p) => p.mesh.matrixWorld.elements.join(',')).join('|'); }, t);
    const m1 = await at(0.37); await at(1); await at(0.1); const m2 = await at(0.37);
    check(m1 === m2, 'seeking to the same time gives exactly the same pose');

    // ---- editing in the panel, undo / redo
    await ev(() => window.__sv.explode.setTime(window.__sv.active, 0));
    const typed = await ev(() => {
      const inp = document.querySelector('#exList .exrow [data-k="dist"]');
      inp.value = '50'; inp.dispatchEvent(new Event('change', { bubbles: true }));
      const sel = document.querySelector('#exList .exrow .exdir');
      sel.value = '-x'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      const s = window.__sv.active.explode.steps[0];
      return { dist: s.dist, dir: s.dir };
    });
    check(typed.dist === 50 && typed.dir.join() === '-1,0,0', 'distance and direction edited in the panel', JSON.stringify(typed));
    const bad = await ev(() => {
      const inp = document.querySelector('#exList .exrow [data-k="dur"]');
      inp.value = '-3'; inp.dispatchEvent(new Event('change', { bubbles: true }));
      return window.__sv.active.explode.steps[0].dur;
    });
    check(bad === 1, 'an invalid value (negative duration) is refused');
    await ev(() => window.__sv.undo());
    const u1 = await ev(() => window.__sv.active.explode.steps[0].dir.join());
    await ev(() => window.__sv.undo());
    const u2 = await ev(() => window.__sv.active.explode.steps[0].dist);
    await ev(() => window.__sv.redo());
    const r1 = await ev(() => window.__sv.active.explode.steps[0].dist);
    check(u1 === '0,0,1' && u2 === step1.dist && r1 === 50, 'undo / redo take back and redo plan edits', JSON.stringify([u1, u2, r1]));
    // back to before the step was added (the measurement made meanwhile is an undo step of its own)
    const undos = await ev(() => { let n = 0; while (window.__sv.active.explode.steps.length && n < 6) { window.__sv.undo(); n++; } return n; });
    check(await ev(() => window.__sv.active.explode.steps.length === 0 && !window.__sv.active.explode.exploded), 'undoing the added step removes it (and the model is assembled)', `${undos} undos`);
    await ev(() => window.__sv.redo());
    check(await ev(() => window.__sv.active.explode.steps.length === 1), 'redo brings the step back');
    await ev(() => { for (let i = 0; i < 6; i++) window.__sv.redo(); });

    // ---- the panel with real input: a vector typed in any order, a button pressed right after typing
    const typeInto = async (k, val) => {
      await page.click(`#exList .exrow [data-k="${k}"]`);
      await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
      await page.keyboard.type(String(val));
      await page.keyboard.press('Tab'); // leaves the box: its change
    };
    const dirNow = () => ev(() => window.__sv.active.explode.steps[0].dir.map((x) => +x.toFixed(6)).join());
    await page.select('#exList .exrow .exdir', 'custom');
    await typeInto('dx', 1); await typeInto('dy', 1); await typeInto('dz', 0);
    const d1 = await dirNow();
    await page.select('#exList .exrow .exdir', '+z');
    await page.select('#exList .exrow .exdir', 'custom');
    await typeInto('dz', 0); await typeInto('dy', 1); await typeInto('dx', 1); // passes through a vector of no length
    const d2 = await dirNow();
    const shown = await ev(() => ['dx', 'dy', 'dz'].map((k) => document.querySelector(`#exList .exrow [data-k="${k}"]`).value).join() + '|' + document.querySelector('#exList .exrow .exdir').value);
    check(d1 === '0.707107,0.707107,0' && d2 === d1 && shown === '1,1,0|custom', 'a custom vector typed in any order is taken as typed (normalized once), and shown as typed', `${d1} / ${d2} / ${shown}`);
    // a value being typed (not yet taken) does not survive a plan change from elsewhere (undo, automation)
    await typeInto('dx', 2);
    await page.click('#exList .exrow [data-k="dx"]');
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
    await page.keyboard.type('9');
    await ev(() => window.__sv.undo()); // the box keeps the focus
    await page.keyboard.press('Tab');
    const draft = await ev(() => ({ vec: window.__sv.active.explode.steps[0].vec.join(), dx: document.querySelector('#exList .exrow [data-k="dx"]').value }));
    check(draft.vec === '1,1,0' && draft.dx === '1', 'a value typed against a plan that changed meanwhile (undo) is dropped, not applied over it', JSON.stringify(draft));
    // what the panel shows is never read back: a direction of small numbers keeps its other components when one is typed
    const dirAfterZ = async (vec, z) => {
      await ev((vec) => window.__sv.runCommand('explode_set', { steps: [{ parts: [4], direction: vec, distance_mm: 20 }], show: 'assembled' }), vec);
      await typeInto('dz', z);
      return ev(() => window.__sv.active.explode.steps[0].dir.map((x) => +x.toFixed(6)).join());
    };
    const small = await dirAfterZ([0.0004, 0.0004, 0], 0.0004), big = await dirAfterZ([4, 4, 0], 4);
    check(small === '0.57735,0.57735,0.57735' && big === small, 'a small direction vector (from automation) edited in the panel keeps its direction', `${small} / ${big}`);
    await page.click('#exList .exrow [data-k="dist"]');
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
    await page.keyboard.type('21');
    await page.click('#exList .exrow [data-act="del"]'); // the change of the box comes first, then this click
    const afterDel = await ev(() => window.__sv.active.explode.steps.length);
    await ev(() => window.__sv.undo());
    const restored = await ev(() => window.__sv.active.explode.steps.map((s) => s.dist));
    check(afterDel === 0 && restored.join() === '21', 'a row button pressed right after typing a value works (the value is taken first)', JSON.stringify([afterDel, restored]));
    const zeroDur = await ev(() => window.__sv.runCommand('explode_set', { steps: [{ parts: [0], distance_mm: 5, duration_s: 0 }] }).then(() => null, (e) => e.message));
    check(!!zeroDur && await ev(() => window.__sv.active.explode.steps.length === 1), 'set_explode_plan refuses a step of no duration (and changes nothing)', zeroDur);

    // ---- a tool picked in another tab does not work on an exploded one
    await ev(() => window.__sv.explode.setTime(window.__sv.active, 1));
    await ev(() => window.__sv.loadResult('B', { tree: { name: 'B', meshes: [0], children: [] }, meshes: [{
      name: 'b', position: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]), index: new Uint16Array([0, 1, 2]), edges: new Float32Array(0), faceFirst: new Int32Array([0]), faceLast: new Int32Array([0]) }] }));
    for (const m of ['pickplane', 'distance', 'move']) {
      const got = await ev((m) => {
        const sv = window.__sv;
        sv.runCommand('tab', { tab: 'B', action: 'activate' });
        if (m === 'move') sv.selectParts(sv.active.parts);
        sv.setMode(m);
        const there = sv.mode;
        sv.runCommand('tab', { tab: 'asm', action: 'activate' });
        return { there, here: sv.mode, ex: sv.active.explode.exploded, gizmo: !!sv.gizmo.object, panel: !document.getElementById('placePanel').classList.contains('hidden') };
      }, m);
      check(got.there === m && got.here === 'select' && got.ex && !got.gizmo && !got.panel, `the ${m} tool from another tab is turned off on the exploded tab`, JSON.stringify(got));
    }
    await ev(() => { const sv = window.__sv; sv.runCommand('tab', { tab: 'B', action: 'close' }); sv.explode.setTime(sv.active, 0); });

    // ---- a section on: the plan stays assembled
    await ev(() => window.__sv.runCommand('section', { axis: 'z', position_mm: 5 }));
    const blocked = await ev(() => { const t = window.__sv.active; const ok = window.__sv.explode.setTime(t, 1); return { ok, t: t.explode.t, ex: t.explode.exploded }; });
    check(!blocked.ok && blocked.t === 0 && !blocked.ex, 'with a section on, the model cannot be exploded', JSON.stringify(blocked));
    await ev(() => window.__sv.runCommand('section', { axis: 'off' }));

    // ---- playback (and pausing when the tab changes)
    await ev(() => { const sv = window.__sv; sv.explode.setTime(sv.active, 0); sv.explode.play(sv.active); });
    await wait(1600);
    const played = await ev(() => { const e = window.__sv.active.explode; return { t: e.t, playing: e.playing, ex: e.exploded }; });
    check(played.t === 1 && played.playing === 0 && played.ex, '▶ plays to the end and stops', JSON.stringify(played));
    await ev(() => { const sv = window.__sv; sv.explode.play(sv.active); }); // at the end: from the start again
    await wait(150);
    const restarted = await ev(() => { const e = window.__sv.active.explode; return { t: e.t, playing: e.playing }; });
    check(restarted.playing === 1 && restarted.t > 0 && restarted.t < 1, '▶ at the end plays from the start', JSON.stringify(restarted));
    await ev(() => window.__sv.loadResult('other', { tree: { name: 'other', meshes: [0], children: [] }, meshes: [window.__sv.active.parts[0] && {
      name: 'x', position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), index: new Uint16Array([0, 1, 2]), edges: new Float32Array(0), faceFirst: new Int32Array([0]), faceLast: new Int32Array([0]) }] }));
    const paused = await ev(() => window.__sv.tabs[0].explode.playing);
    check(paused === 0, 'switching tabs pauses the playback');
    await ev(() => { const sv = window.__sv; sv.runCommand('tab', { tab: 'other', action: 'close' }); });

    // ---- MCP commands
    const tree = await ev(() => window.__sv.runCommand('tree', { tab: 'asm' }));
    const boardNode = tree.nodes.find((n) => n.name === 'board');
    const capNode = tree.nodes.find((n) => n.name === 'cap'), chips = tree.nodes.filter((n) => n.name === 'chip');
    check(!!boardNode && boardNode.parts === 3 && boardNode.children === 3 && capNode && Number.isInteger(capNode.part_id) && chips.length === 2 && chips[0].id !== chips[1].id
      && tree.nodes.every((n) => typeof n.id === 'number'), 'get_tree: assemblies with part counts, single parts with their part id (same names, own ids)', JSON.stringify(tree.nodes));
    const shallow = await ev(() => window.__sv.runCommand('tree', { tab: 'asm', max_depth: 1 }));
    check(shallow.nodes.find((n) => n.name === 'board').collapsed === true && !shallow.nodes.some((n) => n.name === 'chip'), 'get_tree max_depth: deeper nodes are left out and marked');
    const model = await ev(() => window.__sv.runCommand('model', { tab: 'asm' }));
    const capId = model.parts.find((p) => p.name === 'cap').id;
    check(model.parts.every((p) => Number.isInteger(p.id)) && new Set(model.parts.map((p) => p.id)).size === model.parts.length, 'get_model: every part has its own id (names repeat)');
    const before = await ev(() => JSON.stringify(window.__sv.runCommand && window.__sv.active.explode.steps.map((s) => s.dist)));
    const badSet = await ev(() => window.__sv.runCommand('explode_set', { steps: [{ nodes: [99999], distance_mm: 5 }] }).then(() => null, (e) => e.message));
    const after = await ev(() => JSON.stringify(window.__sv.active.explode.steps.map((s) => s.dist)));
    check(!!badSet && before === after, 'set_explode_plan with an unknown id changes nothing', badSet);
    const set = await ev((a) => window.__sv.runCommand('explode_set', a), { steps: [{ nodes: [boardNode.id], axis: '+z', distance_mm: 30 }, { parts: [capId], direction: [0, 0, 2], distance_mm: 60, duration_s: 2 }] });
    check(set.steps.length === 2 && set.exploded && set.time_s === 3 && set.duration_s === 3 && set.steps[1].start_s === 1 && set.steps[1].axis === '+z' && set.steps[0].part_count === 3,
      'set_explode_plan: nodes and part ids, axis or vector, sequential start, shown exploded', JSON.stringify(set));
    const capZ = await ev(() => window.__sv.active.parts.find((p) => p.name === 'cap').mesh.matrixWorld.elements[14]);
    check(near(capZ, 60), 'the cap is drawn 60 mm up at the end');
    const mid = await ev(() => window.__sv.runCommand('explode_time', { time_s: 0.5 }));
    const startS = await ev(() => window.__sv.runCommand('explode_time', { at: 'start' }));
    check(mid.time_s === 0.5 && mid.exploded && !startS.exploded && startS.time_s === 0, 'set_explode_time: a time, or the start');
    const gm = await ev(() => window.__sv.runCommand('explode_time', { at: 'end' }).then(() => window.__sv.runCommand('model', { filter: 'cap' })));
    check(near(gm.parts[0].box_mm.min[2], 72) && near(gm.parts[0].box_mm.max[2], 80), 'get_model reports where an exploded part is shown', JSON.stringify(gm.parts[0].box_mm));
    const both = await ev(() => window.__sv.runCommand('explode_time', { time_s: 1, at: 'end' }).then(() => null, (e) => e.message));
    check(!!both, 'set_explode_time needs exactly one of time_s and at');
    const cleared = await ev(() => window.__sv.runCommand('explode_set', { steps: [] }));
    check(cleared.steps.length === 0 && !cleared.exploded && await ev(() => window.__sv.active.parts.every((p) => p.mesh.matrixWorld.elements[14] === 0)), 'an empty plan puts everything back');

    // ---- orthographic view: an exploded part far up is drawn and picked (clip range follows it)
    await ev((a) => window.__sv.runCommand('explode_set', a), { steps: [{ parts: [capId], axis: '+z', distance_mm: 400 }] });
    await page.keyboard.press('p');
    await ev(() => window.__sv.setView(window.__sv.active, 'iso', false));
    await frame();
    check(await ev(() => window.__sv.active.isOrtho) && await pickAt([50, 60, 20 + 400]) === 4, 'orthographic: the exploded part is in the clip range and picked');
    await page.keyboard.press('p');

    // ---- closing an exploded tab
    await ev(() => window.__sv.runCommand('tab', { tab: 'asm', action: 'close' }));
    check(await ev(() => window.__sv.tabs.length === 0), 'an exploded tab closes');
    await frame();
    check(!errors.length, 'no console errors', errors.join(' | '));
  } catch (e) {
    console.error(e);
    fails.push('exception: ' + e.message);
  } finally {
    await browser.close();
    srv.kill();
  }
  console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
  process.exit(fails.length ? 1 : 0);
})();
