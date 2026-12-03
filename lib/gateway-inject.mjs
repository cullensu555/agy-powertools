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
  if (cleanPath === '/__agy/sw-probe.js') {
    return {
      body: Buffer.from('self.addEventListener("install",function(){self.skipWaiting();});\n', 'utf8'),
      contentType: 'application/javascript; charset=utf-8',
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
  background:#232426;color:#f5f5f5;font:13px/1.55 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;
  padding:12px 14px calc(12px + env(safe-area-inset-bottom));
  display:flex;gap:10px;align-items:flex-start;
  box-shadow:0 -4px 18px rgba(0,0,0,.28);border-top:1px solid rgba(255,255,255,.1)}
#agy-hint .t{flex:1;-webkit-user-select:none;user-select:none}
#agy-hint b{font-weight:600;color:#fff}
#agy-hint .sub{display:block;margin-top:3px;font-size:12px;color:rgba(255,255,255,.72)}
#agy-hint .acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:9px;align-items:center}
#agy-hint a.cta{display:inline-flex;align-items:center;padding:5px 11px;border-radius:7px;
  background:#2563eb;color:#fff;font-size:12px;font-weight:600;text-decoration:none}
#agy-hint button.link{background:none;border:0;color:#9ecbff;font-size:12px;padding:4px 2px;
  text-decoration:underline;cursor:pointer}
#agy-hint button.close{background:none;border:0;color:#9a9a96;font-size:20px;
  line-height:1;padding:0 2px;cursor:pointer}
#agy-cert-modal{position:fixed;inset:0;z-index:2147483100;background:rgba(0,0,0,.58);
  display:flex;align-items:center;justify-content:center;padding:20px;
  font:14px/1.6 -apple-system,BlinkMacSystemFont,system-ui,sans-serif}
#agy-cert-modal .box{width:100%;max-width:400px;background:#1f2124;color:#f3f4f6;
  border-radius:14px;padding:18px 18px 16px;box-shadow:0 12px 32px rgba(0,0,0,.4);
  border:1px solid rgba(255,255,255,.12)}
#agy-cert-modal h3{margin:0 0 8px;font-size:16px;color:#fff}
#agy-cert-modal p{margin:0 0 10px;font-size:13px;color:rgba(255,255,255,.78)}
#agy-cert-modal ol{margin:0 0 14px;padding-left:18px;font-size:13px;color:#e5e7eb}
#agy-cert-modal li{margin-bottom:6px}
#agy-cert-modal .warn{background:rgba(245,158,11,.15);border:1px solid rgba(245,158,11,.35);
  color:#fde68a;border-radius:8px;padding:8px 10px;font-size:12px;margin-bottom:12px}
