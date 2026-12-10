/* Exploded view collision checks (분해도 간섭 검사): does a part run into another while the plan moves it?
 * An ES module (three.js, three-mesh-bvh): main.js uses it, and so does the test in Node.
 *
 * Parts only translate, so between two parts A and B only their relative offset matters: A moves along a path rel(t)
 * while B stands still. The check walks that path with conservative advancement. A first contact always happens
 * between a face of A that faces the motion (n·m > 0) and a face of B that faces back at it (n·m < 0); the distance d
 * between those two sets of faces is a distance A can move with no contact at all, so the next look is d further on
 * (never skipping a thin wall). Faces parallel to the motion (a shaft in its bore, a part sliding on a plate) are in
 * neither set: parts that touch where they are assembled are free to slide apart, and to move away from each other.
 *
 * When such faces come within `gap`, it is a collision only if they overlap, seen along the motion, by more than
 * `lateral`: a pin passing a hole of the same size touches its rim (and their tessellations cross by a sliver), a
 * part next to a ledge touches it at an edge - neither is blocked. A wider overlap is a part running into another.
 *
 * Limits: open surfaces (no inside / outside) and faces whose normals point the wrong way are judged by their normals
 * as they are; an overlap narrower than `lateral` is never a collision; a part already deep inside another where it
 * is assembled (not touching: overlapping) is only found where its surface meets the other's.
 */
import * as THREE from 'three';
import { ExtendedTriangle, MeshBVH } from 'three-mesh-bvh';

/** faces closer than this (as a cosine, ~0.3°) to parallel with the motion slide along it: they never block it */
export const GRAZE = 0.005;

/** per triangle: its unit normal pointing out of the part (3 floats per triangle), cached on the geometry.
 *  The direction is the triangle's own (flat); out is where the vertex normals point (what lighting shows), else the
 *  winding. Degenerate triangles get [0, 0, 0] (never facing anything). */
export function triNormals(geo) {
  const pos = geo.getAttribute('position'), idx = geo.getIndex(), nrm = geo.getAttribute('normal');
  const c = geo.userData.svTriN;
  if (c && c.pos === pos.array && c.ver === pos.version && c.idx === (idx && idx.array) && c.nv === (nrm ? nrm.version : -1)) return c.n;
  const P = pos.array, I = idx ? idx.array : null, N = nrm ? nrm.array : null;
  const n = I ? I.length / 3 : P.length / 9, out = new Float32Array(n * 3);
  for (let t = 0; t < n; t++) {
    const a = I ? I[t * 3] : t * 3, b = I ? I[t * 3 + 1] : t * 3 + 1, cc = I ? I[t * 3 + 2] : t * 3 + 2;
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
    const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
    const vx = P[cc * 3] - ax, vy = P[cc * 3 + 1] - ay, vz = P[cc * 3 + 2] - az;
    let x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    const L = Math.hypot(x, y, z);
    if (!(L > 0)) continue;
    x /= L; y /= L; z /= L;
    if (N) {
      const s = x * (N[a * 3] + N[b * 3] + N[cc * 3]) + y * (N[a * 3 + 1] + N[b * 3 + 1] + N[cc * 3 + 1]) + z * (N[a * 3 + 2] + N[b * 3 + 2] + N[cc * 3 + 2]);
      if (s < 0) { x = -x; y = -y; z = -z; }
    }
    out[t * 3] = x; out[t * 3 + 1] = y; out[t * 3 + 2] = z;
  }
  geo.userData.svTriN = { pos: P, ver: pos.version, idx: I, nv: nrm ? nrm.version : -1, n: out };
  return out;
}

/** a part as the checks see it: geometry in world coordinates where it is assembled, its box there (default: the
 *  geometry's). Its triangle normals and BVH (built if missing, as main.js builds them) are made when first needed:
 *  most parts of an assembly never come near a moving one. */
export function makeBody(key, geo, box = null) {
  const idx = geo.getIndex();
  if (!box) { geo.computeBoundingBox(); box = geo.boundingBox; }
  let N = null;
  return {
    key, geo, box: box.clone(), P: geo.getAttribute('position').array, I: idx ? idx.array : null,
    get N() { return N || (N = triNormals(geo)); },
    get bvh() { return geo.boundsTree || (geo.boundsTree = new MeshBVH(geo, { indirect: true, targetLeafSize: 12 })); },
  };
}

/** the box of a body's faces that face along f.mu (sign 1) or back at it (sign -1): empty when there are none */
function frontBox(body, f, sign) {
  const key = `${f.mu[0]},${f.mu[1]},${f.mu[2]},${f.ca},${sign}`;
  const cache = body.fronts || (body.fronts = new Map());
  let b = cache.get(key);
  if (b) return b;
  b = new THREE.Box3();
  const N = body.N, I = body.I, P = body.P, n = N.length / 3, [mx, my, mz] = f.mu, ca = f.ca;
  for (let t = 0; t < n; t++) {
    const d = N[t * 3] * mx + N[t * 3 + 1] * my + N[t * 3 + 2] * mz;
    if (sign > 0 ? !(d > ca) : !(d < -ca)) continue;
    for (let k = 0; k < 3; k++) {
      const i = I ? I[t * 3 + k] : t * 3 + k;
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      if (x < b.min.x) b.min.x = x; if (x > b.max.x) b.max.x = x;
      if (y < b.min.y) b.min.y = y; if (y > b.max.y) b.max.y = y;
      if (z < b.min.z) b.min.z = z; if (z > b.max.z) b.max.z = z;
    }
  }
  if (cache.size > 64) cache.clear();
  cache.set(key, b);
  return b;
}

function setTri(tri, body, t, ox, oy, oz) {
  const I = body.I, P = body.P;
  const a = I ? I[t * 3] : t * 3, b = I ? I[t * 3 + 1] : t * 3 + 1, c = I ? I[t * 3 + 2] : t * 3 + 2;
  tri.a.set(P[a * 3] + ox, P[a * 3 + 1] + oy, P[a * 3 + 2] + oz);
  tri.b.set(P[b * 3] + ox, P[b * 3 + 1] + oy, P[b * 3 + 2] + oz);
  tri.c.set(P[c * 3] + ox, P[c * 3 + 1] + oy, P[c * 3 + 2] + oz);
  tri.needsUpdate = true;
}
/** distance between box a moved by (ox, oy, oz) and box b */
function boxGap(a, b, ox, oy, oz) {
  const dx = Math.max(b.min.x - (a.max.x + ox), a.min.x + ox - b.max.x, 0);
  const dy = Math.max(b.min.y - (a.max.y + oy), a.min.y + oy - b.max.y, 0);
  const dz = Math.max(b.min.z - (a.max.z + oz), a.min.z + oz - b.max.z, 0);
  return Math.hypot(dx, dy, dz);
}

const _tA = new ExtendedTriangle(), _pool = [], _idx = [], _p1 = new THREE.Vector3(), _p2 = new THREE.Vector3();
let _bb = new Float64Array(6 * 64); // boxes of the B triangles of a leaf
/** every pair (triangle of A moved by o that faces the motion, triangle of B that faces back) no farther apart than
 *  state.limit, closest regions first. onPair(ta, tb, d, pointOnA, pointOnB) may lower state.limit; true stops. */
