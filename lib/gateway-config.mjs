// 配置持久化：口令、端口、各服务的开关状态。
//
// 从 Rust 内核 gateway/src/config.rs 1:1 移植。
// 存储位置：~/.agyhub/config.json（权限 0600：里面有访问口令）。
//
// 约束：
//   - 缺省值必须一致（schema 升级时在 migrate 里处理老配置）。
//   - 端口临时冲突时只在本次启动使用备用端口，不回写配置：
//     手机上收藏的链接和装好的 PWA 都依赖端口和口令不变。
//   - 所有诊断提示写 stderr，绝不写 stdout（stdout 仅输出供上层解析的 JSON）。

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { atomicWriteFile } from './atomic-fs.mjs';
import {
  chmod700,
  dataDir as sysDataDir,
  homeDir as sysHomeDir,
  randomHex,
  tcpListening as sysTcpListening,
} from './gateway-sys.mjs';

export const SCHEMA = 2;
export const DEFAULT_WEB_PORT = 8898;
export const DEFAULT_SSH_WEB_PORT = 8897;

const U16_MAX = 65535;
const U32_MAX = 0xffffffff;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUintInRange(value, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

/**
 * 解析当前生效的 HOME 目录。
 * 测试中通过临时 HOME 或显式传参隔离真实 ~/.agyhub。
 */
export function resolveHomeDir(home) {
  return sysHomeDir(home);
}

/** 数据目录：~/.agyhub */
export function gatewayDataDir(opts = {}) {
  return sysDataDir(opts);
}

/** 配置文件路径：~/.agyhub/config.json */
export function gatewayConfigPath(opts = {}) {
  if (typeof opts.configPath === 'string' && opts.configPath.length > 0) {
    return opts.configPath;
  }
  return join(gatewayDataDir(opts), 'config.json');
}

function brokenBackupPath(filePath) {
  return `${filePath}.broken`;
}

function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  chmod700(dirPath);
}

/**
 * 校验并反序列化配置对象（对齐 Rust serde_json::from_str::<Config> 的严格语义）。
 * 任何已提供字段类型不合法都返回 null，触发损坏配置恢复流程。
 */
function parseStrictConfigObject(raw) {
  if (!isPlainObject(raw)) return null;

  const defaults = defaultConfigFields();
  // 老配置文件没有 schema 字段时视为 0，以便 migrate() 触发升级逻辑
  const result = { ...defaults, schema: 0 };

  if (Object.hasOwn(raw, 'web_port')) {
    if (!isUintInRange(raw.web_port, U16_MAX)) return null;
    result.web_port = raw.web_port;
  }
  if (Object.hasOwn(raw, 'token')) {
    if (typeof raw.token !== 'string') return null;
    result.token = raw.token;
  }
  if (Object.hasOwn(raw, 'web_enabled')) {
    if (typeof raw.web_enabled !== 'boolean') return null;
    result.web_enabled = raw.web_enabled;
  }
  if (Object.hasOwn(raw, 'ssh_enabled')) {
    if (typeof raw.ssh_enabled !== 'boolean') return null;
    result.ssh_enabled = raw.ssh_enabled;
  }
  if (Object.hasOwn(raw, 'ssh_web_enabled')) {
    if (typeof raw.ssh_web_enabled !== 'boolean') return null;
    result.ssh_web_enabled = raw.ssh_web_enabled;
  }
  if (Object.hasOwn(raw, 'ssh_web_port')) {
    if (!isUintInRange(raw.ssh_web_port, U16_MAX)) return null;
    result.ssh_web_port = raw.ssh_web_port;
  }
  if (Object.hasOwn(raw, 'ssh_target')) {
    if (typeof raw.ssh_target !== 'string') return null;
    result.ssh_target = raw.ssh_target;
  }
  if (Object.hasOwn(raw, 'zh_enabled')) {
    if (typeof raw.zh_enabled !== 'boolean') return null;
    result.zh_enabled = raw.zh_enabled;
  }
  if (Object.hasOwn(raw, 'usage_enabled')) {
    if (typeof raw.usage_enabled !== 'boolean') return null;
    result.usage_enabled = raw.usage_enabled;
  }
  if (Object.hasOwn(raw, 'schema')) {
    if (!isUintInRange(raw.schema, U32_MAX)) return null;
    result.schema = raw.schema;
  }

  return result;
}

