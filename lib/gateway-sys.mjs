// 系统层小工具：带超时的外部命令、进程身份、随机数、端口探测、目录、日志滚动、权限收紧。
//
// 从 Rust 内核 gateway/src/sys.rs 移植，补齐跨平台（macOS / Linux / Windows）支持。
//
// 核心约束：
//   1. 外部命令必须有硬超时，且子进程退出后不被孙进程握住的管道写端卡死（最多等管道收尾 2s）。
//   2. 进程存活检查走 process.kill(pid, 0) 系统调用，不调外部命令。
//   3. 进程身份识别需同时认得出旧版 Rust 二进制（agyhub / agyhub-*）与新版 Node 网关进程，
//      且严格区分大小写（绝不把 macOS 菜单栏 App `AgyHub` 误判成内核进程）。
//   4. 随机口令走 crypto.randomBytes（CSPRNG），严禁时间戳伪随机。

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, readlinkSync, renameSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';

const MAX_PID = 0x7fffffff;
const U16_MAX = 65535;
const PIPE_DRAIN_GRACE_MS = 2000;
const PROCESS_QUERY_TIMEOUT_MS = 2500;

function isValidPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= MAX_PID;
}

function sleep(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function pathBasename(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return '';
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function collectStream(stream) {
  const chunks = [];
  let done = false;
  let notify;
  const finished = new Promise(resolve => {
    notify = resolve;
  });
  const finish = () => {
    if (done) return;
    done = true;
    notify(Buffer.concat(chunks));
  };
  if (!stream) {
    finish();
    return {
      finished,
      snapshot: () => Buffer.alloc(0),
      destroy: () => {},
    };
  }
  stream.on('data', chunk => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  stream.once('end', finish);
  stream.once('close', finish);
  stream.once('error', finish);
  return {
    finished,
    snapshot: () => Buffer.concat(chunks),
    destroy: () => {
      try {
        stream.destroy();
      } catch {}
    },
  };
}

/**
 * 跑一个外部命令，超时就强杀并返回 null。
 *
 * 与 Rust `sys::output_timeout` 等价：
 *   - 持续排空 stdout/stderr，避免管道缓冲满导致子进程写阻塞；
 *   - 子进程 exit 后，最多再等管道 EOF 2 秒：如果孙进程（如 ssh ControlPersist / ProxyJump）
 *     还握着管道写端，直接截断销毁管道并返回已读内容，绝不永久挂死。
 *
 * @param {string} command 可执行文件（建议绝对路径）
 * @param {string[]} [args] 参数数组
 * @param {number | { timeoutMs?: number, cwd?: string, env?: NodeJS.ProcessEnv, pipeGraceMs?: number }} [options]
 * @returns {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: Buffer, stderr: Buffer, stdoutText: string, stderrText: string, ok: boolean } | null>}
 */
export function outputTimeout(command, args = [], options = {}) {
  const opts = typeof options === 'number' ? { timeoutMs: options } : (options || {});
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 5000;
  const pipeGraceMs = Number.isFinite(opts.pipeGraceMs) && opts.pipeGraceMs >= 0
    ? opts.pipeGraceMs
    : PIPE_DRAIN_GRACE_MS;

  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    const outBuf = collectStream(child.stdout);
    const errBuf = collectStream(child.stderr);
    let settled = false;
    let timedOut = false;

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
      outBuf.destroy();
      errBuf.destroy();
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.once('error', () => {
      outBuf.destroy();
      errBuf.destroy();
      finish(null);
    });

    child.once('exit', (code, signal) => {
      if (timedOut || settled) return;
      clearTimeout(timer);

      let graceTimer;
      const drainAll = Promise.all([outBuf.finished, errBuf.finished]).then(([stdout, stderr]) => {
        clearTimeout(graceTimer);
        return { stdout, stderr };
      });
      const graceTimeout = new Promise(r => {
        graceTimer = setTimeout(() => {
          outBuf.destroy();
          errBuf.destroy();
          r({ stdout: outBuf.snapshot(), stderr: errBuf.snapshot() });
        }, pipeGraceMs);
        graceTimer.unref?.();
      });

      Promise.race([drainAll, graceTimeout]).then(({ stdout, stderr }) => {
        finish({
          status: code,
          signal,
          stdout,
          stderr,
          stdoutText: stdout.toString('utf8'),
          stderrText: stderr.toString('utf8'),
          ok: code === 0 && signal == null,
        });
      });
    });
  });
}

/**
 * 进程是否存活（系统调用 kill(pid, 0)，不依赖 ps）。
 * 返回 true：存在（或返回 EPERM 说明存在但属其他用户）；false：不存在（ESRCH）。
 */
export function pidAlive(pid) {
  if (!isValidPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function psPath() {
  return process.platform === 'darwin' ? '/bin/ps' : 'ps';
}

/**
 * 解析 POSIX `ps -o lstart=` 的输出为 Unix 秒级时间戳。
 * 例："Thu Dec  3 18:50:12 2026"
 */
export function parsePsStartTime(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.floor(ms / 1000);
}

/** 解析 macOS `lsof -nP -a -p <pid> -d txt -Fpcun` 输出（当 /bin/ps 被管控软件拦截时的原生回退）。 */
export function parseLsofPidInfo(text) {
  let pid = null;
  let comm = null;
  let uid = null;
  let exe = null;
  let inTxt = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === 'p') pid = Number(val);
    else if (tag === 'c' && !comm) comm = val;
    else if (tag === 'u' && uid == null) {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 0) uid = n;
    } else if (tag === 'f') {
      inTxt = val === 'txt';
    } else if (tag === 'n' && inTxt && !exe && val.startsWith('/')) {
      exe = val;
    }
  }
  return { pid, comm, uid, exe };
}

