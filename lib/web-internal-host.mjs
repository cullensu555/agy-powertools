import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { chmod, lstat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { validateWebHostRequest } from './web-host-handler.mjs';
import { publicWebSettings } from './web-ui-settings.mjs';

export const WEB_INTERNAL_ENDPOINT = '/__agy/powertools/rpc';
export const WEB_INTERNAL_HEADERS = Object.freeze({
  key: 'x-agy-internal-key', scope: 'x-agy-internal-scope', authority: 'x-agy-internal-authority'
});
const MAX_REQUEST = 32768;
const MAX_RESPONSE = 1024 * 1024;
const SCOPES = new Set(['web', 'ssh_web']);

// Rust 只转交网关已认证的来源和固定 scope；网页参数永远不决定主机、目录或数据范围。
export function createWebInternalHost({ socketPath, internalKey, handlersForScope, scopes = ['web', 'ssh_web'], timeoutMs = 10000, sshTimeoutMs = 40000 } = {}) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0') ||
      typeof internalKey !== 'string' || !/^[A-Za-z0-9_+/=-]{32,256}$/.test(internalKey) ||
      typeof handlersForScope !== 'function' || !Array.isArray(scopes) || !scopes.length ||
      scopes.some(scope => !SCOPES.has(scope)) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000 ||
      !Number.isSafeInteger(sshTimeoutMs) || sshTimeoutMs < 1 || sshTimeoutMs > 40000) {
    throw new Error('内部宿主配置无效');
  }
  const allowedScopes = new Set(scopes);
  const keyDigest = createHash('sha256').update(internalKey).digest();
  const connections = new Set();
  let starting, stopping, stopped = false;
  const reply = (res, status, value) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', Connection: 'close'
    });
    res.end(JSON.stringify(value));
  };
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    const expire = () => {
      controller.abort();
      reply(res, 504, { error: '内部请求超时' });
    };
    const startedAt = Date.now();
    let timer = setTimeout(expire, timeoutMs);
    res.once('close', () => { clearTimeout(timer); controller.abort(); });
    try {
      // 比较固定长度摘要，每次请求都鉴权，不缓存网关连接身份。
      const candidate = req.headers[WEB_INTERNAL_HEADERS.key];
      const digest = createHash('sha256').update(typeof candidate === 'string' ? candidate : '').digest();
      if (!timingSafeEqual(keyDigest, digest)) { reply(res, 401, { error: '内部认证失败' }); return; }
      if (req.url !== WEB_INTERNAL_ENDPOINT) { reply(res, 404, { error: '接口不存在' }); return; }
      if (req.method !== 'POST') { reply(res, 405, { error: '请求方法不支持' }); return; }
      const scope = req.headers[WEB_INTERNAL_HEADERS.scope];
      const origin = req.headers.origin;
      const authority = req.headers[WEB_INTERNAL_HEADERS.authority];
      let source;
      try { source = new URL(origin); } catch { /* 无效来源统一拒绝。 */ }
      if (!allowedScopes.has(scope) || typeof origin !== 'string' || !source ||
          source.protocol !== 'https:' || source.origin !== origin || source.host !== authority ||
          req.headers['x-agy-powertools'] !== 'web' ||
          !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        reply(res, 403, { error: '请求来源无效' }); return;
      }
      if (scope === 'ssh_web') {
        clearTimeout(timer);
        timer = setTimeout(expire, Math.max(1, sshTimeoutMs - (Date.now() - startedAt)));
        req.socket.setTimeout(sshTimeoutMs);
      }
      // 按流计数，不能仅依据 Content-Length；也避免读体前关闭 Unix 写端而丢失 413。
      let request;
      try {
        const chunks = [];
        let size = 0;
        await new Promise((resolve, reject) => {
          const onData = chunk => {
            size += chunk.length;
            if (size > MAX_REQUEST) {
              req.removeListener('data', onData);
              reject(Object.assign(new Error(), { code: 'BODY_TOO_LARGE' }));
              req.resume();
              return;
            }
            chunks.push(chunk);
          };
          req.on('data', onData);
          req.once('end', resolve);
          req.once('error', reject);
          controller.signal.addEventListener('abort', () => {
            req.removeListener('data', onData);
            reject(new Error());
          }, { once: true });
        });
        request = validateWebHostRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reply(res, error.code === 'BODY_TOO_LARGE' ? 413 : 400,
          { error: error.code === 'BODY_TOO_LARGE' ? '请求过大' : '请求参数无效' });
        return;
      }
      if (controller.signal.aborted) return;
      const handlers = await handlersForScope(scope);
      if (controller.signal.aborted) return;
      const handler = handlers && Object.hasOwn(handlers, request.method) ? handlers[request.method] : null;
      if (typeof handler !== 'function') { reply(res, 501, { error: '功能尚未接入' }); return; }
      const rawResult = await handler(request, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const result = ['settings.get', 'settings.set'].includes(request.method) ? publicWebSettings(rawResult) : rawResult;
      const body = JSON.stringify({ id: request.id, result });
      if (Buffer.byteLength(body) > MAX_RESPONSE) { reply(res, 413, { error: '结果过大' }); return; }
      // reply 再次序列化前不暴露原始数据或异常内容。
      reply(res, 200, JSON.parse(body));
    } catch { reply(res, 500, { error: '数据读取失败' }); }
  });
  server.requestTimeout = timeoutMs;
  server.headersTimeout = timeoutMs;
  server.timeout = timeoutMs;
  server.maxHeadersCount = 32;
  server.on('connection', socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.on('clientError', (_, socket) => socket.destroy());
  server.on('error', () => {});

  const start = () => {
    if (stopped) return Promise.reject(new Error('内部宿主已停止'));
    if (starting) return starting;
    starting = (async () => {
      try {
        const parent = await lstat(dirname(socketPath));
        if (!parent.isDirectory() || (parent.mode & 0o777) !== 0o700 ||
            (typeof process.getuid === 'function' && parent.uid !== process.getuid())) throw new Error();
        try { await lstat(socketPath); throw new Error('occupied'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
        });
        await chmod(socketPath, 0o600);
      } catch {
        if (server.listening) await new Promise(resolve => server.close(resolve));
        throw new Error('内部宿主启动失败');
      }
    })();
    return starting;
  };
  const stop = () => {
    if (stopping) return stopping;
    stopped = true;
    stopping = (async () => {
      await starting?.catch(() => {});
      if (!server.listening) return;
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of connections) socket.destroy();
      await closed;
      // Node 关闭 Unix 监听器时回收自己创建的 socket；不遍历目录或删除残留文件。
    })();
    return stopping;
  };
  // 不返回底层 server，调用者无法意外改为 TCP 监听。
  return Object.freeze({ start, stop });
}

export async function startWebInternalHost(options) {
  const host = createWebInternalHost(options);
  await host.start();
  return host;
}
