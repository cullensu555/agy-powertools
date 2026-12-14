// HTTPS + HTTP/2 网关服务器（浏览器侧唯一入口，上游侧走透明 HTTP/1.1）。
//
// 从 Rust 内核 gateway/src/server.rs 1:1 移植。
//
// 不可退化清单：
//   1. 必须 HTTPS + HTTP/2（启用 RFC 8441 enableConnectProtocol），解决前端 6 条永不结束订阅占死 HTTP/1.1 槽位问题。
//   2. 写入流严格做背压流控（write 返回 false 等 drain，流关闭立即报错退出）。
//   3. 监听浏览器侧 close/aborted/error 立即中止上游 socket，防止刷新泄漏连接。
//   4. 底层 TCP KeepAlive + HTTP/2 应用层 PING 心跳（20s 间隔、15s 超时、连败 3 次销毁会话）。
//   5. TokenSource 每秒重读 config.json，换口令无需重启立刻生效；WebSocket 同样校验口令。
//   6. WebSocket 握手响应 \r\n\r\n 之后紧跟的首批 tail 字节必须原样先发，关闭时 5s 宽限防悬挂。

import { randomBytes } from 'node:crypto';
import http2 from 'node:http2';
import net from 'node:net';
import { BUNDLE_CONTENT_TYPE, BUNDLE_ROUTE, bundleAvailable, loadBundle } from './gateway-assets.mjs';
import { createDynamicTlsContext, localIps } from './gateway-cert.mjs';
import { GatewayConfig } from './gateway-config.mjs';
import { builtinAsset, detectStatus, guideHtml, patchHtml } from './gateway-inject.mjs';
import { UPSTREAM_HOST, openUpstreamRequest } from './gateway-proxy.mjs';
import { findUpstream, invalidate as invalidateUpstream, remotePort } from './gateway-upstream.mjs';
import { MAX_REQUEST_BODY, forwardWebRpc } from './gateway-web-rpc.mjs';

