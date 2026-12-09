// Exploded-view collision checks (간섭 검사): the geometry (app/collide.mjs) in Node on made-up shapes, then the viewer
// in headless Edge (panel warnings, direction suggestions, MCP commands).
// usage: node scripts/collidetest.js      Exit code 1 on any failed check.
'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const X = require('../app/explode.js');

const fails = [];
const check = (cond, msg, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${extra ? '  ' + extra : ''}`); if (!cond) fails.push(msg); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

async function geometry() {
  const THREE = await import('three');
  const C = await import(path.join(__dirname, '..', 'app', 'collide.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'));
  const box = (x0, y0, z0, x1, y1, z1) => new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0).translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  /** a cylinder along z: radius r, from z0 to z1, n sides, axis at (x, y) */
  const cyl = (r, z0, z1, n, x = 0, y = 0) => new THREE.CylinderGeometry(r, r, z1 - z0, n).rotateX(Math.PI / 2).translate(x, y, (z0 + z1) / 2);
  /** a washer (plate with a round hole) along z: hole radius rin, outer radius R, n sides, from z0 to z1 */
  const washer = (rin, R, z0, z1, n) => {
    const P = [], N = [], I = [];
    const quad = (a, b, c, d, na, nb, nc, nd) => { const o = P.length / 3; for (const [p, q] of [[a, na], [b, nb], [c, nc], [d, nd]]) { P.push(...p); N.push(...q); } I.push(o, o + 1, o + 2, o, o + 2, o + 3); };
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * 2 * Math.PI, a1 = ((i + 1) / n) * 2 * Math.PI, c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      const pi = (c, s, z) => [rin * c, rin * s, z], po = (c, s, z) => [R * c, R * s, z];
      const up = [0, 0, 1], dn = [0, 0, -1];
      quad(pi(c0, s0, z1), po(c0, s0, z1), po(c1, s1, z1), pi(c1, s1, z1), up, up, up, up); // top (ccw seen from +z)
      quad(pi(c0, s0, z0), pi(c1, s1, z0), po(c1, s1, z0), po(c0, s0, z0), dn, dn, dn, dn); // bottom
      quad(po(c0, s0, z0), po(c1, s1, z0), po(c1, s1, z1), po(c0, s0, z1), [c0, s0, 0], [c1, s1, 0], [c1, s1, 0], [c0, s0, 0]); // outside
      quad(pi(c0, s0, z0), pi(c0, s0, z1), pi(c1, s1, z1), pi(c1, s1, z0), [-c0, -s0, 0], [-c0, -s0, 0], [-c1, -s1, 0], [-c1, -s1, 0]); // the hole
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
    g.setIndex(I);
    return g;
  };
  const body = (k, g) => C.makeBody(k, g);
  const opt = { gap: 0.01, lateral: 0.1 };
  /** A moved straight along dir by up to dist: null or the travel at the first collision */
  const go = async (A, B, dir, dist) => {
    const d = X.direction(dir);
    const r = await C.walkPath(A, B, { ts: [0, dist], at: (s) => [d[0] * s, d[1] * s, d[2] * s] }, opt);
    return r && r.kind === 'collision' ? r.t : r ? 'unchecked' : null;
  };

  // outward normals: every face of a box points away from its center
  {
    const g = box(0, 0, 0, 2, 3, 4), n = C.triNormals(g), P = g.getAttribute('position').array, I = g.getIndex().array;
    let ok = true;
    for (let t = 0; t < I.length / 3; t++) { const i = I[t * 3]; const d = (P[i * 3] - 1) * n[t * 3] + (P[i * 3 + 1] - 1.5) * n[t * 3 + 1] + (P[i * 3 + 2] - 2) * n[t * 3 + 2]; if (!(d > 0)) ok = false; }
    check(ok, 'triangle normals point out of the part');
  }
  const table = body('table', box(-50, -50, -10, 50, 50, 0));
  const blk = body('block', box(-5, -5, 0, 5, 5, 10)); // sits on the table
  check(await go(blk, table, '+z', 30) === null, 'a part sitting on another lifts off it freely');
  check(await go(blk, table, '+x', 30) === null && await go(blk, table, '-y', 30) === null, 'a part slides along the plate it sits on');
  const down = await go(blk, table, '-z', 30);
  check(down !== null && down < 0.2, 'a part pushed into the plate it sits on collides at once', String(down));
  const lip = body('lip', box(3, -5, 10, 20, 5, 12)); // overhangs the block's top by 2 mm, touching it
  const lipUp = await go(blk, lip, '+z', 30);
  check(lipUp !== null && lipUp < 0.2, 'a ledge resting on top of the part blocks lifting it', String(lipUp));
  const lipGap = body('lip2', box(3, -5, 13, 20, 5, 15)); // 3 mm above the block
  const g3 = await go(blk, lipGap, '+z', 30);
  check(g3 !== null && near(g3, 3, 0.2), 'a ledge 3 mm above: the collision is found 3 mm up', String(g3));
  const ledge = body('ledge', box(5, -5, 10, 20, 5, 12)); // beside the block, its underside flush with the block's top
  check(await go(blk, ledge, '+z', 30) === null, 'a ledge beside the part (touching only at an edge) does not block lifting it');
  const wall = body('wall', box(5, -5, 0, 7, 5, 10)); // touching the block's side
  check(await go(blk, wall, '+z', 30) === null && await go(blk, wall, '-x', 30) === null, 'a wall at the side: lifting and moving away are free');
  const w = await go(blk, wall, '+x', 30);
  check(w !== null && w < 0.2, 'moving into the wall at its side collides', String(w));
  const thin = body('foil', box(-20, -20, 20, 20, 20, 20.05)); // 0.05 mm thick, 10 mm above the block
  const tf = await go(blk, thin, '+z', 30);
  check(tf !== null && near(tf, 10, 0.2), 'a 0.05 mm foil 10 mm above is not skipped (collision at 10 mm)', String(tf));
  // crossing bars: they only meet edge against edge where they cross
  const barA = body('barA', box(-20, -1, 5, 20, 1, 7)), barB = body('barB', box(-1, -20, 0, 1, 20, 2));
  const bx = await go(barA, barB, '-z', 10);
  check(bx !== null && near(bx, 3, 0.2), 'bars crossing at right angles collide where they cross', String(bx));
  // pin and hole of the same size, different tessellations: line to line, it passes
  const plate = body('plate', washer(5, 15, 0, 4, 32));
  const pin = body('pin', cyl(5, -12, -1, 24)); // below the plate, on the hole's axis
  check(await go(pin, plate, '+z', 30) === null, 'a pin passes through a hole of the same size (tessellations cross by a sliver)');
  const fat = body('fat', cyl(6, -12, -1, 24));
  const fz = await go(fat, plate, '+z', 30);
  check(fz !== null && near(fz, 1, 0.3), 'a thicker pin runs into the plate', String(fz));
  const off = body('offpin', cyl(4, -12, -1, 24, 2, 0)); // 4 mm pin 2 mm off the hole's axis: overlaps the rim by 1 mm
  const oz = await go(off, plate, '+z', 30);
  check(oz !== null && near(oz, 1, 0.3), 'a pin off the hole axis runs into the rim', String(oz));
  // a bolt: head on the plate, shank in the hole
  const bolt = body('bolt', (() => { const g1 = cyl(5, -6, 4, 24), g2 = cyl(8, 4, 8, 24); return mergeGeo(THREE, [g1, g2]); })());
  check(await go(bolt, plate, '+z', 30) === null, 'a bolt comes out of its hole upwards');
  const bd = await go(bolt, plate, '-z', 30);
  check(bd !== null && bd < 0.2, 'a bolt pushed further in: its head is on the plate', String(bd));
  const bs = await go(bolt, plate, '+x', 30);
  check(bs !== null && bs < 0.3, 'a bolt moved sideways hits the hole wall', String(bs));

  {
    const rest = body('rest', box(-5, -5, 13, 5, 5, 15)); // 3 mm above the block
    check(await go(blk, rest, '+z', 3) === null, 'moving up to rest against a part (touching at the end) is no collision');
    const r4 = await go(blk, rest, '+z', 3.5);
    check(r4 !== null && near(r4, 3, 0.2), 'half a millimetre further is', String(r4));
  }
  {
    // two steps at once on a part lying on a plate: sideways fast and up slowly - it only ever leaves the plate
    const lying = body('lying', box(-50, -50, 0, 50, 50, 10)), plate2 = body('plate2', box(-100, -100, -10, 100, 100, 0));
    const curve = X.checkPlan([{ parts: ['lying'], dir: '+x', dist: 100, start: 0, dur: 1 }, { parts: ['lying'], dir: '+z', dist: 2, start: 0, dur: 2 }]);
    const rc = await C.checkPlan(new Map([['lying', lying], ['plate2', plate2]]), curve, X.progress, { gap: 0.01, lateral: 0.28 });
    check(rc.issues.length === 0, 'a curved path (two steps at once) taking a part off a plate: no collision', JSON.stringify(rc.issues));
    // no clearance asked for: a little is kept, so the contact is not stepped over
    const c1 = body('c1', box(-5, -5, -5, 5, 5, 5)), c2 = body('c2', box(-5, -5, 10, 5, 5, 20));
    const r0 = await C.walkPath(c1, c2, { ts: [0, 30], at: (s) => [0, 0, s] }, { gap: 0, lateral: 0.1 });
    check(r0 && r0.kind === 'collision' && near(r0.t, 5, 0.05), 'gap 0: the collision is still found (a minimum gap is kept)', JSON.stringify(r0));
    // many parts that all move together: the pairs are found per group, with pauses (no long freeze)
    const many = new Map();
    for (let i = 0; i < 6000; i++) many.set('m' + i, { key: 'm' + i, box: new THREE.Box3(new THREE.Vector3(i, 0, 0), new THREE.Vector3(i + 0.5, 1, 1)) });
    const pm = X.checkPlan([{ parts: [...many.keys()], dir: '+z', dist: 10 }]);
    let longest = 0, last = performance.now();
    const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
    const rm = await C.checkPlan(many, pm, X.progress, { gap: 0.01, lateral: 0.1 });
    clearInterval(timer);
    check(rm.pairs === 0 && longest < 200, '6000 parts moving together: no pairs, no long freeze', `${Math.round(longest)} ms`);
  }
  {
    // a 0.07 mm layer (a board's copper) pushed sideways through a wall: thinner than the default overlap ignored,
    // but the overlap ignored is at most a tenth of the thinner part
    const layer = body('layer', box(-10, -10, 5.42, 10, 10, 5.49)), wall2 = body('wall2', box(12, -20, 0, 14, 20, 10));
    const rl = await C.walkPath(layer, wall2, { ts: [0, 30], at: (s) => [s, 0, 0] }, { gap: 0.01, lateral: 0.3 });
    check(rl && rl.kind === 'collision' && near(rl.t, 2, 0.05), 'a thin layer pushed through a wall edge-on collides', JSON.stringify(rl));
  }
  {
    // a part touching a ledge at one edge, a 0.05 mm wall 0.03 mm in front of it (one solid): the ignored edge contact
    // does not let it step over the wall
    const shape = new THREE.Shape(), xy = [[5, 5], [5.03, 5], [5.03, -20], [5.08, -20], [5.08, 5], [205, 5], [205, 10], [5.08, 10], [5.08, 20], [5.03, 20], [5.03, 10], [5, 10]];
    shape.moveTo(...xy[0]); xy.slice(1).forEach((q) => shape.lineTo(...q)); shape.closePath();
    const wallB = body('wallB', new THREE.ExtrudeGeometry(shape, { depth: 10, bevelEnabled: false }).translate(0, 0, -5));
    const cube = body('cube', box(-5, -5, -5, 5, 5, 5));
    const rw = await C.walkPath(cube, wallB, { ts: [0, 30], at: (s) => [s, 0, 0] }, { gap: 0.01, lateral: 0.214 });
    check(rw && rw.kind === 'collision' && rw.t < 0.05, 'a thin wall just behind an edge contact is not stepped over', JSON.stringify(rw));
    // touching side by side, then a curve (+X, and +Y joining in later) turns it into the other part
    const s1 = body('s1', box(-5, -5, -5, 5, 5, 5)), s2 = body('s2', box(-5, 5, -5, 5, 15, 5));
    const rcv = await C.checkPlan(new Map([['s1', s1], ['s2', s2]]), X.checkPlan([{ parts: ['s1'], dir: '+x', dist: 20, start: 0, dur: 2 }, { parts: ['s1'], dir: '+y', dist: 20, start: 0.5, dur: 1 }]), X.progress, { gap: 0.01, lateral: 0.0245 });
    check(rcv.issues.some((i) => i.step === 1) && rcv.issues.every((i) => i.t > 0.5 && i.t < 0.8), 'a side contact turned into on a curved path collides (when +Y joins in)', JSON.stringify(rcv.issues.map((i) => [i.step, i.t.toFixed(3)])));
    // touching side by side, pushed in by a long step while a short one starts a little later: the pieces the path is
    // cut into (another step starts, the direction turns) are no stops - it collides at once, as with the long step alone
    const one = await C.checkPlan(new Map([['s1', s1], ['s2', s2]]), X.checkPlan([{ parts: ['s1'], dir: '+y', dist: 10, start: 0, dur: 2 }]), X.progress, { gap: 0.01, lateral: 0.0245 });
    const two = await C.checkPlan(new Map([['s1', s1], ['s2', s2]]), X.checkPlan([{ parts: ['s1'], dir: '+y', dist: 10, start: 0, dur: 2 }, { parts: ['s1'], dir: '-x', dist: 5, start: 0.1, dur: 1 }]), X.progress, { gap: 0.01, lateral: 0.0245 });
    check(one.issues.length === 1 && one.issues[0].t < 0.01 && two.issues.some((i) => i.step === 0 && i.t < 0.01), 'a short step joining in does not hide a collision (no rest where the motion goes on)',
      JSON.stringify([one.issues.map((i) => [i.step, i.t.toFixed(3)]), two.issues.map((i) => [i.step, i.t.toFixed(3)])]));
    // one step brings it to rest against another part, the next pushes on into it: the second step is to blame
    const k1 = body('k1', box(-5, -5, -5, 5, 5, 5)), k2 = body('k2', box(10, -5, -5, 20, 5, 5));
    const rs = await C.checkPlan(new Map([['k1', k1], ['k2', k2]]), X.checkPlan([{ parts: ['k1'], dir: '+x', dist: 5 }, { parts: ['k1'], dir: '+x', dist: 10 }]), X.progress, { gap: 0.01, lateral: 0.1 });
    check(rs.issues.length === 1 && rs.issues[0].step === 1 && near(rs.issues[0].t, 1, 0.01), 'rest at the end of step 1, pushed on by step 2: step 2 collides', JSON.stringify(rs.issues));
    // a collision in one step does not hide one in a later step of the same pair
    const rr = await C.checkPlan(new Map([['k1', k1], ['k2', k2]]), X.checkPlan([{ parts: ['k1'], dir: '+x', dist: 8 }, { parts: ['k1'], dir: '-x', dist: 8 }, { parts: ['k1'], dir: '+x', dist: 8 }]), X.progress, { gap: 0.01, lateral: 0.1 });
    check(rr.issues.map((i) => i.step).join() === '0,2', 'each step reports its own first collision (in, back out, in again: steps 1 and 3)', JSON.stringify(rr.issues.map((i) => [i.step, i.t.toFixed(3)])));
    // many parts each in its own step: the pairs of groups are paced too, and stop when asked
    const own = new Map(), stepsOwn = [];
    for (let i = 0; i < 4000; i++) { own.set('o' + i, { key: 'o' + i, box: new THREE.Box3(new THREE.Vector3(i * 10, 0, 0), new THREE.Vector3(i * 10 + 1, 1, 1)) }); stepsOwn.push({ parts: ['o' + i], dir: '+y', dist: 1, start: 0 }); }
    const po = X.checkPlan(stepsOwn);
    let longest = 0, last = performance.now();
    const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
    const ro = await C.checkPlan(own, po, X.progress, { gap: 0.01, lateral: 0.1 });
    clearInterval(timer);
    const rstop = await C.checkPlan(own, po, X.progress, { gap: 0.01, lateral: 0.1, shouldStop: () => true });
    check(ro.pairs === 0 && longest < 200 && rstop.stopped, '4000 parts in 4000 steps: paced (no long freeze) and stoppable', `${Math.round(longest)} ms, stopped ${rstop.stopped}`);
  }
  // the plan: steps over time, two moving parts, timing and which step is to blame
  {
    const bodies = new Map([['table', table], ['block', blk], ['lip2', lipGap]]);
    const plan = X.checkPlan([{ parts: ['lip2'], dir: '+x', dist: 30 }, { parts: ['block'], dir: '+z', dist: 20 }]);
    const r = await C.checkPlan(bodies, plan, X.progress, opt);
    check(r.issues.length === 0, 'the ledge moves away first, then the block lifts: no collision', JSON.stringify(r.issues));
    const bad = X.checkPlan([{ parts: ['block'], dir: '+z', dist: 20 }, { parts: ['lip2'], dir: '+x', dist: 30 }]);
    const r2 = await C.checkPlan(bodies, bad, X.progress, opt);
    const i0 = r2.issues[0] || {};
    check(r2.issues.length === 1 && i0.step === 0 && i0.mover === 'block' && i0.obstacle === 'lip2' && i0.t > 0 && i0.t < 1, 'lifting the block first: step 1 runs it into the ledge', JSON.stringify(r2.issues));
    // at that time the block has gone 3 mm
    const o = X.offsets(bad, i0.t).get('block');
    check(o && near(o[2], 3, 0.25), 'the collision time is when the block has gone the 3 mm', o && o[2].toFixed(3));
    // the block rises fast while the ledge only starts to slide away: they meet
    const both = X.checkPlan([{ parts: ['block'], dir: '+z', dist: 20, start: 0, dur: 0.5 }, { parts: ['lip2'], dir: '+x', dist: 30, start: 0, dur: 4 }]);
    const r3 = await C.checkPlan(bodies, both, X.progress, opt);
    check(r3.issues.length === 2 && r3.issues.some((i) => i.step === 0 && i.mover === 'block') && r3.issues.some((i) => i.step === 1 && i.mover === 'lip2'),
      'two steps at once: both are named, each with its own mover', JSON.stringify(r3.issues.map((i) => [i.step, i.mover, i.obstacle, i.t.toFixed(3)])));
    const same = X.checkPlan([{ parts: ['block', 'lip2'], dir: '+z', dist: 20 }]);
    const r4 = await C.checkPlan(bodies, same, X.progress, opt);
    check(r4.issues.length === 0, 'parts that move together never collide with each other');
  }
  // free directions from where the parts are
  {
    const others = [table, lip];
    const t1 = await C.freeTravel([blk], others, new Map(), [0, 0, 1], 30, opt);
    const t2 = await C.freeTravel([blk], others, new Map(), [-1, 0, 0], 30, opt);
    check(!t1.free && t1.blocker === 'lip' && t1.travel < 0.2 && t2.free && t2.travel === 30, 'free travel: up is blocked by the ledge, sideways is free', JSON.stringify([t1, t2]));
    check(t1.point && near(t1.point[2], 10, 0.05) && t1.point[0] > 3 && t1.point[0] < 5, 'the collision point is where they overlap', JSON.stringify(t1.point));
    const t3 = await C.freeTravel([blk], others, new Map([['block', [-20, 0, 0]]]), [0, 0, 1], 30, opt);
    check(t3.free, 'free travel from where a part is now (moved out from under the ledge)');
  }
}

function mergeGeo(THREE, list) {
  const P = [], N = [], I = [];
  for (const g of list) {
    const o = P.length / 3;
    P.push(...g.getAttribute('position').array); N.push(...g.getAttribute('normal').array);
    for (const i of g.getIndex().array) I.push(i + o);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setIndex(I);
  return g;
}


// ---------------------------------------------------------------- the viewer
const root = path.join(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function viewer() {
  const puppeteer = require('puppeteer-core');
  const PORT = 48460 + Math.floor(Math.random() * 40);
  const srv = spawn(process.execPath, [path.join(root, 'server.js'), `--port=${PORT}`],
    { env: { ...process.env, STEPVIEWER_NO_BROWSER: '1', STEPVIEWER_KEEPALIVE: '1', STEPVIEWER_PARENT_PID: String(process.pid) }, stdio: 'pipe' });
  await wait(600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-collide-prof-'));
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
    const cmd = (c, a) => ev((c, a) => window.__sv.runCommand(c, a).then((r) => r, (e) => ({ error: e.message })), c, a);
    /** the panel's check of the plan as it is now has finished */
    const settled = () => page.waitForFunction(() => { const t = window.__sv.active; return window.__sv.explode.checkNow(t); }, { timeout: 30000 });

    // a plate, a block on it, a lid on the block, a slanted pin standing free
    await ev(() => {
      const sv = window.__sv, T = sv.THREE;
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
      const g = new T.CylinderGeometry(3, 3, 20, 32).rotateX(Math.PI / 2).rotateX(-Math.PI / 6).translate(70, 70, 40);
      const groups = g.groups.map((q) => [q.start / 3, (q.start + q.count) / 3 - 1]);
      const pin = { name: '', color: [0.9, 0.7, 0.2], position: new Float32Array(g.getAttribute('position').array), normal: new Float32Array(g.getAttribute('normal').array),
        index: new Uint32Array(g.getIndex().array), colors: null, edges: new Float32Array(0), faceFirst: new Int32Array(groups.map((q) => q[0])), faceLast: new Int32Array(groups.map((q) => q[1])) };
      sv.loadResult('rig', {
        tree: { name: 'rig', meshes: [], children: [
          { name: 'base', meshes: [0], children: [] }, { name: 'block', meshes: [1], children: [] }, { name: 'lid', meshes: [2], children: [] }, { name: 'pin', meshes: [3], children: [] }] },
        meshes: [box(0, 0, 0, 100, 100, 10, [0.7, 0.7, 0.7]), box(10, 10, 10, 30, 30, 20, [0.2, 0.6, 0.2]), box(5, 5, 20, 40, 40, 25, [0.3, 0.5, 0.9]), pin] });
    });
    const ids = await ev(() => Object.fromEntries(window.__sv.active.parts.map((p) => [p.name, p.id])));
    const noSteps = await cmd('explode_check', {});
    check(noSteps.ok === true && noSteps.steps.length === 0, 'check without steps: nothing to find');

    // ---- the block lifts first, into the lid: step 1 is marked
    await page.keyboard.press('b');
    await cmd('explode_set', { steps: [{ parts: [ids.block], axis: '+z', distance_mm: 30 }, { parts: [ids.lid], axis: '+x', distance_mm: 60, start_s: 1 }], show: 'assembled' });
    await settled();
    const ui = await ev(() => ({ line: document.getElementById('exCheck').className + ' ' + document.getElementById('exCheck').textContent,
      warn: [...document.querySelectorAll('.exrow [data-act=warn]')].map((b) => (b.classList.contains('hidden') ? '' : b.textContent + '|' + b.title)) }));
    check(/bad/.test(ui.line) && /⚠ 1/.test(ui.warn[0]) && /lid/.test(ui.warn[0]) && ui.warn[1] === '', 'the panel checks by itself: step 1 runs the block into the lid (⚠ on its row only)', JSON.stringify(ui));
    const r1 = await cmd('explode_check', {});
    const c1 = r1.steps && r1.steps[0].collisions[0];
    check(r1.ok === false && r1.collisions === 1 && c1 && c1.with === 'lid' && c1.moving_part_ids[0] === ids.block && c1.time_s < 0.05 && r1.steps[1].collisions.length === 0,
      'check_explode_plan: step 1, the block hits the lid at once', JSON.stringify(r1).slice(0, 400));
    check(c1 && c1.at_mm && c1.at_mm[2] > 19.5 && c1.at_mm[2] < 20.5 && c1.at_mm[0] >= 10 && c1.at_mm[0] <= 30, 'the collision point is between the block and the lid', JSON.stringify(c1 && c1.at_mm));
    await page.click('.exrow[data-i="0"] [data-act=warn]');
    const shown = await ev(() => { const t = window.__sv.active; return { t: t.explode.t, sel: [...t.selection].map((p) => p.name).sort().join() }; });
    check(shown.sel === 'block,lid' && shown.t < 0.05, '⚠ shows that moment with both parts selected', JSON.stringify(shown));

    // ---- the lid first, then the block: nothing; the panel follows by itself
    await cmd('explode_set', { steps: [{ parts: [ids.lid], axis: '+z', distance_mm: 30 }, { parts: [ids.block], axis: '+z', distance_mm: 30, start_s: 1 }], show: 'assembled' });
    await settled();
    const ok2 = await ev(() => ({ line: document.getElementById('exCheck').className, warn: [...document.querySelectorAll('.exrow [data-act=warn]')].every((b) => b.classList.contains('hidden')) }));
    check(/ok/.test(ok2.line) && ok2.warn, 'lid first, then the block: no collision (checked again by itself)', JSON.stringify(ok2));
    // the block lifts too soon: halfway through the lid's move it catches the lid
    const r3 = await cmd('explode_set', { steps: [{ parts: [ids.lid], axis: '+z', distance_mm: 30, duration_s: 2 }, { parts: [ids.block], axis: '+z', distance_mm: 60, start_s: 0.5, duration_s: 1 }], show: 'assembled' });
    const r3c = await cmd('explode_check', {});
    check(r3.steps && r3c.ok === false && r3c.steps[1].collisions[0] && r3c.steps[1].collisions[0].with === 'lid' && r3c.steps[1].collisions[0].time_s > 0.5,
      'overlapping steps: the faster block catches up with the lid (step 2, after it starts)', JSON.stringify(r3c.steps && r3c.steps.map((s) => s.collisions)));

    // ---- hidden parts are not in the check; undo checks again
    await cmd('explode_set', { steps: [{ parts: [ids.block], axis: '+z', distance_mm: 30 }], show: 'assembled' });
    check((await cmd('explode_check', {})).ok === false, 'block up under the lid: collision');
    await ev((id) => { const t = window.__sv.active; const p = t.parts.find((q) => q.id === id); p.visible = false; window.__sv.requestRender(); return null; }, ids.lid);
    await ev(() => window.__sv.explode.toggle(true));
    const hid = await cmd('explode_check', {});
    check(hid.ok === true, 'the lid hidden: no collision (hidden parts take no part)', JSON.stringify(hid).slice(0, 200));
    await ev((id) => { const t = window.__sv.active; t.parts.find((q) => q.id === id).visible = true; }, ids.lid);
    check((await cmd('explode_check', {})).ok === false, 'shown again: the collision is back (a result is for what is shown)');

    // ---- a plan edited while it is being checked: that result is not shown
    const stale = await ev(async () => {
      const sv = window.__sv, t = sv.active, ex = sv.explode.state(t);
      const p = sv.explode.check(t, { gap: 0.02 });
      ex.steps = ex.steps.map((s) => ({ ...s, dist: s.dist + 1 })); ex.rev++;
      const r = await p;
      return { r, now: !!sv.explode.checkNow(t) };
    });
    check(stale.r === null && !stale.now, 'a check of a plan that changed meanwhile stops and is not shown', JSON.stringify(stale));
    await cmd('explode_set', { steps: [{ parts: [ids.block], axis: '+z', distance_mm: 30 }], show: 'assembled' });

    // ---- free directions: the block is held by the lid above and the plate below, free sideways
    const d1 = await cmd('explode_directions', { parts: [ids.block], distance_mm: 40 });
    const ax = (a) => d1.directions && d1.directions.find((x) => x.axis === a);
    check(ax('+z') && !ax('+z').free && ax('+z').blocked_by.name === 'lid' && ax('+z').free_mm < 0.1 && ax('-z') && !ax('-z').free && ax('-z').blocked_by.name === 'base'
      && ax('+x').free && ax('-y').free && d1.directions[0].free, 'suggest: up blocked by the lid, down by the plate, sideways free (free ones first)', JSON.stringify(d1).slice(0, 500));
    const d2 = await cmd('explode_directions', { parts: [ids.pin], distance_mm: 10 });
    const cy = d2.directions && d2.directions.find((x) => x.source === 'cylinder');
    check(cy && Math.abs(Math.abs(cy.direction[1]) - 0.5) < 0.01 && Math.abs(Math.abs(cy.direction[2]) - 0.866) < 0.01 && Math.abs(cy.radius_mm - 3) < 0.05,
      'suggest: a slanted pin\'s own axis is offered (from its round face)', JSON.stringify(cy));
    const d3 = await cmd('explode_directions', { step: 0 });
    check(d3.distance_mm === 30 && d3.directions.some((x) => x.axis === '+z' && !x.free), 'suggest for a step: its parts, its distance');
    check((await cmd('explode_directions', { step: 5 })).error && (await cmd('explode_directions', { step: 0, parts: [ids.block] })).error, 'suggest: a wrong step or both step and parts are refused');

    // ---- 🧭 in the panel: pick a free direction
    await ev(() => window.__sv.explode.toggle(true));
    await page.click('.exrow[data-i="0"] [data-act=dirs]');
    await page.waitForFunction(() => document.querySelector('.exsug .exdirc'), { timeout: 30000 });
    const sug = await ev(() => [...document.querySelectorAll('.exsug .exdirc')].map((b) => b.className.replace('btn sm exdirc ', '') + ':' + b.textContent));
    check(sug.length >= 6 && /free/.test(sug[0]) && sug.some((x) => /cur/.test(x) && /blocked/.test(x) && /lid/.test(x)), '🧭 lists the directions, free ones first, the current one marked', JSON.stringify(sug));
    await ev(() => [...document.querySelectorAll('.exsug .exdirc.free')].find((b) => /\+X/.test(b.textContent)).click());
    const after = await ev(() => { const s = window.__sv.explode.state(window.__sv.active).steps[0]; return { dir: s.dir, dist: s.dist, open: !!document.querySelector('.exsug') }; });
    check(after.dir.join() === '1,0,0' && after.dist === 30 && !after.open, 'picking one sets the step\'s direction (and closes the list)', JSON.stringify(after));
    await settled();
    check(await ev(() => /ok/.test(document.getElementById('exCheck').className)), 'and the plan is checked again: free');
    await ev(() => window.__sv.undo());
    await settled();
    check(await ev(() => /bad/.test(document.getElementById('exCheck').className)), 'undo: back to the colliding direction, checked again');

    // ---- other tolerances asked for by automation do not replace the panel's check
    await cmd('explode_set', { steps: [{ parts: [ids.block], axis: '+z', distance_mm: 30 }], show: 'assembled' });
    await settled();
    const loose = await cmd('explode_check', { overlap_mm: 0.5, clearance_mm: 0.05 });
    await wait(700);
    const panel = await ev(() => { const r = window.__sv.explode.checkNow(window.__sv.active); return { cls: document.getElementById('exCheck').className, gap: r && r.opts.gap, lat: r && r.opts.lateral }; });
    check(loose.overlap_mm === 0.5 && loose.clearance_mm === 0.05 && /bad/.test(panel.cls) && panel.gap === 0.01 && Math.abs(panel.lat - 0.15) < 0.01,
      'a check with other tolerances (MCP) answers for them; the panel keeps its own', JSON.stringify([loose.overlap_mm, loose.clearance_mm, panel]));
    check((await cmd('explode_check', { clearance_mm: 0 })).error, 'clearance_mm 0 is refused (some room is needed to touch in)');

    // ---- directions found for the model as it was are dropped: hiding the obstacle, or while they are found
    await page.click('.exrow[data-i="0"] [data-act=dirs]');
    await page.waitForFunction(() => document.querySelector('.exsug .exdirc'), { timeout: 30000 });
    await ev((id) => { const t = window.__sv.active; window.__sv.setVisible(t, [t.parts.find((p) => p.id === id)], false); }, ids.lid);
    check(await ev(() => !document.querySelector('.exsug')), 'hiding a part drops the directions found with it');
    const race = await ev(async (id) => {
      const sv = window.__sv, t = sv.active, lid = t.parts.find((p) => p.id === id);
      const p = sv.runCommand('explode_directions', { parts: [t.parts.find((q) => q.name === 'block').id], distance_mm: 30 }).then((r) => 'ok', (e) => e.message);
      sv.setVisible(t, [lid], true);
      return p;
    }, ids.lid);
    check(/바뀌어/.test(race), 'suggest: the model changing while directions are found is an error, not an old answer', race);
    await ev(() => window.__sv.runCommand('tab', { tab: 'rig', action: 'close' }));
    await wait(200);
    check(!errors.length, 'no console errors', errors.join(' | '));
  } catch (e) {
    console.error(e);
    fails.push('exception: ' + e.message);
  } finally {
    await browser.close();
    srv.kill();
  }
}

(async () => {
  try { await geometry(); } catch (e) { console.error(e); fails.push('exception: ' + e.message); }
  await viewer();
  console.log(fails.length ? `\n${fails.length} FAILED:\n- ${fails.join('\n- ')}` : '\nALL PASSED');
  process.exit(fails.length ? 1 : 0);
})();
