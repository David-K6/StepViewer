// StepViewer launcher / local server.
// - Serves the web app (from embedded SEA assets when packaged, from disk in dev).
// - Opens the app in a chromeless browser window (Edge/Chrome --app mode, falls back to default browser).
// - Single instance: a second launch forwards its file arguments to the running instance.
// - Exits automatically when the last viewer window is closed.
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream');

const APP_ID = 'stepviewer-1';
const REPO = 'David-K6/StepViewer'; // GitHub releases: tag = version, asset StepViewer.exe
const PREFERRED_PORT = 47831;
const LOG_FILE = path.join(os.tmpdir(), 'StepViewer.log');

let sea = null;
try {
  sea = require('node:sea');
  if (!sea.isSea()) sea = null;
} catch { sea = null; }

const MCP_MODE = process.argv.includes('--mcp'); // stdio MCP server (mcp.js): stdout carries protocol messages only
function log(...args) {
  const line = `[${new Date().toISOString()}] ${MCP_MODE ? '[mcp] ' : ''}${args.join(' ')}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* ignore */ }
  if (MCP_MODE) process.stderr.write(line);
  else if (!sea) process.stdout.write(line);
}

const APP_DIR = path.join(__dirname, 'app');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const assetCache = new Map();
function getAsset(rel) {
  rel = rel.replace(/^\/+/, '');
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  if (rel.includes('..')) return null;
  if (assetCache.has(rel)) return assetCache.get(rel);
  let buf = null;
  if (sea) {
    try { buf = Buffer.from(sea.getAsset('app/' + rel)); } catch { buf = null; }
  } else {
    const p = path.join(APP_DIR, rel);
    if (p.startsWith(APP_DIR) && fs.existsSync(p) && fs.statSync(p).isFile()) buf = fs.readFileSync(p);
  }
  if (buf && sea) assetCache.set(rel, buf); // only cache when packaged (dev = live reload from disk)
  return buf;
}

/** Build id = hash of the app files. The app is served under /b/<id>/ so every build has URLs the
 *  browser has never cached (files cached by an older exe can't shadow the new ones). */
let buildId = null;
function getBuildId() {
  if (buildId) return buildId;
  if (!sea) return (buildId = 'dev');
  const h = crypto.createHash('sha1').update(getVersion());
  for (const f of ['index.html', 'main.js', 'worker.js', 'swfile.js', 'xtfile.js', 'stlfile.js', 'urdffile.js', 'stepsplit.js', 'explode.js', 'mp4mux.js', 'collide.mjs', 'style.css', 'vendor/three.module.js', 'vendor/three.core.js',
    'vendor/three-mesh-bvh.module.js', 'vendor/occt-import-js.js', 'vendor/addons/OrbitControls.js', 'vendor/addons/TransformControls.js', 'vendor/addons/CSS2DRenderer.js']) {
    const b = getAsset(f);
    h.update(f).update(b || '');
  }
  return (buildId = h.digest('hex').slice(0, 12));
}
const appUrl = (base) => `${base}b/${getBuildId()}/`;

const etags = new Map();
function assetEtag(rel, buf) {
  if (sea && etags.has(rel)) return etags.get(rel);
  const tag = '"' + crypto.createHash('sha1').update(buf).digest('base64url') + '"';
  if (sea) etags.set(rel, tag);
  return tag;
}

// ---- version + self update ----
let version = null;
function getVersion() {
  if (version) return version;
  try {
    const pkg = sea ? JSON.parse(Buffer.from(sea.getAsset('package.json')).toString('utf8')) : require('./package.json');
    version = String(pkg.version);
  } catch { version = '0.0.0'; }
  return version;
}
/** numeric compare of "1.2.3" / "v1.2.3" (missing parts = 0) */
function compareVersions(a, b) {
  const pa = String(a).trim().replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).trim().replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
const RELEASE_API = process.env.STEPVIEWER_UPDATE_API || `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPO}/releases`;
async function latestRelease() {
  const r = await fetch(RELEASE_API, { headers: { 'User-Agent': 'StepViewer', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`GitHub 응답 ${r.status}`);
  const j = await r.json();
  const asset = (j.assets || []).find((a) => String(a.name).toLowerCase() === 'stepviewer.exe');
  return {
    version: String(j.tag_name || '').replace(/^v/i, ''), url: j.html_url || RELEASES_PAGE, notes: j.body || '', published: j.published_at || null,
    asset: asset ? { url: asset.browser_download_url, size: asset.size } : null,
  };
}
/** the exe to replace: the running one when packaged (STEPVIEWER_UPDATE_EXE only for tests of the dev build) */
const updateTarget = () => (sea ? process.execPath : process.env.STEPVIEWER_UPDATE_EXE || null);
const upd = { phase: 'idle', received: 0, total: 0, error: null, version: null };

const STALL_MS = 30000;
let updAbort = null;
/** run the downloaded exe with --sv-check-version: it exits 0 only if it starts and is that version */
function checkExe(file, ver) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    let child;
    try { child = spawn(file, [`--sv-check-version=${ver}`], { stdio: 'ignore', windowsHide: true }); } catch { return finish(false); }
    const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(false); }, 30000);
    child.once('error', () => { clearTimeout(t); finish(false); });
    child.once('exit', (code) => { clearTimeout(t); finish(code === 0); });
  });
}
function rm(f) { try { fs.unlinkSync(f); } catch { /* ignore */ } }

async function runUpdate() {
  const exe = updateTarget();
  upd.error = null;
  const tmp = exe ? exe + '.download' : null, old = exe ? exe + '.old' : null;
  let swapped = false;
  try {
    if (!exe) throw new Error('개발 모드에서는 자동 업데이트를 할 수 없습니다.');
    upd.phase = 'checking';
    const rel = await latestRelease();
    if (compareVersions(rel.version, getVersion()) <= 0) throw new Error('이미 최신 버전입니다.');
    if (!rel.asset) throw new Error('릴리즈에 StepViewer.exe 파일이 없습니다.');
    Object.assign(upd, { phase: 'downloading', received: 0, total: rel.asset.size || 0, version: rel.version });
    updAbort = new AbortController();
    let stall = null;
    const kick = () => { clearTimeout(stall); stall = setTimeout(() => updAbort.abort(new Error('다운로드가 30초 동안 멈췄습니다.')), STALL_MS); };
    kick();
    try {
      const res = await fetch(rel.asset.url, { headers: { 'User-Agent': 'StepViewer', Accept: 'application/octet-stream' }, redirect: 'follow', signal: updAbort.signal });
      if (!res.ok || !res.body) throw new Error(`다운로드 실패 (${res.status})`);
      const fh = await fs.promises.open(tmp, 'w');
      try {
        for await (const chunk of res.body) {
          kick();
          await fh.write(chunk);
          upd.received += chunk.length;
        }
      } finally { await fh.close(); }
    } catch (e) {
      const reason = updAbort.signal.aborted ? updAbort.signal.reason : e;
      throw new Error(reason && reason.message === 'cancelled' ? '업데이트를 취소했습니다.' : `다운로드 실패: ${(reason && reason.message) || reason}`);
    } finally { clearTimeout(stall); updAbort = null; }
    // validate the complete file: size, PE header, and that it actually runs as the expected version
    const size = fs.statSync(tmp).size;
    const head = Buffer.alloc(2);
    const fd = fs.openSync(tmp, 'r');
    try { fs.readSync(fd, head, 0, 2, 0); } finally { fs.closeSync(fd); }
    if ((rel.asset.size && size !== rel.asset.size) || head.toString('latin1') !== 'MZ') throw new Error('받은 파일이 올바르지 않습니다 (크기/형식 불일치).');
    upd.phase = 'verifying';
    if (!(await checkExe(tmp, rel.version))) throw new Error('받은 파일을 실행할 수 없거나 버전이 다릅니다.');
    // a running exe can be renamed (not overwritten): move it aside, put the new one in its place
    rm(old);
    try { fs.renameSync(exe, old); } catch (e) {
      throw new Error(`실행 파일을 바꿀 수 없습니다 (${e.code || e.message}). 쓰기 권한이 있는 폴더로 옮기거나 릴리즈 페이지에서 직접 받아 주세요.`);
    }
    try { fs.renameSync(tmp, exe); } catch (e) {
      swapped = true; // the catch below puts the previous exe back (with retries) and reports whether that worked
      throw new Error(`새 실행 파일을 놓지 못했습니다 (${e.code || e.message})`);
    }
    swapped = true;
    upd.phase = 'restarting';
    log('updated', getVersion(), '->', rel.version, exe);
    // let the window read the 'restarting' state, then hand over to the new exe (it waits for this pid to exit)
    await new Promise((r) => setTimeout(r, 700));
    const keep = process.argv.slice(sea ? 1 : 2).filter((a) => a.startsWith('--port=')); // isolated test instances keep their port
    await new Promise((resolve, reject) => {
      let child;
      try { child = spawn(exe, [...keep, `--after-update=${process.pid}`], { detached: true, stdio: 'ignore', env: process.env }); } catch (e) { return reject(e); }
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    process.exit(0);
  } catch (e) {
    if (swapped) { // the new exe did not start: put the old one back (a lock may be short-lived -> retry)
      let restored = false, why = '';
      for (let i = 0; i < 6 && !restored; i++) {
        if (i) await new Promise((r) => setTimeout(r, 500));
        try {
          if (fs.existsSync(exe)) { rm(tmp); fs.renameSync(exe, tmp); }
          fs.renameSync(old, exe);
          restored = true;
        } catch (re) { why = re.code || re.message; }
      }
      log(restored ? 'restored previous exe' : `restore failed ${why}`);
      e = restored
        ? new Error(`업데이트를 마치지 못해 이전 버전으로 되돌렸습니다 (${e.code || e.message}).`)
        : new Error(`업데이트를 마치지 못했고 이전 버전으로 되돌리지도 못했습니다 (${why}). 이전 실행 파일은 "${old}"에 있습니다. `
          + `StepViewer를 종료한 뒤 이 파일의 이름을 "${path.basename(exe)}"(으)로 바꾸거나 릴리즈 페이지에서 다시 받아 주세요.`);
      if (!restored) { upd.phase = 'error'; upd.error = e.message; log('update failed', upd.error); return; } // keep the new file for inspection
    }
    if (tmp && fs.existsSync(tmp)) rm(tmp);
    upd.phase = 'error';
    upd.error = e.message || String(e);
    log('update failed', upd.error);
  }
}

// ---- saving exports ----
function defaultSaveDir() {
  for (const d of [path.join(os.homedir(), 'Documents'), path.join(os.homedir(), 'OneDrive', 'Documents'), os.homedir()]) {
    try { if (fs.statSync(d).isDirectory()) return d; } catch { /* next */ }
  }
  return os.homedir();
}
const SAVE_EXT = /\.(dxf)$/i;
/** write an export: only a plain file name with an allowed extension, into an existing absolute folder */
function saveExport(body) {
  const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!dir || !path.isAbsolute(dir)) return { error: '저장 폴더는 전체 경로(예: C:\\Users\\...\\Documents)로 입력해 주세요.' };
  if (!name || /[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') return { error: '파일 이름에 사용할 수 없는 문자가 있습니다 ( \\ / : * ? " < > | ).' };
  if (!SAVE_EXT.test(name)) return { error: '파일 이름은 .dxf로 끝나야 합니다.' };
  if (typeof body.content !== 'string') return { error: '저장할 내용이 없습니다.' };
  try { if (!fs.statSync(dir).isDirectory()) return { error: `폴더가 아닙니다: ${dir}` }; } catch { return { error: `폴더를 찾을 수 없습니다: ${dir}` }; }
  const file = path.join(dir, name);
  try {
    if (!body.overwrite) fs.writeFileSync(file, body.content, { encoding: 'utf8', flag: 'wx' });
    else {
      // write a new file and rename it over the old name: a hard link or symlink at that name is replaced,
      // the file it pointed to is never written
      let st = null;
      try { st = fs.lstatSync(file); } catch { /* gone meanwhile */ }
      if (st && st.isDirectory()) return { error: `같은 이름의 폴더가 있습니다: ${name}` };
      const tmp = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
      fs.writeFileSync(tmp, body.content, { encoding: 'utf8', flag: 'wx' });
      try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
    }
  } catch (e) {
    if (e.code === 'EEXIST') return { error: `같은 이름의 파일이 이미 있습니다: ${name}`, exists: true, path: file };
    return { error: `저장하지 못했습니다 (${e.code || e.message}).` };
  }
  log('saved export', file);
  return { ok: true, path: file };
}
// ---- video exports (binary, streamed): the same rules as saveExport, for .mp4
const VIDEO_EXT = /\.mp4$/i, VIDEO_MAX = 4e9; // (one MP4 chunk offset is 32-bit)
const NO_HARD_LINKS = process.env.STEPVIEWER_TEST_NO_HARD_LINKS === '1'; // tests: the path for drives without hard links
/** a place to save a video: { dir, name, file } or { error } */
function videoTarget(dir, name) {
  dir = typeof dir === 'string' ? dir.trim() : '';
  name = typeof name === 'string' ? name.trim() : '';
  if (!dir || !path.isAbsolute(dir)) return { error: '저장 폴더는 전체 경로(예: C:\\Users\\...\\Videos)로 입력해 주세요.' };
  if (!name || /[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') return { error: '파일 이름에 사용할 수 없는 문자가 있습니다 ( \\ / : * ? " < > | ).' };
  if (!VIDEO_EXT.test(name)) return { error: '파일 이름은 .mp4로 끝나야 합니다.' };
  try { if (!fs.statSync(dir).isDirectory()) return { error: `폴더가 아닙니다: ${dir}` }; } catch { return { error: `폴더를 찾을 수 없습니다: ${dir}` }; }
  return { dir, name, file: path.join(dir, name) };
}
/** POST /api/save/video-check {dir, name} -> { ok, path, exists } or { error } */
function videoCheck(body) {
  const t = videoTarget(body.dir, body.name);
  if (t.error) return t;
  let st = null;
  try { st = fs.lstatSync(t.file); } catch { /* free */ }
  if (st && st.isDirectory()) return { error: `같은 이름의 폴더가 있습니다: ${t.name}` };
  return { ok: true, path: t.file, exists: !!st };
}
/** POST /api/save/video, body = the file, headers X-Save-Dir / X-Save-Name (URI-encoded), X-Overwrite: 1.
 *  Written to a temporary file next to it first: an existing file is replaced only by a complete one (and only with
 *  X-Overwrite), never written into (a link at that name is replaced, not followed). */
function videoSave(req) {
  return new Promise((resolve) => {
    const dec = (h) => { try { return decodeURIComponent(String(req.headers[h] || '')); } catch { return ''; } };
    const t = videoTarget(dec('x-save-dir'), dec('x-save-name'));
    if (t.error) { req.resume(); return resolve(t); }
    const overwrite = req.headers['x-overwrite'] === '1';
    const tmp = path.join(t.dir, `.${t.name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    let out;
    try { out = fs.createWriteStream(tmp, { flags: 'wx' }); } catch (e) { req.resume(); return resolve({ error: `저장하지 못했습니다 (${e.code || e.message}).` }); }
    let total = 0, failed = null;
    const drop = () => { try { fs.unlinkSync(tmp); } catch { /* gone */ } };
    req.on('data', (c) => { total += c.length; if (total > VIDEO_MAX && !failed) { failed = '파일이 너무 큽니다 (4 GB 이하).'; req.unpipe(out); out.destroy(); req.resume(); } });
    req.on('aborted', () => { failed = failed || '전송이 끊겼습니다.'; out.destroy(); });
    out.on('error', (e) => { failed = failed || `저장하지 못했습니다 (${e.code || e.message}).`; });
    out.on('close', () => {
      if (failed || !total) { drop(); return resolve({ error: failed || '저장할 내용이 없습니다.' }); }
      try {
        if (overwrite) {
          let st = null;
          try { st = fs.lstatSync(t.file); } catch { /* free */ }
          if (st && st.isDirectory()) { drop(); return resolve({ error: `같은 이름의 폴더가 있습니다: ${t.name}` }); }
          fs.renameSync(tmp, t.file);
        } else {
          let linked = false;
          try { if (NO_HARD_LINKS) throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); fs.linkSync(tmp, t.file); linked = true; } catch (e) { if (e.code === 'EEXIST') { drop(); throw e; } } // taken: no overwriting
          if (linked) drop();
          else { // a drive without hard links (FAT, some network shares): a copy that fails when the name is taken
            try { fs.copyFileSync(tmp, t.file, fs.constants.COPYFILE_EXCL); } catch (e) {
              if (e.code !== 'EEXIST') { try { fs.unlinkSync(t.file); } catch { /* not made */ } } // a part written by this copy
              drop();
              throw e;
            }
            drop();
          }
        }
      } catch (e) {
        if (e.code === 'EEXIST') return resolve({ error: `같은 이름의 파일이 이미 있습니다: ${t.name}`, exists: true, path: t.file });
        drop();
        return resolve({ error: `저장하지 못했습니다 (${e.code || e.message}).` });
      }
      log('saved video', t.file, total);
      resolve({ ok: true, path: t.file, bytes: total });
    });
    req.pipe(out);
  });
}
// ---- native dialogs (Windows) ----
// A new PowerShell for each dialog takes 1-2 s to start .NET and load Windows Forms before anything shows. One hidden
// PowerShell is kept ready instead (started a little after the server, and again after each dialog it served): it
// reads one request per line (JSON) and answers with one line. Its owner window (needed to come to the front) is
// borderless and fully transparent. When it is not available the one-shot way below is used.
const DIALOG_HOST = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '[Console]::InputEncoding = [Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Windows.Forms',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '[Console]::Out.WriteLine("READY"); [Console]::Out.Flush()',
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($line -eq $null) { break }',
  '  $r = @{ ok = $false; cancel = $false; paths = @() }',
  '  $o = $null',
  '  try {',
  '    $q = $line | ConvertFrom-Json',
  '    if ($q.kind -eq "ping") { $r.ok = $true; [Console]::Out.WriteLine((ConvertTo-Json -InputObject $r -Compress)); [Console]::Out.Flush(); continue }',
  '    $o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; FormBorderStyle = "None"; Opacity = 0; Width = 1; Height = 1; StartPosition = "CenterScreen" }',
  '    $o.Show(); $o.Activate()',
  '    if ($q.kind -eq "files") {',
  '      $d = New-Object System.Windows.Forms.OpenFileDialog',
  '      $d.Title = $q.title; $d.Multiselect = $true; $d.Filter = $q.filter',
  '      if ($q.dir -and (Test-Path -LiteralPath $q.dir)) { $d.InitialDirectory = $q.dir }',
  '      if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { $r.ok = $true; $r.paths = @($d.FileNames) } else { $r.cancel = $true }',
  '    } else {',
  '      $d = New-Object System.Windows.Forms.FolderBrowserDialog',
  '      $d.Description = $q.title; $d.ShowNewFolderButton = $true',
  '      if ($q.dir -and (Test-Path -LiteralPath $q.dir)) { $d.SelectedPath = $q.dir }',
  '      if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { $r.ok = $true; $r.paths = @($d.SelectedPath) } else { $r.cancel = $true }',
  '    }',
  '    $d.Dispose()',
  '  } catch { $r.error = "$_" } finally { if ($o) { $o.Close(); $o.Dispose() } }',
  '  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $r -Compress)); [Console]::Out.Flush()',
  '}',
].join('\n');
let dlgHost = null; // { child, ready: Promise<boolean>, waiting: resolve fn of the request in flight }
function startDialogHost() {
  if (process.platform !== 'win32') return null;
  if (dlgHost && !dlgHost.dead) return dlgHost;
  let child;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(DIALOG_HOST, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { return null; }
  const h = { child, dead: false, waiting: null, buf: '' };
  let ready;
  h.ready = new Promise((res) => { ready = res; });
  const timer = setTimeout(() => ready(false), 20000);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    h.buf += c;
    let i;
    while ((i = h.buf.indexOf('\n')) >= 0) {
      const line = h.buf.slice(0, i).trim();
      h.buf = h.buf.slice(i + 1);
      if (line === 'READY') { clearTimeout(timer); ready(true); continue; }
      const w = h.waiting;
      h.waiting = null;
      if (!w) continue;
      try { w(JSON.parse(line)); } catch { w(null); }
    }
  });
  const gone = () => { h.dead = true; clearTimeout(timer); ready(false); if (h.waiting) { const w = h.waiting; h.waiting = null; w(null); } if (dlgHost === h) dlgHost = null; };
  child.once('error', gone);
  child.once('exit', gone);
  child.stdin.on('error', () => { /* it went away: 'exit' handles it */ });
  return (dlgHost = h);
}
/** one dialog through the ready host: { ok, cancel, paths } or null (host not available, failed) */
async function hostDialog(req) {
  const h = startDialogHost();
  if (!h || !(await h.ready) || h.dead || h.waiting) return null;
  const answer = await new Promise((res) => {
    h.waiting = res;
    try { h.child.stdin.write(JSON.stringify(req) + '\n'); } catch { h.waiting = null; res(null); }
  });
  if (!answer || answer.error) return null;
  return answer;
}
if (process.platform === 'win32' && !process.env.STEPVIEWER_NO_DIALOG_HOST) {
  // ready before the first click (it stays idle, hidden, until a dialog is asked for)
  setTimeout(() => { if (!MCP_MODE && !process.env.STEPVIEWER_NO_BROWSER) startDialogHost(); }, 1500).unref();
  process.on('exit', () => { if (dlgHost) try { dlgHost.child.kill(); } catch { /* gone */ } });
}

