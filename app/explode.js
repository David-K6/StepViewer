/* Exploded view (분해도): the plan and the pose it gives at a time. Pure functions, no three.js:
 * the page (main.js) and the tests in Node use the same code.
 *
 * A plan is a list of steps. A step moves a rigid group of parts in a straight line:
 *   { parts: [key...], dir: [x, y, z] (unit, world), dist: mm, start: s, dur: s }
 * At time t the step has gone ease((t - start) / dur) of its way. A part that is in several steps moves by the sum
 * of them, so one part can go up first and sideways later. The pose is computed from the assembled state for every t
 * (never by adding up frames), so seeking back and forth always gives the same picture.
 * The parts are keys chosen by the caller (part objects in the page, numbers in tests).
 */
(function (G) {
  'use strict';
  const AXES = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };
  const MAX_MM = 1e7, MAX_S = 3600;

  /** ease in and out (cubic); 0 before, 1 after */
  const ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);

  const MIN_S = 0.01; // a step takes time (one of no duration would have no time at which it is done or not)
  /** how far (0..1) a step has gone at time t (t = 0 is always the assembled state: start >= 0, dur > 0) */
  function progress(step, t) {
    return ease((t - step.start) / step.dur);
  }

  /** a direction: one of '+x' ... '-z', or three numbers -> unit vector [x, y, z] (throws when it has no length) */
  function direction(d) {
    let v = typeof d === 'string' ? AXES[d.trim().toLowerCase()] : d;
    if (!v) throw new Error(`방향은 +x, -x, +y, -y, +z, -z 중 하나이거나 [x, y, z] 숫자 3개여야 합니다: ${d}`);
    if (!Array.isArray(v) || v.length !== 3 || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('방향은 숫자 3개 [x, y, z]여야 합니다.');
    const L = Math.hypot(v[0], v[1], v[2]);
    if (!(L > 1e-12) || !Number.isFinite(L)) throw new Error('방향 벡터의 길이가 0입니다.');
    return [v[0] / L, v[1] / L, v[2] / L];
  }

  /** the axis name of a unit direction, or null */
  function axisName(dir) {
    for (const [k, v] of Object.entries(AXES)) if (Math.abs(v[0] - dir[0]) < 1e-9 && Math.abs(v[1] - dir[1]) < 1e-9 && Math.abs(v[2] - dir[2]) < 1e-9) return k;
    return null;
  }

  const num = (v, what, lo, hi) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what}: 숫자가 아닙니다.`);
    if (v < lo || v > hi) throw new Error(`${what}: ${lo} … ${hi} 범위여야 합니다 (${v}).`);
    return v;
  };

  /** a checked copy of one step. parts: non-empty, no repeats (kept in order). defaults: start = `nextStart`, dur 1 s.
   *  vec: the direction as it was given (a vector, not normalized: what the panel shows), dir: its unit vector */
  function checkStep(s, nextStart = 0, at = '단계') {
    if (!s || typeof s !== 'object') throw new Error(`${at}: 단계 정보가 없습니다.`);
    const parts = [...new Set(s.parts || [])];
    if (!parts.length) throw new Error(`${at}: 움직일 부품이 없습니다.`);
    const dir = direction(s.dir);
    const vec = Array.isArray(s.dir) ? s.dir.slice() : dir.slice();
    const dist = num(s.dist, `${at} 거리(mm)`, -MAX_MM, MAX_MM);
    const start = s.start === undefined || s.start === null ? nextStart : num(s.start, `${at} 시작(s)`, 0, MAX_S);
    const dur = s.dur === undefined || s.dur === null ? 1 : num(s.dur, `${at} 길이(s)`, MIN_S, MAX_S);
    return { parts, dir, vec, dist, start, dur, name: typeof s.name === 'string' ? s.name : '' };
  }

  /** a checked copy of a whole plan: every step is checked before anything is used (all or nothing).
   *  A step without a start begins when the steps before it have ended. */
  function checkPlan(steps) {
    if (!Array.isArray(steps)) throw new Error('단계 목록이 필요합니다.');
    const out = [];
    let end = 0;
    steps.forEach((s, i) => {
      const c = checkStep(s, end, `${i + 1}단계`);
      out.push(c);
      end = Math.max(end, c.start + c.dur);
    });
    return out;
  }

  /** time at which the last step ends (0 for no steps) */
  function duration(steps) {
    let d = 0;
    for (const s of steps) d = Math.max(d, s.start + s.dur);
    return d;
  }

  /** each step's displacement at time t: [[x, y, z], ...] (mm) */
  function stepOffsets(steps, t) {
    return steps.map((s) => { const k = progress(s, t) * s.dist; return [s.dir[0] * k, s.dir[1] * k, s.dir[2] * k]; });
  }

  /** part -> indices of the steps that move it (in step order) */
  function stepsOfParts(steps) {
    const m = new Map();
    steps.forEach((s, i) => { for (const p of s.parts) { let a = m.get(p); if (!a) m.set(p, (a = [])); a.push(i); } });
    return m;
  }

  /** displacement of every moved part at time t: Map part -> [x, y, z] */
  function offsets(steps, t) {
    const so = stepOffsets(steps, t), out = new Map();
    steps.forEach((s, i) => {
      const d = so[i];
      for (const p of s.parts) {
        const o = out.get(p);
        if (o) { o[0] += d[0]; o[1] += d[1]; o[2] += d[2]; } else out.set(p, [d[0], d[1], d[2]]);
      }
    });
    return out;
  }

  const API = { AXES, MIN_S, ease, progress, direction, axisName, checkStep, checkPlan, duration, stepOffsets, stepsOfParts, offsets };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else G.Explode = API;
})(typeof self !== 'undefined' ? self : globalThis);