const AUTH_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要口令 · Antigravity Hub</title>
<style>
  html,body{height:100%;margin:0}
  body{display:flex;align-items:center;justify-content:center;
       font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
       background:#f5f5f7;color:#1d1d1f}
  .box{max-width:420px;padding:32px 28px;background:#fff;border-radius:16px;
       box-shadow:0 4px 24px rgba(0,0,0,.08);text-align:center}
  h1{font-size:19px;margin:0 0 12px}
  p{font-size:14px;color:#6e6e73;margin:0 0 8px}
  code{background:#f5f5f7;padding:2px 6px;border-radius:5px;font-size:13px}
  .hint{margin-top:16px;font-size:13px;color:#86868b}
</style></head><body>
<div class="box">
  <h1>需要口令才能进入</h1>
  <p>请使用电脑上给出的链接打开，链接里带有 <code>?t=</code> 口令。</p>
  <p>以前能打开、现在打不开？口令可能刚被更换过。</p>
  <p class="hint">在电脑端「网页访问」设置中重新复制链接或扫描二维码即可。</p>
</div></body></html>
`;

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'content-length',
  'content-encoding',
]);

/**
 * 口令源：每秒重读 config.json（或使用固定口令），换口令立即生效无需重启网关。
 */
export class TokenSource {
  constructor(fixedToken, initialToken = '', opts = {}) {
    this.fixed = typeof fixedToken === 'string' && fixedToken.length > 0 ? fixedToken : null;
    this.cached = initialToken || '';
    this.lastReadMs = Date.now();
    this.opts = opts;
  }

  get() {
    if (this.fixed != null) return this.fixed;
    const now = Date.now();
    if (now - this.lastReadMs >= 1000) {
      try {
        const latest = GatewayConfig.load(this.opts).token;
        if (latest) this.cached = latest;
      } catch {}
      this.lastReadMs = now;
    }
    return this.cached;
  }
}

/** 校验请求是否通过访问口令（agygate Cookie 或 ?t=<token>）。 */
export function tokenOk(headers, reqPath, token) {
  if (!token) return true;
  if (headers) {
    const cookieVal = Array.isArray(headers)
      ? headers.filter(([k]) => k.toLowerCase() === 'cookie').map(([, v]) => v).join('; ')
      : String(headers.cookie || '');
    if (cookieVal) {
      for (const part of cookieVal.split(';')) {
        const trimmed = part.trim();
        if (trimmed.startsWith('agygate=') && trimmed.slice('agygate='.length) === token) {
          return true;
        }
      }
    }
  }
  const qIdx = String(reqPath || '').indexOf('?');
  if (qIdx !== -1) {
    const query = reqPath.slice(qIdx + 1);
    for (const part of query.split('&')) {
      if (part.startsWith('t=') && part.slice(2) === token) {
        return true;
      }
    }
  }
  return false;
}

/** 挑选并规范化发往浏览器的响应头（过滤逐跳头/content-length/content-encoding）。 */
export function buildForwardResponseHeaders(head, forHtml) {
  const out = {};
  for (const [rawKey, val] of head.headers || []) {
    const lk = rawKey.toLowerCase();
    if (lk.startsWith(':') || HOP_BY_HOP_RESPONSE_HEADERS.has(lk)) continue;
    const finalVal = forHtml && lk === 'cache-control' ? 'no-store' : val;
    if (Object.hasOwn(out, lk)) {
      out[lk] = Array.isArray(out[lk]) ? [...out[lk], finalVal] : [out[lk], finalVal];
    } else {
      out[lk] = finalVal;
    }
  }
  return out;
}

/**
 * 带背压流控地向 HTTP/2 流写入数据：
 * stream.write 返回 false 时挂起等待 drain；流已被对端 RST/关闭则立刻抛错，
 * 让调用方马上释放上游连接，防止 fd 泄漏。
 */
export function writeWithBackpressure(stream, chunk) {
  if (!chunk || chunk.length === 0) return Promise.resolve();
  if (stream.destroyed || stream.closed || stream.writableEnded) {
    return Promise.reject(new Error('h2 stream closed by peer'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stream.removeListener('drain', onDrain);
      stream.removeListener('close', onClosed);
      stream.removeListener('aborted', onClosed);
      stream.removeListener('error', onError);
    };
    const onDrain = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onClosed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('h2 stream closed by peer'));
    };
    const onError = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    try {
      const ok = stream.write(chunk);
      if (ok) {
        settled = true;
        resolve();
        return;
      }
    } catch (err) {
      settled = true;
      reject(err);
      return;
    }

    stream.once('drain', onDrain);
    stream.once('close', onClosed);
    stream.once('aborted', onClosed);
    stream.once('error', onError);
  });
}

function readStreamBody(stream, { maxBytes = 0, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(data);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(new Error('读取请求体超时'));
      }, timeoutMs);
      timer.unref?.();
    }

    stream.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (maxBytes > 0 && total > maxBytes) {
        finish(new Error('请求体超出上限'));
        return;
      }
      chunks.push(buf);
    });
    stream.once('end', () => finish(null, Buffer.concat(chunks, total)));
    stream.once('error', err => finish(err));
    stream.once('aborted', () => finish(new Error('请求流已中止')));
  });
}

function safeRespond(stream, headers, body = null, endStream = true) {
  if (stream.destroyed || stream.closed) return Promise.resolve();
  try {
    stream.respond(headers, { endStream: endStream && (!body || body.length === 0) });
  } catch {
    return Promise.resolve();
  }
  if (!body || body.length === 0) {
    if (endStream && !stream.writableEnded) {
      try { stream.end(); } catch {}
    }
    return Promise.resolve();
  }
  return writeWithBackpressure(stream, body).then(() => {
    if (endStream && !stream.writableEnded && !stream.destroyed) {
      try { stream.end(); } catch {}
    }
  }).catch(() => {});
}

function displayLanIp() {
  return localIps().find(ip => ip !== '127.0.0.1') || '本机';
}

function normalizeHeaderEntries(h2Headers) {
  const entries = [];
  for (const [k, v] of Object.entries(h2Headers || {})) {
    if (k.startsWith(':') || v == null) continue;
    if (Array.isArray(v)) {
      for (const item of v) entries.push([k, String(item)]);
    } else {
      entries.push([k, String(v)]);
    }
  }
  return entries;
}

/**
 * 向上游发起请求；失败时立即使端口缓存失效并重新发现一次（兼容 Antigravity 重启换端口）。
 */
async function connectUpstream(ctx, { method, path, headers, body, signal }) {
  const discover = ctx.findUpstream || (force => findUpstream(force, ctx));
  const openReq = ctx.openUpstreamRequest || openUpstreamRequest;

  const port1 = await discover(false);
  if (!port1) return null;
  try {
    const conn = await openReq({ port: port1, method, path, headers, body, signal });
    return { conn, port: port1 };
  } catch {
    if (signal?.aborted) return null;
    if (!ctx.findUpstream) invalidateUpstream();
    const port2 = await discover(true);
    if (!port2) return null;
    try {
      const conn = await openReq({ port: port2, method, path, headers, body, signal });
      return { conn, port: port2 };
    } catch {
      return null;
    }
  }
}

/** 裸 TCP 握手到上游 WebSocket，返回 `{ socket, tail }`（tail 是跟随 101 响应的首批实时字节）。 */
async function connectUpstreamWs(ctx, path, headerEntries) {
  const discover = ctx.findUpstream || (force => findUpstream(force, ctx));

  const tryConnect = port => new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: UPSTREAM_HOST, port });
    sock.setNoDelay(true);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('连接上游 WS 超时'));
    }, 10_000);
    timer.unref?.();
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve({ sock, port });
    });
    sock.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });

  let conn;
  const port1 = await discover(false);
  if (!port1) return null;
  try {
    conn = await tryConnect(port1);
  } catch {
    if (!ctx.findUpstream) invalidateUpstream();
    const port2 = await discover(true);
    if (!port2) return null;
    try {
      conn = await tryConnect(port2);
    } catch {
      return null;
    }
  }

  const { sock, port } = conn;
  const existingKey = headerEntries.find(([k]) => k.toLowerCase() === 'sec-websocket-key')?.[1];
  const wsKey = existingKey || randomBytes(16).toString('base64');

  const skip = new Set([
    'host', 'connection', 'upgrade', 'sec-websocket-version',
    'sec-websocket-key', 'content-length', 'accept-encoding',
  ]);
  let reqHead =
    `GET ${path} HTTP/1.1\r\n` +
    `Host: ${UPSTREAM_HOST}:${port}\r\n` +
    'Connection: Upgrade\r\n' +
    'Upgrade: websocket\r\n' +
    'Sec-WebSocket-Version: 13\r\n' +
    `Sec-WebSocket-Key: ${wsKey}\r\n`;
  for (const [k, v] of headerEntries) {
    const lk = k.toLowerCase();
    if (lk.startsWith(':') || skip.has(lk)) continue;
    reqHead += `${k}: ${v}\r\n`;
  }
  reqHead += '\r\n';

  return new Promise(resolve => {
    let raw = Buffer.alloc(0);
    let done = false;
    const finish = val => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('end', onEnd);
      sock.removeListener('error', onErr);
      if (!val) {
        try { sock.destroy(); } catch {}
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), 15_000);
    timer.unref?.();

    const onEnd = () => finish(null);
    const onErr = () => finish(null);
    const onData = chunk => {
      raw = Buffer.concat([raw, chunk]);
      const sep = raw.indexOf('\r\n\r\n');
      if (sep !== -1) {
        const headTxt = raw.subarray(0, sep).toString('utf8');
        const firstLine = headTxt.split('\r\n')[0] || '';
        if (!firstLine.includes(' 101 ')) {
          finish(null);
          return;
        }
        // ⚠️ 保留 101 响应头之后紧跟的首批数据，先于后续流原样转发给浏览器
        const tail = Buffer.from(raw.subarray(sep + 4));
        finish({ sock, tail });
        return;
      }
      if (raw.length > 64 * 1024) finish(null);
    };

    sock.on('data', onData);
    sock.once('end', onEnd);
    sock.once('error', onErr);
    sock.write(reqHead);
  });
}

/** RFC 8441 HTTP/2 Extended CONNECT WebSocket 透明隧道。 */
async function handleH2WsTunnel(stream, h2Headers, ctx) {
  const path = String(h2Headers[':path'] || '/');
  const headerEntries = normalizeHeaderEntries(h2Headers);
  const token = ctx.token.get();

  if (!tokenOk(headerEntries, path, token)) {
    await safeRespond(stream, { ':status': 401 });
    return;
  }

  const upstream = await connectUpstreamWs(ctx, path, headerEntries);
  if (!upstream) {
    await safeRespond(stream, { ':status': 502 });
    return;
  }

  const { sock, tail } = upstream;
  try {
    stream.respond({ ':status': 200 }, { endStream: false });
  } catch {
    sock.destroy();
    return;
  }

  // 上游 -> 浏览器（先送 tail，再带背压逐块推送）
  const toBrowser = (async () => {
    try {
      if (tail.length > 0) {
        await writeWithBackpressure(stream, tail);
      }
      for await (const chunk of sock) {
        await writeWithBackpressure(stream, chunk);
      }
      if (!stream.destroyed && !stream.writableEnded) {
        stream.end();
      }
    } catch {
      try { sock.destroy(); } catch {}
    }
  })();

  // 浏览器 -> 上游
  const fromBrowser = new Promise(resolve => {
    const onClose = () => {
      try { sock.end(); } catch {}
      resolve();
    };
    stream.on('data', chunk => {
      if (!sock.destroyed) {
        const ok = sock.write(chunk);
        if (!ok) {
          stream.pause();
          sock.once('drain', () => {
            if (!stream.destroyed) stream.resume();
          });
        }
      }
    });
    stream.once('end', onClose);
    stream.once('close', onClose);
    stream.once('aborted', onClose);
    stream.once('error', onClose);
  });

  await fromBrowser;

  // 浏览器已关闭：给上游最多 5 秒收尾，超时强杀 socket 防止泄漏
  let graceTimer;
  await Promise.race([
    toBrowser,
    new Promise(resolve => {
      graceTimer = setTimeout(() => {
        try { sock.destroy(); } catch {}
        resolve();
      }, 5000);
      graceTimer.unref?.();
    }),
  ]);
  clearTimeout(graceTimer);
}

/** 处理单条 HTTP/2 stream（兼容 allowHTTP1 场景的独立分发）。 */
async function handleH2Stream(stream, h2Headers, ctx) {
  const method = String(h2Headers[':method'] || 'GET').toUpperCase();
  const protocol = String(h2Headers[':protocol'] || '').toLowerCase();

  if (method === 'CONNECT' && protocol === 'websocket') {
    await handleH2WsTunnel(stream, h2Headers, ctx);
    return;
  }

  const path = String(h2Headers[':path'] || '/');
  const qIdx = path.indexOf('?');
  const cleanPath = qIdx === -1 ? path : path.slice(0, qIdx);
  const querySuffix = qIdx === -1 ? '' : path.slice(qIdx);
  const headerEntries = normalizeHeaderEntries(h2Headers);

  if (ctx.verbose) {
    process.stderr.write(`[gateway] ${method} ${path}\n`);
  }

  // 1. 兼容旧版 manifest start_url="./" 解析成的 /__agy/，302 重定向到首页
  if (cleanPath === '/__agy/' || cleanPath === '/__agy') {
    await safeRespond(stream, {
      ':status': 302,
      location: `/${querySuffix}`,
      'cache-control': 'no-store',
    });
    return;
  }

  // 2. 内置免口令资源（CA 下载 / manifest / 图标 / 诊断页）
  const asset = await builtinAsset(cleanPath, ctx.caPem, {
    home: ctx.home,
    sshWeb: ctx.sshWeb,
  });
  if (asset) {
    const respHeaders = {
      ':status': 200,
      'content-type': asset.contentType,
      'content-length': String(asset.body.length),
    };
    if (asset.cache) respHeaders['cache-control'] = asset.cache;
    await safeRespond(stream, respHeaders, method === 'HEAD' ? null : asset.body);
    return;
  }

  // 3. 访问口令校验（Cookie 或 ?t=）
  const token = ctx.token.get();
  if (!tokenOk(headerEntries, path, token)) {
    const body = Buffer.from(AUTH_PAGE, 'utf8');
    await safeRespond(
      stream,
      {
        ':status': 401,
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(body.length),
      },
      body,
    );
    return;
  }

  // 4. 鉴权后的 Powertools 固定 bundle（不依赖上游是否在线）
  if (cleanPath === BUNDLE_ROUTE) {
    let status = 200;
    let body = Buffer.alloc(0);
    if (method !== 'GET' && method !== 'HEAD') {
      status = 405;
    } else {
      try {
        const loaded = await (ctx.loadBundle || loadBundle)({
          gatewayRoot: ctx.gatewayRoot,
          sshWeb: ctx.sshWeb,
        });
        if (loaded) body = loaded;
        else status = 404;
      } catch (error) {
        status = 503;
        if (ctx.verbose) {
          process.stderr.write(`[gateway] bundle 读取失败：${error?.code || ''} ${error?.message || error}\n`);
        }
      }
    }
    const respHeaders = {
      ':status': status,
      'content-type': BUNDLE_CONTENT_TYPE,
      'content-length': String(body.length),
      'cache-control': 'no-cache, no-store',
      'x-content-type-options': 'nosniff',
    };
    if (status === 405) respHeaders.allow = 'GET, HEAD';
    await safeRespond(stream, respHeaders, method === 'HEAD' || body.length === 0 ? null : body);
    return;
  }

  // 5. 鉴权后的 Powertools 只读/安全设置 RPC（经本机私有 UDS 转发，三重头部校验）
  if (cleanPath === '/__agy/powertools/rpc') {
    const origin = String(h2Headers.origin || '');
    const authority = String(h2Headers[':authority'] || h2Headers.host || '');
    const agyHeader = String(h2Headers['x-agy-powertools'] || '');
    const ctHeader = String(h2Headers['content-type'] || '');
    const ctBase = ctHeader.split(';')[0].trim().toLowerCase();

    const valid =
      method === 'POST' &&
      Boolean(authority) &&
      origin === `https://${authority}` &&
      agyHeader === 'web' &&
      ctBase === 'application/json';

    let status = 200;
    let payload;

    if (!valid) {
      status = 403;
      payload = Buffer.from('{"error":"请求来源无效"}', 'utf8');
    } else {
      let bodyBuf = null;
      try {
        bodyBuf = await readStreamBody(stream, { maxBytes: MAX_REQUEST_BODY, timeoutMs: 10_000 });
      } catch {
        status = 413;
        payload = Buffer.from('{"error":"请求过大或读取超时"}', 'utf8');
      }

      if (bodyBuf != null) {
        const scope = ctx.sshWeb ? 'ssh_web' : 'web';
        try {
          const rpcRes = await (ctx.forwardWebRpc || forwardWebRpc)(origin, authority, scope, bodyBuf, {
            home: ctx.home,
          });
          status = rpcRes.status;
          payload = rpcRes.body;
        } catch {
          status = 503;
          payload = Buffer.from('{"error":"Powertools 数据服务暂不可用"}', 'utf8');
        }
      }
    }

    await safeRespond(
      stream,
      {
        ':status': status,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-length': String(payload.length),
      },
      payload,
    );
    return;
  }

  // 6. 读取请求体并透传上游
  let reqBody = Buffer.alloc(0);
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      reqBody = await readStreamBody(stream);
    } catch {
      return;
    }
  }

  const abortCtrl = new AbortController();
  const onClientAbort = () => {
    abortCtrl.abort();
  };
  stream.once('close', onClientAbort);
  stream.once('aborted', onClientAbort);
  stream.once('error', onClientAbort);

  // main.js 要做作用域补丁，必须拿到完整 200 正文：剥掉条件请求头，
  // 否则浏览器带 If-None-Match 时上游回 304，改写出不了，页面会一直用缓存里的旧 bundle。
  const upstreamHeaders = cleanPath === '/main.js'
    ? headerEntries.filter(([key]) => {
        const lk = String(key).toLowerCase();
        return lk !== 'if-none-match' && lk !== 'if-modified-since';
      })
    : headerEntries;

  const up = await connectUpstream(ctx, {
    method,
    path,
    headers: upstreamHeaders,
    body: reqBody,
    signal: abortCtrl.signal,
  });

  if (abortCtrl.signal.aborted || stream.destroyed || stream.closed) {
    up?.conn?.abort();
    return;
  }

  if (!up) {
    const agyStatus = await detectStatus({ home: ctx.home });
    const html = guideHtml(agyStatus, displayLanIp(), ctx.port);
    const body = Buffer.from(html, 'utf8');
    await safeRespond(
      stream,
      {
        ':status': 200,
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
      },
      body,
    );
    return;
  }

  const { conn, port: upPort } = up;
  const { head } = conn;

  // 7. HTML 响应整段读完并做注入 + 种 agygate Cookie
  if (head.isHtml()) {
    let raw;
    try {
      raw = await conn.readAll();
    } catch {
      conn.abort();
      return;
    }
    if (abortCtrl.signal.aborted || stream.destroyed || stream.closed) return;

    const hasBundle = await (ctx.bundleAvailable || bundleAvailable)({
      gatewayRoot: ctx.gatewayRoot,
      sshWeb: ctx.sshWeb,
    });
    if (ctx.verbose) {
      process.stderr.write(`[gateway] 首页注入 bundle=${hasBundle} gatewayRoot=${ctx.gatewayRoot || '(默认)'}\n`);
    }
    const patched = patchHtml(raw.toString('utf8'), upPort, hasBundle, {
      home: ctx.home,
      sshWeb: ctx.sshWeb,
    });
    const out = Buffer.from(patched, 'utf8');

    const respHeaders = {
      ':status': head.status || 200,
      ...buildForwardResponseHeaders(head, true),
      'content-length': String(out.length),
    };
    if (token && tokenOk([], path, token)) {
      respHeaders['set-cookie'] = `agygate=${token}; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax`;
    }
    await safeRespond(stream, respHeaders, method === 'HEAD' ? null : out);
    return;
  }

  // 7.5 main.js：注入 Closure 作用域导出补丁，让网页端也能拿到原生组件符号。
  //
  // 为什么必须在这里改：Antigravity 2.39 起 main.js 被包成 Closure IIFE，组件符号缩进
  // 闭包，globalThis 上取不到。桌面端靠 CDP 在闭包内 eval 导出，网页端（手机浏览器）
  // 没有 CDP，只能改写 main.js 本身，把导出代码插到 IIFE 结束前（仍在闭包内）。
  // 不加这段，网页版 Powertools 会在 boot 守卫处无限重试，界面完全不出现。
  if (cleanPath === '/main.js' && method === 'GET' && Number(head.status || 200) === 200) {
    let raw;
    try {
      raw = await conn.readAll();
    } catch {
      conn.abort();
      return;
    }
    if (abortCtrl.signal.aborted || stream.destroyed || stream.closed) return;

    let body = raw;
    try {
      const { injectScopeExport } = await import('./web-scope-export.mjs');
      const patched = injectScopeExport(raw.toString('utf8'));
      if (patched.patched) {
        body = Buffer.from(patched.source, 'utf8');
        if (ctx.verbose) {
          process.stderr.write(`[gateway] main.js 作用域补丁已注入（${patched.names.length} 个符号）\n`);
        }
      } else if (ctx.verbose) {
        process.stderr.write(`[gateway] main.js 未注入：${patched.reason || '未知原因'}\n`);
      }
    } catch (error) {
      // 补丁失败必须降级为原始响应：宁可网页端功能缺失，也不能让页面白屏。
      if (ctx.verbose) {
        process.stderr.write(`[gateway] main.js 补丁失败，回退原始响应：${error?.message || error}\n`);
      }
      body = raw;
    }

    const respHeaders = {
      ':status': head.status || 200,
      ...buildForwardResponseHeaders(head, true),
      'content-length': String(body.length),
    };
    await safeRespond(stream, respHeaders, method === 'HEAD' ? null : body);
    return;
  }

  // 8. 非 HTML 响应：流式带背压透传 + 浏览器取消立即断开上游
  const respHeaders = {
    ':status': head.status || 200,
    ...buildForwardResponseHeaders(head, false),
  };
  try {
    stream.respond(respHeaders, { endStream: method === 'HEAD' });
  } catch {
    conn.abort();
    return;
  }
  if (method === 'HEAD') {
    conn.abort();
    return;
  }

  const killUpstream = () => conn.abort();
  stream.once('close', killUpstream);
  stream.once('aborted', killUpstream);
  stream.once('error', killUpstream);

  try {
    for await (const chunk of conn.stream) {
      if (stream.destroyed || stream.closed) {
        conn.abort();
        return;
      }
      await writeWithBackpressure(stream, chunk);
    }
    if (!stream.destroyed && !stream.writableEnded) {
      stream.end();
    }
  } catch {
    conn.abort();
  } finally {
    stream.removeListener('close', killUpstream);
    stream.removeListener('aborted', killUpstream);
    stream.removeListener('error', killUpstream);
  }
}

