// SSH 隧道：将远端开发机的 language_server 端口映射到本机 127.0.0.1。
//
// 从 Rust 内核 gateway/src/tunnel.rs 1:1 移植。
//
// 不可退化经验：
//   1. 必须扫远端端口（ss / netstat），同时顺带读 ~/.gemini/antigravity/daemon/ls_*.json 拿到 csrfToken。
//   2. 探测命令必须加 ControlMaster=no ControlPath=none，防止用户 ~/.ssh/config 的 ControlPersist
//      留下孙进程握住管道卡死。
//   3. 转发进程启用专用 ControlMaster（agyhub-%C）+ ServerAliveInterval=30 × 6（3 分钟容忍 AI 推理静默）
//      + Compression=no；每个候选端口使用新的本机随机端口并在失败时 ssh -O cancel。
//   4. 守护探测 alive() 超时至少 10 秒：跨境拉取 12MB main.js 时短超时会误判并切断复用连接导致白屏。
//   5. ControlPath 严格控制在 104 字节以内（长临时 HOME 时自动切到 /tmp 短路径）。

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { chmod700, homeDir, outputTimeout, tcpListening } from './gateway-sys.mjs';
import { isSafeCsrfToken, probeHttp } from './gateway-upstream.mjs';

const DISCOVERY_MARK = '---agyhub-discovery---';
const ALIVE_PROBE_TIMEOUT_MS = 10_000;
const START_PROBE_TIMEOUT_MS = 2_000;

let activeChildPid = 0;
let activeTarget = '';
let activeHome = null;

/**
 * 计算 ControlMaster 目录与 socket 路径。
 * Unix sun_path 上限 104 字节（`%C` 展开后占 40 字节），超限时自动回落到 /tmp 短目录。
 */
export function resolveControlPath(opts = {}) {
  const home = homeDir(opts.home);
  const preferredDir = join(home, '.ssh', 'cm');
  const preferredPath = join(preferredDir, 'agyhub-%C');
  // '%C' 展开后长度 40，替换后估算实际字节数，留足余量（<= 98）
  const expandedLen = Buffer.byteLength(preferredPath.replace('%C', '0'.repeat(40)), 'utf8');
  if (expandedLen <= 98) {
    return { dir: preferredDir, path: preferredPath };
  }
  const tag = createHash('sha1').update(home).digest('hex').slice(0, 8);
  const shortDir = join('/tmp', `agy-cm-${tag}`);
  return { dir: shortDir, path: join(shortDir, 'a-%C') };
}

/** 把 ssh 英文报错翻成用户可执行指引。 */
export function sshHint(stderr) {
  const s = String(stderr || '').toLowerCase();
  if (s.includes('permission denied')) {
    return '\n→ 需要密钥免密登录：在终端执行 ssh-copy-id <主机名>，确认 ssh <主机名> 不再要密码';
  }
  if (s.includes('host key verification failed')) {
    return '\n→ 先在终端手动 ssh 一次这台机器，输入 yes 接受主机指纹';
  }
  if (s.includes('could not resolve hostname')) {
    return '\n→ 主机名解析失败：检查 ~/.ssh/config 里的 HostName';
  }
  if (s.includes('no route to host')) {
    return '\n→ 连不上这台机器：检查网络 / VPN；局域网开发机还需在「系统设置 → 隐私与安全性 → 本地网络」允许访问';
  }
  if (s.includes('timed out')) {
    return '\n→ 连不上这台机器：检查网络 / VPN';
  }
  if (s.includes('connection refused')) {
    return '\n→ 对方没开 SSH 服务或端口不对';
  }
  return '';
}

/**
 * 解析多个拼接在一起的远端 discovery JSON 对象，返回 Map<httpPort, csrfToken>。
 * 支持多行缩进 JSON 拼接（cat ls_*.json 输出）。
 */
export function parseDiscovery(text) {
  const map = new Map();
  const src = String(text || '');
  let idx = 0;

  while (idx < src.length) {
    const start = src.indexOf('{', idx);
    if (start === -1) break;
    let depth = 0;
    let inStr = false;
    let escape = false;
    let end = -1;

    for (let i = start; i < src.length; i += 1) {
      const ch = src[i];
      if (inStr) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
    }
    if (end === -1) break;

    try {
      const obj = JSON.parse(src.slice(start, end + 1));
      const port = obj?.httpPort;
      const token = obj?.csrfToken;
      if (Number.isInteger(port) && port > 0 && port <= 65535 && isSafeCsrfToken(token)) {
        map.set(port, token);
      }
    } catch {}
    idx = end + 1;
  }

  return map;
}

/** 从远端 ss / netstat 输出里提取 language_server 监听的 127.0.0.1 端口列表。 */
export function parseRemoteListenPorts(text) {
  const ports = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.includes('language_server')) continue;
    const idx = line.indexOf('127.0.0.1:');
    if (idx === -1) continue;
    const m = line.slice(idx + '127.0.0.1:'.length).match(/^(\d+)/);
    if (!m) continue;
    const p = Number(m[1]);
    if (Number.isInteger(p) && p > 0 && p <= 65535) ports.add(p);
  }
  return [...ports].sort((a, b) => a - b);
}

/** 挑一个空闲的本地回环端口。 */
export function pickFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

/** 等待本地回环端口可连或超时。 */
export async function waitPort(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tcpListening(port, 300)) return true;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return false;
}

/** 关闭 AgyHub 专用 SSH 复用连接（连同挂在其上的端口转发）。 */
export async function shutdownMaster(target = activeTarget, opts = {}) {
  if (!target) return;
  const ctrl = resolveControlPath({ home: opts.home ?? activeHome });
  const runner = opts.outputTimeout || outputTimeout;
  await runner('ssh', ['-o', `ControlPath=${ctrl.path}`, '-O', 'exit', target], 5000);
}