function defaultConfigFields() {
  return {
    // 网页版端口
    web_port: DEFAULT_WEB_PORT,
    // ⚠️ 这里故意没有 ssh_port 字段：
    // 「启动 SSH」指的是通过 CDP 解锁桌面端入口，不监听端口。需要端口的只有 ssh_web。
    // 访问口令。空字符串表示「未设置」，首次写盘时生成
    token: '',
    // ---- 首次安装的默认状态 ----
    // 只默认开「本机网页版」—— 这是核心用途。
    // SSH 相关的两个默认关闭：
    //   · ssh_enabled 会注入并刷新 Antigravity 页面，刚装完不需要它
    //   · ssh_web_enabled 需要先配好 ~/.ssh/config，没配过的人用不了
    web_enabled: true,
    ssh_enabled: false,
    ssh_web_enabled: false,
    // SSH 网页版端口
    ssh_web_port: DEFAULT_SSH_WEB_PORT,
    // SSH 网页版连哪台开发机（~/.ssh/config 里的别名）
    ssh_target: '',
    // 是否启用中文语言包
    zh_enabled: false,
    // 网页版是否显示「上下文与用量」指示器（默认 true，只读无副作用）
    usage_enabled: true,
    // 配置格式版本（见 migrate）
    schema: SCHEMA,
  };
}

export class GatewayConfig {
  constructor(fields = {}, opts = {}) {
    const merged = { ...defaultConfigFields(), ...fields };
    this.web_port = merged.web_port;
    this.token = merged.token;
    this.web_enabled = merged.web_enabled;
    this.ssh_enabled = merged.ssh_enabled;
    this.ssh_web_enabled = merged.ssh_web_enabled;
    this.ssh_web_port = merged.ssh_web_port;
    this.ssh_target = merged.ssh_target;
    this.zh_enabled = merged.zh_enabled;
    this.usage_enabled = merged.usage_enabled;
    this.schema = merged.schema;
    this._opts = { ...opts };
  }

  static default(opts = {}) {
    return new GatewayConfig({}, opts);
  }

  static load(opts = {}) {
    const filePath = gatewayConfigPath(opts);
    let content;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch {
      return GatewayConfig.default(opts);
    }

    let parsedObj = null;
    let parseErrMsg = '';
    try {
      const json = JSON.parse(content);
      parsedObj = parseStrictConfigObject(json);
      if (!parsedObj) {
        parseErrMsg = '配置字段类型不符合规范';
      }
    } catch (err) {
      parseErrMsg = err?.message || String(err);
    }

    if (!parsedObj) {
      // ---- 配置文件损坏 ----
      // 以前静默回退默认值会导致口令丢失、手机收藏的链接与 PWA 全部 401。
      // 现在：备份坏文件（只备份一次），尽量把口令和端口捞回来，
      // 捞回有效口令时立即写回修好的配置，避免网关每秒重读时反复走进这里。
      const log = typeof opts.stderr === 'function'
        ? opts.stderr
        : msg => process.stderr.write(`${msg}\n`);
      log(`配置文件解析失败（${parseErrMsg}），已备份并使用默认值`);

      const bak = brokenBackupPath(filePath);
      if (!existsSync(bak)) {
        try {
          copyFileSync(filePath, bak);
        } catch {
          // 备份失败不阻塞恢复流程
        }
      }

      const recovered = GatewayConfig.default(opts);
      const token = salvageStr(content, 'token');
      if (token && token.length >= 8 && /^[0-9a-fA-F]+$/.test(token)) {
        recovered.token = token;
      }
      const webPort = salvageNum(content, 'web_port');
      if (webPort != null) {
        recovered.web_port = webPort;
      }
      const sshWebPort = salvageNum(content, 'ssh_web_port');
      if (sshWebPort != null) {
        recovered.ssh_web_port = sshWebPort;
      }
      const sshTarget = salvageStr(content, 'ssh_target');
      if (sshTarget != null) {
        recovered.ssh_target = sshTarget;
      }
      recovered.normalize();
      recovered.schema = SCHEMA;
      if (recovered.token.length > 0) {
        try {
          recovered._saveInner(opts);
        } catch {
          // 写回失败仍返回抢救出的内存配置
        }
      }
      return recovered;
    }

    const cfg = new GatewayConfig(parsedObj, opts);
    cfg.migrate();
    return cfg;
  }