/** native folder picker (Windows); resolves to the chosen folder or null */
async function pickFolder(initial) {
  if (process.platform !== 'win32') return null;
  const r = await hostDialog({ kind: 'folder', title: '저장할 폴더를 선택하세요', dir: initial || '' });
  if (r) return r.ok && r.paths[0] ? r.paths[0] : null;
  return pickFolderOnce(initial);
}
function pickFolderOnce(initial) {
  // the initial folder goes through the environment, never into the script text
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$d.Description = '저장할 폴더를 선택하세요'",
    '$d.ShowNewFolderButton = $true',
    'if ($env:SV_INITIAL -and (Test-Path -LiteralPath $env:SV_INITIAL)) { $d.SelectedPath = $env:SV_INITIAL }',
    '$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; FormBorderStyle = "None"; Opacity = 0; Width = 1; Height = 1; StartPosition = "CenterScreen" }',
    '$o.Show(); $o.Activate()',
    'if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
    '$o.Close()',
  ].join('; ');
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { env: { ...process.env, SV_INITIAL: initial || '' }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.once('error', () => resolve(null));
    child.once('close', () => resolve(out.trim() || null));
  });
}

/** native open-file dialog (Windows, multi-select). Unlike the browser's file input it gives real paths, so
 *  files next to the opened one (assembly parts, URDF meshes) can be found. Resolves to
 *  { paths: [...] } (empty when cancelled), or null when no dialog could be shown. */