function dualCast(A, B, o, f, state, onPair) {
  const [ox, oy, oz] = o, [mx, my, mz] = f.mu, ca = f.ca, NA = A.N, NB = B.N;
  const aBox = frontBox(A, f, 1);
  if (aBox.isEmpty() || frontBox(B, f, -1).isEmpty()) return;
  let stop = false;
  const leaf = new THREE.Box3();
  B.bvh.shapecast({
    boundsTraverseOrder: (box) => boxGap(aBox, box, ox, oy, oz),
    intersectsBounds: (box, isLeaf, score) => !stop && score <= state.limit,
    intersectsRange: (off, cnt) => {
      let nb = 0;
      leaf.makeEmpty();
      if (_bb.length < cnt * 6) _bb = new Float64Array(cnt * 6);
      for (let i = off; i < off + cnt; i++) {
        const tb = B.bvh.resolveTriangleIndex(i);
        if (NB[tb * 3] * mx + NB[tb * 3 + 1] * my + NB[tb * 3 + 2] * mz < -ca) {
          const T = _pool[nb] || (_pool[nb] = new ExtendedTriangle());
          setTri(T, B, tb, 0, 0, 0);
          const q = nb * 6;
          _bb[q] = Math.min(T.a.x, T.b.x, T.c.x); _bb[q + 1] = Math.min(T.a.y, T.b.y, T.c.y); _bb[q + 2] = Math.min(T.a.z, T.b.z, T.c.z);
          _bb[q + 3] = Math.max(T.a.x, T.b.x, T.c.x); _bb[q + 4] = Math.max(T.a.y, T.b.y, T.c.y); _bb[q + 5] = Math.max(T.a.z, T.b.z, T.c.z);
          leaf.expandByPoint(T.a); leaf.expandByPoint(T.b); leaf.expandByPoint(T.c);
          _idx[nb++] = tb;
        }
      }
      if (!nb || boxGap(aBox, leaf, ox, oy, oz) > state.limit) return false;
      A.bvh.shapecast({
        boundsTraverseOrder: (box) => boxGap(box, leaf, ox, oy, oz),
        intersectsBounds: (box, isLeaf, score) => !stop && score <= state.limit,
        intersectsRange: (o2, c2) => {
          for (let j = o2; j < o2 + c2; j++) {
            const ta = A.bvh.resolveTriangleIndex(j);
            if (!(NA[ta * 3] * mx + NA[ta * 3 + 1] * my + NA[ta * 3 + 2] * mz > ca)) continue;
            setTri(_tA, A, ta, ox, oy, oz);
            const T = _tA;
            const x0 = Math.min(T.a.x, T.b.x, T.c.x), y0 = Math.min(T.a.y, T.b.y, T.c.y), z0 = Math.min(T.a.z, T.b.z, T.c.z);
            const x1 = Math.max(T.a.x, T.b.x, T.c.x), y1 = Math.max(T.a.y, T.b.y, T.c.y), z1 = Math.max(T.a.z, T.b.z, T.c.z);
            for (let k = 0; k < nb; k++) {
              const q = k * 6, lim = state.limit;
              const dx = Math.max(_bb[q] - x1, x0 - _bb[q + 3], 0), dy = Math.max(_bb[q + 1] - y1, y0 - _bb[q + 4], 0), dz = Math.max(_bb[q + 2] - z1, z0 - _bb[q + 5], 0);
              if (dx * dx + dy * dy + dz * dz > lim * lim) continue; // their boxes are farther apart than that
              const d = T.distanceToTriangle(_pool[k], _p1, _p2);
              if (d <= state.limit && onPair(ta, _idx[k], d, _p1, _p2)) { stop = true; return true; }
            }
          }
          return false;
        },
      });
      return stop;
    },
  });
}

/** closest distance between A's faces facing the motion (A moved by o) and B's faces facing back at them
 *  (Infinity: there are none); it stops looking once one is within stopAt. Pairs within `above` are left out. */
export function frontDistance(A, B, o, f, stopAt = 0, above = -1) {
  let best = Infinity;
  const st = { limit: Infinity };
  dualCast(A, B, o, f, st, (ta, tb, d) => {
    if (d <= above) return false;
    if (d < best) { best = d; st.limit = d; }
    return best <= stopAt;
  });
  return best;
}

/** the pairs of such faces within gap (at most max) */
function nearPairs(A, B, o, f, gap, max = 4000) {
  const out = [];
  dualCast(A, B, o, f, { limit: gap }, (ta, tb) => {
    out.push({ ta, tb });
    return out.length >= max;
  });
  return out;
}

// ---- seen along the motion: do the near faces overlap by more than `lateral`?
function basis(mu) {
  const [x, y, z] = mu;
  const u = Math.abs(x) < 0.9 ? [0, -z, y] : [-z, 0, x]; // ⟂ mu
  const L = Math.hypot(u[0], u[1], u[2]);
  u[0] /= L; u[1] /= L; u[2] /= L;
  return [u, [y * u[2] - z * u[1], z * u[0] - x * u[2], x * u[1] - y * u[0]]];
}
function proj2(body, t, o, u, v, out) {
  const I = body.I, P = body.P;
  for (let k = 0; k < 3; k++) {
    const i = I ? I[t * 3 + k] : t * 3 + k;
    const x = P[i * 3] + o[0], y = P[i * 3 + 1] + o[1], z = P[i * 3 + 2] + o[2];
    out[k * 2] = x * u[0] + y * u[1] + z * u[2];
    out[k * 2 + 1] = x * v[0] + y * v[1] + z * v[2];
  }
  return out;
}
const qk = (P, i) => `${Math.round(P[i * 3] * 1e4)},${Math.round(P[i * 3 + 1] * 1e4)},${Math.round(P[i * 3 + 2] * 1e4)}`;
/** the outline (in 2D) of a set of triangles: edges that only one of them has. Neighbours across a B-rep face border
 *  have their own vertices, so edges are matched by position. */
function outline(body, tris, o, u, v) {
  const I = body.I, P = body.P, m = new Map(), q = new Float64Array(6);
  for (const t of tris) {
    proj2(body, t, o, u, v, q);
    for (let k = 0; k < 3; k++) {
      const i0 = I ? I[t * 3 + k] : t * 3 + k, i1 = I ? I[t * 3 + (k + 1) % 3] : t * 3 + (k + 1) % 3;
      const a = qk(P, i0), b = qk(P, i1), key = a < b ? a + '|' + b : b + '|' + a;
      const e = m.get(key);
      if (e) e.n++;
      else m.set(key, { n: 1, s: [q[k * 2], q[k * 2 + 1], q[((k + 1) % 3) * 2], q[((k + 1) % 3) * 2 + 1]] });
    }
  }
  const segs = [];
  for (const e of m.values()) if (e.n === 1) segs.push(e.s);
  return segs;
}
function distToSegs(x, y, segs, stopBelow) {
  let best = Infinity;
  for (const [ax, ay, bx, by] of segs) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const s = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    const d = Math.hypot(x - ax - s * dx, y - ay - s * dy);
    if (d < best) { best = d; if (best < stopBelow) return best; }
  }
  return best;
}
/** triangle a (2D) clipped by triangle b (2D): [area, cx, cy] of the overlap (area 0: none). Worked out from b's first
 *  corner (small numbers); an overlap of less than MIN_AREA is none: two triangles that only meet at an edge leave a
 *  sliver of rounding noise, whose middle (its moments over its noise area) could be anywhere. */
