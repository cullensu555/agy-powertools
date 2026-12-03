// Powertools 手机资源边界：只交付固定 bundle，不代理任意文件/命令。
//
// 从 Rust 内核 gateway/src/powertools.rs 1:1 移植。
//
// 安全约束：
//   1. `web` 与 `ssh_web` 对应两份独立 bundle（powertools-web.js / powertools-ssh_web.js），
//      当前 scope 缺失时绝不回退到另一份资源。
//   2. 拒绝目录或目标文件符号链接（防止路径穿越），拒绝非普通文件，强制 0 < size <= 4 MiB。
//   3. 安装目录由本机代码路径固定定位，绝不接受请求路径或客户端参数覆盖。

import { constants as fsConstants, lstatSync, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { remotePort } from './gateway-upstream.mjs';

export const BUNDLE_ROUTE = '/__agy/powertools.js';
export const BUNDLE_CONTENT_TYPE = 'application/javascript; charset=utf-8';
export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
// 仓库根目录下的 gateway/ 目录，与旧版 Rust `gateway/bin/agyhub` 上两级后的 `gateway/web/` 完全一致
const DEFAULT_GATEWAY_ROOT = resolve(MODULE_DIR, '..', 'gateway');

/**
 * 计算固定 bundle 路径。
 * 兼容两种定位方式：
 *   - 显式传入 `gatewayRoot`（例如 `/install/gateway`）
 *   - 默认定位到本仓库的 `gateway/web/powertools-<scope>.js`
 */
export function bundlePath(sshWeb, opts = {}) {
  const root =
    typeof opts.gatewayRoot === 'string' && opts.gatewayRoot.length > 0
      ? opts.gatewayRoot
      : DEFAULT_GATEWAY_ROOT;
  return join(root, sshWeb ? 'web/powertools-ssh_web.js' : 'web/powertools-web.js');
}

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * 以防符号链接、防 FIFO 阻塞的方式安全打开 bundle 文件句柄。
 * 目录或文件不存在返回 null；安全校验失败或超限抛出 Error。
 */
function openBundleFd(filePath) {
  const webDir = dirname(filePath);
  let dirStat;
  try {
    dirStat = lstatSync(webDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw makeError('EACCES', '资源目录必须是本地目录');
  }

  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW;
  if (typeof fsConstants.O_NONBLOCK === 'number') flags |= fsConstants.O_NONBLOCK;

  let fd;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw makeError('EACCES', '资源必须是普通文件');
    }
    if (st.size === 0 || st.size > MAX_BUNDLE_BYTES) {
      throw makeError('EINVAL', '资源为空或超出大小限制');
    }
    return fd;
  } catch (err) {
    try { closeSync(fd); } catch {}
    throw err;
  }
}

/**
 * 读取指定路径的 bundle（最多读 MAX_BUNDLE_BYTES + 1 字节，防读取期间文件被撑大）。
 * 文件不存在返回 null；违规或超限抛错。
 */
export function readBundle(filePath) {
  const fd = openBundleFd(filePath);
  if (fd == null) return null;
  try {
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (total <= MAX_BUNDLE_BYTES) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, MAX_BUNDLE_BYTES + 1 - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    if (total === 0 || total > MAX_BUNDLE_BYTES) {
      throw makeError('EINVAL', '资源为空或超出大小限制');
    }
    return Buffer.concat(chunks, total);
  } finally {
    try { closeSync(fd); } catch {}
  }
}

/** 仅供 server 在口令校验通过后调用；没有任意路径参数。 */
export async function loadBundle(opts = {}) {
  const sshWeb = typeof opts.sshWeb === 'boolean' ? opts.sshWeb : remotePort() != null;
  return readBundle(bundlePath(sshWeb, opts));
}

/** 缺失、不安全或超限时返回 false，保持旧页面不中断。 */
export async function bundleAvailable(opts = {}) {
  try {
    const sshWeb = typeof opts.sshWeb === 'boolean' ? opts.sshWeb : remotePort() != null;
    const fd = openBundleFd(bundlePath(sshWeb, opts));
    if (fd == null) return false;
    try { closeSync(fd); } catch {}
    return true;
  } catch {
    return false;
  }
}