let lastPickDir = '', pickOpen = false;
const PICK_FILTER = 'CAD 파일|*.step;*.stp;*.iges;*.igs;*.brep;*.brp;*.sldprt;*.sldasm;*.x_t;*.xmt_txt;*.urdf;*.stl;*.obj|모든 파일|*.*';
async function pickFiles() {
  if (process.platform !== 'win32') return null;
  const r = await hostDialog({ kind: 'files', title: 'CAD 파일 열기', filter: PICK_FILTER, dir: lastPickDir });
  if (r) {
    if (!r.ok) return { paths: [] };
    const paths = (r.paths || []).filter(Boolean);
    if (paths.length) lastPickDir = path.dirname(paths[0]);
    return { paths };
  }
  return pickFilesOnce();
}
function pickFilesOnce() {
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.OpenFileDialog',
    "$d.Title = 'CAD 파일 열기'",
    '$d.Multiselect = $true',
    "$d.Filter = 'CAD 파일|*.step;*.stp;*.iges;*.igs;*.brep;*.brp;*.sldprt;*.sldasm;*.x_t;*.xmt_txt;*.urdf;*.stl;*.obj|모든 파일|*.*'",
    'if ($env:SV_INITIAL -and (Test-Path -LiteralPath $env:SV_INITIAL)) { $d.InitialDirectory = $env:SV_INITIAL }',
    '$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; FormBorderStyle = "None"; Opacity = 0; Width = 1; Height = 1; StartPosition = "CenterScreen" }',
    '$o.Show(); $o.Activate()',
    // the result is written only once ShowDialog returned: a dialog that failed leaves no marker
    'if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write("OK"); foreach ($f in $d.FileNames) { [Console]::Out.Write("`n" + $f) } } else { [Console]::Out.Write("CANCEL") }',
    '$o.Close()',
  ].join('; ');
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { env: { ...process.env, SV_INITIAL: lastPickDir }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    child.stdout.setEncoding('utf8'); // decodes characters split across chunks
    child.stdout.on('data', (c) => { out += c; });
    child.once('error', () => resolve(null));
    child.once('close', () => { // all output read
      const lines = out.split(/\r?\n/);
      const head = lines[0].trim();
      if (head === 'CANCEL') return resolve({ paths: [] });
      if (head !== 'OK') return resolve(null); // no dialog, or it failed
      const paths = lines.slice(1).map((s) => s.trim()).filter(Boolean);
      if (paths.length) lastPickDir = path.dirname(paths[0]);
      resolve({ paths });
    });
  });
}

