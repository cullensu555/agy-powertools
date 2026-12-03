// 上游（Antigravity language_server）发现、认证口令读取与特性探测。
//
// 从 Rust 内核 gateway/src/upstream.rs 1:1 移植。
//
// 关键约束：
//   1. 本机模式通过 30s 内存缓存 + run/upstream 跨进程缓存 + lsof/netstat + DevToolsActivePort
//      发现明文 http_server_port（判据：GET / 响应前 4KB 含 `csrfToken`）。
//   2. SSH 模式调用 setRemote(port) 钉死隧道映射端口，findUpstream 见到即直连返回，
//      绝不扫本机（否则会把手机指到本机 Antigravity）。
//   3. Antigravity 2.34.0 起首页 csrfToken 可能为空，本机从
//      ~/.gemini/antigravity/daemon/hub_<httpPort>.json 严格匹配 httpPort 读取 csrfToken；
//      远端由 SSH 隧道模块调用 setRemoteCsrf() 注入。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { homeDir, nowSecs, outputTimeout, runDir, tcpListening } from './gateway-sys.mjs';

export const UPSTREAM_HOST = '127.0.0.1';
const PROBE_TIMEOUT_MS = 800;
const CACHE_TTL_MS = 30_000;
const SSH_FLAG_TTL_SECS = 600;

let cachedPort = 0;
let cachedAtMs = 0;
let inflightDiscover = null;

// SSH 模式钉死的远端上游端口和主 CSRF 口令
let remoteUpstreamPort = 0;
let remoteCsrfToken = '';

/** 让内存缓存立即失效（上游连接失败时调用：Antigravity 可能重启换了端口）。 */
export function invalidate() {
  cachedPort = 0;
  cachedAtMs = 0;
}

function cacheGet(nowMs = Date.now()) {
  if (!cachedPort || !cachedAtMs) return null;
  if (nowMs - cachedAtMs < CACHE_TTL_MS) {
    return cachedPort;
  }
  return null;
}

function cachePut(port, nowMs = Date.now()) {
  cachedPort = port;
  cachedAtMs = nowMs;
}

/** 设定远端模式的上游端口（0 表示切回本机模式）。 */
export function setRemote(port) {
  remoteUpstreamPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
}

/** 当前是否是远端模式，返回其上游端口或 null。 */
export function remotePort() {
  return remoteUpstreamPort > 0 ? remoteUpstreamPort : null;
}

/** 更新远端 language_server 的主 CSRF 口令（隧道每次重连时刷新）。 */
export function setRemoteCsrf(token) {
  remoteCsrfToken = typeof token === 'string' ? token : '';
}

export function remoteCsrf() {
  return remoteCsrfToken;
}

/** 校验 CSRF token 是否仅含安全字符（要原样拼进页面 JS）。 */
export function isSafeCsrfToken(token) {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    token.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(token)
  );
}

/**
 * 读取本机 language_server 的主口令：
 * `~/.gemini/antigravity/daemon/hub_<port>.json` -> `csrfToken`，严格校验 `httpPort === port`。
 */
export function localCsrf(port, opts = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const filePath = join(homeDir(opts.home), '.gemini', 'antigravity', 'daemon', `hub_${port}.json`);
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || parsed.httpPort !== port) return null;
    return isSafeCsrfToken(parsed.csrfToken) ? parsed.csrfToken : null;
  } catch {
    return null;
  }
}

function lastKnownPath(opts = {}) {
  return join(runDir(opts), 'upstream');
}

function readLastKnown(opts = {}) {
  try {
    const n = Number(readFileSync(lastKnownPath(opts), 'utf8').trim());
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
  } catch {
    return null;
  }
}

function saveLastKnown(port, opts = {}) {
  try {
    mkdirSync(runDir(opts), { recursive: true });
    writeFileSync(lastKnownPath(opts), String(port), 'utf8');
  } catch {}
}

/** 解析 lsof 输出中 language_server 在 127.0.0.1 上监听的端口列表。 */
export function parseLsofListenPorts(text) {
  const set = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.includes('language_')) continue;
    const idx = line.indexOf('127.0.0.1:');
    if (idx === -1) continue;
    const rest = line.slice(idx + '127.0.0.1:'.length);
    const match = rest.match(/^(\d+)/);
    if (!match) continue;
    const p = Number(match[1]);
    if (Number.isInteger(p) && p > 0 && p <= 65535) {
      set.add(p);
    }
  }
  return [...set].sort((a, b) => a - b);
}

/** 列出本机 language_server 监听在 127.0.0.1 上的端口（带 5s 超时）。 */
export async function listListenPorts(opts = {}) {
  const runner = opts.outputTimeout || outputTimeout;

  if (process.platform === 'win32') {
    const out = await runner(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -like "*language_*") { $_.LocalPort } }',
      ],
      5000,
    );
    if (!out?.ok) return [];
    const ports = new Set();
    for (const line of out.stdoutText.split(/\r?\n/)) {
      const p = Number(line.trim());
      if (Number.isInteger(p) && p > 0 && p <= 65535) ports.add(p);
    }
    return [...ports].sort((a, b) => a - b);
  }

  const lsofBin = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  const out = await runner(lsofBin, ['-nP', '-iTCP', '-sTCP:LISTEN'], 5000);
  if (!out) return [];
  return parseLsofListenPorts(out.stdoutText);
}

