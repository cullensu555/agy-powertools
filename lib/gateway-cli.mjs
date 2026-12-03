#!/usr/bin/env node
// Antigravity Hub JS 网关 CLI 入口与后台服务编排。
//
// 从 Rust 内核 gateway/src/main.rs 1:1 移植。
//
// 契约：
//   - stdout 仅输出供控制器/用户解析的单行 JSON（或 help/version/doctor 文本）；日志一律写 stderr。
//   - 子命令解析先剥掉 `--xxx` 开关（带值开关连值跳过），第一个位置参数为子命令，未知则落入 `run`。
//   - 所有 `status` 字段与 gateway-controller.mjs 100% 对齐。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureInjected, restoreZhUi, sshUnlockOff } from './gateway-actions.mjs';
import {
  defaultCertDir,
  ensureCerts,
  existingCaFingerprint,
  localIps,
  withCertLock,
} from './gateway-cert.mjs';
import {
  DEFAULT_SSH_WEB_PORT,
  DEFAULT_WEB_PORT,
  GatewayConfig,
  isPortFree,
  pickPort,
} from './gateway-config.mjs';
import {
  antigravityInstalled,
  antigravityRunning,
  relaunchWithDebugPort,
} from './gateway-inject.mjs';
import { TokenSource, startGatewayServer } from './gateway-server.mjs';
import {
  Kind,
  clearError,
  currentExeId,
  injectFresh,
  injectLoad,
  lastError,
  live,
  ownedByCurrentInstallation,
  portHolderName,
  register,
  setError,
  stop as stopService,
  unregister,
} from './gateway-state.mjs';
import {
  dataDir,
  homeDir,
  logsDir,
  nowSecs,
  outputTimeout,
  pidStartTime,
  rotateLog,
  runDir,
  stdoutIsTty,
} from './gateway-sys.mjs';
import { installTrust, isTrusted } from './gateway-trust.mjs';
import { RemoteTunnel, cleanupTunnel } from './gateway-tunnel.mjs';
import {
  devtoolsOk,
  devtoolsPort,
  findUpstream,
  setRemote,
  setRemoteCsrf,
  sshOfficial,
} from './gateway-upstream.mjs';

const CLI_FILE = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = resolve(dirname(CLI_FILE), '..');

function loadVersion() {
  if (process.env.AGYHUB_VERSION) return process.env.AGYHUB_VERSION;
  try {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) return pkg.version;
  } catch {}
  return '0.0.0';
}

export const VERSION = loadVersion();

const KNOWN_CMDS = new Set([
  'run', 'status', 'doctor', 'trust-cert', 'rotate-token',
  'set-enabled', 'set-port', 'pick-port',
  'ssh-hosts', 'start-ssh-web', 'stop-ssh-web', 'start-web', 'stop-web', 'stop',
  'zh', 'ssh-unlock', 'ensure-inject', 'relaunch-antigravity', 'usage', 'help', 'version',
]);

const VALUED_FLAGS = new Set(['--port', '--target', '--ssh-target', '--wait']);

/** 解析子命令：剥掉 `--xxx` 开关（带值开关连值跳过），第一个位置参数命中已知命令。 */
export function parseSubcommand(args) {
  for (let i = 0; i < args.length; ) {
    const a = args[i];
    if (a === '--version' || a === '-V') return 'version';
    if (a === '--help' || a === '-h') return 'help';
    if (a.startsWith('--')) {
      if (VALUED_FLAGS.has(a) && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (KNOWN_CMDS.has(a)) return a;
    i += 1;
  }
  return 'run';
}

export function readFlag(args, name) {
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === name) {
      const next = args[i + 1];
      if (next && !next.startsWith('--')) return next;
    } else if (a.startsWith(prefix)) {
      const val = a.slice(prefix.length);
      if (val) return val;
    }
  }
  return null;
}

function readPortArg(args) {
  const raw = readFlag(args, '--port') || process.env.AGEHUB_PORT || '';
  if (!raw) return null;
  const p = Number(raw);
  return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null;
}

function primaryLanIp() {
  return localIps().find(ip => ip !== '127.0.0.1') || '127.0.0.1';
}

function serviceUrl(lanIp, port, token) {
  return token ? `https://${lanIp}:${port}/?t=${token}` : `https://${lanIp}:${port}/`;
}

function printJson(obj, writeOut) {
  writeOut(`${JSON.stringify(obj)}\n`);
}