// ---- files passed on the command line / forwarded from other instances ----
const STEP_EXT = /\.(step|stp|iges|igs|brep|brp|sldprt|sldasm|x_t|xmt_txt|urdf|stl|obj)$/i;
const MESH_EXT = /\.(stl|obj)$/i;
const fileRegistry = new Map(); // id -> absolute path
let nextFileId = 1;
const pendingOpen = []; // ids not yet delivered to any client

function registerFiles(paths) {
  const ids = [];
  for (const raw of paths) {
    if (!raw) continue;
    const p = path.resolve(raw);
    try {
      if (!fs.statSync(p).isFile()) continue;
    } catch { log('missing file', p); continue; }
    const id = String(nextFileId++);
    fileRegistry.set(id, p);
    ids.push(id);
  }
  return ids;
}

/** Find a file referenced by an assembly next to it. SolidWorks keeps the original reference names
 *  (e.g. "rear container.SLDPRT") while Pack and Go adds suffixes ("rear container_261022.SLDPRT"),
 *  so an exact (case-insensitive) match is tried first, then "<stem>[_ -]<anything>.<same ext>". */
function findSibling(dir, want, only = '') { // only: 'exact' (same name) or 'fallback' (suffixed names)
  if (!want || /[\\/:]/.test(want) || want.includes('..') || !STEP_EXT.test(want)) return null;
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const w = want.toLowerCase();
  const exact = names.find((n) => n.toLowerCase() === w);
  if (only !== 'fallback' && exact) return path.join(dir, exact);
  if (only === 'exact') return null;
  const ext = path.extname(w), stem = w.slice(0, -ext.length);
  const cands = names.filter((n) => {
    const l = n.toLowerCase();
    return l.endsWith(ext) && l.length > w.length && l.startsWith(stem) && '_ -'.includes(l[stem.length]);
  }).sort((a, b) => a.length - b.length);
  return cands.length ? path.join(dir, cands[0]) : null;
}