  /**
   * 老配置升级。
   *
   * schema < 2（1.1.0 及以前）：ssh_enabled 不可信（1.0.0 默认写 true 但钩子未生效），
   * 直接沿用会导致升级后未经确认刷新 Antigravity 窗口，因此升级时置为 false。
   */
  migrate() {
    if (this.schema < 2) {
      this.ssh_enabled = false;
    }
    this.schema = SCHEMA;
    return this;
  }

  clone(opts = this._opts) {
    return new GatewayConfig(this.toJSON(), opts);
  }

  toJSON() {
    return {
      web_port: this.web_port,
      token: this.token,
      web_enabled: this.web_enabled,
      ssh_enabled: this.ssh_enabled,
      ssh_web_enabled: this.ssh_web_enabled,
      ssh_web_port: this.ssh_web_port,
      ssh_target: this.ssh_target,
      zh_enabled: this.zh_enabled,
      usage_enabled: this.usage_enabled,
      schema: this.schema,
    };
  }

  /**
   * 保存配置到磁盘。
   *
   * ⚠️ 保存前必须保证落盘的 token 非空：
   * status 子命令故意不落盘，但任何写盘路径绝不能把空 token 覆盖进文件，
   * 否则用户口令凭空消失。
   */
  save(opts) {
    const mergedOpts = opts ? { ...this._opts, ...opts } : this._opts;
    const copy = this.clone(mergedOpts);
    if (!copy.token) {
      copy.token = genToken();
    }
    copy._saveInner(mergedOpts);
  }

  _saveInner(opts = this._opts) {
    const filePath = gatewayConfigPath(opts);
    const parent = dirname(filePath);
    ensurePrivateDir(parent);
    const serialized = `${JSON.stringify(this.toJSON(), null, 2)}\n`;
    // 先写临时文件（0600，仅本人可读）再原子 rename，避免写半截损坏配置
    atomicWriteFile(filePath, serialized, {
      encoding: 'utf8',
      mode: 0o600,
      dirMode: 0o700,
    });
  }

  /** 某个服务配置里记录的端口（'web' | 'ssh_web'）。 */
  portOf(kind) {
    if (kind === 'web') return this.web_port;
    if (kind === 'ssh_web') return this.ssh_web_port;
    throw new Error(`未知的服务类型: ${String(kind)}`);
  }

  /** 校正端口：确保两个服务端口不同、且不为 0。 */
  normalize() {
    let changed = false;

    if (this.web_port === 0) {
      this.web_port = DEFAULT_WEB_PORT;
      changed = true;
    }
    if (this.ssh_web_port === 0 || this.ssh_web_port === this.web_port) {
      // 只保证端口互不相同，不检查系统占用：
      // 端口到底能不能用，留给启动那一刻判断。
      let p = DEFAULT_SSH_WEB_PORT;
      while (p === this.web_port && p < U16_MAX) {
        p += 1;
      }
      this.ssh_web_port = p;
      changed = true;
    }

    return changed;
  }

  /**
   * 取口令；没有就生成一个并落盘。
   * 必须持久化，否则 PWA 装到桌面后口令变化会直接 401。
   */
  ensureToken(opts) {
    if (!this.token) {
      this.token = genToken();
      try {
        this.save(opts);
      } catch {
        // 与 Rust 版一致：忽略落盘 I/O 异常并返回内存中的口令
      }
    }
    return this.token;
  }