async function darwinLsofPidInfo(pid) {
  if (process.platform !== 'darwin' || !isValidPid(pid)) return null;
  const out = await outputTimeout(
    '/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(pid), '-d', 'txt', '-Fpcun'],
    PROCESS_QUERY_TIMEOUT_MS,
  );
  if (!out || !out.stdoutText) return null;
  const parsed = parseLsofPidInfo(out.stdoutText);
  if (parsed.pid !== pid && !parsed.exe && parsed.uid == null) return null;
  return parsed;
}

/** 解析 macOS `lsappinfo list` 输出中的 (pid, executable path) 对（不依赖 /bin/ps）。 */
export function parseLsappinfoList(text) {
  const entries = [];
  let curExe = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^\d+\)\s+"/.test(line)) {
      curExe = null;
      continue;
    }
    const exeMatch = line.match(/executable path="([^"]+)"/);
    if (exeMatch) {
      curExe = exeMatch[1];
      continue;
    }
    const pidMatch = line.match(/\bpid\s*=\s*(\d+)/);
    if (pidMatch && curExe) {
      const pid = Number(pidMatch[1]);
      if (isValidPid(pid)) entries.push({ pid, exe: curExe });
      curExe = null;
    }
  }
  return entries;
}

/**
 * 进程的可执行文件路径。
 * Linux 优先读 /proc/<pid>/exe（无子进程开销）；macOS 走 /bin/ps，被企业管控拦截时自动回退 /usr/sbin/lsof；Windows 走 PowerShell。
 */
export async function pidExe(pid) {
  if (!isValidPid(pid)) return null;
  if (pid === process.pid) return process.execPath;

  if (process.platform === 'linux') {
    try {
      const target = readlinkSync(`/proc/${pid}/exe`);
      // Linux 上文件被删后 symlink 会带 " (deleted)" 后缀
      return target.replace(/ \(deleted\)$/, '') || null;
    } catch {
      // 回落到 ps
    }
  }

  if (process.platform === 'win32') {
    const out = await outputTimeout(
      'powershell.exe',
      ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`],
      PROCESS_QUERY_TIMEOUT_MS,
    );
    const value = out?.ok ? out.stdoutText.trim() : '';
    return value || null;
  }

  // macOS 上 `ps -o comm=` 返回可执行文件完整路径；若 /bin/ps 被企业管控拦截（EPERM），自动回退 lsof
  const out = await outputTimeout(psPath(), ['-p', String(pid), '-o', 'comm='], PROCESS_QUERY_TIMEOUT_MS);
  if (out?.ok) {
    const line = out.stdoutText.trim();
    if (line) return line;
  }
  if (process.platform === 'darwin') {
    const info = await darwinLsofPidInfo(pid);
    return info?.exe || null;
  }
  return null;
}

/** 进程命令行（含参数，用于识别 Node 入口运行的网关进程）。 */
export async function pidCommand(pid) {
  if (!isValidPid(pid)) return null;
  if (pid === process.pid) return process.argv.join(' ');

  if (process.platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`);
      const text = raw.toString('utf8').replace(/\0+/g, ' ').trim();
      if (text) return text;
    } catch {}
  }

  if (process.platform === 'win32') {
    const out = await outputTimeout(
      'powershell.exe',
      ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`],
      PROCESS_QUERY_TIMEOUT_MS,
    );
    const value = out?.ok ? out.stdoutText.trim() : '';
    return value || null;
  }

  const out = await outputTimeout(psPath(), ['-p', String(pid), '-o', 'command='], PROCESS_QUERY_TIMEOUT_MS);
  if (!out?.ok) return null;
  const line = out.stdoutText.trim();
  return line || null;
}

/** 进程短名（basename）。 */
export async function pidName(pid) {
  const exe = await pidExe(pid);
  if (!exe) return null;
  return pathBasename(exe) || null;
}

/**
 * 进程启动时间（Unix 秒）。
 * pid 会被系统复用，登记时记下启动时间，查询时对得上才算同一个进程。
 */
export async function pidStartTime(pid) {
  if (!isValidPid(pid)) return null;
  if (pid === process.pid) {
    return Math.floor(Date.now() / 1000 - process.uptime());
  }

  if (process.platform === 'win32') {
    const out = await outputTimeout(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeSeconds() }`,
      ],
      PROCESS_QUERY_TIMEOUT_MS,
    );
    if (!out?.ok) return null;
    const n = Number(out.stdoutText.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  const out = await outputTimeout(
    psPath(),
    ['-p', String(pid), '-o', 'lstart='],
    { timeoutMs: PROCESS_QUERY_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } },
  );
  if (!out?.ok) return null;
  return parsePsStartTime(out.stdoutText);
}