/** A mesh referenced by a URDF: "package://pkg/meshes/x.stl", "../meshes/x.stl", "file:///.../x.stl" or "x.stl".
 *  Only mesh files below the URDF's parent folder are served (the ROS layout puts the URDF in <pkg>/urdf/ and the
 *  meshes in <pkg>/meshes/). Candidates, in order: the reference itself (package:// resolved against a folder named
 *  like the package first, relative paths against the URDF's folder), then the bare file name next to the URDF and
 *  in meshes/ folders. Returns an open file descriptor (checked after opening) or null. */
function openUrdfMesh(urdfPath, ref, only = '') { // only: 'exact' (the reference path) or 'fallback' (loose matches)
  if (!ref || !MESH_EXT.test(ref) || ref.length > 1024) return null;
  const r = ref.replace(/\\/g, '/');
  const base = r.split('/').pop();
  let rest = null, pkg = null;
  const m = /^(?:package|model):\/\/([^/]+)\/(.+)$/.exec(r);
  if (m) { pkg = m[1]; rest = m[2]; } else if (!/^[a-z]+:/i.test(r) && !r.startsWith('/')) rest = r;
  if (rest && rest.split('/').some((s) => s === '' || s.includes(':'))) rest = null;
  if (pkg && (pkg === '..' || pkg === '.' || pkg.includes(':'))) { pkg = null; rest = null; }
  const dir = path.dirname(urdfPath), up = path.dirname(dir);
  // exact: paths that honour the whole reference (package:// only through a folder named like the package);
  // loose: the package path with the package name ignored, then the bare file name
  let cands = [];
  const loose = [];
  if (pkg && rest) {
    if (path.basename(dir) === pkg) cands.push(path.join(dir, rest));
    if (path.basename(up) === pkg) cands.push(path.join(up, rest));
    cands.push(path.join(up, pkg, rest), path.join(dir, pkg, rest));
    loose.push(path.join(dir, rest), path.join(up, rest));
  } else if (rest) cands.push(path.resolve(dir, rest));
  loose.push(path.join(dir, base), path.join(dir, 'meshes', base), path.join(up, 'meshes', base));
  if (only === 'fallback') cands = loose.filter((c) => !cands.includes(c)); // what 'exact' did not try
  else if (only !== 'exact') cands.push(...loose);
  // canonical paths (native realpath gives the on-disk case on Windows too), compared exactly: correct for
  // case-insensitive folders and for case-sensitive ones (where two folders may differ only in case)
  const canon = (x) => fs.realpathSync.native(x);
  let root;
  try { root = canon(up); } catch { return null; }
  const win = process.platform === 'win32';
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const inside = (real) => real.length > prefix.length && real.startsWith(prefix);
  const sameName = (a, b) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (const c of [...new Set(cands)]) {
    let fd = null;
    try {
      const real = canon(c);
      if (!sameName(path.basename(real), base) || !inside(real) || !fs.statSync(real).isFile()) continue;
      // non-blocking open: a FIFO or device swapped in after the check must not stall the server (POSIX; 0 on Windows)
      fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      // the file that was opened must still be the checked one (no link swapped in between)
      const st = fs.fstatSync(fd, { bigint: true });
      const again = canon(c), st2 = fs.statSync(again, { bigint: true });
      if (!st.isFile() || again !== real || st2.ino !== st.ino || st2.dev !== st.dev) { fs.closeSync(fd); continue; }
      return { fd, size: Number(st.size), name: path.basename(real) };
    } catch { if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return null;
}

function fileInfo(id) {
  const p = fileRegistry.get(id);
  let size = 0, mtime = 0;
  try { const st = fs.statSync(p); size = st.size; mtime = st.mtimeMs; } catch { /* ignore */ }
  return { id, name: path.basename(p), size, mtime, dir: path.dirname(p) };
}

// ---- SSE clients (used for liveness + push "open file" events) ----
const clients = new Set();
let everConnected = false;
let exitTimer = null;

function broadcastOpen(ids) {
  if (!ids.length) return;
  if (clients.size === 0) { pendingOpen.push(...ids); return false; }
  const payload = `event: openfiles\ndata: ${JSON.stringify(ids.map(fileInfo))}\n\n`;
  for (const res of clients) res.write(payload);
  return true;
}

// A window that is closed sends /api/bye (pagehide beacon) -> exit shortly after the last one is gone.
// A connection that merely dropped (window asleep/frozen by the browser, system sleep) gets a long grace
// period instead: the window keeps working and reconnects when it wakes up.
// The decision is made for the connection that went away last (each window has its own id).
const byeCids = new Map(); // window id -> time of its goodbye
let lastGoneCid = null;
const CLOSE_GRACE_MS = 8000, DROP_GRACE_MS = 30 * 60 * 1000;
function scheduleExitCheck() {
  clearTimeout(exitTimer);
  if (clients.size > 0) return;
  const closed = lastGoneCid !== null && byeCids.has(lastGoneCid);
  exitTimer = setTimeout(() => {
    if (clients.size === 0 && everConnected) {
      log(closed ? 'no viewer windows left, exiting' : 'viewer connection lost for a long time, exiting');
      process.exit(0);
    }
  }, closed ? CLOSE_GRACE_MS : DROP_GRACE_MS);
}

// ---- automation bridge (MCP, see mcp.js) ----
// A command goes to the viewer window used last (SSE event "rpc"); the window posts its answer to /api/rpc/result.
const clientMeta = new Map(); // SSE response -> { cid, used }
const rpcPending = new Map(); // id -> { res, client, timer, extra }
let rpcSeq = 0;
const RPC_RESULT_MAX = 64 * 1048576; // screenshots
const hostOk = (req) => /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || ''); // no DNS rebinding
function rpcTarget() {
  let best = null, used = -1;
  for (const [c, m] of clientMeta) if (m.used >= used) { best = c; used = m.used; }
  return best;
}
let rpcBrowserAt = 0;
/** the window for a command; with none, one is opened (once for all commands waiting) and awaited */
async function rpcClient(ms, cancelled) {
  if (!clients.size && Date.now() - rpcBrowserAt > ms) { rpcBrowserAt = Date.now(); openBrowser(appUrl(serverUrl)); }
  for (const t0 = Date.now(); !clients.size && !cancelled() && Date.now() - t0 < ms;) await new Promise((r) => setTimeout(r, 200));
  return rpcTarget();
}
function rpcFinish(id, code, body) {
  const p = rpcPending.get(id);
  if (!p) return false;
  rpcPending.delete(id);
  clearTimeout(p.timer);
  if (!p.res.writableEnded) json(p.res, code, { ...body, ...(p.extra || {}) });
  return true;
}
/** paths for the "open" command: absolute, an existing regular file of a type the viewer opens */
function rpcPaths(list) {
  const ok = [], rejected = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string' || !raw) { rejected.push({ path: String(raw), error: '경로가 아닙니다' }); continue; }
    if (!path.isAbsolute(raw)) { rejected.push({ path: raw, error: '절대 경로가 필요합니다' }); continue; }
    if (!STEP_EXT.test(raw)) { rejected.push({ path: raw, error: '지원하지 않는 형식' }); continue; }
    try { if (!fs.statSync(raw).isFile()) throw new Error(); } catch { rejected.push({ path: raw, error: '파일이 없습니다' }); continue; }
    ok.push(raw);
  }
  return { ok, rejected };
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, max = 1e6) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => { total += c.length; if (total > max) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createServer(initialIds) {
  pendingOpen.push(...initialIds);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = decodeURIComponent(url.pathname);
    try {
      // only pages served as 127.0.0.1 / localhost: a site that rebinds its own name to 127.0.0.1 (DNS rebinding)
      // gets nothing, so it can neither read files nor join the event stream that carries automation commands
      if (!hostOk(req)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('forbidden'); }
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (p === '/api/hello') return json(res, 200, { app: APP_ID, pid: process.pid, version: getVersion() });

      // update endpoints: the custom header makes cross-site requests need a CORS preflight (which we never grant)
      // saving exported files (DXF) where the user chose; the custom header keeps other sites out (CORS preflight)
      if (p.startsWith('/api/save/')) {
        if (req.headers['x-stepviewer'] !== '1') return json(res, 403, { error: 'forbidden' });
        if (p === '/api/save/defaults' && req.method === 'GET') return json(res, 200, { dir: defaultSaveDir() });
        if (p === '/api/save/pick-folder' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          return json(res, 200, { path: await pickFolder(typeof body.initial === 'string' ? body.initial : '') });
        }
        if (p === '/api/save/file' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req, 64e6) || '{}');
          const r = saveExport(body);
          return json(res, r.error && !r.exists ? 400 : 200, r); // "already exists" is an answer, not a failure
        }
        if (p === '/api/save/video-check' && req.method === 'POST') {
          const r = videoCheck(JSON.parse(await readBody(req) || '{}'));
          return json(res, 200, r); // a refused place is an answer (the page says why)
        }
        if (p === '/api/save/video' && req.method === 'POST') {
          const r = await videoSave(req);
          return json(res, r.error && !r.exists ? 400 : 200, r);
        }
        return json(res, 404, { error: 'not found' });
      }

      if (p.startsWith('/api/update/')) {
        if (req.headers['x-stepviewer'] !== '1') return json(res, 403, { error: 'forbidden' });
        if (p === '/api/update/check' && req.method === 'GET') {
          const current = getVersion();
          try {
            const rel = await latestRelease();
            const newer = compareVersions(rel.version, current) > 0;
            return json(res, 200, { current, latest: rel.version, newer, url: rel.url, notes: rel.notes, published: rel.published,
              canUpdate: newer && !!rel.asset && !!updateTarget(),
              reason: !newer ? null : !rel.asset ? '릴리즈에 StepViewer.exe 파일이 없습니다.' : !updateTarget() ? '개발 모드에서는 자동 업데이트를 할 수 없습니다.' : null });
          } catch (e) {
            return json(res, 200, { current, latest: null, newer: false, canUpdate: false, url: RELEASES_PAGE, error: `최신 버전을 확인하지 못했습니다: ${e.message || e}` });
          }
        }
        if (p === '/api/update/start' && req.method === 'POST') {
          if (!['downloading', 'checking', 'verifying', 'restarting'].includes(upd.phase)) runUpdate();
          return json(res, 202, { ok: true });
        }
        if (p === '/api/update/cancel' && req.method === 'POST') {
          if (upd.phase === 'downloading' && updAbort) updAbort.abort(new Error('cancelled'));
          return json(res, 200, { ok: true, phase: upd.phase });
        }
        if (p === '/api/update/status' && req.method === 'GET') return json(res, 200, { ...upd, current: getVersion() });
        return json(res, 404, { error: 'not found' });
      }

      if (p === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        req.socket.setTimeout(0);
        clients.add(res);
        everConnected = true;
        clearTimeout(exitTimer);
        if (pendingOpen.length) {
          const ids = pendingOpen.splice(0);
          res.write(`event: openfiles\ndata: ${JSON.stringify(ids.map(fileInfo))}\n\n`);
        }
        const ka = setInterval(() => res.write(': ka\n\n'), 20000);
        const cid = url.searchParams.get('cid') || '';
        clientMeta.set(res, { cid, used: Date.now() });
        req.on('close', () => {
          clearInterval(ka); clients.delete(res); clientMeta.delete(res); lastGoneCid = cid; scheduleExitCheck();
          for (const [id, pr] of rpcPending) if (pr.client === res) rpcFinish(id, 502, { ok: false, error: '뷰어 창이 닫혔습니다.' });
        });
        return;
      }

      // the window the user touched last receives automation commands (beacon: no custom header possible)
      if (p === '/api/active' && req.method === 'POST') {
        const cid = url.searchParams.get('cid') || '';
        for (const m of clientMeta.values()) if (m.cid === cid) m.used = Date.now();
        res.writeHead(204); return res.end();
      }

      // automation: { cmd, args, timeout_ms } -> the window's answer { ok, result | error }
      if (p === '/api/rpc' && req.method === 'POST') {
        if (req.headers['x-stepviewer'] !== '1' || !hostOk(req)) return json(res, 403, { ok: false, error: 'forbidden' });
        const body = JSON.parse(await readBody(req) || '{}');
        if (typeof body.cmd !== 'string') return json(res, 400, { ok: false, error: 'cmd missing' });
        let args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {}, extra = null, okPaths = null;
        if (body.cmd === 'open') { // the server checks the paths; the window only gets registered file ids
          const { ok, rejected } = rpcPaths(args.paths);
          if (!ok.length) return json(res, 200, { ok: false, error: '열 수 있는 파일이 없습니다.', rejected });
          okPaths = ok;
          if (rejected.length) extra = { rejected };
        }
        // a caller that gives up (MCP request cancelled, client gone) must not have its command run later
        let gone = false;
        res.on('close', () => { gone = true; });
        const client = await rpcClient(30000, () => gone);
        if (gone) return;
        if (!client) return json(res, 503, { ok: false, error: '뷰어 창이 열리지 않았습니다.' });
        if (okPaths) args = { files: registerFiles(okPaths).map(fileInfo) };
        const id = ++rpcSeq;
        const ms = Math.max(1000, Math.min(Number(body.timeout_ms) || 120000, 1800000));
        // the caller gone (or out of time) before the answer: the window drops what the command started
        const cancel = () => { if (!client.writableEnded) client.write(`event: rpc-cancel\ndata: ${JSON.stringify({ id })}\n\n`); };
        rpcPending.set(id, { res, client, extra, timer: setTimeout(() => { rpcFinish(id, 504, { ok: false, error: `${ms / 1000}s 안에 응답이 없습니다.` }); cancel(); }, ms) });
        res.on('close', () => { if (rpcPending.has(id)) { clearTimeout(rpcPending.get(id).timer); rpcPending.delete(id); cancel(); } });
        client.write(`event: rpc\ndata: ${JSON.stringify({ id, cmd: body.cmd, args })}\n\n`);
        return;
      }
      if (p === '/api/rpc/result' && req.method === 'POST') {
        if (req.headers['x-stepviewer'] !== '1' || !hostOk(req)) return json(res, 403, { error: 'forbidden' });
        const body = JSON.parse(await readBody(req, RPC_RESULT_MAX) || '{}');
        const ok = rpcFinish(body.id, 200, body.ok ? { ok: true, result: body.result } : { ok: false, error: String(body.error || 'failed') });
        res.writeHead(ok ? 204 : 404); return res.end();
      }

      if (p === '/api/bye' && req.method === 'POST') {
        const now = Date.now();
        for (const [k, t] of byeCids) if (now - t > 60000) byeCids.delete(k);
        byeCids.set(url.searchParams.get('cid') || '', now);
        res.writeHead(204); res.end();
        scheduleExitCheck();
        return;
      }

      // '열기' button of the desktop app: native dialog; the chosen files go back to the asking window only
      if (p === '/api/pick-files' && req.method === 'POST') {
        if (req.headers['x-stepviewer'] !== '1') return json(res, 403, { error: 'forbidden' });
        if (pickOpen) return json(res, 200, { busy: true }); // one dialog at a time, whichever window asked
        pickOpen = true;
        let r;
        try { r = await pickFiles(); } finally { pickOpen = false; }
        if (!r) return json(res, 200, { unavailable: true });
        return json(res, 200, { files: registerFiles(r.paths.filter((f) => STEP_EXT.test(f))).map(fileInfo), skipped: r.paths.filter((f) => !STEP_EXT.test(f)).map((f) => path.basename(f)) });
      }

      if (p === '/api/open' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        const ids = registerFiles(Array.isArray(body.paths) ? body.paths : []);
        const delivered = clients.size > 0;
        if (delivered) broadcastOpen(ids); else { pendingOpen.push(...ids); openBrowser(appUrl(serverUrl)); }
        return json(res, 200, { ok: true, ids, delivered });
      }

      if (p === '/api/focus' && req.method === 'POST') {
        if (clients.size === 0) openBrowser(appUrl(serverUrl));
        for (const c of clients) c.write('event: focus\ndata: {}\n\n');
        return json(res, 200, { ok: true });
      }

      const sib = /^\/api\/sibling\/(\d+)$/.exec(p);
      if (sib) {
        const owner = fileRegistry.get(sib[1]);
        if (!owner) return json(res, 404, { error: 'unknown file' });
        const want = url.searchParams.get('name') || '';
        const only = url.searchParams.get('only') || ''; // 'exact' / 'fallback' (see openUrdfMesh, findSibling)
        if (/\.urdf$/i.test(owner)) { // URDF meshes: resolved, checked and opened in one step
          const f = openUrdfMesh(owner, want, only);
          if (!f) { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end(); }
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.size, 'Cache-Control': 'no-store', 'X-File-Name': encodeURIComponent(f.name) });
          // pipeline closes the file when the client goes away or the read fails
          pipeline(fs.createReadStream(null, { fd: f.fd, autoClose: true }), res, (err) => { if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log('mesh send', err.message); });
          return;
        }
        let fp = findSibling(path.dirname(owner), want, only);
        if (fp) { // no links/junctions out of the folder: the real path must be a regular file in the owner's real folder
          try {
            const real = fs.realpathSync(fp);
            if (path.dirname(real).toLowerCase() !== fs.realpathSync(path.dirname(owner)).toLowerCase() || !fs.statSync(real).isFile()) fp = null;
            else fp = real;
          } catch { fp = null; }
        }
        if (!fp) { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end(); } // not an error: optional reference
        const st = fs.statSync(fp);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-File-Name': encodeURIComponent(path.basename(fp)) });
        // pipeline closes the file when the client goes away (cancelled load) or the read fails
        pipeline(fs.createReadStream(fp), res, (err) => { if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log('file send', err.message); });
        return;
      }

      const m = /^\/api\/file\/(\d+)$/.exec(p);
      if (m) {
        const fp = fileRegistry.get(m[1]);
        if (!fp) return json(res, 404, { error: 'unknown file' });
        const st = fs.statSync(fp);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
        // pipeline closes the file when the client goes away (cancelled load) or the read fails
        pipeline(fs.createReadStream(fp), res, (err) => { if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log('file send', err.message); });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      if (p === '/' || p === '/index.html') { res.writeHead(302, { Location: `/b/${getBuildId()}/`, 'Cache-Control': 'no-store' }); return res.end(); }
      const bm = /^\/b\/[\w-]+(\/.*)$/.exec(p);
      const assetPath = bm ? bm[1] : p;
      const buf = getAsset(assetPath);
      if (!buf) { res.writeHead(404); return res.end('not found'); }
      const ext = path.extname(assetPath.endsWith('/') ? 'index.html' : assetPath).toLowerCase() || '.html';
      // content ETag + no-cache: the browser revalidates every load (cheap 304), so a rebuilt exe is
      // never shadowed by app files cached from an older version
      const etag = assetEtag(assetPath, buf);
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }); return res.end(); }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': buf.length,
        'Cache-Control': sea ? 'no-cache' : 'no-store',
        ETag: etag,
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
    } catch (e) {
      log('request error', p, e && e.stack);
      if (!res.headersSent) json(res, 500, { error: String(e) });
      else res.end();
    }
  });
  server.keepAliveTimeout = 5000;
  server.requestTimeout = 0;
  return server;
}

