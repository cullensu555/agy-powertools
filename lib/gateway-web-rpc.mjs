// 已鉴权 Web RPC 的固定本机 UDS 转发；配置和内部凭据绝不接受客户端覆盖。
//
// 从 Rust 内核 gateway/src/web_rpc.rs 1:1 移植。
//
// 安全与超时契约：
//   - scope 必须由网关启动模式决定（'web' | 'ssh_web'），不信任请求头或请求体；
//   - 严格校验 `origin === https://${authority}`、禁止 authority 含 `@` 或非可打印 ASCII；
//   - 请求体上限 8 KiB，响应体上限 1 MiB；`web` 超时 10s、`ssh_web` 超时 45s；
//   - 配置文件 `~/.gemini/antigravity/plugin_data/agy-powertools/web-host.json`
//     逐层拒绝符号链接（HOME 先 canonicalize 兼容 macOS /var -> /private/var），
//     并校验 uid、0600 权限、<=4096 字节、64 位 hex key 及合法 socketPath。

import { constants as fsConstants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import http from 'node:http';
import { isAbsolute, join, sep } from 'node:path';
import { homeDir } from './gateway-sys.mjs';

export const MAX_REQUEST_BODY = 32768;
export const MAX_RESPONSE_BODY = 1024 * 1024;
const MAX_CONFIG_BYTES = 4096;
const WEB_TIMEOUT_MS = 30_000;
const SSH_TIMEOUT_MS = 45_000;

export const WebRpcErrorCode = Object.freeze({
  InvalidRequest: 'InvalidRequest',
  RequestTooLarge: 'RequestTooLarge',
  Unavailable: 'Unavailable',
  InvalidConfig: 'InvalidConfig',
  Timeout: 'Timeout',
  InvalidResponse: 'InvalidResponse',
  ResponseTooLarge: 'ResponseTooLarge',
});

const ERROR_MESSAGES = Object.freeze({
  InvalidRequest: '无效的 Web RPC 请求',
  RequestTooLarge: 'Web RPC 请求超限',
  Unavailable: 'Web RPC 内部服务不可用',
  InvalidConfig: 'Web RPC 内部配置无效',
  Timeout: 'Web RPC 内部服务超时',
  InvalidResponse: 'Web RPC 内部响应无效',
  ResponseTooLarge: 'Web RPC 内部响应超限',
});

export class WebRpcError extends Error {
  constructor(code) {
    super(ERROR_MESSAGES[code] || 'Web RPC 错误');
    this.name = 'WebRpcError';
    this.rpcCode = code;
  }
}

export function timeoutForScope(scope) {
  return scope === 'ssh_web' ? SSH_TIMEOUT_MS : WEB_TIMEOUT_MS;
}

/** 校验 authority 合法性（匹配 RFC 3986 host[:port]，不含 userinfo `@` 或控制字符）。 */
function isValidAuthority(authority) {
  if (typeof authority !== 'string' || authority.length === 0 || authority.length > 512) {
    return false;
  }
  for (let i = 0; i < authority.length; i += 1) {
    const code = authority.charCodeAt(i);
    // 仅允许可见 ASCII（0x21..0x7e）且禁止 '@'
    if (code < 0x21 || code > 0x7e || code === 0x40) return false;
  }
  try {
    const parsed = new URL(`https://${authority}`);
    return Boolean(parsed.hostname) && parsed.pathname === '/' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function validateWebRpcRequest(origin, authority, scope, body) {
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
  if (bodyBuf.length > MAX_REQUEST_BODY) {
    throw new WebRpcError(WebRpcErrorCode.RequestTooLarge);
  }
  if (
    (scope !== 'web' && scope !== 'ssh_web') ||
    !isValidAuthority(authority) ||
    origin !== `https://${authority}`
  ) {
    throw new WebRpcError(WebRpcErrorCode.InvalidRequest);
  }
  return bodyBuf;
}

/**
 * 在已规范化的根前缀下，逐层检查相对路径的每一段都非符号链接，
 * 然后以 O_NOFOLLOW + O_NONBLOCK 打开配置文件并校验权限、属主与结构。
 */
export function readWebHostConfig(baseDir, relParts) {
  let cursor = baseDir;
  for (let i = 0; i < relParts.length - 1; i += 1) {
    cursor = join(cursor, relParts[i]);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new WebRpcError(WebRpcErrorCode.Unavailable);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
    }
  }

  const filePath = join(cursor, relParts[relParts.length - 1]);
  let fileLstat;
  try {
    fileLstat = lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw new WebRpcError(WebRpcErrorCode.Unavailable);
    throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
  }
  if (fileLstat.isSymbolicLink()) {
    throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
  }

  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW;
  if (typeof fsConstants.O_NONBLOCK === 'number') flags |= fsConstants.O_NONBLOCK;

  let fd;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ENOENT') throw new WebRpcError(WebRpcErrorCode.Unavailable);
    throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
  }

  let data;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) {
      throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
    }
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
      }
      if ((st.mode & 0o7777) !== 0o600) {
        throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
      }
    }

    const buf = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    while (offset <= MAX_CONFIG_BYTES) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > MAX_CONFIG_BYTES) {
      throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
    }
    data = buf.subarray(0, offset);
  } finally {
    try { closeSync(fd); } catch {}
  }

  let parsed;
  try {
    parsed = JSON.parse(data.toString('utf8'));
  } catch {
    throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
  }

  const socketPath = parsed?.socketPath;
  const key = parsed?.key;
  if (typeof socketPath !== 'string' || typeof key !== 'string') {
    throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
  }

  const isWinPipe = process.platform === 'win32' && socketPath.startsWith('\\\\.\\pipe\\');
  const validPath = isWinPipe || (
    isAbsolute(socketPath) &&
    Buffer.byteLength(socketPath, 'utf8') < 104 &&
    !socketPath.split(/[\\/]/).some(part => part === '..' || part === '.')
  );
  const hasControl = /[\x00-\x1f\x7f]/.test(socketPath);
  if (!validPath || hasControl || key.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(key)) {
    throw new WebRpcError(WebRpcErrorCode.InvalidConfig);
  }

  return { socketPath, key };
}

