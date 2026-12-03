// HTML 注入、内置免口令资源（CA 下载 / manifest / 白底 PNG 图标 / 诊断页）与不可用引导页。
//
// 从 Rust 内核 gateway/src/inject.rs 1:1 移植。
//
// 约束：
//   - 功能 UI 仅由同源 /__agy/powertools.js 提供，绝不再注入任何旧版中文或用量脚本。
//   - 内置免口令路由仅限固定集合（/__agy/ca.crt、manifest、icon、diag），天然免疫目录穿越。
//   - Antigravity 2.34+ 首页 csrfToken 为空时，按当前模式（本机 hub_<port>.json / SSH 远端 ls_*.json）填回。
//   - Android 桌面图标必须白底无 alpha（Node 内置 zlib 逐像素 src-over 合成）。

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { atomicWriteFile } from './atomic-fs.mjs';
import { dataDir, findPids, homeDir, outputTimeout, pidExe } from './gateway-sys.mjs';
import { devtoolsOk, localCsrf, remoteCsrf, remotePort } from './gateway-upstream.mjs';

export const APP_NAME_LOCAL = 'Antigravity';
export const APP_NAME_SSH = 'Agy SSH';

export const AgyStatus = Object.freeze({
  NotInstalled: 'not_installed',
  NotRunning: 'not_running',
  NoUpstream: 'no_upstream',
  RemoteDown: 'remote_down',
});

export function appName(sshWeb = remotePort() != null) {
  return sshWeb ? APP_NAME_SSH : APP_NAME_LOCAL;
}

function parseIconPath(cleanPath) {
  const m = cleanPath.match(/^\/__agy\/icon-(\d+)(-maskable)?\.png$/);
  if (!m) return null;
  const size = Number(m[1]);
  if (!Number.isInteger(size) || size <= 0 || size > 1024) return null;
  return { size, maskable: Boolean(m[2]) };
}

function iconCacheDir(opts = {}) {
  return join(dataDir(opts), 'cache');
}

function iconVersion(opts = {}) {
  let latest = 0;
  try {
    const dir = iconCacheDir(opts);
    for (const name of readdirSync(dir)) {
      if (name.startsWith('icon-') && name.endsWith('.png')) {
        try {
          const secs = Math.floor(statSync(join(dir, name)).mtimeMs / 1000);
          if (secs > latest) latest = secs;
        } catch {}
      }
    }
  } catch {}
  return latest;
}