// ---- browser launching ----
function findBrowser() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env['LOCALAPPDATA'] || '';
  const candidates = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return candidates.find((c) => { try { return fs.existsSync(c); } catch { return false; } });
}

let serverUrl = '';
function openBrowser(url) {
  if (process.env.STEPVIEWER_NO_BROWSER === '1') return;
  const browser = findBrowser();
  try {
    if (browser) {
      const profile = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'StepViewer', 'profile');
      spawn(browser, [
        `--app=${url}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--start-maximized',
        '--disable-features=CalculateNativeWinOcclusion',
      ], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    log('opened browser', browser || 'default', url);
  } catch (e) {
    log('failed to open browser', e && e.message);
  }
}

// ---- single instance handling ----
function request(port, method, p, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, timeout: 1500,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    if (data) req.write(data);
    req.end();
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => { server.off('listening', onOk); reject(e); };
    const onOk = () => { server.off('error', onErr); resolve(server.address().port); };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(port, '127.0.0.1');
  });
}

// Instance file lets a second launch find us even when we had to fall back to a random port.
const INSTANCE_FILE = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'StepViewer', 'instance.json');
function readInstancePort() {
  try { return JSON.parse(fs.readFileSync(INSTANCE_FILE, 'utf8')).port || null; } catch { return null; }
}
function writeInstanceFile(port) {
  try {
    fs.mkdirSync(path.dirname(INSTANCE_FILE), { recursive: true });
    fs.writeFileSync(INSTANCE_FILE, JSON.stringify({ port, pid: process.pid }));
    process.on('exit', () => {
      try { if (JSON.parse(fs.readFileSync(INSTANCE_FILE, 'utf8')).pid === process.pid) fs.unlinkSync(INSTANCE_FILE); } catch { /* ignore */ }
    });
  } catch (e) { log('instance file write failed', e.message); }
}

// Atomic startup lock: exactly one of several simultaneous launches becomes the server.
const LOCK_FILE = path.join(path.dirname(INSTANCE_FILE), 'instance.lock');
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      process.on('exit', () => { try { if (fs.readFileSync(LOCK_FILE, 'utf8') === String(process.pid)) fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ } });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return true; // can't lock at all -> just run
      let pid = 0;
      try { pid = Number(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { /* ignore */ }
      if (pid && pidAlive(pid)) return false;
      try { fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ } // stale lock
    }
  }
  return false;
}

async function findRunning(ports) {
  for (const p of ports) {
    if (!p) continue;
    const hello = await request(p, 'GET', '/api/hello');
    if (hello && hello.app === APP_ID) return p;
  }
  return null;
}

async function forwardTo(port, files) {
  const absPaths = files.map((f) => path.resolve(f));
  if (absPaths.length) await request(port, 'POST', '/api/open', { paths: absPaths });
  else await request(port, 'POST', '/api/focus');
  log('forwarded to running instance on', port, absPaths.join(', '));
  process.exit(0);
}

function cleanupAfterUpdate() {
  const exe = updateTarget();
  if (!exe) return;
  let tries = 0;
  const tick = () => {
    let left = 0;
    for (const f of [exe + '.old', exe + '.download']) {
      if (!fs.existsSync(f)) continue;
      try { fs.unlinkSync(f); } catch { left++; }
    }
    if (left && ++tries < 20) setTimeout(tick, 1000);
  };
  tick();
}

async function main() {
  // run by the updater of the previous version to make sure this exe starts and is the expected version
  const chk = process.argv.find((a) => a.startsWith('--sv-check-version='));
  if (chk) process.exit(chk.slice(chk.indexOf('=') + 1) === getVersion() ? 0 : 3);
  // started by an update: the previous process must be gone before we take its port / lock
  const after = process.argv.find((a) => a.startsWith('--after-update='));
  const afterUpdate = !!after;
  if (after) {
    const pid = Number(after.split('=')[1]);
    for (let i = 0; i < 100 && pid && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 150));
    log('started after update', getVersion());
  }
  const self = new Set([process.execPath, __filename].map((p) => path.resolve(p).toLowerCase()));
  const args = process.argv.slice(1).filter((a) => !a.startsWith('--') && !self.has(path.resolve(a).toLowerCase()));
  const files = args.filter((a) => STEP_EXT.test(a));
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const explicitPort = !!portArg; // explicit port (tests/dev) = isolated instance, no single-instance discovery
  const port = explicitPort ? Number(portArg.split('=')[1]) : PREFERRED_PORT;

  // Another instance running? Forward files to it and quit.
  const running = await findRunning(explicitPort ? [port] : [port, readInstancePort()]);
  if (running) return forwardTo(running, files);
  if (!explicitPort && !acquireLock()) {
    // another launch is starting up right now: wait for it, then hand over our files
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const p = await findRunning([port, readInstancePort()]);
      if (p) return forwardTo(p, files);
    }
    log('lock holder never came up, starting standalone');
  }

  const server = createServer(registerFiles(files));
  let actualPort;
  try {
    actualPort = await listen(server, port);
  } catch (e) {
    // Lost a race with a simultaneous launch (e.g. several files opened at once from Explorer)?
    for (let i = 0; i < 10; i++) {
      const p = await findRunning([port, explicitPort ? null : readInstancePort()]);
      if (p) return forwardTo(p, files);
      await new Promise((r) => setTimeout(r, 150));
    }
    log('preferred port busy (another program), using random port', e.code);
    actualPort = await listen(server, 0);
  }
  if (!explicitPort) writeInstanceFile(actualPort);
  cleanupAfterUpdate(); // only now: we are the instance, so no update of ours can be in progress
  serverUrl = `http://127.0.0.1:${actualPort}/`;
  log('StepViewer listening on', serverUrl, sea ? '(packaged)' : '(dev)', getVersion());
  if (afterUpdate) {
    // the windows of the previous version reconnect by themselves (and reload); open one only if none does
    setTimeout(() => { if (clients.size === 0) openBrowser(appUrl(serverUrl)); }, 8000);
  } else openBrowser(appUrl(serverUrl));

  // Tests: a server started by a test script ends with it, even when the script is killed (no orphaned servers).
  const parentPid = Number(process.env.STEPVIEWER_PARENT_PID);
  if (parentPid > 0) setInterval(() => { try { process.kill(parentPid, 0); } catch { log('parent process gone, exiting'); process.exit(0); } }, 2000).unref();

  // If no window ever connects (browser failed to open), don't linger forever.
  setTimeout(() => {
    if (!everConnected && process.env.STEPVIEWER_KEEPALIVE !== '1') { log('no client connected in 120s, exiting'); process.exit(0); }
  }, 120000);
}

/** `--mcp`: MCP server on stdin/stdout that drives the viewer (started here if needed) through /api/rpc */
function mcpMain() {
  let runMcp;
  if (sea) { // packaged: mcp.js is an embedded asset (only built-in modules)
    const m = { exports: {} };
    new Function('module', 'exports', 'require', sea.getAsset('mcp.js', 'utf8'))(m, m.exports, require);
    runMcp = m.exports;
  } else runMcp = require('./mcp.js');
  // STEPVIEWER_MCP_PORT: talk to that (test) instance only and never start one
  const fixed = Number(process.env.STEPVIEWER_MCP_PORT) || null;
  let launched = 0;
  runMcp({
    version: getVersion(),
    log,
    findPort: (p) => findRunning(p ? [p] : fixed ? [fixed] : [PREFERRED_PORT, readInstancePort()]),
    launch: () => {
      if (fixed) return false;
      if (Date.now() - launched < 20000) return true; // one start at a time
      launched = Date.now();
      spawn(process.execPath, sea ? [] : [__filename], { detached: true, stdio: 'ignore' }).unref();
      log('started the viewer');
      return true;
    },
  });
}

process.on('uncaughtException', (e) => log('uncaught', e && e.stack));
if (MCP_MODE) mcpMain(); else main();