const MIN_AREA = 1e-10; // mm²
function clipTri(a0, b0) {
  const x0 = b0[0], y0 = b0[1];
  const a = [a0[0] - x0, a0[1] - y0, a0[2] - x0, a0[3] - y0, a0[4] - x0, a0[5] - y0], b = [0, 0, b0[2] - x0, b0[3] - y0, b0[4] - x0, b0[5] - y0];
  let poly = [[a[0], a[1]], [a[2], a[3]], [a[4], a[5]]];
  const sb = (b[2] - b[0]) * (b[5] - b[1]) - (b[3] - b[1]) * (b[4] - b[0]);
  if (!sb) return [0, 0, 0];
  const C = sb > 0 ? [[b[0], b[1]], [b[2], b[3]], [b[4], b[5]]] : [[b[0], b[1]], [b[4], b[5]], [b[2], b[3]]];
  for (let e = 0; e < 3 && poly.length; e++) {
    const [px, py] = C[e], [qx, qy] = C[(e + 1) % 3];
    const side = (p) => (qx - px) * (p[1] - py) - (qy - py) * (p[0] - px);
    const next = [];
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], r = poly[(i + 1) % poly.length], sp = side(p), sr = side(r);
      if (sp >= 0) next.push(p);
      if ((sp >= 0) !== (sr >= 0)) { const s = sp / (sp - sr); next.push([p[0] + s * (r[0] - p[0]), p[1] + s * (r[1] - p[1])]); }
    }
    poly = next;
  }
  if (poly.length < 3) return [0, 0, 0];
  let A2 = 0, cx = 0, cy = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i], [x1, y1] = poly[(i + 1) % poly.length], cr = x0 * y1 - x1 * y0;
    A2 += cr; cx += (x0 + x1) * cr; cy += (y0 + y1) * cr;
  }
  if (!(Math.abs(A2) / 2 >= MIN_AREA)) return [0, 0, 0];
  return [Math.abs(A2) / 2, x0 + cx / (3 * A2), y0 + cy / (3 * A2)];
}
/** the near pairs block the motion: somewhere their faces overlap (seen along mu) with `lateral` to spare on all
 *  sides. Returns { point } (B's frame), or null. */
function overlapBlock(A, B, o, mu, pairs, lateral, all = false) {
  const [u, v] = basis(mu), zero = [0, 0, 0];
  const SA = new Set(), SB = new Set();
  for (const p of pairs) { SA.add(p.ta); SB.add(p.tb); }
  const ca = new Map(), cb = new Map();
  for (const t of SA) ca.set(t, proj2(A, t, o, u, v, new Float64Array(6)));
  for (const t of SB) cb.set(t, proj2(B, t, zero, u, v, new Float64Array(6)));
  const cand = [];
  for (const p of pairs) {
    const [area, cx, cy] = clipTri(ca.get(p.ta), cb.get(p.tb));
    if (area > 0) cand.push([area, cx, cy, p]);
  }
  if (!cand.length) return null;
  // all: every overlap is looked at (too many: taken as blocking, { point: null })
  if (all && cand.length > 1500) return { point: null };
  cand.sort((x, y) => y[0] - x[0]);
  const oa = outline(A, SA, o, u, v), ob = outline(B, SB, zero, u, v);
  for (let i = 0; i < (all ? cand.length : Math.min(cand.length, 96)); i++) {
    const [, cx, cy, p] = cand[i];
    if (distToSegs(cx, cy, oa, lateral) >= lateral && distToSegs(cx, cy, ob, lateral) >= lateral) {
      // the middle of the overlap, at the height (along mu) of A's face there
      const q = new Float64Array(9), I = A.I, P = A.P;
      for (let k = 0; k < 3; k++) { const j = I ? I[p.ta * 3 + k] : p.ta * 3 + k; for (let c = 0; c < 3; c++) q[k * 3 + c] = P[j * 3 + c] + o[c]; }
      const h = ((q[0] + q[3] + q[6]) * mu[0] + (q[1] + q[4] + q[7]) * mu[1] + (q[2] + q[5] + q[8]) * mu[2]) / 3;
      return { point: [0, 1, 2].map((c) => u[c] * cx + v[c] * cy + mu[c] * h) };
    }
  }
  return null;
}

/** the highest (ahead2) / lowest (behind2) point of a body's triangle t, moved by o, along mu */
const zero3 = [0, 0, 0];
function hTri(body, t, o, mu, hi) {
  const I = body.I, P = body.P;
  let h = hi ? -Infinity : Infinity;
  for (let k = 0; k < 3; k++) {
    const i = I ? I[t * 3 + k] : t * 3 + k;
    const x = (P[i * 3] + o[0]) * mu[0] + (P[i * 3 + 1] + o[1]) * mu[1] + (P[i * 3 + 2] + o[2]) * mu[2];
    h = hi ? Math.max(h, x) : Math.min(h, x);
  }
  return h;
}
const ahead2 = (body, t, o, mu) => hTri(body, t, o, mu, true), behind2 = (body, t, o, mu) => hTri(body, t, o, mu, false);

const DEG = Math.PI / 180;
/** a path: times ts (sorted) and at(t) -> [x, y, z]. Its pieces of (nearly) one direction: the faces that count are
 *  those facing any direction of the piece. */
function pathRuns(ts, P, breaks = null) {
  const runs = [];
  let cur = null;
  for (let k = 0; k + 1 < ts.length; k++) {
    if (breaks && breaks.has(ts[k])) cur = null; // a step starts or ends here: a piece of its own
    const dx = P[k + 1][0] - P[k][0], dy = P[k + 1][1] - P[k][1], dz = P[k + 1][2] - P[k][2], L = Math.hypot(dx, dy, dz);
    if (!(L > 1e-12)) continue;
    const d = [dx / L, dy / L, dz / L];
    if (cur && cur.k1 === k && d[0] * cur.first[0] + d[1] * cur.first[1] + d[2] * cur.first[2] >= Math.cos(6 * DEG)) {
      cur.k1 = k + 1; cur.sum[0] += dx; cur.sum[1] += dy; cur.sum[2] += dz; cur.dirs.push(d);
    } else runs.push((cur = { k0: k, k1: k + 1, first: d, sum: [dx, dy, dz], dirs: [d] }));
  }
  for (const r of runs) {
    const L = Math.hypot(r.sum[0], r.sum[1], r.sum[2]), mu = [r.sum[0] / L, r.sum[1] / L, r.sum[2] / L];
    let spread = 0;
    for (const d of r.dirs) spread = Math.max(spread, Math.acos(Math.min(1, d[0] * mu[0] + d[1] * mu[1] + d[2] * mu[2])));
    r.f = { mu, ca: Math.cos(Math.acos(GRAZE) + 1.5 * spread) };
    r.straight = spread < 1e-6;
  }
  return runs;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
/** lets the page breathe: every sliceMs of work a pause (true: stop, opt.shouldStop said so) */
function pacer(opt) {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < (opt.sliceMs || 12)) return false;
    await tick();
    last = performance.now();
    return !!(opt.shouldStop && opt.shouldStop());
  };
}