/** 进程所属 UID（Windows 无 UID 概念，返回 null；macOS 若 ps 被管控拦截回退 lsof）。 */
export async function pidUid(pid) {
  if (!isValidPid(pid) || process.platform === 'win32') return null;
  if (pid === process.pid && typeof process.getuid === 'function') {
    return process.getuid();
  }
  const out = await outputTimeout(psPath(), ['-p', String(pid), '-o', 'uid='], PROCESS_QUERY_TIMEOUT_MS);
  if (out?.ok) {
    const n = Number(out.stdoutText.trim());
    if (Number.isInteger(n) && n >= 0) return n;
  }
  if (process.platform === 'darwin') {
    const info = await darwinLsofPidInfo(pid);
    if (info && typeof info.uid === 'number') return info.uid;
  }
  return null;
}

/**
 * 判断可执行文件路径或命令行是否属于 agyhub 网关内核（旧 Rust 二进制或新 Node CLI）。
 *
 * ⚠️ 大小写敏感：macOS 菜单栏 App 叫 `AgyHub`，内核叫 `agyhub`，
 * 不区分大小写会把菜单栏 App 自己当成内核停掉。
 */
export function matchesGatewayProcess(exePath, commandLine = '') {
  const exeBase = pathBasename(exePath);
  if (exeBase === 'agyhub' || exeBase === 'agyhub.exe' || exeBase.startsWith('agyhub-')) {
    return true;
  }
  if (typeof commandLine === 'string' && commandLine.length > 0) {
    // JS 重写版可能由 node / agy-node 或 Electron（Antigravity Helper + ELECTRON_RUN_AS_NODE=1）运行
    const isNodeHost =
      exeBase === 'node' ||
      exeBase === 'node.exe' ||
      exeBase === 'agy-node' ||
      exeBase === 'agy-node.exe' ||
      exeBase.startsWith('Antigravity Helper') ||
      /(?:^|\s|[/\\])(?:(?:agy-)?node|Antigravity Helper)(?:\.exe)?(?:\s|$)/.test(commandLine);
    if (isNodeHost && /(?:^|\s|[/\\])(gateway-cli\.mjs|agyhub\.mjs)(?:\s|$)/.test(commandLine)) {
      return true;
    }
  }
  return false;
}

/**
 * 这个 pid 是不是当前用户的 agyhub 内核（任意版本、任意安装位置）。
 * 只认当前用户的进程：同一台机器上其他账号的网关不归本实例管。
 */
export async function isOurPid(pid) {
  if (!isValidPid(pid)) return false;
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = await pidUid(pid);
    if (uid !== process.getuid()) return false;
  }
  const exe = await pidExe(pid);
  if (matchesGatewayProcess(exe, '')) return true;
  const cmd = await pidCommand(pid);
  return matchesGatewayProcess(exe, cmd || '');
}

/**
 * 列出所有可执行文件路径（或命令行）满足断言的进程 PID。
 * 对齐 Rust `sys::find_pids`。
 */