/**
 * 探测某端口是不是 Antigravity 的明文 HTTP 上游。
 * 判据：GET / 响应前 4KB 含 `csrfToken`（HTTPS 端口收到明文 HTTP 会拒连/报非匹配，自然区分）。
 */
export function probeHttp(port, timeoutMs = PROBE_TIMEOUT_MS) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    let settled = false;
    const chunks = [];
    let total = 0;

    const finish = result => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    const socket = net.createConnection({ host: UPSTREAM_HOST, port });
    socket.setTimeout(timeoutMs);

    socket.once('connect', () => {
      socket.write(`GET / HTTP/1.1\r\nHost: ${UPSTREAM_HOST}:${port}\r\nConnection: close\r\n\r\n`);
    });

    socket.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.length;
      if (Buffer.concat(chunks).toString('utf8').includes('csrfToken')) {
        finish(true);
        return;
      }
      if (total >= 4096) {
        finish(false);
      }
    });

    socket.once('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      finish(text.includes('csrfToken'));
    });
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/** Antigravity DevToolsActivePort 路径（跨平台）。 */
export function devtoolsPortFile(opts = {}) {
  const home = homeDir(opts.home);
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  return join(home, '.config', 'Antigravity', 'DevToolsActivePort');
}

/** 读 Antigravity 的调试端口（DevToolsActivePort 第一行）。 */
export function devtoolsPort(opts = {}) {
  try {
    const first = readFileSync(devtoolsPortFile(opts), 'utf8').split(/\r?\n/)[0];
    const p = Number((first || '').trim());
    return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null;
  } catch {
    return null;
  }
}

/** 调试端口是否真的可用：文件存在且端口上确实在监听。 */
export async function devtoolsOk(opts = {}) {
  const port = devtoolsPort(opts);
  if (!port) return false;
  const check = opts.tcpListening || tcpListening;
  return check(port);
}

/** 从 /json/list 文本中提取候选上游端口（HTTPS 端口通常邻近 HTTP 端口）。 */
export function extractDevtoolsCandidatePorts(text, devPort) {
  const bases = [];
  for (const marker of ['https://127.0.0.1:', 'http://127.0.0.1:']) {
    let rest = String(text || '');
    let idx;
    while ((idx = rest.indexOf(marker)) !== -1) {
      rest = rest.slice(idx + marker.length);
      const m = rest.match(/^(\d+)/);
      if (m) {
        const p = Number(m[1]);
        if (Number.isInteger(p) && p > 0 && p <= 65535 && p !== devPort && !bases.includes(p)) {
          bases.push(p);
        }
      }
    }
  }
  const out = [];
  for (const b of bases) {
    for (const delta of [1, -1, 2, -2, 3, 0]) {
      const p = b + delta;
      if (p >= 1 && p <= 65535 && !out.includes(p)) {
        out.push(p);
      }
    }
  }
  return out;
}

/** 极简 HTTP/1.0 请求，返回状态 200 时的响应体文本；其他情况返回 null。 */
export function httpSimple(port, method, path, headers = [], body = '', maxBytes = 64 * 1024, timeoutMs = 3000) {
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
  return new Promise(resolve => {
    let settled = false;
    const chunks = [];
    let total = 0;

    const finish = val => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve(val);
    };

    const socket = net.createConnection({ host: UPSTREAM_HOST, port });
    socket.setTimeout(timeoutMs);

    const deadline = setTimeout(() => finish(null), Math.max(timeoutMs, 5000));
    deadline.unref?.();

    socket.once('connect', () => {
      let raw = `${method} ${path} HTTP/1.0\r\nHost: ${UPSTREAM_HOST}:${port}\r\nContent-Length: ${bodyBuf.length}\r\n`;
      for (const [k, v] of headers) {
        raw += `${k}: ${v}\r\n`;
      }
      raw += '\r\n';
      socket.write(raw);
      if (bodyBuf.length > 0) socket.write(bodyBuf);
    });

    socket.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        finish(null);
        return;
      }
      chunks.push(buf);
    });

    socket.once('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const sep = text.indexOf('\r\n\r\n');
      if (sep === -1) return finish(null);
      const head = text.slice(0, sep);
      const statusCode = head.split(/\s+/)[1];
      if (!head.startsWith('HTTP/1.') || statusCode !== '200') return finish(null);
      finish(text.slice(sep + 4));
    });
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));
  });
}

async function candidatesFromDevtools(opts = {}) {
  const port = devtoolsPort(opts);
  if (!port) return [];
  const body = await httpSimple(port, 'GET', '/json/list', [], '', 1024 * 1024, 2000);
  if (!body) return [];
  return extractDevtoolsCandidatePorts(body, port);
}

/**
 * 找到可用的明文 HTTP 上游端口。
 * 同进程内对并发发现做单飞合并（等效 Rust 的 DISCOVER Mutex），避免缓存过期瞬间并发触发十几个 lsof。
 */
