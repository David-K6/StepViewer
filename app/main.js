import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/CSS2DRenderer.js';
import { TransformControls } from 'three/addons/TransformControls.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast, INTERSECTED, NOT_INTERSECTED } from 'three-mesh-bvh';
import * as Collide from './collide.mjs';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;
THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

const $ = (id) => document.getElementById(id);
let placeReady = false; // set at the end of the placement section (syncPlaceUI may be called before that)
const fmt = (v, d = 3) => (Math.abs(v) < 1e-9 ? 0 : v).toFixed(d);
const DEFAULT_COLOR = [0.72, 0.75, 0.8];
// Highlights tint the part's own color: an added emissive alone does nothing on white/very bright parts.
const SEL_TINT = new THREE.Color(0x2f7bff), SEL_EMISSIVE = new THREE.Color(0x0a1f4a);
const HOVER_TINT = new THREE.Color(0x9cc6ff);
const BLACK = new THREE.Color(0);

// ---------------------------------------------------------------- renderer
const canvas = $('canvas');
const viewportEl = $('viewport');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', stencil: true });
renderer.localClippingEnabled = true;
renderer.autoClear = false;
renderer.info.autoReset = false;
renderer.setClearColor(0x000000, 0);
const basePixelRatio = Math.min(window.devicePixelRatio || 1, 2);
renderer.setPixelRatio(basePixelRatio);
const labelRenderer = new CSS2DRenderer({ element: $('labels') });

const U = { sectionColor: new THREE.Color(0xe8743b) };
// The same app runs in three ways: served by StepViewer.exe / `npm start` (local server: opened files, updater,
// window lifetime), as the static web version (GitHub Pages, marked by scripts/web.js) or from file://.
const WEB_BUILD = !!document.querySelector('meta[name="stepviewer-mode"][content="web"]');
const LOCAL_SERVER = location.protocol !== 'file:' && !WEB_BUILD;

function makePartMaterial(rgb, vertexColors) {
  return new THREE.MeshPhongMaterial({
    color: new THREE.Color().setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace),
    vertexColors, shininess: 38, specular: 0x202020, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
}

// ---------------------------------------------------------------- parser pool
// Workers hold a WASM heap that never shrinks, so a worker is discarded after a big file
// and idle workers are released after a short timeout.
const BIG_FILE = 8e6, WORKER_IDLE_MS = 30000;
// The worker script, its imports and the OCCT WASM are prefetched once as blobs: workers are created
// lazily (and discarded after big files), and a later worker must still start when the local server
// is no longer reachable (e.g. it exited while the window was asleep).
let workerUrl = 'worker.js';
const workerAssetsReady = (async () => {
  if (location.protocol === 'file:') return;
  try {
    const blobUrl = async (u, type) => {
      const r = await fetch(u);
      if (!r.ok) throw new Error(`${u}: ${r.status}`);
      return URL.createObjectURL(new Blob([await r.arrayBuffer()], { type }));
    };
    const [occt, sw, xt, stl, urdf, split, wasm, wk] = await Promise.all([
      blobUrl('vendor/occt-import-js.js', 'text/javascript'), blobUrl('swfile.js', 'text/javascript'), blobUrl('xtfile.js', 'text/javascript'),
      blobUrl('stlfile.js', 'text/javascript'), blobUrl('urdffile.js', 'text/javascript'), blobUrl('stepsplit.js', 'text/javascript'),
      blobUrl('vendor/occt-import-js.wasm', 'application/wasm'), blobUrl('worker.js', 'text/javascript')]);
    const boot = `self.__svAssets=${JSON.stringify({ occt, sw, xt, stl, urdf, split, wasm })};importScripts(${JSON.stringify(wk)});`;
    workerUrl = URL.createObjectURL(new Blob([boot], { type: 'text/javascript' }));
  } catch (e) { console.warn('[StepViewer] worker prefetch failed, using the server copy', e); }
})();
class ParserPool {
  constructor(max) { this.max = max; this.idle = []; this.all = []; this.queue = []; this.seq = 0; }
  /** @param resolveFile (fileName) => Promise<ArrayBuffer|null>, used by assemblies for non-embedded references */
  parse(name, buffer, quality, resolveFile = null, extra = {}, owner = null) {
    return new Promise((resolve, reject) => { this.queue.push({ name, buffer, quality, resolveFile, extra, owner, resolve, reject }); this.pump(); });
  }
  /** abandon the jobs of a closed tab: queued ones are dropped, a running one takes its worker down with it
   *  (it may be blocked waiting for a referenced file or deep inside OCCT) */
  cancel(owner) {
    for (const job of this.queue.filter((j) => j.owner === owner)) {
      this.queue.splice(this.queue.indexOf(job), 1);
      job.reject(new Error('cancelled'));
    }
    for (const w of this.all.slice()) {
      const job = w._job;
      if (!job || job.owner !== owner) continue;
      w._job = null;
      this.kill(w);
      job.reject(new Error('cancelled'));
    }
    this.pump();
  }
  kill(w) {
    clearTimeout(w._idleTimer);
    w.terminate();
    this.all = this.all.filter((x) => x !== w);
    this.idle = this.idle.filter((x) => x !== w);
  }
  pump() {
    while (this.queue.length) {
      let w = this.idle.pop();
      if (!w && this.all.length < this.max) { w = new Worker(workerUrl); this.all.push(w); }
      if (!w) return;
      clearTimeout(w._idleTimer);
      const job = this.queue.shift();
      const id = ++this.seq;
      const bytes = job.buffer.byteLength; // read before transfer detaches the buffer
      w._job = job;
      w.onmessage = (ev) => {
        if (w._job !== job) return; // cancelled
        if (ev.data.progress) { if (job.owner) job.owner.parseNote = ev.data.progress; return; } // e.g. split read: piece i/n
        if (ev.data.need) { // worker asks for a referenced file
          const reply = (buf) => { if (w._job === job) w.postMessage({ needReply: ev.data.rid, buffer: buf || null }, buf ? [buf] : []); };
          Promise.resolve(job.resolveFile ? job.resolveFile(ev.data.need) : null).then(reply, () => reply(null));
          return;
        }
        w._job = null;
        if (bytes > BIG_FILE) this.kill(w);
        else {
          this.idle.push(w);
          w._idleTimer = setTimeout(() => this.kill(w), WORKER_IDLE_MS);
        }
        if (ev.data.ok) job.resolve(ev.data); else job.reject(new Error(ev.data.error));
        this.pump();
      };
      w.onerror = (e) => {
        if (w._job !== job) return;
        w._job = null;
        this.kill(w);
        job.reject(new Error(e.message || '해석 작업자(워커)가 중단되었습니다. 메모리가 부족했을 수 있습니다.'));
        this.pump();
      };
      w.postMessage({ id, name: job.name, buffer: job.buffer, quality: job.quality, ...job.extra }, [job.buffer]);
    }
  }
  get workerCount() { return this.all.length; }
}
const pool = new ParserPool(Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 2) - 1)));

// ---------------------------------------------------------------- state
const tabs = [];
let active = null;
let tabSeq = 0;
let mode = 'select';
let needsRender = true;
const requestRender = () => { needsRender = true; };

const controls = new OrbitControls(new THREE.PerspectiveCamera(), canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.25;
controls.zoomToCursor = true;
controls.screenSpacePanning = true;
controls.rotateSpeed = 0.9;
controls.zoomSpeed = 1.4;
controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
controls.enabled = false;
controls.addEventListener('change', requestRender);

// Free orbit without the pole limit: OrbitControls clamps the polar angle to [0, π] around camera.up.
// Instead, drags rotate about the screen's vertical / horizontal axes and camera.up turns along, so the
// model can be turned over freely. Damping is kept by applying the accumulated rotation gradually.
const freeRot = { left: 0, up: 0 };
controls._rotateLeft = (a) => { freeRot.left += a; };
controls._rotateUp = (a) => { freeRot.up += a; };
const _Y = new THREE.Vector3(0, 1, 0), _fq = new THREE.Quaternion(), _fq2 = new THREE.Quaternion();
const _fUp = new THREE.Vector3(), _fRight = new THREE.Vector3(), _fOff = new THREE.Vector3();
function syncControlsUp() {
  controls._quat.setFromUnitVectors(controls.object.up, _Y);
  controls._quatInverse.copy(controls._quat).invert();
}
function applyFreeRotation(k) {
  const l = freeRot.left * k, u = freeRot.up * k;
  freeRot.left -= l; freeRot.up -= u;
  if (Math.abs(freeRot.left) < 1e-5) freeRot.left = 0;
  if (Math.abs(freeRot.up) < 1e-5) freeRot.up = 0;
  if (Math.abs(l) < 1e-9 && Math.abs(u) < 1e-9) return false;
  const cam = controls.object;
  cam.updateMatrixWorld();
  _fUp.setFromMatrixColumn(cam.matrixWorld, 1).normalize();
  _fRight.setFromMatrixColumn(cam.matrixWorld, 0).normalize();
  _fq.setFromAxisAngle(_fUp, -l); // horizontal drag: about the screen's vertical axis
  _fRight.applyQuaternion(_fq);
  _fq2.setFromAxisAngle(_fRight, -u); // vertical drag: about the screen's horizontal axis
  _fq.premultiply(_fq2);
  _fOff.subVectors(cam.position, controls.target).applyQuaternion(_fq);
  cam.position.copy(controls.target).add(_fOff);
  cam.up.copy(_fUp).applyQuaternion(_fq);
  cam.lookAt(controls.target);
  syncControlsUp();
  return true;
}
const orbitUpdate = controls.update.bind(controls);
controls.update = (dt) => {
  syncControlsUp(); // camera.up may have been changed by views / projection switches
  const rotated = applyFreeRotation(controls.enableDamping ? controls.dampingFactor : 1);
  return orbitUpdate(dt) || rotated;
};

// ---------------------------------------------------------------- tabs
function createTab(name) {
  const tab = {
    id: ++tabSeq, name, loading: true, parts: [], nodes: [], rootNode: null,
    scene: new THREE.Scene(), overlay: new THREE.Scene(), model: new THREE.Group(),
    box: new THREE.Box3(), diag: 1, triCount: 0,
    persp: new THREE.PerspectiveCamera(40, 1, 0.1, 1000),
    ortho: new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000),
    isOrtho: false, target: new THREE.Vector3(),
    selection: new Set(), hover: null, globalOpacity: 1, showEdges: true,
    edgeObjs: [], edgeDirty: true,
    clipPlanes: [], section: null, sectionPlaneObjs: new THREE.Group(), caps: [],
    measures: [], pending: null, expanded: new Set(), loadInfo: '',
    imports: 0, importJobs: new Set(), // parts being added from other files (see importBuffer)
  };
  tab.camera = tab.persp;
  tab.scene.add(tab.model);
  tab.scene.add(new THREE.HemisphereLight(0xffffff, 0x444a55, 1.6));
  const head = new THREE.DirectionalLight(0xffffff, 1.6);
  head.position.set(0.3, 0.6, 1);
  tab.persp.add(head);
  const head2 = head.clone();
  tab.ortho.add(head2);
  tab.scene.add(tab.persp, tab.ortho);
  tab.overlay.add(tab.sectionPlaneObjs);
  tab.measureGroup = new THREE.Group();
  tab.overlay.add(tab.measureGroup);
  tabs.push(tab);
  renderTabs();
  return tab;
}

function renderTabs() {
  const el = $('tabs');
  el.innerHTML = '';
  for (const t of tabs) {
    const d = document.createElement('div');
    d.className = 'tab' + (t === active ? ' active' : '');
    d.title = t.name + (t.loadInfo ? '\n' + t.loadInfo : '');
    if (t.loading || t.imports) d.appendChild(Object.assign(document.createElement('span'), { className: 'mini-spin' }));
    d.appendChild(Object.assign(document.createElement('span'), { className: 'name', textContent: t.name }));
    const x = Object.assign(document.createElement('button'), { className: 'x', textContent: '×', title: '닫기 (Ctrl+W)' });
    x.onclick = (e) => { e.stopPropagation(); closeTab(t); };
    d.appendChild(x);
    d.onclick = () => activateTab(t);
    d.onauxclick = (e) => { if (e.button === 1) closeTab(t); };
    el.appendChild(d);
    if (t === active) requestAnimationFrame(() => d.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }
  $('empty').classList.toggle('hidden', tabs.length > 0);
}

/** @param force also when tab is already active (closeTab: no tab left takes over the screen) */
function activateTab(tab, force = false) {
  if (active === tab && !force) return;
  if (placeReady) { if (place.placing) commitPlacing(); endGizmoDrag(); if (bodyDrag) endBodyDrag(null, true); down = null; clearTimeout(longPressTimer); }
  closeContextMenu();
  if (camAnim) { camAnim.step(Infinity); camAnim = null; }
  if (active) {
    cancelPending();
    stopExplode(active); // playback is for the tab on screen
    if (active.robot) showJointAxis(active, null);
    active.overlay.traverse((o) => { if (o.isCSS2DObject) o.element.style.display = 'none'; });
  }
  active = tab;
  // the tool is global: one picked in another tab may not work on this one while it is exploded
  if (tab && exploded(tab) && mode !== 'select') setMode('select');
  if (tab) {
    controls.object = tab.camera;
    controls.target = tab.target;
    controls.enabled = !tab.loading;
    syncCameraAspect(tab);
    controls.update();
    snapObj.removeFromParent();
    tab.overlay.add(snapObj);
  } else controls.enabled = false;
  renderTabs();
  renderTree();
  updateProps();
  syncToolbar();
  syncSectionUI();
  syncJointUI();
  syncExplodeUI();
  renderMeasureList();
  renderEntityPanel(tab);
  updateStatus();
  $('loading').classList.toggle('hidden', !(tab && tab.loading));
  if (tab && tab.loading) $('loadingText').textContent = `${tab.name} 해석 중…`;
  requestRender();
}

function closeTab(tab) {
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  tab.closed = true;
  if (videoJob && videoJob.tab === tab) cancelVideo(videoJob); // its video stops (encoding or saving)
  tabs.splice(i, 1);
  if (placeReady) forgetPlacement(tab);
  if (pickInto === tab) pickInto = null;
  if (dxfJob && dxfJob.tab === tab) closeDxfDialog();
  try {
    if (tab.loading || tab.imports) { // parser jobs and file downloads (its own file and parts being added)
    pool.cancel(tab);
    if (tab.abortLoad) tab.abortLoad();
    for (const j of tab.importJobs) { j.cancelled = true; if (j.abortLoad) j.abortLoad(); }
  }
    for (const p of tab.parts) {
      p.mesh.geometry.disposeBoundsTree?.();
      p.mesh.geometry.dispose();
      p.material.dispose();
    }
    for (const e of tab.edgeObjs) { e.geometry.dispose(); e.material.dispose(); }
    for (const m of tab.measures) disposeMeasure(m);
    tab.undo = []; tab.redo = [];
    collectUndo(tab); // measurements and parts kept only for undo (those of the tab itself are disposed here)
    if (tab.pending) { disposeMeasure(tab.pending); tab.pending = null; }
    if (tab.entGroup) { clearGroup(tab.entGroup); clearGroup(tab.entHoverGroup); tab.entities = []; }
    for (const p of tab.parts) disposeFaceCache(p);
    if (tab.robot) showJointAxis(tab, null);
    disposeSectionObjs(tab);
    tab.scene.clear(); tab.overlay.clear();
  } finally {
    // the screen always moves on, even if releasing something failed. With no tab left, activateTab(null) must
    // still run (tab bar, start screen, tree, panels, loading cover), so the "already active" shortcut is skipped
    if (active === tab) { active = null; activateTab(tabs[Math.min(i, tabs.length - 1)] || null, true); }
    else renderTabs();
  }
}

// ---------------------------------------------------------------- loading
const CAD_EXT = /\.(step|stp|iges|igs|brep|brp|sldprt|sldasm|x_t|xmt_txt|urdf|stl|obj)$/i;
// files that reference others: dropped together with their parts (assembly) or meshes (URDF), these open as tabs
const isAsm = (n) => /\.sldasm$/i.test(n);
const isUrdf = (n) => /\.urdf$/i.test(n);
const MESH_REF = /\.(stl|obj|dae)$/i;
const refBase = (s) => s.replace(/\\/g, '/').split('/').pop();

/** SolidWorks keeps original reference names ("rear container.SLDPRT") while Pack and Go adds
 *  suffixes ("rear container_261022.SLDPRT"): exact name first, then "<stem>[_ -]*.<same ext>". */
function matchRefName(names, want) {
  // URDF mesh references ("package://pkg/meshes/x.stl"): exact file name only
  if (MESH_REF.test(want)) { const b = refBase(want).toLowerCase(); return names.find((n) => n.toLowerCase() === b) || null; }
  const w = want.toLowerCase();
  const exact = names.find((n) => n.toLowerCase() === w);
  if (exact) return exact;
  const dot = w.lastIndexOf('.');
  const ext = w.slice(dot), stem = w.slice(0, dot);
  return names.filter((n) => {
    const l = n.toLowerCase();
    return l.endsWith(ext) && l.length > w.length && l.startsWith(stem) && '_ -'.includes(l[stem.length]);
  }).sort((a, b) => a.length - b.length)[0] || null;
}

/** @param into a loaded tab: the files' parts are added to it (부품 추가) instead of opening as new tabs */
async function openFiles(fileList, into = null) {
  if (videoJob) { toast('영상을 만드는 동안에는 파일을 열 수 없습니다.', true); return; }
  const files = [...fileList];
  for (const f of files) if (!CAD_EXT.test(f.name)) toast(`지원하지 않는 형식: ${f.name}`, true);
  const cad = files.filter((f) => CAD_EXT.test(f.name));
  // dropped together with an assembly, part/STEP files only serve as its references; dropped together with a
  // URDF, mesh files (STL/OBJ) only serve as its meshes. Everything else opens as a tab.
  const asms = cad.filter((f) => isAsm(f.name)), urdfs = cad.filter((f) => isUrdf(f.name));
  const isMesh = (f) => MESH_REF.test(f.name);
  const isRef = (f) => (urdfs.length && isMesh(f)) || (asms.length && !isAsm(f.name) && !isUrdf(f.name) && !isMesh(f));
  const open = cad.filter((f) => !isRef(f));
  const refs = cad.filter(isRef);
  if (refs.length) toast(`${urdfs.length && asms.length ? 'URDF·조립품' : urdfs.length ? 'URDF' : '조립품'}과 함께 놓은 파일 ${refs.length}개는 참조용으로만 사용합니다.`);
  // file names are the only key a web page gets: the same name twice is ambiguous (the first one is used)
  const dup = [...new Set(cad.map((f) => f.name.toLowerCase()).filter((n, i, a) => a.indexOf(n) !== i))];
  if (dup.length) toast(`같은 이름의 파일이 여러 개입니다 (${dup.slice(0, 3).join(', ')}). 참조에는 첫 번째 파일을 사용합니다.`, true);
  const byName = new Map();
  for (const f of cad) if (!byName.has(f.name)) byName.set(f.name, f);
  const resolveFile = async (want) => {
    const hit = matchRefName([...byName.keys()], want);
    return hit ? byName.get(hit).arrayBuffer() : null;
  };
  const batch = { parts: [] }; // the files added together are placed together
  for (const f of open) {
    if (into) importBuffer(into, f.name, () => f.arrayBuffer(), f.size, resolveFile, batch);
    else loadBuffer(f.name, () => f.arrayBuffer(), f.size, resolveFile);
  }
}

// ---- parsed-model cache (IndexedDB): reopening the same file skips the expensive OCCT step
const CACHE_MAX = 12;
let dbP = null;
function db() {
  if (!dbP) dbP = new Promise((res) => {
    try {
      const r = indexedDB.open('stepviewer-cache', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('parsed'); r.result.createObjectStore('meta'); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch { res(null); }
  });
  return dbP;
}
async function cacheGet(key) {
  const d = await db();
  if (!d) return null;
  return new Promise((res) => {
    try {
      const tx = d.transaction(['parsed', 'meta'], 'readwrite');
      const g = tx.objectStore('parsed').get(key);
      g.onsuccess = () => { if (g.result) tx.objectStore('meta').put(Date.now(), key); res(g.result || null); };
      g.onerror = () => res(null);
    } catch { res(null); }
  });
}
async function cachePut(key, data) {
  const d = await db();
  if (!d) return;
  try {
    const tx = d.transaction(['parsed', 'meta'], 'readwrite');
    tx.objectStore('parsed').put(data, key);
    tx.objectStore('meta').put(Date.now(), key);
    const meta = tx.objectStore('meta');
    const keysReq = meta.getAllKeys();
    const valsReq = meta.getAll();
    valsReq.onsuccess = () => {
      const items = keysReq.result.map((k, i) => [k, valsReq.result[i]]).sort((a, b) => b[1] - a[1]);
      for (const [k] of items.slice(CACHE_MAX)) { tx.objectStore('parsed').delete(k); meta.delete(k); }
    };
  } catch (e) { console.warn('cache put failed', e); }
}

/** a cached result must be structurally sound with finite coordinates (never trust stored data blindly) */
function cachedGeometryOk(r) {
  if (!r || !Array.isArray(r.meshes) || !r.meshes.length || !r.tree || !hasTriangles(r)) return false;
  for (const m of r.meshes) {
    if (!m || !m.position || !m.index || m.position.length % 3) return false;
    const p = m.position;
    for (let i = 0; i < p.length; i++) if (!Number.isFinite(p[i])) return false;
    const nv = p.length / 3, I = m.index;
    for (let i = 0; i < I.length; i++) if (I[i] >= nv) return false;
  }
  return true;
}

/** parts but not one triangle: nothing to show (older versions cached such results) */
const hasTriangles = (r) => r.meshes.some((m) => m && m.index && m.index.length);

async function contentHash(buffer) {
  try {
    if (!crypto.subtle) return null;
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

/** read and parse one file: from the parse cache (keyed by content) or by a worker.
 *  owner: the tab whose closing cancels the parse; job: what getBuffer gets (the new tab, or an import job) to hang
 *  its download's abort on. -> { result, fromCache, size }, or null when closed or cancelled meanwhile */
async function parseFile(name, getBuffer, size, resolveFile, owner, job) {
  const gone = () => owner.closed || job.cancelled;
  {
    const quality = $('quality').value;
    const buffer = await getBuffer(job);
    if (gone()) return null; // closed while reading: no hashing, no parsing
    if (!size) size = buffer.byteLength;
    // cache key = file content hash (not name/mtime), so different files can never collide
    const hash = await contentHash(buffer);
    const popt = window.__svParseOpts && Object.keys(window.__svParseOpts).length ? '|' + JSON.stringify(window.__svParseOpts) : '';
    // v3: entries written by older versions (no corrupted-face filtering, cached partial assemblies) are ignored
    // sw2: SolidWorks results carry the files' appearance colors; v4: OpenCascade colors are converted to sRGB
    // stl6: STL read by stlfile.js (flat patches kept beside fillets and at shallow angles); part names come from the file name, so it is in the key
    const fmtVer = /\.sld(prt|asm)$/i.test(name) ? 'sw2|' : /\.(x_t|xmt_txt)$/i.test(name) ? 'xt1|' : /\.stl$/i.test(name) ? `stl6|${encodeURIComponent(name)}|` : /\.(obj|urdf)$/i.test(name) ? 'mesh1|' : '';
    const cacheKey = hash ? `v4|${fmtVer}${quality}${popt}|${buffer.byteLength}|${hash}` : null;
    let result = cacheKey ? await cacheGet(cacheKey) : null;
    // results depending on other files must never come from the cache (older versions could store them)
    if (result && ((result.missing && result.missing.length) || (result.usedSiblings && result.usedSiblings.length) || !cachedGeometryOk(result))) result = null;
    const fromCache = !!result;
    if (gone()) return null;
    if (!result) {
      result = await pool.parse(name, buffer, quality, resolveFile, window.__svParseOpts || {}, owner);
      // products without a single triangle (OpenCascade gave up, e.g. out of memory): an error, not an empty view
      if (result.meshes && result.meshes.length && !hasTriangles(result) && !(result.missing && result.missing.length)) {
        throw new Error('형상을 읽었지만 표시할 면(삼각형)을 하나도 만들지 못했습니다. 파일이 너무 크거나(메모리 부족) 형상이 손상되었을 수 있습니다.');
      }
      // results that depend on other files (used or missing ones) change when those files do -> never cache them
      if (cacheKey && !gone() && !(result.usedSiblings && result.usedSiblings.length) && !(result.missing && result.missing.length)) cachePut(cacheKey, result);
    }
    if (gone()) return null;
    return { result, fromCache, size };
  }
}
/** what to tell the user about a parsed file (missing references, skipped geometry, reader warnings) */
function loadWarnings(name, result) {
  const missing = result.missing || [];
  const warn = [];
  if (result.robot && missing.length) {
    const list = missing.slice(0, 4).join(', ') + (missing.length > 4 ? ` 외 ${missing.length - 4}개` : '');
    warn.push(`메시 파일 ${missing.length}개를 찾지 못했습니다 (${list}). URDF와 같은 폴더(또는 패키지의 meshes 폴더)에 두고 '열기' 버튼으로 열거나, 메시 파일을 URDF와 함께 선택·끌어다 놓으세요.`);
  } else if (missing.length) {
    const list = missing.slice(0, 4).join(', ') + (missing.length > 4 ? ` 외 ${missing.length - 4}개` : '');
    warn.push(`표시 데이터가 없는 부품 ${missing.length}개를 건너뛰었습니다 (${list}). 부품(또는 원본 STEP) 파일을 같은 폴더에 두고 열거나, 조립품과 함께 끌어다 놓으세요.`);
  }
  if (result.split && result.split.failed) warn.push(`큰 파일이라 ${result.split.pieces}조각으로 나눠 읽었는데, 그중 ${result.split.failed}조각의 형상을 만들지 못해 일부 부품이 보이지 않을 수 있습니다.`);
  if (result.invalidFaces) warn.push(`손상된 표시 데이터 면 ${result.invalidFaces}개를 건너뛰었습니다. 파일이 손상되었을 수 있습니다.`);
  const xs = result.xtSkipped;
  if (xs && (xs.faces || xs.bodies)) warn.push(`지원하지 않는 Parasolid 형상이 있어 ${xs.faces ? `면 ${xs.faces}개` : ''}${xs.faces && xs.bodies ? ', ' : ''}${xs.bodies ? `바디 ${xs.bodies}개` : ''}를 표시하지 못했습니다.`);
  if (result.warnings && result.warnings.length) {
    console.warn(`[StepViewer] ${name}:\n${result.warnings.join('\n')}`);
    warn.push(result.warnings.slice(0, 3).join(' / ') + (result.warnings.length > 3 ? ` (외 ${result.warnings.length - 3}건, 콘솔 참조)` : ''));
  }
  return warn;
}
async function loadBuffer(name, getBuffer, size, resolveFile = null) {
  const tab = createTab(name);
  activateTab(tab);
  const t0 = performance.now();
  const timer = setInterval(() => {
    if (active === tab) $('loadingText').textContent = `${name} 해석 중…${tab.parseNote ? ` (${tab.parseNote})` : ''} ${((performance.now() - t0) / 1000).toFixed(1)}s`;
  }, 200);
  try {
    const r = await parseFile(name, getBuffer, size, resolveFile, tab, tab);
    if (!r) return tab;
    const { result, fromCache } = r;
    size = r.size;
    const tParsed = performance.now();
    buildModel(tab, result);
    const tBuilt = performance.now();
    tab.loadInfo = `크기 ${(size / 1048576).toFixed(2)} MB · ${fromCache ? '캐시' : '해석'} ${((tParsed - t0) / 1000).toFixed(2)}s · 생성 ${((tBuilt - tParsed) / 1000).toFixed(2)}s`
      + (result.split ? ` · ${result.split.pieces}조각 분할` : '');
    tab.parseNote = null;
    tab.loadTimeMs = tBuilt - t0;
    tab.loading = false;
    console.info(`[StepViewer] ${name}: ${tab.loadInfo}`, result.timing);
    tab.missing = result.missing || [];
    const warn = loadWarnings(name, result);
    if (warn.length) toast(`${name}: ${warn.join(' / ')}`, true);
    if (active === tab) {
      controls.enabled = true;
      $('loading').classList.add('hidden');
      renderTree(); updateStatus(); syncSectionUI(); updateProps(); syncJointUI(true); syncExplodeUI();
    }
    renderTabs();
    scheduleBvhBuild(tab);
    requestRender();
  } catch (e) {
    if (tab.closed) return tab; // closed while loading (job cancelled)
    console.error(e);
    tab.loadError = e.message;
    toast(`${name}: ${e.message}`, true);
    closeTab(tab);
  } finally {
    clearInterval(timer);
  }
  return tab; // closed (and loadError set) when it failed
}


/** one worker mesh -> a part of tab (mesh in tab.model) */
function makePart(tab, m, id) {
  {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(m.position, 3));
    if (m.normal && m.normal.length === m.position.length) geo.setAttribute('normal', new THREE.BufferAttribute(m.normal, 3));
    geo.setIndex(new THREE.BufferAttribute(m.index, 1));
    if (!geo.getAttribute('normal')) geo.computeVertexNormals();
    if (m.colors) {
      geo.setAttribute('color', new THREE.BufferAttribute(m.colors, 3, true));
    }
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    const rgb = m.color || DEFAULT_COLOR;
    const mat = makePartMaterial(m.colors ? [1, 1, 1] : rgb, !!m.colors);
    mat.clippingPlanes = tab.clipPlanes;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.matrixAutoUpdate = false;
    mesh.visible = !m.hidden;
    const part = {
      id, name: m.name || '', mesh, material: mat, baseColor: mat.color.clone(), rgb, hasVertexColors: !!m.colors,
      visible: !m.hidden, opacity: m.opacity >= 0 && m.opacity < 1 ? m.opacity : 1, edges: m.edges, faceFirst: m.faceFirst, faceLast: m.faceLast,
      triCount: m.index.length / 3, box: geo.boundingBox.clone(), node: null, adj: null, link: m.link || null,
    };
    mesh.userData.part = part;
    tab.triCount += part.triCount;
    tab.model.add(mesh);
    return part;
  }
}
function buildModel(tab, result) {
  const parts = result.meshes.map((m, i) => makePart(tab, m, i));
  tab.parts = parts;
  if (result.robot) setupRobot(tab, result.robot, (result.warnings ||= []));
  for (const p of parts) if (p.opacity < 1) applyPart(tab, p);

  tab.nodes = [];
  const root = addTree(tab, result.tree, null, parts);
  if (!root.name) root.name = tab.name;
  tab.rootNode = root;
  tab.expanded.add(root.id);
  let n = root;
  while (n.children.length === 1 && !n.children[0].part) { n = n.children[0]; tab.expanded.add(n.id); }

  tab.box.makeEmpty();
  for (const p of parts) tab.box.union(p.box);
  if (tab.box.isEmpty()) tab.box.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
  tab.diag = tab.box.getSize(new THREE.Vector3()).length() || 1;
  tab.model.updateMatrixWorld(true);
  updateGhostState(tab);
  initSection(tab);
  tab.edgeDirty = true;
  setView(tab, 'iso', false);
}
/** a file's tree (src, the worker result's tree over `parts`) as model tree nodes below parent (null: it is the
 *  tab's root). Every new node lists its descendant parts, and so does parent. Returns the top new node. */
function addTree(tab, src, parent, parts) {
  const nodes = tab.nodes, first = nodes.length;
  const mk = (name, parent, part = null) => {
    const n = { id: nodes.length, name, parent, children: [], part, partList: [], depth: parent ? parent.depth + 1 : 0 };
    nodes.push(n);
    if (parent) parent.children.push(n);
    return n;
  };
  const walk = (src, parent) => {
    const kids = src.children || [];
    const meshes = src.meshes || [];
    if (parent && kids.length === 0 && meshes.length === 1) {
      const p = parts[meshes[0]];
      const n = mk(src.name || p.name || `Part ${meshes[0] + 1}`, parent, p);
      p.node = n;
      if (!p.name) p.name = n.name;
      return n;
    }
    const n = mk(src.name || (parent ? 'Assembly' : tab.name), parent);
    for (const c of kids) walk(c, n);
    for (const mi of meshes) {
      const p = parts[mi];
      const leaf = mk(p.name || src.name || `Body ${mi + 1}`, n, p);
      p.node = leaf;
      if (!p.name) p.name = leaf.name;
    }
    return n;
  };
  const top = walk(src, parent);
  // partList (descendant parts) bottom-up over the new nodes (the parent's list gets the top node's parts)
  for (let i = nodes.length - 1; i >= first; i--) {
    const n = nodes[i];
    if (n.part) n.partList.push(n.part);
    if (n.parent) for (const p of n.partList) n.parent.partList.push(p);
  }
  // parts without a node (should not happen) -> attach to the top node
  for (const p of parts) if (!p.node) { p.node = mk(p.name || `Part ${p.id + 1}`, top, p); top.partList.push(p); if (parent) parent.partList.push(p); }
  return top;
}

// Build BVHs during idle time so picking/hover never stalls later.
function scheduleBvhBuild(tab) {
  const queue = tab.parts.slice().sort((a, b) => b.triCount - a.triCount);
  const step = (deadline) => {
    if (tab.closed) return;
    const t0 = performance.now();
    while (queue.length && (deadline ? deadline.timeRemaining() > 2 : performance.now() - t0 < 8)) {
      const p = queue.pop();
      ensureBvh(p);
    }
    if (queue.length) (window.requestIdleCallback || setTimeout)(step, { timeout: 500 });
  };
  (window.requestIdleCallback || setTimeout)(step, { timeout: 500 });
}
function ensureBvh(p) {
  const g = p.mesh.geometry;
  if (!g.boundsTree) g.computeBoundsTree({ indirect: true, targetLeafSize: 12 });
}

// ---------------------------------------------------------------- URDF robots: joints move their links
// The geometry stays in world coordinates, as for every other file (picking, snapping, sections, faces and DXF
// read it directly): each part keeps a copy in its link's frame and is placed again whenever a joint above it moves.
const JOINT_KIND = { revolute: '회전', continuous: '연속 회전', prismatic: '직선' };
const _jMot = new THREE.Matrix4(), _jT = new THREE.Vector3();
function setupRobot(tab, r, warnings = []) {
  const links = new Map(r.links.map((n) => [n, { name: n, parts: [], world: new THREE.Matrix4(), placed: null }]));
  const joints = r.joints.map((j) => ({
    ...j, origin: new THREE.Matrix4().fromArray(j.origin), axis: new THREE.Vector3().fromArray(j.axis).normalize(),
    // home (set below): 0 = the URDF's zero pose, unless the limits exclude it: then the nearest limit
    home: 0, value: 0, master: null,
  }));
  const byName = new Map(joints.map((j) => [j.name, j]));
  for (const j of joints) { j.followers = []; if (j.mimic) j.master = byName.get(j.mimic.joint) || null; }
  // a master may only go where all of its mimic followers stay inside their own limits:
  // follower = a·q + b along the chain -> q range; the intersection is the master's usable range
  for (const f of joints) {
    if (!f.master || f.type === 'continuous') continue;
    let a = 1, b = 0, m = f;
    // f = a·x + b with x = value of m; m = k·y + c (its master y)  ->  f = (a·k)·y + (a·c + b)
    while (m.master) { b += a * m.mimic.offset; a *= m.mimic.multiplier; m = m.master; }
    if (a === 0) { // multiplier 0: the follower is the constant b, whatever the master does
      if (b < f.lower - 1e-12 || b > f.upper + 1e-12) warnings.push(`joint "${f.name}": mimic 값이 상수 ${b}로 자체 한계 밖입니다. 한계에 맞춰 표시합니다.`);
      continue;
    }
    const q1 = (f.lower - b) / a, q2 = (f.upper - b) / a;
    m.followers.push({ f, lo: Math.min(q1, q2), hi: Math.max(q1, q2) });
  }
  for (const j of joints) {
    if (j.master || !j.followers.length) { j.mlo = j.lower; j.mhi = j.upper; continue; }
    const lo = Math.max(j.type === 'continuous' ? -Infinity : j.lower, ...j.followers.map((x) => x.lo));
    const hi = Math.min(j.type === 'continuous' ? Infinity : j.upper, ...j.followers.map((x) => x.hi));
    if (lo > hi) { // no common range (exactly: an inverted range must never be used)
      warnings.push(`joint "${j.name}": mimic 관절(${j.followers.map((x) => x.f.name).join(', ')})의 한계와 맞는 범위가 없습니다. 자체 한계만 사용합니다.`);
      j.mlo = j.lower; j.mhi = j.upper;
    } else { j.mlo = Number.isFinite(lo) ? lo : j.lower; j.mhi = Number.isFinite(hi) ? hi : j.upper; }
  }
  for (const j of joints) j.value = j.home = j.type === 'fixed' ? 0 : Math.min(Math.max(0, j.mlo), j.mhi);
  for (const p of tab.parts) {
    const l = links.get(p.link);
    if (!l) continue;
    l.parts.push(p);
    const g = p.mesh.geometry, n = g.getAttribute('normal');
    p.local = { pos: g.getAttribute('position').array.slice(), nrm: n ? n.array.slice() : null, edges: p.edges.slice() };
  }
  tab.robot = {
    name: r.name, links, joints, byName, free: false, scheduled: false, axisJoint: null, panelOpen: true,
    ui: joints.filter((j) => j.type !== 'fixed').sort((a, b) => a.decl - b.decl),
  };
  poseRobot(tab, true);
}
/** effective joint value: mimic joints follow their master (chains are resolved; cycles were removed by the reader)
 *  and stop at their own limits unless the limits are lifted */
function jointValue(j, R) {
  if (!j.master) return j.value;
  const v = jointValue(j.master, R) * j.mimic.multiplier + j.mimic.offset;
  return R.free || j.type === 'continuous' ? v : Math.min(Math.max(v, j.lower), j.upper);
}
function jointMotion(j, q, out) {
  if (j.type === 'revolute' || j.type === 'continuous') return out.makeRotationAxis(j.axis, q);
  if (j.type === 'prismatic') { _jT.copy(j.axis).multiplyScalar(q * 1000); return out.makeTranslation(_jT.x, _jT.y, _jT.z); }
  return out.identity();
}
/** positions of a part closer than this are the same: its size * 1e-12, and the double rounding of the numbers that
 *  placed it (its coordinates, its placement's translation: a pivot or a joint far from its vertices) */
function geoTol(p, M = null) {
  const b = p.box;
  if (b.isEmpty()) return 1e-12;
  const size = b.getSize(_vGeo).length() || 1;
  const mag = Math.max(Math.abs(b.min.x), Math.abs(b.max.x)) + Math.max(Math.abs(b.min.y), Math.abs(b.max.y)) + Math.max(Math.abs(b.min.z), Math.abs(b.max.z));
  const e = M ? M.elements : null, t = e ? Math.abs(e[12]) + Math.abs(e[13]) + Math.abs(e[14]) : 0;
  return size * 1e-12 + (mag + t) * 4e-15;
}
const _vGeo = new THREE.Vector3();
/** Picks and measurements remember the pose of each part they were made on (stamped just before that part is placed
 *  again: until then it was where they were made). One goes when a part of it has moved, since then, by more than the
 *  rounding of the numbers involved: the largest displacement of a rigid motion over a part is at a corner of its
 *  (local) box. Each by its own pose: one made later, after a small move, is judged from there. */
function stampPoses(tab, p) {
  const cur = () => (p.placeM || _I4).clone();
  for (const x of tab.entities || []) if (x.part === p && !x.pose) x.pose = cur();
  for (const m of tab.measures) if (m.parts && [...m.parts].includes(p)) { m.poses ||= new Map(); if (!m.poses.has(p)) m.poses.set(p, cur()); }
  const pd = tab.pending;
  if (pd && pd.parts.includes(p)) { pd.poses ||= new Map(); if (!pd.poses.has(p)) pd.poses.set(p, cur()); }
}
/** corners of a part's box in the coordinates its placement applies to (computed once) */
function localCorners(p) {
  if (p.lcorners) return p.lcorners;
  const pos = p.local ? p.local.pos : p.mesh.geometry.getAttribute('position').array, b = new THREE.Box3();
  for (let i = 0; i < pos.length; i += 3) b.expandByPoint(_vGeo.set(pos[i], pos[i + 1], pos[i + 2]));
  return (p.lcorners = b.isEmpty() ? [] : boxCorners(b));
}
/** has part p moved, since pose M0, by more than rounding? */
function movedSince(p, M0) {
  if (!M0) return true;
  const M = p.placeM || _I4, tol = Math.max(geoTol(p, M0), geoTol(p, M));
  const a = new THREE.Vector3(), b = new THREE.Vector3();
  return localCorners(p).some((c) => a.copy(c).applyMatrix4(M).distanceTo(b.copy(c).applyMatrix4(M0)) > tol);
}
/** the picks and measurements (finished, pending) of parts ps that those parts moved away from */
function dropStale(tab, ps) {
  if (!ps.size) return;
  const stale = (poses, parts) => parts.some((p) => ps.has(p) && movedSince(p, poses && poses.get(p)));
  if (tab.entities && tab.entities.some((x) => ps.has(x.part))) {
    const keep = tab.entities.filter((x) => !(ps.has(x.part) && movedSince(x.part, x.pose)));
    if (keep.length !== tab.entities.length) setEntities(tab, keep);
  }
  const gone = tab.measures.filter((m) => m.parts && stale(m.poses, [...m.parts]));
  for (const m of gone) removeMeasure(tab, m);
  if (tab.pending && stale(tab.pending.poses, tab.pending.parts)) { disposeMeasure(tab.pending); tab.pending = null; }
  if (gone.length && active === tab) toast(`움직인 부품의 측정 ${gone.length}개를 지웠습니다.`);
}
/** rigid placement of a part: link-frame copy -> world (positions, normals, CAD edges), then bounds and BVH */
function placePart(p, M) {
  const g = p.mesh.geometry, e = M.elements;
  const xf = (src, dst, w) => {
    for (let i = 0; i < src.length; i += 3) {
      const x = src[i], y = src[i + 1], z = src[i + 2];
      dst[i] = e[0] * x + e[4] * y + e[8] * z + w * e[12];
      dst[i + 1] = e[1] * x + e[5] * y + e[9] * z + w * e[13];
      dst[i + 2] = e[2] * x + e[6] * y + e[10] * z + w * e[14];
    }
  };
  const pa = g.getAttribute('position');
  localCorners(p); // (from the loaded copy, before anything moves)
  xf(p.local.pos, pa.array, 1); pa.needsUpdate = true;
  (p.placeM ||= new THREE.Matrix4()).copy(M); // its pose now (picks and measurements compare with theirs)
  const na = g.getAttribute('normal');
  if (na && p.local.nrm) { xf(p.local.nrm, na.array, 0); na.needsUpdate = true; }
  xf(p.local.edges, p.edges, 1);
  g.computeBoundingBox(); g.computeBoundingSphere();
  p.box.copy(g.boundingBox);
  p.poseVer = (p.poseVer || 0) + 1; // invalidates cached section contours
  if (g.boundsTree) g.boundsTree.refit();
  p.adj = null; // CAD-edge adjacency is keyed by position
  disposeFaceCache(p);
}
/** forward kinematics; re-places the links whose pose changed. Returns the moved parts. */
function poseRobot(tab, initial = false) {
  const R = tab.robot;
  for (const l of R.links.values()) l.world.identity(); // roots stay at the origin
  for (const j of R.joints) { // breadth-first: the parent link is placed before its children
    R.links.get(j.child).world.multiplyMatrices(R.links.get(j.parent).world, j.origin).multiply(jointMotion(j, jointValue(j, R), _jMot));
  }
  const moved = [];
  for (const l of R.links.values()) {
    if (l.placed && l.placed.equals(l.world)) continue;
    l.placed = l.world.clone();
    for (const p of l.parts) { stampPoses(tab, p); placePart(p, l.world); moved.push(p); }
  }
  if (initial || !moved.length) return moved;
  partsMoved(tab, moved);
  if (R.axisJoint) showJointAxis(tab, R.axisJoint);
  return moved;
}
/** after parts were placed again (joints, or moved by the user): bounds, CAD edges, sections, picks, panels */
/** the parts' boxes changed (moved or added parts): model box, picked-face section range, section */
function modelBoxChanged(tab) {
  tab.box.makeEmpty();
  for (const p of tab.parts) tab.box.union(p.box);
  // a picked-face section keeps its position; its slider range follows the model (also while it is off)
  const c = tab.section.c;
  if (c.normal) { const [lo, hi] = boxRangeAlong(tab, c.normal); c.min = Math.min(lo, c.pos); c.max = Math.max(hi, c.pos); }
  if (tab.clipPlanes.length) { // caps, planes and slider ranges follow
    applySection(tab, true);
    if (active === tab) syncSectionUI();
  }
  if (tab.explode && tab.explode.steps.length) applyExplode(tab); // the exploded box follows (joints, placements)
}
function partsMoved(tab, moved) {
  const ms = new Set(moved);
  if (explodeOpen && tab === active) { syncExplodeCheck(); scheduleExplodeCheck(tab); } // geometry moved: check again
  modelBoxChanged(tab);
  updatePartEdges(tab, moved);
  // picked faces / edges / vertices of a moved part are stale, and so are measurements on it
  const g = placeReady && place.gesture && place.gesture.tab === tab ? place.gesture : null;
  // each pick and measurement by the pose it was made on; during a gesture they wait for its end
  const drop = new Set(moved);
  if (g) for (const p of moved) if (g.start.has(p)) {
    g.moved.add(p); drop.delete(p); // decided when the drag ends
    if (p.T) { const e = p.T.elements; g.peak = Math.max(g.peak || 0, Math.abs(e[12]) + Math.abs(e[13]) + Math.abs(e[14])); }
  }
  if (!tab.undoBusy) dropStale(tab, drop); // (undo puts back the measurements of the state it restores)
  if (active === tab && [...tab.selection].some((p) => ms.has(p))) updateProps();
  requestRender();
}
function schedulePose(tab) {
  const R = tab.robot;
  if (R.scheduled) return;
  R.scheduled = true;
  requestAnimationFrame(() => {
    R.scheduled = false;
    if (tab.closed) return;
    poseRobot(tab);
    if (active === tab) syncJointValues();
  });
}
function jointRange(R, j) {
  if (!R.free) return [j.mlo, j.mhi]; // own limits, narrowed by mimic followers
  if (j.type === 'continuous') return [j.lower, j.upper];
  if (j.type === 'prismatic') { const s = Math.max(j.upper - j.lower, 0.01); return [j.lower - s, j.upper + s]; }
  return [Math.min(j.lower, -Math.PI), Math.max(j.upper, Math.PI)];
}
const jointToDisp = (j, v) => (j.type === 'prismatic' ? v * 1000 : THREE.MathUtils.radToDeg(v)); // mm / °
const jointFromDisp = (j, v) => (j.type === 'prismatic' ? v / 1000 : THREE.MathUtils.degToRad(v));
const jointUnit = (j) => (j.type === 'prismatic' ? 'mm' : '°');
function setJoint(tab, j, v) {
  const R = tab.robot;
  const [lo, hi] = jointRange(R, j);
  if (!Number.isFinite(v)) return;
  // a continuous joint turns without end (the number box takes any angle) unless mimic followers bound it
  j.value = j.type === 'continuous' && (R.free || !j.followers.length) ? v : Math.min(Math.max(v, lo), hi);
  schedulePose(tab);
}
/** the joint axis (through the joint origin) drawn while its row is hovered or dragged */
const jointAxisMat = { line: new THREE.LineBasicMaterial({ color: 0xff5f9e, depthTest: false, transparent: true }),
  cone: new THREE.MeshBasicMaterial({ color: 0xff5f9e, depthTest: false, transparent: true }) };
function showJointAxis(tab, j) {
  const R = tab.robot;
  R.axisJoint = j;
  let a = tab.jointAxisObj;
  if (!a && j) { // one arrow per tab, reused (ArrowHelper's geometries are shared module-wide: never disposed)
    a = tab.jointAxisObj = new THREE.ArrowHelper();
    a.line.material.dispose(); a.cone.material.dispose();
    a.line.material = jointAxisMat.line; a.cone.material = jointAxisMat.cone;
    a.line.renderOrder = a.cone.renderOrder = 10;
    a.traverse((o2) => { o2.raycast = () => {}; });
    tab.overlay.add(a);
  }
  if (a) a.visible = !!j;
  if (j) {
    const F = new THREE.Matrix4().multiplyMatrices(R.links.get(j.parent).world, j.origin); // joint frame
    const o = new THREE.Vector3().setFromMatrixPosition(F), d = j.axis.clone().transformDirection(F);
    const len = tab.diag * 0.18;
    a.position.copy(o).addScaledVector(d, -len * 0.5);
    a.setDirection(d);
    a.setLength(len, len * 0.18, len * 0.08);
  }
  requestRender();
}

function syncJointUI(fromLoad = false) {
  const tab = active, R = tab && !tab.loading ? tab.robot : null;
  $('btnJoints').classList.toggle('hidden', !R);
  const panel = $('jointPanel');
  if (!R) panel.classList.add('hidden');
  else {
    if (fromLoad && COMPACT.matches) toggleSectionPanel(false);
    panel.classList.toggle('hidden', !R.panelOpen);
    renderJointPanel();
  }
  $('btnJoints').classList.toggle('active', !!R && !panel.classList.contains('hidden'));
}
function toggleJointPanel(force) {
  const R = active && !active.loading && active.robot;
  if (!R) return;
  R.panelOpen = force ?? !R.panelOpen;
  if (R.panelOpen && COMPACT.matches) toggleSectionPanel(false); // phones: one sheet at the top
  if (!R.panelOpen) showJointAxis(active, null);
  syncJointUI();
  syncPlaceUI();
}
function renderJointPanel() {
  const tab = active, R = tab && tab.robot;
  const el = $('jointList');
  el.innerHTML = '';
  if (!R) return;
  $('jointFree').checked = R.free;
  $('jointTitle').textContent = `관절 (${R.ui.length})`;
  if (!R.ui.length) { el.innerHTML = '<div class="hint">움직일 수 있는 관절이 없습니다.</div>'; return; }
  const d1 = (v) => fmt(v, 1);
  for (const j of R.ui) {
    const [lo, hi] = jointRange(R, j);
    const lim = j.type === 'continuous' ? '제한 없음' : `${d1(jointToDisp(j, j.lower))} … ${d1(jointToDisp(j, j.upper))} ${jointUnit(j)}${j.hasLimit ? '' : ' (URDF에 없음)'}`;
    const tip = [`${j.name} · ${JOINT_KIND[j.type]} 관절`, `${j.parent} → ${j.child}`, `축 (${j.axis.toArray().map((x) => fmt(x, 3)).join(', ')})`, `한계 ${lim}`];
    if (Math.abs(j.mlo - j.lower) > 1e-12 || Math.abs(j.mhi - j.upper) > 1e-12) tip.push(`사용 범위 ${d1(jointToDisp(j, j.mlo))} … ${d1(jointToDisp(j, j.mhi))} ${jointUnit(j)} (mimic 관절 ${j.followers.map((x) => x.f.name).join(', ')}의 한계)`);
    if (j.master) tip.push(`mimic: ${j.master.name} × ${j.mimic.multiplier}${j.mimic.offset ? ` + ${d1(jointToDisp(j, j.mimic.offset))}${jointUnit(j)}` : ''}`);
    tip.push('이름 클릭: 이 관절이 움직이는 부품 선택');
    const row = document.createElement('div');
    row.className = 'jrow' + (j.master ? ' mimic' : '');
    row.dataset.j = j.name;
    row.title = tip.join('\n');
    const step = j.type === 'prismatic' ? 0.01 : 0.1;
    const dis = j.master ? ' disabled' : '';
    row.innerHTML = `<span class="jname">${escapeHtml(j.name)}</span>` +
      `<input type="range" class="jpos" min="${jointToDisp(j, lo)}" max="${jointToDisp(j, hi)}" step="any"${dis} aria-label="${escapeHtml(j.name)}">` +
      `<input type="number" class="jnum" step="${step}"${j.type === 'continuous' ? '' : ` min="${jointToDisp(j, lo)}" max="${jointToDisp(j, hi)}"`}${dis}>` +
      `<span class="junit">${jointUnit(j)}</span>`;
    el.appendChild(row);
  }
  syncJointValues();
}
function syncJointValues() {
  const R = active && active.robot;
  if (!R) return;
  for (const row of $('jointList').querySelectorAll('.jrow')) {
    const j = R.byName.get(row.dataset.j);
    const v = jointToDisp(j, jointValue(j, R));
    row.querySelector('.jpos').value = String(v);
    const num = row.querySelector('.jnum');
    if (document.activeElement !== num) num.value = fmt(v, j.type === 'prismatic' ? 2 : 1);
  }
}
const jointOfRow = (el) => { const row = el.closest && el.closest('.jrow'); return row && active && active.robot ? active.robot.byName.get(row.dataset.j) : null; };
$('jointList').addEventListener('input', (e) => {
  const j = jointOfRow(e.target);
  if (!j || !e.target.classList.contains('jpos')) return;
  record(active, 'joint:' + j.name);
  setJoint(active, j, jointFromDisp(j, Number(e.target.value)));
});
$('jointList').addEventListener('change', (e) => {
  const j = jointOfRow(e.target);
  if (!j || !e.target.classList.contains('jnum')) return;
  const v = Number(e.target.value);
  if (e.target.value.trim() !== '' && Number.isFinite(v)) { record(active); setJoint(active, j, jointFromDisp(j, v)); }
  syncJointValues();
});
$('jointList').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.classList.contains('jnum')) e.target.blur(); });
$('jointList').addEventListener('focusout', () => setTimeout(syncJointValues));
// clicking a joint's name selects what it moves (the child link and everything below it)
$('jointList').addEventListener('click', (e) => {
  const j = jointOfRow(e.target);
  if (!j || !e.target.classList.contains('jname')) return;
  const tab = active, R = tab.robot;
  // the joint and every mimic joint that follows it (directly or through a chain), with all links below them
  const drives = (k) => { for (let m = k; m; m = m.master) if (m === j) return true; return false; };
  const below = new Set(R.joints.filter(drives).map((k) => k.child));
  for (const k of R.joints) if (below.has(k.parent)) below.add(k.child); // breadth-first order: one pass
  const list = tab.parts.filter((p) => below.has(p.link) && p.visible);
  selectParts(list);
  if (list[0]) revealPart(tab, list[0]);
});
// the axis shows while a row is hovered, dragged or focused from the keyboard
let jointDrag = false;
const jointListHovered = () => $('jointList').matches(':hover');
$('jointList').addEventListener('pointerover', (e) => { const j = jointOfRow(e.target); if (j && !jointDrag && active.robot.axisJoint !== j) showJointAxis(active, j); });
$('jointList').addEventListener('pointerdown', (e) => { if (e.target.classList.contains('jpos')) jointDrag = true; });
window.addEventListener('pointerup', () => {
  if (!jointDrag) return;
  jointDrag = false;
  if (active && active.robot && !jointListHovered()) showJointAxis(active, null);
});
$('jointList').addEventListener('pointerleave', () => { if (!jointDrag && active && active.robot) showJointAxis(active, null); });
$('jointList').addEventListener('focusin', (e) => { const j = jointOfRow(e.target); if (j && e.target.matches(':focus-visible')) showJointAxis(active, j); });
$('jointList').addEventListener('focusout', (e) => { if (active && active.robot && !jointDrag && !jointListHovered() && !$('jointList').contains(e.relatedTarget)) showJointAxis(active, null); });
$('jointFree').onchange = (e) => {
  const tab = active, R = tab && tab.robot;
  if (!R) return;
  record(tab);
  R.free = e.target.checked;
  if (!R.free) for (const j of R.ui) if (!j.master) setJoint(tab, j, j.value); // same rule as typing a value
  renderJointPanel();
  schedulePose(tab);
};
$('btnJointHome').onclick = () => {
  const tab = active, R = tab && tab.robot;
  if (!R) return;
  record(tab);
  for (const j of R.joints) j.value = j.home;
  schedulePose(tab);
};
$('btnJoints').onclick = () => toggleJointPanel();

// ---------------------------------------------------------------- materials / visibility
let colorEditing = false;
function effOpacity(tab, p) { return (p.placing ? Math.min(p.opacity, 0.5) : p.opacity) * tab.globalOpacity; } // placing: half
function applyPart(tab, p) {
  const o = effOpacity(tab, p);
  const m = p.material;
  m.opacity = o;
  m.transparent = o < 0.999;
  m.depthWrite = !m.transparent;
  p.mesh.visible = p.visible && o > 0.004;
  // while the color picker is open, show selected parts in their true color (no highlight tint)
  const sel = tab.selection.has(p) && !colorEditing;
  m.color.copy(p.baseColor);
  if (sel) m.color.lerp(SEL_TINT, 0.5);
  else if (tab.hover === p && !tab.selection.has(p)) m.color.lerp(HOVER_TINT, 0.25);
  m.emissive.copy(sel ? SEL_EMISSIVE : BLACK);
}
function refreshParts(tab, list = tab.parts) {
  for (const p of list) applyPart(tab, p);
  updateGhostState(tab);
  if (tab.caps.length || (tab.section && tab.section.showPlanes && tab.clipPlanes.length)) applySection(tab);
  // measurements on parts that are all hidden are hidden with them, and all of them while the model is exploded
  // (they are where the parts are assembled)
  for (const m of tab.measures || []) {
    const v = !exploded(tab) && (!m.parts || !m.parts.size || [...m.parts].some((q) => q.visible && q.mesh.visible));
    m.group.visible = v;
    m.group.traverse((o) => { if (o.isCSS2DObject) o.visible = v; });
  }
  tab.edgeDirty = true;
  if (placeReady && tab === active) syncPlaceUI(); // visibility / opacity decide which parts can be placed
  if (explodeOpen && tab === active) { syncExplodeCheck(); scheduleExplodeCheck(tab); } // shown parts take part in the check
  requestRender();
}

function rebuildEdges(tab) {
  for (const e of tab.edgeObjs) { e.removeFromParent(); e.geometry.dispose(); e.material.dispose(); }
  tab.edgeObjs = [];
  tab.edgeSlots = new Map(); // part -> where its edges sit in the merged buffers (moved robot links update in place)
  tab.edgeDirty = false;
  if (!tab.showEdges) return;
  // one merged draw call per opacity bin (bin 10 = opaque) and per set of exploded-view steps that move the parts
  // (those edges follow their parts by the object's matrix, see explodeEdgeMatrices)
  const sig = tab.explode && tab.explode.steps.length ? EX.stepsOfParts(tab.explode.steps) : null;
  const byKey = new Map();
  for (const p of tab.parts) {
    if (!p.mesh.visible || !p.edges.length) continue;
    const o = effOpacity(tab, p), st = sig && sig.get(p);
    const gi = o >= 0.999 ? 10 : Math.min(9, Math.round(o * 10)), key = st ? `${gi}|${st.join(',')}` : String(gi);
    let g = byKey.get(key);
    if (!g) byKey.set(key, (g = { gi, steps: st || null, list: [] }));
    g.list.push(p);
  }
  for (const { gi, steps, list } of byKey.values()) {
    let total = 0;
    for (const p of list) total += p.edges.length;
    const arr = new Float32Array(total);
    const attr = new THREE.BufferAttribute(arr, 3);
    let o = 0;
    for (const p of list) { arr.set(p.edges, o); tab.edgeSlots.set(p, { attr, off: o }); o += p.edges.length; }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', attr);
    const mat = new THREE.LineBasicMaterial({ color: 0x14171c, clippingPlanes: tab.clipPlanes });
    if (gi < 10) { mat.transparent = true; mat.opacity = Math.max(0.06, (gi / 10) * 0.6); mat.depthWrite = false; }
    const ls = new THREE.LineSegments(g, mat);
    ls.matrixAutoUpdate = false;
    ls.frustumCulled = false;
    ls.raycast = () => {};
    ls.userData.exSteps = steps;
    tab.scene.add(ls);
    tab.edgeObjs.push(ls);
  }
  if (sig) explodeEdgeMatrices(tab);
}
/** moved parts' CAD edges -> their slots in the merged buffers (only those ranges are uploaded again) */
function updatePartEdges(tab, parts) {
  if (tab.edgeDirty || !tab.edgeSlots) { tab.edgeDirty = true; return; }
  for (const p of parts) {
    const s = tab.edgeSlots.get(p);
    if (!s) continue; // hidden, or no edges
    s.attr.array.set(p.edges, s.off);
    s.attr.addUpdateRange(s.off, p.edges.length);
    s.attr.needsUpdate = true;
  }
}

// ---------------------------------------------------------------- camera / views
function viewSize() { return { w: viewportEl.clientWidth || 1, h: viewportEl.clientHeight || 1 }; }
function syncCameraAspect(tab) {
  const { w, h } = viewSize();
  const a = w / h;
  tab.persp.aspect = a;
  tab.persp.updateProjectionMatrix();
  const half = tab.diag;
  tab.ortho.left = -half * a; tab.ortho.right = half * a; tab.ortho.top = half; tab.ortho.bottom = -half;
  tab.ortho.updateProjectionMatrix();
}

/** size of the model as it is now (parts can be moved far from where the tab's scale tab.diag was taken) */
const reachOf = (tab) => { const b = modelBox(tab); return Math.max(tab.diag, b.isEmpty() ? 0 : b.getSize(_vReach).length()); };
const _vReach = new THREE.Vector3();
const _vCam = new THREE.Vector3(), _vCam2 = new THREE.Vector3(), _vCam3 = new THREE.Vector3();
/** draw something that ignores depth (origin marker, placement handles) with a clip range that cannot cut it */
function renderUnclipped(scene, cam) {
  renderer.render(scene, wideOf(cam));
}
/** orthographic: the picture does not depend on the camera's distance, but picking does (rays start at the camera)
 *  and so does depth precision (the clip range). The camera is placed on its view line just in front of everything
 *  that is drawn with depth or picked - parts, section-plane handles, overlays - and the clip range
 *  spans exactly that. Returns [near, far]. */
function fitOrthoDepth(tab, cam) {
  const dir = cam.getWorldDirection(_vCam);
  // content (drawn with depth) sets the clip range. The placement handles are drawn unclipped and their rays come
  // from their own camera (tcCamera): they do not move this one (a handle far away would cost the content precision)
  let cmin = Infinity, cmax = -Infinity;
  let mag = 0; // size of the content's coordinates
  const depth = (v) => _vCam2.copy(v).sub(cam.position).dot(dir);
  const content = (t0, t1) => { if (t0 < cmin) cmin = t0; if (t1 > cmax) cmax = t1; };
  const points = (pts) => {
    const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i], y = pts[i + 1], z = pts[i + 2], t = (x - cx) * dir.x + (y - cy) * dir.y + (z - cz) * dir.z;
      if (t < cmin) cmin = t; if (t > cmax) cmax = t;
      const a = Math.abs(x) + Math.abs(y) + Math.abs(z); if (a > mag) mag = a;
    }
  };
  const boxAlong = (b, m) => { // world extent along the view of box b (transformed by matrix m)
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < 8; i++) {
      _vCam3.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z);
      if (m) _vCam3.applyMatrix4(m);
      const t = depth(_vCam3); if (t < lo) lo = t; if (t > hi) hi = t;
    }
    content(lo, hi);
  };
  const exOffs = exploded(tab) ? tab.explode.offs : null;
  for (const p of tab.parts) {
    if (!p.visible || !p.mesh.visible || p.box.isEmpty()) continue; // hidden parts are neither drawn nor picked
    // what the sections leave of its triangles (exploded: where it is drawn; no sections then)
    points(keptMeshPoints(tab, p.mesh.geometry, exOffs && exOffs.has(p) ? p.mesh.matrixWorld : null, p));
  }
  // what the overlay draws: measurements and their labels, picked-entity highlights, joint axes, section planes
  tab.overlay.updateMatrixWorld(); // transforms changed since the last frame (a joint arrow just placed)
  tab.overlay.traverseVisible((o) => {
    // labels and lines / points drawn without depth test are drawn unclipped (renderOverlay): no depth needed
    if (o.isCSS2DObject || noDepth(o)) return;
    const g = o.geometry, pa = g && g.getAttribute('position');
    if (!pa) return;
    if (!g.boundingBox) g.computeBoundingBox();
    if (g.boundingBox.isEmpty() || !Number.isFinite(g.boundingBox.min.x)) return;
    const wb = _ovBox.copy(g.boundingBox).applyMatrix4(o.matrixWorld);
    const clips = o.material && o.material.clippingPlanes && o.material.clippingPlanes.length && tab.clipPlanes.length;
    if (clips) { // clipped by the section: only what it leaves of it (a face of a cut part)
      if (o.isMesh) points(keptMeshPoints(tab, g, o.matrixWorld));
      else if (o.isLine || o.isPoints) points(keptLinePoints(tab, o));
      else for (const v of keptPoints(tab, wb)) points([v.x, v.y, v.z]);
      return;
    }
    if (pa.count <= 512) { // lines, points, small meshes: their own vertices (the box of a diagonal line is far bigger)
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < pa.count; i++) {
        const t = depth(_vCam3.fromBufferAttribute(pa, i).applyMatrix4(o.matrixWorld));
        if (t < lo) lo = t; if (t > hi) hi = t;
        const a = Math.abs(_vCam3.x) + Math.abs(_vCam3.y) + Math.abs(_vCam3.z); if (a > mag) mag = a;
      }
      if (lo <= hi) content(lo, hi);
      return;
    }
    boxAlong(wb, null);
    const a = Math.max(Math.abs(wb.min.x), Math.abs(wb.max.x)) + Math.max(Math.abs(wb.min.y), Math.abs(wb.max.y)) + Math.max(Math.abs(wb.min.z), Math.abs(wb.max.z));
    if (a > mag) mag = a;
  });
  if (!(cmin < Infinity)) return [cam.near, cam.far]; // nothing drawn
  // the GPU computes depths in float32 from numbers this large (camera and vertex coordinates): a margin for its rounding
  const margin = Math.max((cmax - cmin) * 0.05, 1e-3, mag * 6e-7);
  const front = cmin - margin; // the camera goes here: everything is in front of it
  cam.position.addScaledVector(dir, front);
  cam.updateMatrixWorld();
  return [cmin - front - margin * 0.5, cmax - front + margin]; // the clip range brackets the content only
}
/** box b lies entirely on the discarded side of clip plane pl */
function boxOutside(b, pl) {
  const n = pl.normal, c = b.getCenter(_vCam3), h = b.getSize(_vCam2).multiplyScalar(0.5);
  return pl.distanceToPoint(c) + Math.abs(n.x) * h.x + Math.abs(n.y) * h.y + Math.abs(n.z) * h.z < 0;
}
const _ovBox = new THREE.Box3(), _ovBox2 = new THREE.Box3();
const noDepth = (o) => !!o.material && !Array.isArray(o.material) && o.material.depthTest === false;
const _wideCam = new THREE.OrthographicCamera();
/** a copy of an orthographic camera whose clip range cannot cut anything (for things drawn without depth test) */
function wideOf(cam) {
  if (!cam.isOrthographicCamera) return cam;
  _wideCam.copy(cam, false);
  _wideCam.near = cam.near - 1e13; _wideCam.far = cam.far + 1e13;
  _wideCam.updateProjectionMatrix();
  return _wideCam;
}
/** the overlay: what is drawn with depth inside the fitted clip range, what is drawn without depth test unclipped */
function renderOverlay(tab, cam) {
  const nd = [];
  tab.overlay.traverseVisible((o) => { if (noDepth(o)) nd.push(o); });
  for (const o of nd) o.layers.set(1);
  renderer.render(tab.overlay, cam);
  if (nd.length) {
    const w = wideOf(cam), mask = w.layers.mask;
    w.layers.set(1);
    renderer.render(tab.overlay, w);
    w.layers.mask = mask;
  }
  for (const o of nd) o.layers.set(0);
}
/** the camera a view is drawn and picked with. Perspective: the view's own. Orthographic: a copy of it moved along
 *  its view line to just in front of what is drawn, with a clip range around exactly that - the picture is the
 *  same (orthographic), depth precision and rays fit the content. The view's camera (orbit, target) is untouched. */
function viewCam(tab) {
  const cam = tab.camera;
  if (!cam.isOrthographicCamera) return cam;
  const rc = tab.viewCam || (tab.viewCam = new THREE.OrthographicCamera());
  rc.copy(cam, false);
  [rc.near, rc.far] = fitOrthoDepth(tab, rc);
  rc.updateProjectionMatrix();
  return rc;
}
function updateClipRange(tab) {
  const cam = tab.camera;
  const d = cam.position.distanceTo(tab.target);
  const toCenter = cam.position.distanceTo(modelBox(tab).getCenter(_v1));
  const reach = reachOf(tab);
  if (cam.isPerspectiveCamera) {
    cam.near = Math.max(d * 0.01, tab.diag * 1e-6, (toCenter - reach) * 0.9, 1e-4);
    cam.near = Math.min(cam.near, Math.max(d * 0.5, 1e-4));
    cam.far = toCenter + reach * 1.5 + d;
  } else {
    cam.near = -(toCenter + reach * 2);
    cam.far = toCenter + reach * 2;
  }
  cam.updateProjectionMatrix();
}

const VIEWS = {
  iso: [1, -1, 0.8], front: [0, -1, 0], back: [0, 1, 0], right: [1, 0, 0], left: [-1, 0, 0],
  top: [0, -1e-4, 1], bottom: [0, 1e-4, -1],
};
let camAnim = null;

function fitParams(tab, box, dir) {
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const r = Math.max(sphere.radius, tab.diag * 1e-4);
  const cam = tab.camera;
  if (cam.isPerspectiveCamera) {
    const fov = THREE.MathUtils.degToRad(cam.fov);
    const fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * cam.aspect));
    const dist = (r / Math.sin(fit / 2)) * 1.05;
    return { target: sphere.center, pos: sphere.center.clone().addScaledVector(dir, dist), zoom: cam.zoom };
  }
  const half = Math.min(cam.top, cam.right);
  return { target: sphere.center, pos: sphere.center.clone().addScaledVector(dir, reachOf(tab) * 2), zoom: half / (r * 1.08) };
}

/** toUp: camera up at the end (named views bring Z back up after free rotation); null keeps it */
function animateCamera(tab, toPos, toTarget, toZoom, ms = 280, toUp = null) {
  const cam = tab.camera;
  freeRot.left = freeRot.up = 0;
  if (cam.position.distanceToSquared(tab.target) < 1e-20) ms = 0; // degenerate start (fresh camera)
  if (ms <= 0) {
    camAnim = null;
    if (toUp) cam.up.copy(toUp);
    tab.target.copy(toTarget);
    cam.position.copy(toPos);
    cam.zoom = toZoom;
    cam.updateProjectionMatrix();
    cam.lookAt(tab.target);
    requestRender();
    return;
  }
  const fromPos = cam.position.clone(), fromTarget = tab.target.clone(), fromZoom = cam.zoom, fromUp = cam.up.clone();
  const qUp = toUp ? new THREE.Quaternion().setFromUnitVectors(fromUp, toUp) : null;
  const fromOff = fromPos.clone().sub(fromTarget), toOff = toPos.clone().sub(toTarget);
  const fromDist = fromOff.length(), toDist = toOff.length();
  const q = new THREE.Quaternion().setFromUnitVectors(fromOff.normalize(), toOff.normalize());
  const qi = new THREE.Quaternion();
  const t0 = performance.now();
  camAnim = { tab, step(now) { const t = Math.min(1, (now - t0) / ms); apply(t); return t < 1; } };
  function apply(t) {
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const dir = fromOff.clone().applyQuaternion(qi.identity().slerp(q, e));
    tab.target.lerpVectors(fromTarget, toTarget, e);
    cam.position.copy(tab.target).addScaledVector(dir, fromDist + (toDist - fromDist) * e);
    cam.zoom = fromZoom + (toZoom - fromZoom) * e;
    cam.updateProjectionMatrix();
    if (qUp) cam.up.copy(fromUp).applyQuaternion(new THREE.Quaternion().slerp(qUp, e)).normalize();
    cam.lookAt(tab.target);
    requestRender();
  }
}

function visibleBox(tab, list) {
  const b = new THREE.Box3();
  for (const p of list) if (p.mesh.visible) b.union(shownBox(tab, p)); // exploded: where the parts are drawn
  if (b.isEmpty()) b.copy(modelBox(tab));
  return b;
}

function setView(tab, name, animate = true) {
  if (!tab) return;
  const cam = tab.camera;
  const dir = name === 'fit'
    ? cam.position.clone().sub(tab.target).normalize()
    : new THREE.Vector3(...VIEWS[name]).normalize();
  const sel = name === 'fit' && tab.selection.size ? [...tab.selection] : tab.parts;
  syncCameraAspect(tab);
  const f = fitParams(tab, visibleBox(tab, sel), dir);
  animateCamera(tab, f.pos, f.target, f.zoom, animate ? 300 : 0, name === 'fit' ? null : Z_UP);
}
const Z_UP = new THREE.Vector3(0, 0, 1);

function fitSelection() {
  if (!active) return;
  setView(active, 'fit');
}

function toggleProjection() {
  const tab = active;
  if (!tab || tab.loading) return;
  const from = tab.camera;
  const off = from.position.clone().sub(tab.target);
  const dir = off.clone().normalize();
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(tab.persp.fov) / 2);
  syncCameraAspect(tab);
  if (!tab.isOrtho) {
    const d = off.length();
    tab.ortho.zoom = tab.ortho.top / (d * tanHalf);
    tab.ortho.position.copy(tab.target).addScaledVector(dir, reachOf(tab) * 2);
    tab.camera = tab.ortho;
  } else {
    const halfH = tab.ortho.top / tab.ortho.zoom;
    tab.persp.position.copy(tab.target).addScaledVector(dir, halfH / tanHalf);
    tab.camera = tab.persp;
  }
  tab.isOrtho = !tab.isOrtho;
  tab.camera.up.copy(from.up);
  tab.camera.lookAt(tab.target);
  tab.camera.updateProjectionMatrix();
  controls.object = tab.camera;
  controls.update();
  syncToolbar();
  requestRender();
}

// ---------------------------------------------------------------- picking
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();

function boxCorners(b) {
  const out = [];
  for (let i = 0; i < 8; i++) out.push(new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z));
  return out;
}
const BOX_FACES = [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]];
/** convex polygon (points) clipped by every plane (Sutherland–Hodgman); [] when nothing is left */
function clipPoly(poly, planes) {
  for (const pl of planes) {
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], da = pl.distanceToPoint(a), db = pl.distanceToPoint(b);
      const ia = da >= -numEps(a), ib = db >= -numEps(b); // on the plane (rounding): kept, as drawn
      if (ia) out.push(a);
      if (ia !== ib) out.push(new THREE.Vector3().lerpVectors(a, b, Math.min(Math.max(da / (da - db), 0), 1)));
    }
    poly = out;
    if (!poly.length) break;
  }
  return poly;
}
/** the corners of what the active sections leave of (world) box b: its faces clipped by every plane, and where three
 *  planes meet inside it. Empty: nothing is left. */
function keptPoints(tab, b) {
  const planes = tab.clipPlanes, k = boxCorners(b);
  if (!planes.length) return k;
  const pts = [];
  for (const f of BOX_FACES) pts.push(...clipPoly(f.map((i) => k[i]), planes));
  for (const v of triplePoints(planes)) {
    const e = numEps(v);
    if (v.x >= b.min.x - e && v.x <= b.max.x + e && v.y >= b.min.y - e && v.y <= b.max.y + e && v.z >= b.min.z - e && v.z <= b.max.z + e) pts.push(v);
  }
  return pts;
}
/** points where three of the planes meet that all the planes keep */
function triplePoints(planes) {
  const out = [];
  for (let i = 0; i < planes.length; i++) for (let j = i + 1; j < planes.length; j++) for (let m = j + 1; m < planes.length; m++) {
    const v = planesMeet(planes[i], planes[j], planes[m]);
    if (v && planes.every((pl) => pl.distanceToPoint(v) >= -numEps(v))) out.push(v);
  }
  return out;
}
function planesMeet(a, b, c) {
  const n1 = a.normal, n2 = b.normal, n3 = c.normal;
  const d = n1.dot(_v1.crossVectors(n2, n3));
  if (Math.abs(d) < 1e-12) return null;
  return new THREE.Vector3().crossVectors(n2, n3).multiplyScalar(-a.constant)
    .add(_v2.crossVectors(n3, n1).multiplyScalar(-b.constant)).add(_v3.crossVectors(n1, n2).multiplyScalar(-c.constant)).divideScalar(d);
}
const _kc = Array.from({ length: 8 }, () => new THREE.Vector3());
const _kt = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
/** what the active sections leave of a mesh (geometry g, world matrix m or null), as points (x, y, z, x, y, z, ...)
 *  whose extent in any direction covers the kept triangles: BVH nodes the planes keep whole give their box corners,
 *  triangles a plane crosses are clipped. part: a closed part with section caps on also adds where three planes meet
 *  inside it. Cached per planes, matrix and vertex version. */
function keptMeshPoints(tab, g, m, part = null) {
  const pa = g.getAttribute('position'), planes = tab.clipPlanes;
  if (!pa) return [];
  if (!planes.length) {
    if (!g.boundingBox) g.computeBoundingBox();
    const out = [];
    for (const v of boxCorners(g.boundingBox)) { if (m) v.applyMatrix4(m); out.push(v.x, v.y, v.z); }
    return out;
  }
  const caps = !!(part && tab.section && tab.section.caps && planes.length >= 3);
  const key = planes.map((pl) => `${pl.normal.x},${pl.normal.y},${pl.normal.z},${pl.constant}`).join(';') + `|${pa.version}|${caps}|` + (m ? m.elements.join(',') : '');
  const c = g.userData.kept;
  if (c && c.key === key) return c.pts;
  const pts = [];
  const push = (v) => pts.push(v.x, v.y, v.z);
  const tri = (a, b, d) => {
    _kt[0].copy(a); _kt[1].copy(b); _kt[2].copy(d);
    if (m) for (const v of _kt) v.applyMatrix4(m);
    for (const v of clipPoly(_kt, planes)) push(v);
  };
  const ix = g.getIndex(), nTri = (ix ? ix.count : pa.count) / 3;
  if (!g.boundsTree && nTri > 4096 && part) ensureBvh(part);
  else if (!g.boundsTree && nTri > 4096) g.computeBoundsTree();
  if (g.boundsTree) {
    g.boundsTree.shapecast({
      intersectsBounds: (box) => {
        for (let i = 0; i < 8; i++) {
          _kc[i].set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
          if (m) _kc[i].applyMatrix4(m);
        }
        let whole = true;
        for (const pl of planes) {
          let n = 0;
          for (const v of _kc) if (pl.distanceToPoint(v) >= -numEps(v)) n++;
          if (n === 0) return NOT_INTERSECTED; // all of it is cut away
          if (n < 8) whole = false;
        }
        if (whole) { for (const v of _kc) push(v); return NOT_INTERSECTED; } // kept whole: its box
        return INTERSECTED;
      },
      intersectsTriangle: (t) => { tri(t.a, t.b, t.c); return false; },
    });
  } else {
    const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
    for (let i = 0; i < nTri; i++) {
      const i0 = ix ? ix.getX(i * 3) : i * 3, i1 = ix ? ix.getX(i * 3 + 1) : i * 3 + 1, i2 = ix ? ix.getX(i * 3 + 2) : i * 3 + 2;
      tri(A.fromBufferAttribute(pa, i0), B.fromBufferAttribute(pa, i1), C.fromBufferAttribute(pa, i2));
    }
  }
  if (caps) for (const v of triplePoints(planes)) if (pointInPart(part, v, numEps(v))) push(v); // a corner of the caps
  g.userData.kept = { key, pts };
  return pts;
}
/** what the active sections leave of the segments (or points) of a line object, as points */
function keptLinePoints(tab, o) {
  const pa = o.geometry.getAttribute('position'), planes = tab.clipPlanes, out = [];
  const n = pa.count, m = o.matrixWorld, A = new THREE.Vector3(), B = new THREE.Vector3();
  const seg = (i, j) => {
    A.fromBufferAttribute(pa, i).applyMatrix4(m); B.fromBufferAttribute(pa, j).applyMatrix4(m);
    let t0 = 0, t1 = 1;
    for (const pl of planes) {
      const da = pl.distanceToPoint(A), db = pl.distanceToPoint(B);
      if (da < 0 && db < 0) return;
      if (da < 0) t0 = Math.max(t0, da / (da - db));
      else if (db < 0) t1 = Math.min(t1, da / (da - db));
    }
    if (t0 > t1) return;
    for (const t of [t0, t1]) { const v = _v3.lerpVectors(A, B, t); out.push(v.x, v.y, v.z); }
  };
  if (o.isLineSegments) for (let i = 0; i + 1 < n; i += 2) seg(i, i + 1);
  else if (o.isLine) for (let i = 0; i + 1 < n; i++) seg(i, i + 1);
  else for (let i = 0; i < n; i++) seg(i, i);
  return out;
}
/** rounding tolerance of computations with coordinates around point v (double precision, generous) */
const numEps = (v) => (Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z)) * 1e-12 + 1e-9;
/** ... and with a ray hit's triangle (its corners can be far larger numbers than the hit point) */
function hitEps(h) { return hitSpan(h, null) * 1e-12 + 1e-9; }
/** spacing of float32 numbers at x, in x's own binade (the smaller one, below, at an exact power of two) */
const f32ulp = (x) => {
  const a = Math.abs(x);
  if (!a) return 0;
  const e = Math.floor(Math.log2(a)), u = 2 ** (e - 23);
  return a === 2 ** e ? u / 2 : u;
};
/** largest |x| + |y| + |z| of a hit point and its triangle's corners (weighted by |n| per axis: only along n) */
function hitSpan(h, n) {
  const w = n ? [Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)] : [1, 1, 1];
  const f = (x, y, z) => Math.abs(x) * w[0] + Math.abs(y) * w[1] + Math.abs(z) * w[2];
  let m = f(h.point.x, h.point.y, h.point.z);
  const g = h.object && h.object.geometry ? h.object.geometry : h.part && h.part.mesh ? h.part.mesh.geometry : null;
  const pa = g && g.getAttribute('position');
  let k = null;
  if (h.face) k = [h.face.a, h.face.b, h.face.c];
  else if (pa && Number.isInteger(h.tri) && h.tri >= 0) { const ix = g.getIndex(), t = h.tri * 3; k = [0, 1, 2].map((j) => (ix ? ix.getX(t + j) : t + j)); }
  if (k && pa) for (const i of k) if (i < pa.count) m = Math.max(m, f(pa.getX(i), pa.getY(i), pa.getZ(i)));
  return m;
}
function setRayFromEvent(ev, cam = null) {
  const r = canvas.getBoundingClientRect();
  ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, cam || viewCam(active));
}

function pick(ev) {
  const tab = active;
  if (!tab || tab.loading) return null;
  setRayFromEvent(ev);
  const cands = [];
  const ray = raycaster.ray;
  const ex = exploded(tab); // the meshes are drawn moved by their matrices (the rays follow them)
  for (const p of tab.parts) {
    if (!capVisiblePart(tab, p)) continue;
    const s = p.mesh.geometry.boundingSphere;
    if (!ray.intersectsSphere(ex ? _pickSphere.copy(s).applyMatrix4(p.mesh.matrixWorld) : s)) continue;
    ensureBvh(p);
    cands.push(p.mesh);
  }
  raycaster.firstHitOnly = tab.clipPlanes.length === 0;
  const hits = raycaster.intersectObjects(cands, false);
  // clip tolerance: the rounding of the numbers at hand (hit point, its triangle's corners), not any model size
  const clipped = (pt, except, e = numEps(pt)) => tab.clipPlanes.some((pl) => pl !== except && pl.distanceToPoint(pt) < -e);
  // nearest real (unclipped) surface
  let surf = null;
  for (const h of hits) {
    if (h.object.userData.part && h.object.userData.part.placing) continue; // follows the cursor: not under it
    if (clipped(h.point, null, hitEps(h))) continue;
    const normal = h.face ? h.face.normal.clone() : new THREE.Vector3(0, 0, 1);
    if (normal.dot(ray.direction) > 0) normal.negate();
    surf = { point: h.point.clone(), normal, part: h.object.userData.part, tri: h.faceIndex, distance: h.distance };
    break;
  }
  // nearest section cap in front of it: a point on a cut plane is filled when it lies inside a solid,
  // i.e. the ray crosses that part's surface an odd number of times beyond the point (parity test)
  if (tab.caps.length) {
    let cap = null;
    for (const pl of tab.clipPlanes) {
      const pt = ray.intersectPlane(pl, new THREE.Vector3());
      if (!pt) continue;
      const t = pt.distanceTo(ray.origin);
      if ((surf && t >= surf.distance) || (cap && t >= cap.distance) || clipped(pt, pl)) continue;
      // is this point of the cut plane inside a (cap-visible) solid?
      let owner = null;
      for (const p of tab.parts) {
        if (capVisiblePart(tab, p) && !p.placing && pointInPart(p, pt, numEps(pt))) { owner = p; break; }
      }
      if (!owner) continue;
      const n = pl.normal.clone();
      if (n.dot(ray.direction) > 0) n.negate();
      cap = { point: pt, normal: n, part: owner, tri: -1, distance: t, cap: true };
    }
    if (cap) return cap;
  }
  return surf;
}
const _pickSphere = new THREE.Sphere();
// Robust point-in-solid test: crossing parity along 3 fixed, "irrational" directions, majority vote.
// Rays from the query point (instead of the camera ray) avoid degenerate grazing of edges/vertices.
const IN_DIRS = [new THREE.Vector3(0.5773, 0.5774, 0.5775), new THREE.Vector3(-0.8017, 0.2673, 0.5345), new THREE.Vector3(0.1543, -0.9258, 0.3442)].map((v) => v.normalize());
const inRay = new THREE.Raycaster();
function pointInPart(p, pt, eps) {
  if (!p.box.clone().expandByScalar(eps * 10).containsPoint(pt)) return false;
  ensureBvh(p);
  inRay.firstHitOnly = false;
  let votes = 0;
  for (const d of IN_DIRS) {
    inRay.set(pt, d);
    const hits = inRay.intersectObject(p.mesh, false);
    let n = 0, lastD = -Infinity;
    for (const h of hits) { if (h.distance - lastD > eps * 10) n++; lastD = h.distance; }
    if (n % 2 === 1) votes++;
  }
  return votes >= 2;
}

// parts that contribute to section caps (same rule as picking: ghosted parts are excluded)
// Strongly transparent ("ghosted") parts are click-through and get no caps,
// unless everything visible is that transparent (then everything counts).
const GHOST = 0.3;
function updateGhostState(tab) { tab.allGhost = tab.parts.every((p) => !p.mesh.visible || effOpacity(tab, p) < GHOST); }
function capVisiblePart(tab, p) { return p.mesh.visible && (tab.allGhost || effOpacity(tab, p) >= GHOST); }

function worldPerPixel(tab, point) {
  const cam = tab.camera;
  const { h } = viewSize();
  if (cam.isOrthographicCamera) return (cam.top - cam.bottom) / cam.zoom / h;
  const depth = _v1.copy(point).sub(cam.position).dot(cam.getWorldDirection(_v2));
  return (2 * Math.max(depth, 1e-6) * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2)) / h;
}

// Snap to CAD vertices (segment endpoints) or edges of the hit part near the cursor.
function snapHit(hit, ev, force = false) {
  if (!hit) return null;
  hit.snap = 'face';
  if (hit.cap) { hit.snap = 'cap'; return hit; }
  if (!force && (!$('snapOn').checked || ev.shiftKey)) return hit;
  const tab = active;
  const eps = tab.diag * 1e-7;
  const kept = (v) => !tab.clipPlanes.some((pl) => pl.distanceToPoint(v) < -eps);
  const wpp = worldPerPixel(tab, hit.point);
  const tolEdge = wpp * (force ? 5 : 8), tolVert = wpp * (force ? 7 : 11); // picking a face must stay easy next to its edges
  const e = hit.part.edges;
  // the same line, starting just before this part: distances stay small wherever the camera is, and corners of the
  // part nearer to the viewer than the hit face are in front of the start
  const ray = _snapRay.copy(raycaster.ray);
  ray.origin.copy(hit.point).addScaledVector(ray.direction, -tolVert * 8); // only points within 3 tolerances count
  const a = _v1, b = _v2, onSeg = new THREE.Vector3(), onRay = new THREE.Vector3();
  let best = null, bestD = Infinity, bestV = null, bestVD = Infinity, bestSeg = -1;
  const reach2 = (tolVert * 3) ** 2;
  const hp = hit.point;
  for (let i = 0; i < e.length; i += 6) {
    a.set(e[i], e[i + 1], e[i + 2]); b.set(e[i + 3], e[i + 4], e[i + 5]);
    // quick reject: segment far from hit point
    const d2 = distSqPointSeg(hp, a, b);
    if (d2 > reach2) continue;
    // a long edge: only its piece near the pointer (distances of far endpoints would swamp a sub-pixel offset)
    const ab = _sb.copy(b).sub(a), len = ab.length(), R = Math.sqrt(reach2) * 2;
    let sa = a, sb = b;
    if (len > R * 4) {
      const tc = Math.max(0, Math.min(1, _sa.copy(hp).sub(a).dot(ab) / (len * len)));
      const t0 = Math.max(0, tc - R / len), t1 = Math.min(1, tc + R / len);
      sa = _sa.copy(a).addScaledVector(ab, t0); sb = _sb2.copy(a).addScaledVector(ab, t1);
    }
    const dr = Math.sqrt(ray.distanceSqToSegment(sa, sb, onRay, onSeg));
    if (dr < tolEdge && dr < bestD && kept(onSeg)) { bestD = dr; best = onSeg.clone(); bestSeg = i / 6; }
    for (const v of [a, b]) {
      const dv = ray.distanceSqToPoint(v);
      if (dv < tolVert * tolVert && dv < bestVD && v.distanceToSquared(hp) < reach2 && kept(v)) { bestVD = dv; bestV = v.clone(); bestSeg = i / 6; }
    }
  }
  if (bestV) { hit.point.copy(bestV); hit.snap = 'vertex'; hit.seg = bestSeg; }
  else if (best) { hit.point.copy(best); hit.snap = 'edge'; hit.seg = bestSeg; }
  return hit;
}
const _snapRay = new THREE.Ray(), _sa = new THREE.Vector3(), _sb = new THREE.Vector3(), _sb2 = new THREE.Vector3();
function distSqPointSeg(p, a, b) {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
  const l2 = abx * abx + aby * aby + abz * abz;
  let t = l2 > 0 ? (apx * abx + apy * aby + apz * abz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return dx * dx + dy * dy + dz * dz;
}

// Walk the polyline of a CAD edge (through degree-2 vertices) starting at segment s.
/** CAD-edge segment endpoints -> segments meeting there (key: position quantized to diag*1e-6) */
function partAdj(tab, part) {
  if (part.adj) return part.adj;
  const e = part.edges;
  const q = 1 / (tab.diag * 1e-6);
  const adj = new Map();
  for (let i = 0; i < e.length; i += 6) {
    for (const off of [0, 3]) {
      const k = `${Math.round(e[i + off] * q)},${Math.round(e[i + off + 1] * q)},${Math.round(e[i + off + 2] * q)}`;
      let l = adj.get(k); if (!l) adj.set(k, (l = []));
      l.push(i / 6);
    }
  }
  part.adj = adj;
  return adj;
}
function edgeChain(tab, part, s) {
  const e = part.edges;
  const q = 1 / (tab.diag * 1e-6);
  const key = (i) => `${Math.round(e[i] * q)},${Math.round(e[i + 1] * q)},${Math.round(e[i + 2] * q)}`;
  const adj = partAdj(tab, part);
  const pt = (seg, end) => new THREE.Vector3(e[seg * 6 + end * 3], e[seg * 6 + end * 3 + 1], e[seg * 6 + end * 3 + 2]);
  const used = new Set([s]);
  const walk = (seg, end) => {
    const out = [];
    let cur = seg, curEnd = end;
    for (let guard = 0; guard < 5000; guard++) {
      const k = key(cur * 6 + curEnd * 3);
      const l = adj.get(k);
      if (!l || l.length !== 2) break;
      const nxt = l[0] === cur ? l[1] : l[0];
      if (used.has(nxt)) { out.closed = true; break; }
      used.add(nxt);
      const nk0 = key(nxt * 6);
      const nEnd = nk0 === k ? 1 : 0;
      out.push(pt(nxt, nEnd));
      cur = nxt; curEnd = nEnd;
    }
    return out;
  };
  const fwd = walk(s, 1);
  const back = walk(s, 0);
  const pts = [...back.reverse(), pt(s, 0), pt(s, 1), ...fwd];
  return { pts, closed: !!fwd.closed || !!back.closed };
}

function circleFrom3(a, b, c) {
  const ab = _v1.copy(b).sub(a), ac = _v2.copy(c).sub(a);
  const n = new THREE.Vector3().crossVectors(ab, ac);
  const n2 = n.lengthSq();
  if (n2 < 1e-20) return null;
  const t1 = new THREE.Vector3().crossVectors(n, ab).multiplyScalar(ac.lengthSq());
  const t2 = new THREE.Vector3().crossVectors(ac, n).multiplyScalar(ab.lengthSq());
  const center = a.clone().add(t1.add(t2).divideScalar(2 * n2));
  return { center, radius: center.distanceTo(a), normal: n.normalize() };
}

function fitCircleChain(pts) {
  if (pts.length < 4) return null;
  const n = pts.length;
  const c = circleFrom3(pts[0], pts[Math.floor(n / 3)], pts[Math.floor((2 * n) / 3)]);
  if (!c) return null;
  const tol = Math.max(c.radius * 0.01, 1e-6);
  for (const p of pts) {
    if (Math.abs(p.distanceTo(c.center) - c.radius) > tol) return null;
    if (Math.abs(_v3.copy(p).sub(c.center).dot(c.normal)) > tol) return null;
  }
  return c;
}

/** eigen decomposition of a symmetric 3x3 matrix (Jacobi), eigenvalues ascending */
function eigSym3(A) {
  const a = A.map((r) => r.slice()), V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    if (a[0][1] ** 2 + a[0][2] ** 2 + a[1][2] ** 2 < 1e-30) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), sn = t * c;
      for (let k = 0; k < 3; k++) { const x = a[k][p], y = a[k][q]; a[k][p] = c * x - sn * y; a[k][q] = sn * x + c * y; }
      for (let k = 0; k < 3; k++) { const x = a[p][k], y = a[q][k]; a[p][k] = c * x - sn * y; a[q][k] = sn * x + c * y; }
      for (let k = 0; k < 3; k++) { const x = V[k][p], y = V[k][q]; V[k][p] = c * x - sn * y; V[k][q] = sn * x + c * y; }
    }
  }
  const ids = [0, 1, 2].sort((i, j) => a[i][i] - a[j][j]);
  return { values: ids.map((i) => a[i][i]), vectors: ids.map((i) => new THREE.Vector3(V[0][i], V[1][i], V[2][i]).normalize()) };
}

/** The clicked B-rep face as a cylinder (full, half or partial): axis = the direction all vertex normals are
 *  perpendicular to, radius/center = circle fit of the vertices projected along it. null if not a cylinder. */
function fitCylinderFace(tab, hit) {
  const part = hit.part;
  const f = brepFaceOf(part, hit.tri);
  if (f < 0) return null;
  const g = part.mesh.geometry;
  const pos = g.getAttribute('position').array, nrmA = g.getAttribute('normal'), idx = g.getIndex().array;
  if (!nrmA) return null;
  const nrm = nrmA.array;
  const seen = new Set(), P = [], N = [];
  for (let t = part.faceFirst[f]; t <= part.faceLast[f]; t++) {
    for (let k = 0; k < 3; k++) {
      const v = idx[t * 3 + k];
      if (seen.has(v)) continue;
      seen.add(v);
      const n = new THREE.Vector3().fromArray(nrm, v * 3);
      if (n.lengthSq() < 1e-12) continue;
      P.push(new THREE.Vector3().fromArray(pos, v * 3)); N.push(n.normalize());
    }
  }
  if (P.length < 6) return null;
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const n of N) { const a = [n.x, n.y, n.z]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] += a[i] * a[j]; }
  const { values, vectors } = eigSym3(M);
  const cnt = N.length;
  if (values[1] / cnt < 0.003) return null; // normals do not turn: plane (or a sliver of an arc)
  if (values[0] / cnt > 0.002) return null; // normals are not all perpendicular to one axis: cone, sphere, torus...
  const axis = vectors[0];
  const u = new THREE.Vector3().crossVectors(axis, Math.abs(axis.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0)).normalize();
  const w = new THREE.Vector3().crossVectors(axis, u);
  const c0 = new THREE.Vector3();
  for (const p of P) c0.add(p);
  c0.divideScalar(P.length);
  // algebraic circle fit (Kasa) in the plane perpendicular to the axis
  let sxx = 0, sxy = 0, syy = 0, sx = 0, sy = 0, sxz = 0, syz = 0, sz = 0;
  const XY = P.map((p) => { const d = _v1.copy(p).sub(c0); return [d.dot(u), d.dot(w)]; });
  for (const [x, y] of XY) { const z = x * x + y * y; sxx += x * x; sxy += x * y; syy += y * y; sx += x; sy += y; sxz += x * z; syz += y * z; sz += z; }
  const m = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, XY.length]], rhs = [-sxz, -syz, -sz];
  const det3 = (q) => q[0][0] * (q[1][1] * q[2][2] - q[1][2] * q[2][1]) - q[0][1] * (q[1][0] * q[2][2] - q[1][2] * q[2][0]) + q[0][2] * (q[1][0] * q[2][1] - q[1][1] * q[2][0]);
  const D0 = det3(m);
  if (!Number.isFinite(D0) || Math.abs(D0) < 1e-300) return null;
  const sol = [0, 1, 2].map((c) => det3(m.map((row, r) => row.map((x, k) => (k === c ? rhs[r] : x)))) / D0);
  const cx = -sol[0] / 2, cy = -sol[1] / 2, r = Math.sqrt(cx * cx + cy * cy - sol[2]);
  if (!Number.isFinite(r) || r <= 0 || r > tab.diag * 10) return null;
  const tol = Math.max(r * 0.005, tab.diag * 1e-6);
  let a0 = Infinity, a1 = -Infinity;
  // radius as a linear function of the axial position: a cone (even a very flat one) has a slope
  let sh = 0, shh = 0, sr = 0, shr = 0;
  for (let i = 0; i < P.length; i++) {
    const [x, y] = XY[i];
    const rad = Math.hypot(x - cx, y - cy);
    if (Math.abs(rad - r) > tol) return null;
    // normals of a cylinder are radial and exactly perpendicular to the axis (0.17°)
    if (Math.abs(N[i].dot(axis)) > 0.003) return null;
    const radial = _v2.copy(u).multiplyScalar((x - cx) / rad).addScaledVector(w, (y - cy) / rad);
    if (Math.abs(radial.dot(N[i])) < 0.95) return null;
    const h = _v1.copy(P[i]).sub(c0).dot(axis);
    a0 = Math.min(a0, h); a1 = Math.max(a1, h);
    sh += h; shh += h * h; sr += rad; shr += h * rad;
  }
  const varH = shh / P.length - (sh / P.length) ** 2;
  if (varH > 1e-12) {
    const slope = (shr / P.length - (sh / P.length) * (sr / P.length)) / varH;
    if (Math.abs(slope) > 0.002) return null; // radius changes along the axis -> cone
  }
  const base = c0.clone().addScaledVector(u, cx).addScaledVector(w, cy);
  const center = base.clone().addScaledVector(axis, _v1.copy(hit.point).sub(c0).dot(axis));
  return { center, radius: r, normal: axis, p0: base.clone().addScaledVector(axis, a0), p1: base.clone().addScaledVector(axis, a1), length: a1 - a0 };
}

function brepFaceOf(part, tri) {
  const f = part.faceFirst, l = part.faceLast;
  let lo = 0, hi = f.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tri < f[mid]) hi = mid - 1;
    else if (tri > l[mid]) lo = mid + 1;
    else return mid;
  }
  return -1;
}

// ---------------------------------------------------------------- measurement
const MCOLOR = 0xffd166;
const lineMat = new THREE.LineBasicMaterial({ color: MCOLOR, depthTest: false, transparent: true });
const dashMat = new THREE.LineDashedMaterial({ color: MCOLOR, depthTest: false, transparent: true, dashSize: 1, gapSize: 1 });
const ptMat = new THREE.PointsMaterial({ color: MCOLOR, size: 7, sizeAttenuation: false, depthTest: false, transparent: true });

function mkLabel(text, cls = 'mlabel') {
  const d = document.createElement('div');
  d.className = cls;
  d.textContent = text;
  return new CSS2DObject(d);
}
function mkLine(points, loop = false) {
  const g = new THREE.BufferGeometry().setFromPoints(points);
  const l = loop ? new THREE.LineLoop(g, lineMat) : new THREE.Line(g, lineMat);
  l.renderOrder = 999;
  l.raycast = () => {};
  return l;
}
function mkPoints(points) {
  const g = new THREE.BufferGeometry().setFromPoints(points);
  const p = new THREE.Points(g, ptMat);
  p.renderOrder = 1000;
  p.raycast = () => {};
  return p;
}

const snapDot = document.createElement('div');
snapDot.className = 'snapdot';
const snapObj = new CSS2DObject(snapDot);
snapObj.visible = false;

const HINTS = {
  distance: '두 점을 클릭하세요. 꼭짓점(분홍)·모서리(파랑)에 자동 스냅 — Shift를 누르면 스냅 해제. 두 면이 평행하면 면간 거리도 표시합니다.',
  angle: '세 점을 클릭: 시작점 → 각의 꼭짓점 → 끝점. (두 평면 사이 각도는 면 위 아무 점이나 찍어도 면 법선으로 함께 계산)',
  radius: '원/호 모서리나 원통(반원통) 면을 클릭하면 반경·지름·중심을 측정합니다. 그 밖의 곳은 원주 위 3점을 클릭하세요.',
  face: '면을 클릭하면 면적, 법선(평면인 경우), 중심을 표시합니다.',
  pickplane: '단면 기준이 될 면을 클릭하세요. (Esc 취소)',
};

function setMode(m) {
  if (m !== 'select' && explodeLocked(active, m === 'move' ? '부품 이동' : '측정 도구')) { syncModeButtons(); return; }
  if (placeReady && place.placing && m !== 'select') commitPlacing(); // another tool: put down where it is
  cancelPending();
  if (placeReady && down) { down = null; clearTimeout(longPressTimer); } // a press held across a tool change is no click
  mode = m;
  syncModeButtons();
  const measuring = m !== 'select' && m !== 'move';
  viewportEl.classList.toggle('mode-measure', measuring);
  $('measurePanel').classList.toggle('hidden', !(measuring && m !== 'pickplane') && !(active && active.measures.length));
  $('measureHint').textContent = HINTS[m] || (active && active.measures.length ? '측정 도구를 선택하세요.' : '');
  if (!measuring) { snapObj.visible = false; }
  if (m === 'move' && COMPACT.matches) { // phones: one sheet at the top
    toggleSectionPanel(false);
    if (active?.robot?.panelOpen) toggleJointPanel(false);
  }
  syncPlaceUI();
  requestRender();
}

function syncModeButtons() { document.querySelectorAll('#toolbar [data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode)); }

function cancelPending() {
  const tab = active;
  if (tab && tab.pending) {
    disposeMeasure(tab.pending);
    tab.pending = null;
  }
  snapObj.visible = false;
  requestRender();
}

function addPendingPoint(hit) {
  const tab = active;
  if (!tab.pending) {
    const group = new THREE.Group();
    tab.measureGroup.add(group);
    tab.pending = { type: mode, pts: [], normals: [], parts: [], group, rubber: null, label: null };
  }
  const pd = tab.pending;
  pd.pts.push(hit.point.clone());
  if (hit.part) pd.parts.push(hit.part);
  pd.normals.push(hit.snap === 'face' || hit.snap === 'edge' || hit.snap === 'vertex' ? hit.normal.clone() : null);
  rebuildPending(null);
  const need = mode === 'distance' ? 2 : 3;
  if (pd.pts.length >= need) finishPending();
}

function rebuildPending(hover) {
  const pd = active && active.pending;
  if (!pd) return;
  for (const c of [...pd.group.children]) { if (c.isCSS2DObject) c.element.remove(); c.geometry?.dispose(); pd.group.remove(c); }
  const pts = hover ? [...pd.pts, hover] : pd.pts;
  pd.group.add(mkPoints(pd.pts));
  if (pts.length >= 2) {
    pd.group.add(mkLine(pts));
    if (hover && pd.type === 'distance') {
      const l = mkLabel(`${fmt(pts[0].distanceTo(pts[1]))} mm`, 'mlabel temp');
      l.position.copy(pts[0]).add(pts[1]).multiplyScalar(0.5);
      pd.group.add(l);
    }
    if (hover && pd.type === 'angle' && pts.length === 3) {
      const l = mkLabel(`${fmt(angleAt(pts[0], pts[1], pts[2]), 2)}°`, 'mlabel temp');
      l.position.copy(pts[1]);
      pd.group.add(l);
    }
  }
  requestRender();
}

function angleAt(a, v, b) {
  const u = a.clone().sub(v), w = b.clone().sub(v);
  return THREE.MathUtils.radToDeg(u.angleTo(w));
}

function finishPending() {
  const tab = active;
  const pd = tab.pending;
  tab.pending = null;
  pd.group.removeFromParent();
  pd.group.traverse((o) => { if (o.isCSS2DObject) o.element.remove(); o.geometry?.dispose(); });
  const [a, b, c] = pd.pts;
  if (pd.type === 'distance') {
    const d = b.clone().sub(a);
    const lines = [`<b>거리 ${fmt(d.length())} mm</b>`, `ΔX ${fmt(d.x)}  ΔY ${fmt(d.y)}  ΔZ ${fmt(d.z)}`];
    let label = `${fmt(d.length())} mm`;
    const [n1, n2] = pd.normals;
    if (n1 && n2 && Math.abs(n1.dot(n2)) > 0.9998) {
      const perp = Math.abs(d.dot(n1));
      if (perp < 1e-6) lines.push('두 점이 같은 평면 위에 있음');
      else {
        lines.push(`평행면 수직거리 ${fmt(perp)} mm`);
        if (Math.abs(perp - d.length()) > 1e-6) label += ` (⊥ ${fmt(perp)})`;
      }
    }
    addMeasure(tab, 'distance', lines, label, a.clone().add(b).multiplyScalar(0.5), [mkLine([a, b]), mkPoints([a, b])], pd.parts);
  } else if (pd.type === 'angle') {
    const ang = angleAt(a, b, c);
    const lines = [`<b>각도 ${fmt(ang, 3)}°</b>`, `보각 ${fmt(180 - ang, 3)}°`];
    addMeasure(tab, 'angle', lines, `${fmt(ang, 2)}°`, b, [mkLine([a, b, c]), mkPoints([a, b, c]), arcObj(a, b, c)], pd.parts);
  } else if (pd.type === 'radius') {
    const circ = circleFrom3(a, b, c);
    if (!circ) { toast('세 점이 일직선상에 있습니다.', true); return; }
    addCircleMeasure(tab, circ, a, '3점', [], [], pd.parts);
  }
}

function arcObj(a, v, b) {
  const u = a.clone().sub(v), w = b.clone().sub(v);
  const r = Math.min(u.length(), w.length()) * 0.3;
  const ang = u.angleTo(w);
  const n = new THREE.Vector3().crossVectors(u, w).normalize();
  const pts = [];
  const un = u.clone().normalize();
  for (let i = 0; i <= 24; i++) pts.push(v.clone().addScaledVector(un.clone().applyAxisAngle(n, (ang * i) / 24), r));
  return mkLine(pts);
}

function addCircleMeasure(tab, circ, onPt, how, extraLines = [], extraObjs = [], parts = []) {
  const { center, radius, normal } = circ;
  const pts = [];
  const u = onPt.clone().sub(center).normalize();
  for (let i = 0; i < 64; i++) pts.push(center.clone().addScaledVector(u.clone().applyAxisAngle(normal, (i / 64) * Math.PI * 2), radius));
  const lines = [`<b>Ø ${fmt(radius * 2)} mm</b>  R ${fmt(radius)} mm`,
    `중심 (${fmt(center.x)}, ${fmt(center.y)}, ${fmt(center.z)})`,
    `축 (${fmt(normal.x, 4)}, ${fmt(normal.y, 4)}, ${fmt(normal.z, 4)}) · ${how}`, ...extraLines];
  const rim = onPt.clone().sub(center);
  rim.addScaledVector(normal, -rim.dot(normal));
  const onCircle = rim.lengthSq() > 1e-18 ? center.clone().addScaledVector(rim.normalize(), radius) : onPt;
  addMeasure(tab, 'radius', lines, `Ø${fmt(radius * 2)} R${fmt(radius)}`, center,
    [mkLine(pts, true), mkLine([center, onCircle]), mkPoints([center, onCircle]), ...extraObjs], parts);
}

function faceMeasure(tab, hit) {
  const part = hit.part;
  const f = brepFaceOf(part, hit.tri);
  const g = part.mesh.geometry;
  const pos = g.getAttribute('position').array, idx = g.getIndex().array;
  const first = f >= 0 ? part.faceFirst[f] : hit.tri, last = f >= 0 ? part.faceLast[f] : hit.tri;
  let area = 0;
  const cen = new THREE.Vector3(), n0 = new THREE.Vector3(), tmp = new THREE.Vector3();
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
  let planar = true;
  const tri = new Float32Array((last - first + 1) * 9);
  let o = 0;
  for (let t = first; t <= last; t++) {
    A.fromArray(pos, idx[t * 3] * 3); B.fromArray(pos, idx[t * 3 + 1] * 3); C.fromArray(pos, idx[t * 3 + 2] * 3);
    tmp.crossVectors(_v1.copy(B).sub(A), _v2.copy(C).sub(A));
    const ar = tmp.length() / 2;
    if (ar > 0) {
      tmp.normalize();
      if (n0.lengthSq() === 0) n0.copy(tmp);
      else if (Math.abs(tmp.dot(n0)) < 0.99995) planar = false;
    }
    area += ar;
    cen.addScaledVector(_v3.copy(A).add(B).add(C).divideScalar(3), ar);
    for (const P of [A, B, C]) { tri[o++] = P.x; tri[o++] = P.y; tri[o++] = P.z; }
  }
  if (area > 0) cen.divideScalar(area);
  const hg = new THREE.BufferGeometry();
  hg.setAttribute('position', new THREE.BufferAttribute(tri, 3));
  const hm = new THREE.Mesh(hg, new THREE.MeshBasicMaterial({ color: MCOLOR, transparent: true, opacity: 0.45, depthTest: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, clippingPlanes: tab.clipPlanes }));
  hm.raycast = () => {};
  const lines = [`<b>면적 ${fmt(area)} mm²</b>`, `부품: ${escapeHtml(part.name)} · 면 #${f + 1}${tab.clipPlanes.length ? ' (단면과 무관한 원래 면 전체)' : ''}`];
  if (planar) {
    if (n0.dot(hit.normal) < 0) n0.negate();
    lines.push(`평면 · 법선 (${fmt(n0.x, 4)}, ${fmt(n0.y, 4)}, ${fmt(n0.z, 4)})`);
  } else lines.push('곡면');
  lines.push(`중심 (${fmt(cen.x)}, ${fmt(cen.y)}, ${fmt(cen.z)})`);
  addMeasure(tab, 'face', lines, `${fmt(area, 2)} mm²`, hit.point, [hm], [part]);
}

/** parts: the parts it was measured on (moving one of them removes it) */
function addMeasure(tab, type, lines, labelText, labelPos, objs, parts = []) {
  record(tab);
  const group = new THREE.Group();
  for (const o of objs) group.add(o);
  const lbl = mkLabel(labelText);
  lbl.position.copy(labelPos);
  group.add(lbl);
  tab.measureGroup.add(group);
  const m = { type, lines, group, label: lbl, parts: new Set(parts.filter(Boolean)) };
  tab.measures.push(m);
  renderMeasureList();
  requestRender();
  return m;
}
function disposeMeasure(m) {
  m.group.removeFromParent();
  m.group.traverse((o) => {
    if (o.isCSS2DObject) o.element.remove();
    o.geometry?.dispose();
    if (o.material && o.material !== lineMat && o.material !== ptMat && o.material !== dashMat) o.material.dispose();
  });
}
function removeMeasure(tab, m) {
  m.group.removeFromParent(); // kept for undo until no state refers to it (collectUndo disposes it)
  (tab.retired ||= new Set()).add(m);
  tab.measures = tab.measures.filter((x) => x !== m);
  collectUndo(tab);
  renderMeasureList();
  requestRender();
}
function renderMeasureList() {
  const el = $('measureList');
  el.innerHTML = '';
  const tab = active;
  const list = tab ? tab.measures : [];
  const ICON = { distance: '↔', angle: '∠', radius: '◯', face: '▱' };
  list.forEach((m, i) => {
    const d = document.createElement('div');
    d.className = 'mitem';
    d.innerHTML = `<span>${ICON[m.type]}${i + 1}</span><div class="mv">${m.lines.join('<br>')}</div>`;
    const x = Object.assign(document.createElement('button'), { textContent: '✕', title: '삭제' });
    x.onclick = () => { record(tab); removeMeasure(tab, m); };
    d.appendChild(x);
    d.onmouseenter = () => { m.label.element.style.background = '#ffd16655'; };
    d.onmouseleave = () => { m.label.element.style.background = ''; };
    el.appendChild(d);
  });
  el.scrollTop = el.scrollHeight;
  $('measurePanel').classList.toggle('hidden', !(mode !== 'select' && mode !== 'pickplane' && mode !== 'move') && !list.length);
  if (mode === 'select') $('measureHint').textContent = list.length ? '측정 도구를 선택하세요.' : '';
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// ---------------------------------------------------------------- face / edge / vertex selection
// A click on an already selected part picks the face, edge or vertex under the cursor (vertex and edge
// win within a few pixels, like measurement snapping). Two picked entities are measured against each other.
const ENT_COLOR = 0x19d3ff;
const TOUCH = window.matchMedia('(pointer: coarse)');
const entLineMat = new THREE.LineBasicMaterial({ color: ENT_COLOR, depthTest: false, transparent: true });
const entLineHoverMat = new THREE.LineBasicMaterial({ color: ENT_COLOR, depthTest: false, transparent: true, opacity: 0.55 });
const entPtMat = new THREE.PointsMaterial({ color: ENT_COLOR, size: 10, sizeAttenuation: false, depthTest: false, transparent: true });
const entPtHoverMat = new THREE.PointsMaterial({ color: ENT_COLOR, size: 9, sizeAttenuation: false, depthTest: false, transparent: true, opacity: 0.55 });
const ENT_SHARED_MATS = new Set([entLineMat, entLineHoverMat, entPtMat, entPtHoverMat, lineMat, ptMat, dashMat]);

/** triangles, area, centroid and plane of one B-rep face (cached on the part) */
// exact arithmetic on float32 values: every finite float32 times 2^149 is an integer
const F32_SCALE = 2 ** 149, F32_SCALE2 = 2 ** 298, F32_SPLIT = 134217729;
const xInt = (x) => BigInt(x * F32_SCALE);
const diffExact = (a, b, d) => { const bv = d - a, av = d - bv; return (a - av) + (-b - bv) === 0; }; // Knuth two-sum error 0
function prodExact(a, b, x) { // Dekker two-product error 0
  let c = F32_SPLIT * a;
  const ah = c - (c - a), al = a - ah;
  c = F32_SPLIT * b;
  const bh = c - (c - b), bl = b - bh;
  return al * bl - (((x - ah * bh) - al * bh) - ah * bl) === 0;
}
/** u_i v_j - u_j v_i with u = s - o, v = e - o (offsets into p); sign and zero always exact, as stlfile.js crossComp */
function crossComp(p, o, s, e, i, j, ui, vj, uj, vi) {
  const x = ui * vj, y = uj * vi, r = x - y;
  if (!(x || y) || Math.abs(r) > 1e-14 * (Math.abs(x) + Math.abs(y))) return r;
  if (diffExact(p[s + i], p[o + i], ui) && diffExact(p[e + j], p[o + j], vj) && diffExact(p[s + j], p[o + j], uj)
    && diffExact(p[e + i], p[o + i], vi) && prodExact(ui, vj, x) && prodExact(uj, vi, y)) return r;
  if (!(p instanceof Float32Array)) return r;
  const oi = xInt(p[o + i]), oj = xInt(p[o + j]);
  return Number((xInt(p[s + i]) - oi) * (xInt(p[e + j]) - oj) - (xInt(p[s + j]) - oj) * (xInt(p[e + i]) - oi)) / F32_SCALE2;
}
const dist2 = (p, i, j) => (p[i] - p[j]) ** 2 + (p[i + 1] - p[j + 1]) ** 2 + (p[i + 2] - p[j + 2]) ** 2;
/** cross product of a triangle (twice its area, along its normal) into the Vector3 out, robust for extreme slivers
 *  (the same as stlfile.js cross3): from the corner opposite the longest edge, sign and zero of each component exact.
 *  a, b, c are offsets into p (vertex index * 3) */
function triCross(p, a, b, c, out) {
  const ab = dist2(p, a, b), bc = dist2(p, b, c), ca = dist2(p, c, a);
  let o = a, s = b, e = c;
  if (!(bc >= ab && bc >= ca)) { if (ca >= ab) { o = b; s = c; e = a; } else { o = c; s = a; e = b; } }
  const ux = p[s] - p[o], uy = p[s + 1] - p[o + 1], uz = p[s + 2] - p[o + 2];
  const vx = p[e] - p[o], vy = p[e + 1] - p[o + 1], vz = p[e + 2] - p[o + 2];
  return out.set(crossComp(p, o, s, e, 1, 2, uy, vz, uz, vy), crossComp(p, o, s, e, 2, 0, uz, vx, ux, vz), crossComp(p, o, s, e, 0, 1, ux, vy, uy, vx));
}

function faceData(part, f) {
  part.faceCache ||= new Map();
  let d = part.faceCache.get(f);
  if (d) return d;
  const g = part.mesh.geometry;
  const pos = g.getAttribute('position').array, idx = g.getIndex().array;
  const first = f >= 0 ? part.faceFirst[f] : 0, last = f >= 0 ? part.faceLast[f] : -1;
  const n = Math.max(0, last - first + 1);
  const tri = new Float32Array(n * 9);
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), cr = new THREE.Vector3();
  const cen = new THREE.Vector3(), nSum = new THREE.Vector3(), n0 = new THREE.Vector3();
  let area = 0, planar = true, o = 0;
  for (let t = first; t <= last; t++) {
    A.fromArray(pos, idx[t * 3] * 3); B.fromArray(pos, idx[t * 3 + 1] * 3); C.fromArray(pos, idx[t * 3 + 2] * 3);
    triCross(pos, idx[t * 3] * 3, idx[t * 3 + 1] * 3, idx[t * 3 + 2] * 3, cr);
    const ar = cr.length() / 2;
    if (ar > 0) {
      nSum.add(cr);
      cr.normalize();
      if (n0.lengthSq() === 0) n0.copy(cr);
      else if (Math.abs(cr.dot(n0)) < 0.99995) planar = false;
    }
    area += ar;
    cen.addScaledVector(_v3.copy(A).add(B).add(C).divideScalar(3), ar);
    for (const P of [A, B, C]) { tri[o++] = P.x; tri[o++] = P.y; tri[o++] = P.z; }
  }
  if (area > 0) cen.divideScalar(area);
  const normal = nSum.lengthSq() > 0 ? nSum.normalize() : n0.clone();
  d = { f, first, last, tri, area, centroid: cen, planar: planar && n > 0, normal, geo: null };
  part.faceCache.set(f, d);
  return d;
}
function faceGeometry(d) {
  if (!d.geo) {
    d.geo = new THREE.BufferGeometry();
    d.geo.setAttribute('position', new THREE.BufferAttribute(d.tri, 3));
  }
  return d.geo;
}
function faceBvh(d) { const g = faceGeometry(d); if (!g.boundsTree) g.computeBoundsTree(); return g.boundsTree; }
/** the same triangles without a BVH: three-mesh-bvh's geometry-to-geometry query takes a faster path when the
 *  other geometry has a BVH, and that path returns wrong distances against single-leaf BVHs (small faces) */
function facePlain(d) {
  if (!d.plain) { d.plain = new THREE.BufferGeometry(); d.plain.setAttribute('position', new THREE.BufferAttribute(d.tri, 3)); }
  return d.plain;
}
function disposeFaceCache(part) {
  if (!part.faceCache) return;
  for (const d of part.faceCache.values()) {
    if (d.geo) { d.geo.disposeBoundsTree?.(); d.geo.dispose(); d.geo.userData.orphan = true; } // a pick still shown: its overlay disposes it
    if (d.plain) d.plain.dispose();
  }
  part.faceCache = null;
}

/** the entity under the cursor on a selected part: {kind: 'vertex'|'edge'|'face', part, ...} or null */
function entityAt(e) { return entityFromHit(active, pick(e), e); }
function entityFromHit(tab, hit, e) {
  if (!hit || hit.cap || !tab.selection.has(hit.part)) return null;
  hit = snapHit({ ...hit, point: hit.point.clone() }, e, true);
  const part = hit.part;
  if (hit.snap === 'vertex') {
    const p = hit.point.clone();
    return { kind: 'vertex', part, point: p, key: `${part.id}:v:${p.toArray().map((x) => x.toFixed(5)).join(',')}` };
  }
  if (hit.snap === 'edge') {
    const chain = edgeChain(tab, part, hit.seg);
    let len = 0;
    for (let i = 1; i < chain.pts.length; i++) len += chain.pts[i].distanceTo(chain.pts[i - 1]);
    if (chain.closed) len += chain.pts[chain.pts.length - 1].distanceTo(chain.pts[0]);
    const c = new THREE.Vector3();
    for (const p of chain.pts) c.add(p);
    c.divideScalar(chain.pts.length);
    return { kind: 'edge', part, pts: chain.pts, closed: chain.closed, length: len, point: hit.point.clone(), key: `${part.id}:e:${c.toArray().map((x) => x.toFixed(4)).join(',')}:${chain.pts.length}` };
  }
  const f = brepFaceOf(part, hit.tri);
  if (f < 0) return null;
  return { kind: 'face', part, f, point: hit.point.clone(), viewNormal: hit.normal.clone(), key: `${part.id}:f:${f}` };
}

/** geometric description of an entity (lines for the panel + values for pair measurements) */
function describeEntity(tab, ent) {
  if (ent.desc) return ent.desc;
  const L = [];
  const d = { lines: L };
  const P = (v) => `(${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.z)})`;
  if (ent.kind === 'vertex') {
    L.push(`<b>꼭짓점</b> ${P(ent.point)}`);
  } else if (ent.kind === 'edge') {
    L.push(`<b>모서리 길이 ${fmt(ent.length)} mm</b>`);
    const circ = fitCircleChain(ent.pts);
    const a = ent.pts[0], b = ent.pts[ent.pts.length - 1];
    let straight = !ent.closed && ent.pts.length >= 2 && a.distanceTo(b) > 0;
    if (straight) {
      const ab = b.clone().sub(a), l2 = ab.lengthSq();
      const tol = Math.max(ent.length * 1e-4, tab.diag * 1e-7);
      for (const p of ent.pts) { const t = _v1.copy(p).sub(a).dot(ab) / l2; if (_v2.copy(a).addScaledVector(ab, t).distanceTo(p) > tol) { straight = false; break; } }
    }
    if (straight) {
      d.dir = b.clone().sub(a).normalize();
      d.linePt = a.clone();
      L.push(`직선 · 방향 ${P(d.dir).replace(/(\.\d{3})\d*/g, '$1')}`);
    } else if (circ) {
      d.center = circ.center; d.radius = circ.radius; d.axis = circ.normal;
      L.push(`${ent.closed ? '원' : '호'} · Ø ${fmt(circ.radius * 2)}  R ${fmt(circ.radius)} mm`, `중심 ${P(circ.center)}`);
    } else L.push('곡선');
  } else {
    const fd = faceData(ent.part, ent.f);
    d.face = fd;
    L.push(`<b>면적 ${fmt(fd.area)} mm²</b>`);
    if (fd.planar) {
      const n = fd.normal.clone();
      if (n.dot(ent.viewNormal) < 0) n.negate();
      d.normal = n;
      d.planePt = fd.centroid.clone();
      L.push(`평면 · 법선 (${fmt(n.x, 4)}, ${fmt(n.y, 4)}, ${fmt(n.z, 4)})`);
    } else {
      const cyl = fitCylinderFace(tab, { part: ent.part, tri: fd.first, point: fd.centroid });
      if (cyl) {
        d.center = cyl.center; d.radius = cyl.radius; d.axis = cyl.normal; d.cyl = true;
        L.push(`원통면 · Ø ${fmt(cyl.radius * 2)}  R ${fmt(cyl.radius)} mm`, `축 (${fmt(cyl.normal.x, 4)}, ${fmt(cyl.normal.y, 4)}, ${fmt(cyl.normal.z, 4)}) · 길이 ${fmt(cyl.length)} mm`);
      } else L.push('곡면');
    }
    L.push(`중심 ${P(fd.centroid)}`);
  }
  L.push(`<span class="muted">${escapeHtml(ent.part.name)}</span>`);
  ent.desc = d;
  return d;
}

// ---- closest points between entities
function closestOnSeg(p, a, b, out) {
  const ab = _v1.copy(b).sub(a), l2 = ab.lengthSq();
  const t = l2 > 0 ? Math.min(1, Math.max(0, _v2.copy(p).sub(a).dot(ab) / l2)) : 0;
  return out.copy(a).addScaledVector(ab, t);
}
/** closest points of segments p1-q1 and p2-q2 (Ericson, Real-Time Collision Detection 5.1.9) */
function closestSegSeg(p1, q1, p2, q2, c1, c2) {
  const d1 = q1.clone().sub(p1), d2 = q2.clone().sub(p2), r = p1.clone().sub(p2);
  const a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r);
  let s, t;
  if (a <= 1e-18 && e <= 1e-18) { s = t = 0; }
  else if (a <= 1e-18) { s = 0; t = Math.min(1, Math.max(0, f / e)); }
  else {
    const c = d1.dot(r);
    if (e <= 1e-18) { t = 0; s = Math.min(1, Math.max(0, -c / a)); }
    else {
      const b = d1.dot(d2), den = a * e - b * b;
      s = den > 1e-18 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); }
      else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); }
    }
  }
  c1.copy(p1).addScaledVector(d1, s);
  c2.copy(p2).addScaledVector(d2, t);
  return c1.distanceTo(c2);
}
function segmentsOf(ent) {
  const s = [];
  for (let i = 1; i < ent.pts.length; i++) s.push([ent.pts[i - 1], ent.pts[i]]);
  if (ent.closed && ent.pts.length > 2) s.push([ent.pts[ent.pts.length - 1], ent.pts[0]]);
  return s;
}
/** per triangle of a face: bounding sphere (center xyz, radius) */
function faceSpheres(fd) {
  if (fd.spheres) return fd.spheres;
  const s = new Float64Array((fd.tri.length / 9) * 4), t = fd.tri; // float64: far from the origin float32 centers round off
  for (let i = 0, o = 0; i < t.length; i += 9, o += 4) {
    const cx = (t[i] + t[i + 3] + t[i + 6]) / 3, cy = (t[i + 1] + t[i + 4] + t[i + 7]) / 3, cz = (t[i + 2] + t[i + 5] + t[i + 8]) / 3;
    let r = 0;
    for (let k = 0; k < 9; k += 3) r = Math.max(r, Math.hypot(t[i + k] - cx, t[i + k + 1] - cy, t[i + k + 2] - cz));
    s[o] = cx; s[o + 1] = cy; s[o + 2] = cz; s[o + 3] = r * (1 + 1e-9) + Math.max(Math.abs(cx), Math.abs(cy), Math.abs(cz), r) * 1e-12;
  }
  return (fd.spheres = s);
}
/** closest points between segment a-b (c1) and triangle T (c2) */
const _segRay = new THREE.Ray();
function segTriangle(a, b, T, c1, c2, tmp) {
  // the segment pierces the triangle
  const dir = tmp.copy(b).sub(a), len = dir.length();
  if (len > 0) {
    _segRay.set(a, dir.divideScalar(len));
    const hit = _segRay.intersectTriangle(T.a, T.b, T.c, false, c1);
    if (hit && hit.distanceTo(a) <= len) { c2.copy(hit); return 0; }
  }
  let best = Infinity;
  const p = new THREE.Vector3(), q = new THREE.Vector3();
  for (const e of [a, b]) { T.closestPointToPoint(e, q); const d = q.distanceTo(e); if (d < best) { best = d; c1.copy(e); c2.copy(q); } }
  for (const [u, v] of [[T.a, T.b], [T.b, T.c], [T.c, T.a]]) {
    const d = closestSegSeg(a, b, u, v, p, q);
    if (d < best) { best = d; c1.copy(p); c2.copy(q); }
  }
  return best;
}

/** {a, b, d}: closest point on entity A, on entity B, distance */
function closestBetween(A, B) {
  const kindOrder = { vertex: 0, edge: 1, face: 2 };
  if (kindOrder[A.kind] > kindOrder[B.kind]) { const r = closestBetween(B, A); return { a: r.b, b: r.a, d: r.d }; }
  const best = { a: new THREE.Vector3(), b: new THREE.Vector3(), d: Infinity };
  const c1 = new THREE.Vector3(), c2 = new THREE.Vector3();
  const take = (d, p, q) => { if (d < best.d) { best.d = d; best.a.copy(p); best.b.copy(q); } };
  const toFace = (p, fd) => { const t = {}; faceBvh(fd).closestPointToPoint(p, t); return t; };
  if (A.kind === 'vertex') {
    if (B.kind === 'vertex') take(A.point.distanceTo(B.point), A.point, B.point);
    else if (B.kind === 'edge') for (const [a, b] of segmentsOf(B)) { closestOnSeg(A.point, a, b, c2); take(A.point.distanceTo(c2), A.point, c2); }
    else { const t = toFace(A.point, faceData(B.part, B.f)); take(t.distance, A.point, t.point); }
  } else if (A.kind === 'edge') {
    if (B.kind === 'edge') {
      for (const [a, b] of segmentsOf(A)) for (const [p, q] of segmentsOf(B)) take(closestSegSeg(a, b, p, q, c1, c2), c1, c2);
    } else { // edge to face: exact segment-triangle distances, triangles culled by their bounding spheres
      const fd = faceData(B.part, B.f);
      const spheres = faceSpheres(fd);
      const T = new THREE.Triangle(), on = new THREE.Vector3(), q = new THREE.Vector3();
      for (const [a, b] of segmentsOf(A)) {
        for (let i = 0, ti = 0; i < fd.tri.length; i += 9, ti += 4) {
          on.set(spheres[ti], spheres[ti + 1], spheres[ti + 2]);
          if (Math.sqrt(distSqPointSeg(on, a, b)) - spheres[ti + 3] >= best.d) continue;
          T.a.fromArray(fd.tri, i); T.b.fromArray(fd.tri, i + 3); T.c.fromArray(fd.tri, i + 6);
          segTriangle(a, b, T, c1, c2, q);
          take(c1.distanceTo(c2), c1, c2);
        }
      }
    }
  } else { // face to face: exact triangle-triangle closest points
    let fa = faceData(A.part, A.f), fb = faceData(B.part, B.f), swap = false;
    if (fa.tri.length < fb.tri.length) { [fa, fb] = [fb, fa]; swap = true; } // the BVH on the larger face
    const t1 = {}, t2 = {};
    faceBvh(fa).closestPointToGeometry(facePlain(fb), new THREE.Matrix4(), t1, t2);
    if (swap) { const t = t1.point; t1.point = t2.point; t2.point = t; }
    if (t1.point && t2.point) take(t1.point.distanceTo(t2.point), t1.point, t2.point);
  }
  return best;
}

/** tessellated planes and straight edges have exact directions, so "parallel" can be strict */
const PARALLEL_DEG = 0.05;
/** measurement lines for a pair of entities */
function measurePair(tab, A, B) {
  const da = describeEntity(tab, A), db = describeEntity(tab, B);
  const c = closestBetween(A, B);
  const L = [];
  if (A.kind === 'vertex' && B.kind === 'vertex') L.push(`<b>거리 ${fmt(c.d)} mm</b>`);
  else L.push(`<b>최단 거리 ${fmt(c.d)} mm</b>`);
  const dv = c.b.clone().sub(c.a);
  L.push(`ΔX ${fmt(dv.x)}  ΔY ${fmt(dv.y)}  ΔZ ${fmt(dv.z)}`);
  const deg = (x) => THREE.MathUtils.radToDeg(x);
  const angleBetween = (u, v) => deg(Math.acos(Math.min(1, Math.abs(u.dot(v))))); // 0..90 degrees
  if (da.normal && db.normal) {
    const ang = angleBetween(da.normal, db.normal);
    if (ang < PARALLEL_DEG) L.push(`평행 평면 (${fmt(ang, 3)}°) · 면간 거리 ${fmt(Math.abs(db.planePt.clone().sub(da.planePt).dot(da.normal)))} mm`);
    else L.push(`면 사이 각도 ${fmt(deg(Math.acos(Math.min(1, Math.max(-1, da.normal.dot(db.normal))))), 3)}° (사잇각 ${fmt(ang, 3)}°)`);
  }
  if (da.dir && db.dir) {
    const ang = angleBetween(da.dir, db.dir);
    if (ang < PARALLEL_DEG) {
      const w = db.linePt.clone().sub(da.linePt);
      L.push(`평행 직선 (${fmt(ang, 3)}°) · 선간 거리 ${fmt(w.sub(da.dir.clone().multiplyScalar(w.dot(da.dir))).length())} mm`);
    } else L.push(`직선 사이 각도 ${fmt(ang, 3)}°`);
  }
  const lineAndPlane = (dl, dp) => { if (dl.dir && dp.normal) L.push(`직선-평면 각도 ${fmt(90 - deg(Math.acos(Math.min(1, Math.abs(dl.dir.dot(dp.normal))))), 3)}°`); };
  lineAndPlane(da, db); lineAndPlane(db, da);
  if (da.center && db.center) {
    if (da.axis && db.axis && angleBetween(da.axis, db.axis) < PARALLEL_DEG && (da.cyl || db.cyl)) {
      const w = db.center.clone().sub(da.center);
      L.push(`축간 거리 ${fmt(w.sub(da.axis.clone().multiplyScalar(w.dot(da.axis))).length())} mm`);
    }
    L.push(`중심 간 거리 ${fmt(da.center.distanceTo(db.center))} mm`);
  }
  return { lines: L, closest: c };
}

function entityOverlay(tab, ent, hover) {
  const objs = [];
  // own material per overlay: the section's clipping planes apply to it (disposed in clearGroup)
  const clipped = (m) => { const c = m.clone(); c.clippingPlanes = tab.clipPlanes; return c; };
  if (ent.kind === 'vertex') {
    const p = mkPoints([ent.point]); p.material = clipped(hover ? entPtHoverMat : entPtMat); objs.push(p);
  } else if (ent.kind === 'edge') {
    const l = mkLine(ent.pts, ent.closed); l.material = clipped(hover ? entLineHoverMat : entLineMat); objs.push(l);
  } else {
    const fd = faceData(ent.part, ent.f);
    const m = new THREE.Mesh(faceGeometry(fd), new THREE.MeshBasicMaterial({
      color: ENT_COLOR, transparent: true, opacity: hover ? 0.28 : 0.5, side: THREE.DoubleSide, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3, clippingPlanes: tab.clipPlanes,
    }));
    m.raycast = () => {};
    m.renderOrder = 900;
    m.userData.sharedGeometry = true;
    objs.push(m);
  }
  return objs;
}
function clearGroup(g) {
  for (const o of [...g.children]) {
    g.remove(o);
    o.traverse((x) => {
      if (x.isCSS2DObject) x.element.remove();
      if (x.geometry && (!x.userData.sharedGeometry || x.geometry.userData.orphan)) x.geometry.dispose();
      if (x.material && !ENT_SHARED_MATS.has(x.material)) x.material.dispose();
    });
  }
}
function ensureEntityGroups(tab) {
  if (!tab.entGroup) { tab.entGroup = new THREE.Group(); tab.overlay.add(tab.entGroup); }
  if (!tab.entHoverGroup) { tab.entHoverGroup = new THREE.Group(); tab.overlay.add(tab.entHoverGroup); }
  tab.entities ||= [];
}
function renderEntities(tab) {
  ensureEntityGroups(tab);
  clearGroup(tab.entGroup);
  tab.entPair = null;
  for (const ent of tab.entities) for (const o of entityOverlay(tab, ent, false)) tab.entGroup.add(o);
  if (tab.entities.length === 2) {
    const r = measurePair(tab, tab.entities[0], tab.entities[1]);
    tab.entPair = r;
    const { a, b, d } = r.closest;
    if (d > 0) tab.entGroup.add(mkLine([a, b]));
    tab.entGroup.add(mkPoints([a, b]));
    const lbl = mkLabel(`${fmt(d)} mm`);
    lbl.position.copy(a).add(b).multiplyScalar(0.5);
    tab.entGroup.add(lbl);
  }
  renderEntityPanel(tab);
  requestRender();
}
function renderEntityPanel(tab) {
  const el = $('entityPanel');
  const list = tab && tab.entities ? tab.entities : [];
  el.classList.toggle('hidden', !list.length);
  if (!list.length) return;
  const KIND = { vertex: '점', edge: '모서리', face: '면' };
  let html = '';
  list.forEach((ent, i) => {
    html += `<div class="ent"><span class="tag">${i + 1} ${KIND[ent.kind]}</span><div class="mv">${describeEntity(tab, ent).lines.join('<br>')}</div></div>`;
  });
  if (tab.entPair) html += `<div class="ent pair"><span class="tag">1↔2</span><div class="mv">${tab.entPair.lines.join('<br>')}</div></div>`;
  else html += `<div class="hint">${list.length === 1 ? (TOUCH.matches
    ? '다른 면·모서리·점을 탭하면 둘 사이를 측정합니다. 면을 길게 누르면 수직 보기·DXF 내보내기.'
    : '같은 부품(또는 함께 선택한 부품)의 다른 면·모서리·점을 클릭하면 둘 사이를 측정합니다. 면에서 우클릭하면 수직 보기·DXF 내보내기.') : ''}</div>`;
  $('entityBody').innerHTML = html;
  $('btnEntPin').disabled = !tab.entPair;
}
function setEntities(tab, list) {
  ensureEntityGroups(tab);
  tab.entities = list;
  $('entityPanel').classList.remove('collapsed'); // a new pick shows its data
  $('entityPanel').querySelector('.panel-head > span').setAttribute('aria-expanded', 'true');
  renderEntities(tab);
}
function clickEntity(tab, ent) {
  ensureEntityGroups(tab);
  const cur = tab.entities;
  const i = cur.findIndex((x) => x.key === ent.key);
  if (i >= 0) setEntities(tab, cur.filter((_, k) => k !== i)); // clicking a picked entity again releases it
  else setEntities(tab, cur.length >= 2 ? [ent] : [...cur, ent]);
}
/** drop entities of parts that are no longer selected or visible */
function pruneEntities(tab) {
  if (!tab || !tab.entities || !tab.entities.length) return;
  const keep = tab.entities.filter((e) => tab.selection.has(e.part) && e.part.mesh.visible);
  if (keep.length !== tab.entities.length) setEntities(tab, keep);
}
function setEntityHover(tab, ent) {
  ensureEntityGroups(tab);
  const key = ent ? ent.key : null;
  if ((tab.entHoverKey || null) === key) return;
  tab.entHoverKey = key;
  clearGroup(tab.entHoverGroup);
  if (ent && !tab.entities.some((x) => x.key === key)) for (const o of entityOverlay(tab, ent, true)) tab.entHoverGroup.add(o);
  requestRender();
}
$('btnEntPin').onclick = () => {
  const tab = active;
  if (!tab || !tab.entPair) return;
  const { a, b, d } = tab.entPair.closest;
  addMeasure(tab, 'distance', tab.entPair.lines, `${fmt(d)} mm`, a.clone().add(b).multiplyScalar(0.5), [mkLine([a, b]), mkPoints([a, b])],
    tab.entities.map((x) => x.part));
  $('measurePanel').classList.remove('hidden');
};
$('btnEntClear').onclick = () => { if (active) setEntities(active, []); };

/** the face the face actions apply to: the latest picked face */
function actionFace(tab) {
  const list = (tab && tab.entities) || [];
  for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === 'face') return list[i];
  return null;
}
/** look straight at a face (planar: along its normal; curved: along the normal where it was picked) */
function viewNormalTo(tab, ent) {
  const d = describeEntity(tab, ent);
  const n = (d.normal || ent.viewNormal).clone().normalize();
  const fd = faceData(ent.part, ent.f);
  const cam = tab.camera;
  // keep the current screen-up as far as possible
  let up = cam.up.clone().addScaledVector(n, -cam.up.dot(n));
  if (up.lengthSq() < 1e-6) up = Z_UP.clone().addScaledVector(n, -n.z);
  if (up.lengthSq() < 1e-6) up = new THREE.Vector3(0, 1, 0).addScaledVector(n, -n.y);
  up.normalize();
  const box = new THREE.Box3().setFromBufferAttribute(new THREE.BufferAttribute(fd.tri, 3));
  const f = fitParams(tab, box, n);
  const target = d.normal ? fd.centroid.clone() : ent.point.clone();
  const dist = f.pos.distanceTo(f.target);
  syncCameraAspect(tab);
  animateCamera(tab, target.clone().addScaledVector(n, dist), target, f.zoom, 300, up);
}

// ---- DXF export of a planar face: its outline seen from the front of the face, as LINE / ARC / CIRCLE
const DXF_UNITS = {
  mm: { s: 1, code: 4, metric: 1 }, cm: { s: 0.1, code: 5, metric: 1 }, m: { s: 0.001, code: 6, metric: 1 },
  um: { s: 1000, code: 13, metric: 1 }, in: { s: 1 / 25.4, code: 1, metric: 0 }, ft: { s: 1 / 304.8, code: 2, metric: 0 },
};
/** 2D frame of a face plane: screen-right U and screen-up V when looking at the face along -n (U x V = n);
 *  V follows world Z (or Y for horizontal faces), like the standard views */
function faceFrame(n) {
  const up = Math.abs(n.z) < 0.9 ? Z_UP.clone() : new THREE.Vector3(0, 1, 0);
  const V = up.addScaledVector(n, -up.dot(n)).normalize();
  const U = new THREE.Vector3().crossVectors(V, n).normalize();
  return { U, V, n };
}
function faceOutline(tab, ent) {
  const part = ent.part, d = describeEntity(tab, ent);
  if (!d.normal) return null;
  const fd = faceData(part, ent.f);
  const g = part.mesh.geometry, pos = g.getAttribute('position').array, idx = g.getIndex().array;
  // weld by position (faces can repeat vertices), then boundary = directed edges used once
  const q = 1 / (tab.diag * 1e-7);
  const ids = new Map(), P = [];
  const vid = (i) => {
    const k = `${Math.round(pos[i * 3] * q)},${Math.round(pos[i * 3 + 1] * q)},${Math.round(pos[i * 3 + 2] * q)}`;
    let v = ids.get(k);
    if (v === undefined) { v = P.length; ids.set(k, v); P.push(new THREE.Vector3().fromArray(pos, i * 3)); }
    return v;
  };
  const und = new Map(), dir = [];
  for (let t = fd.first; t <= fd.last; t++) {
    const v = [vid(idx[t * 3]), vid(idx[t * 3 + 1]), vid(idx[t * 3 + 2])];
    for (let e = 0; e < 3; e++) {
      const a = v[e], b = v[(e + 1) % 3];
      if (a === b) continue;
      const k = a < b ? `${a}_${b}` : `${b}_${a}`;
      und.set(k, (und.get(k) || 0) + 1);
      dir.push([a, b, k]);
    }
  }
  const next = new Map();
  for (const [a, b, k] of dir) if (und.get(k) === 1) { let l = next.get(a); if (!l) next.set(a, (l = [])); l.push(b); }
  const loops = [];
  const used = new Set();
  for (const [start, outs] of next) {
    for (const first of outs) {
      if (used.has(`${start}>${first}`)) continue;
      const loop = [start];
      let a = start, b = first;
      for (let guard = 0; guard < 1e6; guard++) {
        used.add(`${a}>${b}`);
        if (b === start) break;
        loop.push(b);
        const cand = (next.get(b) || []).filter((c) => !used.has(`${b}>${c}`));
        if (!cand.length) break;
        a = b; b = cand[0];
      }
      if (loop.length >= 2) loops.push(loop);
    }
  }
  if (!loops.length) return null;
  // CAD vertices (where the part's edges branch) split a loop into its CAD edges
  const adj = partAdj(tab, part);
  const qa = 1 / (tab.diag * 1e-6);
  const isCadVertex = (p) => { const l = adj.get(`${Math.round(p.x * qa)},${Math.round(p.y * qa)},${Math.round(p.z * qa)}`); return !!l && l.length !== 2; };
  const fr = faceFrame(d.normal);
  const to2 = (p) => [p.dot(fr.U), p.dot(fr.V)];
  const out = { frame: fr, loops: [], ents: [], counts: { line: 0, arc: 0, circle: 0 } };
  for (const loop of loops) {
    const p3 = loop.map((i) => P[i]), p2 = p3.map(to2), n = p2.length;
    const corner = p3.map((p, i) => {
      if (isCadVertex(p)) return true;
      const a = p2[(i - 1 + n) % n], b = p2[i], c = p2[(i + 1) % n];
      const ux = b[0] - a[0], uy = b[1] - a[1], wx = c[0] - b[0], wy = c[1] - b[1];
      const cos = (ux * wx + uy * wy) / (Math.hypot(ux, uy) * Math.hypot(wx, wy) || 1);
      return cos < Math.cos(THREE.MathUtils.degToRad(50)); // sharp corner even without a CAD vertex
    });
    out.loops.push(p2);
    const starts = [];
    corner.forEach((c, i) => { if (c) starts.push(i); });
    if (!starts.length) { // smooth closed loop: a circle, or a closed polyline
      const c = fitCircle2(p2);
      if (c) { out.ents.push({ t: 'circle', c: [c.x, c.y], r: c.r }); out.counts.circle++; }
      else { for (let i = 0; i < n; i++) out.ents.push({ t: 'line', a: p2[i], b: p2[(i + 1) % n] }); out.counts.line += n; }
      continue;
    }
    for (let s = 0; s < starts.length; s++) {
      const i0 = starts[s], i1 = starts[(s + 1) % starts.length];
      const piece = [];
      for (let i = i0; ; i = (i + 1) % n) { piece.push(p2[i]); if (i === i1 && piece.length > 1) break; if (piece.length > n + 1) break; }
      addPiece(out, piece);
    }
  }
  return out;
}
function fitCircle2(pts) {
  if (pts.length < 3) return null;
  const a = pts[0], b = pts[Math.floor(pts.length / 3)], c = pts[Math.floor((2 * pts.length) / 3)];
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-12) return null;
  const s = (p) => p[0] * p[0] + p[1] * p[1];
  const x = (s(a) * (b[1] - c[1]) + s(b) * (c[1] - a[1]) + s(c) * (a[1] - b[1])) / d;
  const y = (s(a) * (c[0] - b[0]) + s(b) * (a[0] - c[0]) + s(c) * (b[0] - a[0])) / d;
  const r = Math.hypot(a[0] - x, a[1] - y);
  const tol = Math.max(2e-3, r * 5e-4);
  for (const p of pts) if (Math.abs(Math.hypot(p[0] - x, p[1] - y) - r) > tol) return null;
  return { x, y, r };
}
function addPiece(out, pts) {
  const a = pts[0], b = pts[pts.length - 1];
  const chord = Math.hypot(b[0] - a[0], b[1] - a[1]);
  let straight = true;
  if (pts.length > 2) {
    const tol = Math.max(1e-3, chord * 1e-5);
    for (const p of pts) {
      const dd = chord > 0 ? Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / chord : Math.hypot(p[0] - a[0], p[1] - a[1]);
      if (dd > tol) { straight = false; break; }
    }
  }
  if (straight) { out.ents.push({ t: 'line', a, b }); out.counts.line++; return; }
  const c = fitCircle2(pts);
  const closed = pts.length > 3 && Math.hypot(b[0] - a[0], b[1] - a[1]) <= Math.max(1e-6, (c ? c.r : chord) * 1e-6);
  if (c && closed) { out.ents.push({ t: 'circle', c: [c.x, c.y], r: c.r }); out.counts.circle++; return; }
  if (c) {
    // sweep direction from the turning of the points
    let sweep = 0;
    for (let i = 1; i < pts.length; i++) {
      const u = [pts[i - 1][0] - c.x, pts[i - 1][1] - c.y], w = [pts[i][0] - c.x, pts[i][1] - c.y];
      sweep += Math.atan2(u[0] * w[1] - u[1] * w[0], u[0] * w[0] + u[1] * w[1]);
    }
    const ang = (p) => THREE.MathUtils.radToDeg(Math.atan2(p[1] - c.y, p[0] - c.x));
    const s0 = sweep > 0 ? ang(a) : ang(b), s1 = sweep > 0 ? ang(b) : ang(a);
    out.ents.push({ t: 'arc', c: [c.x, c.y], r: c.r, a0: s0, a1: s1 }); out.counts.arc++;
    return;
  }
  for (let i = 1; i < pts.length; i++) out.ents.push({ t: 'line', a: pts[i - 1], b: pts[i] });
  out.counts.line += pts.length - 1;
}
function dxfText(outline, unitKey) {
  const u = DXF_UNITS[unitKey] || DXF_UNITS.mm;
  const num = (x) => { const v = Number((x * u.s).toFixed(6)); return String(Object.is(v, -0) ? 0 : v); };
  const ang = (x) => { let v = x % 360; if (v < 0) v += 360; return String(Number(v.toFixed(6))); };
  const L = [];
  const g = (code, val) => { L.push(String(code), String(val)); };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const lp of outline.loops) for (const [x, y] of lp) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  g(0, 'SECTION'); g(2, 'HEADER');
  g(9, '$ACADVER'); g(1, 'AC1009');
  g(9, '$INSUNITS'); g(70, u.code);
  g(9, '$MEASUREMENT'); g(70, u.metric);
  g(9, '$EXTMIN'); g(10, num(minX)); g(20, num(minY)); g(30, 0);
  g(9, '$EXTMAX'); g(10, num(maxX)); g(20, num(maxY)); g(30, 0);
  g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'ENTITIES');
  for (const e of outline.ents) {
    if (e.t === 'line') { g(0, 'LINE'); g(8, '0'); g(10, num(e.a[0])); g(20, num(e.a[1])); g(30, 0); g(11, num(e.b[0])); g(21, num(e.b[1])); g(31, 0); }
    else if (e.t === 'circle') { g(0, 'CIRCLE'); g(8, '0'); g(10, num(e.c[0])); g(20, num(e.c[1])); g(30, 0); g(40, num(e.r)); }
    else { g(0, 'ARC'); g(8, '0'); g(10, num(e.c[0])); g(20, num(e.c[1])); g(30, 0); g(40, num(e.r)); g(50, ang(e.a0)); g(51, ang(e.a1)); }
  }
  g(0, 'ENDSEC'); g(0, 'EOF');
  return L.join('\r\n') + '\r\n';
}

let dxfJob = null;
const saveFetch = (u, o = {}) => fetch(u, { cache: 'no-store', ...o, headers: { 'X-StepViewer': '1', 'Content-Type': 'application/json', ...(o.headers || {}) } });
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
function dxfMsg(text, kind = '') { const m = $('dxfMsg'); m.textContent = text; m.classList.toggle('err', kind === 'err'); m.classList.toggle('ok', kind === 'ok'); }
async function openDxfDialog(tab, ent) {
  if (!tab || !ent) return; // nothing picked (the menu item is off then; automation may still call it)
  const outline = faceOutline(tab, ent);
  if (!outline) { toast('평면이 아닌 면은 DXF로 내보낼 수 없습니다.', true); return; }
  dxfJob = { tab, ent, outline };
  const c = outline.counts;
  $('dxfInfo').innerHTML = `${escapeHtml(ent.part.name)} · 면 #${ent.f + 1} · 윤곽 ${outline.loops.length}개<br>직선 ${c.line} · 호 ${c.arc} · 원 ${c.circle} — 면 바깥쪽에서 수직으로 본 모양`;
  const base = (ent.part.name || tab.name || 'face').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'face';
  $('dxfName').value = `${base}_면${ent.f + 1}.dxf`;
  $('dxfUnit').value = lsGet('sv.dxfUnit') || 'mm';
  $('dxfDirRow').classList.toggle('hidden', !LOCAL_SERVER);
  $('dxfWebNote').classList.toggle('hidden', LOCAL_SERVER);
  dxfMsg('');
  $('btnDxfCreate').disabled = false;
  $('dxfDlg').classList.remove('hidden');
  if (LOCAL_SERVER) {
    let dir = tab.srcDir || lsGet('sv.dxfDir') || '';
    if (!dir) { try { dir = (await (await saveFetch('/api/save/defaults')).json()).dir || ''; } catch { /* ignore */ } }
    $('dxfDir').value = dir;
  }
  if (!TOUCH.matches) { // on phones focusing would pop the keyboard over the dialog
    $('dxfName').focus();
    $('dxfName').setSelectionRange(0, Math.max(0, $('dxfName').value.length - 4));
  }
}
function closeDxfDialog() { $('dxfDlg').classList.add('hidden'); dxfJob = null; }
async function createDxf() {
  if (!dxfJob) return;
  let name = $('dxfName').value.trim();
  if (!name) { dxfMsg('파일 이름을 입력하세요.', 'err'); return; }
  if (!/\.dxf$/i.test(name)) name += '.dxf';
  if (/[\\/:*?"<>|]/.test(name)) { dxfMsg('파일 이름에 \\ / : * ? " < > | 는 쓸 수 없습니다.', 'err'); return; }
  const unit = $('dxfUnit').value;
  lsSet('sv.dxfUnit', unit);
  const content = dxfText(dxfJob.outline, unit);
  if (!LOCAL_SERVER) { // web: the browser's save dialog or a download
    try {
      if (window.showSaveFilePicker) {
        const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'DXF', accept: { 'application/dxf': ['.dxf'] } }] });
        const w = await h.createWritable(); await w.write(content); await w.close();
      } else {
        const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([content], { type: 'application/dxf' })), download: name });
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      }
      closeDxfDialog();
      toast(`DXF를 저장했습니다: ${name}`);
    } catch (e) { if (e && e.name !== 'AbortError') dxfMsg(`저장하지 못했습니다: ${e.message || e}`, 'err'); }
    return;
  }
  const dir = $('dxfDir').value.trim();
  if (!dir) { dxfMsg('저장 폴더를 입력하거나 찾아보기로 고르세요.', 'err'); return; }
  $('btnDxfCreate').disabled = true;
  try {
    const send = async (overwrite) => (await saveFetch('/api/save/file', { method: 'POST', body: JSON.stringify({ dir, name, content, overwrite }) })).json();
    let r = await send(false);
    if (r.exists && window.confirm(`${name} 파일이 이미 있습니다. 덮어쓸까요?`)) r = await send(true);
    if (r.ok) {
      lsSet('sv.dxfDir', dir);
      if (dxfJob) dxfJob.tab.srcDir = dir;
      closeDxfDialog();
      toast(`DXF를 저장했습니다: ${r.path}`);
    } else dxfMsg(r.exists ? '저장을 취소했습니다.' : r.error || '저장하지 못했습니다.', 'err');
  } catch (e) {
    dxfMsg(`저장하지 못했습니다: ${e.message || e}`, 'err');
  } finally { $('btnDxfCreate').disabled = false; }
}
$('btnDxfCreate').onclick = createDxf;
$('btnDxfClose').onclick = closeDxfDialog;
$('dxfName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createDxf(); } });
$('btnDxfBrowse').onclick = async () => {
  $('btnDxfBrowse').disabled = true;
  dxfMsg('폴더 선택 창을 여는 중…');
  try {
    const r = await (await saveFetch('/api/save/pick-folder', { method: 'POST', body: JSON.stringify({ initial: $('dxfDir').value.trim() }) })).json();
    if (r.path) $('dxfDir').value = r.path;
    dxfMsg('');
  } catch (e) { dxfMsg(`폴더 선택 창을 열지 못했습니다: ${e.message || e}`, 'err'); }
  finally { $('btnDxfBrowse').disabled = false; }
};

// ---------------------------------------------------------------- section
function initSection(tab) {
  const b = tab.box;
  tab.section = {
    x: { on: false, pos: (b.min.x + b.max.x) / 2, flip: false },
    y: { on: false, pos: (b.min.y + b.max.y) / 2, flip: false },
    z: { on: false, pos: (b.min.z + b.max.z) / 2, flip: false },
    c: { on: false, pos: 0, flip: false, normal: null, origin: null, min: 0, max: 1 },
    caps: true, showPlanes: true,
  };
}
const AXIS = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
function axisRange(tab, ax) {
  if (ax === 'c') return [tab.section.c.min, tab.section.c.max];
  const pad = tab.diag * 0.005, pos = tab.section[ax].pos;
  return [Math.min(tab.box.min[ax] - pad, pos), Math.max(tab.box.max[ax] + pad, pos)];
}

// remove the half that faces the camera so the cut face is visible
function autoFlip(tab, ax) {
  const cam = tab.camera;
  if (cam.isOrthographicCamera) { // looking toward +ax: the viewer is on the - side
    const d = cam.getWorldDirection(new THREE.Vector3())[ax];
    if (Math.abs(d) > 1e-9) return d > 0;
  }
  return cam.position[ax] < tab.box.getCenter(new THREE.Vector3())[ax];
}

/** section lines of the parts on a plane; per part cached for its current placement (robot joints moving one link
 *  must not recut all the others) */
function sectionContour(tab, plane, parts) {
  const pieces = [];
  const key = `${plane.normal.x},${plane.normal.y},${plane.normal.z},${plane.constant}`;
  let total = 0;
  for (const p of parts) {
    const ver = p.poseVer || 0;
    if (!p.secCache || p.secCache.ver !== ver) p.secCache = { ver, map: new Map() };
    let arr = p.secCache.map.get(key);
    if (!arr) {
      if (p.secCache.map.size >= 8) p.secCache.map.delete(p.secCache.map.keys().next().value);
      arr = partContour(p, plane);
      p.secCache.map.set(key, arr);
    }
    pieces.push(arr);
    total += arr.length;
  }
  const out = new Float32Array(total);
  let o = 0;
  for (const a of pieces) { out.set(a, o); o += a.length; }
  return out;
}
function partContour(p, plane) {
  const out = [];
  const n = plane.normal, c = plane.constant;
  {
    const g = p.mesh.geometry;
    const pos = g.getAttribute('position').array, idx = g.getIndex().array;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, e = idx[t + 2] * 3;
      const da = n.x * pos[a] + n.y * pos[a + 1] + n.z * pos[a + 2] + c;
      const db = n.x * pos[b] + n.y * pos[b + 1] + n.z * pos[b + 2] + c;
      const de = n.x * pos[e] + n.y * pos[e + 1] + n.z * pos[e + 2] + c;
      if ((da > 0 && db > 0 && de > 0) || (da < 0 && db < 0 && de < 0)) continue;
      let k = 0;
      const pts = [];
      const edge = (i, j, di, dj) => {
        if ((di > 0) === (dj > 0) || di === dj) return;
        const s = di / (di - dj);
        pts.push(pos[i] + (pos[j] - pos[i]) * s, pos[i + 1] + (pos[j + 1] - pos[i + 1]) * s, pos[i + 2] + (pos[j + 2] - pos[i + 2]) * s);
        k++;
      };
      edge(a, b, da, db); edge(b, e, db, de); edge(e, a, de, da);
      if (k === 2) out.push(...pts);
    }
  }
  return new Float32Array(out);
}

function disposeSectionObjs(tab) {
  for (const c of [...tab.sectionPlaneObjs.children]) { c.geometry.dispose(); tab.sectionPlaneObjs.remove(c); }
  for (const cap of tab.caps || []) {
    for (const b of cap.bins) { b.contour.geometry.dispose(); b.contour.material.dispose(); }
    cap.mesh.geometry.dispose();
    cap.backMat.dispose(); cap.frontMat.dispose(); cap.capMat.dispose();
  }
  tab.caps = [];
}

// Real section caps (stencil technique): for each plane, back faces increment and front faces
// decrement the stencil; where the result is non-zero the plane lies inside a solid and is filled.
function makeCap(tab, plane, others) {
  const st = { colorWrite: false, depthWrite: false, depthTest: false, stencilWrite: true,
    stencilFunc: THREE.AlwaysStencilFunc, clippingPlanes: [plane] };
  const backMat = new THREE.MeshBasicMaterial({ ...st, side: THREE.BackSide,
    stencilFail: THREE.IncrementWrapStencilOp, stencilZFail: THREE.IncrementWrapStencilOp, stencilZPass: THREE.IncrementWrapStencilOp });
  const frontMat = new THREE.MeshBasicMaterial({ ...st, side: THREE.FrontSide,
    stencilFail: THREE.DecrementWrapStencilOp, stencilZFail: THREE.DecrementWrapStencilOp, stencilZPass: THREE.DecrementWrapStencilOp });
  const capMat = new THREE.MeshBasicMaterial({ color: U.sectionColor, side: THREE.DoubleSide, clippingPlanes: others,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
    stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp });
  const center = tab.box.getCenter(new THREE.Vector3());
  // the box can outgrow the size at load (robot joints): the cap must still cover it
  const reach = Math.max(tab.diag, tab.box.getSize(new THREE.Vector3()).length());
  const geo = new THREE.PlaneGeometry(reach * 2.2, reach * 2.2);
  const mesh = new THREE.Mesh(geo, capMat);
  plane.projectPoint(center, mesh.position);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), plane.normal);
  mesh.updateMatrixWorld(true);
  mesh.matrixAutoUpdate = false;
  const scene = new THREE.Scene();
  scene.add(mesh);
  // Parts cut by this plane, grouped by effective opacity: each group gets its own stencil pass and
  // cap with that opacity, so per-part transparency carries over to the cut faces.
  const groups = new Map();
  for (const p of tab.parts) {
    if (!capVisiblePart(tab, p) || !plane.intersectsBox(p.box)) continue;
    const o = Math.round(effOpacity(tab, p) * 20) / 20;
    if (!groups.has(o)) groups.set(o, []);
    groups.get(o).push(p);
  }
  const bins = [...groups].map(([opacity, parts]) => {
    // contour of the parts on this plane -> part boundaries visible on the cap
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(sectionContour(tab, plane, parts), 3));
    const contour = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x14171c, clippingPlanes: others,
      transparent: opacity < 0.999, opacity }));
    contour.frustumCulled = false;
    contour.matrixAutoUpdate = false;
    const cs = new THREE.Scene();
    cs.add(contour);
    return { opacity, parts: new Set(parts), contour, scene: cs };
  });
  return { plane, backMat, frontMat, capMat, mesh, scene, bins };
}

/** @param keepEdges the planes moved but their number did not (robot joints): the merged CAD-edge buffers stay */
function applySection(tab, keepEdges = false) {
  const s = tab.section;
  tab.clipPlanes.length = 0;
  disposeSectionObjs(tab);
  tab.sectionHandles = [];
  // the planes' squares frame what is shown (hidden parts far away must not pull them off screen)
  const vis = new THREE.Box3();
  for (const p of tab.parts) if (p.visible && p.mesh.visible) vis.union(p.box);
  const vb = vis.isEmpty() ? tab.box : vis;
  const center = vb.getCenter(new THREE.Vector3());
  const size = Math.max(vb.getSize(new THREE.Vector3()).length(), tab.diag * 1e-3) * 0.42;
  for (const ax of ['x', 'y', 'z', 'c']) {
    const st = s[ax];
    if (!st.on) continue;
    const n = ax === 'c' ? st.normal.clone() : AXIS[ax].clone();
    // keep side with n·p <= pos  ->  plane normal = -n, constant = pos
    const plane = new THREE.Plane(n.clone().negate(), st.pos);
    if (st.flip) plane.negate();
    tab.clipPlanes.push(plane);
    if (s.showPlanes) {
      const onPlane = n.clone().multiplyScalar(st.pos).add(_v1.copy(n).multiplyScalar(-n.dot(center))).add(center);
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
      const geo = new THREE.PlaneGeometry(size * 2, size * 2);
      const fill = new THREE.Mesh(geo, planeFillMat);
      fill.position.copy(onPlane); fill.quaternion.copy(q);
      fill.raycast = () => {};
      const edge = new THREE.LineSegments(new THREE.EdgesGeometry(geo), planeEdgeMat);
      edge.position.copy(onPlane); edge.quaternion.copy(q);
      tab.sectionPlaneObjs.add(fill, edge);
      tab.sectionHandles.push({ ax, n, origin: onPlane.clone(), u: new THREE.Vector3(1, 0, 0).applyQuaternion(q), v: new THREE.Vector3(0, 1, 0).applyQuaternion(q), half: size });
    }
  }
  if (s.caps) {
    tab.caps = tab.clipPlanes.map((pl) => makeCap(tab, pl, tab.clipPlanes.filter((o) => o !== pl)));
  }
  if (!keepEdges) tab.edgeDirty = true;
  requestRender();
}
const planeFillMat = new THREE.MeshBasicMaterial({ color: 0x3d8bfd, transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false });
const planeEdgeMat = new THREE.LineBasicMaterial({ color: 0x3d8bfd, transparent: true, opacity: 0.6 });

function syncSectionUI() {
  const tab = active;
  const ok = tab && !tab.loading && tab.section;
  $('btnSection').classList.toggle('active', !$('sectionPanel').classList.contains('hidden'));
  if (!ok) return;
  const s = tab.section;
  document.querySelectorAll('.sec-row').forEach((row) => {
    const ax = row.dataset.axis;
    const st = s[ax];
    const [lo, hi] = axisRange(tab, ax);
    row.querySelector('.sec-on').checked = st.on;
    row.querySelector('.sec-on').disabled = ax === 'c' && !st.normal;
    const r = row.querySelector('.sec-pos');
    r.disabled = ax === 'c' && !st.normal;
    r.value = String(Math.round(((st.pos - lo) / (hi - lo || 1)) * 1000));
    const num = row.querySelector('.sec-num');
    if (num && document.activeElement !== num) num.value = fmt(st.pos, 3);
    row.querySelector('.sec-flip').classList.toggle('on', st.flip);
  });
  $('secCaps').checked = s.caps;
  $('secPlanes').checked = s.showPlanes;
}

document.querySelectorAll('.sec-row').forEach((row) => {
  const ax = row.dataset.axis;
  const st = () => active && active.section && active.section[ax];
  row.querySelector('.sec-on').onchange = (e) => {
    if (!st()) return;
    if (e.target.checked && explodeLocked(active, '단면 보기')) { syncSectionUI(); return; }
    st().on = e.target.checked;
    if (st().on && ax !== 'c') st().flip = autoFlip(active, ax);
    applySection(active); syncSectionUI();
  };
  row.querySelector('.sec-pos').oninput = (e) => {
    if (!st()) return;
    if (explodeLocked(active, '단면 보기')) { syncSectionUI(); return; }
    const [lo, hi] = axisRange(active, ax);
    st().pos = lo + (hi - lo) * (Number(e.target.value) / 1000);
    if (!st().on && ax !== 'c') st().flip = autoFlip(active, ax);
    st().on = true;
    applySection(active); syncSectionUI();
  };
  const num = row.querySelector('.sec-num');
  if (num) num.onchange = (e) => { if (!st()) return; if (explodeLocked(active, '단면 보기')) { syncSectionUI(); return; } const v = Number(e.target.value); if (Number.isFinite(v)) { st().pos = v; st().on = true; applySection(active); syncSectionUI(); } };
  row.querySelector('.sec-flip').onclick = () => { if (!st()) return; st().flip = !st().flip; applySection(active); syncSectionUI(); };
});
$('btnPickPlane').onclick = () => { if (active && !active.loading) setMode('pickplane'); };
$('secCaps').onchange = (e) => { if (active?.section) { active.section.caps = e.target.checked; applySection(active); } };
$('secPlanes').onchange = (e) => { if (active?.section) { active.section.showPlanes = e.target.checked; applySection(active); } };
$('secColor').oninput = (e) => {
  const c = new THREE.Color(e.target.value);
  U.sectionColor.copy(c);
  requestRender();
};
$('btnSectionReset').onclick = () => { if (active?.section) { initSection(active); applySection(active); syncSectionUI(); } };
function toggleSectionPanel(force) {
  const p = $('sectionPanel');
  const show = force ?? p.classList.contains('hidden');
  p.classList.toggle('hidden', !show);
  syncSectionUI();
  syncPlaceUI();
}
$('btnSection').onclick = () => {
  toggleSectionPanel();
  if (COMPACT.matches && active?.robot?.panelOpen && !$('sectionPanel').classList.contains('hidden')) toggleJointPanel(false); // phones: one sheet at the top
};

/** section plane under the cursor (select mode, section panel open, planes shown) that is not hidden
 *  behind a model surface -> { ax, n, point, t } */
function sectionHandleAt(e, hit) {
  const tab = active;
  if (!tab || tab.loading || mode !== 'select' || !tab.section || !tab.section.showPlanes || !tab.sectionHandles?.length) return null;
  if ($('sectionPanel').classList.contains('hidden')) return null;
  setRayFromEvent(e);
  const ray = raycaster.ray;
  let best = null;
  for (const h of tab.sectionHandles) {
    const pt = ray.intersectPlane(_secPlane.setFromNormalAndCoplanarPoint(h.n, h.origin), new THREE.Vector3());
    if (!pt) continue;
    const d = _v1.copy(pt).sub(h.origin);
    if (Math.abs(d.dot(h.u)) > h.half || Math.abs(d.dot(h.v)) > h.half) continue;
    const t = pt.distanceTo(ray.origin);
    // a model surface in front of the plane hides it; one on it (half a float32 step of its vertices along the plane
    // normal, measured along the ray) does not
    // (a face meant to lie on the plane is rounded around the plane's own coordinate; at the hit point: around its own.
    // Not around its triangle's corners: a long triangle would let a plane well behind the face through)
    const w = (v) => f32ulp(v.x) * Math.abs(h.n.x) + f32ulp(v.y) * Math.abs(h.n.y) + f32ulp(v.z) * Math.abs(h.n.z);
    if (hit && hit.distance < t - (Math.max(w(pt), w(hit.point)) * 0.55 + t * 4e-16 + 1e-15) / Math.max(Math.abs(ray.direction.dot(h.n)), 0.05)) continue;
    if (!best || t < best.t) best = { ax: h.ax, n: h.n.clone(), point: pt, t };
  }
  return best;
}
const _secPlane = new THREE.Plane();
let planeDrag = null;
function dragSectionTo(e) {
  const d = planeDrag, tab = d.tab;
  if (active !== tab) return;
  setRayFromEvent(e);
  const ray = raycaster.ray;
  const view = tab.camera.getWorldDirection(_v2);
  let s;
  if (Math.abs(view.dot(d.n)) < 0.9) {
    // closest point of the line (grab point + n*s) to the mouse ray
    const w0 = _v1.copy(d.point).sub(ray.origin);
    const b = d.n.dot(ray.direction);
    s = (b * ray.direction.dot(w0) - d.n.dot(w0)) / Math.max(1 - b * b, 1e-9);
  } else {
    // looking (almost) along the normal: vertical mouse motion moves the plane toward / away from the viewer
    s = (d.sy - e.clientY) * worldPerPixel(tab, d.point) * (view.dot(d.n) < 0 ? 1 : -1);
  }
  const [lo, hi] = d.range; // fixed at the press: includes where the plane started
  d.next = Math.min(hi, Math.max(lo, d.startPos + s));
  if (!d.raf) d.raf = requestAnimationFrame(() => {
    d.raf = 0;
    if (active !== d.tab || !d.tab.section) return;
    d.tab.section[d.ax].pos = d.next;
    applySection(d.tab); syncSectionUI();
  });
}
viewportEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target !== canvas || e.shiftKey || e.ctrlKey) return;
  const h = sectionHandleAt(e, pick(e));
  if (!h) return;
  // grab the plane: OrbitControls (listening on the canvas) must not start rotating
  e.stopPropagation();
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  planeDrag = { tab: active, ax: h.ax, n: h.n, point: h.point, sy: e.clientY, startPos: active.section[h.ax].pos, range: axisRange(active, h.ax), next: null, raf: 0, id: e.pointerId };
  camAnim = null;
}, { capture: true });
function endPlaneDrag(e) {
  if (!planeDrag || (e && e.pointerId !== planeDrag.id)) return false;
  try { canvas.releasePointerCapture(planeDrag.id); } catch { /* already released */ }
  planeDrag = null;
  return true;
}

/** projection range of the model box onto n (slider range of a section on a picked face) */
function boxRangeAlong(tab, n) {
  let lo = Infinity, hi = -Infinity;
  const b = tab.box;
  for (let i = 0; i < 8; i++) {
    _v1.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z);
    const d = _v1.dot(n);
    lo = Math.min(lo, d); hi = Math.max(hi, d);
  }
  const pad = tab.diag * 0.005;
  return [lo - pad, hi + pad];
}
function pickPlaneFromHit(tab, hit) {
  const n = hit.normal.clone().normalize();
  const s = tab.section.c;
  const [min, max] = boxRangeAlong(tab, n);
  Object.assign(s, { on: true, normal: n, min, max, pos: hit.point.dot(n) - tab.diag * 0.002, flip: false });
  applySection(tab);
  toggleSectionPanel(true);
  setMode('select');
}

// ---------------------------------------------------------------- selection / tree
/** list becomes the selection, or (additive) is added to it: one part already selected is taken out again (Ctrl+click)
 *  unless keep (a Ctrl+Shift range of one) */
function selectParts(list, additive = false, keep = false) {
  const tab = active;
  if (!tab) return;
  const changed = new Set(tab.selection);
  if (!additive) tab.selection.clear();
  for (const p of list) {
    if (additive && !keep && tab.selection.has(p) && list.length === 1) tab.selection.delete(p);
    else tab.selection.add(p);
  }
  for (const p of tab.selection) changed.add(p);
  for (const p of changed) applyPart(tab, p);
  updateTreeStates();
  updateProps();
  pruneEntities(tab);
  requestRender();
}

function setVisible(tab, list, vis) {
  for (const p of list) p.visible = vis;
  refreshParts(tab, list);
  pruneEntities(tab);
  updateTreeStates();
  updateStatus();
}
function hideSelected() {
  const tab = active;
  if (!tab || !tab.selection.size) return;
  const list = [...tab.selection];
  record(tab);
  tab.selection.clear();
  setVisible(tab, list, false);
  updateProps();
}
function isolateSelected() {
  const tab = active;
  if (!tab || !tab.selection.size) return;
  record(tab);
  for (const p of tab.parts) p.visible = tab.selection.has(p);
  refreshParts(tab);
  updateTreeStates();
  updateStatus();
  setView(tab, 'fit');
}
function showAll() {
  const tab = active;
  if (!tab || tab.parts.every((p) => p.visible)) return;
  record(tab);
  setVisible(tab, tab.parts, true);
}
/** hide every part that is not selected (camera stays where it is, unlike isolate) */
function hideOthers() {
  const tab = active;
  if (!tab || !tab.selection.size) return;
  record(tab);
  setVisible(tab, tab.parts.filter((p) => !tab.selection.has(p) && p.visible), false);
}

// ---- context menu (right click without dragging; right drag still pans)
const ctxMenu = $('ctxMenu');
/** @param onTarget false when right-clicking empty space: hide items act on the clicked target only */
/** @param point model point under the click (rotation center item); null when the menu is not opened on the model */
function openContextMenu(x, y, onTarget = true, point = null) {
  ctxPoint = point;
  const tab = active;
  if (!tab || tab.loading) return;
  const sel = onTarget ? tab.selection.size : 0;
  ctxMenu.querySelector('[data-act="hide"]').disabled = !sel;
  ctxMenu.querySelector('[data-act="hideOthers"]').disabled = !sel || tab.parts.every((p) => tab.selection.has(p) || !p.visible);
  ctxMenu.querySelector('[data-act="showAll"]').disabled = tab.parts.every((p) => p.visible);
  ctxMenu.querySelector('[data-act="pivot"]').disabled = !onTarget || !ctxPoint;
  ctxMenu.querySelector('[data-act="place"]').disabled = ctxMenu.querySelector('[data-act="addPart"]').disabled = exploded(tab);
  const face = actionFace(tab);
  ctxMenu.querySelector('[data-act="normalView"]').disabled = !face;
  ctxMenu.querySelector('[data-act="exportDxf"]').disabled = !face || !describeEntity(tab, face).normal;
  ctxMenu.classList.remove('hidden');
  const r = ctxMenu.getBoundingClientRect();
  // below the pointer, else above it (a finger must not end its long press on an item), else as far up as it fits
  const top = y + r.height + 4 <= window.innerHeight ? y : y - r.height >= 4 ? y - r.height : window.innerHeight - r.height - 4;
  ctxMenu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  ctxMenu.style.top = `${Math.max(4, top)}px`;
}
function closeContextMenu() { $('ctxMenu').classList.add('hidden'); }
// the touch that opened the menu by a long press does not choose an item when it lifts: only a new press does
let ctxPress = null;
window.addEventListener('pointerdown', (e) => { if (e.pointerId !== ctxPress) ctxPress = null; }, true);
ctxMenu.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (ctxPress !== null) return;
  if (!b || b.disabled) return;
  closeContextMenu();
  if (b.dataset.act === 'hide') hideSelected();
  else if (b.dataset.act === 'hideOthers') hideOthers();
  else if (b.dataset.act === 'showAll') showAll();
  else if (b.dataset.act === 'pivot') { if (active && ctxPoint) setPivot(active, ctxPoint); }
  else if (b.dataset.act === 'normalView') { const f = actionFace(active); if (f) viewNormalTo(active, f); }
  else if (b.dataset.act === 'exportDxf') { const f = actionFace(active); if (f) openDxfDialog(active, f); }
  else if (b.dataset.act === 'place') setMode('move');
  else if (b.dataset.act === 'addPart') openDialog(active);
  requestRender();
});
ctxMenu.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('pointerdown', (e) => { if (!ctxMenu.contains(e.target)) closeContextMenu(); }, true);
window.addEventListener('wheel', closeContextMenu, { passive: true });
window.addEventListener('blur', closeContextMenu);
window.addEventListener('resize', closeContextMenu);

let rowByNode = new Map();
function renderTree() {
  const el = $('tree');
  el.innerHTML = '';
  rowByNode = new Map();
  const tab = active;
  if (!tab || tab.loading || !tab.rootNode) return;
  const filter = $('treeFilter').value.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  const addRow = (n, depth, flat) => {
    const row = document.createElement('div');
    row.className = 'tnode';
    row.dataset.nid = n.id;
    row.style.paddingLeft = `${4 + depth * 14}px`;
    const hasKids = n.children.length > 0 && !flat;
    const tw = document.createElement('span');
    tw.className = 'tw';
    tw.textContent = hasKids ? (tab.expanded.has(n.id) ? '▾' : '▸') : '';
    const eye = document.createElement('span');
    eye.className = 'eye';
    const sw = document.createElement('span');
    sw.className = 'sw';
    const rgb = n.part ? n.part.rgb : null;
    if (rgb) sw.style.background = `rgb(${rgb.map((c) => Math.round(c * 255)).join(',')})`;
    else sw.style.visibility = 'hidden';
    const nm = document.createElement('span');
    nm.className = 'tname';
    nm.textContent = n.name;
    nm.title = n.name;
    row.append(tw, eye, sw, nm);
    if (!n.part) {
      const cnt = document.createElement('span');
      cnt.className = 'tcount';
      cnt.textContent = n.partList.length;
      row.appendChild(cnt);
    }
    frag.appendChild(row);
    rowByNode.set(n, row);
    if (hasKids && tab.expanded.has(n.id)) { row.dataset.open = '1'; for (const c of n.children) addRow(c, depth + 1, false); }
  };
  if (filter) {
    let count = 0;
    for (const n of tab.nodes) {
      if (n.name.toLowerCase().includes(filter)) { addRow(n, 0, true); if (++count > 2000) break; }
    }
  } else addRow(tab.rootNode, 0, false);
  el.appendChild(frag);
  updateTreeStates();
}

function updateTreeStates() {
  const tab = active;
  if (!tab) return;
  for (const [n, row] of rowByNode) {
    let vis = 0, sel = 0;
    for (const p of n.partList) { if (p.visible) vis++; if (tab.selection.has(p)) sel++; }
    const total = n.partList.length;
    row.querySelector('.eye').textContent = vis === 0 ? '○' : vis === total ? '◉' : '◐';
    row.classList.toggle('hiddenpart', vis === 0);
    row.classList.toggle('sel', total > 0 && sel === total);
  }
}

/** a part clicked in the view: selected (add: Ctrl, toggled), shown in the tree, and where a Shift+click range in the
 *  tree starts */
function pickPart(tab, part, add = false) {
  selectParts([part], add);
  revealPart(tab, part);
  if (part.node) tab.treeAnchor = part.node;
}
function revealPart(tab, part) {
  let n = part.node && part.node.parent;
  let changed = false;
  while (n) { if (!tab.expanded.has(n.id)) { tab.expanded.add(n.id); changed = true; } n = n.parent; }
  if (changed && !$('treeFilter').value) renderTree();
  const row = rowByNode.get(part.node);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

$('tree').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const row = e.target.closest('.tnode');
  const tab = active;
  if (!row || !tab || tab.loading) return;
  if (tab.pending) { cancelPending(); return; } // same as on the model: right click aborts an unfinished measurement
  const n = tab.nodes[Number(row.dataset.nid)];
  if (n.partList.length && !n.partList.every((p) => tab.selection.has(p))) selectParts(n.partList);
  openContextMenu(e.clientX, e.clientY);
});
$('tree').addEventListener('click', (e) => {
  const row = e.target.closest('.tnode');
  const tab = active;
  if (!row || !tab) return;
  const n = tab.nodes[Number(row.dataset.nid)];
  if (e.target.classList.contains('tw')) {
    if (tab.expanded.has(n.id)) tab.expanded.delete(n.id); else tab.expanded.add(n.id);
    renderTree();
    return;
  }
  if (e.target.classList.contains('eye')) {
    const anyVis = n.partList.some((p) => p.visible);
    record(tab);
    setVisible(tab, n.partList, !anyVis);
    return;
  }
  const add = e.ctrlKey || e.metaKey;
  if (e.shiftKey) { // Shift: the rows from the last one clicked to this one (Ctrl+Shift: added to what is selected)
    const range = treeRange(tab, tab.treeAnchor, n);
    if (range) { selectParts(range, add, true); return; }
  }
  tab.treeAnchor = n;
  selectParts(n.partList, add);
});
/** the parts of the tree rows from a to b as shown (either way round), or null when a is not shown. A row whose
 *  children are shown below it brings only what of it is in the range (its rows), unless it is a or b itself. */
function treeRange(tab, a, b) {
  const rows = [...rowByNode.keys()], i = rows.indexOf(a), j = rows.indexOf(b);
  if (i < 0 || j < 0) return null;
  const out = new Set();
  for (let k = Math.min(i, j); k <= Math.max(i, j); k++) {
    const n = rows[k];
    if (n !== a && n !== b && rowByNode.get(n).dataset.open) continue;
    for (const p of n.partList) out.add(p);
  }
  return [...out];
}
$('tree').addEventListener('dblclick', (e) => {
  const row = e.target.closest('.tnode');
  if (!row || !active || e.target.classList.contains('eye') || e.target.classList.contains('tw')) return;
  const n = active.nodes[Number(row.dataset.nid)];
  selectParts(n.partList);
  fitSelection();
});
$('treeFilter').addEventListener('input', () => renderTree());
$('btnShowAll').onclick = showAll;
$('btnExpandAll').onclick = () => {
  const tab = active;
  if (!tab || !tab.nodes.length) return;
  const all = tab.nodes.filter((n) => n.children.length).every((n) => tab.expanded.has(n.id));
  if (all) { tab.expanded.clear(); tab.expanded.add(tab.rootNode.id); }
  else for (const n of tab.nodes) if (n.children.length) tab.expanded.add(n.id);
  renderTree();
};

function updateProps() {
  syncPlaceUI();
  const tab = active;
  const sel = tab ? [...tab.selection] : [];
  $('props').classList.toggle('hidden', !sel.length);
  if (!sel.length) return;
  const b = new THREE.Box3();
  let tris = 0;
  for (const p of sel) { b.union(p.box); tris += p.triCount; }
  const s = b.getSize(new THREE.Vector3());
  $('selName').textContent = sel.length === 1 ? sel[0].name : `${sel.length}개 부품`;
  $('selCount').textContent = '';
  $('selInfo').innerHTML = `크기 X ${fmt(s.x, 2)} × Y ${fmt(s.y, 2)} × Z ${fmt(s.z, 2)} mm<br>` +
    `중심 (${fmt((b.min.x + b.max.x) / 2, 2)}, ${fmt((b.min.y + b.max.y) / 2, 2)}, ${fmt((b.min.z + b.max.z) / 2, 2)})<br>` +
    `삼각형 ${tris.toLocaleString()}`;
  const op = Math.round(sel[0].opacity * 100);
  $('selOpacity').value = op;
  $('selOpacityVal').textContent = op + '%';
  const c = sel[0].baseColor.clone();
  $('selColor').value = '#' + (sel[0].hasVertexColors ? new THREE.Color().setRGB(...DEFAULT_COLOR, THREE.SRGBColorSpace) : c).getHexString();
}
$('selOpacity').oninput = (e) => {
  const tab = active;
  if (!tab) return;
  const v = Number(e.target.value) / 100;
  record(tab, 'opacity');
  for (const p of tab.selection) p.opacity = v;
  $('selOpacityVal').textContent = e.target.value + '%';
  refreshParts(tab, [...tab.selection]);
};
$('selColor').oninput = (e) => {
  const tab = active;
  if (!tab) return;
  const c = new THREE.Color(e.target.value);
  record(tab, 'color');
  for (const p of tab.selection) {
    p.baseColor.copy(c);
    if (p.hasVertexColors) { p.material.vertexColors = false; p.hasVertexColors = false; p.material.needsUpdate = true; }
    const s = c.clone().convertLinearToSRGB();
    p.rgb = [s.r, s.g, s.b];
    applyPart(tab, p);
  }
  renderTree();
  requestRender();
};
function setColorEditing(on) {
  if (colorEditing === on) return;
  colorEditing = on;
  if (!active) return;
  for (const p of active.selection) applyPart(active, p);
  requestRender();
}
// click opens the native picker; change fires when it closes; blur covers cancel + clicking elsewhere
$('selColor').addEventListener('click', () => setColorEditing(true));
$('selColor').addEventListener('change', () => setColorEditing(false));
$('selColor').addEventListener('blur', () => setColorEditing(false));
$('btnHideSel').onclick = hideSelected;
$('btnIsolate').onclick = isolateSelected;
$('btnFitSel').onclick = fitSelection;
$('globalOpacity').oninput = (e) => {
  if (!active) return;
  active.globalOpacity = Number(e.target.value) / 100;
  $('globalOpacityVal').textContent = e.target.value + '%';
  refreshParts(active);
};

// ---------------------------------------------------------------- toolbar / status
function syncToolbar() {
  const tab = active;
  $('btnEdges').classList.toggle('active', !!tab && tab.showEdges);
  const proj = $('btnProj');
  proj.querySelector('small').textContent = tab && tab.isOrtho ? '직교' : '원근';
  proj.firstChild.textContent = tab && tab.isOrtho ? '▭' : '◇';
  const go = tab ? Math.round(tab.globalOpacity * 100) : 100;
  $('globalOpacity').value = go;
  $('globalOpacityVal').textContent = go + '%';
}
document.querySelectorAll('#toolbar [data-mode]').forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });
document.querySelectorAll('#toolbar [data-view]').forEach((b) => { b.onclick = () => active && !active.loading && setView(active, b.dataset.view); });
$('btnEdges').onclick = () => { if (!active) return; active.showEdges = !active.showEdges; active.edgeDirty = true; syncToolbar(); requestRender(); };
$('btnProj').onclick = toggleProjection;
function clearMeasures(tab) {
  for (const m of tab.measures) { m.group.removeFromParent(); (tab.retired ||= new Set()).add(m); }
  tab.measures = [];
  collectUndo(tab);
  renderMeasureList();
  requestRender();
}
$('btnClearMeasure').onclick = () => { if (active && active.measures.length) { record(active); clearMeasures(active); } };

function updateStatus() {
  const tab = active;
  if (!tab) { $('stFile').textContent = '파일 없음'; $('stStats').textContent = ''; return; }
  $('stFile').textContent = tab.name;
  if (tab.loading) { $('stStats').textContent = '해석 중…'; return; }
  const vis = tab.parts.filter((p) => p.visible).length;
  $('stStats').textContent = `부품 ${vis}/${tab.parts.length} · 삼각형 ${tab.triCount.toLocaleString()} · ${tab.loadInfo}`;
}

let toastTimer = null;
const toastLog = []; // recent messages (automation results report the ones shown while a command ran)
function toast(msg, err = false) {
  toastLog.push({ t: performance.now(), msg, err });
  if (toastLog.length > 50) toastLog.shift();
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 3000);
}

// ---------------------------------------------------------------- pointer interaction
// Touch: a tap may wobble a few pixels, a long press is the right click (menu), and a gesture with a
// second finger (pinch / two-finger pan) is never a tap.
let down = null;
let hoverQueued = null;
const TOUCH_SLOP = 10, LONG_PRESS_MS = 550;
const selKeyOf = (tab) => (tab ? [...tab.selection].map((p) => p.id).join(',') : '');
const touchIds = new Set();
let longPressTimer = null, lastPointerType = 'mouse';
canvas.addEventListener('pointerdown', (e) => {
  lastPointerType = e.pointerType;
  if (e.pointerType === 'touch') {
    touchIds.add(e.pointerId);
    if (touchIds.size > 1) { if (down) down.multi = true; clearTimeout(longPressTimer); return; }
  }
  down = { id: e.pointerId, x: e.clientX, y: e.clientY, b: e.button, t: performance.now(), max: 0, touch: e.pointerType === 'touch', tab: active, sel: selKeyOf(active) };
  camAnim = null;
  clearTimeout(longPressTimer);
  if (down.touch) {
    const d = down;
    longPressTimer = setTimeout(() => {
      if (down !== d || d.multi || d.max > TOUCH_SLOP || planeDrag || gizmoGrab || bodyDrag || active !== d.tab || selKeyOf(active) !== d.sel) return;
      d.long = true;
      ctxPress = d.id;
      onRightClick({ clientX: d.x, clientY: d.y });
    }, LONG_PRESS_MS);
  }
});
canvas.addEventListener('pointerup', (e) => {
  if (e.pointerType === 'touch') touchIds.delete(e.pointerId);
  if (endPlaneDrag(e)) return;
  if (endBodyDrag(e)) return;
  if (gizmoGrab) { // a handle was dragged (or clicked): the gizmo gives the view back when its drag ends
    gizmoGrab = false; gizmoPointer = null; down = null; clearTimeout(longPressTimer);
    if (!tc.dragging) controls.enabled = !!active && !active.loading;
    return;
  }
  if (!down || e.pointerId !== down.id) return;
  clearTimeout(longPressTimer);
  const d = down;
  const moved = Math.max(d.max, Math.hypot(e.clientX - d.x, e.clientY - d.y)); // a drag that came back is still a drag
  down = null;
  if (d.multi || d.long) return;
  if (moved > (d.touch ? TOUCH_SLOP : 4)) return;
  // the tab or its selection changed while the button was held (Ctrl+Tab, an import, MCP): this is no click any more
  if (active !== d.tab || selKeyOf(active) !== d.sel) return;
  if (d.b === 2) { onRightClick(e); return; }
  if (d.b !== 0) return;
  if (place.placing && place.placing.tab === active) { movePlacing(placingPoint(e)); commitPlacing(); return; } // put down here
  onClick(e);
});
canvas.addEventListener('pointercancel', (e) => {
  touchIds.delete(e.pointerId);
  if (gizmoGrab && e.pointerId === gizmoPointer) {
    gizmoGrab = false; gizmoPointer = null;
    canvas.removeEventListener('pointermove', tc._onPointerMove);
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    if (tc.dragging) tc.pointerUp({ x: 0, y: 0, button: 0 }); // dragging-changed gives the view back
    else controls.enabled = !!active && !active.loading;
  }
  if (down && e.pointerId === down.id) { clearTimeout(longPressTimer); down = null; }
  endPlaneDrag(e);
  endBodyDrag(e, true);
});
canvas.addEventListener('pointermove', (e) => {
  lastCanvasPointer = { clientX: e.clientX, clientY: e.clientY };
  if (place.placing && place.placing.tab === active && !(e.buttons & 7)) { // the added parts follow the cursor
    place.placingNext = lastCanvasPointer;
    if (!place.placingRaf) place.placingRaf = requestAnimationFrame(() => { place.placingRaf = 0; if (place.placingNext) movePlacing(placingPoint(place.placingNext)); place.placingNext = null; });
    return;
  }
  if (planeDrag) { if (e.pointerId === planeDrag.id) dragSectionTo(e); return; }
  if (bodyDrag) { if (e.pointerId === bodyDrag.id) dragBodyTo(e); return; }
  if (down && e.pointerId === down.id) down.max = Math.max(down.max, Math.hypot(e.clientX - down.x, e.clientY - down.y));
  if (down && (e.buttons & 7)) { if (active?.hover) { const h = active.hover; active.hover = null; applyPart(active, h); } snapObj.visible = false; return; }
  hoverQueued = e;
});
canvas.addEventListener('pointerleave', () => {
  hoverQueued = null;
  if (active?.hover) { const h = active.hover; active.hover = null; applyPart(active, h); requestRender(); }
  if (active) setEntityHover(active, null);
  snapObj.visible = false;
  $('stCursor').textContent = '';
});
function setPivot(tab, point) {
  const off = tab.camera.position.clone().sub(tab.target);
  animateCamera(tab, point.clone().add(off), point.clone(), tab.camera.zoom, 250);
}
canvas.addEventListener('dblclick', (e) => {
  const tab = active;
  // on touch screens a quick second tap picks a face of the selected part; the long-press menu sets the pivot
  if (!tab || tab.loading || lastPointerType === 'touch') return;
  const hit = pick(e);
  if (hit) setPivot(tab, hit.point);
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

function processHover() {
  const e = hoverQueued;
  hoverQueued = null;
  const tab = active;
  if (!e || !tab || tab.loading || camAnim) return;
  let hit = pick(e);
  if (mode === 'select' || mode === 'move') {
    const p = hit ? hit.part : null;
    if (tab.hover !== p) {
      const old = tab.hover;
      tab.hover = p;
      if (old) applyPart(tab, old);
      if (p) applyPart(tab, p);
      requestRender();
    }
    canvas.title = p ? p.name : '';
    if (mode === 'move') {
      canvas.style.cursor = tc.axis !== null ? 'move' : p && movable(p) ? 'grab' : '';
      setEntityHover(tab, null);
    } else {
      canvas.style.cursor = sectionHandleAt(e, hit) ? 'move' : '';
      // faces / edges / points are read from the assembled geometry: none while exploded
      setEntityHover(tab, hit && !exploded(tab) && tab.selection.has(hit.part) ? entityFromHit(tab, hit, e) : null);
    }
  } else {
    setEntityHover(tab, null);
    if (mode === 'distance' || mode === 'angle' || mode === 'radius') hit = snapHit(hit, e);
    if (hit) {
      snapObj.position.copy(hit.point);
      snapObj.visible = true;
      snapDot.className = 'snapdot ' + (hit.snap || '');
    } else snapObj.visible = false;
    if (tab.pending) rebuildPending(hit ? hit.point : null);
    requestRender();
  }
  writeCursor(hit);
}
const writeCursor = (hit) => { $('stCursor').textContent = hit ? `X ${fmt(hit.point.x, 2)}  Y ${fmt(hit.point.y, 2)}  Z ${fmt(hit.point.z, 2)}` : ''; };
let cursorQueued = null; // a pointer event of a part or handle drag: the readout is picked again on the next frame

/** right click on the model: the part under the cursor becomes the selection unless it already is part of it */
let ctxPoint = null; // model point under the last right click / long press (menu: new rotation center)
function onRightClick(e) {
  const tab = active;
  if (!tab || tab.loading) return;
  if (tab.pending) { cancelPending(); return; } // right click also aborts an unfinished measurement
  const hit = pick(e);
  if (hit && !tab.selection.has(hit.part)) pickPart(tab, hit.part);
  else if (hit && !hit.cap && mode === 'select' && !exploded(tab) && !actionFace(tab)) {
    const f = brepFaceOf(hit.part, hit.tri);
    if (f >= 0) clickEntity(tab, { kind: 'face', part: hit.part, f, point: hit.point.clone(), viewNormal: hit.normal.clone(), key: `${hit.part.id}:f:${f}` });
  }
  openContextMenu(e.clientX, e.clientY, !!hit, hit ? hit.point.clone() : null);
}

function onClick(e) {
  const tab = active;
  if (!tab || tab.loading) return;
  if (mode !== 'select' && exploded(tab)) { setMode('select'); return; } // (never reached through the UI: guarded at the source)
  let hit = pick(e);
  if (mode === 'select' || mode === 'move') {
    if (mode === 'select' && hit && !hit.cap && !exploded(tab) && tab.selection.has(hit.part) && !(e.ctrlKey || e.metaKey)) {
      const ent = entityFromHit(tab, hit, e);
      if (ent) { clickEntity(tab, ent); setEntityHover(tab, null); return; }
    }
    if (hit) pickPart(tab, hit.part, e.ctrlKey || e.metaKey);
    else if (!e.ctrlKey) selectParts([]);
    return;
  }
  if (!hit) return;
  if (mode === 'pickplane') { pickPlaneFromHit(tab, hit); return; }
  if (mode === 'face') {
    if (hit.cap) { toast('단면(절단면)은 면 정보 대상이 아닙니다. 모델 표면을 클릭하세요.'); return; }
    faceMeasure(tab, hit);
    return;
  }
  hit = snapHit(hit, e);
  if (mode === 'radius' && !tab.pending && hit.snap === 'edge' || mode === 'radius' && !tab.pending && hit.snap === 'vertex') {
    const chain = edgeChain(tab, hit.part, hit.seg);
    const circ = fitCircleChain(chain.pts);
    if (circ) { addCircleMeasure(tab, circ, hit.point, chain.closed ? '원' : '호', [], [], [hit.part]); return; }
  }
  // a click on a cylindrical (or partial cylindrical) face measures that cylinder
  if (mode === 'radius' && !tab.pending && !hit.cap) {
    const cyl = fitCylinderFace(tab, hit);
    if (cyl) {
      addCircleMeasure(tab, cyl, hit.point, '원통면', [`원통 길이 ${fmt(cyl.length)} mm`], [mkLine([cyl.p0, cyl.p1])], [hit.part]);
      return;
    }
  }
  addPendingPoint(hit);
}

// ---------------------------------------------------------------- adding parts from other files (부품 추가)
/** read and parse a file into the open tab: its parts are added below the tab's root, selected, ready to be placed */
async function importBuffer(tab, name, getBuffer, size, resolveFile = null, batch = null) {
  if (!tab || tab.closed || tab.loading) return null;
  if (isUrdf(name)) { toast(`${name}: URDF 로봇은 부품으로 추가할 수 없습니다. 새 탭으로 여세요.`, true); return null; }
  if (explodeLocked(tab, '부품 추가')) return null;
  const job = { cancelled: false, abortLoad: null }; // getBuffer may hang its download's abort on it
  tab.imports++;
  tab.importJobs.add(job);
  renderTabs(); updateStatus();
  try {
    const r = await parseFile(name, getBuffer, size, resolveFile, tab, job);
    if (!r || tab.closed) return null;
    const warn = loadWarnings(name, r.result);
    if (warn.length) toast(`${name}: ${warn.join(' / ')}`, true);
    return addImported(tab, name, r.result, batch);
  } catch (e) {
    if (tab.closed || job.cancelled) return null;
    console.error(e);
    toast(`${name}: ${e.message}`, true);
    return null;
  } finally {
    tab.imports--;
    tab.importJobs.delete(job);
    if (!tab.closed) { renderTabs(); if (active === tab) updateStatus(); }
  }
}
/** parsed result -> parts of tab (at the coordinates of their file), selected, in the move mode */
function addImported(tab, name, result, batch = null) {
  if (result.robot) { toast(`${name}: URDF 로봇은 부품으로 추가할 수 없습니다. 새 탭으로 여세요.`, true); return null; }
  if (explodeLocked(tab, '부품 추가')) return null; // exploded while the file was read
  if (!result.meshes.length) { toast(`${name}: 추가할 형상이 없습니다.`, true); return null; }
  // one undo step for everything added in one go (taken before the first of its files)
  let before = batch && batch.undoSnap;
  if (!before) { before = undoState(tab); pushUndo(tab, before); tab.undoKey = null; if (batch) batch.undoSnap = before; }
  const base = tab.parts.length;
  const added = result.meshes.map((m, i) => makePart(tab, m, base + i));
  if (!added.length) { toast(`${name}: 추가할 형상이 없습니다.`, true); return null; }
  tab.parts.push(...added);
  const label = name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') || name;
  const top = addTree(tab, { ...result.tree, name: label }, tab.rootNode, added);
  tab.expanded.add(tab.rootNode.id);
  tab.expanded.add(top.id);
  modelBoxChanged(tab);
  // the scale of the tab (tolerances, orthographic frustum) grows with it; the orthographic view keeps its zoom
  const diag = tab.box.getSize(new THREE.Vector3()).length() || 1;
  if (diag > tab.diag) { tab.ortho.zoom *= diag / tab.diag; tab.diag = diag; syncCameraAspect(tab); }
  tab.model.updateMatrixWorld(true);
  refreshParts(tab, added); // opacity (global and own), ghosting, caps, edges
  scheduleBvhBuild(tab);
  if (batch) batch.parts.push(...added);
  const sel = batch ? batch.parts.filter((p) => tab.parts.includes(p)) : added;
  if (active === tab) {
    // its origin (the file's 0, 0, 0) follows the cursor, half transparent, until a click puts it there
    startPlacing(tab, sel, before);
    renderTree(); updateStatus();
  } else { // in the background: it becomes that tab's selection, where its file put it
    const was = [...tab.selection];
    tab.selection = new Set(sel);
    for (const p of new Set([...was, ...sel])) applyPart(tab, p);
  }
  toast(active === tab ? `${label}: 부품 ${added.length}개 — 놓을 위치를 클릭하세요 (원점이 커서를 따라갑니다, Esc: 취소).`
    : `${label}: 부품 ${added.length}개를 추가했습니다.`);
  requestRender();
  return added;
}

/** parts just added follow the cursor with the origin of their file until a click puts them down */
function startPlacing(tab, parts, before) {
  endDrags();
  let pl = place.placing;
  if (!pl || pl.tab !== tab) { if (pl) commitPlacing(); pl = place.placing = { tab, parts: [], P: null, before }; }
  for (const p of parts) if (!pl.parts.includes(p)) { pl.parts.push(p); p.placing = true; ensureLocal(p); }
  selectParts([]);
  if (mode !== 'select') setMode('select');
  refreshParts(tab, pl.parts);
  movePlacing(pl.P || (lastCanvasPointer && placingPoint(lastCanvasPointer)) || tab.target.clone());
}
/** where the cursor puts the origin: a point of the model under it (snapped to vertices and edges), else the plane
 *  facing the view through the view's centre */
function placingPoint(e) {
  const tab = active;
  if (!tab) return null;
  const h = pick(e);
  if (h) return (h.cap ? h : snapHit({ ...h, point: h.point.clone() }, e, true)).point.clone();
  setRayFromEvent(e);
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(tab.camera.getWorldDirection(new THREE.Vector3()), tab.target);
  return raycaster.ray.intersectPlane(plane, new THREE.Vector3());
}
function movePlacing(P) {
  const pl = place.placing;
  if (!pl || !P) return;
  pl.P = P.clone();
  const T = new THREE.Matrix4().makeTranslation(P.x, P.y, P.z), moved = [];
  for (const p of pl.parts) {
    if (!pl.tab.parts.includes(p) || (p.T && p.T.equals(T))) continue;
    p.T = T.clone();
    placePart(p, T);
    moved.push(p);
  }
  if (moved.length) partsMoved(pl.tab, moved);
  requestRender();
}
/** put them down where they are: back to full opacity, selected and ready to move */
function commitPlacing() {
  const pl = place.placing;
  if (!pl) return;
  place.placing = null;
  const tab = pl.tab, parts = pl.parts.filter((p) => tab.parts.includes(p));
  for (const p of pl.parts) { p.placing = false; if (p.T && p.T.equals(_I4)) p.T = null; }
  if (tab.closed) return;
  refreshParts(tab, parts);
  if (active === tab) { selectParts(parts); if (mode !== 'move') setMode('move'); }
  syncPlaceUI();
  requestRender();
}
/** Esc: the parts are not added after all (the tab goes back to before the add; nothing to redo) */
function cancelPlacing() {
  const pl = place.placing;
  if (!pl) return;
  place.placing = null;
  for (const p of pl.parts) p.placing = false;
  const tab = pl.tab;
  if (tab.closed) return;
  if (pl.before) {
    const i = tab.undo ? tab.undo.lastIndexOf(pl.before) : -1;
    if (i >= 0) tab.undo.splice(i, 1);
    applyUndoState(tab, pl.before);
  }
  toast('부품 추가를 취소했습니다.');
}
let lastCanvasPointer = null;

// ---------------------------------------------------------------- undo / redo (Ctrl+Z, Ctrl+Shift+Z / Ctrl+Y): 10 steps per tab
// Undoable: placing parts (drags, rings, values, 원위치), adding parts, showing / hiding, color and opacity of parts,
// measurements added or deleted, robot joints. Not: the view, the selection, sections, the tool. Each step is the
// state before it; parts and measurements a state still refers to are kept (detached) until no state does.
const UNDO_MAX = 10;
function undoState(tab) {
  const R = tab.robot;
  return {
    parts: tab.parts.slice(),
    st: new Map(tab.parts.map((p) => [p, { T: p.T ? p.T.clone() : null, vis: p.visible, op: p.opacity, col: p.baseColor.clone(), rgb: p.rgb, vc: p.hasVertexColors }])),
    root: tab.rootNode ? { children: tab.rootNode.children.slice(), partList: tab.rootNode.partList.slice() } : null,
    measures: tab.measures.slice(),
    joints: R ? { free: R.free, v: R.joints.map((j) => j.value) } : null,
    // the exploded-view plan (not its time: playing and scrubbing are not undone)
    explode: tab.explode ? tab.explode.steps.map((s) => ({ ...s, parts: s.parts.slice(), dir: s.dir.slice(), vec: (s.vec || s.dir).slice() })) : [],
  };
}
function pushUndo(tab, st) {
  (tab.undo ||= []).push(st);
  if (tab.undo.length > UNDO_MAX) tab.undo.shift();
  tab.redo = [];
  collectUndo(tab);
}
/** the state before an action; key: repeated input of one control (a slider, a color) within 1.5 s is one step */
function record(tab, key = null) {
  if (!tab || tab.loading || tab.undoBusy) return;
  const now = performance.now();
  if (key && tab.undoKey === key && now - tab.undoAt < 1500) { tab.undoAt = now; return; }
  tab.undoKey = key; tab.undoAt = now;
  pushUndo(tab, undoState(tab));
}
function undo(tab) { stepUndo(tab, 'undo', 'redo', '되돌렸습니다', '되돌릴 작업이 없습니다.'); }
function redo(tab) { stepUndo(tab, 'redo', 'undo', '다시 실행했습니다', '다시 실행할 작업이 없습니다.'); }
function stepUndo(tab, from, to, done, none) {
  if (!tab || tab.loading) return;
  if (place.placing && place.placing.tab === tab) { cancelPlacing(); return; } // an add being placed: cancelled
  endDrags();
  if (planeDrag) return;
  const st = tab[from] && tab[from].pop();
  if (!st) { toast(none); return; }
  (tab[to] ||= []).push(undoState(tab));
  if (tab[to].length > UNDO_MAX) tab[to].shift();
  tab.undoKey = null;
  applyUndoState(tab, st);
  toast(`${done} (되돌리기 ${(tab.undo || []).length} · 다시 실행 ${(tab.redo || []).length})`);
}
function applyUndoState(tab, st) {
  tab.undoBusy = true;
  try {
    if (active === tab) cancelPending();
    const before = new Set(tab.parts), after = new Set(st.parts);
    for (const p of before) if (!after.has(p)) { p.mesh.removeFromParent(); tab.triCount -= p.triCount; (tab.retiredParts ||= new Set()).add(p); if (tab.hover === p) tab.hover = null; }
    for (const p of after) if (!before.has(p)) { tab.model.add(p.mesh); tab.triCount += p.triCount; tab.retiredParts && tab.retiredParts.delete(p); }
    tab.parts = st.parts.slice();
    if (st.root && tab.rootNode) { tab.rootNode.children = st.root.children.slice(); tab.rootNode.partList = st.root.partList.slice(); }
    const moved = [];
    for (const p of st.parts) {
      const t = st.st.get(p);
      if (!((!t.T && !p.T) || (t.T && p.T && t.T.equals(p.T)))) { ensureLocal(p); p.T = t.T ? t.T.clone() : null; placePart(p, p.T || _I4); moved.push(p); }
      p.visible = t.vis; p.opacity = t.op; p.baseColor.copy(t.col); p.rgb = t.rgb;
      if (p.hasVertexColors !== t.vc) { p.hasVertexColors = t.vc; p.material.vertexColors = t.vc; p.material.needsUpdate = true; }
    }
    if (st.joints && tab.robot) {
      tab.robot.free = st.joints.free;
      tab.robot.joints.forEach((j, i) => { j.value = st.joints.v[i]; });
      moved.push(...poseRobot(tab, true));
    }
    // the measurements as they were (those it had are kept for redo)
    const keep = new Set(st.measures);
    for (const m of tab.measures) if (!keep.has(m)) { m.group.removeFromParent(); (tab.retired ||= new Set()).add(m); }
    for (const m of st.measures) if (!tab.measures.includes(m)) { tab.measureGroup.add(m.group); tab.retired && tab.retired.delete(m); }
    tab.measures = st.measures.slice();
    for (const p of [...tab.selection]) if (!after.has(p)) tab.selection.delete(p);
    if (tab.entities && tab.entities.some((x) => !after.has(x.part))) setEntities(tab, tab.entities.filter((x) => after.has(x.part)));
    if (st.explode.length || (tab.explode && tab.explode.steps.length)) {
      const ex = exState(tab);
      ex.steps = st.explode.map((s) => ({ ...s, parts: s.parts.slice(), dir: s.dir.slice(), vec: (s.vec || s.dir).slice() }));
      ex.playing = 0;
      ex.rev = (ex.rev || 0) + 1; // (see explodePlanChanged)
    }
    if (moved.length) partsMoved(tab, moved); else modelBoxChanged(tab); // (applies the plan's pose again)
    if (tab.explode) applyExplode(tab);
    tab.edgeDirty = true;
    refreshParts(tab);
    place.key = ''; place.entered = null;
    if (active === tab) {
      renderTree(); updateStatus(); renderMeasureList(); updateProps(); syncPlaceUI(); renderExplodePanel();
      if (tab.robot) { renderJointPanel(); syncJointValues(); }
    }
  } finally { tab.undoBusy = false; }
  collectUndo(tab);
  requestRender();
}
/** parts and measurements no state refers to any more are disposed */
function collectUndo(tab) {
  const states = [...(tab.undo || []), ...(tab.redo || [])];
  if (tab.retired && tab.retired.size) {
    const live = new Set(tab.measures);
    for (const st of states) for (const m of st.measures) live.add(m);
    for (const m of [...tab.retired]) if (!live.has(m)) { disposeMeasure(m); tab.retired.delete(m); }
  }
  if (tab.retiredParts && tab.retiredParts.size) {
    const live = new Set(tab.parts);
    for (const st of states) for (const p of st.parts) live.add(p);
    for (const p of [...tab.retiredParts]) if (!live.has(p)) {
      disposeFaceCache(p); p.mesh.geometry.disposeBoundsTree?.(); p.mesh.geometry.dispose(); p.material.dispose(); tab.retiredParts.delete(p);
    }
  }
}

// ---------------------------------------------------------------- placing parts: move / rotate (drag, handles, values)
// The geometry stays in world coordinates (picking, snapping, sections, faces and DXF read it directly): a moved part
// keeps a copy of the geometry it was loaded with and is placed again from it (placePart) with its placement p.T, a
// rigid motion in world coordinates. URDF link parts are placed by their joints and are not moved here.
const movable = (p) => !p.link;
const _I4 = new THREE.Matrix4(), _pm = new THREE.Matrix4(), _pv = new THREE.Vector3(), _ONE = new THREE.Vector3(1, 1, 1);
const placeOf = (p) => p.T || _I4;
function ensureLocal(p) {
  if (p.local) return;
  const g = p.mesh.geometry, n = g.getAttribute('normal');
  p.local = { pos: g.getAttribute('position').array.slice(), nrm: n ? n.array.slice() : null, edges: p.edges.slice() };
  p.baseBox = p.box.clone(); // where it was loaded (the rotation center of the placement values)
}
/** world motion D on top of the parts' placements */
function moveParts(tab, list, D) {
  const moved = [];
  // every move is applied, however small (the panel then shows what the part has); whether picks and measurements
  // stay is decided by its geometry (placePart), so only exactly nothing is skipped
  if (D.equals(_I4)) return moved;
  for (const p of list) {
    if (!movable(p)) continue;
    ensureLocal(p);
    p.T = (p.T || new THREE.Matrix4()).premultiply(D);
    stampPoses(tab, p);
    placePart(p, p.T);
    moved.push(p);
  }
  if (moved.length) partsMoved(tab, moved);
  return moved;
}
/** the first movable part of list gets placement T; the others move with it (they keep their relative positions) */
function setPlacement(tab, list, T) {
  const ref = list.find(movable);
  if (!ref) return [];
  return moveParts(tab, list, T.clone().multiply(_pm.copy(placeOf(ref)).invert()));
}
/** back to where they were loaded */
function resetPlacement(tab, list) {
  const moved = [];
  for (const p of list) {
    if (!movable(p) || !p.T) continue;
    if (p.T.equals(_I4)) { p.T = null; continue; } // already where it was loaded: nothing moves (measurements stay)
    stampPoses(tab, p);
    p.T = null;
    placePart(p, _I4);
    moved.push(p);
  }
  if (moved.length) partsMoved(tab, moved);
  return moved;
}
/** placement T as the values of the panel: the rotation center c0 moved by x, y, z (mm), and the rotation about it
 *  as roll (X), pitch (Y), yaw (Z) in degrees about the fixed axes, applied in that order (as in URDF) */
function placementValues(T, c0) {
  const t = c0.clone().applyMatrix4(T).sub(c0);
  const e = new THREE.Euler().setFromRotationMatrix(T, 'ZYX');
  const d = THREE.MathUtils.radToDeg;
  return { x: t.x, y: t.y, z: t.z, roll: d(e.x), pitch: d(e.y), yaw: d(e.z) };
}
function placementMatrix(v, c0) {
  const r = THREE.MathUtils.degToRad;
  const Rm = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(r(v.roll), r(v.pitch), r(v.yaw), 'ZYX'));
  // x' = R (x - c0) + c0 + t
  return new THREE.Matrix4().makeTranslation(c0.x + v.x, c0.y + v.y, c0.z + v.z).multiply(Rm)
    .multiply(new THREE.Matrix4().makeTranslation(-c0.x, -c0.y, -c0.z));
}

// handles: a TransformControls gizmo on a stand-in object at the rotation center; its motion moves the parts
const gizmoScene = new THREE.Scene();
const gizmoTarget = new THREE.Object3D();
gizmoScene.add(gizmoTarget);
const tc = new TransformControls(new THREE.PerspectiveCamera(), canvas);
// TransformControls casts its own rays from its camera, and its free rotation turns by pointer motion / camera
// distance. In orthographic views it gets the view's camera moved along the view direction to two view heights in
// front of the handles: same direction, scale and projection; rays that meet the handles wherever the camera is; a
// rotation speed set by the view, not by where other parts are.
const gizmoCam = new THREE.OrthographicCamera();
function tcCamera(tab) {
  const cam = tab.camera;
  if (!cam.isOrthographicCamera) return cam;
  gizmoCam.copy(cam, false); // not its children (the headlight): a copy per call would pile them up
  const dir = cam.getWorldDirection(new THREE.Vector3());
  const viewH = (cam.top - cam.bottom) / cam.zoom;
  const s = gizmoTarget.position.clone().sub(cam.position).dot(dir) - 2 * viewH;
  gizmoCam.position.addScaledVector(dir, s);
  gizmoCam.updateMatrixWorld(true);
  return gizmoCam;
}
/** TransformControls for this tab's view: its camera, and its drag plane (100 m as built) scaled to the view and to the
 *  size of the coordinates, so that arrows and the free ring of handles far out or seen 1 km wide meet it (a press it
 *  misses would keep the start of the previous drag) */
function aimTc(tab) {
  tc.camera = tcCamera(tab);
  const cam = tab.camera;
  const view = cam.isOrthographicCamera ? (cam.top - cam.bottom) / cam.zoom : cam.position.distanceTo(gizmoTarget.position);
  const k = Math.max(1, (view + gizmoTarget.position.length()) * 100 / 1e5);
  if (tc._plane.scale.x !== k) { tc._plane.scale.setScalar(k); tc._plane.updateMatrixWorld(true); }
}
tc.setSpace('world');
tc.enabled = false;
gizmoScene.add(tc.getHelper());
const place = { tab: null, key: '', c0: new THREE.Vector3(), list: [], mode: 'translate', raf: 0, dirty: new Set(), full: null, entered: null, moved: false, selKey: '', selTab: null, gesture: null };
let gizmoGrab = false; // the pointer went down on a handle: no click, no view rotation
tc.addEventListener('change', () => requestRender());
tc.addEventListener('objectChange', () => {
  place.moved = true;
  if (ring) gizmoTarget.quaternion.setFromAxisAngle(ring.axis, ring.qa ?? ring.angle).multiply(ring.q0);
  if (!place.raf) place.raf = requestAnimationFrame(() => { place.raf = 0; flushGizmo(); });
});
let ring = null, gizmoPointer = null;
/** pointer -> vector from the ring center in the ring's plane (null: no hit) */
function ringVector(e, r) {
  setRayFromEvent(e, tcCamera(active)); // from in front of the handles (the view camera is placed by the content)
  const q = raycaster.ray.intersectPlane(r.plane, new THREE.Vector3());
  return q ? q.sub(r.c) : null;
}
/** a ring seen at least this face-on (|axis · view|) turns by where the pointer's ray meets its plane - exact at any tilt
 *  for a pointer on the drawn ring, and nothing to remember; only nearly in its plane, the drawn line is followed */
const RING_FACE = 0.05;
function startRing(e) {
  ring = null;
  if (tc.mode !== 'rotate' || !['X', 'Y', 'Z'].includes(tc.axis)) return;
  const axis = new THREE.Vector3(tc.axis === 'X' ? 1 : 0, tc.axis === 'Y' ? 1 : 0, tc.axis === 'Z' ? 1 : 0);
  const r = { axis, c: gizmoTarget.position.clone(), q0: gizmoTarget.quaternion.clone(), angle: 0, prev: null, r0: 0, inside: false };
  r.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(axis, r.c);
  // how the ring is seen: along the view (orthographic), from the eye to its centre (perspective)
  const cam = active.camera;
  const view = cam.isOrthographicCamera ? cam.getWorldDirection(new THREE.Vector3()) : r.c.clone().sub(cam.position).normalize();
  if (Math.abs(axis.dot(view)) >= RING_FACE) { // around: the angle of the pointer about the center, in the ring's plane
    r.prev = ringVector(e, r);
    if (!r.prev || r.prev.lengthSq() === 0) return;
    r.r0 = r.prev.length();
    // the angle is that of the pointer from where it was pressed (+ whole turns, - jumps skipped through the centre):
    // back on the pressed pixel it is exactly where it was
    Object.assign(r, { v0: r.prev.clone(), raw: 0, turns: 0, skip: 0, px0: [e.clientX, e.clientY], cam0: ringCamKey(active.camera), rad: ringRadius() });
    ring = r;
    return;
  }
  // nearly edge-on: the grabbed point of the ring, and the screen direction in which it turns forward
  setRayFromEvent(e, tcCamera(active));
  const hit = raycaster.intersectObject(tc._gizmo.picker.rotate, true).find((h) => h.object.name === tc.axis);
  if (!hit) return;
  const g = hit.point.clone().sub(r.c);
  g.addScaledVector(axis, -g.dot(axis));
  if (!(g.length() > 0)) return;
  // the drawn ring (radius 0.5 of the handle's scale), not the wider invisible picker the ray hit
  const R = ringRadius();
  if (R) g.setLength(R);
  Object.assign(r, { linear: true, g, at: 0 }); // the pointer follows the visible ring line
  // angles count from where the press is on that line: a press without motion turns nothing
  r.at = nearestRingAngle(r, e, 0);
  r.base = r.at;
  r.seen = new Map([[`${e.clientX},${e.clientY}`, r.at]]); // angle per pixel visited
  r.camKey = ringCamKey(active.camera);
  ring = r;
}
/** world radius of the drawn ring of the grabbed axis (0.5 of its handle's scale); 0: none */
function ringRadius() {
  const handle = tc._gizmo.picker.rotate.children.find((o) => o.name === tc.axis);
  return handle ? handle.getWorldScale(new THREE.Vector3()).x * 0.5 : 0;
}
/** what the screen positions depend on: the camera's pose and projection, but not its clip range (depth only) */
function ringCamKey(cam) {
  const p = cam.projectionMatrix.elements;
  return cam.matrixWorld.elements.join(',') + '|' + p.filter((_, i) => i !== 10 && i !== 14).join(',');
}
/** the angle (searched around `from`) whose point of the drawn ring is nearest to the pointer on the screen */
function nearestRingAngle(r, e, from) {
  const cr = canvas.getBoundingClientRect();
  const px = e.clientX - cr.left, py = e.clientY - cr.top;
  const rot = new THREE.Quaternion(), q = new THREE.Vector3();
  const d2 = (a) => {
    q.copy(r.g).applyQuaternion(rot.setFromAxisAngle(r.axis, a)).add(r.c).project(active.camera);
    return ((q.x + 1) / 2 * cr.width - px) ** 2 + ((1 - q.y) / 2 * cr.height - py) ** 2;
  };
  let at = from;
  // ±0.3 rad around it (nearer to it wins ties); a fast pointer: search on from the edge reached
  for (let it = 0; it < 12; it++) {
    let best = at, bestD = Infinity, bestK = 0;
    for (let k = -60; k <= 60; k++) {
      const a = at + k * 0.005;
      q.copy(r.g).applyQuaternion(rot.setFromAxisAngle(r.axis, a)).add(r.c).project(active.camera);
      const sx = (q.x + 1) / 2 * cr.width, sy = (1 - q.y) / 2 * cr.height;
      const dd = (sx - px) ** 2 + (sy - py) ** 2 + Math.abs(k) * 1e-6;
      if (dd < bestD) { bestD = dd; best = a; bestK = k; }
    }
    at = best;
    if (Math.abs(bestK) < 60) break;
  }
  // stuck on the far side of a thin ellipse (the pointer came back beside the way it went): more than 4 px from the
  // pointer while another point of the ring is far nearer - it goes there
  const here = d2(at);
  if (here > 16) {
    let g = at, gd = here;
    for (let a = at - Math.PI; a < at + Math.PI; a += 0.005) { const dd = d2(a); if (dd < gd) { gd = dd; g = a; } }
    if (gd < here / 4) at = g;
  }
  return at;
}
function stepRing(e) {
  turnRing(e);
  // the turn catches on whole 5 degree steps within 0.5 degree (like a magnet)
  const deg = ring.angle * 180 / Math.PI, s5 = Math.round(deg / 5) * 5;
  if (Math.abs(deg - s5) <= 0.5) {
    const d = s5 * Math.PI / 180 - ring.angle, qa = ring.qa ?? ring.angle;
    ring.angle += d; ring.qa = qa + d;
  }
  showRingAngle(e, ring.angle * 180 / Math.PI, Math.abs(deg - s5) <= 0.5);
  // applied here too: TransformControls only reports a change where its own (finite) drag plane is hit
  gizmoTarget.quaternion.setFromAxisAngle(ring.axis, ring.qa ?? ring.angle).multiply(ring.q0);
  place.moved = true;
  if (!place.raf) place.raf = requestAnimationFrame(() => { place.raf = 0; flushGizmo(); });
  requestRender();
}
function turnRing(e) {
  if (ring.linear) { // the visible (thin) ellipse: follow the pointer along it from the current angle
    // a thin ellipse folds back on itself (at a fold a pixel lies on both sides): a pixel this drag has been on gives
    // the angle it had there - back along the same way (or a pixel of jitter) ends where it was
    // the visited pixels belong to the view they were seen in (a named view, a zoom: their angles no longer hold)
    const ck = ringCamKey(active.camera);
    if (ck !== ring.camKey) { ring.seen.clear(); ring.camKey = ck; }
    const R = ringRadius();
    if (R) ring.g.setLength(R); // the drawn ring now (Fit, a zoom: its world size changes)
    const key = `${e.clientX},${e.clientY}`, seen = ring.seen.get(key);
    ring.at = seen !== undefined ? seen : nearestRingAngle(ring, e, ring.at);
    ring.seen.set(key, ring.at);
    ring.angle = ring.qa = ring.at - ring.base;
    return;
  }
  const cur = ringVector(e, ring);
  if (!cur) return;
  // near the center the direction means nothing: a pointer that went through it (in one step or several) does
  // not turn the part half a turn
  // the ring as drawn now (Fit, zoom): the dead zone, and the last sample taken at the old size scaled with it
  const R = ringRadius();
  if (R && ring.rad && R !== ring.rad) { ring.prev.multiplyScalar(R / ring.rad); ring.rad = R; }
  const p = ring.prev, lim = (R || ring.r0) * 0.15;
  if (cur.length() < lim) { ring.inside = true; return; }
  const seg = _v3.copy(cur).sub(p), tt = Math.max(0, Math.min(1, -p.dot(seg) / Math.max(seg.lengthSq(), 1e-300)));
  const passed = ring.inside || _v1.copy(p).addScaledVector(seg, tt).length() < lim;
  const d = Math.atan2(ring.axis.dot(_v2.crossVectors(p, cur)), p.dot(cur)); // signed step
  // from the press, (-pi, pi]; on the pressed pixel itself exactly 0 (the ray's origin moves with the clip range)
  const atPress = e.clientX === ring.px0[0] && e.clientY === ring.px0[1] && ringCamKey(active.camera) === ring.cam0; // same pixel, same view
  const raw = atPress ? 0 : Math.atan2(ring.axis.dot(_v2.crossVectors(ring.v0, cur)), ring.v0.dot(cur));
  const dr = raw - ring.raw;
  if (!passed || Math.abs(d) < Math.PI / 2) ring.turns += Math.round((d - dr) / (2 * Math.PI)); // across +-pi: a turn
  else ring.skip += dr; // through the centre: a half turn that does not count
  ring.raw = raw;
  ring.angle = raw + 2 * Math.PI * ring.turns - ring.skip;
  ring.qa = raw - ring.skip; // the same orientation without the whole turns (their rounding, about a far pivot)
  ring.inside = false;
  ring.prev = cur;
}
/** the angle turned so far, next to the pointer (bold on a 5 degree step) */
function showRingAngle(e, deg, onStep) {
  const el = $('ringAngle'), r = viewportEl.getBoundingClientRect();
  if (!e) { el.classList.add('hidden'); return; }
  el.textContent = `${deg >= 0 ? '+' : ''}${fmt(deg, 1)}°`;
  el.classList.toggle('snap', !!onStep);
  el.style.left = `${e.clientX - r.left + 16}px`; el.style.top = `${e.clientY - r.top + 12}px`;
  el.classList.remove('hidden');
}
/** a closed tab: nothing of the placement state may keep it (or its geometry) */
function forgetPlacement(tab) {
  if (place.placing && place.placing.tab === tab) { for (const p of place.placing.parts) p.placing = false; place.placing = null; }
  if (place.tab === tab) { endGizmoDrag(); place.tab = null; place.list = []; place.key = ''; place.dirty.clear(); }
  if (place.entered && place.entered.tab === tab) place.entered = null;
  if (place.selTab === tab) { place.selTab = null; place.selKey = ''; }
  if (place.gesture && place.gesture.tab === tab) place.gesture = null;
  if (bodyDrag && bodyDrag.tab === tab) endBodyDrag(null, true);
}
/** a handle drag that is cut short (another tab, another mode, Esc) ends as if released */
function endGizmoDrag() {
  if (gizmoGrab) { gizmoGrab = false; down = null; clearTimeout(longPressTimer); }
  if (gizmoPointer !== null) { try { canvas.releasePointerCapture(gizmoPointer); } catch { /* released */ } gizmoPointer = null; }
  canvas.removeEventListener('pointermove', tc._onPointerMove);
  if (tc.dragging) tc.pointerUp({ x: 0, y: 0, button: 0 }); // dragging-changed: flush, orbit back
  else if (active) controls.enabled = !active.loading;
}
/** a drag of parts begins / ends: their measurements stay unless the parts end up somewhere else */
/** during a gesture: every part placed from where it was when the gesture began, by the whole motion D since then
 *  (no per-frame increments: they would add up rounding, and a group's parts would drift apart) */
function moveGesture(tab, D) {
  const g = place.gesture, moved = [];
  for (const [p, T0] of g.start) {
    if (!movable(p)) continue;
    // every part of the gesture belongs to its decision, also one whose placement this step rounds to no change
    g.moved.add(p);
    const T = D.clone().multiply(T0 || _I4);
    { const e = (T0 || _I4).elements; g.peak = Math.max(g.peak || 0, Math.abs(e[12]) + Math.abs(e[13]) + Math.abs(e[14])); }
    if (p.T && p.T.equals(T)) continue;
    ensureLocal(p);
    stampPoses(tab, p);
    p.T = T;
    placePart(p, T);
    moved.push(p);
  }
  g.D = D.clone();
  if (moved.length) partsMoved(tab, moved);
}
const gestureOn = (tab) => !!place.gesture && place.gesture.tab === tab;
function beginGesture(tab, list) {
  place.gesture = { tab, undoSnap: undoState(tab), start: new Map(list.map((p) => [p, p.T ? p.T.clone() : null])),  moved: new Set() };
}
function endGesture() {
  const g = place.gesture;
  if (!g || g.tab.closed) { place.gesture = null; return; }
  // A part back where it started up to the rounding of the moves (a move and its way back leave last digits, and
  // far out those can tip its float32 vertices over) is put back exactly: the same geometry, its measurements hold.
  // Anything more is a move: its measurements go. The parts of a gesture move rigidly together (each placed by the
  // gesture's whole motion D from its start): all of them are back (D is the identity up to rounding), or all moved.
  // The rounding scale counts the largest numbers the placements went through (g.peak), the pivot and the model.
  const parts = [...g.moved];
  // the size of the smallest part moved (not the model's, nor the selection's: those may span far apart)
  let size = Infinity;
  for (const p of parts) if (!p.box.isEmpty()) size = Math.min(size, p.box.getSize(new THREE.Vector3()).length());
  if (!(size < Infinity)) size = g.tab.diag;
  let scale = size + place.c0.length() + (g.peak || 0);
  for (const p of parts) {
    const x = (p.T || _I4).elements, y = (g.start.get(p) || _I4).elements;
    let sp = size + place.c0.length();
    for (const i of [12, 13, 14]) sp += Math.max(Math.abs(x[i]), Math.abs(y[i]));
    scale = Math.max(scale, sp);
  }
  const ttol = size * 1e-12 + scale * 2e-15;
  const idLike = (M) => M.elements.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) <= (i >= 12 ? ttol : 1e-12));
  const near = (p) => { const x = (p.T || _I4).elements, y = (g.start.get(p) || _I4).elements; return x.every((v, i) => Math.abs(v - y[i]) <= (i >= 12 ? ttol : 1e-12)); };
  const allBack = g.D ? idLike(g.D) : parts.every(near);
  const real = new Set(allBack ? [] : parts), back = [];
  // back: also a part loaded unplaced (null) that came back as an exact identity (Reset would think it moved)
  if (allBack) for (const p of parts) { const b = g.start.get(p); if (!b !== !p.T || (b && !b.equals(p.T))) back.push(p); }
  for (const p of back) { const b = g.start.get(p); stampPoses(g.tab, p); p.T = b ? b.clone() : null; placePart(p, p.T || _I4); }
  if (back.length) partsMoved(g.tab, back); // still in the gesture: nothing is dropped for these
  place.gesture = null;
  // moved: picks and measurements go that their parts moved away from (each by the pose it was made on)
  if (real.size && !g.tab.undoBusy) { pushUndo(g.tab, g.undoSnap); g.tab.undoKey = null; } // one undo step
  dropStale(g.tab, real);
}
tc.addEventListener('dragging-changed', (ev) => {
  if (ev.value) { place.moved = false; if (place.tab && place.list.length) beginGesture(place.tab, place.list); return; }
  ring = null;
  showRingAngle(null);
  if (place.moved) flushGizmo(); // a click on a handle moves nothing (and keeps the measurements)
  dragPtr = null;
  endGesture();
  place.moved = false;
  controls.enabled = !!active && !active.loading;
  syncPlaceUI();
});
/** the stand-in object's pose -> placement of the selection */
function flushGizmo() {
  if (place.raf) { cancelAnimationFrame(place.raf); place.raf = 0; }
  const tab = place.tab;
  if (!tab || tab.closed || !place.list.length) return;
  const c0 = place.c0;
  const T = new THREE.Matrix4().compose(gizmoTarget.position, gizmoTarget.quaternion, _ONE).multiply(_pm.makeTranslation(-c0.x, -c0.y, -c0.z));
  const ref = place.list.find(movable);
  if (ref && gestureOn(tab) && place.gesture.start.has(ref)) moveGesture(tab, T.clone().multiply(_pm.copy(place.gesture.start.get(ref) || _I4).invert()));
  else setPlacement(tab, place.list, T);
  if (dragPtr) cursorQueued = dragPtr;
}
const placeInputs = [...document.querySelectorAll('#placeBody input[data-k]')];
/** placement panel and handles follow the mode, the tab and the selection */
function syncPlaceUI() {
  if (!placeReady) return; // called while the module is still starting
  const tab = active;
  $('btnAddPart').disabled = $('btnAddPart2').disabled = !tab || tab.loading || exploded(tab);
  const on = mode === 'move' && !!tab && !tab.loading && !exploded(tab);
  const shown = (p) => p.visible && p.mesh.visible; // hidden or fully transparent parts get no handles
  const list = on ? [...tab.selection].filter((p) => movable(p) && shown(p)) : [];
  // a part pressed (not yet dragged) that is hidden meanwhile: the press is over
  if (bodyDrag && !bodyDrag.selecting && !shown(bodyDrag.part)) { endBodyDrag(null, true); return; }
  const key = list.map((p) => p.id).join(',');
  const fresh = key !== place.key || tab !== place.tab;
  if (tc.dragging && (fresh || !on)) { endGizmoDrag(); return; } // ends the drag on its own parts, then syncs again
  const selKey = tab ? [...tab.selection].map((p) => p.id).join(',') : '';
  const selChanged = selKey !== place.selKey || tab !== place.selTab;
  place.selKey = selKey; place.selTab = tab;
  if (bodyDrag && !bodyDrag.selecting && (fresh || selChanged || !on)) { endBodyDrag(null, true); return; }
  if (fresh) {
    place.key = key; place.tab = tab;
    place.dirty.clear();
    // the pivot: centre of the parts as they are now, expressed where the first part was loaded (the values are
    // relative to that); for one part it is the centre of its loaded box
    const b = new THREE.Box3(), inv = list.length ? placeOf(list[0]).clone().invert() : null, m = new THREE.Matrix4();
    for (const p of list) b.union((p.baseBox || p.box).clone().applyMatrix4(m.copy(inv).multiply(placeOf(p))));
    if (!b.isEmpty()) b.getCenter(place.c0);
  }
  place.list = list;
  const panel = $('placePanel');
  // phones: one sheet at the top (the section or joint sheet, when opened, wins)
  const other = COMPACT.matches && (!$('sectionPanel').classList.contains('hidden') || !$('jointPanel').classList.contains('hidden'));
  panel.classList.toggle('hidden', !on || other);
  $('placeTitle').textContent = list.length === 1 ? `배치 · ${list[0].name}` : list.length ? `배치 · 부품 ${list.length}개` : '배치';
  for (const i of placeInputs) i.disabled = !list.length;
  $('btnPlaceReset').disabled = !list.some((p) => p.T);
  $('btnPlaceMove').classList.toggle('on', place.mode === 'translate');
  $('btnPlaceRot').classList.toggle('on', place.mode === 'rotate');
  $('placeHint').textContent = !on ? '' : list.length
    ? '부품을 끌거나 화살표·고리 핸들을 잡아 옮기세요. 값은 처음 위치 기준입니다 (회전: 선택 중심, X→Y→Z 고정축).'
    : [...tab.selection].some((p) => movable(p)) ? '숨겼거나 투명도 0%인 부품은 옮길 수 없습니다. 표시한 뒤 옮기세요.'
    : tab.selection.size ? 'URDF 링크 부품은 관절 패널로 움직입니다.'
      : '옮길 부품을 클릭하세요 (Ctrl+클릭: 여러 개, 트리에서 조립품을 고르면 통째로).';
  if (list.length) {
    // the values last entered for this placement are shown as entered (roll/pitch/yaw have several spellings)
    const T = placeOf(list[0]), ent = place.entered;
    const v = ent && ent.tab === tab && ent.key === key && ent.c0.equals(place.c0) && ent.T.equals(T) ? ent.v : placementValues(T, place.c0);
    place.full = v;
    for (const i of placeInputs) if (!place.dirty.has(i.dataset.k)) i.value = fmt(v[i.dataset.k], 3);
  } else { place.dirty.clear(); for (const i of placeInputs) i.value = ''; }
  if (on && list.length) {
    if (!tc.dragging) {
      gizmoTarget.position.copy(place.c0).applyMatrix4(placeOf(list[0]));
      gizmoTarget.quaternion.setFromRotationMatrix(placeOf(list[0]));
      gizmoTarget.updateMatrixWorld(true);
    }
    tc.setMode(place.mode);
    if (tc.object !== gizmoTarget) tc.attach(gizmoTarget);
    tc.enabled = !place.tcOff;
  } else if (tc.object) { tc.detach(); tc.enabled = false; }
  requestRender();
}
function endDrags() { if (tc.dragging || gizmoGrab) endGizmoDrag(); if (bodyDrag) endBodyDrag(null, true); }
function applyPlaceInputs() {
  endDrags(); // the drag's last pose first; the typed values then win
  const tab = active;
  if (!tab || !place.list.length || !place.full) return;
  // a field that still shows what was displayed keeps its full-precision value
  const v = { ...place.full };
  let changed = false, turned = false;
  for (const i of placeInputs) {
    const k = i.dataset.k;
    if (!place.dirty.has(k)) continue;
    const n = parseFloat(i.value);
    if (!Number.isFinite(n) || n === v[k]) continue; // invalid text: the field shows the value again
    v[k] = n; changed = true;
    if (k === 'roll' || k === 'pitch' || k === 'yaw') turned = true;
  }
  place.dirty.clear();
  if (!changed) { syncPlaceUI(); return; }
  record(tab);
  const ref = place.list[0], cur = placeOf(ref);
  // only X / Y / Z changed: the orientation stays exactly as it is
  const T = turned ? placementMatrix(v, place.c0)
    : new THREE.Matrix4().makeTranslation(v.x - place.full.x, v.y - place.full.y, v.z - place.full.z).multiply(cur);
  setPlacement(tab, place.list, T);
  place.entered = { tab, key: place.key, c0: place.c0.clone(), T: placeOf(ref).clone(), v };
  syncPlaceUI();
}
$('placeBody').addEventListener('input', (e) => { if (e.target.matches('input[data-k]')) place.dirty.add(e.target.dataset.k); });
$('placeBody').addEventListener('change', (e) => { if (e.target.matches('input[data-k]')) applyPlaceInputs(); });
$('placeBody').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input[data-k]')) { applyPlaceInputs(); e.target.select(); } });
$('btnPlaceMove').onclick = () => { place.mode = 'translate'; syncPlaceUI(); };
$('btnPlaceRot').onclick = () => { place.mode = 'rotate'; syncPlaceUI(); };
$('btnPlaceReset').onclick = () => {
  endDrags();
  if (!active) return;
  if (place.list.some((p) => p.T)) record(active);
  resetPlacement(active, place.list);
  place.key = ''; // the parts of a group may now lie differently from each other: the pivot is derived again
  syncPlaceUI();
};

// dragging a part (move mode): it follows the pointer in the plane facing the view through the grabbed point
let bodyDrag = null;
// while a part or a handle is dragged, other pointers (a second finger) reach neither the drag nor the view
const swallowed = new Set();
for (const t of ['pointerup', 'pointercancel']) window.addEventListener(t, (e) => {
  if (e.pointerType !== 'touch') return;
  touchIds.delete(e.pointerId);
  if (!touchIds.size && place.tcOff) { place.tcOff = false; syncPlaceUI(); } // all fingers up: handles back
}, true);
const swallow = (e) => { if (swallowed.has(e.pointerId)) { e.stopPropagation(); if (e.type !== 'pointermove') swallowed.delete(e.pointerId); } };
for (const t of ['pointermove', 'pointerup', 'pointercancel']) viewportEl.addEventListener(t, swallow, { capture: true });
viewportEl.addEventListener('pointermove', (e) => { if (ring && e.pointerId === gizmoPointer) stepRing(e); }, { capture: true });
let dragPtr = null; // the last pointer event of a part / handle drag: picked again after every placement step
for (const t of ['pointermove', 'pointerup']) viewportEl.addEventListener(t, (e) => {
  if ((bodyDrag && e.pointerId === bodyDrag.id) || (gizmoGrab && e.pointerId === gizmoPointer)) { cursorQueued = dragPtr = e; }
}, { capture: true });
viewportEl.addEventListener('pointerdown', (e) => {
  if ((bodyDrag && e.pointerId !== bodyDrag.id) || (gizmoGrab && e.pointerId !== gizmoPointer)) {
    swallowed.add(e.pointerId); e.stopPropagation(); e.preventDefault();
    if (bodyDrag) clearTimeout(bodyDrag.lp); // two fingers are no long press
    clearTimeout(longPressTimer);
    return;
  }
  const tab = active;
  if (mode !== 'move' || e.target !== canvas || !tab || tab.loading || planeDrag || place.placing) return;
  if (e.pointerType === 'touch' && touchIds.size && tc.enabled) { // a second finger: two-finger view, handles off
    tc.enabled = false; place.tcOff = true;
    return;
  }
  if (tc.object && tc.enabled) { // on a handle: the gizmo takes it, the view must not rotate
    aimTc(tab);
    tc.pointerHover(tc._getPointer(e));
    if (tc.axis !== null && e.button === 0) {
      gizmoGrab = true; gizmoPointer = e.pointerId; controls.enabled = false; camAnim = null;
      startRing(e);
      return;
    }
  }
  if (e.button !== 0 || e.shiftKey || e.altKey || (e.pointerType === 'touch' && touchIds.size)) return;
  const hit = pick(e);
  if (!hit || !hit.part || !movable(hit.part)) return;
  e.stopPropagation(); // OrbitControls (on the canvas) must not start rotating
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  const d = bodyDrag = { tab, id: e.pointerId, part: hit.part, x: e.clientX, y: e.clientY, add: e.ctrlKey || e.metaKey, touch: e.pointerType === 'touch',
    started: false, plane: new THREE.Plane().setFromNormalAndCoplanarPoint(tab.camera.getWorldDirection(new THREE.Vector3()), hit.point),
    last: hit.point.clone(), next: null, raf: 0, lp: 0 };
  camAnim = null;
  // a finger held still opens the menu, as everywhere else
  if (d.touch) d.lp = setTimeout(() => {
    if (bodyDrag !== d || d.started) return;
    endBodyDrag(null, true);
    ctxPress = d.id;
    onRightClick({ clientX: d.x, clientY: d.y });
  }, LONG_PRESS_MS);
}, { capture: true });
function dragBodyTo(e) {
  const d = bodyDrag;
  if (active !== d.tab || videoJob) return;
  if (!d.started) {
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) <= (d.touch ? TOUCH_SLOP : 4)) return;
    d.started = true;
    clearTimeout(d.lp);
    // a part outside the selection becomes the selection (Ctrl: is added to it) and is moved
    d.selecting = true; // its own selection change does not end it
    try {
      if (!d.tab.selection.has(d.part)) selectParts([d.part], d.add);
      syncPlaceUI();
    } finally { d.selecting = false; }
    d.list = place.list.slice(); // what moves: the selection when the drag began
    beginGesture(d.tab, d.list);
  }
  setRayFromEvent(e);
  const q = raycaster.ray.intersectPlane(d.plane, new THREE.Vector3());
  if (!q) return;
  d.next = q;
  if (!d.raf) d.raf = requestAnimationFrame(() => { d.raf = 0; stepBodyDrag(d); });
}
function stepBodyDrag(d) {
  if (!d.next || active !== d.tab) return;
  if (!d.origin) d.origin = d.last.clone(); // where the part was grabbed
  _pv.copy(d.next).sub(d.last);
  d.last.copy(d.next);
  d.next = null;
  if (_pv.lengthSq() === 0 || !d.list) return;
  if (gestureOn(d.tab)) { _pv.copy(d.last).sub(d.origin); moveGesture(d.tab, _pm.makeTranslation(_pv.x, _pv.y, _pv.z)); }
  else moveParts(d.tab, d.list, _pm.makeTranslation(_pv.x, _pv.y, _pv.z));
  if (dragPtr) cursorQueued = dragPtr; // the part moved under a pointer that may stay still
}
function endBodyDrag(e, cancelled = false) {
  const d = bodyDrag;
  if (!d || (e && e.pointerId !== d.id)) return false;
  try { canvas.releasePointerCapture(d.id); } catch { /* already released */ }
  bodyDrag = null;
  clearTimeout(d.lp);
  if (d.raf) { cancelAnimationFrame(d.raf); d.raf = 0; }
  if (d.started) { stepBodyDrag(d); endGesture(); }
  else if (!cancelled && active === d.tab) pickPart(d.tab, d.part, d.add); // a click
  dragPtr = null;
  syncPlaceUI();
  return true;
}
placeReady = true;

// ---------------------------------------------------------------- exploded view (분해도)
// A plan (tab.explode.steps, see explode.js) moves rigid groups of parts in straight lines over time. Its pose is
// shown by object matrices only - each part's mesh and the merged CAD edges of the parts that move together. The
// geometry, the placements (p.T), the parts' boxes and BVHs stay as assembled, so the plan never changes the model.
// Everything that reads the geometry itself (measuring, faces / edges / points, sections, placing and adding parts)
// is off while the model is exploded (any part away from its place): ⏮ puts it back together.
// (declarations that code above may reach while the module starts: functions and var, no temporal dead zone)
var EX = window.Explode; // eslint-disable-line no-var
function exState(tab) { return tab.explode || (tab.explode = { steps: [], t: 0, playing: 0, lastNow: 0, exploded: false, offs: new Map(), so: [], box: new THREE.Box3() }); }
function exploded(tab) { return !!(tab && tab.explode && tab.explode.exploded); }
/** the box of what is drawn: as assembled, or where the parts are while exploded */
function modelBox(tab) { return exploded(tab) ? tab.explode.box : tab.box; }
var _exV = new THREE.Vector3(), _exB = new THREE.Box3(); // eslint-disable-line no-var
/** a part's box where it is drawn now */
function shownBox(tab, p, out = _exB) {
  const o = exploded(tab) && tab.explode.offs.get(p);
  return o ? out.copy(p.box).translate(_exV.set(o[0], o[1], o[2])) : out.copy(p.box);
}
/** why the model cannot be exploded now ('' when it can) */
function explodeBlock(tab) {
  if (!tab || tab.loading) return '아직 불러오는 중입니다.';
  if (tab.clipPlanes.length) return '단면 보기를 끈 뒤 분해도를 펼칠 수 있습니다.';
  return '';
}
/** while exploded: tools that read the geometry say so and do nothing (true = blocked) */
function explodeLocked(tab = active, what = '이 기능') {
  if (!exploded(tab)) return false;
  toast(`분해된 동안에는 ${what}을(를) 쓸 수 없습니다. 분해도 패널의 ⏮(조립 상태)로 되돌린 뒤 사용하세요.`);
  return true;
}
/** the pose of the plan at tab.explode.t -> mesh and edge matrices, the drawn box, the locked state */
function applyExplode(tab) {
  const ex = exState(tab);
  const total = EX.duration(ex.steps);
  ex.t = Math.min(Math.max(ex.t, 0), total);
  let offs = EX.offsets(ex.steps, ex.t), any = false;
  for (const p of tab.parts) { const o = offs.get(p); if (o && (o[0] || o[1] || o[2])) { any = true; break; } }
  if (any && !ex.exploded) {
    const why = explodeBlock(tab);
    if (why) { // a section is on (or the tab is loading): stays assembled
      ex.t = 0; ex.playing = 0; offs = EX.offsets(ex.steps, 0); any = false;
      if (active === tab) toast(why, true);
    } else if (placeReady) {
      if (place.placing && place.placing.tab === tab) commitPlacing();
      if (place.tab === tab || active === tab) endDrags();
    }
  }
  ex.offs = offs;
  ex.so = EX.stepOffsets(ex.steps, ex.t);
  ex.box.makeEmpty();
  for (const p of tab.parts) {
    const o = offs.get(p), m = p.mesh.matrix;
    if (o && (o[0] || o[1] || o[2])) { m.makeTranslation(o[0], o[1], o[2]); ex.box.union(_exB.copy(p.box).translate(_exV.set(o[0], o[1], o[2]))); }
    else { m.identity(); ex.box.union(p.box); }
    p.mesh.matrixWorldNeedsUpdate = true;
  }
  tab.model.updateMatrixWorld(); // picking right away (before the next frame) sees the new pose
  explodeEdgeMatrices(tab);
  const was = ex.exploded;
  ex.exploded = any;
  if (any !== was) explodedChanged(tab);
  if (active === tab) syncExplodeTime();
  requestRender();
}
/** the merged CAD edges of the parts that move together follow them (see rebuildEdges) */
function explodeEdgeMatrices(tab) {
  const so = tab.explode ? tab.explode.so : [];
  for (const e of tab.edgeObjs) {
    const ss = e.userData.exSteps;
    if (!ss || !so.length) e.matrix.identity();
    else {
      let x = 0, y = 0, z = 0;
      for (const i of ss) { const d = so[i]; if (d) { x += d[0]; y += d[1]; z += d[2]; } }
      e.matrix.makeTranslation(x, y, z);
    }
    e.matrixWorldNeedsUpdate = true;
    e.updateMatrixWorld(); // now, not at the next frame (in the scene itself: its world matrix is its own)
  }
}
/** entering / leaving the exploded state: what is drawn where the parts are assembled goes / comes back */
function explodedChanged(tab) {
  if (tab.explode.exploded) {
    if (active === tab) { cancelPending(); if (mode !== 'select') setMode('select'); }
    if (tab.entities && tab.entities.length) setEntities(tab, []);
    if (tab.entHoverGroup) setEntityHover(tab, null);
  }
  refreshParts(tab); // measurements are hidden while exploded (refreshParts), edges rebuilt
  if (active === tab) { syncPlaceUI(); renderExplodePanel(); }
}
/** go to time t of the plan (clamped). false when the model may not be exploded now (the reason is shown) */
function setExplodeTime(tab, t) {
  const ex = exState(tab);
  if (!Number.isFinite(t)) return false;
  ex.t = t;
  applyExplode(tab);
  return !(t > 0 && ex.t === 0 && EX.duration(ex.steps) > 0 && explodeBlock(tab));
}
/** the plan changed (steps added, edited, removed, undone): edges regrouped, pose and panel again */
function explodePlanChanged(tab) {
  const ex = exState(tab);
  ex.rev = (ex.rev || 0) + 1; // values being typed in the panel against the old plan are dropped
  tab.edgeDirty = true;
  applyExplode(tab);
  if (active === tab) renderExplodePanel();
}
function stopExplode(tab) { if (tab && tab.explode && tab.explode.playing) { tab.explode.playing = 0; if (active === tab) syncExplodeTime(); } }
function stepExplodePlay(tab, now) {
  const ex = tab.explode;
  const dt = Math.min(Math.max((now - ex.lastNow) / 1000, 0), 0.1); // a stalled frame does not jump
  ex.lastNow = now;
  const total = EX.duration(ex.steps);
  let t = ex.t + ex.playing * dt, done = false;
  if (ex.playing > 0 && t >= total) { t = total; done = true; } else if (ex.playing < 0 && t <= 0) { t = 0; done = true; }
  if (!setExplodeTime(tab, t) || done) ex.playing = 0;
  if (active === tab) syncExplodeTime();
}
function playExplode(tab) {
  const ex = exState(tab);
  if (ex.playing) { stopExplode(tab); return; }
  const total = EX.duration(ex.steps);
  if (!total) { toast('먼저 단계를 추가하세요: 부품을 선택하고 ＋ 선택 (또는 🪄 자동).'); return; }
  if (ex.t >= total - 1e-9) ex.t = 0; // at the end: from the start again
  const why = explodeBlock(tab);
  if (why) { toast(why, true); return; }
  ex.playing = 1;
  ex.lastNow = performance.now();
  syncExplodeTime();
  requestRender();
}
/** a name for a group: the model-tree nodes it is made of ("board", "chip ×3", "base, cap"), else the first part's
 *  name and how many more */
function explodeGroupName(tab, list) {
  const set = new Set(list);
  // the top-most nodes whose parts all belong to the group (live tree only)
  const cover = [];
  (function walk(n) {
    if (n.partList.length && n.partList.every((p) => set.has(p))) { cover.push(n); return; }
    for (const c of n.children) walk(c);
  })(tab.rootNode);
  let covered = 0;
  for (const n of cover) covered += n.partList.length;
  if (cover.length === 1 && cover[0] === tab.rootNode) return tab.rootNode.name;
  if (cover.length && covered >= set.size) {
    const count = new Map();
    for (const n of cover) count.set(n.name, (count.get(n.name) || 0) + 1);
    if (count.size <= 3) return [...count].map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(', ');
  }
  return list.length === 1 ? list[0].name : `${list[0].name} 외 ${list.length - 1}개`;
}
const niceMm = (v) => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);
/** the selected parts become one step: up (+Z) by their height and a bit, after the steps there are */
function addExplodeStep(tab) {
  if (!tab || tab.loading) return null;
  const list = [...tab.selection].filter((p) => tab.parts.includes(p));
  if (!list.length) { toast('먼저 움직일 부품을 선택하세요 (트리에서 조립품을 고르면 통째로).'); return null; }
  const ex = exState(tab);
  const b = new THREE.Box3();
  for (const p of list) b.union(p.box);
  const dist = niceMm(b.getSize(_exV).z + tab.diag * 0.15) || 10;
  record(tab);
  const step = EX.checkStep({ parts: list, dir: '+z', dist, name: explodeGroupName(tab, list) }, EX.duration(ex.steps));
  ex.steps.push(step);
  explodePlanChanged(tab);
  setExplodeTime(tab, step.start + step.dur); // show where it goes (stays assembled when a section is on)
  return step;
}
const liveParts = (tab, step) => step.parts.filter((p) => tab.parts.includes(p));

// ---- the panel
var explodeOpen = false, exScrub = false; // eslint-disable-line no-var
function toggleExplodePanel(force) {
  explodeOpen = force ?? !explodeOpen;
  if (explodeOpen && COMPACT.matches) { // phones: one sheet
    toggleSectionPanel(false);
    if (active?.robot?.panelOpen) toggleJointPanel(false);
  }
  syncExplodeUI();
}
function syncExplodeUI() {
  const tab = active, ok = !!tab && !tab.loading;
  $('btnExplode').classList.toggle('active', explodeOpen);
  $('explodePanel').classList.toggle('hidden', !explodeOpen || !ok);
  if (explodeOpen && ok) renderExplodePanel();
}
var EX_DIRS = [['+x', '+X'], // eslint-disable-line no-var
  ['-x', '−X'], ['+y', '+Y'], ['-y', '−Y'], ['+z', '+Z'], ['-z', '−Z'], ['custom', '사용자']];
function renderExplodePanel() {
  const tab = active;
  if (!explodeOpen || !tab || tab.loading) return;
  const ex = exState(tab), el = $('exList');
  $('explodeTitle').textContent = `분해도 (${ex.steps.length}단계)`;
  $('btnExClear').disabled = $('btnExVideo').disabled = !ex.steps.length;
  // the rows are made again only when their number changes; otherwise their values are filled in place, so a button
  // pressed right after typing a value (the input's change comes first) is still there to be clicked
  const rows = el.querySelectorAll('.exrow');
  if (rows.length !== ex.steps.length || !ex.steps.length) {
    el.innerHTML = '';
    ex.steps.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'exrow';
      row.dataset.i = String(i);
      row.innerHTML = `<div class="ex1"><span class="exn">${i + 1}</span>`
        + '<span class="exname" title="이름 클릭: 이 단계의 부품 선택"></span>'
        + '<div class="row-btns"><button class="btn sm exwarn hidden" data-act="warn"></button>'
        + '<button class="btn sm" data-act="dirs" title="갈 수 있는 방향 찾기: 축과 둥근 면(볼트·축·베어링)의 축 방향으로 움직여 보고 부딪히는지 알려 줍니다">🧭</button>'
        + '<button class="btn sm" data-act="parts" title="이 단계의 부품을 지금 선택한 부품으로 바꾸기">⟳</button>'
        + '<button class="btn sm" data-act="del" title="단계 지우기">✕</button></div></div>'
        + `<div class="ex2"><select class="exdir" aria-label="방향">${EX_DIRS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>`
        + '<label title="이동 거리 (mm, 음수: 반대 방향)">거리<input type="number" step="1" data-k="dist"></label>'
        + '<label title="시작 시각 (초)">시작<input type="number" step="0.1" min="0" data-k="start"></label>'
        + `<label title="움직이는 시간 (초, ${EX.MIN_S} 이상)">길이<input type="number" step="0.1" min="${EX.MIN_S}" data-k="dur"></label></div>`
        + '<div class="ex3 hidden" title="방향 벡터 (길이는 상관없음)"><label>X<input type="number" step="0.1" data-k="dx"></label>'
        + '<label>Y<input type="number" step="0.1" data-k="dy"></label><label>Z<input type="number" step="0.1" data-k="dz"></label></div>';
      el.appendChild(row);
    });
  }
  el.querySelectorAll('.exrow').forEach((row, i) => fillExplodeRow(tab, row, ex.steps[i]));
  if (!ex.steps.length) el.innerHTML = '<div class="hint">부품을 선택하고(트리에서 조립품을 고르면 통째로) ＋ 선택으로 단계를 추가하세요. 단계마다 방향·거리(mm)·시작·길이(초)를 정합니다. 🪄 자동은 부딪히지 않는 분해 순서를 찾아 단계를 만듭니다.</div>';
  syncExplodeTime();
  syncExplodeCheck();
  syncAutoUI();
  scheduleExplodeCheck(tab);
}
const exNum = (v) => String(Math.round(v * 1000) / 1000 || 0);
/** what a value in the panel was typed against: the tab and its plan revision */
const exRev = (tab) => `${tab.id}:${exState(tab).rev || 0}`;
/** a step's values into its row ("사용자" stays chosen while its vector is being typed). What is shown is never read
 *  back as data: only the boxes typed in (data-dirty) are, and only for the plan revision they were typed against.
 *  A box being typed in keeps its text unless the plan changed from elsewhere meanwhile (undo, automation). */
function fillExplodeRow(tab, row, s) {
  const rev = exRev(tab);
  const sug = row.querySelector('.exsug');
  if (sug && row.dataset.sugState !== exStateKey(tab)) sug.remove(); // found for the plan or the model as it was
  row.querySelector('.exname').textContent = `${s.name || '부품'} · 부품 ${liveParts(tab, s).length}개`;
  const ax = row.dataset.custom ? 'custom' : EX.axisName(s.dir) || 'custom';
  row.querySelector('.exdir').value = ax;
  row.querySelector('.ex3').classList.toggle('hidden', ax !== 'custom');
  const v = s.vec || s.dir;
  // distances and times to the µm / ms; the direction exactly as it is held (any length is a direction)
  for (const [k, x] of [['dist', exNum(s.dist)], ['start', exNum(s.start)], ['dur', exNum(s.dur)], ['dx', String(v[0])], ['dy', String(v[1])], ['dz', String(v[2])]]) {
    const inp = row.querySelector(`[data-k="${k}"]`);
    if (inp === document.activeElement && inp.dataset.rev === rev) continue;
    inp.value = x;
    delete inp.dataset.dirty;
    inp.dataset.rev = rev;
  }
}
function syncExplodeTime() {
  const tab = active;
  if (!explodeOpen || !tab || !tab.explode) { if (explodeOpen && tab && !tab.loading) { $('exTimeVal').textContent = '0.0 / 0.0 s'; $('exTime').value = '0'; } return; }
  const ex = tab.explode, total = EX.duration(ex.steps);
  $('exTime').disabled = !total;
  if (document.activeElement !== $('exTime') || !exScrub) $('exTime').value = String(total ? Math.round((ex.t / total) * 1000) : 0);
  $('exTimeVal').textContent = `${fmt(ex.t, 1)} / ${fmt(total, 1)} s`;
  $('btnExPlay').textContent = ex.playing ? '⏸' : '▶';
  $('btnExPlay').disabled = $('btnExHome').disabled = $('btnExEnd').disabled = !total;
  $('exList').querySelectorAll('.exrow').forEach((row) => {
    const s = ex.steps[Number(row.dataset.i)];
    const u = s ? EX.progress(s, ex.t) : 0;
    row.classList.toggle('active', u > 0 && u < 1);
  });
  $('exHint').textContent = ex.exploded ? '분해된 동안에는 측정·이동·단면·부품 추가를 쓸 수 없습니다 (⏮: 조립 상태).'
    : tab.clipPlanes.length && ex.steps.length ? '단면 보기를 끄면 분해도를 펼칠 수 있습니다.' : '';
}
$('btnExplode').onclick = () => toggleExplodePanel();
$('btnExAdd').onclick = () => addExplodeStep(active);
$('btnExClear').onclick = () => {
  const tab = active;
  if (!tab || !tab.explode || !tab.explode.steps.length) return;
  record(tab);
  stopExplode(tab);
  tab.explode.steps = [];
  explodePlanChanged(tab);
};
$('btnExPlay').onclick = () => active && playExplode(active);
$('btnExHome').onclick = () => { if (active) { stopExplode(active); setExplodeTime(active, 0); } };
$('btnExEnd').onclick = () => { if (active) { stopExplode(active); setExplodeTime(active, EX.duration(exState(active).steps)); } };
$('exTime').addEventListener('pointerdown', () => { exScrub = true; });
window.addEventListener('pointerup', () => { exScrub = false; });
$('exTime').oninput = (e) => {
  const tab = active;
  if (!tab || !tab.explode) return;
  stopExplode(tab);
  setExplodeTime(tab, (Number(e.target.value) / 1000) * EX.duration(tab.explode.steps));
};
const exStepOf = (el) => { const row = el.closest && el.closest('.exrow'); const tab = active; return row && tab && tab.explode ? { tab, i: Number(row.dataset.i), s: tab.explode.steps[Number(row.dataset.i)], row } : null; };
/** one step edited: checked as a whole (an invalid value is refused and shown as it was) */
function editExplodeStep(r, patch) {
  let next;
  try { next = EX.checkStep({ ...r.s, dir: r.s.vec || r.s.dir, ...patch }, r.s.start, `${r.i + 1}단계`); } catch (err) { toast(err.message, true); renderExplodePanel(); return; }
  record(r.tab);
  r.tab.explode.steps[r.i] = next;
  explodePlanChanged(r.tab);
}
$('exList').addEventListener('change', (e) => {
  const r = exStepOf(e.target);
  if (!r || !r.s) return;
  if (e.target.classList.contains('exdir')) {
    const v = e.target.value;
    if (v === 'custom') { r.row.dataset.custom = '1'; r.row.querySelector('.ex3').classList.remove('hidden'); return; } // the numbers below decide
    delete r.row.dataset.custom;
    editExplodeStep(r, { dir: v });
    return;
  }
  const k = e.target.dataset.k;
  if (!k) return;
  const rev = exRev(r.tab);
  if (e.target.dataset.rev !== rev) { renderExplodePanel(); return; } // typed against a plan that has changed since
  if (k === 'dx' || k === 'dy' || k === 'dz') {
    // the vector as typed (all three boxes, not normalized one by one): the boxes typed in, the held vector for the
    // others; one of no length waits for the next number
    const held = r.s.vec || r.s.dir;
    const d = ['dx', 'dy', 'dz'].map((q, i) => {
      const inp = r.row.querySelector(`[data-k="${q}"]`);
      return inp.dataset.dirty && inp.dataset.rev === rev ? Number(inp.value) : held[i];
    });
    if (!d.every(Number.isFinite)) { renderExplodePanel(); return; }
    if (!Math.hypot(d[0], d[1], d[2])) { toast('방향 벡터의 길이가 0입니다. 다른 성분도 입력하세요.'); return; }
    editExplodeStep(r, { dir: d });
    return;
  }
  const raw = e.target.value.trim(), v = Number(raw);
  if (raw === '' || !Number.isFinite(v)) { renderExplodePanel(); return; }
  editExplodeStep(r, { [k]: v });
});
$('exList').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.blur(); });
$('exList').addEventListener('input', (e) => { if (e.target.dataset.k) e.target.dataset.dirty = '1'; });
$('exList').addEventListener('click', (e) => {
  const r = exStepOf(e.target);
  if (!r || !r.s) return;
  const b = e.target.closest('button');
  if (b && b.classList.contains('exdirc')) {
    editExplodeStep(r, { dir: JSON.parse(b.dataset.dir), dist: Math.abs(r.s.dist) });
    return;
  }
  if (b && b.dataset.act === 'warn') {
    const k = Number(r.row.dataset.wk || 0);
    if (showExplodeIssue(r.tab, r.i, k)) r.row.dataset.wk = String(k + 1);
    return;
  }
  if (b && b.dataset.act === 'dirs') { showExplodeDirections(r); return; }
  if (e.target.classList.contains('exname')) {
    const list = liveParts(r.tab, r.s);
    selectParts(list);
    if (list[0]) revealPart(r.tab, list[0]);
  } else if (b && b.dataset.act === 'del') {
    record(r.tab);
    r.tab.explode.steps.splice(r.i, 1);
    explodePlanChanged(r.tab);
  } else if (b && b.dataset.act === 'parts') {
    const list = [...r.tab.selection].filter((p) => r.tab.parts.includes(p));
    if (!list.length) { toast('먼저 이 단계로 움직일 부품을 선택하세요.'); return; }
    editExplodeStep(r, { parts: list, name: explodeGroupName(r.tab, list) });
  }
});

// ---------------------------------------------------------------- exploded view: collision checks (간섭 검사)
// The geometry is in collide.mjs. While the panel is open the plan is checked in the background, and again whenever
// the plan, which parts are shown or where their geometry is changes. A step that runs a part into another gets ⚠
// (click: that moment, both parts selected). 🧭 on a step tries the six axes and the axes of round faces (bolts,
// shafts, bearings) and says which ways its parts can go free. Hidden parts take no part (they are not in the
// picture either). A check reads the geometry where it is assembled and changes nothing.
const EX_GAP = 0.01; // mm: faces this close touch
/** gap: faces closer than this touch. lateral: an overlap narrower than this (seen along the motion) is the
 *  tessellation, not a collision - about the chord error of a normal-quality STEP tessellation */
function exCheckOpts(tab, o = {}) {
  const gap = o.gap ?? EX_GAP;
  return { gap, lateral: o.lateral ?? Math.max(2 * gap, 1e-3 * tab.diag) };
}
/** what a result depends on: the plan, which parts are shown and where their geometry is */
function exStateKey(tab) {
  let h = tab.parts.length;
  for (const p of tab.parts) h = (Math.imul(h, 31) + (p.visible ? 1 : 2) + p.mesh.geometry.getAttribute('position').version * 4) >>> 0;
  return `${exState(tab).rev || 0}|${h}`;
}
function exBodies(parts) {
  const m = new Map();
  for (const p of parts) if (p.visible) m.set(p, Collide.makeBody(p, p.mesh.geometry, p.box));
  return m;
}
/** check tab's plan (or join the check of the same state and options) -> the job; job.promise: the result, or null
 *  when it stopped (the plan or the model changed meanwhile, the tab closed, cancelled). The panel shows checks with
 *  the default tolerances (ex.check); one with other tolerances (automation) is kept apart (ex.checkOther). */
function runExplodeCheck(tab, o = {}) {
  const ex = exState(tab), state = exStateKey(tab), opts = exCheckOpts(tab, o), ok = `${opts.gap}|${opts.lateral}`;
  const d = exCheckOpts(tab), slot = ok === `${d.gap}|${d.lateral}` ? 'check' : 'checkOther', c = ex[slot];
  if (c && c.state === state && c.optKey === ok && !c.error) return c;
  if (c && !c.done) c.cancelled = true;
  const job = { state, optKey: ok, opts, cancelled: false, done: false, progress: 0, result: null, error: '' };
  ex[slot] = job;
  job.promise = (async () => {
    await null; // the caller holds the job before it runs
    const steps = ex.steps.slice(), bodies = exBodies(tab.parts), t0 = performance.now();
    const r = await Collide.checkPlan(bodies, steps, EX.progress, { ...opts,
      shouldStop: () => job.cancelled || tab.closed || exStateKey(tab) !== state,
      onProgress: (d, n) => { job.progress = n ? d / n : 1; if (active === tab && slot === 'check') syncExplodeCheck(); } });
    if (r.stopped || job.cancelled || tab.closed || exStateKey(tab) !== state) return null; // (a quick check may not have looked)
    const bySteps = steps.map(() => []);
    for (const i of r.issues) bySteps[i.step].push(i);
    for (const l of bySteps) l.sort((a, b) => a.t - b.t);
    return (job.result = { steps, bySteps, pairs: r.pairs, parts: bodies.size, ms: performance.now() - t0, opts });
  })().catch((e) => { console.error(e); job.error = e.message || String(e); return null; }).finally(() => {
    job.done = true;
    if (ex[slot] === job && !job.result && !job.error) ex[slot] = null; // stopped: nothing to show, may run again
    if (active === tab && !tab.closed && slot === 'check') { syncExplodeCheck(); scheduleExplodeCheck(tab); }
  });
  return job;
}
var exCheckTimer = 0; // eslint-disable-line no-var
/** the panel is open: check the plan as it is now, unless that is done or being done */
function scheduleExplodeCheck(tab = active) {
  if (!explodeOpen || !tab || tab !== active || tab.loading || tab.closed || !tab.explode || !tab.explode.steps.length) return;
  const c = tab.explode.check;
  if (c && (!c.done || c.state === exStateKey(tab))) return;
  clearTimeout(exCheckTimer);
  exCheckTimer = setTimeout(() => {
    const c2 = tab.explode.check;
    if (active === tab && explodeOpen && !tab.closed && !videoJob && (!c2 || (c2.done && c2.state !== exStateKey(tab)))) runExplodeCheck(tab);
  }, 300);
}
/** the result of the check of the plan as it is now (null: none yet, or out of date) */
function exCheckNow(tab) {
  const c = tab && tab.explode && tab.explode.check;
  return c && c.result && c.state === exStateKey(tab) ? c.result : null;
}
/** "base, magnets ×3, cap" (at most max names, then how many more) */
function partNames(list, max = 4) {
  const count = new Map();
  for (const p of list) count.set(p.name, (count.get(p.name) || 0) + 1);
  const all = [...count].map(([k, c]) => (c > 1 ? `${k} ×${c}` : k));
  return all.length > max ? `${all.slice(0, max).join(', ')} 외 ${all.length - max}` : all.join(', ');
}
function syncExplodeCheck() {
  const tab = active, el = $('exCheck');
  if (!explodeOpen || !tab || !tab.explode || tab.loading) return;
  const ex = tab.explode, c = ex.check, r = exCheckNow(tab);
  let txt = '', cls = '';
  if (!ex.steps.length) txt = '';
  else if (r) {
    const bad = r.bySteps.filter((l) => l.some((i) => i.kind === 'collision')).length, uns = r.bySteps.some((l) => l.some((i) => i.kind !== 'collision'));
    if (bad) { txt = `⚠ ${bad}개 단계에서 부품이 다른 부품에 부딪힙니다. ⚠를 누르면 그 순간을 보여 줍니다.`; cls = 'bad'; }
    else if (uns) { txt = '? 형상이 복잡해 끝까지 확인하지 못한 단계가 있습니다.'; cls = 'warn'; }
    else { txt = `✓ 간섭 없음 (보이는 부품 ${r.parts}개, ${fmt(r.ms / 1000, 1)} s)`; cls = 'ok'; }
  } else if (c && c.error) { txt = `간섭 검사 실패: ${c.error}`; cls = 'bad'; }
  else if (c && !c.done) txt = `간섭 검사 중… ${Math.round(c.progress * 100)}%`;
  else txt = '간섭 검사 대기 중…';
  if (autoJob && autoJob.tab === tab) {
    const g = autoJob.status && autoJob.status.group;
    txt = g ? `함께 빠진 묶음을 나누는 중… ${g.k} / ${g.n}` : `자동 분해 순서를 찾는 중… ${autoJob.total ? `${autoJob.done} / ${autoJob.total}` : ''}`;
    cls = '';
  }
  el.textContent = txt;
  el.className = `excheck ${cls}`;
  el.classList.toggle('hidden', !txt);
  const state = exStateKey(tab);
  $('exList').querySelectorAll('.exrow').forEach((row) => {
    const sug = row.querySelector('.exsug');
    if (sug && row.dataset.sugState !== state) sug.remove(); // directions found for the plan or the model as it was
    const l = r ? r.bySteps[Number(row.dataset.i)] || [] : [], b = row.querySelector('[data-act="warn"]');
    const col = l.filter((i) => i.kind === 'collision');
    b.classList.toggle('hidden', !l.length);
    row.classList.toggle('collide', !!col.length);
    if (!l.length) return;
    const obs = [...new Set(l.map((i) => i.obstacle))];
    b.textContent = col.length ? `⚠ ${obs.length}` : '?';
    b.title = col.length ? `부딪힘: ${partNames(obs)} (누르면 그 순간을 보여 줍니다)` : '끝까지 확인하지 못했습니다 (누르면 그 위치)';
  });
}
/** step i's k-th issue: that time, the two parts selected */
function showExplodeIssue(tab, i, k = 0) {
  const r = exCheckNow(tab), l = r && r.bySteps[i];
  if (!l || !l.length) return null;
  const is = l[k % l.length];
  stopExplode(tab);
  setExplodeTime(tab, is.t);
  selectParts([is.mover, is.obstacle].filter((p) => tab.parts.includes(p)));
  const n = l.length > 1 ? ` (${(k % l.length) + 1}/${l.length}, 다시 누르면 다음)` : '';
  toast(is.kind === 'collision' ? `${i + 1}단계: ${is.mover.name}이(가) ${fmt(is.t, 2)} s에 ${is.obstacle.name}에 부딪힙니다${n}`
    : `${i + 1}단계: ${is.mover.name} ↔ ${is.obstacle.name}, ${fmt(is.t, 2)} s부터는 확인하지 못했습니다${n}`, is.kind === 'collision');
  return is;
}

/** directions of round faces of parts (bolts, shafts, holes, bearings) that are not along X, Y or Z (those are
 *  tried anyway): at most max, the most surface first; the larger component positive */
function cylinderAxes(tab, parts, max = 3) {
  const found = [], near = Math.cos(THREE.MathUtils.degToRad(1)), pt = new THREE.Vector3();
  let faces = 0;
  for (const p of parts) {
    const g = p.mesh.geometry;
    if (!p.faceFirst || !g.getAttribute('normal') || !g.getIndex()) continue;
    const pos = g.getAttribute('position').array, idx = g.getIndex().array;
    for (let f = 0; f < p.faceFirst.length && faces < 4000; f++, faces++) {
      const tri = p.faceFirst[f];
      pt.fromArray(pos, idx[tri * 3] * 3);
      const c = fitCylinderFace(tab, { part: p, tri, point: pt });
      if (!c) continue;
      const a = c.normal.clone().normalize();
      if (Math.max(Math.abs(a.x), Math.abs(a.y), Math.abs(a.z)) > near) continue;
      const big = [a.x, a.y, a.z].reduce((m, v) => (Math.abs(v) > Math.abs(m) ? v : m), 0);
      if (big < 0) a.negate();
      const w = c.radius * Math.max(c.length, 1e-6), same = found.find((q) => Math.abs(q.dir.dot(a)) > near);
      if (same) same.w += w; else found.push({ dir: a, w, r: c.radius });
    }
  }
  return found.sort((x, y) => y.w - x.w).slice(0, max);
}
/** how far parts can go free from where they are at time `at` of the plan, up to dist, along the six axes, the
 *  axes of their round faces and `extra` (unit vectors) -> [{ dir, axis?, source, radius?, travel, free, blocker,
 *  unsure }] best first, or null when stopped */
async function explodeDirections(tab, parts, dist, at, extra = [], o = {}, shouldStop = () => false) {
  const opt = { ...exCheckOpts(tab, o), shouldStop };
  const cands = Object.entries(EX.AXES).map(([k, v]) => ({ dir: v, axis: k, source: 'axis' }));
  for (const c of cylinderAxes(tab, parts)) {
    const d = c.dir.toArray();
    cands.push({ dir: d, source: 'cylinder', radius: c.r }, { dir: d.map((v) => -v || 0), source: 'cylinder', radius: c.r });
  }
  for (const d of extra) if (!cands.some((c) => c.dir.every((v, i) => Math.abs(v - d[i]) < 1e-9))) cands.push({ dir: d, source: 'step' });
  const set = new Set(parts), group = [...exBodies(parts).values()], others = [...exBodies(tab.parts.filter((p) => !set.has(p))).values()];
  const offs = EX.offsets(exState(tab).steps, at);
  for (const c of cands) {
    const r = await Collide.freeTravel(group, others, offs, c.dir, dist, opt);
    if (!r) return null;
    Object.assign(c, r);
  }
  const rank = (c) => (c.free ? (c.unsure ? 1 : 0) : 2);
  return cands.map((c, i) => [c, i]).sort(([a, i], [b, j]) => rank(a) - rank(b) || (a.free ? 0 : b.travel - a.travel) || i - j).map(([c]) => c);
}
const mmShort = (v) => fmt(v, Math.abs(v) < 1 ? 2 : 1);
const exDirLabel = (c) => (c.axis ? c.axis.toUpperCase().replace('-', '−') : `${c.source === 'cylinder' ? `원통 축 ⌀${fmt(2 * c.radius, 1)}` : '지금 방향'} (${c.dir.map((v) => fmt(v, 2)).join(', ')})`);
/** 🧭 of a row: the directions its parts can go, under the row (again: closed) */
async function showExplodeDirections(r) {
  const { tab, s, row } = r;
  const open = row.querySelector('.exsug');
  if (open) { open.remove(); return; }
  const box = document.createElement('div');
  box.className = 'exsug';
  box.textContent = '갈 수 있는 방향을 찾는 중…';
  row.appendChild(box);
  const state = exStateKey(tab), dist = Math.abs(s.dist) || niceMm(tab.diag * 0.2);
  row.dataset.sugState = state;
  const motion = s.dir.map((v) => (s.dist < 0 ? -v : v) || 0);
  const list = await explodeDirections(tab, liveParts(tab, s), dist, s.start, [motion], {}, () => !box.isConnected || exStateKey(tab) !== state);
  if (!list || !box.isConnected || exStateKey(tab) !== state) { box.remove(); return; } // the plan or the model changed meanwhile
  box.innerHTML = `<div class="hint">${fmt(dist, 1)} mm 움직일 때 (✓ 부딪히지 않음 · ✗ 처음 부딪히는 부품과 거리):</div>`;
  for (const c of list) {
    const b = document.createElement('button');
    b.className = `btn sm exdirc ${c.free ? 'free' : 'blocked'}`;
    if (c.dir.every((v, i) => Math.abs(v - motion[i]) < 1e-9)) b.classList.add('cur');
    b.dataset.dir = JSON.stringify(c.dir);
    b.textContent = `${exDirLabel(c)} ${c.free ? (c.unsure ? '✓?' : '✓') : `✗ ${c.blocker ? c.blocker.name : ''} ${mmShort(c.travel)} mm`}`;
    b.title = c.free ? (c.unsure ? '이 방향으로 바꾸기 (형상이 복잡해 끝까지 확인하지 못함)' : '이 방향으로 바꾸기') : `이 방향으로는 ${mmShort(c.travel)} mm 뒤 ${c.blocker ? c.blocker.name : '다른 부품'}에 부딪힙니다 (그래도 바꾸려면 누르기)`;
    box.appendChild(b);
  }
}

// ---------------------------------------------------------------- exploded view: the order found automatically (자동 분해 순서)
// collide.mjs (autoSequence) takes the assembly apart greedily: the units (the sub-assemblies and parts right below
// the top of the model tree, or every part) come out one after another, each in a direction it can go without
// running into anything, the units already out staying where they were put; units that hold each other come out
// together. The base (the selected parts, else the largest unit) stays. The plan made of it replaces the one there is
// (undoable) and is checked like any other.
/** the units an assembly comes apart in: { node, parts (visible) } for the nodes right below the top of the tree
 *  (the first node with more than one child), or one per part */
function explodeUnits(tab, level = 'assembly') {
  if (level === 'part') return tab.parts.filter((p) => p.visible).map((p) => ({ node: null, parts: [p] }));
  let top = tab.rootNode;
  while (top.children.length === 1 && !top.children[0].part) top = top.children[0];
  const nodes = top.children.length ? top.children : [top];
  return nodes.map((n) => ({ node: n, parts: n.partList.filter((p) => p.visible) })).filter((u) => u.parts.length);
}
const AUTO_AXES = [['+z', 1], ['+x', 1.25], ['-x', 1.25], ['+y', 1.25], ['-y', 1.25], ['-z', 1.6]];
/** the plan that takes tab's model apart -> { steps (for EX.checkPlan), order, stuck, base } or null when stopped.
 *  o: base (parts that stay; default the largest unit), scope (parts to take apart; default all), level ('assembly' |
 *  'part'), dur (s per step), margin (mm), shouldStop, onProgress, onStatus ({ phase, i, n, sub, parts, dir, group:
 *  { k, n } while groups that came out together are taken apart }: what it is doing now, often).
 *  A sub-assembly that cannot come out as one (a bracket whose bolts go through the base into nuts under it) is
 *  taken apart one level down, the units out so far staying where they were put. */
async function autoExplodePlan(tab, o = {}) {
  const box = (list) => { const b = new THREE.Box3(); for (const p of list) b.union(p.box); return b; };
  const vol = (list) => { const sz = box(list).getSize(new THREE.Vector3()); return sz.x * sz.y * sz.z; };
  const scope = o.scope ? new Set(o.scope) : null;
  const keep = (l) => l.filter((p) => p.visible && (!scope || scope.has(p)));
  let units = explodeUnits(tab, o.level).map((u) => ({ node: u.node, parts: keep(u.parts) })).filter((u) => u.parts.length);
  let base = o.base && o.base.length ? o.base.filter((p) => p.visible) : null;
  if (!base) { // the largest unit stays
    let big = null;
    for (const u of units) if (!big || vol(u.parts) > vol(big.parts)) big = u;
    base = big ? big.parts : [];
  }
  const fixedSet = new Set(base);
  const own = (l) => keep(l).filter((p) => !fixedSet.has(p));
  units = units.map((u) => ({ node: u.node, parts: own(u.parts) })).filter((u) => u.parts.length);
  const inUnit = new Set(units.flatMap((u) => u.parts));
  const fixed = tab.parts.filter((p) => p.visible && !inUnit.has(p)); // the base and whatever is not taken apart
  const bodies = exBodies(tab.parts.filter((p) => p.visible));
  const margin = o.margin ?? niceMm(tab.diag * 0.06), opt = { ...exCheckOpts(tab), margin, shouldStop: o.shouldStop };
  const dirsOf = (parts) => {
    const dirs = AUTO_AXES.map(([a, pref]) => ({ dir: EX.AXES[a], pref }));
    for (const c of cylinderAxes(tab, parts)) { const d = c.dir.toArray(); dirs.push({ dir: d, pref: 1.1 }, { dir: d.map((v) => -v || 0), pref: 1.1 }); }
    return dirs;
  };
  const order = [], parked = [];
  const status = (list, group) => (s) => { if (o.onStatus) o.onStatus({ ...s, parts: s.ids.flatMap((i) => list[i] || []), group }); };
  let pending = units, stuck = [], doneUnits = 0;
  const total = () => doneUnits + pending.length;
  for (;;) {
    const su = pending.map((u, i) => ({ id: i, bodies: u.parts.map((p) => bodies.get(p)), dirs: dirsOf(u.parts) }));
    const r = await Collide.autoSequence(su, fixed.map((p) => bodies.get(p)), { ...opt, parked, onStatus: status(pending.map((u) => u.parts)),
      onProgress: (d) => { if (o.onProgress) o.onProgress(doneUnits + d, total()); } });
    if (r.stopped) return null;
    for (const s of r.order) {
      const parts = s.ids.flatMap((i) => pending[i].parts);
      const tog = s.groups.filter((g) => g.length > 1).map((g) => g.map((i) => pending[i].parts)); // units that hold each other
      order.push({ parts, together: tog.length ? tog : null, dir: s.dir, dist: s.dist, unsure: s.unsure });
      parked.push({ bodies: parts.map((p) => bodies.get(p)), off: s.dir.map((v) => v * s.dist) });
    }
    doneUnits += r.order.reduce((n, s) => n + s.ids.length, 0);
    if (!r.stuck.length) { stuck = []; break; }
    // what could not come out, one level down where the tree has one (through nodes that only wrap one other)
    const held = r.stuck.flatMap((s) => s.ids.map((i) => pending[i]));
    const down = (u) => {
      if (!u.node) return [u];
      const kids = u.node.children.map((c) => ({ node: c, parts: own(c.partList) })).filter((c) => c.parts.length);
      if (!kids.length) return [u]; // a part: as far down as it goes
      return kids.length === 1 ? down(kids[0]) : kids;
    };
    const split = held.flatMap(down);
    stuck = r.stuck.map((s) => ({ parts: s.ids.flatMap((i) => pending[i].parts), blockers: s.blockers.map((b) => (typeof b === 'string' ? b : pending[b].parts)) }));
    if (split.length === held.length && split.every((x, i) => x.node === held[i].node)) break; // nothing left to take apart further
    pending = split;
  }
  // units that held each other came out together: after the rest, each such group is taken apart where it was put
  // (its biggest unit stays, the others come off it; a group in it that comes out together again, the same way)
  const sets = new Map();
  const offOf = (p) => {
    const v = [0, 0, 0];
    for (const s of order) {
      let set = sets.get(s);
      if (!set) sets.set(s, (set = new Set(s.parts)));
      if (set.has(p)) for (let c = 0; c < 3; c++) v[c] += s.dir[c] * s.dist;
    }
    return v;
  };
  const queue = order.flatMap((s) => s.together || []);
  for (let qi = 0; qi < queue.length && qi < 500; qi++) {
    const group = queue[qi]; // the parts of each unit in it
    if (group.length < 2) continue;
    let stay = group[0];
    for (const g of group) if (vol(g) > vol(stay)) stay = g;
    const subs = group.filter((g) => g !== stay), all = new Set(group.flat());
    const start = new Map([...all].map((p) => [p, offOf(p)])); // (a body's key is its part)
    const around = tab.parts.filter((p) => p.visible && !all.has(p)).map((p) => ({ bodies: [bodies.get(p)], off: offOf(p) }));
    const su = subs.map((g, i) => ({ id: i, bodies: g.map((p) => bodies.get(p)), dirs: dirsOf(g) }));
    const r = await Collide.autoSequence(su, stay.map((p) => bodies.get(p)), { ...opt, parked: around, start,
      onStatus: status(subs, { k: qi + 1, n: queue.length }) });
    if (r.stopped) return null;
    for (const s of r.order) {
      const tog = s.groups.filter((g) => g.length > 1).map((g) => g.map((i) => subs[i]));
      order.push({ parts: s.ids.flatMap((i) => subs[i]), together: tog.length ? tog : null, dir: s.dir, dist: s.dist, unsure: s.unsure });
      queue.push(...tog);
    }
  }
  // the distances as they were checked (rounded, a unit put out farther could be in the way of a later one); the
  // panel shows them rounded
  const dur = o.dur ?? 1;
  const steps = order.map((s, i) => ({ parts: s.parts, dir: s.dir, dist: s.dist, start: i * dur, dur, name: explodeGroupName(tab, s.parts) }));
  return { steps, base, order: order.map((s, i) => ({ ...s, step: i, dist: steps[i].dist })), stuck };
}
var autoJob = null; // eslint-disable-line no-var
/** find the order and make it the plan (undoable). o as autoExplodePlan, and apply (default true) -> the result
 *  (with applied), or null when stopped (the plan or the model changed meanwhile, the tab closed, cancelled) */
async function runAutoExplode(tab, o = {}) {
  if (autoJob) throw new Error('자동 분해 순서를 이미 찾고 있습니다.');
  const why = tab.loading ? '아직 불러오는 중입니다.' : videoJob ? '영상을 만드는 중입니다. 끝나거나 취소된 뒤 다시 시도하세요.' : '';
  if (why) throw new Error(why);
  const job = autoJob = { tab, cancelled: false, done: 0, total: 0, status: null, t0: performance.now(), shown: 0 };
  const state = exStateKey(tab);
  if (active === tab) syncAutoUI();
  // the line under the plan says what it is looking at (at most a few times a second) and how long it has taken
  const tick = setInterval(() => { if (active === tab) syncAutoLine(); }, 1000);
  try {
    const r = await autoExplodePlan(tab, { ...o, shouldStop: () => job.cancelled || tab.closed || exStateKey(tab) !== state || (o.shouldStop && o.shouldStop()),
      onProgress: (d, n) => { job.done = d; job.total = n; if (active === tab) syncAutoUI(); },
      onStatus: (s) => {
        job.status = s;
        const now = performance.now();
        if (now - job.shown > 150 && active === tab) { job.shown = now; syncAutoLine(); }
      } });
    if (!r || job.cancelled || tab.closed || exStateKey(tab) !== state || videoJob || (o.shouldStop && o.shouldStop())) return null;
    r.applied = false;
    if (o.apply !== false && r.steps.length) {
      record(tab);
      const ex = exState(tab);
      ex.playing = 0;
      ex.steps = EX.checkPlan(r.steps);
      explodePlanChanged(tab);
      setExplodeTime(tab, EX.duration(ex.steps)); // shown exploded (assembled while a section is on)
      r.applied = true;
    }
    return r;
  } finally {
    clearInterval(tick);
    autoJob = null;
    if (active === tab) syncAutoUI();
  }
}
/** a direction for the line under the plan: its axis (+Y), else the vector */
const autoDirLabel = (d) => {
  if (!d) return '';
  for (const [a, v] of Object.entries(EX.AXES)) if (v.every((c, i) => Math.abs(c - d[i]) < 1e-9)) return a.toUpperCase().replace('-', '−');
  return `축 (${d.map((v) => fmt(v, 2)).join(', ')})`;
};
const AUTO_PHASE = { look: '빼낼 수 있는지 확인', wave: '같은 방향으로 함께 뺄 수 있는지 확인', push: '먼저 뺀 부품을 더 밀어 자리 만들기' };
/** the progress bar (the units looked at in this round) and the line of what the search is doing now */
function syncAutoLine() {
  const box = $('exAuto'), tab = active;
  if (!box) return;
  const job = autoJob && autoJob.tab === tab && explodeOpen ? autoJob : null;
  box.classList.toggle('hidden', !job);
  if (!job) return;
  const s = job.status, sec = Math.round((performance.now() - job.t0) / 1000);
  const time = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  let line = '준비 중…', frac = 0;
  if (s) {
    frac = s.n ? Math.min(1, (s.i + (s.sub || 0)) / s.n) : 0;
    const what = s.parts.length ? partNames(s.parts, 2) : '';
    line = `${s.group ? `묶음 ${s.group.k}/${s.group.n} 나누기 · ` : ''}${s.i + 1}/${s.n} ${AUTO_PHASE[s.phase] || ''}: ${what}${s.parts.length > 1 ? ` (${s.parts.length}개)` : ''} → ${autoDirLabel(s.dir)}`;
  }
  box.querySelector('i').style.width = `${(frac * 100).toFixed(1)}%`;
  const l = box.querySelector('.exauto-line');
  l.textContent = `${line} · ${time}`;
  l.title = l.textContent;
}
function syncAutoUI() {
  const b = $('btnExAuto');
  if (!b) return;
  const mine = autoJob && autoJob.tab === active;
  b.textContent = mine ? '■ 중지' : '🪄 자동';
  b.classList.toggle('active', !!mine);
  b.disabled = !!autoJob && !mine;
  syncExplodeCheck(); // (its line says how far the search is)
  syncAutoLine();
}
const autoSummary = (tab, r) => {
  const names = (l) => partNames(l, 3);
  const parts = [`${r.steps.length}단계`, `고정: ${r.base.length ? names(r.base) : '없음'}`];
  const tog = r.order.filter((s) => s.together);
  if (tog.length) parts.push(`서로 물려 함께 빼냄: ${tog.flatMap((s) => s.together.map((g) => g.map(names).join(' + '))).join(' / ')}`);
  if (r.stuck.length) parts.push(`빼낼 수 없음: ${r.stuck.map((s) => names(s.parts)).join(', ')}`);
  return parts.join(' · ');
};
$('btnExAuto').onclick = async () => {
  const tab = active;
  if (!tab || tab.loading) return;
  if (autoJob) { if (autoJob.tab === tab) autoJob.cancelled = true; return; }
  const ex = exState(tab);
  if (ex.steps.length && !confirm('지금 단계를 자동으로 찾은 분해 순서로 바꿉니다. (Ctrl+Z로 되돌릴 수 있습니다)')) return;
  const sel = [...tab.selection].filter((p) => tab.parts.includes(p) && p.visible);
  try {
    const r = await runAutoExplode(tab, { base: sel.length ? sel : null });
    if (!r) { toast('자동 분해 순서 찾기를 멈췄습니다.'); return; }
    if (!r.steps.length) toast(`빼낼 수 있는 부품이 없습니다. ${autoSummary(tab, r)}`, true);
    else toast(`자동 분해: ${autoSummary(tab, r)}`, !!r.stuck.length);
  } catch (e) { toast(e.message, true); }
};

// ---------------------------------------------------------------- exploded-view video (영상 만들기)
// The plan is played frame by frame at a fixed size and frame rate - not in real time - on a renderer of its own
// (its own canvas at the video's size, the tab's scene and lights), encoded to H.264 with WebCodecs and written as an
// MP4 (mp4mux.js). The tab's camera takes the video's view only while a frame is drawn (the window keeps its own);
// the window shows the plan's time as the video goes. Measurements, sections, handles and the origin marker are not
// in the video. While it is made, nothing else can be done (a dialog covers the window; Esc cancels).
var videoJob = null, videoOpenLater = []; // eslint-disable-line no-var
const VIDEO_SIZES = { 720: [1280, 720], 1080: [1920, 1080], 1440: [2560, 1440], 2160: [3840, 2160] };
const VIDEO_FPS = [24, 25, 30, 50, 60];
/** checked options of a video: { width, height, fps, camera, orbit, hold, roundTrip } (throws on bad values) */
function videoOptions(o = {}) {
  const width = o.width ?? 1920, height = o.height ?? 1080, fps = o.fps ?? 30;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 64 || height < 64 || width > 4096 || height > 4096 || width % 2 || height % 2) {
    throw new Error('영상 크기는 64…4096 픽셀의 짝수여야 합니다.');
  }
  if (!Number.isInteger(fps) || fps < 1 || fps > 120 || 90000 % fps) throw new Error(`프레임 수는 ${VIDEO_FPS.join(', ')} 같은 정수여야 합니다 (90000을 나누어떨어지는 1…120).`);
  const camera = o.camera ?? 'fit';
  if (camera !== 'fit' && camera !== 'current') throw new Error("camera: 'fit' 또는 'current'");
  const orbit = o.orbit ?? 0, hold = o.hold ?? 0.5;
  if (!Number.isFinite(orbit) || Math.abs(orbit) > 3600) throw new Error('회전 각도는 -3600 … 3600° 범위여야 합니다.');
  if (!Number.isFinite(hold) || hold < 0 || hold > 60) throw new Error('멈춤 시간은 0 … 60초여야 합니다.');
  return { width, height, fps, camera, orbit, hold, roundTrip: !!o.roundTrip };
}
/** the video's frames: hold assembled, explode, hold exploded [, assemble again, hold]; -> { n, at(i): plan time }.
 *  Frame i shows i / fps, except the last one, which always shows the end (fully exploded, or assembled again) */
function videoTimeline(total, o) {
  const len = o.hold + total + o.hold + (o.roundTrip ? total + o.hold : 0);
  const n = Math.max(2, Math.ceil(len * o.fps - 1e-9) + 1);
  const at = (i) => {
    let s = i >= n - 1 ? len : Math.min(i / o.fps, len);
    if (s < o.hold) return 0;
    s -= o.hold;
    if (s <= total) return s;
    s -= total;
    if (s < o.hold || !o.roundTrip) return total;
    s -= o.hold;
    return s <= total ? total - s : 0;
  };
  return { n, at, len };
}
/** where the video's camera is at frame progress f (0..1): from the view now, or fitted around everything the video
 *  shows (all frames, as the turn may show any side: a sphere), turning `orbit` degrees about the view's up */
function videoCameraPath(tab, o, steps, tl) {
  const cam = tab.camera, a = o.width / o.height;
  const up = cam.up.clone().normalize();
  let target = tab.target.clone(), off = cam.position.clone().sub(target), zoom = cam.zoom;
  if (o.camera === 'fit') {
    const box = new THREE.Box3(), b = new THREE.Box3(), v = new THREE.Vector3();
    const times = new Set();
    for (let i = 0; i < tl.n; i++) times.add(tl.at(i));
    for (const t of times) {
      const offs = EX.offsets(steps, t);
      for (const p of tab.parts) {
        if (!p.visible || !p.mesh.visible) continue;
        const d = offs.get(p);
        box.union(d ? b.copy(p.box).translate(v.set(d[0], d[1], d[2])) : p.box);
      }
    }
    if (box.isEmpty()) box.copy(tab.box);
    const s = box.getBoundingSphere(new THREE.Sphere()), r = Math.max(s.radius, tab.diag * 1e-4);
    const dir = off.lengthSq() > 0 ? off.clone().normalize() : new THREE.Vector3(1, -1, 0.8).normalize();
    target = s.center.clone();
    if (cam.isPerspectiveCamera) {
      const fov = THREE.MathUtils.degToRad(cam.fov), fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * a));
      off = dir.multiplyScalar((r / Math.sin(fit / 2)) * 1.06);
    } else {
      off = dir.multiplyScalar(Math.max(reachOf(tab), r * 2) * 2);
      zoom = Math.min(tab.diag, tab.diag * a) / (r * 1.06); // the orthographic frustum is ±tab.diag high (syncCameraAspect)
    }
  }
  const rad = THREE.MathUtils.degToRad(o.orbit);
  return (f) => ({ pos: target.clone().add(off.clone().applyAxisAngle(up, rad * f)), target, up, zoom });
}
/** draw one frame of the video: the tab's camera takes the video's view for this draw only */
function renderVideoFrame(tab, xr, st, o) {
  const cam = tab.camera, a = o.width / o.height;
  const keep = { pos: cam.position.clone(), quat: cam.quaternion.clone(), up: cam.up.clone(), zoom: cam.zoom, near: cam.near, far: cam.far,
    aspect: cam.aspect, l: cam.left, r: cam.right, t: cam.top, b: cam.bottom, target: tab.target.clone() };
  const edgeVis = tab.edgeObjs.map((e) => e.visible), bg = tab.scene.background, swapped = [];
  try {
    cam.up.copy(st.up); tab.target.copy(st.target); cam.position.copy(st.pos); cam.zoom = st.zoom;
    if (cam.isPerspectiveCamera) cam.aspect = a;
    else { const h = tab.diag; cam.left = -h * a; cam.right = h * a; cam.top = h; cam.bottom = -h; }
    cam.updateProjectionMatrix(); cam.lookAt(st.target); cam.updateMatrixWorld();
    if (cam.isPerspectiveCamera) updateClipRange(tab);
    const rc = viewCam(tab);
    for (const e of tab.edgeObjs) e.visible = true;
    tab.scene.background = xr.bg;
    // drawn with copies of the materials: a renderer leaves a listener on every material it draws until that material
    // is disposed, and the parts' own materials live as long as the tab (the copies go with the video)
    tab.scene.traverse((m) => {
      if (!m.material || Array.isArray(m.material)) return;
      let c = xr.mats.get(m.material);
      if (!c) { c = m.material.clone(); xr.mats.set(m.material, c); }
      swapped.push([m, m.material]);
      m.material = c;
    });
    xr.renderer.render(tab.scene, rc);
  } finally {
    for (const [m, mat] of swapped) m.material = mat;
    tab.scene.background = bg;
    tab.edgeObjs.forEach((e, i) => { e.visible = edgeVis[i]; });
    cam.position.copy(keep.pos); cam.quaternion.copy(keep.quat); cam.up.copy(keep.up); cam.zoom = keep.zoom; cam.near = keep.near; cam.far = keep.far;
    if (cam.isPerspectiveCamera) cam.aspect = keep.aspect; else { cam.left = keep.l; cam.right = keep.r; cam.top = keep.t; cam.bottom = keep.b; }
    tab.target.copy(keep.target);
    cam.updateProjectionMatrix(); cam.updateMatrixWorld();
  }
}
/** a renderer of the video's size, with the viewport's background (style.css #viewport) */
function makeVideoRenderer(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance', stencil: true });
  r.localClippingEnabled = true;
  r.setPixelRatio(1);
  r.setSize(w, h, false);
  const g = document.createElement('canvas');
  g.width = 4; g.height = 256;
  const c = g.getContext('2d'), grad = c.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#3a4250'); grad.addColorStop(1, '#1d2027');
  c.fillStyle = grad; c.fillRect(0, 0, 4, 256);
  const bg = new THREE.CanvasTexture(g);
  bg.colorSpace = THREE.SRGBColorSpace;
  const mats = new Map(); // tab material -> its copy for this renderer (see renderVideoFrame)
  return { renderer: r, canvas, bg, mats, dispose() { for (const c of mats.values()) c.dispose(); mats.clear(); bg.dispose(); r.dispose(); r.forceContextLoss(); } };
}
/** an H.264 encoder setting this browser takes for the size (high profile first) */
async function videoEncoderConfig(w, h, fps) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') throw new Error('이 브라우저는 영상 인코딩(WebCodecs)을 지원하지 않습니다. 최신 Edge나 Chrome을 사용하세요.');
  const bitrate = Math.round(Math.min(Math.max(w * h * fps * 0.12, 2e6), 60e6));
  for (const codec of ['avc1.640033', 'avc1.64002A', 'avc1.640028', 'avc1.4D4033', 'avc1.4D4028', 'avc1.42E033', 'avc1.42E028']) {
    const cfg = { codec, width: w, height: h, bitrate, framerate: fps, avc: { format: 'avc' }, latencyMode: 'quality' };
    try { const s = await VideoEncoder.isConfigSupported(cfg); if (s.supported) return { ...cfg, ...s.config, avc: { format: 'avc' } }; } catch { /* next */ }
  }
  throw new Error(`이 브라우저에서 ${w}×${h} H.264 영상을 인코딩할 수 없습니다. 해상도를 낮춰 보세요.`);
}
const yieldTask = () => new Promise((r) => setTimeout(r, 0)); // (frames of the window may be stopped: no rAF)
/** make the video of the tab's plan -> { blob, frames, duration, codec, width, height, fps }. job: { cancelled, onProgress } */
async function encodeExplodeVideo(tab, o, job) {
  const ex = exState(tab), steps = ex.steps;
  const total = EX.duration(steps);
  if (!total) throw new Error('분해도 단계가 없습니다. 먼저 단계를 추가하세요.');
  const why = explodeBlock(tab);
  if (why) throw new Error(why);
  const cfg = await videoEncoderConfig(o.width, o.height, o.fps);
  if (job.cancelled) throw new Error(VIDEO_CANCELLED);
  const tl = videoTimeline(total, o);
  const path = videoCameraPath(tab, o, steps, tl);
  const was = { t: ex.t, sel: [...tab.selection], hover: tab.hover };
  let xr = null, encoder = null;
  try { // (everything from here is undone however it ends: done, failed, cancelled, or the renderer or encoder not made)
    stopExplode(tab);
    // no selection or hover tint in the video
    tab.selection.clear(); tab.hover = null;
    for (const p of new Set([...was.sel, was.hover].filter(Boolean))) applyPart(tab, p);
    if (tab.edgeDirty) rebuildEdges(tab);
    xr = makeVideoRenderer(o.width, o.height);
    const samples = [];
    let desc = null, failure = null;
    encoder = new VideoEncoder({
      output: (chunk, meta) => {
        const d = meta && meta.decoderConfig && meta.decoderConfig.description;
        if (d) desc = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice() : new Uint8Array(d).slice();
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        samples.push({ data, key: chunk.type === 'key', timestamp: chunk.timestamp });
      },
      error: (e) => { failure = e; },
    });
    encoder.configure(cfg);
    const frameUs = 1e6 / o.fps;
    let lastYield = performance.now();
    for (let i = 0; i < tl.n; i++) {
      if (job.cancelled) throw new Error(VIDEO_CANCELLED);
      if (failure) throw failure;
      ex.t = tl.at(i);
      applyExplode(tab);
      if (tab.edgeDirty) rebuildEdges(tab);
      renderVideoFrame(tab, xr, path(i / (tl.n - 1)), o);
      const vf = new VideoFrame(xr.canvas, { timestamp: Math.round(i * frameUs), duration: Math.round(frameUs) });
      try { encoder.encode(vf, { keyFrame: i % (o.fps * 2) === 0 }); } finally { vf.close(); }
      while (encoder.encodeQueueSize > 4 && !failure && !job.cancelled) await new Promise((r) => setTimeout(r, 4));
      if (job.onProgress) job.onProgress(i + 1, tl.n);
      if (performance.now() - lastYield > 40) { await yieldTask(); lastYield = performance.now(); }
    }
    await encoder.flush();
    if (failure) throw failure;
    if (job.cancelled) throw new Error(VIDEO_CANCELLED);
    if (samples.length !== tl.n) throw new Error(`인코더가 ${tl.n}프레임 중 ${samples.length}프레임만 돌려주었습니다.`);
    const parts = Mp4Mux.mux({ width: o.width, height: o.height, fps: o.fps, description: desc, samples });
    const blob = new Blob(parts, { type: 'video/mp4' });
    return { blob, frames: tl.n, duration: tl.n / o.fps, codec: cfg.codec, width: o.width, height: o.height, fps: o.fps };
  } finally {
    try { if (encoder && encoder.state !== 'closed') encoder.close(); } catch { /* closed */ }
    if (xr) xr.dispose();
    if (!tab.closed) {
      ex.t = was.t;
      applyExplode(tab);
      for (const p of was.sel) if (tab.parts.includes(p)) tab.selection.add(p);
      if (was.hover && tab.parts.includes(was.hover)) tab.hover = was.hover;
      for (const p of new Set([...was.sel, was.hover].filter(Boolean))) if (tab.parts.includes(p)) applyPart(tab, p);
      requestRender();
    }
  }
}
const VIDEO_CANCELLED = '영상 만들기를 취소했습니다.';
/** save a finished video: the local server writes it (dir, name). The job's cancel aborts the upload (the server then
 *  drops its temporary file) */
async function saveVideoBlob(blob, dir, name, overwrite, job) {
  let r;
  try {
    r = await fetch('/api/save/video', { method: 'POST', cache: 'no-store', body: blob, signal: job && job.ac.signal,
      headers: { 'X-StepViewer': '1', 'Content-Type': 'application/octet-stream', 'X-Save-Dir': encodeURIComponent(dir), 'X-Save-Name': encodeURIComponent(name), ...(overwrite ? { 'X-Overwrite': '1' } : {}) } });
  } catch (e) { if (job && job.cancelled) throw new Error(VIDEO_CANCELLED); throw e; }
  return r.json();
}
/** web: write the video through the file handle the user picked; a cancel aborts the write (nothing is kept) */
async function saveVideoWeb(blob, handle, job) {
  if (job.cancelled) throw new Error(VIDEO_CANCELLED);
  const w = await handle.createWritable();
  const stop = () => { w.abort().catch(() => {}); };
  job.ac.signal.addEventListener('abort', stop);
  try {
    if (job.cancelled) throw new Error(VIDEO_CANCELLED);
    await w.write(blob);
    if (job.cancelled) throw new Error(VIDEO_CANCELLED);
    await w.close();
  } catch (e) {
    try { await w.abort(); } catch { /* closed or aborted */ }
    throw job.cancelled ? new Error(VIDEO_CANCELLED) : e;
  } finally { job.ac.signal.removeEventListener('abort', stop); }
}
/** a video job: from checking where it goes to having saved it, one at a time. While it runs the window is covered
 *  (the dialog, or a busy cover when automation started it) and everything that would change the tab is refused:
 *  commands, files opened or dropped, keys (Esc cancels) */
function beginVideoJob(tab, onProgress = null) {
  if (videoJob) throw new Error('이미 영상을 만들고 있습니다.');
  const busy = videoBlock(tab);
  if (busy) throw new Error(busy);
  // a part or handle being dragged ends where it is now (its pointer is captured: the cover would not stop it), and the
  // press is no click any more
  if (placeReady) endDrags();
  down = null; clearTimeout(longPressTimer);
  const job = videoJob = { tab, cancelled: false, onProgress, ac: new AbortController() };
  syncVideoBusy();
  return job;
}
function endVideoJob(job) {
  if (videoJob !== job) return;
  videoJob = null;
  syncVideoBusy();
  for (const [list, group, into] of videoOpenLater.splice(0)) openServerFiles(list, group, into && !into.closed ? into : null); // files sent meanwhile
}
/** cancel a job (by default the one running): its encoding stops, its upload is aborted */
function cancelVideo(job = videoJob) { if (job && !job.cancelled) { job.cancelled = true; job.ac.abort(); } }
/** why the tab's video cannot be made now ('' when it can): parts still being added or placed would change the model
 *  while it is filmed (their files are read in the background) */
function videoBlock(tab) {
  if (autoJob) return '자동 분해 순서를 찾는 중입니다. 끝나거나 중지한 뒤 다시 시도하세요.';
  if (tab.imports) return '부품을 추가하는 중입니다. 다 불러온 뒤 다시 시도하세요.';
  if (placeReady && place.placing && place.placing.tab === tab) return '추가한 부품의 위치를 먼저 정하세요 (클릭: 놓기, Esc: 취소).';
  return explodeBlock(tab);
}
/** the cover while a job runs without the dialog (automation) */
function syncVideoBusy() {
  const show = !!videoJob && $('videoDlg').classList.contains('hidden');
  $('videoBusy').classList.toggle('hidden', !show);
  if (show) $('videoBusyText').textContent = `${videoJob.tab.name}: 분해도 영상을 만드는 중… (Esc: 취소)`;
}
/** encode only (tests): -> the video */
async function runVideoJob(tab, o, onProgress) {
  const job = beginVideoJob(tab, onProgress);
  try { return await encodeExplodeVideo(tab, o, job); } finally { endVideoJob(job); }
}

// ---- the dialog
function vidMsg(text, kind = '') { const m = $('vidMsg'); m.textContent = text; m.classList.toggle('err', kind === 'err'); m.classList.toggle('ok', kind === 'ok'); }
function dialogVideoOptions() {
  const [width, height] = VIDEO_SIZES[$('vidSize').value];
  return videoOptions({ width, height, fps: Number($('vidFps').value), camera: $('vidCam').value, orbit: Number($('vidOrbit').value || 0),
    hold: Number($('vidHold').value || 0), roundTrip: $('vidRound').checked });
}
function syncVideoInfo() {
  const tab = active;
  if (!tab || !tab.explode) return;
  try {
    const o = dialogVideoOptions(), tl = videoTimeline(EX.duration(tab.explode.steps), o);
    $('vidInfo').textContent = `${tab.name} · 분해도 ${tab.explode.steps.length}단계 · 영상 ${fmt(tl.n / o.fps, 1)}초, ${tl.n}프레임 (${o.width}×${o.height}, ${o.fps} fps)`;
  } catch (e) { $('vidInfo').textContent = e.message; }
}
async function openVideoDialog() {
  const tab = active;
  if (!tab || tab.loading) return;
  if (!tab.explode || !tab.explode.steps.length) { toast('먼저 분해도 단계를 추가하세요.'); return; }
  const why = videoBlock(tab);
  if (why) { toast(why, true); return; }
  for (const [id, k] of [['vidSize', 'sv.vidSize'], ['vidFps', 'sv.vidFps'], ['vidCam', 'sv.vidCam']]) { const v = lsGet(k); if (v && [...$(id).options].some((x) => x.value === v)) $(id).value = v; }
  const base = (tab.name || 'model').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'model';
  $('vidName').value = `${base}_분해도.mp4`;
  $('vidDirRow').classList.toggle('hidden', !LOCAL_SERVER);
  $('vidWebNote').classList.toggle('hidden', LOCAL_SERVER);
  $('vidProg').classList.add('hidden');
  vidMsg('');
  $('btnVidCreate').disabled = false;
  $('btnVidClose').textContent = '닫기';
  syncVideoInfo();
  if (LOCAL_SERVER) { // filled before the dialog shows (nothing typed into it can be overwritten afterwards)
    let dir = lsGet('sv.vidDir') || tab.srcDir || '';
    if (!dir) { try { dir = (await (await saveFetch('/api/save/defaults')).json()).dir || ''; } catch { /* ignore */ } }
    $('vidDir').value = dir;
  }
  if (active !== tab || videoJob) return; // (changed while it asked)
  $('videoDlg').classList.remove('hidden');
}
function closeVideoDialog() { if (videoJob) { cancelVideo(); return; } $('videoDlg').classList.add('hidden'); }
async function createVideo() {
  const tab = active;
  if (!tab || videoJob) return;
  let o, name = $('vidName').value.trim(), dir = '';
  try { o = dialogVideoOptions(); } catch (e) { vidMsg(e.message, 'err'); return; }
  if (!name) { vidMsg('파일 이름을 입력하세요.', 'err'); return; }
  if (!/\.mp4$/i.test(name)) name += '.mp4';
  if (/[\\/:*?"<>|]/.test(name)) { vidMsg('파일 이름에 \\ / : * ? " < > | 는 쓸 수 없습니다.', 'err'); return; }
  if (LOCAL_SERVER) {
    dir = $('vidDir').value.trim();
    if (!dir) { vidMsg('저장 폴더를 입력하거나 찾아보기로 고르세요.', 'err'); return; }
  }
  let handle = null;
  if (!LOCAL_SERVER && window.showSaveFilePicker) { // (needs the click: before anything is awaited)
    try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'MP4', accept: { 'video/mp4': ['.mp4'] } }] }); } catch (e) { if (e && e.name === 'AbortError') return; }
  }
  if (videoJob || active !== tab) return;
  let job;
  try { job = beginVideoJob(tab, (i, n) => { $('vidProg').value = i / n; vidMsg(`영상을 만드는 중… ${i} / ${n} 프레임`); }); } catch (e) { vidMsg(e.message, 'err'); return; }
  $('btnVidCreate').disabled = true;
  $('btnVidClose').textContent = '취소';
  const t0 = performance.now();
  try {
    let overwrite = false;
    if (LOCAL_SERVER) { // where it goes is settled before the work (asking about an existing file afterwards would waste it)
      let c;
      try { c = await (await saveFetch('/api/save/video-check', { method: 'POST', body: JSON.stringify({ dir, name }), signal: job.ac.signal })).json(); }
      catch (e) { throw new Error(job.cancelled ? VIDEO_CANCELLED : `저장 위치를 확인하지 못했습니다: ${e.message || e}`); }
      if (c.error) throw new Error(c.error);
      if (c.exists) { if (!window.confirm(`${name} 파일이 이미 있습니다. 덮어쓸까요?`)) throw new Error('저장을 취소했습니다.'); overwrite = true; }
    }
    lsSet('sv.vidSize', $('vidSize').value); lsSet('sv.vidFps', $('vidFps').value); lsSet('sv.vidCam', $('vidCam').value);
    $('vidProg').classList.remove('hidden');
    $('vidProg').value = 0;
    vidMsg('영상을 만드는 중…');
    const v = await encodeExplodeVideo(tab, o, job);
    vidMsg('저장하는 중…');
    let where = name;
    if (LOCAL_SERVER) {
      const r = await saveVideoBlob(v.blob, dir, name, overwrite, job);
      if (!r.ok) throw new Error(r.error || '저장하지 못했습니다.');
      lsSet('sv.vidDir', dir);
      where = r.path;
    } else if (handle) await saveVideoWeb(v.blob, handle, job);
    else {
      if (job.cancelled) throw new Error(VIDEO_CANCELLED);
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(v.blob), download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    $('vidProg').value = 1;
    vidMsg(`저장했습니다: ${where} (${fmt(v.duration, 1)}초, ${v.blob.size >= 1048576 ? `${(v.blob.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(v.blob.size / 1024))} KB`}, ${fmt((performance.now() - t0) / 1000, 1)}초 걸림)`, 'ok');
    toast(`분해도 영상을 저장했습니다: ${where}`);
  } catch (e) {
    vidMsg(e.message || String(e), 'err');
  } finally {
    endVideoJob(job);
    $('btnVidCreate').disabled = false;
    $('btnVidClose').textContent = '닫기';
  }
}
$('btnExVideo').onclick = openVideoDialog;
$('btnVideoBusyCancel').onclick = () => cancelVideo();
$('btnVidCreate').onclick = createVideo;
$('btnVidClose').onclick = closeVideoDialog;
for (const id of ['vidSize', 'vidFps', 'vidCam', 'vidOrbit', 'vidHold', 'vidRound']) $(id).addEventListener('input', syncVideoInfo);
$('vidName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createVideo(); } });
$('btnVidBrowse').onclick = async () => {
  $('btnVidBrowse').disabled = true;
  vidMsg('폴더 선택 창을 여는 중…');
  try {
    const r = await (await saveFetch('/api/save/pick-folder', { method: 'POST', body: JSON.stringify({ initial: $('vidDir').value.trim() }) })).json();
    if (r.path) $('vidDir').value = r.path;
    vidMsg('');
  } catch (e) { vidMsg(`폴더 선택 창을 열지 못했습니다: ${e.message || e}`, 'err'); }
  finally { $('btnVidBrowse').disabled = false; }
};

// ---------------------------------------------------------------- keyboard
window.addEventListener('keydown', (e) => {
  if (videoJob) { if (e.key === 'Escape') cancelVideo(); e.preventDefault(); return; } // making a video: only Esc (cancel)
  if (e.key === 'Escape' && !$('videoDlg').classList.contains('hidden')) { e.preventDefault(); closeVideoDialog(); return; }
  if (e.key === 'Escape' && !$('dxfDlg').classList.contains('hidden')) { e.preventDefault(); closeDxfDialog(); return; }
  if (e.key === 'Escape' && $('topExtra').classList.contains('open')) { closeMore(); return; }
  if (e.key === 'Escape' && document.body.classList.contains('drawer-open')) { setDrawer(false); return; }
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox' && e.target.type !== 'color' || e.target.tagName === 'SELECT') return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && k === 'o') { e.preventDefault(); openDialog(); return; }
  if (e.ctrlKey && k === 'w') { e.preventDefault(); if (active) closeTab(active); return; }
  if (e.ctrlKey && e.key === 'Tab') {
    e.preventDefault();
    if (tabs.length > 1) activateTab(tabs[(tabs.indexOf(active) + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length]);
    return;
  }
  if (e.key === '?') { $('help').classList.toggle('hidden'); return; }
  if (e.key === 'Escape') {
    if (!ctxMenu.classList.contains('hidden')) { closeContextMenu(); return; }
    if (!$('help').classList.contains('hidden')) { $('help').classList.add('hidden'); return; }
    if (!$('updateDlg').classList.contains('hidden')) { if (!updBusy) $('updateDlg').classList.add('hidden'); return; }
    if (!$('dxfDlg').classList.contains('hidden')) { closeDxfDialog(); return; }
    if (place.placing) { cancelPlacing(); return; }
    if (active?.pending) cancelPending();
    else if (active?.entities?.length) setEntities(active, []);
    else if (mode !== 'select') setMode('select');
    else selectParts([]);
    return;
  }
  if (!active || active.loading) return;
  if (e.ctrlKey || e.altKey || e.metaKey) {
    if (e.ctrlKey && k === '1') setView(active, 'back');
    else if (e.ctrlKey && k === '3') setView(active, 'left');
    else if (e.ctrlKey && k === '7') setView(active, 'bottom');
    else if (e.ctrlKey && k === 'a') { e.preventDefault(); selectParts(active.parts.filter((p) => p.visible)); }
    else if (e.ctrlKey && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(active); else undo(active); }
    else if (e.ctrlKey && k === 'y') { e.preventDefault(); redo(active); }
    return;
  }
  switch (k) {
    case 'f': case 'home': fitSelection(); break;
    case 'h': if (e.shiftKey) showAll(); else hideSelected(); break;
    case 'i': isolateSelected(); break;
    case 's': setMode('select'); break;
    case 'd': setMode('distance'); break;
    case 'a': setMode('angle'); break;
    case 'r': setMode('radius'); break;
    case 'g': setMode('face'); break;
    case 'm': setMode(mode === 'move' ? 'select' : 'move'); break;
    case 'x': $('btnSection').click(); break;
    case 'j': if (!active.robot) return; toggleJointPanel(); break;
    case 'b': toggleExplodePanel(); break;
    case 'e': $('btnEdges').click(); break;
    case 'o': $('btnOrigin').click(); break;
    case 'p': toggleProjection(); break;
    case '0': setView(active, 'iso'); break;
    case '1': setView(active, 'front'); break;
    case '3': setView(active, 'right'); break;
    case '7': setView(active, 'top'); break;
    case 'c':
      if (!e.shiftKey) return;
      cancelPending();
      if (active.measures.length) record(active);
      clearMeasures(active);
      if (active.entities) setEntities(active, []);
      selectParts([]);
      break;
    case 'delete': case 'backspace':
      if (active.measures.length) { record(active); removeMeasure(active, active.measures[active.measures.length - 1]); }
      break;
    default: return;
  }
  e.preventDefault();
});

// ---------------------------------------------------------------- files: button, drag & drop, server push
/** files the local server can read by path (command line, Explorer, native dialog, MCP). References (assembly parts,
 *  URDF meshes) come from next to the file or from the files given together.
 *  @param group true for a pick (open dialog, MCP): files picked together with an assembly/URDF only serve as its
 *  references, like a drop. false (command line, Explorer "Open"): every file gets its own tab, as before. */
function openServerFiles(list, group = true, into = null) {
  if (videoJob) { videoOpenLater.push([list, group, into]); toast('영상을 다 만든 뒤에 파일을 엽니다.'); return []; } // (Explorer, command line)
  const hasUrdf = group && list.some((f) => isUrdf(f.name)), hasAsm = group && list.some((f) => isAsm(f.name));
  const isRef = (f) => (hasUrdf && MESH_REF.test(f.name)) || (hasAsm && !isAsm(f.name) && !isUrdf(f.name) && !MESH_REF.test(f.name));
  const refs = list.filter(isRef).length;
  if (refs) toast(`${hasUrdf && hasAsm ? 'URDF·조립품' : hasUrdf ? 'URDF' : '조립품'}과 함께 고른 파일 ${refs}개는 참조용으로만 사용합니다.`);
  const batch = { parts: [] };
  return list.filter((x) => !isRef(x)).map((f) => {
    // closing the tab (by the user, or a cancelled automation command) stops its downloads too
    const ctl = new AbortController(), signal = ctl.signal;
    const get = (u) => fetch(u, { signal });
    return (into ? (n, g, z, res) => importBuffer(into, n, g, z, res, batch) : loadBuffer)(f.name, async (job) => { // job: the new tab, or an import
      job.abortLoad = () => ctl.abort();
      if (f.dir) job.srcDir = f.dir;
      const r = await get(`/api/file/${f.id}`);
      if (!r.ok) throw new Error(`파일을 읽을 수 없습니다 (${r.status})`);
      return r.arrayBuffer();
    }, f.size, async (want) => {
      if (signal.aborted) return null;
      const sibling = async (only) => {
        const r = await get(`/api/sibling/${f.id}?name=${encodeURIComponent(want)}&only=${only}`);
        return r.status === 200 ? r.arrayBuffer() : null;
      };
      // 1. exactly what the reference names, next to the opened file (package:// and relative paths resolved)
      const exact = await sibling('exact');
      if (exact) return exact;
      // 2. the files chosen together (they may sit in a folder the lookup never searches)
      const hit = pickedRef(list, f, want);
      if (hit) {
        const h = await get(`/api/file/${hit.id}`);
        if (h.ok) return h.arrayBuffer();
      }
      // 3. only then a file that merely has the same (or a suffixed) name next to the opened one
      return sibling('fallback');
    });
  });
}
/** the file chosen together with `owner` that a reference means: same name (see matchRefName); among several,
 *  the one whose path ends with most of the reference path (package://pkg/meshes/x.stl), then the owner's folder */
function pickedRef(list, owner, want) {
  const cands = list.filter((f) => f !== owner && matchRefName([f.name], want));
  if (cands.length < 2) return cands[0] || null;
  const segs = (s) => s.replace(/^package:\/\//i, '').replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
  const ref = segs(want);
  const score = (f) => {
    const p = segs(`${f.dir || ''}/${f.name}`);
    let k = 0;
    while (k < ref.length && k < p.length && ref[ref.length - 1 - k] === p[p.length - 1 - k]) k++;
    return k * 2 + (f.dir === owner.dir ? 1 : 0);
  };
  const ranked = cands.map((f) => [score(f), f]).sort((a, b) => b[0] - a[0]);
  if (ranked[0][0] === ranked[1][0]) {
    toast(`${owner.name}: '${refBase(want)}'에 맞는 파일이 여러 개입니다. 경로가 가장 가까운 첫 번째 파일을 사용합니다.`, true);
  }
  return ranked[0][1];
}
/** '열기': the desktop app shows the Windows dialog (real paths -> referenced files are found next to the
 *  chosen one); the web version, or a failed dialog, falls back to the browser's file input */
let pickBusy = false, nativePickFailed = false;
let pickInto = null; // the tab the browser picker's files are added to (부품 추가)
/** @param into a loaded tab: the chosen files' parts are added to it (부품 추가) */
async function openDialog(into = null) {
  if (into && (into.closed || into.loading)) return;
  // the browser picker only opens right inside a click: after a failed round trip it may be blocked, so a
  // failure makes the next click (only that one) open the browser picker; the click after tries Windows again
  if (!LOCAL_SERVER || nativePickFailed) { nativePickFailed = false; pickInto = into; $(into ? 'addInput' : 'fileInput').click(); return; }
  if (pickBusy) return;
  pickBusy = true;
  try {
    const res = await fetch('/api/pick-files', { method: 'POST', cache: 'no-store', headers: { 'X-StepViewer': '1' } });
    if (!res.ok) throw new Error(String(res.status));
    const r = await res.json();
    if (r.busy) { toast('파일 선택 창이 이미 열려 있습니다.'); return; }
    if (r.unavailable) throw new Error('unavailable');
    for (const n of r.skipped || []) toast(`지원하지 않는 형식: ${n}`, true);
    if (into && into.closed) return; // the tab to add to was closed while the dialog was open
    if (r.files && r.files.length) openServerFiles(r.files, true, into);
  } catch {
    nativePickFailed = true;
    toast('Windows 파일 선택 창을 열지 못했습니다. 다시 누르면 브라우저 파일 선택 창이 열립니다 (메시·부품 파일은 함께 선택하세요).', true);
  } finally { pickBusy = false; }
}
$('btnOpen').onclick = () => openDialog();
$('btnOpen2').onclick = () => openDialog();
$('fileInput').onchange = (e) => { openFiles([...e.target.files]); e.target.value = ''; };
$('addInput').addEventListener('cancel', () => { pickInto = null; }); // picker closed without files
$('addInput').onchange = (e) => {
  const into = pickInto && !pickInto.closed && !pickInto.loading ? pickInto : null;
  pickInto = null;
  if (into) openFiles([...e.target.files], into);
  e.target.value = '';
};
$('btnAddPart').onclick = () => openDialog(active);
$('btnAddPart2').onclick = () => { closeMore(); openDialog(active); };
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('dropOverlay').classList.remove('hidden'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropOverlay').classList.add('hidden'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('dropOverlay').classList.add('hidden');
  openFiles([...e.dataTransfer.files]);
});
$('btnHelp').onclick = () => $('help').classList.remove('hidden');

// ---------------------------------------------------------------- phone layout (see the compact media query in style.css)
const COMPACT = window.matchMedia('(max-width: 820px), (max-height: 520px) and (max-width: 1000px)');
function setDrawer(open) {
  document.body.classList.toggle('drawer-open', open);
  $('btnTree').classList.toggle('on', open);
}
function closeMore() { $('topExtra').classList.remove('open'); $('btnMore').classList.remove('on'); }
$('btnTree').onclick = () => { closeMore(); setDrawer(!document.body.classList.contains('drawer-open')); };
$('drawerBackdrop').onclick = () => setDrawer(false);
$('btnMore').onclick = () => { const open = !$('topExtra').classList.contains('open'); setDrawer(false); $('topExtra').classList.toggle('open', open); $('btnMore').classList.toggle('on', open); };
$('topExtra').addEventListener('click', (e) => { if (COMPACT.matches && e.target.closest('button')) closeMore(); });
window.addEventListener('pointerdown', (e) => { if (!e.target.closest('#topExtra, #btnMore')) closeMore(); }, true);
COMPACT.addEventListener('change', () => { setDrawer(false); closeMore(); });
// phones: a panel's title folds it to one line
const foldTitles = [...document.querySelectorAll('.floating > .panel-head > span:first-child')];
function toggleFold(t) {
  if (!COMPACT.matches) return;
  const p = t.closest('.floating');
  p.classList.toggle('collapsed');
  t.setAttribute('aria-expanded', String(!p.classList.contains('collapsed')));
}
function syncFoldTitles() {
  for (const t of foldTitles) {
    if (COMPACT.matches) {
      t.setAttribute('role', 'button'); t.tabIndex = 0;
      t.setAttribute('aria-expanded', String(!t.closest('.floating').classList.contains('collapsed')));
    } else {
      t.removeAttribute('role'); t.removeAttribute('tabindex'); t.removeAttribute('aria-expanded');
      t.closest('.floating').classList.remove('collapsed');
    }
  }
}
for (const t of foldTitles) {
  t.addEventListener('click', () => toggleFold(t));
  t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFold(t); } });
}
syncFoldTitles();
COMPACT.addEventListener('change', syncFoldTitles);
// the tool row scrolls sideways on phones: fade the side that has more tools
const toolbarEl = $('toolbar');
function syncToolbarFade() {
  const max = toolbarEl.scrollWidth - toolbarEl.clientWidth;
  toolbarEl.classList.toggle('more-right', max > 2 && toolbarEl.scrollLeft < max - 2);
  toolbarEl.classList.toggle('more-left', max > 2 && toolbarEl.scrollLeft > 2);
}
toolbarEl.addEventListener('scroll', syncToolbarFade, { passive: true });
// panels at the top start below the toolbar, however many rows it wraps into
function syncToolbarSize() { syncToolbarFade(); viewportEl.style.setProperty('--tb-bottom', `${toolbarEl.offsetTop + toolbarEl.offsetHeight}px`); }
new ResizeObserver(syncToolbarSize).observe(toolbarEl);

// ---------------------------------------------------------------- update check / self update
// The local server asks GitHub for the latest release; the update downloads the new exe, swaps it in and
// restarts. This window then waits for the new server and reloads itself.
const updFetch = (u, o = {}) => fetch(u, { cache: 'no-store', ...o, headers: { 'X-StepViewer': '1', ...(o.headers || {}) } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let updBusy = false;
function updMsg(text, err = false) { const m = $('updMsg'); m.textContent = text; m.classList.toggle('err', err); }
async function checkUpdate() {
  if (updBusy) return;
  $('updLatest').textContent = '확인 중…';
  $('btnUpdApply').disabled = true;
  updMsg('');
  try {
    const r = await (await updFetch('/api/update/check')).json();
    $('updCurrent').textContent = r.current || '-';
    if (r.url) $('updLink').href = r.url;
    if (r.error) { $('updLatest').textContent = '-'; updMsg(r.error, true); return; }
    $('updLatest').textContent = r.latest;
    if (!r.newer) updMsg('최신 버전을 사용 중입니다.');
    else if (!r.canUpdate) updMsg(`새 버전 ${r.latest}이(가) 있지만 자동 업데이트할 수 없습니다: ${r.reason || ''} 릴리즈 페이지에서 받아 주세요.`, true);
    else {
      updMsg(`새 버전 ${r.latest}이(가) 있습니다. 업데이트하면 프로그램이 다시 시작되며 열려 있는 파일은 닫힙니다.`);
      $('btnUpdApply').disabled = false;
    }
  } catch (e) {
    $('updLatest').textContent = '-';
    updMsg(`업데이트 정보를 가져오지 못했습니다: ${e.message || e}`, true);
  }
}
async function applyUpdate() {
  if (updBusy) return;
  updBusy = true;
  for (const b of ['btnUpdApply', 'btnUpdCheck']) $(b).disabled = true;
  $('updProgress').classList.remove('hidden');
  $('updBar').style.width = '0%';
  updMsg('새 버전을 받는 중…');
  let oldPid = null;
  try { oldPid = (await (await fetch('/api/hello', { cache: 'no-store' })).json()).pid; } catch { /* ignore */ }
  try {
    await updFetch('/api/update/start', { method: 'POST' });
    let restarting = 0;
    $('btnUpdClose').textContent = '취소';
    $('btnUpdClose').disabled = false;
    for (;;) {
      await sleep(400);
      let st = null;
      try { st = await (await updFetch('/api/update/status')).json(); } catch { st = null; }
      if (!st) { if (restarting) break; continue; } // the old server is gone once it hands over
      if (restarting && Date.now() - restarting > 20000) throw new Error('다시 시작이 끝나지 않았습니다.');
      $('btnUpdClose').disabled = st.phase !== 'downloading';
      if (st.phase === 'downloading' && st.total) {
        $('updBar').style.width = `${Math.min(100, (st.received / st.total) * 100).toFixed(1)}%`;
        updMsg(`새 버전 ${st.version} 받는 중… ${(st.received / 1048576).toFixed(1)} / ${(st.total / 1048576).toFixed(1)} MB`);
      } else if (st.phase === 'verifying') {
        $('updBar').style.width = '100%';
        updMsg(`받은 파일 확인 중…`);
      } else if (st.phase === 'error') {
        updMsg(st.error || '업데이트에 실패했습니다.', true);
        $('updProgress').classList.add('hidden');
        updDone();
        return;
      } else if (st.phase === 'restarting') {
        if (!restarting) restarting = Date.now();
        $('updBar').style.width = '100%';
        updMsg(`${st.version}(으)로 다시 시작하는 중…`);
      }
    }
    // wait for the new version's server, then load its app
    for (const t0 = Date.now(); Date.now() - t0 < 30000;) {
      await sleep(700);
      try {
        const h = await (await fetch('/api/hello', { cache: 'no-store' })).json();
        if (h && h.pid !== oldPid) { location.href = '/'; return; }
      } catch { /* not up yet */ }
    }
    updMsg('새 버전이 시작되지 않았습니다. 이 창을 닫고 StepViewer를 다시 실행해 주세요.', true);
  } catch (e) {
    updMsg(`업데이트에 실패했습니다: ${e.message || e}`, true);
    $('updProgress').classList.add('hidden');
    updDone();
  }
}
function updDone() {
  updBusy = false;
  $('btnUpdCheck').disabled = false;
  $('btnUpdClose').disabled = false;
  $('btnUpdClose').textContent = '닫기';
}
$('btnUpdate').onclick = () => { $('updateDlg').classList.remove('hidden'); checkUpdate(); };
$('btnUpdCheck').onclick = checkUpdate;
$('btnUpdApply').onclick = applyUpdate;
$('btnUpdClose').onclick = () => {
  if (updBusy) { updFetch('/api/update/cancel', { method: 'POST' }).catch(() => {}); return; } // '취소' while downloading
  $('updateDlg').classList.add('hidden');
};
if (WEB_BUILD) { // web version: no updater (always current); offer the desktop app instead
  $('btnUpdate').textContent = '데스크톱 앱 받기';
  $('btnUpdate').title = 'Windows용 StepViewer.exe 받기 (파일 더블클릭으로 열기 지원)';
  $('btnUpdate').onclick = () => window.open('https://github.com/David-K6/StepViewer/releases/latest', '_blank', 'noopener');
} else if (!LOCAL_SERVER) $('btnUpdate').classList.add('hidden');
$('btnHelpClose').onclick = () => $('help').classList.add('hidden');

function connectServer() {
  if (!LOCAL_SERVER) return;
  // the id ties the goodbye beacon to this window's event stream (server: closed vs. merely dropped)
  const cid = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const es = new EventSource(`/api/events?cid=${cid}`);
  let bootVersion = null;
  es.addEventListener('open', async () => {
    try {
      const h = await (await fetch('/api/hello', { cache: 'no-store' })).json();
      if (bootVersion === null) bootVersion = h.version;
      else if (h.version !== bootVersion) location.href = '/';
    } catch { /* ignore */ }
  });
  es.addEventListener('openfiles', (ev) => openServerFiles(JSON.parse(ev.data), false)); // command line / Explorer: a tab each
  es.addEventListener('focus', () => window.focus());
  // automation (MCP): the server sends a command to the window used last, the result goes back by POST
  const running = new Map(); // command id -> { cancelled, onCancel: [] }
  es.addEventListener('rpc-cancel', (ev) => { // the caller gave up: undo what the command started (loading tabs)
    const run = running.get(JSON.parse(ev.data).id);
    if (!run || run.cancelled) return;
    run.cancelled = true;
    for (const f of run.onCancel) f();
  });
  es.addEventListener('rpc', async (ev) => {
    const { id, cmd, args } = JSON.parse(ev.data);
    const run = { cancelled: false, onCancel: [] };
    running.set(id, run);
    let body;
    try { body = { id, ok: true, result: await runCommand(cmd, args || {}, run) }; } catch (e) { body = { id, ok: false, error: e && e.message ? e.message : String(e) }; }
    // the command stays cancellable until the server has taken its result: a cancel that crosses the
    // result on the way, or a result the server no longer waits for (404), undo it the same way
    if (!run.cancelled) {
      let taken = false;
      try {
        const r = await fetch('/api/rpc/result', { method: 'POST', cache: 'no-store', headers: { 'X-StepViewer': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        taken = r.status === 204;
      } catch { /* server gone */ }
      if (!taken && !run.cancelled) { run.cancelled = true; for (const f of run.onCancel) f(); }
    }
    running.delete(id);
  });
  const used = () => { try { navigator.sendBeacon(`/api/active?cid=${cid}`); } catch { /* ignore */ } };
  window.addEventListener('focus', used);
  window.addEventListener('pagehide', () => { try { navigator.sendBeacon(`/api/bye?cid=${cid}`); } catch { /* ignore */ } });
}

// ---------------------------------------------------------------- automation commands (MCP, see mcp.js)
// Everything works without animation frames: a minimized window gets none.
const r3 = (v) => Math.round(v * 1000) / 1000;
const boxOut = (b) => (b.isEmpty() ? null : { min: b.min.toArray().map(r3), max: b.max.toArray().map(r3), size: b.getSize(new THREE.Vector3()).toArray().map(r3) });
function cmdTab(sel, needReady = true) {
  const none = sel === undefined || sel === null || sel === '';
  let t;
  if (none) t = active;
  else if (typeof sel === 'number') t = tabs[sel];
  else if (/^#\d+$/.test(String(sel))) t = tabs[Number(String(sel).slice(1))];
  else t = tabs.find((x) => x.name === sel) || tabs.find((x) => x.name.toLowerCase() === String(sel).toLowerCase());
  if (!t) throw new Error(none ? '열린 탭이 없습니다.' : `탭을 찾을 수 없습니다: ${sel}`);
  if (needReady && t.loading) throw new Error(`${t.name}: 아직 불러오는 중입니다.`);
  if (videoJob && t !== active) throw new Error('영상을 만드는 동안에는 다른 탭으로 바꿀 수 없습니다.');
  if (t !== active) activateTab(t);
  return t;
}
function tabSummary(t) {
  return { index: tabs.indexOf(t), name: t.name, active: t === active, loading: !!t.loading, parts: t.parts.length, triangles: t.triCount,
    robot: t.robot ? { name: t.robot.name, joints: t.robot.ui.length } : null, box_mm: t.loading ? null : boxOut(t.box),
    missing: t.missing || [], loadInfo: t.loadInfo || '' };
}
function cmdParts(t, names) {
  if (!Array.isArray(names) || !names.length) throw new Error('parts: 부품(또는 링크) 이름 목록이 필요합니다.');
  const out = new Set(), unknown = [];
  for (const n of names) {
    const hits = t.parts.filter((p) => p.name === n || p.link === n);
    if (hits.length) hits.forEach((p) => out.add(p)); else unknown.push(n);
  }
  if (unknown.length) throw new Error(`없는 부품/링크: ${unknown.join(', ')}`);
  return [...out];
}
/** parts by id and model-tree nodes by id (all parts below) -> the parts (s: { parts, nodes }; at: for messages) */
function cmdGroup(t, s, at) {
  const byId = new Map(t.parts.map((p) => [p.id, p])), liveNodes = new Map(), list = [];
  (function walk(n) { liveNodes.set(n.id, n); for (const c of n.children) walk(c); })(t.rootNode);
  for (const id of s.parts || []) { const p = byId.get(id); if (!p) throw new Error(`${at}: 없는 부품 id ${id} (get_model의 id)`); list.push(p); }
  for (const id of s.nodes || []) { const n = liveNodes.get(id); if (!n) throw new Error(`${at}: 없는 트리 노드 id ${id} (get_tree의 id)`); list.push(...n.partList); }
  if (!list.length) throw new Error(`${at}: parts 또는 nodes로 움직일 부품을 지정하세요.`);
  return [...new Set(list)];
}
const r6v = (v) => v.map((x) => Math.round(x * 1e6) / 1e6 || 0);
/** a check result for automation: per step the parts it runs into (the earliest time each) */
function explodeCheckOut(t, r) {
  let total = 0;
  const steps = r.bySteps.map((l, i) => {
    const by = new Map();
    for (const is of l) {
      let e = by.get(is.obstacle);
      if (!e) by.set(is.obstacle, (e = { is, movers: new Set() }));
      e.movers.add(is.mover);
      if (is.t < e.is.t) e.is = is;
    }
    const list = [...by.values()].sort((x, y) => x.is.t - y.is.t).map(({ is, movers }) => ({
      with_id: is.obstacle.id, with: is.obstacle.name, kind: is.kind, time_s: r3(is.t), at_mm: is.point ? is.point.map(r3) : null,
      moving_part_ids: [...movers].slice(0, 20).map((p) => p.id), moving_parts: movers.size,
    }));
    const col = list.filter((e) => e.kind === 'collision');
    total += col.length;
    return { index: i, name: r.steps[i].name, collisions: col.slice(0, 40), ...(col.length > 40 ? { more_collisions: col.length - 40 } : {}),
      ...(list.length > col.length ? { unchecked: list.filter((e) => e.kind !== 'collision').slice(0, 10) } : {}) };
  });
  return { tab: t.name, ok: !total, collisions: total, checked_parts: r.parts, pairs: r.pairs, took_s: r3(r.ms / 1000),
    clearance_mm: r.opts.gap, overlap_mm: r3(r.opts.lateral), steps,
    note: 'collisions: per step, each part a moving part runs into (with), when (time_s) and where (at_mm). Faces that only touch or slide are not collisions.' };
}
function explodeOut(t) {
  const ex = exState(t);
  return { tab: t.name, time_s: r3(ex.t), duration_s: r3(EX.duration(ex.steps)), exploded: ex.exploded,
    steps: ex.steps.map((s, i) => {
      const live = liveParts(t, s), ax = EX.axisName(s.dir);
      return { index: i, name: s.name, part_count: live.length, part_ids: live.map((p) => p.id), ...(ax ? { axis: ax } : { direction: s.dir.map((v) => Math.round(v * 1e6) / 1e6) }),
        distance_mm: r3(s.dist), start_s: r3(s.start), duration_s: r3(s.dur) };
    }) };
}
function jointOut(R, j) {
  const [lo, hi] = jointRange(R, j), d = (v) => r3(jointToDisp(j, v));
  return { name: j.name, type: j.type, unit: j.type === 'prismatic' ? 'mm' : 'deg', value: d(jointValue(j, R)),
    limits: j.type === 'continuous' ? null : [d(j.lower), d(j.upper)], range: [d(lo), d(hi)], home: d(j.home),
    parent: j.parent, child: j.child, axis: j.axis.toArray().map(r3),
    mimic: j.master ? { joint: j.master.name, multiplier: j.mimic.multiplier, offset: d(j.mimic.offset) } : null };
}
function screenshot(t, max) {
  render(performance.now()); // the drawing buffer is readable until this task ends
  const w0 = canvas.width, h0 = canvas.height, k = Math.min(1, max / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w0 * k)); c.height = Math.max(1, Math.round(h0 * k));
  const g = c.getContext('2d');
  const bg = g.createLinearGradient(0, 0, 0, c.height); // the viewport's CSS background (style.css #viewport)
  bg.addColorStop(0, '#3a4250'); bg.addColorStop(1, '#1d2027');
  g.fillStyle = bg;
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(canvas, 0, 0, c.width, c.height);
  // the axis triad (its own canvas), where it is shown
  const vr = canvas.getBoundingClientRect(), tr = triad.getBoundingClientRect(), sx = c.width / (vr.width || 1);
  if (tr.width) g.drawImage(triad, (tr.left - vr.left) * sx, (tr.top - vr.top) * sx, tr.width * sx, tr.height * sx);
  requestRender();
  return { png: c.toDataURL('image/png').split(',')[1], width: c.width, height: c.height, tab: t.name };
}
async function runCommand(cmd, a, run = { cancelled: false, onCancel: [] }) {
  if (videoJob && cmd !== 'status' && cmd !== 'screenshot') throw new Error('영상을 만드는 중입니다. 끝나거나 취소된 뒤 다시 시도하세요.');
  const since = performance.now();
  const messages = () => toastLog.filter((m) => m.t >= since).map((m) => (m.err ? '⚠ ' : '') + m.msg);
  switch (cmd) {
    case 'status':
      return { tabs: tabs.map(tabSummary), active: active ? tabs.indexOf(active) : null, quality: $('quality').value };
    case 'open': { // files registered by the server (paths checked there)
      const before = new Set(tabs);
      const pending = openServerFiles(a.files || []); // each load creates its tab right away
      const mine = tabs.filter((t) => !before.has(t));
      run.onCancel.push(() => { for (const t of mine) if (!t.closed) closeTab(t); }); // cancelled: its tabs go (loading or not)
      const loads = await Promise.all(pending);
      return { opened: loads.filter((t) => t && !t.closed).map(tabSummary),
        failed: loads.filter((t) => t && t.closed && t.loadError).map((t) => ({ name: t.name, error: t.loadError })), messages: messages() };
    }
    case 'tab': {
      if (a.action !== 'activate' && a.action !== 'close') throw new Error("action: 'activate' 또는 'close'");
      const t = cmdTab(a.tab, false);
      if (a.action === 'close') { closeTab(t); return { closed: t.name, tabs: tabs.map(tabSummary) }; }
      return tabSummary(t);
    }
    case 'model': {
      const t = cmdTab(a.tab);
      const f = a.filter ? String(a.filter).toLowerCase() : '';
      const list = t.parts.filter((p) => !f || p.name.toLowerCase().includes(f) || (p.link || '').toLowerCase().includes(f));
      const limit = Math.max(1, Math.min(Number(a.limit) || 200, 2000));
      return { ...tabSummary(t), matched: list.length, truncated: list.length > limit,
        parts: list.slice(0, limit).map((p) => ({ id: p.id, name: p.name, link: p.link || undefined, visible: p.visible, selected: t.selection.has(p),
          triangles: p.triCount, box_mm: boxOut(shownBox(t, p, new THREE.Box3())) })) };
    }
    case 'tree': {
      const t = cmdTab(a.tab);
      const maxDepth = Math.max(0, Math.min(Number.isInteger(a.max_depth) ? a.max_depth : 3, 64));
      const f = a.filter ? String(a.filter).toLowerCase() : '';
      const out = [];
      let truncated = false;
      const walk = (n, d, parent) => {
        if (out.length >= 2000) { truncated = true; return; }
        if (!f || n.name.toLowerCase().includes(f)) {
          out.push(n.part ? { id: n.id, name: n.name, depth: d, parent, part_id: n.part.id }
            : { id: n.id, name: n.name, depth: d, parent, parts: n.partList.length, children: n.children.length, ...(d >= maxDepth && n.children.length ? { collapsed: true } : {}) });
        }
        if (d < maxDepth) for (const c of n.children) walk(c, d + 1, n.id);
      };
      walk(t.rootNode, 0, null);
      return { tab: t.name, nodes: out, truncated, note: 'parts: number of parts below an assembly node; part_id: a single part. collapsed: deeper nodes not listed (raise max_depth). Use node ids in set_explode_plan steps (nodes), part ids (parts).' };
    }
    case 'explode_get': return explodeOut(cmdTab(a.tab));
    case 'explode_set': {
      const t = cmdTab(a.tab);
      if (!Array.isArray(a.steps)) throw new Error('steps: 단계 목록이 필요합니다 (빈 목록: 모두 지우기).');
      const raw = a.steps.map((s, i) => { // everything is checked before the plan changes
        const at = `steps[${i}]`, list = cmdGroup(t, s, at);
        if (s.axis !== undefined && s.direction !== undefined) throw new Error(`${at}: axis와 direction 중 하나만 지정하세요.`);
        const dir = s.direction !== undefined ? s.direction : s.axis !== undefined ? s.axis : '+z';
        const uniq = [...new Set(list)];
        return { parts: uniq, dir, dist: s.distance_mm, start: s.start_s, dur: s.duration_s, name: typeof s.name === 'string' && s.name ? s.name : explodeGroupName(t, uniq) };
      });
      const steps = EX.checkPlan(raw);
      record(t);
      const ex = exState(t);
      ex.playing = 0;
      ex.steps = steps;
      explodePlanChanged(t);
      const show = a.show || 'exploded';
      let warning;
      if (show === 'exploded' || show === 'assembled') {
        const ok = setExplodeTime(t, show === 'exploded' ? EX.duration(steps) : 0);
        if (!ok) warning = explodeBlock(t);
      }
      return { ...explodeOut(t), ...(warning ? { warning } : {}) };
    }
    case 'explode_check': {
      const t = cmdTab(a.tab), ex = exState(t);
      if (!ex.steps.length) return { tab: t.name, ok: true, collisions: 0, steps: [], note: '분해 단계가 없습니다 (set_explode_plan).' };
      const o = {};
      if (a.clearance_mm !== undefined) { if (!(a.clearance_mm >= 0.001 && a.clearance_mm <= 10)) throw new Error('clearance_mm: 0.001 … 10'); o.gap = a.clearance_mm; }
      if (a.overlap_mm !== undefined) { if (!(a.overlap_mm > 0 && a.overlap_mm <= 100)) throw new Error('overlap_mm: 0 초과 … 100'); o.lateral = a.overlap_mm; }
      const job = runExplodeCheck(t, o);
      run.onCancel.push(() => { if (!job.done) job.cancelled = true; });
      const r = await job.promise;
      if (!r) throw new Error(job && job.error ? `간섭 검사 실패: ${job.error}` : '검사하는 동안 계획이나 모델(보이는 부품, 배치)이 바뀌어 멈췄습니다. 다시 시도하세요.');
      return explodeCheckOut(t, r);
    }
    case 'explode_directions': {
      const t = cmdTab(a.tab), ex = exState(t);
      let parts, at = 0, dist = a.distance_mm, extra = [];
      if (a.step !== undefined) {
        if (a.parts !== undefined || a.nodes !== undefined) throw new Error('step 또는 parts / nodes 중 하나만 지정하세요.');
        const s = ex.steps[a.step];
        if (!s) throw new Error(`없는 단계: ${a.step} (0부터, 단계 ${ex.steps.length}개)`);
        parts = liveParts(t, s); at = s.start;
        if (dist === undefined) dist = Math.abs(s.dist);
        extra = [s.dir.map((v) => (s.dist < 0 ? -v : v) || 0)];
      } else {
        parts = cmdGroup(t, a, 'parts / nodes');
        if (a.time_s !== undefined) { if (!(a.time_s >= 0)) throw new Error('time_s: 0 이상'); at = a.time_s; }
      }
      if (dist === undefined || dist === 0) dist = niceMm(t.diag * 0.3);
      if (!(typeof dist === 'number' && dist > 0 && dist <= 1e7)) throw new Error('distance_mm: 0보다 큰 수');
      let stop = false;
      run.onCancel.push(() => { stop = true; });
      const state = exStateKey(t), moved = () => t.closed || exStateKey(t) !== state;
      const list = await explodeDirections(t, parts, dist, at, extra, {}, () => stop || moved());
      if (!stop && moved()) throw new Error('찾는 동안 계획이나 모델(보이는 부품, 배치)이 바뀌어 멈췄습니다. 다시 시도하세요.');
      if (!list) throw new Error('취소되었습니다.');
      return { tab: t.name, distance_mm: r3(dist), time_s: r3(at), parts: parts.length,
        directions: list.map((c) => ({ ...(c.axis ? { axis: c.axis } : { direction: r6v(c.dir) }), source: c.source, ...(c.radius ? { radius_mm: r3(c.radius) } : {}),
          free: c.free, free_mm: r3(c.travel), blocked_by: c.blocker ? { id: c.blocker.id, name: c.blocker.name } : null, ...(c.unsure ? { unsure: true } : {}) })),
        note: 'free: moves distance_mm without hitting anything; otherwise free_mm until blocked_by. source: axis (X/Y/Z), cylinder (axis of round faces), step (its own direction).' };
    }
    case 'explode_auto': {
      const t = cmdTab(a.tab);
      const base = a.base_parts !== undefined || a.base_nodes !== undefined ? cmdGroup(t, { parts: a.base_parts, nodes: a.base_nodes }, 'base_parts / base_nodes') : null;
      const scope = a.parts !== undefined || a.nodes !== undefined ? cmdGroup(t, a, 'parts / nodes') : null;
      if (a.unit !== undefined && a.unit !== 'assembly' && a.unit !== 'part') throw new Error("unit: 'assembly' 또는 'part'");
      if (a.duration_s !== undefined && !(a.duration_s >= EX.MIN_S && a.duration_s <= 60)) throw new Error(`duration_s: ${EX.MIN_S} … 60`);
      if (a.margin_mm !== undefined && !(a.margin_mm >= 0 && a.margin_mm <= 1e5)) throw new Error('margin_mm: 0 이상');
      let stop = false;
      run.onCancel.push(() => { stop = true; });
      const t0 = performance.now();
      const r = await runAutoExplode(t, { base, scope, level: a.unit || 'assembly', dur: a.duration_s, margin: a.margin_mm, apply: a.apply !== false, shouldStop: () => stop });
      if (!r) throw new Error(stop ? '취소되었습니다.' : '찾는 동안 계획이나 모델(보이는 부품, 배치)이 바뀌어 멈췄습니다. 다시 시도하세요.');
      const ids = (l) => l.map((p) => p.id), nm = (l) => partNames(l, 6);
      const out = { tab: t.name, applied: r.applied, steps_found: r.steps.length, took_s: r3((performance.now() - t0) / 1000),
        base: { part_ids: ids(r.base), names: nm(r.base) },
        order: r.order.map((s) => ({ step: s.step, name: r.steps[s.step].name, part_ids: ids(s.parts).slice(0, 50), part_count: s.parts.length,
          ...(EX.axisName(s.dir) ? { axis: EX.axisName(s.dir) } : { direction: r6v(s.dir) }), distance_mm: r3(s.dist),
          ...(s.together ? { together: s.together.map((g) => g.map(nm)) } : {}), ...(s.unsure ? { unsure: true } : {}) })),
        stuck: r.stuck.map((s) => ({ part_ids: ids(s.parts).slice(0, 50), names: nm(s.parts), held_by: s.blockers.map((b) => (b === 'fixed' ? 'fixed (base or parts not taken apart)' : b === 'parked' ? 'parts taken out before (where they were put)' : nm(b))) })),
        note: 'order: the steps of the plan made (each moves its parts out along a direction free of collisions, the ones before staying out). together: units that hold each other, taken out as one. stuck: units that cannot come out (held by the base or each other).' };
      if (r.applied) {
        const job = runExplodeCheck(t);
        run.onCancel.push(() => { if (!job.done) job.cancelled = true; });
        const c = await job.promise;
        if (c) { const co = explodeCheckOut(t, c); out.check = { ok: co.ok, collisions: co.collisions }; }
        Object.assign(out, { plan: explodeOut(t) });
      } else out.steps = r.steps.map((s) => ({ part_ids: ids(s.parts), name: s.name, direction: r6v(s.dir), distance_mm: r3(s.dist), start_s: s.start, duration_s: s.dur }));
      return out;
    }
    case 'explode_time': {
      const t = cmdTab(a.tab), ex = exState(t);
      if ((a.time_s === undefined) === (a.at === undefined)) throw new Error('time_s 또는 at 중 하나를 지정하세요.');
      stopExplode(t);
      const total = EX.duration(ex.steps);
      const want = a.at === 'start' ? 0 : a.at === 'end' ? total : a.time_s;
      if (!setExplodeTime(t, want)) throw new Error(explodeBlock(t) || '분해 시간을 바꿀 수 없습니다.');
      return explodeOut(t);
    }
    case 'video': {
      if (!LOCAL_SERVER) throw new Error('웹 버전에서는 파일로 저장할 수 없습니다.');
      const t = cmdTab(a.tab);
      const m = /^(.*)[\\/]([^\\/]+)$/.exec(typeof a.path === 'string' ? a.path.trim() : '');
      if (!m) throw new Error('path: 저장할 .mp4 파일의 전체 경로가 필요합니다 (예: C:\\Users\\me\\Videos\\jig.mp4).');
      const dir = /^[A-Za-z]:$/.test(m[1]) ? m[1] + '\\' : m[1] || '/', name = m[2];
      const o = videoOptions({ width: a.width, height: a.height, fps: a.fps, camera: a.camera, orbit: a.orbit_deg, hold: a.hold_s, roundTrip: a.round_trip });
      const job = beginVideoJob(t, (i, n) => { $('videoBusyProg').value = i / n; });
      run.onCancel.push(() => cancelVideo(job)); // the caller gave up: this video stops (checking, encoding or saving)
      const t0 = performance.now();
      try {
        let c;
        try { c = await (await saveFetch('/api/save/video-check', { method: 'POST', body: JSON.stringify({ dir, name }), signal: job.ac.signal })).json(); }
        catch (e) { throw new Error(job.cancelled ? VIDEO_CANCELLED : e.message || String(e)); }
        if (c.error) throw new Error(c.error);
        if (c.exists && !a.overwrite) throw new Error(`이미 있는 파일입니다: ${c.path} (덮어쓰려면 overwrite: true)`);
        $('videoBusyProg').value = 0;
        const v = await encodeExplodeVideo(t, o, job);
        const r = await saveVideoBlob(v.blob, dir, name, !!a.overwrite, job);
        if (!r.ok) throw new Error(r.error || '저장하지 못했습니다.');
        return { path: r.path, bytes: r.bytes, frames: v.frames, duration_s: r3(v.duration), width: v.width, height: v.height, fps: v.fps, codec: v.codec,
          took_s: r3((performance.now() - t0) / 1000) };
      } finally { endVideoJob(job); }
    }
    case 'joints': {
      const t = cmdTab(a.tab);
      if (!t.robot) throw new Error(`${t.name}: 로봇(URDF) 탭이 아닙니다.`);
      return { robot: t.robot.name, ignore_limits: t.robot.free, joints: t.robot.ui.map((j) => jointOut(t.robot, j)) };
    }
    case 'set_joints': {
      const t = cmdTab(a.tab), R = t.robot;
      if (!R) throw new Error(`${t.name}: 로봇(URDF) 탭이 아닙니다.`);
      const vals = a.values || {};
      record(t); // one undo step (a request that throws below leaves an empty one: harmless)
      for (const n of Object.keys(vals)) { // check everything before changing anything
        const j = R.byName.get(n);
        if (!j || j.type === 'fixed') throw new Error(`움직일 수 있는 관절이 아닙니다: ${n}`);
        if (j.master) throw new Error(`${n}은(는) mimic 관절입니다 (${j.master.name}을(를) 움직이세요).`);
        if (typeof vals[n] !== 'number' || !Number.isFinite(vals[n])) throw new Error(`${n}: 숫자가 아닙니다.`);
      }
      if (typeof a.ignore_limits === 'boolean' && a.ignore_limits !== R.free) {
        R.free = a.ignore_limits;
        if (!R.free) for (const j of R.ui) if (!j.master) setJoint(t, j, j.value); // same rule as the checkbox
        if (t === active) renderJointPanel();
      }
      if (a.reset) for (const j of R.joints) j.value = j.home;
      const clamped = [];
      for (const [n, v] of Object.entries(vals)) {
        const j = R.byName.get(n);
        if (R.free) j.value = jointFromDisp(j, v); // limits lifted: taken as given (the slider range is only the UI's)
        else setJoint(t, j, jointFromDisp(j, v));
        const got = r3(jointToDisp(j, j.value));
        if (Math.abs(got - v) > 1e-3) clamped.push({ joint: n, requested: v, applied: got });
      }
      poseRobot(t);
      if (t === active) syncJointValues();
      return { joints: R.ui.map((j) => jointOut(R, j)), clamped, box_mm: boxOut(t.box) };
    }
    case 'view': {
      const t = cmdTab(a.tab);
      const name = a.view || 'iso';
      if (name !== 'fit' && !VIEWS[name]) throw new Error(`view: ${Object.keys(VIEWS).join(', ')}, fit 중 하나`);
      const list = a.parts && a.parts.length ? cmdParts(t, a.parts) : (name === 'fit' && t.selection.size ? [...t.selection] : t.parts);
      const dir = name === 'fit' ? t.camera.position.clone().sub(t.target).normalize() : new THREE.Vector3(...VIEWS[name]).normalize();
      syncCameraAspect(t);
      const f = fitParams(t, visibleBox(t, list), dir);
      animateCamera(t, f.pos, f.target, f.zoom, 0, name === 'fit' ? null : Z_UP);
      controls.update();
      return { view: name, tab: t.name };
    }
    case 'visibility': {
      const t = cmdTab(a.tab);
      const act = a.action || 'show';
      record(t);
      if (act === 'all') setVisible(t, t.parts, true);
      else {
        const list = cmdParts(t, a.parts);
        if (act === 'show') setVisible(t, list, true);
        else if (act === 'hide') setVisible(t, list, false);
        else if (act === 'only') { const keep = new Set(list); setVisible(t, t.parts.filter((p) => !keep.has(p)), false); setVisible(t, list, true); }
        else throw new Error('action: show, hide, only, all 중 하나');
      }
      return { visible: t.parts.filter((p) => p.visible).length, parts: t.parts.length };
    }
    case 'select': {
      const t = cmdTab(a.tab);
      selectParts(a.parts && a.parts.length ? cmdParts(t, a.parts) : []);
      return { selected: [...t.selection].map((p) => p.name) };
    }
    case 'section': {
      const t = cmdTab(a.tab), S = t.section;
      if (a.axis === 'off') { for (const k of ['x', 'y', 'z', 'c']) S[k].on = false; }
      else if (a.enabled !== false && exploded(t)) throw new Error('분해된 동안에는 단면을 켤 수 없습니다. set_explode_time(at: "start")으로 조립 상태로 되돌린 뒤 다시 시도하세요.');
      else {
        if (!['x', 'y', 'z'].includes(a.axis)) throw new Error("axis: 'x', 'y', 'z' 또는 'off'");
        const st = S[a.axis], wasOn = st.on;
        st.on = a.enabled !== false;
        if (typeof a.position_mm === 'number' && Number.isFinite(a.position_mm)) st.pos = a.position_mm;
        if (typeof a.flip === 'boolean') st.flip = a.flip; else if (st.on && !wasOn) st.flip = autoFlip(t, a.axis);
      }
      if (typeof a.caps === 'boolean') S.caps = a.caps;
      applySection(t);
      syncSectionUI();
      const ax = (k) => ({ on: S[k].on, position_mm: r3(S[k].pos), flip: S[k].flip, range_mm: axisRange(t, k).map(r3) });
      return { x: ax('x'), y: ax('y'), z: ax('z'), caps: S.caps };
    }
    case 'screenshot': {
      const t = cmdTab(a.tab);
      return screenshot(t, Math.max(64, Math.min(Number(a.max_size) || 1280, 4096)));
    }
    default: throw new Error(`알 수 없는 명령: ${cmd}`);
  }
}
connectServer();

// left panel splitter
$('splitter').addEventListener('pointerdown', (e) => {
  const left = $('left');
  const startX = e.clientX, startW = left.offsetWidth;
  const mv = (ev) => { left.style.width = `${Math.max(180, startW + ev.clientX - startX)}px`; };
  const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', mv);
  window.addEventListener('pointerup', up);
});

// ---------------------------------------------------------------- render loop
const triad = document.createElement('canvas');
triad.width = triad.height = 90 * basePixelRatio;
triad.id = 'triad'; // position and size in style.css (smaller and moved on phones)
viewportEl.appendChild(triad);
const tctx = triad.getContext('2d');
function drawTriad(cam) {
  const s = basePixelRatio;
  tctx.setTransform(s, 0, 0, s, 0, 0);
  tctx.clearRect(0, 0, 90, 90);
  const m = new THREE.Matrix4().extractRotation(cam.matrixWorldInverse);
  const axes = [['X', new THREE.Vector3(1, 0, 0), '#e5534b'], ['Y', new THREE.Vector3(0, 1, 0), '#57ab5a'], ['Z', new THREE.Vector3(0, 0, 1), '#539bf5']]
    .map(([n, v, c]) => [n, v.applyMatrix4(m), c]).sort((a, b) => a[1].z - b[1].z);
  for (const [n, v, c] of axes) {
    const x = 45 + v.x * 30, y = 45 - v.y * 30;
    tctx.strokeStyle = c; tctx.lineWidth = 2.5;
    tctx.beginPath(); tctx.moveTo(45, 45); tctx.lineTo(x, y); tctx.stroke();
    tctx.fillStyle = c; tctx.font = 'bold 12px Segoe UI';
    tctx.textAlign = 'center'; tctx.textBaseline = 'middle';
    // continue along the axis; when the axis points at the viewer (short on screen) blend towards a
    // fixed upper-right offset, so the label never flips sides
    // w * (v / L) equals v / 0.35 below L = 0.35, so the offset is a continuous function of the axis
    const L = Math.hypot(v.x, v.y), w = Math.min(1, L / 0.35);
    const dx = w * (L > 1e-6 ? v.x / L : 0) + (1 - w) * 0.7071, dy = w * (L > 1e-6 ? -v.y / L : 0) - (1 - w) * 0.7071;
    tctx.fillText(n, x + dx * 9, y + dy * 9);
  }
}

const resizeObs = new ResizeObserver(() => {
  const { w, h } = viewSize();
  renderer.setSize(w, h, false);
  labelRenderer.setSize(w, h);
  if (active) syncCameraAspect(active);
  requestRender();
});
resizeObs.observe(viewportEl);

// performance bookkeeping + adaptive resolution while moving
let frames = 0, fpsT0 = performance.now(), fps = 0, lastRenderMs = 0;
let interacting = false, interactEnd = 0, slowFrames = 0, degraded = false;
controls.addEventListener('start', () => { interacting = true; });
controls.addEventListener('end', () => { interacting = false; interactEnd = performance.now(); });
let lastFrameT = performance.now();

function render(now) {
  const tab = active;
  renderer.info.reset();
  renderer.clear();
  if (!tab || tab.loading) { labelRenderer.render(emptyScene, defaultCam); return; }
  if (tab.edgeDirty) rebuildEdges(tab);
  updateClipRange(tab);
  const cam = viewCam(tab);
  const moving = interacting || now - interactEnd < 200 || camAnim;
  for (const e of tab.edgeObjs) e.visible = !(degraded && moving);
  const t0 = performance.now();
  renderer.render(tab.scene, cam);
  if (tab.caps.length) {
    const edgeVis = tab.edgeObjs.map((e) => e.visible);
    for (const e of tab.edgeObjs) e.visible = false;
    const saved = tab.parts.map((p) => p.mesh.visible);
    for (const cap of tab.caps) {
      cap.capMat.color.copy(U.sectionColor);
      for (const bin of cap.bins) {
        tab.parts.forEach((p, i) => { p.mesh.visible = saved[i] && bin.parts.has(p); });
        const o = bin.opacity;
        cap.capMat.opacity = o; cap.capMat.transparent = o < 0.999; cap.capMat.depthWrite = o >= 0.999;
        renderer.clearStencil();
        // the stencil counts every face of the parts cut by this plane alone: none may fall outside the clip range
        // fitted to what all planes keep (no depth test here, so the wide range costs nothing)
        tab.scene.overrideMaterial = cap.backMat;
        renderer.render(tab.scene, wideOf(cam));
        tab.scene.overrideMaterial = cap.frontMat;
        renderer.render(tab.scene, wideOf(cam));
        tab.scene.overrideMaterial = null;
        renderer.render(cap.scene, cam);
        renderer.render(bin.scene, cam);
      }
    }
    tab.parts.forEach((p, i) => { p.mesh.visible = saved[i]; });
    tab.edgeObjs.forEach((e, i) => { e.visible = edgeVis[i]; });
  }
  renderOverlay(tab, cam);
  drawOrigin(tab, cam);
  if (tc.object && tc.enabled) { aimTc(tab); renderUnclipped(gizmoScene, cam); }
  lastRenderMs = performance.now() - t0;
  labelRenderer.render(tab.overlay, wideOf(cam)); // labels: no depth test, never clipped
  drawTriad(tab.camera);
  frames++;
}
const emptyScene = new THREE.Scene();
const defaultCam = new THREE.PerspectiveCamera();

// world origin marker: short X/Y/Z arms + a dot, constant size on screen
const originScene = new THREE.Scene();
const originMarker = (() => {
  const g = new THREE.Group();
  const arm = (dir, color) => {
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), dir]);
    const l = new THREE.Line(geo, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 }));
    l.renderOrder = 998;
    return l;
  };
  g.add(arm(new THREE.Vector3(1, 0, 0), 0xe5534b), arm(new THREE.Vector3(0, 1, 0), 0x57ab5a), arm(new THREE.Vector3(0, 0, 1), 0x539bf5));
  const dot = new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3()]),
    new THREE.PointsMaterial({ color: 0xffffff, size: 6, sizeAttenuation: false, depthTest: false, transparent: true }));
  dot.renderOrder = 999;
  g.add(dot);
  g.traverse((o) => { o.raycast = () => {}; o.frustumCulled = false; });
  originScene.add(g);
  return g;
})();
const ORIGIN_PX = 36;
let showOrigin = true;
$('btnOrigin').onclick = () => { showOrigin = !showOrigin; $('btnOrigin').classList.toggle('active', showOrigin); requestRender(); };
function drawOrigin(tab, cam = tab.camera) {
  if (!showOrigin) return;
  originMarker.scale.setScalar(worldPerPixel(tab, originMarker.position) * ORIGIN_PX);
  originMarker.updateMatrixWorld(true);
  renderUnclipped(originScene, cam);
}

function loop(now) {
  requestAnimationFrame(loop);
  if (hoverQueued && !down) processHover();
  if (cursorQueued) { const e = cursorQueued; cursorQueued = null; if (active && !active.loading) writeCursor(pick(e)); }
  const tab = active;
  if (tab && !tab.loading) {
    if (camAnim && camAnim.tab === tab) { if (!camAnim.step(now)) camAnim = null; needsRender = true; }
    if (tab.explode && tab.explode.playing) { stepExplodePlay(tab, now); needsRender = true; }
    if (controls.enabled && controls.update()) needsRender = true;
  }
  const moving = interacting || now - interactEnd < 200 || !!camAnim;
  if (needsRender) {
    const dt = now - lastFrameT;
    lastFrameT = now;
    // adaptive quality: if frames are slow while moving, drop pixel ratio & hide edges during motion
    if (moving) {
      if (dt > 40 && dt < 500) slowFrames++; else if (dt < 22) slowFrames = Math.max(0, slowFrames - 1);
      if (slowFrames > 4 && !degraded) { degraded = true; if (basePixelRatio > 1) renderer.setPixelRatio(1); }
    } else if (degraded && now - interactEnd > 250) {
      degraded = false; slowFrames = 0;
      renderer.setPixelRatio(basePixelRatio);
    }
    needsRender = false;
    render(now);
    if (!moving && degraded) needsRender = true;
  } else if (!moving && degraded && now - interactEnd > 250) {
    degraded = false; slowFrames = 0; renderer.setPixelRatio(basePixelRatio); needsRender = true;
  }
  if (now - fpsT0 > 1000) {
    fps = (frames * 1000) / (now - fpsT0);
    frames = 0; fpsT0 = now;
    const info = renderer.info.render;
    $('stPerf').textContent = active && !active.loading
      ? `${fps > 1.5 ? fps.toFixed(0) + ' fps' : '대기'} · 렌더 ${lastRenderMs.toFixed(1)} ms · draw ${info.calls}${degraded ? ' · 저해상도' : ''}` : '';
  }
}
requestAnimationFrame(loop);

// test / automation hook (used for performance verification)
window.__sv = {
  // load an already-parsed result (synthetic models in tests)
  loadResult: (name, result) => {
    const tab = createTab(name);
    activateTab(tab);
    buildModel(tab, result);
    tab.loading = false;
    controls.enabled = true;
    $('loading').classList.add('hidden');
    renderTabs(); renderTree(); updateStatus(); syncSectionUI();
    requestRender();
    return tab;
  },
  snapHit, applySection, sectionHandleAt, fitCylinderFace, workerAssetsReady, poseRobot,
  // adding parts and placing them
  importResult: (tab, name, result) => addImported(tab, name, result), setPlacement, resetPlacement, placementValues, placementMatrix,
  get place() { return place; }, get gizmo() { return tc; }, get ring() { return ring; }, undo: () => undo(active), redo: () => redo(active),
  /** an add being placed: put down with the file origin at p ([x, y, z]; null: where the file put it) */
  placeAt: (p) => { if (!place.placing) return false; movePlacing(p ? new THREE.Vector3(...p) : new THREE.Vector3()); commitPlacing(); return true; },
  cancelPlacing: () => cancelPlacing(), gizmoTarget, flushGizmo, syncPlaceUI, importBuffer, openFiles,
  faceData, faceMeasure, setVisible, autoFlip, axisRange, requestRender, viewCam, describeEntity, setEntities, viewNormalTo, faceOutline, dxfText, openDxfDialog, actionFace, closestBetween, faceFrame, measurePair,
  get persistentGeometries() { let n = 0; originScene.traverse((o) => { if (o.geometry) n++; }); return n; },
  get tabs() { return tabs; }, get active() { return active; }, THREE, renderer, controls, setView, setMode, selectParts, pick, pool,
  // exploded view and the automation commands (MCP tools) as the page runs them
  explode: { add: addExplodeStep, setTime: setExplodeTime, play: playExplode, stop: stopExplode, state: exState, toggle: toggleExplodePanel, visibleBox, reachOf,
    check: (t, o) => runExplodeCheck(t, o).promise, checkNow: exCheckNow, auto: runAutoExplode, units: (t, l) => explodeUnits(t, l).map((u) => u.parts), get autoJob() { return autoJob; }, stateKey: exStateKey, directions: explodeDirections, cylinderAxes, showIssue: showExplodeIssue },
  runCommand: (cmd, args, run) => runCommand(cmd, args || {}, run),
  video: { options: videoOptions, timeline: videoTimeline, run: runVideoJob, cancel: cancelVideo, open: openVideoDialog, begin: beginVideoJob, end: endVideoJob, saveWeb: saveVideoWeb, get job() { return videoJob; } },
  get mode() { return mode; },
  loadUrl: (url, name) => loadBuffer(name || url.split('/').pop(), async () => (await fetch(url)).arrayBuffer(), 0),
  stats: () => ({ fps, lastRenderMs, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, tabs: tabs.length,
    loading: tabs.some((t) => t.loading), loadTimes: tabs.map((t) => ({ name: t.name, ms: t.loadTimeMs, parts: t.parts.length, tris: t.triCount })) }),
};
