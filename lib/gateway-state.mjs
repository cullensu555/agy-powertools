// 运行时状态：服务进程登记（pid 文件）、归属识别、停止服务与注入巡检状态。
//
// 从 Rust 内核 gateway/src/state.rs 1:1 移植。
//
// 为什么用 pid 文件而不是纯靠 lsof + ps 推理：
//   - 企业管控/沙箱环境可能限制外部命令或导致 lsof 很慢；
//   - 服务进程启动时自己登记 ~/.agyhub/run/<kind>.json（pid、port、ready、exe_id、start_time），
//     退出时只注销属于自己 pid 的那份，避免误删新进程登记；
//   - 老版本（没有 pid 文件）仍通过 fallbackPort + listenPid + isOurPid 兜底识别，
//     并显式排除另一个服务已登记的 pid，绝不按端口乱杀。

import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from './atomic-fs.mjs';
import {
  chmod700,
  dataDir,
  homeDir,
  isOurPid,
  nowSecs,
  outputTimeout,
  pidAlive,
  pidCommand,
  pidExe,
  pidName,
  pidStartTime,
  pidUid,
  runDir,
  tcpListening,
  terminate,
} from './gateway-sys.mjs';

export const Kind = Object.freeze({
  Web: 'web',
  SshWeb: 'ssh_web',
});

export const ALL_KINDS = Object.freeze([Kind.Web, Kind.SshWeb]);

const MODULE_FILE = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = resolve(dirname(MODULE_FILE), '..');
const DEFAULT_GATEWAY_ENTRY = resolve(dirname(MODULE_FILE), 'gateway-cli.mjs');

let cachedPackageVersion = null;
function packageVersion() {
  if (cachedPackageVersion !== null) return cachedPackageVersion;
  try {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    cachedPackageVersion = typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    cachedPackageVersion = '0.0.0';
  }
  return cachedPackageVersion;
}