/**
 * 为 HTTP/2 会话挂载应用层 PING 心跳（20s 间隔、15s 超时、连续 3 次失败关闭会话），
 * 与 TCP KeepAlive 组成双层保险，防止锁屏/切网半开连接泄漏上游 socket。
 */
function attachSessionHeartbeat(session, opts = {}) {
  const intervalMs = opts.pingIntervalMs || 20_000;
  const timeoutMs = opts.pingTimeoutMs || 15_000;
  let consecutiveFails = 0;
  let stopped = false;
  let timer = null;

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  session.once('close', stop);
  session.once('error', stop);

  const schedule = () => {
    if (stopped || session.destroyed || session.closed) return;
    timer = setTimeout(() => {
      if (stopped || session.destroyed || session.closed) return;
      let ponged = false;
      const pingTimer = setTimeout(() => {
        if (ponged || stopped) return;
        consecutiveFails += 1;
        if (consecutiveFails >= 3) {
          stop();
          try { session.destroy(); } catch {}
        } else {
          schedule();
        }
      }, timeoutMs);
      pingTimer.unref?.();

      try {
        const sent = session.ping((err) => {
          ponged = true;
          clearTimeout(pingTimer);
          if (err) {
            stop();
            return;
          }
          consecutiveFails = 0;
          schedule();
        });
        if (!sent) {
          clearTimeout(pingTimer);
          stop();
        }
      } catch {
        clearTimeout(pingTimer);
        stop();
      }
    }, intervalMs);
    timer.unref?.();
  };

  schedule();
}