#agy-cert-modal .foot{display:flex;justify-content:flex-end;gap:8px}
#agy-cert-modal .btn{border:0;border-radius:8px;padding:7px 14px;font-size:13px;font-weight:600;cursor:pointer}
#agy-cert-modal .btn.pri{background:#2563eb;color:#fff}
#agy-cert-modal .btn.sec{background:rgba(255,255,255,.12);color:#e5e7eb}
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
  var ua = navigator.userAgent || '';
  var isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/i.test(ua);
  var isIOSNonSafari = isIOS && /CriOS|FxiOS|EdgiOS|MicroMessenger|QQ\\/|Weibo|baiduboxapp/i.test(ua);

  function off(kind) {
    try {
      return kind === 'cert'
        ? sessionStorage.getItem('__agyCertHintOff') === '1'
        : localStorage.getItem('__agyCertDone') === '1';
    } catch (e) { return false; }
  }
  function setOff(kind) {
    try {
      if (kind === 'cert') { sessionStorage.setItem('__agyCertHintOff', '1'); }
      else { localStorage.setItem('__agyCertDone', '1'); }
    } catch (e) {}
  }

  function showCertGuideModal(triggeredDownload) {
    var old = document.getElementById('agy-cert-modal');
    if (old) { old.remove(); }
    var m = document.createElement('div');
    m.id = 'agy-cert-modal';
    var steps = '';
    if (isIOS) {
      steps = (isIOSNonSafari
          ? '<div class="warn">当前不是 Safari 浏览器：iOS 只允许在 <b>Safari</b> 中安装证书描述文件。请复制当前网址到 Safari 打开再点下载。</div>'
          : '')
        + '<ol>'
        + '<li>若系统弹窗询问「尝试下载一个配置描述文件」，点 <b>允许</b> → 关闭</li>'
        + '<li>打开手机 <b>设置</b> → 顶部点 <b>已下载描述文件</b>（或 通用 → VPN 与设备管理）→ 选 <b>Antigravity Local CA</b> → 点右上角 <b>安装</b></li>'
        + '<li><b>关键一步</b>：设置 → 通用 → 关于本机 → <b>证书信任设置</b> → 打开 <b>Antigravity Local CA</b> 开关</li>'
        + '<li>上滑彻底关闭浏览器再重新打开本页，即可消除「不安全」并点 分享 →「添加到主屏幕」装成全屏 App</li>'
        + '</ol>';
    } else if (isAndroid) {
      steps = '<ol>'
        + '<li>系统已开始下载 <b>ca.crt</b> 根证书文件</li>'
        + '<li>打开手机 <b>设置 → 安全（或更多安全设置）→ 加密与凭据 → 安装证书 → CA 证书</b></li>'
        + '<li>点「仍然安装」，在下载目录选择刚下载的 <b>ca.crt</b> 完成安装</li>'
        + '<li>完全关闭浏览器后重新打开本页，再点右上角菜单 →「安装应用 / 添加到主屏幕」</li>'
        + '</ol>';
    } else {
      steps = '<ol>'
        + '<li><b>Mac 推荐</b>：在电脑 Antigravity 的「设置 → 账号与网络 → 网页访问」里点 <b>安装本机证书</b>，输一次密码/指纹即可自动信任</li>'
        + '<li><b>手动安装</b>：双击下载的 <b>ca.crt</b> → 在钥匙串访问中找到 <b>Antigravity Local CA</b> → 展开「信任」→ 改为 <b>始终信任</b></li>'
        + '<li>完全退出浏览器重新打开本页即可消除「不安全」提示</li>'
        + '</ol>';
    }
    m.innerHTML = '<div class="box">'
      + '<h3>' + (triggeredDownload ? '证书已开始下载 · 接下来这样装' : '如何安装本地根证书') + '</h3>'
      + '<p>装完本机根证书后，地址栏不再提示「不安全」，手机也能直接装成全屏无地址栏的桌面 App（PWA）。</p>'
      + steps
      + '<div class="foot">'
      + '<button type="button" class="btn sec" data-act="redownload">重新下载 ca.crt</button>'
      + '<button type="button" class="btn pri" data-act="ok">我知道了</button>'
      + '</div></div>';
    m.addEventListener('click', function (ev) {
      if (ev.target === m || ev.target.getAttribute('data-act') === 'ok') { m.remove(); }
      else if (ev.target.getAttribute('data-act') === 'redownload') { location.href = '/__agy/ca.crt'; }
    });
    document.body.appendChild(m);
  }

  function bindCertClick(root) {
    var link = root.querySelector('a.cta[data-agy-cert]');
    if (!link) { return; }
    link.addEventListener('click', function () {
      // 允许浏览器正常跳转到 /__agy/ca.crt 触发描述文件/文件下载，同时在当前页弹出清晰的安装步骤指引
      setTimeout(function () { showCertGuideModal(true); }, 350);
    });
    var guideBtn = root.querySelector('button[data-agy-guide]');
    if (guideBtn) {
      guideBtn.addEventListener('click', function () { showCertGuideModal(false); });
    }
  }

  // 检测是否信任了本地根证书：
  //   1. 非安全上下文（!isSecureContext）一定未信任
  //   2. iOS Safari 在用户点过「继续访问此网站」后，isSecureContext 和 'serviceWorker' in navigator
  //      都会返回 true，但真正尝试注册 Service Worker 时会因证书不受信任而明确拒绝（SecurityError）！
  //      因此同步先判 !isSecureContext || !swAvailable，若通过则在 iOS/移动端再做一次无副作用的
  //      navigator.serviceWorker.getRegistrations() 异步实测，reject 即证明证书未受信任！
  var swAvailable = false;
  try { swAvailable = 'serviceWorker' in navigator && !!navigator.serviceWorker; } catch (e) {}
  var certUntrusted = !window.isSecureContext || !swAvailable;

  function renderBanner(mode) {
    // mode: 'none' | 'untrusted' | 'ios-guide'
    var existing = document.getElementById('agy-hint');
    if (mode === 'none') {
      if (existing) { existing.remove(); }
      return;
    }
    if (mode === 'untrusted' && off('cert')) {
      if (existing) { existing.remove(); }
      return;
    }
    if (mode === 'ios-guide' && off('ios-done')) {
      if (existing) { existing.remove(); }
      return;
    }
    if (existing) {
      if (existing.getAttribute('data-kind') === mode) { return; }
      existing.remove();
    }
    var d = document.createElement('div');
    d.id = 'agy-hint';
    d.setAttribute('data-kind', mode);
    if (mode === 'untrusted') {
      d.innerHTML = '<div class="t">'
        + '<b>⚠️ 尚未信任本机证书</b>'
        + '<span class="sub">信任后可消除「不安全」提示，并把本页装成全屏手机 App（PWA），不用每次点继续访问。</span>'
        + '<div class="acts">'
        + '<a class="cta" data-agy-cert="1" href="/__agy/ca.crt">一键下载根证书</a>'
        + '<button type="button" class="link" data-agy-guide="1">查看安装步骤</button>'
        + '</div></div>'
        + '<button class="close" aria-label="关闭">&times;</button>';
      bindCertClick(d);
      d.querySelector('button.close').addEventListener('click', function () {
        setOff('cert');
        d.remove();
      });
    } else {
      d.innerHTML = '<div class="t">'
        + '<b>安装本机证书 / 添加到主屏幕</b>'
        + '<span class="sub">地址栏若仍显示「不安全」，请先下载并信任根证书；装完后可点 Safari 分享 →「添加到主屏幕」享全屏 App。</span>'
        + '<div class="acts">'
        + '<a class="cta" data-agy-cert="1" href="/__agy/ca.crt">一键下载根证书</a>'
        + '<button type="button" class="link" data-agy-guide="1">查看步骤</button>'
        + '<button type="button" class="link" data-agy-done="1" style="color:rgba(255,255,255,.72)">我已装好</button>'
        + '</div></div>'
        + '<button class="close" aria-label="关闭">&times;</button>';
      bindCertClick(d);
      var markDone = function () {
        setOff('ios-done');
        d.remove();
      };
      var doneBtn = d.querySelector('button[data-agy-done]');
      if (doneBtn) { doneBtn.addEventListener('click', markDone); }
      d.querySelector('button.close').addEventListener('click', markDone);
    }
    document.body.appendChild(d);
  }

  function probeCertTrust() {
    if (certUntrusted) {
      renderBanner('untrusted');
      return;
    }
    // iOS Safari 实证：用户点过「继续访问此网站」后，isSecureContext 与 serviceWorker.register
    // 都会放行，网页无法区分是否已装系统根 CA；因此在非 PWA 的 iOS 浏览器里直接提供温和引导条，
    // 点「我已装好」或装成主屏幕全屏 PWA 后永久不再打扰。
    if (isIOS) {
      renderBanner('ios-guide');
      return;
    }
    // Android Chrome / 桌面浏览器：用 /__agy/sw-probe.js 做严格 TLS 校验；
    // 证书未信任时弹出下载浮层，安装并信任证书刷新后自动消失。
    var probed = false;
    var finish = function (untrusted) {
      if (probed) { return; }
      probed = true;
      renderBanner(untrusted ? 'untrusted' : 'none');
    };
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      try {
        navigator.serviceWorker.register('/__agy/sw-probe.js', { scope: '/__agy/' })
          .then(function (reg) {
            try { reg.unregister(); } catch (e) {}
            finish(false);
          })
          .catch(function () {
            finish(true);
          });
        setTimeout(function () { finish(false); }, 2500);
        return;
      } catch (e) {
        finish(true);
        return;
      }
    }
    finish(false);
  }

  function mount() {
    probeCertTrust();
    // 防止 React 首次水合重建 body 时偶发清掉挂载节点，500ms 后补检一次
    setTimeout(function () {
      if (!document.getElementById('agy-hint')) {
        probeCertTrust();
      }
    }, 800);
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
  <tr><td>证书实测</td><td id="cert">—</td></tr>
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
  if (window.isSecureContext && swOk && typeof navigator.serviceWorker.register === 'function') {
    set('cert', '检测中…', null);
    navigator.serviceWorker.register('/__agy/sw-probe.js', { scope: '/__agy/' })
      .then(function (reg) {
        try { reg.unregister(); } catch (e) {}
        set('cert', '已受信任（SW 校验通过）', true);
      })
      .catch(function (err) {
        set('cert', '未受信任（' + ((err && err.message) || 'SSL 被拒') + '）', false);
      });
  } else {
    set('cert', '未受信任', false);
  }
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
