/* STEP splitter: cuts one big STEP file into several smaller STEP files that OpenCascade can read one after another.
 *
 * occt-import-js runs in 32-bit WASM with a 2 GB heap. A file with a lot of B-rep data (e.g. a 70 MB surface model
 * of an imported board) fills that heap while it is meshed; OCCT then gives up quietly and returns the product
 * tree with no triangles at all. Read in pieces, every piece stays well under the limit.
 *
 * How: the geometry "units" are the shape items of the shape representations (solids, and the single shells of a
 * shell/face based surface model). Each piece holds the whole product structure (products, shape representations,
 * placements, assembly relations, units, contexts, styles) and the geometry of only some units; the units of the
 * other pieces are taken out of the representations' item lists (and their styles out of the presentation).
 * Every piece therefore gives the same product tree, each with a part of the meshes; merge() puts them together.
 *
 * Works on the bytes (names stay byte for byte as they were) and only rewrites lists of #references.
 * Works in a worker (self.StepSplit) and in Node (module.exports).
 */
(function (G) {
  const SOLID = new Set(['MANIFOLD_SOLID_BREP', 'BREP_WITH_VOIDS', 'FACETED_BREP', 'GEOMETRIC_SET', 'GEOMETRIC_CURVE_SET']);
  const SURFACE_MODEL = new Set(['SHELL_BASED_SURFACE_MODEL', 'FACE_BASED_SURFACE_MODEL']);
  // entities that only describe geometry items (colors, layers, visibility, PMI links): they never pull geometry in
  const DECORATOR = /(^|_)STYLED_ITEM$|^PRESENTATION_LAYER_ASSIGNMENT$|^INVISIBILITY$|^GEOMETRIC_ITEM_SPECIFIC_USAGE$|^ITEM_IDENTIFIED_REPRESENTATION_USAGE$/;
  const isRep = (t) => /(^|_)SHAPE_REPRESENTATION$/.test(t) && t !== 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION';

  const C_HASH = 35, C_QUOTE = 39, C_LP = 40, C_RP = 41, C_SEMI = 59, C_SLASH = 47, C_STAR = 42, C_EQ = 61, C_COMMA = 44;
  const isDigit = (c) => c >= 48 && c <= 57;
  const isWord = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || isDigit(c) || c === 95 || c === 45;
  const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 13;

  /** entities of the (single) DATA section: positions, types and #references with the list they are in */
  function scan(b) {
    const n = b.length;
    if (n >= 2 ** 31) return null; // positions are kept in Int32 (OCCT could not read such a file anyway)
    let i = 0, dataStart = -1, dataEnd = -1, sections = 0;
    // entity arrays
    let cap = 1 << 16, cnt = 0;
    let eId = new Float64Array(cap), eStart = new Int32Array(cap), eEnd = new Int32Array(cap), eRef0 = new Int32Array(cap), eRefN = new Int32Array(cap), eComplex = new Uint8Array(cap);
    const eType = [];
    let rcap = 1 << 18, rcnt = 0;
    let rId = new Float64Array(rcap), rPos = new Int32Array(rcap), rLen = new Int32Array(rcap), rList = new Int32Array(rcap), rDepth = new Int32Array(rcap);
    const growE = () => {
      cap *= 2;
      const g = (a, T) => { const x = new T(cap); x.set(a); return x; };
      eId = g(eId, Float64Array); eStart = g(eStart, Int32Array); eEnd = g(eEnd, Int32Array); eRef0 = g(eRef0, Int32Array); eRefN = g(eRefN, Int32Array); eComplex = g(eComplex, Uint8Array);
    };
    const growR = () => {
      rcap *= 2;
      const g = (a, T) => { const x = new T(rcap); x.set(a); return x; };
      rId = g(rId, Float64Array); rPos = g(rPos, Int32Array); rLen = g(rLen, Int32Array); rList = g(rList, Int32Array); rDepth = g(rDepth, Int32Array);
    };
    const stack = [];
    while (i < n) {
      // skip whitespace and comments between statements
      const c0 = b[i];
      if (isWs(c0)) { i++; continue; }
      if (c0 === C_SLASH && b[i + 1] === C_STAR) { const e = indexOf2(b, C_STAR, C_SLASH, i + 2); i = e < 0 ? n : e + 2; continue; }
      const st = i;
      const isEntity = c0 === C_HASH && dataStart >= 0 && dataEnd < 0;
      let id = -1, type = '', complex = 0, depth = 0, refs0 = rcnt;
      if (isEntity) {
        let k = i + 1, v = 0;
        while (k < n && isDigit(b[k])) v = v * 10 + (b[k++] - 48);
        id = v;
        while (k < n && isWs(b[k])) k++;
        if (b[k] !== C_EQ) return null;
        k++;
        while (k < n && isWs(b[k])) k++;
        if (b[k] === C_LP) complex = 1;
        else { const ts = k; while (k < n && isWord(b[k])) k++; type = String.fromCharCode.apply(null, b.subarray(ts, k)); }
        i = k;
      }
      stack.length = 0;
      // scan to the closing ';' (outside strings and comments)
      for (;;) {
        if (i >= n) return null;
        const c = b[i];
        if (c === C_QUOTE) { // string, '' is an escaped quote
          i++;
          for (;;) {
            if (i >= n) return null;
            if (b[i] === C_QUOTE) { if (b[i + 1] === C_QUOTE) { i += 2; continue; } i++; break; }
            i++;
          }
          continue;
        }
        if (c === C_SLASH && b[i + 1] === C_STAR) { const e = indexOf2(b, C_STAR, C_SLASH, i + 2); if (e < 0) return null; i = e + 2; continue; }
        if (c === C_SEMI) { i++; break; }
        if (isEntity) {
          if (c === C_LP) { stack.push(i); depth++; }
          else if (c === C_RP) { stack.pop(); depth--; }
          else if (c === C_HASH && isDigit(b[i + 1])) {
            let k = i + 1, v = 0;
            while (k < n && isDigit(b[k])) v = v * 10 + (b[k++] - 48);
            if (rcnt === rcap) growR();
            rId[rcnt] = v; rPos[rcnt] = i; rLen[rcnt] = k - i; rList[rcnt] = stack.length ? stack[stack.length - 1] : -1; rDepth[rcnt] = depth;
            rcnt++;
            i = k;
            continue;
          }
        }
        i++;
      }
      if (isEntity) {
        if (cnt === cap) growE();
        eId[cnt] = id; eStart[cnt] = st; eEnd[cnt] = i; eRef0[cnt] = refs0; eRefN[cnt] = rcnt - refs0; eComplex[cnt] = complex;
        eType.push(type);
        cnt++;
      } else {
        // keyword statements: DATA; ENDSEC; ...
        const word = String.fromCharCode.apply(null, b.subarray(st, Math.min(i, st + 32))).replace(/\s+/g, '');
        if (/^DATA(\(|;)/.test(word)) { if (++sections > 1) return null; dataStart = i; }
        else if (word === 'ENDSEC;' && dataStart >= 0 && dataEnd < 0) dataEnd = st;
      }
    }
    if (dataStart < 0 || dataEnd < 0 || !cnt) return null;
    return { n: cnt, eId, eStart, eEnd, eRef0, eRefN, eComplex, eType, rId, rPos, rLen, rList, rDepth, dataStart, dataEnd };
  }
  function indexOf2(b, x, y, from) {
    for (let i = from; i < b.length - 1; i++) if (b[i] === x && b[i + 1] === y) return i;
    return -1;
  }

  /**
   * Split STEP bytes into pieces of about `budget` bytes of geometry each.
   * -> { pieces: Uint8Array[], units } or null when the file cannot be split (no single DATA section,
   *    unparsable, or fewer than two pieces would come out).
   */
  function split(bytes, opts = {}) {
    const budget = opts.budget || 16e6;
    const S = scan(bytes);
    if (!S) return null;
    const { n, eId, eStart, eEnd, eRef0, eRefN, eComplex, eType, rId, rList, rDepth } = S;
    // #id -> entity index
    let maxId = 0;
    for (let e = 0; e < n; e++) if (eId[e] > maxId) maxId = eId[e];
    let idx;
    if (maxId < 64e6) { const a = new Int32Array(maxId + 1).fill(-1); for (let e = 0; e < n; e++) a[eId[e]] = e; idx = (id) => (id <= maxId ? a[id] : -1); }
    else { const m = new Map(); for (let e = 0; e < n; e++) m.set(eId[e], e); idx = (id) => { const v = m.get(id); return v === undefined ? -1 : v; }; }
    // a reference is in a list when it is nested deeper than the parameters of its entity
    const inList = (e, r) => rDepth[r] >= (eComplex[e] ? 3 : 2);

    // units: shape items of the representations; surface models are split into their shells
    const units = []; // { root, container }
    const unitOf = new Int32Array(n).fill(-1); // root entity -> unit
    const containerOf = new Int32Array(n).fill(-1); // surface model entity -> 1 (marker)
    for (let e = 0; e < n; e++) {
      if (eComplex[e] || !isRep(eType[e])) continue;
      // items = the references of the first list
      let list = -1;
      for (let r = eRef0[e]; r < eRef0[e] + eRefN[e]; r++) {
        if (!inList(e, r)) continue;
        if (list < 0) list = rList[r];
        if (rList[r] !== list) break;
        const t = idx(rId[r]);
        if (t < 0 || eComplex[t]) continue;
        if (SOLID.has(eType[t])) {
          if (unitOf[t] < 0) { unitOf[t] = units.length; units.push({ root: t, container: -1 }); }
        } else if (SURFACE_MODEL.has(eType[t]) && containerOf[t] < 0) {
          containerOf[t] = 1;
          for (let q = eRef0[t]; q < eRef0[t] + eRefN[t]; q++) {
            const s = idx(rId[q]);
            if (s >= 0 && inList(t, q) && unitOf[s] < 0) { unitOf[s] = units.length; units.push({ root: s, container: t }); }
          }
        }
      }
    }
    if (units.length < 2) return null;

    // geometry of each unit (its closure) and its size; U = all geometry
    const inU = new Uint8Array(n); // 1 = geometry, 2 = unit root or surface model
    const stamp = new Int32Array(n).fill(-1);
    const work = [];
    for (let u = 0; u < units.length; u++) {
      const un = units[u];
      let size = 0;
      work.length = 0; work.push(un.root); stamp[un.root] = u;
      while (work.length) {
        const e = work.pop();
        size += eEnd[e] - eStart[e];
        if (!inU[e]) inU[e] = 1;
        for (let r = eRef0[e]; r < eRef0[e] + eRefN[e]; r++) {
          const t = idx(rId[r]);
          if (t >= 0 && stamp[t] !== u && containerOf[t] < 0) { stamp[t] = u; work.push(t); }
        }
      }
      un.size = size;
      inU[un.root] = 2;
    }
    for (let e = 0; e < n; e++) if (containerOf[e] > 0) inU[e] = 2;

    // R = what every piece holds: everything outside the geometry, plus geometry the structure itself refers to
    // (e.g. a placement shared with a surface); representations and decorators do not pull geometry in
    const inR = new Uint8Array(n);
    work.length = 0;
    for (let e = 0; e < n; e++) if (!inU[e]) { inR[e] = 1; work.push(e); }
    while (work.length) {
      const e = work.pop();
      const t0 = eType[e];
      const stopAtGeometry = !eComplex[e] && (isRep(t0) || DECORATOR.test(t0));
      for (let r = eRef0[e]; r < eRef0[e] + eRefN[e]; r++) {
        const t = idx(rId[r]);
        if (t < 0 || inR[t]) continue;
        if (inU[t] === 2) continue; // unit roots and surface models go only into their piece
        if (inU[t] && stopAtGeometry) continue;
        inR[t] = 1; work.push(t);
      }
    }

    // pieces: units in file order, packed up to the budget
    const groups = [];
    let cur = [], curSize = 0;
    for (let u = 0; u < units.length; u++) {
      const s = units[u].size;
      if (cur.length && curSize + s > budget) { groups.push(cur); cur = []; curSize = 0; }
      cur.push(u); curSize += s;
    }
    if (cur.length) groups.push(cur);
    if (groups.length < 2) return null;

    const pieces = groups.map((g) => buildPiece(bytes, S, idx, inList, inR, inU, units, g));
    return { pieces, units: units.length };
  }

  /** one piece: R + the geometry of the given units, references to everything else taken out */
  function buildPiece(bytes, S, idx, inList, inR, inU, units, group) {
    const { n, eStart, eEnd, eRef0, eRefN, eComplex, eType, rId, rPos, rLen, rList, dataStart, dataEnd } = S;
    const keep = new Uint8Array(n);
    for (let e = 0; e < n; e++) if (inR[e]) keep[e] = 1;
    const work = [];
    for (const u of group) {
      const un = units[u];
      if (un.container >= 0) keep[un.container] = 1;
      work.push(un.root); keep[un.root] = 1;
    }
    while (work.length) {
      const e = work.pop();
      for (let r = eRef0[e]; r < eRef0[e] + eRefN[e]; r++) {
        const t = idx(rId[r]);
        // never pull in another unit root / surface model through shared geometry
        if (t >= 0 && !keep[t] && !inR[t] && inU[t] !== 2) { keep[t] = 1; work.push(t); }
      }
    }
    // references to dropped entities: out of lists; an entity with such a scalar reference (or an emptied list,
    // except a representation) is dropped too, until nothing changes. Only R entities and surface models can point outside.
    const removed = new Map(); // entity -> Set of reference slots taken out
    let changed = true;
    while (changed) {
      changed = false;
      for (let e = 0; e < n; e++) {
        if (!keep[e] || !(inR[e] || inU[e] === 2)) continue; // R, and the surface models (their shell lists)
        const rr = removed.get(e);
        for (let r = eRef0[e]; r < eRef0[e] + eRefN[e]; r++) {
          if (rr && rr.has(r)) continue;
          const t = idx(rId[r]);
          if (t >= 0 && keep[t]) continue;
          if (t < 0) continue; // dangling in the original file: leave as it was
          if (!inList(e, r)) { keep[e] = 0; changed = true; break; }
          let set = removed.get(e);
          if (!set) { set = new Set(); removed.set(e, set); }
          set.add(r);
          // emptied list?
          let left = 0;
          for (let q = eRef0[e]; q < eRef0[e] + eRefN[e]; q++) if (rList[q] === rList[r] && !set.has(q)) left++;
          if (!left && (eComplex[e] || !isRep(eType[e]))) { keep[e] = 0; changed = true; break; }
        }
      }
    }
    // write: header ... DATA;  kept entities  ENDSEC; END-ISO-10303-21;
    const parts = [bytes.subarray(0, dataStart), NL];
    for (let e = 0; e < n; e++) {
      if (!keep[e]) continue;
      const rr = removed.get(e);
      if (!rr || !rr.size) { parts.push(bytes.subarray(eStart[e], eEnd[e]), NL); continue; }
      // rewrite each list that lost references: "(#a, #b, ...)" with the remaining ones
      const s = eStart[e], end = eEnd[e];
      const lists = new Map(); // '(' position -> remaining #ids
      for (const r of rr) lists.set(rList[r], []);
      for (let r = eRef0[e]; r < eRef0[e] + eRefN[e]; r++) if (lists.has(rList[r]) && !rr.has(r)) lists.get(rList[r]).push(rId[r]);
      const cuts = [];
      for (const [L, ids] of lists) {
        // only lists of plain references are rewritten (the ones that lose items are item, shell and style lists)
        let z = L + 1;
        while (z < end && (isWs(bytes[z]) || isDigit(bytes[z]) || bytes[z] === C_HASH || bytes[z] === C_COMMA)) z++;
        if (bytes[z] !== C_RP) continue; // anything else: leave as it was (the reader skips unresolved references)
        cuts.push([L + 1, z, ids.length ? ' ' + ids.map((v) => '#' + v).join(', ') + ' ' : '']);
      }
      cuts.sort((x, y) => x[0] - y[0]);
      let at = s;
      for (const [a, z, text] of cuts) { parts.push(bytes.subarray(at, a), ascii(text)); at = z; }
      parts.push(bytes.subarray(at, end), NL);
    }
    parts.push(bytes.subarray(dataEnd), NL);
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  const NL = new Uint8Array([10]);
  const ascii = (t) => { const a = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) a[i] = t.charCodeAt(i); return a; };

  /** product trees of the pieces -> one tree, with mesh indices into the concatenation of all pieces' meshes
   *  (offsets[i] = index of piece i's first mesh). The trees are the same, except that the reader leaves out a
   *  product without any geometry in a piece when it is not part of an assembly; children are therefore matched
   *  by name in order, and a child missing so far is inserted where it stands. */
  function mergeTrees(trees, offsets) {
    const copy = (x, off) => ({ name: x.name || '', meshes: (x.meshes || []).map((m) => m + off), children: (x.children || []).map((c) => copy(c, off)) });
    const into = (dst, x, off) => {
      for (const m of x.meshes || []) dst.meshes.push(m + off);
      const kids = dst.children;
      let at = 0;
      for (const c of x.children || []) {
        const name = c.name || '';
        let k = at;
        while (k < kids.length && kids[k].name !== name) k++;
        if (k < kids.length) { into(kids[k], c, off); at = k + 1; }
        else { kids.splice(at, 0, copy(c, off)); at++; }
      }
    };
    const root = copy(trees[0], offsets[0]);
    for (let i = 1; i < trees.length; i++) {
      if ((trees[i].name || '') !== root.name) root.name = root.name || trees[i].name || '';
      into(root, { ...trees[i], meshes: trees[i].meshes, name: root.name }, offsets[i]);
    }
    return root;
  }

  const API = { split, mergeTrees, scan };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else G.StepSplit = API;
})(typeof self !== 'undefined' ? self : globalThis);