// ============================================================
// PNG 白底合成（移除 alpha 通道，避免 Android 桌面图标黑边）
// ============================================================

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** 把 8bit RGB/RGBA PNG 合成到白色实底，输出不含 alpha 的 RGB PNG。 */
export function flattenPngOnWhite(data) {
  if (!Buffer.isBuffer(data) || data.length < 8 || !data.subarray(0, 8).equals(PNG_SIG)) {
    return null;
  }

  let pos = 8;
  let w = 0;
  let h = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts = [];

  while (pos + 8 <= data.length) {
    const len = data.readUInt32BE(pos);
    const type = data.subarray(pos + 4, pos + 8).toString('ascii');
    if (pos + 12 + len > data.length) return null;
    const body = data.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      if (body.length < 13) return null;
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      bitDepth = body[8];
      colorType = body[9];
    } else if (type === 'IDAT') {
      idatParts.push(body);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2) || w === 0 || h === 0) {
    return null;
  }

  const channels = colorType === 6 ? 4 : 3;
  const rowLen = w * channels;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idatParts));
  } catch {
    return null;
  }
  if (raw.length < (rowLen + 1) * h) return null;

  const pixels = Buffer.allocUnsafe(rowLen * h);
  const prev = Buffer.alloc(rowLen);
  let rp = 0;

  for (let y = 0; y < h; y += 1) {
    const ft = raw[rp++];
    const curOff = y * rowLen;
    for (let x = 0; x < rowLen; x += 1) {
      const a = x >= channels ? pixels[curOff + x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      const v = raw[rp + x];
      let val;
      if (ft === 0) val = v;
      else if (ft === 1) val = (v + a) & 0xff;
      else if (ft === 2) val = (v + b) & 0xff;
      else if (ft === 3) val = (v + ((a + b) >> 1)) & 0xff;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
        val = (v + pr) & 0xff;
      } else {
        return null;
      }
      pixels[curOff + x] = val;
    }
    pixels.copy(prev, 0, curOff, curOff + rowLen);
    rp += rowLen;
  }

  // 合成到纯白背景，编码为 colortype=2（RGB，无 alpha）
  const outRowLen = w * 3;
  const scanlines = Buffer.allocUnsafe((outRowLen + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const dstLine = y * (outRowLen + 1);
    scanlines[dstLine] = 0; // filter None
    for (let x = 0; x < w; x += 1) {
      const srcIdx = (y * w + x) * channels;
      const dstIdx = dstLine + 1 + x * 3;
      if (channels === 4) {
        const a = pixels[srcIdx + 3];
        const inv = 255 - a;
        scanlines[dstIdx] = Math.min(255, Math.floor((pixels[srcIdx] * a + 255 * inv) / 255));
        scanlines[dstIdx + 1] = Math.min(255, Math.floor((pixels[srcIdx + 1] * a + 255 * inv) / 255));
        scanlines[dstIdx + 2] = Math.min(255, Math.floor((pixels[srcIdx + 2] * a + 255 * inv) / 255));
      } else {
        scanlines[dstIdx] = pixels[srcIdx];
        scanlines[dstIdx + 1] = pixels[srcIdx + 1];
        scanlines[dstIdx + 2] = pixels[srcIdx + 2];
      }
    }
  }

  const compressed = deflateSync(scanlines);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function iconPng(size, opts = {}) {
  const dir = iconCacheDir(opts);
  const cachePath = join(dir, `icon-${size}.png`);
  try {
    return readFileSync(cachePath);
  } catch {}

  if (process.platform !== 'darwin') return null;
  const src = '/Applications/Antigravity.app/Contents/Resources/icon.icns';
  if (!existsSync(src)) return null;

  try {
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `icon-${size}.${process.pid}.raw.png`);
    const out = await outputTimeout(
      '/usr/bin/sips',
      ['-s', 'format', 'png', '-Z', String(size), src, '--out', tmp],
      10_000,
    );
    if (!out?.ok || !existsSync(tmp)) {
      try { unlinkSync(tmp); } catch {}
      return null;
    }
    const raw = readFileSync(tmp);
    try { unlinkSync(tmp); } catch {}
    const flat = flattenPngOnWhite(raw) || raw;
    atomicWriteFile(cachePath, flat);
    return flat;
  } catch {
    return null;
  }
}