export async function findUpstream(force = false, opts = {}) {
  // 远端模式钉死隧道端口，不看 force，绝不扫本机
  const remote = remotePort();
  if (remote != null) {
    return remote;
  }

  const useDefaultState = !opts.home && !opts.probeHttp && !opts.listListenPorts && !opts.candidatesFromDevtools;
  if (!force && useDefaultState) {
    const hit = cacheGet();
    if (hit != null) return hit;
  }

  const runDiscover = async () => {
    if (!force && useDefaultState) {
      const hit = cacheGet();
      if (hit != null) return hit;
    }

    const probe = opts.probeHttp || probeHttp;
    const listPorts = opts.listListenPorts || (() => listListenPorts(opts));
    const devtoolsCandidates = opts.candidatesFromDevtools || (() => candidatesFromDevtools(opts));
    const tried = new Set();

    // 1. 优先探上次已知端口（1ms 内返回，免 lsof）
    const last = readLastKnown(opts);
    if (last != null) {
      tried.add(last);
      if (await probe(last)) {
        if (useDefaultState) cachePut(last);
        return last;
      }
    }

    // 2. 扫描 language_server 监听端口
    for (const p of await listPorts()) {
      if (tried.has(p)) continue;
      tried.add(p);
      if (await probe(p)) {
        if (useDefaultState) cachePut(p);
        saveLastKnown(p, opts);
        return p;
      }
    }

    // 3. lsof 被拦截/超时时，通过 DevToolsActivePort 推算相邻端口
    for (const p of await devtoolsCandidates()) {
      if (tried.has(p)) continue;
      tried.add(p);
      if (await probe(p)) {
        if (useDefaultState) cachePut(p);
        saveLastKnown(p, opts);
        return p;
      }
    }

    if (useDefaultState) invalidate();
    return null;
  };

  if (!useDefaultState) {
    return runDiscover();
  }

  if (!inflightDiscover) {
    inflightDiscover = runDiscover().finally(() => {
      inflightDiscover = null;
    });
  }
  return inflightDiscover;
}

/** 解析 GetMendelFlags 响应，判断 `enable-ssh-remote` 是否已由官方开放。 */
export function parseSshOfficialFromFlags(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    const exps = parsed?.experimentConfig?.experiments;
    if (!Array.isArray(exps)) return null;
    for (const item of exps) {
      if (item?.keyString === 'enable-ssh-remote') {
        return !Boolean(item.disabled);
      }
    }
    return false;
  } catch {
    return null;
  }
}

async function querySshFlag(port, opts = {}) {
  const fetcher = opts.httpSimple || httpSimple;
  // 1. 优先从首页拿 csrfToken；2.34+ 首页为空时回退读 daemon/hub_<port>.json
  let token = '';
  const index = await fetcher(port, 'GET', '/', [], '', 64 * 1024);
  if (index) {
    const key = '"csrfToken":"';
    const idx = index.indexOf(key);
    if (idx !== -1) {
      const rest = index.slice(idx + key.length);
      const end = rest.indexOf('"');
      if (end > 0) token = rest.slice(0, end);
    }
  }
  if (!token) {
    token = localCsrf(port, opts) || '';
  }
  if (!token) return null;

  // 2. Connect JSON 调用 GetMendelFlags
  const body = await fetcher(
    port,
    'POST',
    '/exa.language_server_pb.LanguageServerService/GetMendelFlags',
    [
      ['Content-Type', 'application/json'],
      ['x-codeium-csrf-token', token],
    ],
    '{}',
    2 * 1024 * 1024,
  );
  if (!body) return null;
  return parseSshOfficialFromFlags(body);
}

/**
 * 官方是否已放开桌面版 SSH 入口（按上游端口缓存 10 分钟在 run/ssh_flag）。
 * 返回 true（已开放）、false（未开放，需注入）或 null（查不到，先不注入）。
 */
export async function sshOfficial(upstreamPort, opts = {}) {
  if (!Number.isInteger(upstreamPort) || upstreamPort <= 0) return null;
  const cachePath = join(runDir(opts), 'ssh_flag');
  const now = typeof opts.nowSecs === 'function' ? opts.nowSecs() : nowSecs();

  try {
    const parts = readFileSync(cachePath, 'utf8').trim().split(/\s+/);
    if (parts.length === 3) {
      const p = Number(parts[0]);
      const ts = Number(parts[1]);
      const v = parts[2];
      if (p === upstreamPort && Number.isFinite(ts) && now - ts < SSH_FLAG_TTL_SECS && now >= ts) {
        return v === '1';
      }
    }
  } catch {}

  const value = await querySshFlag(upstreamPort, opts);
  if (value === null) return null;
  try {
    mkdirSync(runDir(opts), { recursive: true });
    writeFileSync(cachePath, `${upstreamPort} ${now} ${value ? 1 : 0}`, 'utf8');
  } catch {}
  return value;
}

export async function upstreamAlive(opts = {}) {
  return (await findUpstream(true, opts)) != null;
}