/** walk A along path (relative to B, both where they are assembled) -> null (no collision), or
 *  { t, kind: 'collision' | 'unchecked' | 'stopped', point (B's frame) } at the first time A runs into B.
 *  opt: gap (mm), lateral (mm), maxLooks (per pair: beyond it the rest of the path is 'unchecked'); pace: pacer(). */
export const MIN_GAP = 1e-4; // mm: faces must have some room to touch in (with none, a step could pass the contact)
export { clipTri as _clipTri }; // (for the tests)
/** the overlap ignored between two parts: at most a tenth of the thinner part's smallest size (the tessellation's
 *  error shrinks with the part; a thin layer seen edge-on is no wider than its thickness) */
export function lateralOf(A, B, lateral, gap) {
  const t = Math.min(A.box.max.x - A.box.min.x, A.box.max.y - A.box.min.y, A.box.max.z - A.box.min.z,
    B.box.max.x - B.box.min.x, B.box.max.y - B.box.min.y, B.box.max.z - B.box.min.z);
  return Math.max(gap, Math.min(lateral || 0, 0.1 * t));
}
export async function walkPath(A, B, path, opt, pace = null) {
  const { maxLooks = 3000 } = opt, gap = Math.max(opt.gap || 0, MIN_GAP), lateral = lateralOf(A, B, opt.lateral, gap);
  const ts = path.ts, P = ts.map((t) => path.at(t));
  let looks = 0;
  // where the relative motion stops (no step moving them is under way; every such time is also a break, so a piece
  // starts there): coming within gap of such a stop is coming to rest against the other part, not running into it
  const stops = path.stops || [ts[ts.length - 1]];
  let skipTo = -Infinity;
  for (const run of pathRuns(ts, P, path.breaks)) {
    if (ts[run.k0] < skipTo) continue; // the rest of a motion that came to rest
    // the faces that matter on this piece never come within gap of each other: nothing to look at
    const fa = frontBox(A, run.f, 1), fb = frontBox(B, run.f, -1);
    if (fa.isEmpty() || fb.isEmpty()) continue;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let k = run.k0; k <= run.k1; k++) for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], P[k][c]); hi[c] = Math.max(hi[c], P[k][c]); }
    const m = gap + 1e-6 * (Math.abs(hi[0] - lo[0]) + Math.abs(hi[1] - lo[1]) + Math.abs(hi[2] - lo[2])); // and the bow of a curved piece
    if (fa.min.x + lo[0] > fb.max.x + m || fa.max.x + hi[0] < fb.min.x - m || fa.min.y + lo[1] > fb.max.y + m || fa.max.y + hi[1] < fb.min.y - m
      || fa.min.z + lo[2] > fb.max.z + m || fa.max.z + hi[2] < fb.min.z - m) continue;
    // along the path from (k, t, p) by at most `budget` of its length (each sample is a point the path passes)
    const ahead = (k, t, p, budget) => {
      for (;;) {
        const q = P[k + 1], L = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
        if (L <= budget) {
          budget -= L; k++; t = ts[k]; p = q;
          if (k >= run.k1) return { k, t, p };
          continue;
        }
        let lo = t, hi = ts[k + 1];
        for (let it = 0; it < 40; it++) {
          const mid = (lo + hi) / 2, m = path.at(mid);
          if (Math.hypot(m[0] - p[0], m[1] - p[1], m[2] - p[2]) <= budget) lo = mid; else hi = mid;
        }
        if (lo <= t) lo = Math.min(hi, t + (ts[k + 1] - t) * 1e-6);
        return { k, t: lo, p: path.at(lo) };
      }
    };
    // on a straight piece, faces that do not overlap seen along the motion never will: when none of the faces within
    // `band` overlap so, it goes on as far as the faces beyond the band allow (a part sliding past another it touches
    // - a screw by the rim of a hole - takes steps of the band, not of what is just beyond gap). Else -1: small steps.
    // The band widens (x4, a few times) while faces lie just beyond it and still none overlap.
    const band = 4 * gap;
    const bandStep = () => {
      if (!run.straight) return -1;
      const f = { mu: run.f.mu, ca: GRAZE };
      let s = -1;
      for (let w = band, i = 0; i < 5; i++, w *= 4) {
        const all = nearPairs(A, B, p, f, w);
        if (all.length >= 4000) break;
        // a face of B wholly behind A's (along the motion) is never reached going on: not in the way
        const pairs = all.filter((q) => ahead2(B, q.tb, zero3, f.mu) >= behind2(A, q.ta, p, f.mu) - gap);
        if (overlapBlock(A, B, p, f.mu, pairs, lateral, true)) break;
        const d3 = frontDistance(A, B, p, run.f, 0, w);
        s = Number.isFinite(d3) ? d3 - gap / 2 : Infinity;
        if (s >= 4 * w) break; // the next faces are well beyond: no need to look wider
      }
      return s;
    };
    let k = run.k0, t = ts[k], p = P[k];
    const tEnd = ts[run.k1];
    while (t < tEnd) {
      if (++looks > maxLooks) return { t, kind: 'unchecked', point: null, looks };
      if (pace && await pace()) return { t, kind: 'stopped', point: null, looks };
      const d = frontDistance(A, B, p, run.f, gap);
      if (!Number.isFinite(d)) break; // nothing faces anything on this piece
      let next, s;
      if (d <= gap) {
        // within reach of where the motion stops, it only comes to rest against the other part (a piece that ends
        // because another step starts or the direction turns goes on: not a stop)
        const tau = stops.find((x) => x > t);
        if (tau !== undefined) {
          let rest = Math.hypot(P[k + 1][0] - p[0], P[k + 1][1] - p[1], P[k + 1][2] - p[2]);
          for (let q = k + 1; q + 1 < P.length && ts[q] < tau && rest <= gap; q++) rest += Math.hypot(P[q + 1][0] - P[q][0], P[q + 1][1] - P[q][1], P[q + 1][2] - P[q][2]);
          if (rest <= gap) { skipTo = tau; break; }
        }
        // touching: on a little at a time. Whether it runs into the other part is judged by where it goes from here
        // (the piece's widened set of faces only bounds the distance: on a curve it also holds faces moving apart)
        const probe = ahead(k, t, p, Math.max(lateral / 2, gap));
        const v = [probe.p[0] - p[0], probe.p[1] - p[1], probe.p[2] - p[2]], L = Math.hypot(v[0], v[1], v[2]);
        if (L > 0) {
          const f = { mu: [v[0] / L, v[1] / L, v[2] / L], ca: GRAZE };
          const hit = overlapBlock(A, B, p, f.mu, nearPairs(A, B, p, f, gap), lateral);
          if (hit) return { t, kind: 'collision', point: hit.point, looks };
        }
        // these touching faces do not block it, and seen along a straight motion their overlap does not change as it
        // goes: on as far as the other faces allow (a thin wall just behind the contact is not passed over) - and,
        // as the path may bend, only as far as it stays within gap/2 of the straight line it starts along (a side
        // contact must not be turned into, unseen)
        let b = bandStep();
        if (b < 0) { const d2 = frontDistance(A, B, p, run.f, 0, gap); b = Number.isFinite(d2) ? d2 - gap / 2 : Infinity; }
        if (L > 0) {
          const m = [v[0] / L, v[1] / L, v[2] / L];
          const dev = (q) => {
            const w = [q[0] - p[0], q[1] - p[1], q[2] - p[2]], a = w[0] * m[0] + w[1] * m[1] + w[2] * m[2];
            return Math.hypot(w[0] - a * m[0], w[1] - a * m[1], w[2] - a * m[2]) + Math.max(0, -a);
          };
          const worst = (nx) => {
            let w = dev(nx.p);
            for (let q = k + 1; q <= nx.k && q < P.length; q++) w = Math.max(w, dev(P[q]));
            for (let i = 1; i < 8; i++) w = Math.max(w, dev(path.at(t + ((nx.t - t) * i) / 8)));
            return w;
          };
          if (worst(ahead(k, t, p, b)) > gap / 2) {
            let rest = Math.hypot(P[k + 1][0] - p[0], P[k + 1][1] - p[1], P[k + 1][2] - p[2]);
            for (let q = k + 1; q < run.k1; q++) rest += Math.hypot(P[q + 1][0] - P[q][0], P[q + 1][1] - P[q][1], P[q + 1][2] - P[q][2]);
            let lo = gap / 2, hi = Math.min(b, rest); // within gap/2 of the path it cannot leave the line by more
            for (let it = 0; it < 30 && hi - lo > gap / 8; it++) { const mid = (lo + hi) / 2; if (worst(ahead(k, t, p, mid)) <= gap / 2) lo = mid; else hi = mid; }
            b = lo;
          }
        }
        next = ahead(k, t, p, b);
      } else if (d <= band && (s = bandStep()) > d - gap / 2) next = ahead(k, t, p, s); // close, sliding past
      else next = ahead(k, t, p, d - gap / 2); // nothing can touch before this
      ({ k, t, p } = next);
    }
  }
  return null;
}