function usageText() {
  return (
    `agyhub ${VERSION} — Antigravity 网页访问网关（Node.js）\n\n` +
    '用法:\n' +
    '  agyhub                         前台启动本机网页版（默认端口 8898）\n' +
    '  agyhub --port 9000             指定端口\n' +
    '  agyhub --ssh-target <主机>     前台启动 SSH 网页版\n' +
    '  agyhub status                  各服务状态（单行 JSON）\n' +
    '  agyhub start-web | stop-web    后台启动/停止本机网页版\n' +
    '  agyhub start-ssh-web --target <主机> | stop-ssh-web\n' +
    '  agyhub stop                    停止全部后台服务\n' +
    '  agyhub ssh-hosts               列出 ~/.ssh/config 里的主机\n' +
    '  agyhub trust-cert [--force]    把根证书装进信任库\n' +
    '  agyhub rotate-token            更换访问口令（立即生效）\n' +
    '  agyhub doctor                  环境自检\n'
  );
}

async function firewallState() {
  if (process.platform !== 'darwin') return { enabled: false, blocked: false };
  const fw = '/usr/libexec/ApplicationFirewall/socketfilterfw';
  if (!existsSync(fw)) return { enabled: false, blocked: false };
  const runFw = async args => {
    const out = await outputTimeout(fw, args, 3000);
    return out ? out.stdoutText.toLowerCase() : '';
  };
  const global = await runFw(['--getglobalstate']);
  const enabled = global.includes('enabled') && !global.includes('disabled');
  if (!enabled) return { enabled: false, blocked: false };
  if ((await runFw(['--getblockall'])).includes('enabled')) {
    return { enabled: true, blocked: true };
  }
  const app = await runFw(['--getappblocked', process.execPath]);
  return { enabled: true, blocked: app.includes('is blocked') };
}

async function buildStatus(opts = {}) {
  const cfg = GatewayConfig.load(opts);
  cfg.normalize();
  const token = cfg.token;
  const lanIp = primaryLanIp();
  const certDir = defaultCertDir(opts);

  const agInstalled = antigravityInstalled(opts);
  const agRunning = await antigravityRunning();
  const upPort = agRunning ? await findUpstream(false, opts) : null;

  const [caTrusted, fw, webLive, sshwLive] = await Promise.all([
    isTrusted(certDir, opts),
    firewallState(),
    live(Kind.Web, cfg.web_port, opts),
    live(Kind.SshWeb, cfg.ssh_web_port, opts),
  ]);
  const caFp = existingCaFingerprint(certDir);

  const [webOwned, sshwOwned, devOk, sshOff] = await Promise.all([
    ownedByCurrentInstallation(webLive, opts),
    ownedByCurrentInstallation(sshwLive, opts),
    agRunning ? devtoolsOk(opts) : Promise.resolve(false),
    agRunning ? sshOfficial(upPort, opts) : Promise.resolve(null),
  ]);

  const webPort = webLive.pid > 0 ? webLive.port : cfg.web_port;
  const webUrl = serviceUrl(lanIp, webPort, token);
  const webError = webLive.running ? '' : lastError(Kind.Web, opts);

  const sshWebPort = sshwLive.pid > 0 ? sshwLive.port : cfg.ssh_web_port;
  const sshWebUrl = sshwLive.running ? serviceUrl(lanIp, sshWebPort, token) : '';
  const sshWebError = sshwLive.starting ? '' : lastError(Kind.SshWeb, opts);

  const devPort = devtoolsPort(opts);
  const sshOfficialFlag = agRunning && sshOff === true;
  const inj = injectLoad(opts);
  const fresh = agRunning && injectFresh(inj, devPort);
  const sshRunning = cfg.ssh_enabled && (sshOfficialFlag || (fresh && inj.ssh && inj.ssh_active));
  const zhRunning = cfg.zh_enabled && fresh && inj.zh;
  const usageRunning = cfg.usage_enabled && fresh && inj.usage;
  const sshPending = cfg.ssh_enabled && !sshOfficialFlag && fresh && inj.ssh && !inj.ssh_active;
  const needRelaunch =
    agRunning &&
    !devOk &&
    ((cfg.zh_enabled && !zhRunning) || (cfg.ssh_enabled && !sshRunning) || (cfg.usage_enabled && !usageRunning));

  const injectDetail = (enabled, running, okText) => {
    if (!enabled) return '';
    if (!agRunning) return '等待 Antigravity 打开';
    if (running) return okText;
    if (!devOk) return 'Antigravity 没开调试端口，需要用下面的按钮重新打开一次';
    if (okText === '已解锁' && sshPending) return '已就绪 · 在 Antigravity 里切换一次对话后出现';
    if (fresh && inj.error) return inj.error.slice(0, 120);
    return '正在生效…';
  };

  return {
    version: VERSION,
    running: webLive.running,
    port: webPort,
    url: webUrl,
    pid: webLive.pid,
    upstream_ok: upPort != null,
    upstream_port: upPort || 0,
    antigravity: {
      installed: agInstalled,
      running: agRunning,
      debug_port: devOk,
      need_relaunch: needRelaunch,
    },
    lan_ip: lanIp,
    token,
    ca_trusted: caTrusted,
    ca_fingerprint: caFp,
    firewall: fw,
    web: {
      enabled: cfg.web_enabled,
      running: webLive.running,
      current: webLive.current,
      owned: webOwned,
      starting: webLive.starting,
      port: webPort,
      preferred_port: DEFAULT_WEB_PORT,
      lan_accessible: webLive.running,
      url: webUrl,
      pid: webLive.pid,
      last_error: webError,
    },
    ssh: {
      enabled: cfg.ssh_enabled,
      running: sshRunning,
      port: 0,
      preferred_port: 0,
      pid: 0,
      url: '',
      official: sshOfficialFlag,
      detail: injectDetail(cfg.ssh_enabled, sshRunning, sshOfficialFlag ? '官方已开放' : '已解锁'),
    },
    ssh_web: {
      enabled: cfg.ssh_web_enabled,
      running: sshwLive.running,
      current: sshwLive.current,
      owned: sshwOwned,
      starting: sshwLive.starting,
      port: sshWebPort,
      preferred_port: DEFAULT_SSH_WEB_PORT,
      url: sshWebUrl,
      pid: sshwLive.pid,
      lan_accessible: sshwLive.running,
      target: cfg.ssh_target,
      last_error: sshWebError,
    },
    zh: {
      enabled: cfg.zh_enabled,
      running: zhRunning,
      pid: 0,
      detail: injectDetail(cfg.zh_enabled, zhRunning, '已生效'),
    },
    usage: {
      enabled: cfg.usage_enabled,
      running: usageRunning,
      pid: 0,
      detail: injectDetail(cfg.usage_enabled, usageRunning, '桌面版已生效；网页版改用 Powertools'),
    },
    both_on: cfg.web_enabled && cfg.ssh_enabled && cfg.ssh_web_enabled,
    token_persisted: Boolean(cfg.token),
  };
}

