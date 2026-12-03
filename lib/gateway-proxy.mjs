// 上游（language_server）的 HTTP/1.1 透明客户端。
//
// 从 Rust 内核 gateway/src/proxy.rs 1:1 移植。
//
// 关键约束（实测结论，不可退化）：
//   1. 必须发 `Accept-Encoding: identity`：网关不解压响应，防止上游返回 gzip 后浏览器拿到乱码。
//   2. 必须发 `Connection: close` 且禁用连接复用（agent: false）：每个请求独立连接，
//      避免上游 keep-alive 状态污染，同时彻底绕开浏览器的 6 连接槽位限制。
//   3. 自动过滤 HTTP/2 伪头（:method/:path/:authority/:scheme）与逐跳头（host/connection/te 等）。

import http from 'node:http';

export const UPSTREAM_HOST = '127.0.0.1';

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  // h2 -> h1 转换时属于 HTTP/2 内部语义，转发给 HTTP/1.1 上游无意义
  'te',
  'trailer',
]);

/**
 * 过滤并构建发往上游 HTTP/1.1 的请求头。
 * @param {Array<[string, string]> | Record<string, string | string[] | undefined>} headers
 * @param {number} port
 * @param {Buffer} body
 */
export function buildUpstreamHeaders(headers, port, body = Buffer.alloc(0)) {
  const out = {
    Host: `${UPSTREAM_HOST}:${port}`,
  };

  const entries = Array.isArray(headers)
    ? headers
    : Object.entries(headers || {});

  for (const [rawKey, rawValue] of entries) {
    if (!rawKey || rawValue == null) continue;
    const lk = String(rawKey).toLowerCase();
    if (lk.startsWith(':') || HOP_BY_HOP_REQUEST_HEADERS.has(lk)) {
      continue;
    }
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue);
    if (Object.hasOwn(out, rawKey)) {
      out[rawKey] = `${out[rawKey]}, ${value}`;
    } else {
      out[rawKey] = value;
    }
  }

  out['Accept-Encoding'] = 'identity';
  if (body.length > 0) {
    out['Content-Length'] = String(body.length);
  }
  out.Connection = 'close';
  return out;
}

/**
 * 解析 Node http.IncomingMessage 的原始响应头为有序列表，保留重复头（如多个 Set-Cookie）。
 * @param {http.IncomingMessage} res
 */
export function parseResponseHead(res) {
  const rawHeaders = res.rawHeaders || [];
  const headers = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    headers.push([rawHeaders[i], rawHeaders[i + 1]]);
  }
  return {
    status: res.statusCode || 200,
    headers,
    get(name) {
      const target = String(name).toLowerCase();
      const hit = headers.find(([k]) => k.toLowerCase() === target);
      return hit ? hit[1] : null;
    },
    isChunked() {
      const te = this.get('transfer-encoding');
      return te ? te.toLowerCase().includes('chunked') : false;
    },
    contentLength() {
      const cl = this.get('content-length');
      if (cl == null) return null;
      const n = Number(cl.trim());
      return Number.isInteger(n) && n >= 0 ? n : null;
    },
    isHtml() {
      const ct = this.get('content-type');
      return ct ? ct.toLowerCase().includes('text/html') : false;
    },
  };
}

/**
 * 向上游发起一次 HTTP/1.1 请求，收到响应头即 resolve，返回 `{ head, stream, abort, readAll }`。
 * 调用方可以流式读取 `stream`（用于 gRPC-Web / SSE 长连接），也可以调用 `readAll()` 收集完整响应体（用于 HTML 注入）。
 */
export function openUpstreamRequest({
  port,
  method = 'GET',
  path = '/',
  headers = [],
  body = Buffer.alloc(0),
  host = UPSTREAM_HOST,
  connectTimeoutMs = 10000,
  signal,
} = {}) {
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
  const reqHeaders = buildUpstreamHeaders(headers, port, bodyBuf);

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      host,
      port,
      method,
      path,
      headers: reqHeaders,
      agent: false,
    });

    const onAbort = () => {
      req.destroy(new Error('上游请求已取消'));
    };

    const cleanupSignal = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const timer = connectTimeoutMs > 0
      ? setTimeout(() => {
        if (!settled) {
          req.destroy(new Error('连接上游超时'));
        }
      }, connectTimeoutMs)
      : null;
    timer?.unref?.();

    req.once('socket', socket => {
      socket.setNoDelay(true);
    });

    req.once('error', err => {
      if (timer) clearTimeout(timer);
      cleanupSignal();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (signal) {
      if (signal.aborted) {
        if (timer) clearTimeout(timer);
        settled = true;
        req.destroy();
        reject(new Error('上游请求已取消'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.once('response', res => {
      if (timer) clearTimeout(timer);
      settled = true;
      const head = parseResponseHead(res);

      // 响应流结束或出错后移除 abort 监听，避免泄漏
      res.once('close', cleanupSignal);
      res.once('end', cleanupSignal);

      resolve({
        head,
        stream: res,
        abort() {
          cleanupSignal();
          try { req.destroy(); } catch {}
          try { res.destroy(); } catch {}
        },
        readAll(maxBytes = 0) {
          return new Promise((resAll, rejAll) => {
            const chunks = [];
            let total = 0;
            res.on('data', chunk => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              total += buf.length;
              if (maxBytes > 0 && total > maxBytes) {
                res.destroy(new Error('上游响应体超出大小限制'));
                return;
              }
              chunks.push(buf);
            });
            res.once('end', () => resAll(Buffer.concat(chunks)));
            res.once('error', rejAll);
            res.once('aborted', () => rejAll(new Error('上游响应流被中断')));
          });
        },
      });
    });

    if (bodyBuf.length > 0) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

/** 简化版完整请求（用于内部探活 / 工具调用）。 */
export async function simpleGet(port, path = '/', opts = {}) {
  const conn = await openUpstreamRequest({ port, method: 'GET', path, ...opts });
  const body = await conn.readAll(opts.maxBytes || 0);
  return { head: conn.head, body };
}