function assertKind(kind) {
  if (kind !== Kind.Web && kind !== Kind.SshWeb) {
    throw new Error(`未知的服务类型: ${String(kind)}`);
  }
  return kind;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 构造默认 Live 结构（与 Rust Live::default 一致）。 */
export function defaultLive() {
  return {
    pid: 0,
    port: 0,
    // 已在监听，可以访问
    running: false,
    // 进程在，但还没开始监听（如 SSH 正在建隧道）
    starting: false,
    target: '',
    // 是不是当前这份内核文件起的（false = 旧版本留下的进程，需要重启）
    current: false,
  };
}

/** 规范化 RunInfo，补齐缺省字段。 */
export function normalizeRunInfo(raw) {
  if (!isPlainObject(raw)) return null;
  if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (!Number.isInteger(raw.port) || raw.port < 0 || raw.port > 65535) return null;
  const info = {
    pid: raw.pid,
    port: raw.port,
    ready: Boolean(raw.ready),
    target: typeof raw.target === 'string' ? raw.target : '',
    started: Number.isSafeInteger(raw.started) && raw.started >= 0 ? raw.started : 0,
    exe_id: typeof raw.exe_id === 'string' ? raw.exe_id : '',
    start_time: Number.isSafeInteger(raw.start_time) && raw.start_time >= 0 ? raw.start_time : 0,
  };
  if (typeof raw.runtime === 'string' && raw.runtime) info.runtime = raw.runtime;
  if (typeof raw.exec_path === 'string' && raw.exec_path) info.exec_path = raw.exec_path;
  if (typeof raw.script_path === 'string' && raw.script_path) info.script_path = raw.script_path;
  return info;
}

/**
 * 当前内核入口文件标识：`<version>-<mtimeSecs>-<size>`。
 * 升级后入口文件变化，旧进程还在跑旧代码时靠它识别为 `current: false`。
 */
export function currentExeId(opts = {}) {
  const version = typeof opts.version === 'string' && opts.version ? opts.version : packageVersion();
  const targetPath =
    typeof opts.entryPath === 'string' && opts.entryPath
      ? opts.entryPath
      : existsSync(DEFAULT_GATEWAY_ENTRY)
        ? DEFAULT_GATEWAY_ENTRY
        : MODULE_FILE;

  let mtime = 0;
  let size = 0;
  try {
    const st = statSync(targetPath);
    mtime = Math.floor(st.mtimeMs / 1000);
    size = st.size;
  } catch {
    // 文件不可读时退化为 0-0，与 Rust 版行为一致
  }
  return `${version}-${mtime}-${size}`;
}

function infoPath(kind, opts = {}) {
  return join(runDir(opts), `${assertKind(kind)}.json`);
}

function errorPath(kind, opts = {}) {
  return join(runDir(opts), `${assertKind(kind)}.error`);
}

function ensureRunDir(opts = {}) {
  const dir = runDir(opts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmod700(dataDir(opts));
  chmod700(dir);
}

/** 服务进程登记自己（原子写入 ~/.agyhub/run/<kind>.json）。 */
export function register(kind, info, opts = {}) {
  const normalized = normalizeRunInfo(info);
  if (!normalized) {
    throw new Error('无效的进程登记信息');
  }
  ensureRunDir(opts);
  atomicWriteFile(infoPath(kind, opts), JSON.stringify(normalized), {
    encoding: 'utf8',
    mode: 0o600,
    dirMode: 0o700,
  });
}

/** 读服务进程登记信息；文件不存在或内容损坏返回 null。 */
export function readInfo(kind, opts = {}) {
  try {
    const text = readFileSync(infoPath(kind, opts), 'utf8');
    return normalizeRunInfo(JSON.parse(text));
  } catch {
    return null;
  }
}

/** 服务进程退出时注销（只删属于自己 pid 的那份，避免误删新进程的登记）。 */
export function unregister(kind, pid, opts = {}) {
  const info = readInfo(kind, opts);
  if (info && info.pid === pid) {
    try {
      unlinkSync(infoPath(kind, opts));
    } catch {}
  }
}

/** 记录最近一次启动失败的原因（界面里显示给用户看）。 */
export function setError(kind, msg, opts = {}) {
  ensureRunDir(opts);
  try {
    writeFileSync(errorPath(kind, opts), String(msg ?? ''), 'utf8');
  } catch {}
}

export function clearError(kind, opts = {}) {
  try {
    unlinkSync(errorPath(kind, opts));
  } catch {}
}

export function lastError(kind, opts = {}) {
  try {
    return readFileSync(errorPath(kind, opts), 'utf8').trim();
  } catch {
    return '';
  }
}

/** 登记信息里的进程是否还是它本人（防 PID 复用，同时兼容企业管控拦截 /bin/ps 的场景）。 */
async function sameProcess(info, deps) {
  if (!deps.pidAlive(info.pid)) {
    return false;
  }
  let verified = await deps.isOurPid(info.pid);
  if (!verified && info.runtime === 'node') {
    // 企业管控（如 macOS 拦截 /bin/ps）导致 pidCommand 取不到命令行参数时，
    // 通过同 UID + 可执行文件（lsof 拿到的 node 路径匹配）+ 监听端口交叉印证。
    const cmd = await deps.pidCommand(info.pid);
    if (!cmd) {
      const uidOk =
        process.platform === 'win32' ||
        typeof process.getuid !== 'function' ||
        (await deps.pidUid(info.pid)) === process.getuid();
      const exe = await deps.pidExe(info.pid);
      const exeOk = Boolean(exe) && (
        (info.exec_path && exe === info.exec_path) ||
        /(?:^|[/\\])(?:(?:agy-)?node|Antigravity Helper)(?:\.exe)?$/.test(exe)
      );
      if (uidOk && exeOk) {
        if (!info.ready || info.port === 0) {
          verified = true;
        } else {
          const holder = await deps.listenPid(info.port);
          verified = holder === info.pid;
        }
      }
    }
  }
  if (!verified) return false;

  if (info.start_time !== 0) {
    const actual = await deps.pidStartTime(info.pid);
    if (actual != null) {
      return actual === info.start_time;
    }
  }
  return true;
}

function resolveDeps(opts = {}) {
  return {
    pidAlive: opts.pidAlive || pidAlive,
    isOurPid: opts.isOurPid || isOurPid,
    pidStartTime: opts.pidStartTime || pidStartTime,
    pidUid: opts.pidUid || pidUid,
    pidExe: opts.pidExe || pidExe,
    pidCommand: opts.pidCommand || pidCommand,
    pidName: opts.pidName || pidName,
    tcpListening: opts.tcpListening || tcpListening,
    listenPid: opts.listenPid || (port => listenPid(port, opts)),
    terminate: opts.terminate || terminate,
    currentExeId: opts.currentExeId || (() => currentExeId(opts)),
    nowSecs: opts.nowSecs || nowSecs,
  };
}

/**
 * 查服务实际状态。
 *
 * `fallbackPort`：没有登记文件时（老版本起的进程），去这个端口上兜底识别。
 * 兜底时显式排除另一个服务已登记的 pid，防止两服务端口改重时互相误判。
 */
export async function live(kind, fallbackPort = 0, opts = {}) {
  assertKind(kind);
  const deps = resolveDeps(opts);

  const info = readInfo(kind, opts);
  if (info) {
    if (await sameProcess(info, deps)) {
      const listening = info.ready && (await deps.tcpListening(info.port));
      const expectedExeId = deps.currentExeId();
      return {
        pid: info.pid,
        port: info.port,
        running: listening,
        starting: !info.ready,
        target: info.target,
        current: Boolean(info.exe_id) && info.exe_id === expectedExeId,
      };
    }
    // 进程已不在（崩溃 / 被强杀）：清理过期登记文件
    try {
      unlinkSync(infoPath(kind, opts));
    } catch {}
  }

  // ---- 兜底：老版本起的进程（没有登记文件）----
  if (fallbackPort !== 0 && (await deps.tcpListening(fallbackPort))) {
    const pid = await deps.listenPid(fallbackPort);
    if (pid != null) {
      const otherRegistered = ALL_KINDS
        .filter(k => k !== kind)
        .map(k => readInfo(k, opts))
        .some(other => other && other.pid === pid);
      if (!otherRegistered && (await deps.isOurPid(pid))) {
        return {
          pid,
          port: fallbackPort,
          running: true,
          starting: false,
          target: '',
          current: false,
        };
      }
    }
  }

  return defaultLive();
}

function isBackupUuid(name) {
  return typeof name === 'string' && name.length === 36 && /^[0-9a-fA-F-]+$/.test(name);
}

function receiptContainsPath(receiptPath, expectedRelPath) {
  try {
    const st = statSync(receiptPath);
    if (st.size > 1024 * 1024) return false;
    const value = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (value?.id !== 'agy-powertools' || !Array.isArray(value.files)) return false;
    return value.files.some(file => file && file.path === expectedRelPath);
  } catch {
    return false;
  }
}

/**
 * 判断某个可执行文件 / 脚本路径是否属于当前融合版安装（含升级移入随机备份目录的旧实例）。
 *
 * 规则与 Rust `installation_owns_executable` 严格对齐：
 *   - 精确等于当前路径 → true；
 *   - 位于 `~/.gemini/antigravity/plugin_data/agy-powertools/backups/<uuid>/plugin/...`
 *     且备份内 `.agy-install.json` 回执有效且登记了该文件 → true；
 *   - 旧菜单栏 App（`/Applications/AgyHub.app/...`）或任意其他目录 → false。
 */
export function installationOwnsExecutable(processPath, currentPath, opts = {}) {
  if (typeof processPath !== 'string' || !processPath) return false;
  if (typeof currentPath === 'string' && currentPath) {
    if (normalize(processPath) === normalize(currentPath)) return true;
  }

  const home = opts.home || process.env.HOME;
  if (!home) return false;
  const backups = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'backups');
  const rel = relative(backups, processPath);
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) return false;

  const parts = rel.split(/[\\/]+/).filter(Boolean);
  // 支持两种安装布局：
  //   1) 旧 Rust 二进制：<uuid>/plugin/gateway/bin/agyhub
  //   2) 新 Node 入口：  <uuid>/plugin/lib/gateway-cli.mjs 或 <uuid>/plugin/gateway/bin/agyhub.mjs
  const backupId = parts[0];
  if (!isBackupUuid(backupId) || parts[1] !== 'plugin') return false;

  const subPath = parts.slice(2).join('/');
  const allowedRelPaths = new Set([
    'gateway/bin/agyhub',
    'gateway/bin/agyhub.mjs',
    'lib/gateway-cli.mjs',
  ]);
  if (!allowedRelPaths.has(subPath)) return false;

  const receipt = join(backups, backupId, 'plugin', '.agy-install.json');
  return receiptContainsPath(receipt, subPath);
}