  /**
   * 换一个新口令并立即落盘。
   * 运行中的网关每秒会重读配置里的口令，换完无需重启服务。
   */
  rotateToken(opts) {
    this.token = genToken();
    try {
      this.save(opts);
    } catch {
      // 与 Rust 版一致
    }
    return this.token;
  }
}

/** 损坏的配置文本里 `"key":` 后面的内容（文件被截断时 JSON 解析会整体失败）。 */
function salvageAfter(source, key) {
  const pattern = `"${key}"`;
  const idx = source.indexOf(pattern);
  if (idx === -1) return null;
  const afterKey = source.slice(idx + pattern.length).trimStart();
  if (!afterKey.startsWith(':')) return null;
  return afterKey.slice(1).trimStart();
}

/** 找回字符串字段。必须完整（有结尾引号）：截断到一半的值不能用。 */
export function salvageStr(source, key) {
  const rest = salvageAfter(source, key);
  if (!rest || !rest.startsWith('"')) return null;
  const inner = rest.slice(1);
  const end = inner.indexOf('"');
  if (end === -1) return null;
  const value = inner.slice(0, end);
  if (value.includes('\\') || value.length === 0) return null;
  return value;
}

/** 找回数字字段。必须完整（后面跟着 , 或 } 或空白后的 , / }）。 */
export function salvageNum(source, key) {
  const rest = salvageAfter(source, key);
  if (!rest) return null;
  let i = 0;
  while (i < rest.length && rest.charCodeAt(i) >= 48 && rest.charCodeAt(i) <= 57) {
    i += 1;
  }
  if (i === 0) return null;
  const digits = rest.slice(0, i);
  const after = rest.slice(i).trimStart();
  if (!(after.startsWith(',') || after.startsWith('}'))) return null;
  const n = Number(digits);
  if (!Number.isInteger(n) || n < 1024 || n > U16_MAX) return null;
  return n;
}

/**
 * 生成 16 位十六进制口令（64 bit 系统 CSPRNG 随机数）。
 * 口令是局域网唯一门槛，严禁使用时间戳或 Math.random。
 */
export function genToken() {
  return randomHex(8);
}

/** 本机回环 127.0.0.1 上这个端口有没有程序在监听。 */
export function tcpListening(port, timeoutMs = 300) {
  return sysTcpListening(port, timeoutMs);
}

function canBindAllInterfaces(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    server.once('error', () => finish(false));
    server.listen({ host: '0.0.0.0', port, exclusive: true }, () => {
      server.close(() => finish(true));
    });
  });
}

/**
 * 端口是否空闲。
 *
 * 两步都要过：
 *   1. 能绑 0.0.0.0（网关要监听所有网卡）
 *   2. 127.0.0.1 上没人在听 —— macOS 上别的程序只绑了 127.0.0.1:port 时，
 *      带 SO_REUSEADDR 的 0.0.0.0 绑定仍可能成功，但本机访问会被那个程序截走。
 */
export async function isPortFree(port) {
  if (!Number.isInteger(port) || port <= 0 || port > U16_MAX) {
    return false;
  }
  if (!(await canBindAllInterfaces(port))) {
    return false;
  }
  return !(await tcpListening(port));
}

/**
 * 智能选端口：优先用期望端口，被占了就往后找（最多 100 个），并避开 avoid。
 */
export async function pickPort(preferred, avoid = 0, opts = {}) {
  const checkFree = typeof opts.checkPortFree === 'function' ? opts.checkPortFree : isPortFree;
  const base = preferred === 0 ? DEFAULT_WEB_PORT : preferred;
  for (let offset = 0; offset <= 100; offset += 1) {
    const p = base + offset;
    if (p > U16_MAX) break;
    if (p !== avoid && (await checkFree(p))) {
      return p;
    }
  }
  return preferred;
}