export async function findPids(predicate) {
  if (typeof predicate !== 'function') return [];

  if (process.platform === 'win32') {
    const out = await outputTimeout(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-Process | Where-Object { $_.Path } | ForEach-Object { "$($_.Id)`t$($_.Path)" }',
      ],
      4000,
    );
    if (!out?.ok) return [];
    const matched = [];
    for (const line of out.stdoutText.split(/\r?\n/)) {
      const tab = line.indexOf('\t');
      if (tab === -1) continue;
      const pid = Number(line.slice(0, tab).trim());
      const path = line.slice(tab + 1).trim();
      if (isValidPid(pid) && path && predicate(path)) {
        matched.push(pid);
      }
    }
    return matched;
  }

  const out = await outputTimeout(psPath(), ['-axo', 'pid=,comm='], 4000);
  if (out?.ok && out.stdoutText.trim()) {
    const matched = [];
    for (const rawLine of out.stdoutText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^(\d+)\s+(.+)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const path = match[2].trim();
      if (isValidPid(pid) && path && predicate(path)) {
        matched.push(pid);
      }
    }
    return matched;
  }

  // macOS 上企业管控软件常拦截 /bin/ps：回退到 /usr/bin/lsappinfo list（不触碰 ps）
  if (process.platform === 'darwin') {
    const matched = [];
    const seen = new Set();
    if (predicate(process.execPath)) {
      matched.push(process.pid);
      seen.add(process.pid);
    }
    const appOut = await outputTimeout('/usr/bin/lsappinfo', ['list'], 4000);
    if (appOut?.ok) {
      for (const entry of parseLsappinfoList(appOut.stdoutText)) {
        if (!seen.has(entry.pid) && predicate(entry.exe)) {
          seen.add(entry.pid);
          matched.push(entry.pid);
        }
      }
    }
    return matched;
  }

  return [];
}

/**
 * 发 SIGTERM 并等待进程退出；超过 graceMs 还没退再发 SIGKILL。
 * 返回进程最终是否已退出。
 */
export async function terminate(pid, graceMs = 3000) {
  if (!isValidPid(pid)) return true;
  if (!pidAlive(pid)) return true;

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') return true;
    return false;
  }

  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(50);
  }
  if (!pidAlive(pid)) return true;

  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    if (err?.code === 'ESRCH') return true;
  }
  await sleep(100);
  return !pidAlive(pid);
}

/** 本机回环 127.0.0.1 上这个端口有没有程序在监听。 */
export function tcpListening(port, timeoutMs = 300) {
  if (!Number.isInteger(port) || port <= 0 || port > U16_MAX) {
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * 用系统随机源（CSPRNG）生成 nBytes 字节，返回小写十六进制串。
 * 访问口令是局域网唯一门槛，严禁使用时间戳或 Math.random。
 */
export function randomHex(nBytes) {
  if (!Number.isInteger(nBytes) || nBytes <= 0) return '';
  return randomBytes(nBytes).toString('hex');
}

/** 当前 Unix 时间戳（秒）。 */
export function nowSecs() {
  return Math.floor(Date.now() / 1000);
}

/** stdout 是不是交互终端（用于决定是否打印带口令的链接）。 */
export function stdoutIsTty() {
  return Boolean(process.stdout && process.stdout.isTTY);
}

/** 解析 HOME 目录，支持测试显式传入覆盖或环境变量 HOME/USERPROFILE。 */
export function homeDir(home) {
  if (typeof home === 'string' && home.length > 0) return home;
  if (process.env.HOME) return process.env.HOME;
  if (process.env.USERPROFILE) return process.env.USERPROFILE;
  try {
    return os.homedir() || '.';
  } catch {
    return '.';
  }
}

/** 数据目录：`~/.agyhub` */
export function dataDir(opts = {}) {
  return join(homeDir(opts.home), '.agyhub');
}

/** 运行时状态目录：`~/.agyhub/run`（pid 文件、注入状态等） */
export function runDir(opts = {}) {
  return join(dataDir(opts), 'run');
}

/** 日志目录：macOS 沿用 `~/Library/Logs`，其余平台落在 `~/.agyhub/logs`。 */
export function logsDir(opts = {}) {
  if (process.platform === 'darwin') {
    return join(homeDir(opts.home), 'Library', 'Logs');
  }
  return join(dataDir(opts), 'logs');
}

/** 日志超过上限就滚动一份（只留一份 .1 旧日志），避免无限增长。 */
export function rotateLog(filePath, maxBytes) {
  if (typeof filePath !== 'string' || !filePath || !(maxBytes > 0)) return false;
  try {
    const st = statSync(filePath);
    if (st.size > maxBytes) {
      const oldPath = filePath.endsWith('.log')
        ? `${filePath}.1`
        : `${filePath}.log.1`;
      renameSync(filePath, oldPath);
      return true;
    }
  } catch {
    // 文件不存在或无法滚动时安静忽略
  }
  return false;
}

/** 收紧文件权限为仅本人可读写（0600，Windows 上为空操作）。 */
export function chmod600(filePath) {
  if (process.platform === 'win32' || !filePath) return;
  try {
    chmodSync(filePath, 0o600);
  } catch {}
}

/** 收紧目录权限为仅本人可访问（0700，Windows 上为空操作）。 */
export function chmod700(dirPath) {
  if (process.platform === 'win32' || !dirPath) return;
  try {
    chmodSync(dirPath, 0o700);
  } catch {}
}