/** 进程退出时的清理：停前台 ssh 子进程并关闭后台复用连接。 */
export async function cleanupTunnel(opts = {}) {
  const pid = activeChildPid;
  activeChildPid = 0;
  if (pid > 0) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  await shutdownMaster(activeTarget, opts);
}

export class RemoteTunnel {
  constructor(target, localPort = 0, opts = {}) {
    this.target = target;
    this.localPort = localPort;
    this.remotePort = 0;
    this.csrfToken = '';
    this.proc = null;
    this.opts = opts;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
  }

  async sshRun(command) {
    const runner = this.opts.outputTimeout || outputTimeout;
    const out = await runner(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10',
        // 绝不复用/创建复用连接，防止 ControlPersist 孙进程握住管道卡死
        '-o', 'ControlMaster=no',
        '-o', 'ControlPath=none',
        this.target,
        command,
      ],
      40_000,
    );
    if (!out) {
      throw new Error(`ssh ${this.target} 执行超时（40 秒）`);
    }
    if (!out.ok) {
      const raw = out.stderrText.trim();
      throw new Error(`ssh ${this.target} 失败：${raw}${sshHint(raw)}`);
    }
    return out.stdoutText;
  }

  async discoverRemotePorts() {
    const out = await this.sshRun(
      `ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null; echo '${DISCOVERY_MARK}'; ` +
      'for f in ~/.gemini/antigravity/daemon/ls_*.json; do [ -f "$f" ] && cat "$f"; echo; done',
    );
    const markIdx = out.indexOf(DISCOVERY_MARK);
    const ssPart = markIdx === -1 ? out : out.slice(0, markIdx);
    const discPart = markIdx === -1 ? '' : out.slice(markIdx + DISCOVERY_MARK.length);
    if (!ssPart.trim()) {
      throw new Error(`无法在 ${this.target} 上枚举监听端口（缺少 ss/netstat？）`);
    }
    const ports = parseRemoteListenPorts(ssPart);
    if (ports.length === 0) {
      throw new Error(
        `${this.target} 上没有 language_server 在跑。\n请先在桌面版连一次这台机器，让它自动部署服务器。`,
      );
    }
    return { ports, tokens: parseDiscovery(discPart) };
  }

  openForward(remotePort, localPort) {
    const ctrl = resolveControlPath(this.opts);
    mkdirSync(ctrl.dir, { recursive: true, mode: 0o700 });
    chmod700(ctrl.dir);

    const args = [
      '-N',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=6',
      '-o', 'TCPKeepAlive=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'ControlMaster=auto',
      '-o', `ControlPath=${ctrl.path}`,
      '-o', 'ControlPersist=600',
      '-o', 'Compression=no',
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      this.target,
    ];
    // stderr 必须继承而不是 piped，防止没人读时 64KB 缓冲写满导致 ssh 阻塞死锁
    const spawner = this.opts.spawn || spawn;
    return spawner('ssh', args, {
      stdio: ['ignore', 'ignore', 'inherit'],
      windowsHide: true,
    });
  }

  async cancelForward(localPort, remotePort) {
    const ctrl = resolveControlPath(this.opts);
    const runner = this.opts.outputTimeout || outputTimeout;
    await runner(
      'ssh',
      [
        '-o', `ControlPath=${ctrl.path}`,
        '-O', 'cancel',
        '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        this.target,
      ],
      5000,
    );
  }

  async start() {
    const { ports, tokens } = await this.discoverRemotePorts();
    this.log(`远端 ${this.target} 候选端口: [${ports.join(', ')}]`);

    this.stop();
    activeTarget = this.target;
    activeHome = this.opts.home ?? null;
    await shutdownMaster(this.target, this.opts);

    const probe = this.opts.probeHttp || probeHttp;
    const waitReady = this.opts.waitPort || waitPort;
    const tried = [];

    for (const rp of ports) {
      const local = await pickFreeLocalPort();
      let proc;
      try {
        proc = this.openForward(rp, local);
      } catch (err) {
        tried.push(`${rp}(${err.message})`);
        continue;
      }

      if (!(await waitReady(local, 8000))) {
        tried.push(`${rp}(隧道未就绪)`);
        try { proc.kill('SIGKILL'); } catch {}
        await this.cancelForward(local, rp);
        continue;
      }

      if (await probe(local, START_PROBE_TIMEOUT_MS)) {
        activeChildPid = proc.pid || 0;
        this.proc = proc;
        this.localPort = local;
        this.remotePort = rp;
        this.csrfToken = tokens.get(rp) || '';
        this.log(
          `隧道就绪 127.0.0.1:${local} → ${this.target}:${rp}（明文 HTTP，${this.csrfToken ? '已取到远端口令' : '未取到远端口令'}）`,
        );
        return;
      }

      tried.push(`${rp}(非 HTTP 上游)`);
      try { proc.kill('SIGKILL'); } catch {}
      await this.cancelForward(local, rp);
    }

    throw new Error(`无法建立到 ${this.target} 的隧道。已尝试: ${tried.join(', ')}`);
  }

  /** 端到端存活探测（10 秒长超时，防止跨境拉 12MB main.js 时误判）。 */
  async alive() {
    if (!this.proc || !this.localPort) return false;
    const probe = this.opts.probeHttp || probeHttp;
    return probe(this.localPort, ALIVE_PROBE_TIMEOUT_MS);
  }

  stop() {
    if (this.proc) {
      try { this.proc.kill('SIGTERM'); } catch {}
      this.proc = null;
    }
    activeChildPid = 0;
  }
}