// ============================================================
// 后台服务启停
// ============================================================

function logPath(kind, opts = {}) {
  return join(logsDir(opts), kind === Kind.Web ? 'AgyHub.log' : 'AgyHub-sshweb.log');
}

function logTail(kind, lines = 4, opts = {}) {
  try {
    const all = readFileSync(logPath(kind, opts), 'utf8')
      .split(/\r?\n/)
      .filter(l => l.trim().length > 0);
    return all.slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function spawnDetachedService(kind, extraArgs, opts = {}) {
  const dir = logsDir(opts);
  mkdirSync(dir, { recursive: true });
  const lp = logPath(kind, opts);
  rotateLog(lp, 5 * 1024 * 1024);

  let logFd = null;
  try {
    logFd = openSync(lp, 'a', 0o600);
  } catch {}

  const env = { ...process.env };
  // 后台服务始终从 config.json 读口令，换口令可立即生效
  delete env.AGEHUB_TOKEN;
  if (opts.home) env.HOME = opts.home;

  const child = spawn(process.execPath, [CLI_FILE, 'run', ...extraArgs], {
    detached: true,
    stdio: ['ignore', logFd != null ? logFd : 'ignore', logFd != null ? logFd : 'ignore'],
    env,
    windowsHide: true,
  });

  if (logFd != null) {
    try { closeSync(logFd); } catch {}
  }

  let exitStatus = null;
  child.once('exit', (code, signal) => {
    exitStatus = signal ? `signal ${signal}` : `code ${code}`;
  });
  child.unref();
  return { child, getExitStatus: () => exitStatus };
}

async function waitServiceReady(kind, handle, timeoutMs, opts = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const exited = handle.getExitStatus();
    if (exited != null) {
      const msg = lastError(kind, opts) || logTail(kind, 4, opts) || `服务进程退出（${exited}）`;
      throw new Error(msg);
    }
    const l = await live(kind, 0, opts);
    if (l.running) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function cmdStartWeb(opts = {}) {
  const cfg = GatewayConfig.load(opts);
  if (cfg.normalize()) cfg.save();

  const existing = await live(Kind.Web, cfg.web_port, opts);
  let replaced = 0;
  if (existing.pid > 0) {
    if (existing.current && (existing.running || existing.starting)) {
      return { ok: true, reused: true, pid: existing.pid, port: existing.port, running: existing.running };
    }
    await stopService(Kind.Web, cfg.web_port, opts);
    replaced = existing.pid;
  }

  cfg.ensureToken();
  clearError(Kind.Web, opts);

  let handle;
  try {
    handle = spawnDetachedService(Kind.Web, [], opts);
  } catch (err) {
    setError(Kind.Web, err.message, opts);
    return { ok: false, error: err.message };
  }

  try {
    const ready = await waitServiceReady(Kind.Web, handle, 8000, opts);
    const l = await live(Kind.Web, 0, opts);
    return {
      ok: true,
      pid: handle.child.pid || 0,
      port: l.port || cfg.web_port,
      running: ready,
      starting: !ready,
      replaced,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function cmdStartSshWeb(args, opts = {}) {
  const cfg = GatewayConfig.load(opts);
  cfg.normalize();

  const target = (readFlag(args, '--target') || cfg.ssh_target || '').trim();
  if (!target) {
    return { ok: false, error: '没有指定开发机。请先选择一台主机（~/.ssh/config 里的别名）。' };
  }
  if (target.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(target)) {
    return { ok: false, error: `主机名不合法: ${target}` };
  }

  const existing = await live(Kind.SshWeb, cfg.ssh_web_port, opts);
  if (existing.pid > 0) {
    if (existing.current && existing.target === target && (existing.running || existing.starting)) {
      return {
        ok: true,
        reused: true,
        pid: existing.pid,
        port: existing.port,
        target,
        running: existing.running,
        starting: existing.starting,
      };
    }
    await stopService(Kind.SshWeb, cfg.ssh_web_port, opts);
  }

  cfg.ensureToken();
  cfg.ssh_target = target;
  cfg.save();
  clearError(Kind.SshWeb, opts);

  const waitSecs = Math.max(0, Number(readFlag(args, '--wait') || 2) || 2);

  let handle;
  try {
    handle = spawnDetachedService(Kind.SshWeb, ['--ssh-target', target], opts);
  } catch (err) {
    setError(Kind.SshWeb, err.message, opts);
    return { ok: false, error: err.message };
  }

  try {
    const ready = await waitServiceReady(Kind.SshWeb, handle, waitSecs * 1000, opts);
    return {
      ok: true,
      pid: handle.child.pid || 0,
      port: cfg.ssh_web_port,
      target,
      running: ready,
      starting: !ready,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function cmdStop(kinds, opts = {}) {
  const cfg = GatewayConfig.load(opts);
  const stopped = [];
  for (const kind of kinds) {
    const pid = await stopService(kind, cfg.portOf(kind), opts);
    if (pid != null) {
      stopped.push({ service: kind, pid });
    }
  }
  return { ok: true, stopped };
}

// ============================================================
// SSH 配置解析（支持 Include 与通配符）
// ============================================================

function expandInclude(pattern, sshDir, opts = {}) {
  let full;
  if (pattern.startsWith('~/')) full = join(homeDir(opts.home), pattern.slice(2));
  else if (pattern.startsWith('/')) full = pattern;
  else full = join(sshDir, pattern);

  const baseIdx = Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\'));
  const dir = baseIdx === -1 ? sshDir : full.slice(0, baseIdx);
  const name = baseIdx === -1 ? full : full.slice(baseIdx + 1);
  if (!name.includes('*')) return [full];

  const [pre, post] = name.split('*');
  try {
    return readdirSync(dir)
      .filter(f => f.startsWith(pre) && f.endsWith(post) && f.length >= pre.length + post.length)
      .map(f => join(dir, f))
      .filter(f => {
        try { return statSync(f).isFile(); } catch { return false; }
      })
      .sort();
  } catch {
    return [];
  }
}

export function collectSshHosts(filePath, sshDir, hosts = [], depth = 0, opts = {}) {
  if (depth > 4) return hosts;
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return hosts;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([^\s=]+)[\s=]+(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rest = match[2].trim();
    if (key === 'include') {
      for (const pat of rest.split(/\s+/)) {
        for (const f of expandInclude(pat, sshDir, opts)) {
          collectSshHosts(f, sshDir, hosts, depth + 1, opts);
        }
      }
      continue;
    }
    if (key !== 'host') continue;
    for (const h of rest.split(/\s+/)) {
      if (h.includes('*') || h.includes('?') || h.startsWith('!')) continue;
      if (!hosts.includes(h)) hosts.push(h);
    }
  }
  return hosts;
}

// ============================================================
// 配置变更命令
// ============================================================

function cmdSetEnabled(args, opts = {}) {
  const cfg = GatewayConfig.load(opts);
  let target = '';
  let value = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === 'web' || a === 'ssh' || a === 'ssh_web') {
      target = a;
      const v = args[i + 1];
      if (v != null) value = v === '1' || v === 'true' || v === 'on';
    }
  }
  if (!target || value === null) {
    return { exitCode: 2, data: { ok: false, error: '用法: set-enabled web|ssh|ssh_web 0|1' } };
  }
  if (target === 'web') cfg.web_enabled = value;
  else if (target === 'ssh') cfg.ssh_enabled = value;
  else cfg.ssh_web_enabled = value;
  cfg.save();
  return {
    exitCode: 0,
    data: {
      ok: true,
      web_enabled: cfg.web_enabled,
      ssh_enabled: cfg.ssh_enabled,
      ssh_web_enabled: cfg.ssh_web_enabled,
    },
  };
}

async function cmdPickPort(args, opts = {}) {
  const cfg = GatewayConfig.load(opts);
  cfg.normalize();
  const which = args.find(a => a === 'web' || a === 'ssh_web') || 'web';
  const kind = which === 'ssh_web' ? Kind.SshWeb : Kind.Web;
  const preferred = kind === Kind.Web ? DEFAULT_WEB_PORT : DEFAULT_SSH_WEB_PORT;
  const current = cfg.portOf(kind);
  const other = kind === Kind.Web ? cfg.ssh_web_port : cfg.web_port;

  const l = await live(kind, current, opts);
  let chosen;
  if (l.pid > 0) chosen = l.port;
  else if (current !== other && (await isPortFree(current))) chosen = current;
  else chosen = await pickPort(current, other);

  if (kind === Kind.Web) cfg.web_port = chosen;
  else cfg.ssh_web_port = chosen;
  cfg.save();

  return { ok: true, service: which, port: chosen, preferred, changed: chosen !== preferred };
}

async function cmdSetPort(args, opts = {}) {
  const cfg = GatewayConfig.load(opts);
  cfg.normalize();
  let which = '';
  let port = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === 'web' || a === 'ssh_web') {
      which = a;
      const p = Number(args[i + 1]);
      if (Number.isInteger(p)) port = p;
    }
  }
  if (!which || port == null || port < 1024 || port > 65535) {
    return { exitCode: 2, data: { ok: false, error: '端口必须是 1024~65535 之间的整数' } };
  }
  const kind = which === 'ssh_web' ? Kind.SshWeb : Kind.Web;
  const otherKind = kind === Kind.Web ? Kind.SshWeb : Kind.Web;
  const otherPort = cfg.portOf(otherKind);
  if (port === otherPort) {
    return { exitCode: 0, data: { ok: false, error: `端口 ${port} 与另一个服务冲突` } };
  }
  const own = await live(kind, cfg.portOf(kind), opts);
  const heldBySelf = own.pid > 0 && own.port === port;
  if (!heldBySelf && !(await isPortFree(port))) {
    const holder = await portHolderName(port, opts);
    const suggestion = await pickPort(port, otherPort);
    return {
      exitCode: 0,
      data: {
        ok: false,
        error: `端口 ${port} 已被占用${holder ? `（${holder}）` : ''}`,
        suggestion,
      },
    };
  }
  if (kind === Kind.Web) cfg.web_port = port;
  else cfg.ssh_web_port = port;
  cfg.save();
  return { exitCode: 0, data: { ok: true, service: which, port } };
}

// ============================================================
// 前台运行网关（`run` 模式）
// ============================================================

async function runForeground(portArg, sshTarget, opts = {}) {
  const kind = sshTarget ? Kind.SshWeb : Kind.Web;
  const me = process.pid;
  const dir = dataDir(opts);

  const existing = await live(kind, 0, opts);
  if (existing.pid > 0 && existing.pid !== me) {
    process.stderr.write(`${kind} 已在运行（pid ${existing.pid}，端口 ${existing.port}），不重复启动\n`);
    return 0;
  }

  const cfg = GatewayConfig.load(opts);
  cfg.normalize();
  const preferred = portArg || cfg.portOf(kind);
  const other = kind === Kind.Web ? cfg.ssh_web_port : cfg.web_port;

  let port;
  if (preferred !== other && (await isPortFree(preferred))) {
    port = preferred;
  } else {
    port = await pickPort(preferred, other);
    if (port !== preferred) {
      process.stderr.write(`端口 ${preferred} 已被占用，本次改用 ${port}\n`);
    }
  }

  // 临时换端口不写回配置；仅当 --port 显式指定且命中时才保存
  if (portArg && port === preferred && cfg.portOf(kind) !== port) {
    if (kind === Kind.Web) cfg.web_port = port;
    else cfg.ssh_web_port = port;
    cfg.save();
  }

  const fixedToken = process.env.AGEHUB_TOKEN || '';
  const initialToken = fixedToken || cfg.ensureToken();
  const exeId = currentExeId(opts);
  const startTime = (await pidStartTime(me)) || 0;

  register(
    kind,
    {
      pid: me,
      port,
      ready: false,
      target: sshTarget || '',
      started: nowSecs(),
      exe_id: exeId,
      start_time: startTime,
      runtime: 'node',
      exec_path: process.execPath,
      script_path: CLI_FILE,
    },
    opts,
  );

  let serverHandle = null;
  let tunnel = null;
  let ipWatchTimer = null;
  let tunnelWatchTimer = null;
  let shuttingDown = false;

  const failAndExit = msg => {
    setError(kind, msg, opts);
    unregister(kind, me, opts);
    process.stderr.write(`[gateway] 启动失败: ${msg}\n`);
    return 1;
  };

  const cleanup = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (ipWatchTimer) clearInterval(ipWatchTimer);
    if (tunnelWatchTimer) clearInterval(tunnelWatchTimer);
    tunnel?.stop();
    await cleanupTunnel(opts);
    if (serverHandle) {
      await serverHandle.close().catch(() => {});
    }
    unregister(kind, me, opts);
  };

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => {
      cleanup().finally(() => process.exit(0));
    });
  }

  const certDir = defaultCertDir(opts);
  let bundle;
  try {
    bundle = await ensureCerts(certDir, opts);
  } catch (err) {
    return failAndExit(`证书生成失败: ${err.message}`);
  }

  // SSH 模式：先建隧道并启动断线守护
  if (sshTarget) {
    tunnel = new RemoteTunnel(sshTarget, 0, {
      ...opts,
      log: msg => process.stderr.write(`[tunnel] ${msg}\n`),
    });
    try {
      await tunnel.start();
    } catch (err) {
      return failAndExit(`隧道建立失败: ${err.message}`);
    }
    setRemoteCsrf(tunnel.csrfToken);
    setRemote(tunnel.localPort);

    let fails = 0;
    let reconnectFails = 0;
    let nextTryAt = 0;
    let checking = false;

    tunnelWatchTimer = setInterval(async () => {
      if (checking || shuttingDown) return;
      checking = true;
      try {
        if (await tunnel.alive()) {
          if (fails >= 3 || reconnectFails > 0) clearError(Kind.SshWeb, opts);
          fails = 0;
          reconnectFails = 0;
          return;
        }
        fails += 1;
        if (fails < 3 || Date.now() < nextTryAt) return;
        process.stderr.write(`[tunnel] 隧道不可用（连续 ${fails} 次探测失败），尝试重连\n`);
        try {
          await tunnel.start();
          setRemoteCsrf(tunnel.csrfToken);
          setRemote(tunnel.localPort);
          clearError(Kind.SshWeb, opts);
          fails = 0;
          reconnectFails = 0;
        } catch (err) {
          reconnectFails += 1;
          const waitSec = Math.min(300, 30 << Math.min(reconnectFails - 1, 4));
          nextTryAt = Date.now() + waitSec * 1000;
          setError(Kind.SshWeb, `开发机连接中断，${waitSec} 秒后自动重试：${err.message}`, opts);
        }
      } finally {
        checking = false;
      }
    }, 10_000);
    tunnelWatchTimer.unref?.();
  }

  const tokenSource = new TokenSource(fixedToken || null, initialToken, opts);
  try {
    serverHandle = await startGatewayServer({
      port,
      certBundle: bundle,
      tokenSource,
      caPem: bundle.caPem,
      sshWeb: Boolean(sshTarget),
      verbose: Boolean(process.env.RUST_LOG && process.env.RUST_LOG.includes('debug')),
      home: opts.home,
    });
  } catch (err) {
    await cleanup();
    return failAndExit(`端口 ${port} 无法监听: ${err.message}`);
  }

  register(
    kind,
    {
      pid: me,
      port: serverHandle.port,
      ready: true,
      target: sshTarget || '',
      started: nowSecs(),
      exe_id: exeId,
      start_time: startTime,
      runtime: 'node',
      exec_path: process.execPath,
      script_path: CLI_FILE,
    },
    opts,
  );
  clearError(kind, opts);

  // 每 30 秒检查一次本机 IP 变化，自动重签并原地热替换证书
  let lastIpsKey = localIps().join(',');
  ipWatchTimer = setInterval(async () => {
    if (shuttingDown) return;
    const nowKey = localIps().join(',');
    if (nowKey === lastIpsKey) return;
    lastIpsKey = nowKey;
    try {
      const updated = await ensureCerts(certDir, opts);
      serverHandle.updateCert(updated);
      process.stderr.write('[gateway] 本机 IP 变化，已更新服务器证书\n');
    } catch (err) {
      process.stderr.write(`[gateway] 重签证书失败: ${err.message}\n`);
    }
  }, 30_000);
  ipWatchTimer.unref?.();

  const showToken = stdoutIsTty();
  process.stderr.write(`Antigravity Hub 已启动（${kind}），数据目录: ${dir}，监听 0.0.0.0:${serverHandle.port}\n`);
  for (const ip of localIps()) {
    const host = ip === '127.0.0.1' ? 'localhost' : ip;
    const url = showToken ? serviceUrl(host, serverHandle.port, initialToken) : `https://${host}:${serverHandle.port}/`;
    process.stderr.write(`  ${url}\n`);
  }

  // 常驻等待退出信号
  await new Promise(() => {});
  return 0;
}

/** CLI 主入口（可被直接执行或由单测调用）。 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const writeOut = io.writeOut || (s => process.stdout.write(s));
  const writeErr = io.writeErr || (s => process.stderr.write(s));
  const opts = io.opts || {};

  const cmd = parseSubcommand(argv);
  const portArg = readPortArg(argv);

  switch (cmd) {
    case 'version':
      writeOut(`agyhub ${VERSION}\n`);
      return 0;

    case 'help':
      writeOut(usageText());
      return 0;

    case 'status':
      printJson(await buildStatus(opts), writeOut);
      return 0;

    case 'start-web':
      printJson(await cmdStartWeb(opts), writeOut);
      return 0;

    case 'stop-web':
      printJson(await cmdStop([Kind.Web], opts), writeOut);
      return 0;

    case 'start-ssh-web':
      printJson(await cmdStartSshWeb(argv, opts), writeOut);
      return 0;

    case 'stop-ssh-web':
      printJson(await cmdStop([Kind.SshWeb], opts), writeOut);
      return 0;

    case 'stop':
      printJson(await cmdStop([Kind.Web, Kind.SshWeb], opts), writeOut);
      return 0;

    case 'rotate-token': {
      const cfg = GatewayConfig.load(opts);
      const token = cfg.rotateToken();
      printJson({ ok: true, token }, writeOut);
      return 0;
    }

    case 'set-enabled': {
      const res = cmdSetEnabled(argv, opts);
      printJson(res.data, writeOut);
      return res.exitCode;
    }

    case 'pick-port':
      printJson(await cmdPickPort(argv, opts), writeOut);
      return 0;

    case 'set-port': {
      const res = await cmdSetPort(argv, opts);
      printJson(res.data, writeOut);
      return res.exitCode;
    }

    case 'ssh-hosts': {
      const sshDir = join(homeDir(opts.home), '.ssh');
      const hosts = collectSshHosts(join(sshDir, 'config'), sshDir, [], 0, opts);
      printJson({ ok: true, hosts }, writeOut);
      return 0;
    }

    case 'trust-cert': {
      const certDir = defaultCertDir(opts);
      const wantJson = argv.includes('--json');
      try {
        await ensureCerts(certDir, opts);
      } catch (err) {
        if (wantJson) {
          printJson({ ok: false, trusted: false, error: `证书生成失败: ${err.message}` }, writeOut);
          return 0;
        }
        writeErr(`  ✗ 证书生成失败: ${err.message}\n`);
        return 1;
      }
      const force = argv.includes('--force');
      const ok = await installTrust(certDir, force, {
        ...opts,
        log: msg => writeErr(`${msg}\n`),
      });
      if (wantJson) {
        printJson(
          ok
            ? { ok: true, trusted: true }
            : { ok: false, trusted: false, error: '未完成证书信任（可能取消了密码确认，或需要手动设为「始终信任」）' },
          writeOut,
        );
        return 0;
      }
      return ok ? 0 : 1;
    }

    case 'doctor': {
      const st = await buildStatus(opts);
      writeOut(`agyhub ${VERSION} 环境自检\n`);
      writeOut(`  局域网 IP: ${st.lan_ip}\n`);
      writeOut(`  根证书受信任: ${st.ca_trusted ? '是' : '否'} (${st.ca_fingerprint || '未生成'})\n`);
      writeOut(`  本机上游: ${st.upstream_ok ? `127.0.0.1:${st.upstream_port}` : '未就绪'}\n`);
      writeOut(`  网页版(${st.web.port}): ${st.web.running ? `运行中 pid=${st.web.pid}` : '未运行'}\n`);
      writeOut(`  SSH 网页版(${st.ssh_web.port}): ${st.ssh_web.running ? `运行中 pid=${st.ssh_web.pid}` : '未运行'}\n`);
      return 0;
    }

    case 'relaunch-antigravity': {
      try {
        const message = await relaunchWithDebugPort(opts);
        printJson({ ok: true, message }, writeOut);
      } catch (err) {
        printJson({ ok: false, error: err.message }, writeOut);
      }
      return 0;
    }

    case 'ensure-inject': {
      return withCertLock(runDir(opts), async () => {
        const cfg = GatewayConfig.load(opts);
        const up = await findUpstream(false, opts);
        const wantSsh = cfg.ssh_enabled && (await sshOfficial(up, opts)) === false;
        const wantUsage = cfg.usage_enabled;
        if (!cfg.zh_enabled && !wantSsh && !wantUsage) {
          printJson({ ok: true, skipped: true }, writeOut);
          return 0;
        }
        try {
          const force = argv.includes('--force-ssh-reload');
          const r = await ensureInjected(cfg.zh_enabled, wantSsh, wantUsage, force, opts);
          printJson(
            {
              ok: r.errors.length === 0,
              pages: r.pages,
              zh_ok: r.zh_ok,
              ssh_ok: r.ssh_ok,
              usage_ok: r.usage_ok,
              actions: r.actions,
              error: r.errors.join('; '),
            },
            writeOut,
          );
        } catch (err) {
          printJson({ ok: false, error: err.message }, writeOut);
        }
        return 0;
      });
    }

    case 'ssh-unlock': {
      const off = argv.includes('off');
      return withCertLock(runDir(opts), async () => {
        const cfg = GatewayConfig.load(opts);
        cfg.ssh_enabled = !off;
        cfg.save();
        if (off) {
          try {
            const message = await sshUnlockOff(opts);
            printJson({ ok: true, enabled: false, message }, writeOut);
          } catch (err) {
            printJson({ ok: true, enabled: false, message: err.message }, writeOut);
          }
          return 0;
        }
        const up = await findUpstream(false, opts);
        const official = await sshOfficial(up, opts);
        if (official !== false) {
          printJson(
            {
              ok: true,
              enabled: true,
              running: official === true,
              official: official === true,
              message: official === true ? '官方已开放 SSH 入口，不需要注入' : '已记下，Antigravity 就绪后自动生效',
            },
            writeOut,
          );
          return 0;
        }
        try {
          const r = await ensureInjected(cfg.zh_enabled, true, cfg.usage_enabled, true, opts);
          if (r.ssh_ok > 0) {
            printJson({ ok: true, enabled: true, running: true, message: `已解锁 ${r.ssh_ok} 个页面` }, writeOut);
          } else {
            printJson({ ok: false, enabled: true, error: r.errors.join('; ') }, writeOut);
          }
        } catch (err) {
          printJson({ ok: false, enabled: true, error: `${err.message}（Antigravity 打开后会自动生效）` }, writeOut);
        }
        return 0;
      });
    }

    case 'zh': {
      const action = argv.find(a => a === 'on' || a === 'off' || a === 'status') || 'status';
      return withCertLock(runDir(opts), async () => {
        const cfg = GatewayConfig.load(opts);
        if (action === 'status') {
          const inj = injectLoad(opts);
          const fresh = injectFresh(inj, devtoolsPort(opts));
          printJson({ ok: true, enabled: cfg.zh_enabled, running: cfg.zh_enabled && fresh && inj.zh, pid: 0 }, writeOut);
          return 0;
        }
        if (action === 'off') {
          cfg.zh_enabled = false;
          cfg.save();
          let restored = false;
          try {
            const up = await findUpstream(false, opts);
            const keepSsh = cfg.ssh_enabled && (await sshOfficial(up, opts)) === false;
            await restoreZhUi(keepSsh, opts);
            restored = true;
          } catch {}
          printJson({ ok: true, enabled: false, running: false, ui_restored: restored }, writeOut);
          return 0;
        }
        cfg.zh_enabled = true;
        cfg.save();
        try {
          const up = await findUpstream(false, opts);
          const wantSsh = cfg.ssh_enabled && (await sshOfficial(up, opts)) === false;
          const r = await ensureInjected(true, wantSsh, cfg.usage_enabled, false, opts);
          printJson(
            {
              ok: true,
              enabled: true,
              running: r.zh_ok > 0,
              message: r.zh_ok > 0 ? `已对 ${r.zh_ok} 个页面注入中文` : r.errors.join('; '),
            },
            writeOut,
          );
        } catch (err) {
          printJson({ ok: true, enabled: true, running: false, message: `${err.message}（Antigravity 打开后会自动生效）` }, writeOut);
        }
        return 0;
      });
    }

    case 'usage': {
      const cfg = GatewayConfig.load(opts);
      const action = argv.find(a => a === 'on' || a === 'off' || a === 'status') || 'status';
      if (action === 'on') {
        cfg.usage_enabled = true;
        cfg.save();
      } else if (action === 'off') {
        cfg.usage_enabled = false;
        cfg.save();
      }
      printJson({ ok: true, enabled: cfg.usage_enabled }, writeOut);
      return 0;
    }

    default:
      return runForeground(portArg, readFlag(argv, '--ssh-target'), opts);
  }
}

function isDirectEntryInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(CLI_FILE);
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectEntryInvocation()) {
  runCli(process.argv.slice(2))
    .then(code => {
      if (typeof code === 'number' && code !== 0) process.exit(code);
    })
    .catch(err => {
      process.stderr.write(`[gateway] 未捕获异常: ${err?.stack || err}\n`);
      process.exit(1);
    });
}