function loadDefaultHostConfig(opts = {}) {
  const rawHome = homeDir(opts.home);
  let canonicalHome;
  try {
    canonicalHome = realpathSync(rawHome);
  } catch {
    throw new WebRpcError(WebRpcErrorCode.Unavailable);
  }
  return readWebHostConfig(canonicalHome, [
    '.gemini',
    'antigravity',
    'plugin_data',
    'agy-powertools',
    'web-host.json',
  ]);
}

function exchangeOverUds(config, origin, authority, scope, bodyBuf, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const finishOk = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = http.request({
      socketPath: config.socketPath,
      path: '/__agy/powertools/rpc',
      method: 'POST',
      headers: {
        Host: 'localhost',
        Connection: 'close',
        'x-agy-internal-key': config.key,
        'x-agy-internal-scope': scope,
        origin,
        'x-agy-internal-authority': authority,
        'x-agy-powertools': 'web',
        'content-type': 'application/json',
        'Content-Length': String(bodyBuf.length),
      },
    });

    const timer = setTimeout(() => {
      req.destroy();
      finishErr(new WebRpcError(WebRpcErrorCode.Timeout));
    }, timeoutMs);
    timer.unref?.();

    req.once('error', () => {
      finishErr(new WebRpcError(WebRpcErrorCode.Unavailable));
    });

    req.once('response', res => {
      const status = res.statusCode || 0;
      if (status < 200 || status > 599) {
        res.destroy();
        finishErr(new WebRpcError(WebRpcErrorCode.InvalidResponse));
        return;
      }

      const contentLength = res.headers['content-length'];
      if (contentLength != null) {
        const len = Number(contentLength);
        if (!Number.isInteger(len) || len < 0) {
          res.destroy();
          finishErr(new WebRpcError(WebRpcErrorCode.InvalidResponse));
          return;
        }
        if (len > MAX_RESPONSE_BODY) {
          res.destroy();
          finishErr(new WebRpcError(WebRpcErrorCode.ResponseTooLarge));
          return;
        }
      }

      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_RESPONSE_BODY) {
          res.destroy();
          finishErr(new WebRpcError(WebRpcErrorCode.ResponseTooLarge));
          return;
        }
        chunks.push(buf);
      });
      res.once('end', () => {
        finishOk({ status, body: Buffer.concat(chunks, total) });
      });
      res.once('error', () => {
        finishErr(new WebRpcError(WebRpcErrorCode.InvalidResponse));
      });
      res.once('aborted', () => {
        finishErr(new WebRpcError(WebRpcErrorCode.InvalidResponse));
      });
    });

    req.end(bodyBuf);
  });
}

/**
 * 转发已鉴权的 Web RPC 到本机私有 UDS 宿主。
 * @returns {Promise<{ status: number, body: Buffer }>}
 */
export async function forwardWebRpc(origin, authority, scope, body, opts = {}) {
  const bodyBuf = validateWebRpcRequest(origin, authority, scope, body);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : timeoutForScope(scope);
  const config = opts.hostConfig || loadDefaultHostConfig(opts);
  return exchangeOverUds(config, origin, authority, scope, bodyBuf, timeoutMs);
}