/** the whole plan. bodies: Map key -> body (the parts that take part: visible ones). steps: a checked plan (explode.js)
 *  whose parts are keys; progress(step, t) from explode.js. Returns { issues, pairs, ms, stopped }:
 *  issues: [{ step, mover, obstacle, t, point (where it is drawn at t), kind }] - one per step and pair of parts,
 *  the first time they meet. opt: gap, lateral, shouldStop(), onProgress(done, total), sliceMs. */
export async function checkPlan(bodies, steps, progress, opt) {
  const t0 = performance.now();
  const sig = new Map();
  steps.forEach((s, i) => { for (const k of s.parts) if (bodies.has(k)) { let a = sig.get(k); if (!a) sig.set(k, (a = [])); a.push(i); } });
  const all = [...bodies.values()];
  const offAt = (list, t) => { // offset of a part in these steps at t
    let x = 0, y = 0, z = 0;
    for (const i of list) { const s = steps[i], k = progress(s, t) * s.dist; x += s.dir[0] * k; y += s.dir[1] * k; z += s.dir[2] * k; }
    return [x, y, z];
  };
  const gap = Math.max(opt.gap || 0, MIN_GAP), pace = pacer(opt);
  // groups of parts that move the same (by the same steps): parts of one group never move relative to each other
  const groups = new Map();
  for (const b of all) {
    const sg = sig.get(b.key) || [], key = sg.join(',');
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { sg, list: [], box: new THREE.Box3() }));
    g.list.push(b); g.box.union(b.box);
  }
  const G = [...groups.values()], pairs = [];
  let n = 0;
  for (let gi = 0; gi < G.length; gi++) {
    const ga = G[gi];
    if (!ga.sg.length) continue;
    for (let gj = 0; gj < G.length; gj++) {
      const gb = G[gj];
      if ((++n & 1023) === 0 && await pace()) return { issues: [], pairs: pairs.length, ms: performance.now() - t0, stopped: true };
      if (gj === gi || (gb.sg.length && gj < gi)) continue; // both move: once
      const only = [...ga.sg.filter((i) => !gb.sg.includes(i)).map((i) => [i, 1]), ...gb.sg.filter((i) => !ga.sg.includes(i)).map((i) => [i, -1])];
      // where A can be relative to B over the plan (each step adds between 0 and all of its way)
      const lo = [0, 0, 0], hi = [0, 0, 0];
      for (const [i, sgn] of only) for (let c = 0; c < 3; c++) { const v = sgn * steps[i].dir[c] * steps[i].dist; lo[c] += Math.min(0, v); hi[c] += Math.max(0, v); }
      const apart = (a, b) => a.min.x + lo[0] > b.max.x + gap || a.max.x + hi[0] < b.min.x - gap || a.min.y + lo[1] > b.max.y + gap
        || a.max.y + hi[1] < b.min.y - gap || a.min.z + lo[2] > b.max.z + gap || a.max.z + hi[2] < b.min.z - gap;
      if (apart(ga.box, gb.box)) continue;
      for (const A of ga.list) {
        if (apart(A.box, gb.box)) continue;
        for (const B of gb.list) {
          if ((++n & 4095) === 0 && await pace()) return { issues: [], pairs: pairs.length, ms: performance.now() - t0, stopped: true };
          if (!apart(A.box, B.box)) pairs.push({ A, B, only });
        }
      }
    }
  }
  const issues = [];
  let stopped = false, shown = performance.now();
  for (let n = 0; n < pairs.length; n++) {
    if (await pace()) { stopped = true; break; }
    if (opt.onProgress && performance.now() - shown > 100) { opt.onProgress(n, pairs.length); shown = performance.now(); }
    const { A, B, only } = pairs[n], pt0 = opt.onPairDone ? performance.now() : 0;
    const ia = only.filter(([, sg]) => sg > 0).map(([i]) => i), ib = only.filter(([, sg]) => sg < 0).map(([i]) => i);
    const tsSet = new Set(), bounds = new Set();
    for (const [i] of only) {
      const s = steps[i], e = s.start + s.dur;
      bounds.add(s.start); bounds.add(e);
      for (let q = 0; q < 48; q++) tsSet.add(s.start + (s.dur * q) / 48);
      tsSet.add(e);
    }
    const ts = [...tsSet].sort((x, y) => x - y), B2 = [...bounds].sort((x, y) => x - y);
    const stops = B2.filter((x) => !only.some(([i]) => steps[i].start < x && x < steps[i].start + steps[i].dur)); // nothing under way
    const at = (t) => { const a = offAt(ia, t), b = offAt(ib, t); return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; };
    // the first collision of each step: after one, on from where the steps moving them next start or end
    const told = new Set();
    for (let from = -Infinity; ;) {
      const sub = ts.filter((t) => t >= from);
      if (sub.length < 2) break;
      const r = await walkPath(A, B, { ts: sub, at, breaks: bounds, stops }, opt, pace);
      if (r && r.kind === 'stopped') { stopped = true; break; }
      if (!r) break;
      // the steps that move them from there on (a step that has just ended does not)
      let act = only.filter(([i]) => steps[i].start <= r.t && r.t < steps[i].start + steps[i].dur);
      if (!act.length) act = only.filter(([i]) => steps[i].start < r.t && r.t <= steps[i].start + steps[i].dur);
      if (!act.length) act = only;
      const ob = offAt(sig.get(B.key) || [], r.t);
      const point = r.point ? [r.point[0] + ob[0], r.point[1] + ob[1], r.point[2] + ob[2]] : null;
      for (const [i, sg] of act) {
        if (told.has(i)) continue;
        told.add(i);
        issues.push({ step: i, mover: sg > 0 ? A.key : B.key, obstacle: sg > 0 ? B.key : A.key, t: r.t, point, kind: r.kind });
      }
      if (r.kind !== 'collision') break;
      const nb = B2.find((b) => b > r.t);
      if (nb === undefined) break;
      from = nb;
    }
    if (opt.onPairDone) opt.onPairDone(A.key, B.key, performance.now() - pt0);
    if (stopped) break;
  }
  if (opt.onProgress) opt.onProgress(pairs.length, pairs.length);
  return { issues, pairs: pairs.length, ms: performance.now() - t0, stopped };
}