function extractNodeScriptPath(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine) return null;
  // 优先匹配引号包裹或不含空格的路径；兜底按命令行中 node 可执行文件之后的参数提取（兼容含空格路径）
  const quoted = commandLine.match(/["']([^"']+(?:gateway-cli\.mjs|agyhub\.mjs))["']/);
  if (quoted) return quoted[1];
  const plain = commandLine.match(/(?:^|\s)([^\s"']+(?:gateway-cli\.mjs|agyhub\.mjs))(?:\s|$)/);
  if (plain) return plain[1];
  const afterNode = commandLine.match(/(?:agy-)?node(?:\.exe)?\s+(.+?(?:gateway-cli\.mjs|agyhub\.mjs))(?:\s|$)/);
  return afterNode ? afterNode[1].trim() : null;
}

/**
 * 所属产品与版本新旧分开判断：同一路径的升级前进程仍属于融合版，
 * 不能仅因 exe_id 改变就误认成旧菜单栏 App。
 */
export async function ownedByCurrentInstallation(liveInfo, opts = {}) {
  if (!liveInfo) return false;
  if (liveInfo.current) return true;
  if (!liveInfo.running && !liveInfo.starting) return false;

  const deps = resolveDeps(opts);
  const currentPath =
    typeof opts.currentExecutable === 'string' && opts.currentExecutable
      ? opts.currentExecutable
      : DEFAULT_GATEWAY_ENTRY;

  const exe = await deps.pidExe(liveInfo.pid);
  if (exe && installationOwnsExecutable(exe, currentPath, opts)) {
    return true;
  }

  const cmd = await deps.pidCommand(liveInfo.pid);
  const scriptPath = extractNodeScriptPath(cmd);
  if (scriptPath && installationOwnsExecutable(scriptPath, currentPath, opts)) {
    return true;
  }

  // 当 /bin/ps 被企业管控拦截导致 pidCommand 为空时，结合已通过 sameProcess 验证的登记记录里的 script_path 归属判断
  if (!cmd && liveInfo.pid > 0) {
    for (const k of ALL_KINDS) {
      const info = readInfo(k, opts);
      if (info && info.pid === liveInfo.pid && info.script_path) {
        if (installationOwnsExecutable(info.script_path, currentPath, opts)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * 拿监听该端口的 pid（macOS/Linux 用 lsof，Windows 用 Get-NetTCPConnection，带 3s 超时）。
 * 被拦截或超时返回 null。
 */
export async function listenPid(port, opts = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const runner = opts.outputTimeout || outputTimeout;

  if (process.platform === 'win32') {
    const out = await runner(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)`,
      ],
      3000,
    );
    if (!out?.ok) return null;
    const pid = Number(out.stdoutText.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  const lsofBin = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  const out = await runner(lsofBin, ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], 3000);
  if (!out) return null;
  const firstLine = out.stdoutText.split(/\r?\n/).find(line => line.trim().length > 0);
  if (!firstLine) return null;
  const pid = Number(firstLine.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** 查监听该端口的进程名（只用于向用户提示「被谁占了」）。 */
export async function portHolderName(port, opts = {}) {
  const deps = resolveDeps(opts);
  const pid = await deps.listenPid(port);
  if (pid == null) return '';
  return (await deps.pidName(pid)) || '';
}

/**
 * 停掉某个服务。只停登记在案或确认是 agyhub 的进程，绝不按端口乱杀。
 * 返回被停掉的 pid（没在跑返回 null）。
 */
export async function stop(kind, fallbackPort = 0, opts = {}) {
  assertKind(kind);
  const deps = resolveDeps(opts);
  const l = await live(kind, fallbackPort, opts);
  if (!l.pid) return null;
  await deps.terminate(l.pid, 3000);
  unregister(kind, l.pid, opts);
  return l.pid;
}

// ============================================================
// 注入状态（桌面版 SSH 入口 / 中文）
// ============================================================

export function defaultInjectState() {
  return {
    ts: 0,
    // 巡检时 Antigravity 的调试端口。端口变了 = Antigravity 重启过，结果作废。
    devtools_port: 0,
    pages: 0,
    zh: false,
    ssh: false,
    // SSH 钩子至少在一个页面上真正生效过（入口已经出现）
    ssh_active: false,
    // 用量指示器是否已经装到所有页面
    usage: false,
    error: '',
    // 每个页面最近一次因为 SSH 解锁而刷新的时间（防止反复刷新）
    reloaded: {},
  };
}

function injectPath(opts = {}) {
  return join(runDir(opts), 'inject.json');
}

export function injectLoad(opts = {}) {
  const fallback = defaultInjectState();
  try {
    const raw = JSON.parse(readFileSync(injectPath(opts), 'utf8'));
    if (!isPlainObject(raw)) return fallback;
    const reloaded = {};
    if (isPlainObject(raw.reloaded)) {
      for (const [k, v] of Object.entries(raw.reloaded)) {
        if (Number.isSafeInteger(v) && v >= 0) reloaded[k] = v;
      }
    }
    return {
      ts: Number.isSafeInteger(raw.ts) && raw.ts >= 0 ? raw.ts : 0,
      devtools_port:
        Number.isInteger(raw.devtools_port) && raw.devtools_port >= 0 && raw.devtools_port <= 65535
          ? raw.devtools_port
          : 0,
      pages: Number.isInteger(raw.pages) && raw.pages >= 0 ? raw.pages : 0,
      zh: Boolean(raw.zh),
      ssh: Boolean(raw.ssh),
      ssh_active: Boolean(raw.ssh_active),
      usage: Boolean(raw.usage),
      error: typeof raw.error === 'string' ? raw.error : '',
      reloaded,
    };
  } catch {
    return fallback;
  }
}

export function injectSave(state, opts = {}) {
  ensureRunDir(opts);
  const merged = { ...defaultInjectState(), ...(isPlainObject(state) ? state : {}) };
  try {
    atomicWriteFile(injectPath(opts), JSON.stringify(merged), {
      encoding: 'utf8',
      mode: 0o600,
      dirMode: 0o700,
    });
  } catch {}
}

/**
 * 巡检结果是否还有效：
 *   - 巡检时间不超过 60 秒；
 *   - 当前 Antigravity 调试端口与巡检时一致。
 */
export function injectFresh(state, currentDevtoolsPort, opts = {}) {
  if (!state || currentDevtoolsPort == null) return false;
  const now = typeof opts.nowSecs === 'function' ? opts.nowSecs() : nowSecs();
  const age = Math.max(0, now - (state.ts || 0));
  return age <= 60 && currentDevtoolsPort === state.devtools_port;
}

// 供测试直接定位目录（与 sys.homeDir 一致）
export { homeDir };