export function manifestJson(opts = {}) {
  const sshWeb = typeof opts.sshWeb === 'boolean' ? opts.sshWeb : remotePort() != null;
  const v = iconVersion(opts);
  const name = appName(sshWeb);
  return JSON.stringify({
    // id 固定为 "/__agy/"，保持与旧版 WebAPK 身份一致以便原地更新
    id: '/__agy/',
    name,
    short_name: name,
    description: sshWeb ? '开发机上的 Antigravity（经 SSH）' : 'Antigravity 远程界面',
    // start_url 必须是 "/"（manifest 相对路径以 manifest 自身 URL 为基准，"./" 会错落到 /__agy/）
    start_url: '/',
    scope: '/',
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    orientation: 'any',
    background_color: '#FAF9F5',
    theme_color: '#FAF9F5',
    icons: [
      { src: `/__agy/icon-192.png?v=${v}`, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: `/__agy/icon-512.png?v=${v}`, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: `/__agy/icon-512-maskable.png?v=${v}`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    prefer_related_applications: false,
  });
}

/**
 * 查内置免口令资源；非内置路径返回 null（交由鉴权与后续路由处理）。
 * ⚠️ `/__agy/powertools.js` 必须走鉴权后交付，绝不放进此表。
 */
export async function builtinAsset(cleanPath, caPem, opts = {}) {
  if (cleanPath === '/__agy/ca.crt') {
    return {
      body: Buffer.from(caPem || '', 'utf8'),
      contentType: 'application/x-x509-ca-cert',
      cache: 'no-cache',
    };
  }
  if (cleanPath === '/__agy/manifest.webmanifest') {
    return {
      body: Buffer.from(manifestJson(opts), 'utf8'),
      contentType: 'application/manifest+json; charset=utf-8',
      cache: 'no-cache',
    };
  }
  if (cleanPath === '/__agy/icon.png') {
    const png = await iconPng(192, opts);
    return png ? { body: png, contentType: 'image/png', cache: 'no-cache' } : null;
  }
  if (cleanPath === '/__agy/diag') {
    return {
      body: Buffer.from(DIAG_HTML, 'utf8'),
      contentType: 'text/html; charset=utf-8',
      cache: 'no-store',
    };
  }
  const icon = parseIconPath(cleanPath);
  if (icon) {
    const png = await iconPng(icon.size, opts);
    return png ? { body: png, contentType: 'image/png', cache: 'no-cache' } : null;
  }
  return null;
}

// ============================================================
// HTML 注入（与 Rust inject.rs 1:1 对齐）
// ============================================================

const BASE_STYLE = `<style id="agy-mobile-patch">
  html, body { -webkit-text-size-adjust: 100%; }
  input, textarea, select { font-size: 16px !important; }
  * { -webkit-overflow-scrolling: touch; }
</style>
`;

const BRANDING_JS = `<script>
(function () {
  var ICON = '/__agy/icon.png';
  var TITLE = '__AGY_APP_NAME__';
  var busy = false;
  function paint() {
    if (busy) { return; }
    busy = true;
    try {
      if (document.title !== TITLE) { document.title = TITLE; }
      var old = document.querySelectorAll(
        "link[rel*='icon'], link[rel='apple-touch-icon'], link[rel='mask-icon']");
      for (var i = 0; i < old.length; i++) { old[i].parentNode.removeChild(old[i]); }
      var defs = [['icon','192x192'],['apple-touch-icon','180x180'],['shortcut icon','192x192']];
      for (var j = 0; j < defs.length; j++) {
        var l = document.createElement('link');
        l.rel = defs[j][0]; l.type = 'image/png'; l.sizes = defs[j][1]; l.href = ICON;
        document.head.appendChild(l);
      }
    } finally { busy = false; }
  }
  paint();
  try {
    var t = document.querySelector('title');
    var timer = null;
    new MutationObserver(function () {
      if (timer) { return; }
      timer = setTimeout(function () { timer = null; paint(); }, 50);
    }).observe(t || document.head, { childList: true, subtree: true, characterData: true });
  } catch (e) {}
})();
</script>
`;

const MANIFEST_TAGS = `<link rel="manifest" href="/__agy/manifest.webmanifest">
<meta name="apple-mobile-web-app-title" content="__AGY_APP_NAME__">
<meta name="application-name" content="__AGY_APP_NAME__">
<meta name="theme-color" content="#FAF9F5">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
`;

const INSTALL_HINT = `<style id="agy-install-hint-style">
#agy-hint{position:fixed;left:0;right:0;bottom:0;z-index:2147483000;
  background:#2c2c2a;color:#fff;font:13px/1.5 -apple-system,system-ui,sans-serif;
  padding:10px 14px calc(10px + env(safe-area-inset-bottom));
  display:flex;gap:10px;align-items:flex-start;
  box-shadow:0 -2px 12px rgba(0,0,0,.18)}
#agy-hint .t{flex:1;-webkit-user-select:none;user-select:none}
#agy-hint b{font-weight:600}
#agy-hint a{color:#9ecbff;text-decoration:underline}
#agy-hint button{background:none;border:0;color:#9a9a96;font-size:18px;
  line-height:1;padding:0 2px;cursor:pointer}
</style>
<script>
(function () {
  function standalone() {
    try {
      if (window.matchMedia &&
          window.matchMedia('(display-mode: standalone), (display-mode: window-controls-overlay)').matches) {
        return true;
      }
      return window.navigator.standalone === true;
    } catch (e) { return false; }
  }
  function narrow() {
    var w = (document.body && document.body.clientWidth) || window.innerWidth || 0;
    return w > 0 && w < 640;
  }
  if (standalone()) { return; }
  function off(kind) {
    try {
      return kind === 'cert'
        ? sessionStorage.getItem('__agyCertHintOff') === '1'
        : localStorage.getItem('__agyHintOff') === '1';
    } catch (e) { return false; }
  }
  function setOff(kind) {
    try {
      if (kind === 'cert') { sessionStorage.setItem('__agyCertHintOff', '1'); }
      else { localStorage.setItem('__agyHintOff', '1'); }
    } catch (e) {}
  }
  var insecure = !window.isSecureContext;
  function mount() {
    if (document.getElementById('agy-hint')) { return; }
    var d = document.createElement('div');
    d.id = 'agy-hint';
    if (insecure) {
      if (off('cert')) { return; }
      var mobile = narrow();
      var msg = '<b>⚠️ 证书未受信任</b><br>'
        + '这会让页面显示「不安全」，也无法装成应用。'
        + '<br><br>'
        + '<b>怎么修：</b><br>'
        + '1. <a href="/__agy/ca.crt" rel="noopener">下载根证书 ca.crt</a><br>'
        + '2. 在系统里导入它<br>'
        + '3. <b>关键一步</b>：去设置里把它设为「信任 / 始终信任」<br>'
        + '4. 完全关闭浏览器再打开本页<br><br>'
        + '<span style="opacity:.7;font-size:12px">'
        + (mobile
            ? '<b>iPhone（必须用 Safari 打开本页）</b>：点上面的链接 →「允许」下载描述文件 → '
              + '打开「设置」，顶部点「已下载描述文件」→ 安装 → '
              + '再去 设置 → 通用 → 关于本机 → 证书信任设置 → 打开「Antigravity Local CA」开关<br>'
              + '<b>安卓</b>：下载后去 设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书 → 选择刚下载的文件'
            : '<b>Mac</b>：在设置 → 账号与网络 → 网页访问里点「安装根证书」即可自动完成；'
              + '手动安装：双击 ca.crt → 钥匙串访问 → 找到证书 → 改为「始终信任」')
        + '</span>';
      d.innerHTML = '<div class="t">' + msg + '</div>'
        + '<button aria-label="关闭">&times;</button>';
      d.querySelector('button').addEventListener('click', function () {
        setOff('cert');
        d.remove();
      });
      document.body.appendChild(d);
      return;
    }
    if (!narrow() || off('install')) { return; }
    var msg2 = '<b>可以装成应用。</b><br>'
      + '安卓 Chrome：右上角菜单 →「安装应用 / 添加到主屏幕」；'
      + 'iPhone Safari：分享 →「添加到主屏幕」。'
      + '<br><span style="opacity:.65">装完后全屏无地址栏，像原生 App。</span>';
    d.innerHTML = '<div class="t">' + msg2 + '</div>'
      + '<button aria-label="关闭">&times;</button>';
    d.querySelector('button').addEventListener('click', function () {
      setOff('install');
      d.remove();
    });
    document.body.appendChild(d);
  }
  if (document.body) { mount(); }
  else { document.addEventListener('DOMContentLoaded', mount); }
})();
</script>
`;

const CLEAN_JS = `<script>
(function () {
  window.__AGY_GATEWAY__ = true;
  document.documentElement.setAttribute('data-agy-gateway', '1');
  try {
    var KEY = 'jetski.developer.featureEnvironmentOverride';
    var raw = localStorage.getItem(KEY);
    if (raw && raw.indexOf('__agyShell') >= 0) { localStorage.removeItem(KEY); }
  } catch (e) {}
})();
</script>
`;

const DIAG_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>诊断 · Antigravity Hub</title>
<style>
  body{font:14px/1.7 -apple-system,BlinkMacSystemFont,sans-serif;
       max-width:640px;margin:0 auto;padding:24px;color:#1d1d1f;background:#faf9f5}
  h1{font-size:18px}
  table{border-collapse:collapse;width:100%;margin-top:12px}
  td{padding:7px 4px;border-bottom:1px solid #e5e5e0;vertical-align:top}
  td:first-child{color:#6e6e73;width:42%}
  .ok{color:#1a7f37;font-weight:600}
  .no{color:#cf222e;font-weight:600}
</style></head><body>
<h1>诊断</h1>
<table>
  <tr><td>安全上下文</td><td id="sec">—</td></tr>
  <tr><td>服务工作者</td><td id="sw">—</td></tr>
  <tr><td>独立窗口</td><td id="standalone">—</td></tr>
  <tr><td>屏幕宽度</td><td id="w">—</td></tr>
  <tr><td>协议</td><td id="proto">—</td></tr>
</table>
<script>
(function () {
  function set(id, txt, ok) {
    var e = document.getElementById(id);
    e.textContent = txt;
    e.className = ok === true ? 'ok' : (ok === false ? 'no' : '');
  }
  set('sec', window.isSecureContext ? '是' : '否（根证书未受信任）', !!window.isSecureContext);
  var swOk = 'serviceWorker' in navigator;
  set('sw', swOk ? '可用' : '不可用（需要安全上下文）', swOk);
  var s = window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  set('standalone', s ? '是（已装成应用）' : '否（在浏览器里）', null);
  document.getElementById('w').textContent = window.innerWidth + ' px';
  document.getElementById('proto').textContent = location.protocol;
})();
</script>
</body></html>
`;

function setTitle(html, name) {
  const lower = html.toLowerCase();
  const open = lower.indexOf('<title');
  if (open === -1) return html;
  const closeRel = lower.indexOf('</title>', open);
  if (closeRel === -1) return html;
  const closeEnd = closeRel + '</title>'.length;
  return `${html.slice(0, open)}<title>${name}</title>${html.slice(closeEnd)}`;
}

function fillEmptyCsrf(html, upstreamPort, opts = {}) {
  const EMPTY = '"csrfToken":""';
  if (!html.includes(EMPTY)) return html;
  const isRemote = typeof opts.sshWeb === 'boolean' ? opts.sshWeb : remotePort() != null;
  let token = '';
  if (typeof opts.csrfToken === 'string') {
    token = opts.csrfToken;
  } else if (isRemote) {
    token = remoteCsrf();
  } else if (upstreamPort > 0) {
    token = localCsrf(upstreamPort, opts) || '';
  }
  if (!token) return html;
  return html.replace(EMPTY, `"csrfToken":"${token}"`);
}

function buildPatchSnippet(sshWeb) {
  const name = appName(sshWeb);
  return (
    BASE_STYLE +
    BRANDING_JS.replaceAll('__AGY_APP_NAME__', name) +
    MANIFEST_TAGS.replaceAll('__AGY_APP_NAME__', name) +
    INSTALL_HINT +
    CLEAN_JS
  );
}

/**
 * 对首页 HTML 做移动端/PWA/CSRF/Powertools 注入。
 * 没有 </head> 时退到 <body ...> 之后，再退到末尾。
 */
export function patchHtml(html, upstreamPort, powertoolsAvailable, opts = {}) {
  const sshWeb = typeof opts.sshWeb === 'boolean' ? opts.sshWeb : remotePort() != null;
  let patch = buildPatchSnippet(sshWeb);
  if (powertoolsAvailable) {
    patch += '<script defer src="/__agy/powertools.js"></script>\n';
  }

  let result = setTitle(String(html || ''), appName(sshWeb));
  result = fillEmptyCsrf(result, upstreamPort, opts);

  const lower = result.toLowerCase();
  const headIdx = lower.indexOf('</head>');
  if (headIdx !== -1) {
    return `${result.slice(0, headIdx)}${patch}${result.slice(headIdx)}`;
  }
  const bodyIdx = lower.indexOf('<body');
  if (bodyIdx !== -1) {
    const gt = result.indexOf('>', bodyIdx);
    if (gt !== -1) {
      return `${result.slice(0, gt + 1)}${patch}${result.slice(gt + 1)}`;
    }
  }
  return `${result}${patch}`;
}

// ============================================================
// Antigravity 安装/运行状态检测与引导页
// ============================================================

export function antigravityInstalled(opts = {}) {
  const home = homeDir(opts.home);
  if (process.platform === 'darwin') {
    return [
      '/Applications/Antigravity.app',
      '/Applications/Antigravity Beta.app',
      join(home, 'Applications', 'Antigravity.app'),
    ].some(p => existsSync(p));
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return [
      join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      join(localAppData, 'Antigravity', 'Antigravity.exe'),
    ].some(p => existsSync(p));
  }
  return existsSync('/usr/bin/antigravity') || existsSync('/opt/Antigravity/antigravity');
}

async function antigravityPids() {
  return findPids(p => {
    if (process.platform === 'darwin') {
      return p.endsWith('.app/Contents/MacOS/Antigravity') && p.includes('Antigravity');
    }
    if (process.platform === 'win32') {
      return p.toLowerCase().endsWith('\\antigravity.exe');
    }
    return p.toLowerCase().endsWith('/antigravity');
  });
}

export async function antigravityRunning() {
  const pids = await antigravityPids();
  return pids.length > 0;
}

/** 退出 Antigravity 并以 `--remote-debugging-port=0` 重开（仅用户主动触发，绝不 SIGKILL）。 */
export async function relaunchWithDebugPort(opts = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('当前平台暂不支持自动带调试端口重启，请手动使用 --remote-debugging-port=0 启动 Antigravity');
  }

  const pids = await antigravityPids();
  let appPath = null;
  if (pids.length > 0) {
    const exe = await pidExe(pids[0]);
    if (exe && exe.includes('/Contents/MacOS/')) {
      appPath = exe.split('/Contents/MacOS/')[0];
    }
  }
  if (!appPath) {
    const home = homeDir(opts.home);
    appPath = [
      '/Applications/Antigravity.app',
      join(home, 'Applications', 'Antigravity.app'),
    ].find(p => existsSync(p)) || null;
  }
  if (!appPath) {
    throw new Error('没有找到 Antigravity.app');
  }

  if (pids.length > 0) {
    for (const p of pids) {
      try { process.kill(p, 'SIGTERM'); } catch {}
    }
    const deadline = Date.now() + 30_000;
    while (await antigravityRunning()) {
      if (Date.now() > deadline) {
        throw new Error('Antigravity 没有退出（可能在等你确认退出），处理后再点一次');
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }

  // 必须带 -n，防止 LaunchServices 将其当成激活旧实例而丢弃 --args
  const openOut = await outputTimeout(
    '/usr/bin/open',
    ['-n', '-a', appPath, '--args', '--remote-debugging-port=0'],
    15_000,
  );
  if (!openOut) throw new Error('打开 Antigravity 超时');
  if (!openOut.ok) throw new Error(`打开 Antigravity 失败: ${openOut.stderrText.trim()}`);

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await devtoolsOk(opts)) {
      return '已重新打开 Antigravity（调试端口已开启）';
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Antigravity 已打开，但 30 秒内没有出现调试端口');
}

export async function detectStatus(opts = {}) {
  if (remotePort() != null) return AgyStatus.RemoteDown;
  if (!antigravityInstalled(opts)) return AgyStatus.NotInstalled;
  if (!(await antigravityRunning())) return AgyStatus.NotRunning;
  return AgyStatus.NoUpstream;
}

export function guideHtml(status, lanIp, port) {
  const templates = {
    [AgyStatus.NotInstalled]: {
      title: '还没安装 Antigravity',
      icon: '📦',
      body: `
            <p>这台电脑上找不到 Antigravity 应用。</p>
            <p>Antigravity 是 Google 的 AI 编程工具，需要先装上它，
               这个网关才能把你的编程界面转给手机。</p>
            <ol>
              <li>去 <a href="https://antigravity.google" target="_blank">antigravity.google</a> 下载</li>
              <li>拖进「应用程序」文件夹</li>
              <li>打开并完成登录</li>
              <li>再刷新这个页面</li>
            </ol>`,
    },
    [AgyStatus.NotRunning]: {
      title: 'Antigravity 没有打开',
      icon: '😴',
      body: `
            <p>应用装好了，但当前没有在运行。</p>
            <p>网关要转发它的界面，所以它必须开着。</p>
            <ol>
              <li>在这台电脑上打开 Antigravity</li>
              <li>等界面完全加载出来</li>
              <li>再刷新这个页面</li>
            </ol>`,
    },
    [AgyStatus.RemoteDown]: {
      title: '开发机连接中断',
      icon: '🔌',
      body: `
            <p>到开发机的 SSH 隧道暂时断开了，网关正在自动重连（约 30 秒内）。</p>
            <ol>
              <li>稍等片刻后点下面的「重新检测」</li>
              <li>如果一直不行：确认电脑还能 <code>ssh</code> 到这台开发机（VPN 是否断开）</li>
              <li>开发机上的 Antigravity 服务可能被重启过：在桌面版连一次这台机器即可恢复</li>
            </ol>`,
    },
    [AgyStatus.NoUpstream]: {
      title: '还差一步：登录',
      icon: '🔑',
      body: `
            <p>Antigravity 正在运行，但读不到它的界面端口。</p>
            <p>最常见的原因是<strong>还没登录 Google 账号</strong> ——
               未登录时它不会启动本地服务。</p>
            <ol>
              <li>看这台电脑上的 Antigravity 窗口</li>
              <li>如果显示登录页，完成登录</li>
              <li>如果卡在加载，等它加载完（首次启动较慢）</li>
              <li>再刷新这个页面</li>
            </ol>`,
    },
  };

  const { title, icon, body } = templates[status] || templates[AgyStatus.NoUpstream];
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title} · AgyHub</title>
<style>
  :root {
    --bg: #0f1115; --card: #181b22; --text: #e6e8ee;
    --dim: #9aa0ab; --accent: #6ea8fe; --warn: #f5a524;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f7f9; --card: #ffffff; --text: #1a1d23;
      --dim: #5b6270; --accent: #2563eb; --warn: #b45309;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px 20px 48px;
    background: var(--bg); color: var(--text);
    font: 16px/1.7 -apple-system, "SF Pro Text", "PingFang SC", sans-serif;
    -webkit-text-size-adjust: 100%;
  }
  .wrap { max-width: 560px; margin: 0 auto; }
  .icon { font-size: 44px; line-height: 1; margin-bottom: 12px; }
  h1 { font-size: 21px; margin: 0 0 16px; letter-spacing: -0.01em; }
  .card { background: var(--card); border-radius: 14px; padding: 22px 20px; margin-bottom: 16px; }
  p { margin: 0 0 12px; }
  ol { margin: 14px 0 0; padding-left: 22px; }
  li { margin-bottom: 10px; }
  strong { color: var(--warn); }
  a { color: var(--accent); }
  .meta { font-size: 13px; color: var(--dim); text-align: center; margin-top: 26px; line-height: 1.8; }
  .meta code { background: rgba(128,128,128,.15); padding: 2px 6px; border-radius: 4px; font-size: 12px; }
  .btn { display: block; width: 100%; margin-top: 6px; padding: 13px; border: 0; border-radius: 10px;
    background: var(--accent); color: #fff; font-size: 16px; font-weight: 500; cursor: pointer; }
  .btn:active { opacity: .8; }
</style>
</head>
<body>
<div class="wrap">
  <div class="icon">${icon}</div>
  <h1>${title}</h1>
  <div class="card">${body}</div>
  <button class="btn" onclick="location.reload()">重新检测</button>
  <div class="meta">
    网关运行正常 · 端口 ${port}<br>
    本机地址 <code>${lanIp}</code>
  </div>
</div>
</body>
</html>`;
}