/** how far the bodies of `group` can go along dir (unit) from where they are (offs: key -> [x, y, z], missing: as
 *  assembled) before one runs into one of `others`, up to dist. Returns { travel, free, blocker, point, unsure }
 *  (unsure: a pair took too many looks to finish; null when stopped). */
export async function freeTravel(group, others, offs, dir, dist, opt) {
  const z = [0, 0, 0], off = (b) => offs.get(b.key) || z;
  let travel, blocker = null, point = null, unsure = false, n = 0;
  const pace = opt.pace || pacer(opt), g = Math.max(opt.gap || 0, MIN_GAP);
  /** every pair up to `limit` (travel ends as the shortest way any pair can go); false: stopped */
  const scan = async (limit) => {
    travel = limit;
    for (let ai = 0; ai < group.length; ai++) {
      const A = group[ai], oa = off(A);
      if (opt.onScan) opt.onScan(ai, group.length);
      for (const B of others) {
        if ((++n & 255) === 0 && await pace()) return false;
        const ob = off(B), base = [oa[0] - ob[0], oa[1] - ob[1], oa[2] - ob[2]];
        const e = [dir[0] * travel, dir[1] * travel, dir[2] * travel];
        if (A.box.min.x + base[0] + Math.min(0, e[0]) > B.box.max.x + g || A.box.max.x + base[0] + Math.max(0, e[0]) < B.box.min.x - g
          || A.box.min.y + base[1] + Math.min(0, e[1]) > B.box.max.y + g || A.box.max.y + base[1] + Math.max(0, e[1]) < B.box.min.y - g
          || A.box.min.z + base[2] + Math.min(0, e[2]) > B.box.max.z + g || A.box.max.z + base[2] + Math.max(0, e[2]) < B.box.min.z - g) continue;
        if (await pace()) return false;
        // opt.memo: what is known of this pair (A, B, the way, their offset) from an earlier look - the walk is not
        // done again, and goes on from where it was clear up to when it needs to go farther
        let c = null, r;
        if (opt.memo) {
          let mb = opt.memo.get(A);
          if (!mb) opt.memo.set(A, (mb = new Map()));
          let mk = mb.get(B);
          if (!mk) mb.set(B, (mk = new Map()));
          const key = `${dir[0]},${dir[1]},${dir[2]}|${base[0]},${base[1]},${base[2]}`;
          c = mk.get(key);
          if (!c) mk.set(key, (c = { clear: 0, end: null }));
        }
        if (c && c.end && c.end.t <= travel) r = c.end; // it meets B (or was left unchecked) within the way
        else if (c && c.clear >= travel) r = null; // clear that far
        else {
          r = await walkPath(A, B, { ts: [c ? c.clear : 0, travel], at: (s) => [base[0] + dir[0] * s, base[1] + dir[1] * s, base[2] + dir[2] * s] }, opt, pace);
          if (r && r.kind === 'stopped') return false;
          if (c) { if (r) { c.end = r; c.clear = r.t; } else c.clear = travel; }
        }
        if (r && r.kind === 'unchecked') unsure = true;
        else if (r && r.t < travel) { travel = r.t; blocker = B.key; point = r.point ? [r.point[0] + ob[0], r.point[1] + ob[1], r.point[2] + ob[2]] : null; }
        if (travel <= 0) return true;
      }
    }
    return true;
  };
  // first a short way for every pair: a part held where it is (the usual answer) is found without walking the long
  // way of every other pair first (nor far along the parts it slides past); then, if nothing holds it there, farther
  for (const lim of [Math.min(dist, g * 20), Math.min(dist, Math.max(dist * 0.05, g * 100)), dist]) {
    if (!await scan(lim)) return null;
    if (blocker || lim >= dist) break;
  }
  return { travel, free: !blocker, blocker, point, unsure };
}

/** an order to take an assembly apart (자동 분해 순서), greedily, looking again after every unit that comes out.
 *  units: [{ id, bodies, dirs: [{ dir: unit vector, pref }] }] - rigid groups that come out as one (a sub-assembly).
 *  fixed: bodies that stay where they are (the base). opt: gap, lateral, margin (mm past the rest of the assembly),
 *  parked ([{ bodies, off }]: units out already, where they are), shouldStop(), onProgress(done, total),
 *  onStatus({ phase: 'look' | 'wave' | 'push', i, n (the unit i of n looked at in this round), ids (its ids), dir,
 *  sub (0..1: how far the look at it is) }) - what it is doing now (often: the caller shows it as it likes).
 *  Each round, every unit left tries its directions: does it get past the rest (the units left, the fixed ones)
 *  without running into anything - those left, the fixed ones, and the units already out where they were put? Of the
 *  ones that can, the one that needs to go the shortest way (weighted by its direction's pref: up first) comes out
 *  and stays out there, together (in one step) with the others that can go the same way as far at the same time. When none can, two units that block each other are put together and tried as one (the
 *  smallest such pair first); when only fixed parts block them, they are stuck.
 *  A unit held only by units already out that went its way is not stuck: those are pushed on farther that way (their
 *  step goes farther; the way on is checked like any other) to make room.
 *  opt.start (key -> [x, y, z]): where the units and the fixed bodies are when it starts, if not where they were
 *  assembled (a group that came out together, taken apart where it was put). The dists are from there.
 *  Returns { order: [{ ids, groups (the units in the step: ids of each), dir, dist, unsure }], stuck: [{ ids, blockers: [ids | 'fixed' | 'parked'] }], stopped }. */
