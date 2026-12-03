import { publicWebSettings } from './web-ui-settings.mjs';

// 只处理已认证网页的只读请求，不启动监听器，不复用桌面危险操作分发器。
const METHODS = new Set(['settings.get', 'state', 'dashboard', 'sessions.search', 'subagents.stats', 'i18n.pack']);
const ENDPOINT = '/__agy/powertools/rpc';
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function validateWebHostRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isSafeInteger(value.id) || value.id < 1 || !METHODS.has(value.method)) {
    throw new Error('请求方法或标识无效');
  }
  // 只复制已校验参数，不能将网页提供的路径、执行状态或账号身份透传给数据层。
  const request = { id: value.id, method: value.method };
  if (['state', 'subagents.stats'].includes(value.method)) {
    if (typeof value.conversationId !== 'string' || !ID_RE.test(value.conversationId)) throw new Error('会话标识无效');
    request.conversationId = value.conversationId;
  }
  if (value.method === 'sessions.search') {
    if (typeof value.query !== 'string' || !value.query.trim() || value.query.length > 256) throw new Error('搜索参数无效');
    request.query = value.query;
  }
  if (value.method === 'i18n.pack') {
    if (typeof value.language !== 'string' || !/^[a-z]{2}(?:-[A-Za-z]{2})?$/.test(value.language)) throw new Error('语言参数无效');
    request.language = value.language;
  }
  return request;
}

export function createWebHostHandler({ origin, authenticate, handlers }) {
  const expected = new URL(origin);
  if (expected.protocol !== 'https:' || expected.origin !== origin || typeof authenticate !== 'function') throw new Error('必须提供 HTTPS 来源和鉴权函数');
  const reply = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(value));
  };
  return async (req, res) => {
    if (req.url !== ENDPOINT) { reply(res, 404, { error: '接口不存在' }); return; }
    if (req.method !== 'POST') { reply(res, 405, { error: '请求方法不支持' }); return; }
    if (req.headers.origin !== origin || req.headers['x-agy-powertools'] !== 'web' || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      reply(res, 403, { error: '请求来源无效' }); return;
    }
    try {
      if (await authenticate(req) !== true) { reply(res, 401, { error: '需要认证' }); return; }
    } catch { reply(res, 401, { error: '认证失败' }); return; }
    let request;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 8192) { reply(res, 413, { error: '请求过大' }); return; }
        chunks.push(bytes);
      }
      request = validateWebHostRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch { reply(res, 400, { error: '请求参数无效' }); return; }
    const handler = Object.hasOwn(handlers || {}, request.method) ? handlers[request.method] : null;
    if (typeof handler !== 'function') { reply(res, 501, { error: '功能尚未接入' }); return; }
    try {
      const rawResult = await handler(request);
      const result = request.method === 'settings.get' ? publicWebSettings(rawResult)
        : request.method === 'state' && rawResult && typeof rawResult === 'object' && Object.hasOwn(rawResult, 'settings')
          ? { ...rawResult, settings: publicWebSettings(rawResult.settings) } : rawResult;
      const body = JSON.stringify({ id: request.id, result });
      if (Buffer.byteLength(body) > 1024 * 1024) { reply(res, 413, { error: '结果过大' }); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(body);
    } catch { reply(res, 500, { error: '数据读取失败' }); }
  };
}