/**
 * 创建并绑定 HTTPS + HTTP/2 网关服务器。
 * 返回 `{ server, port, updateCert, close }`。
 */
export async function startGatewayServer({
  port,
  host = '0.0.0.0',
  certBundle,
  tokenSource,
  caPem = '',
  sshWeb = remotePort() != null,
  verbose = false,
  home,
  gatewayRoot,
  findUpstream: customFindUpstream,
  openUpstreamRequest: customOpenUpstreamRequest,
  loadBundle: customLoadBundle,
  bundleAvailable: customBundleAvailable,
  forwardWebRpc: customForwardWebRpc,
  pingIntervalMs,
  pingTimeoutMs,
} = {}) {
  const dynTls = createDynamicTlsContext(certBundle);
  const ctx = {
    token: tokenSource || new TokenSource(null, '', { home }),
    caPem: caPem || certBundle.caPem || '',
    port,
    sshWeb: Boolean(sshWeb),
    verbose: Boolean(verbose),
    home,
    gatewayRoot,
    findUpstream: customFindUpstream,
    openUpstreamRequest: customOpenUpstreamRequest,
    loadBundle: customLoadBundle,
    bundleAvailable: customBundleAvailable,
    forwardWebRpc: customForwardWebRpc,
  };

  const server = http2.createSecureServer({
    key: certBundle.keyPem,
    cert: certBundle.certPem,
    SNICallback: dynTls.sniCallback,
    allowHTTP1: true,
    settings: {
      enableConnectProtocol: true,
      initialWindowSize: 1024 * 1024,
    },
  });

  server.on('secureConnection', socket => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
  });

  server.on('session', session => {
    attachSessionHeartbeat(session, { pingIntervalMs, pingTimeoutMs });
    session.on('error', () => {});
  });

  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    handleH2Stream(stream, headers, ctx).catch(err => {
      if (ctx.verbose) {
        process.stderr.write(`[gateway] 请求处理失败: ${err?.message || err}\n`);
      }
      if (!stream.destroyed && !stream.closed) {
        try { stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR); } catch {}
      }
    });
  });

  // 兼容退回 HTTP/1.1 的 WebSocket Upgrade 请求
  server.on('upgrade', async (req, socket, head) => {
    const reqPath = req.url || '/';
    const headerEntries = Object.entries(req.headers || {}).map(([k, v]) => [
      k,
      Array.isArray(v) ? v.join(', ') : String(v || ''),
    ]);
    if (!tokenOk(headerEntries, reqPath, ctx.token.get())) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const upstream = await connectUpstreamWs(ctx, reqPath, headerEntries);
    if (!upstream) {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // 给 HTTP/1.1 客户端补上合法 101 升级响应
    const wsKey = String(req.headers['sec-websocket-key'] || '');
    const { createHash } = await import('node:crypto');
    const accept = createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    if (upstream.tail.length > 0) socket.write(upstream.tail);
    if (head && head.length > 0) upstream.sock.write(head);
    upstream.sock.pipe(socket);
    socket.pipe(upstream.sock);
    const cleanup = () => {
      try { upstream.sock.destroy(); } catch {}
      try { socket.destroy(); } catch {}
    };
    socket.once('error', cleanup);
    upstream.sock.once('error', cleanup);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const actualPort = server.address().port;
  ctx.port = actualPort;

  return {
    server,
    port: actualPort,
    updateCert(newBundle) {
      dynTls.replace(newBundle);
      try {
        server.setSecureContext({ key: newBundle.keyPem, cert: newBundle.certPem });
      } catch {}
    },
    close() {
      return new Promise(resolve => {
        server.close(() => resolve());
      });
    },
  };
}