export async function autoSequence(units, fixed, opt) {
  const offs = new Map(opt.start || []);
  const at = (x) => { const o = offs.get(x.key); return o ? x.box.clone().translate(new THREE.Vector3(o[0], o[1], o[2])) : x.box; };
  const boxOf = (bodies) => { const b = new THREE.Box3(); for (const x of bodies) b.union(at(x)); return b; }; // where they are now
  const mk = (id, ids, bodies, dirs) => ({ id, ids, bodies, dirs, box: boxOf(bodies) });
  let rem = units.filter((u) => u.bodies.length).map((u) => mk(u.id, [u.id], u.bodies, u.dirs));
  const fixedBox = fixed.map(at);
  const total = rem.length, owner = new Map(), order = [], parked = [];
  for (const u of rem) for (const b of u.bodies) owner.set(b.key, u);
  for (const p of opt.parked || []) { // units out already (an earlier search): where they were put
    for (const b of p.bodies) offs.set(b.key, p.off);
    const u = { id: null, ids: ['parked'], bodies: p.bodies, dirs: [], box: boxOf(p.bodies) };
    parked.push(u);
    for (const b of p.bodies) owner.set(b.key, u);
  }
  const moveBy = (bodies, v) => { for (const b of bodies) { const o = offs.get(b.key) || [0, 0, 0]; offs.set(b.key, [o[0] + v[0], o[1] + v[1], o[2] + v[2]]); } };
  const cache = new Map(); // unit -> [entry per direction]
  let nextId = 0;
  const along = (box, m, hi) => { // farthest (hi) / nearest corner of a box along m
    let v = 0;
    for (const [c, k] of [['x', 0], ['y', 1], ['z', 2]]) { const a = box.min[c] * m[k], b = box.max[c] * m[k]; v += hi ? Math.max(a, b) : Math.min(a, b); }
    return v;
  };
  /** how far u must go along m to be past what is in its way (the units left and the fixed parts that overlap it seen
   *  along m) and a margin (base), and how far it goes to leave room for the units behind it that come out the same
   *  way later (D: a margin more for each, at most three: a plate over a hundred screws is not sent a hundred margins
   *  away; one that comes out later and finds it in the way goes another way or stops short) */
  const need = (u, m) => {
    const [a, b] = basis(m), span = (box, w) => [along(box, w, false), along(box, w, true)];
    const ua = span(u.box, a), ub = span(u.box, b), u0 = along(u.box, m, false);
    const over = (box) => { const va = span(box, a), vb = span(box, b); return va[0] < ua[1] && va[1] > ua[0] && vb[0] < ub[1] && vb[1] > ub[0]; };
    let far = -Infinity, behind = 0;
    for (const f of fixedBox) if (over(f)) far = Math.max(far, along(f, m, true));
    for (const v of rem) {
      if (v === u || !over(v.box)) continue;
      far = Math.max(far, along(v.box, m, true));
      if (along(v.box, m, false) < u0) behind++;
    }
    const base = (far > -Infinity ? Math.max(0, far - u0) : 0) + opt.margin;
    return { base, D: base + Math.min(behind, 3) * opt.margin };
  };
  // one pacer for the whole search (the page keeps breathing); the pair walks remembered (the bodies left are where
  // they were assembled, the ones out where they were put: a pair looked at again is the same pair)
  let cur = null;
  const tell = (phase, i, n, u, m) => { if (opt.onStatus) opt.onStatus((cur = { phase, i, n, ids: u.ids, dir: m, sub: 0 })); };
  const pace = pacer(opt), fopt = { ...opt, pace, memo: new Map(), onScan: (k, n) => { if (cur && opt.onStatus) { cur.sub = k / n; opt.onStatus(cur); } } };
  const breathe = async () => { if (await pace()) throw STOPPED; };
  const free = async (u, others, m, D) => {
    const r = await freeTravel(u.bodies, others, offs, m, D, fopt);
    if (!r) throw STOPPED;
    return r;
  };
  const who = (key) => (key == null ? null : owner.get(key) || 'fixed');
  const same = (p, q) => p.every((c, i) => Math.abs(c - q[i]) < 1e-9);
  /** a unit held by units out already that went the way it would go: push them on that way, past where it will end
   *  (all of their step: it moves as one), farthest first; each push checked against everything where it is now.
   *  True when it pushed (the units may get out now: every look is taken again). */
  const pushOn = async () => {
    const cands = [];
    for (const u of rem) {
      const es = cache.get(u) || [];
      u.dirs.forEach((d, di) => {
        const e = es[di], p = e && e.byParked && e.blocker;
        if (p && p.step != null) cands.push({ u, m: d.dir, score: need(u, d.dir).base * d.pref });
      });
    }
    cands.sort((x, y) => x.score - y.score);
    const g = Math.max(opt.gap || 0, MIN_GAP), far = 50 * opt.margin;
    const shift = (box, d, by) => box.clone().translate(new THREE.Vector3(d[0] * by, d[1] * by, d[2] * by));
    const inLine = (p, q, w) => { // p and q overlap seen along w
      const [a, b] = basis(w);
      return along(p, a, false) < along(q, a, true) && along(p, a, true) > along(q, a, false) && along(p, b, false) < along(q, b, true) && along(p, b, true) > along(q, b, false);
    };
    for (const [ci, { u, m }] of cands.slice(0, 8).entries()) {
      await breathe();
      tell('push', ci, Math.min(cands.length, 8), u, m);
      // the steps with a unit in its way (or in the way of one pushed on), and how much farther each has to go on
      // its own way: one that went the same way, past where the one behind it ends (only one farther on is pushed:
      // two side by side would push each other on for ever); one that went another way, out of the room the other
      // sweeps; and a margin
      const ways = parked.filter((p) => p.step != null).map((p) => ({ p, box: boxOf(p.bodies), d: order[p.step].dir }));
      const D = need(u, m).D, extra = new Map();
      const movers = [{ from: u.box, to: shift(u.box, m, D), d: m, step: null }];
      let settled = false;
      for (let it = 0; it < 64 && !settled; it++) {
        settled = true;
        for (const { p, box, d } of ways) {
          const e0 = extra.get(p.step) || 0, now = shift(box, d, e0);
          for (const q of movers) {
            if (q.step === p.step) continue;
            let by;
            if (same(d, q.d)) {
              if (!inLine(box, q.from, d) || along(box, d, false) <= along(q.from, d, false)) continue;
              by = along(q.to, d, true) + opt.margin - along(box, d, false);
            } else {
              const sw = q.from.clone().union(q.to).expandByScalar(g);
              if (!sw.intersectsBox(now)) continue;
              by = along(sw, d, true) + opt.margin - along(box, d, false);
            }
            if (by > e0 + 1e-9) { extra.set(p.step, by); settled = false; break; }
          }
        }
        movers.length = 1;
        for (const { p, box, d } of ways) if (extra.has(p.step)) movers.push({ from: box, to: shift(box, d, extra.get(p.step)), d, step: p.step });
      }
      if (!settled || !extra.size || [...extra.values()].some((v) => v > far)) continue;
      // push them, each when its way on is free (the ones farther on first: tried again while any moves)
      const todo = [...extra.keys()], done2 = [];
      for (let moved = true; todo.length && moved;) {
        moved = false;
        for (const s of [...todo]) {
          const mine = parked.filter((p) => p.step === s), mineB = new Set(mine.flatMap((p) => p.bodies));
          const others = [...fixed];
          for (const x of rem) others.push(...x.bodies);
          for (const p of parked) for (const bd of p.bodies) if (!mineB.has(bd)) others.push(bd);
          const by = extra.get(s), d = order[s].dir;
          let ok = true;
          for (const w of mine) { const r = await free(w, others, d, by); if (!r.free) { ok = false; break; } }
          if (!ok) continue;
          const v = [d[0] * by, d[1] * by, d[2] * by];
          for (const w of mine) moveBy(w.bodies, v);
          order[s].dist += by;
          done2.push([s, mine, v, by]);
          todo.splice(todo.indexOf(s), 1);
          moved = true;
        }
      }
      if (!todo.length) { cache.clear(); return true; }
      for (const [s, mine, v, by] of done2.reverse()) { for (const w of mine) moveBy(w.bodies, v.map((c) => -c)); order[s].dist -= by; } // undone
    }
    return false;
  };
  let pushes = 0;
  try {
    let done = 0;
    while (rem.length) {
      if (opt.onProgress) opt.onProgress(done, total);
      let best = null;
      for (const [ui, u] of rem.entries()) {
        await breathe();
        let es = cache.get(u);
        if (!es) cache.set(u, (es = []));
        // its directions by what they would score at best (the way out and its pref): the first free one is its best,
        // and one that cannot beat the best so far is not looked at
        const tries = u.dirs.map((d, di) => ({ di, ...d, ...need(u, d.dir) })).sort((x, y) => x.base * x.pref - y.base * y.pref);
        for (const { di, dir: m, pref, base, D } of tries) {
          if (best && base * pref >= best.score) break;
          let e = es[di];
          // what blocked it where it was assembled has come out (or was put together with another): look again.
          // (A unit already out stays where it was put: what it blocks stays blocked.)
          if (e && e.blocker && e.blocker !== 'fixed' && !e.byParked && !rem.includes(e.blocker)) e = null;
          if (!e || (!e.blocker && D > e.tested)) {
            const others = [...fixed];
            for (const v of rem) if (v !== u) others.push(...v.bodies);
            for (const p of parked) others.push(...p.bodies);
            tell('look', ui, rem.length, u, m);
            const r = await free(u, others, m, D);
            const bl = r.free ? null : who(r.blocker);
            e = es[di] = { reach: r.free ? D : r.travel, tested: D, blocker: bl, unsure: r.unsure, seen: parked.length, byParked: parked.includes(bl) };
          } else if (e.reach >= base && e.seen < parked.length) {
            // free so far: only the units put out since could be in its way now
            tell('look', ui, rem.length, u, m);
            const r = await free(u, parked.slice(e.seen).flatMap((p) => p.bodies), m, D);
            if (!r.free && r.travel < e.reach) { e.reach = r.travel; e.blocker = who(r.blocker); e.byParked = true; } // (what held it before still does)
            e.unsure = e.unsure || r.unsure;
            e.seen = parked.length;
          }
          if (e.reach >= base) { // out of the way; as far as D when that is free, else short of what is there
            const score = base * pref, go = e.reach >= D ? D : Math.max(base, e.reach - opt.margin / 2);
            if (!best || score < best.score) best = { u, m, D: go, score, unsure: e.unsure };
            break;
          }
        }
      }
      if (best) {
        const { u, m, D } = best;
        // the others that can come out the same way at the same time (one step): never in line with one of them
        // along m (so they cannot meet), out of the way within D, and free for D with everything else in place
        const wave = [u], [a, b] = basis(m), span = (box, w) => [along(box, w, false), along(box, w, true)];
        const inLine = (p, q) => { const pa = span(p, a), qa = span(q, a), pb = span(p, b), qb = span(q, b); return pa[0] < qa[1] && pa[1] > qa[0] && pb[0] < qb[1] && pb[1] > qb[0]; };
        let unsure = !!best.unsure;
        for (const [vi, v] of rem.entries()) {
          await breathe();
          if (v === u || !v.dirs.some((d) => d.dir.every((c, i) => Math.abs(c - m[i]) < 1e-9))) continue;
          if (wave.some((w) => inLine(v.box, w.box)) || need(v, m).base > D) continue;
          const others = [...fixed];
          for (const x of rem) if (x !== v) others.push(...x.bodies);
          for (const p of parked) others.push(...p.bodies);
          tell('wave', vi, rem.length, v, m);
          const r = await free(v, others, m, D);
          if (r.free) { wave.push(v); unsure = unsure || r.unsure; if (opt.onProgress) opt.onProgress(done + wave.length, total); }
        }
        rem = rem.filter((v) => !wave.includes(v));
        for (const w of wave) { parked.push(w); w.step = order.length; moveBy(w.bodies, [m[0] * D, m[1] * D, m[2] * D]); }
        order.push({ ids: wave.flatMap((w) => w.ids), groups: wave.map((w) => w.ids), dir: m, dist: D, unsure });
        done += wave.reduce((n, w) => n + w.ids.length, 0);
        continue;
      }
      if (pushes < 2 * total + 4 && await pushOn()) { pushes++; continue; }
      // none can come out: put two that block each other together (the smallest pair), or stop
      let pair = null;
      for (const u of rem) for (const e of cache.get(u) || []) {
        if (!e || !e.blocker || e.blocker === 'fixed' || !rem.includes(e.blocker)) continue;
        const v = e.blocker, vol = u.box.clone().union(v.box).getSize(new THREE.Vector3());
        const size = vol.x * vol.y * vol.z;
        if (!pair || size < pair.size) pair = { u, v, size };
      }
      if (!pair) {
        const stuck = rem.map((u) => ({ ids: u.ids, blockers: [...new Set((cache.get(u) || []).filter(Boolean).map((e) => (e.blocker === 'fixed' ? 'fixed' : e.blocker ? e.blocker.ids : null)).filter(Boolean).flat())] }));
        return { order, stuck, stopped: false };
      }
      const dirs = [];
      for (const d of [...pair.u.dirs, ...pair.v.dirs]) {
        const same = dirs.find((x) => x.dir.every((c, i) => Math.abs(c - d.dir[i]) < 1e-9));
        if (same) same.pref = Math.min(same.pref, d.pref); else dirs.push({ ...d });
      }
      const M = mk(`m${nextId++}`, [...pair.u.ids, ...pair.v.ids], [...pair.u.bodies, ...pair.v.bodies], dirs);
      for (const b of M.bodies) owner.set(b.key, M);
      rem = [...rem.filter((x) => x !== pair.u && x !== pair.v), M];
    }
    if (opt.onProgress) opt.onProgress(total, total);
    return { order, stuck: [], stopped: false };
  } catch (e) {
    if (e === STOPPED) return { order, stuck: [], stopped: true };
    throw e;
  }
}
const STOPPED = new Error('stopped');
