import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { createWebHostHandler, validateWebHostRequest } from '../lib/web-host-handler.mjs';
import { createWebHostTransport } from '../lib/web-host-transport.mjs';

const origin = 'https://localhost:18898';
async function call(handler, body, patch = {}) {
  const req = Readable.from([typeof body === 'string' ? body : JSON.stringify(body)]);
  Object.assign(req, { url: '/__agy/powertools/rpc', method: 'POST', headers: { origin, 'x-agy-powertools': 'web', 'content-type': 'application/json' } }, patch);
  const res = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } };
  await handler(req, res);
  return res;
}
const body = { id: 1, method: 'state', conversationId: 'sample' };

test('必须显式配置来源和认证，鉴权失败不调用数据层', async () => {
  assert.throws(() => createWebHostHandler({ origin, handlers: {} }), /鉴权/);
  let reads = 0;
  const handler = createWebHostHandler({ origin, authenticate: () => false, handlers: { state: () => { reads++; } } });
  assert.equal((await call(handler, body)).status, 401);
  assert.equal(reads, 0);
});

test('拒绝跨域、缺少标记、错误路径和GET', async () => {
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: {} });
  assert.equal((await call(handler, body, { headers: { origin: 'https://example.com' } })).status, 403);
  assert.equal((await call(handler, body, { method: 'GET' })).status, 405);
  assert.equal((await call(handler, body, { url: '/other' })).status, 404);
});

test('参数白名单不透传任意路径、账号和执行状态', () => {
  assert.deepEqual(validateWebHostRequest({ ...body, appDataDir: '/private', accountKey: 'fake', execution: {} }), body);
  for (const value of [{ ...body, method: 'file.open' }, { ...body, conversationId: '../other' }, { id: 1, method: 'sessions.search', query: '' }]) {
    assert.throws(() => validateWebHostRequest(value));
  }
});

test('限制请求大小，未接入方法明确返回501，后台异常不暴露路径', async () => {
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: { state: () => { throw Error('/private/secret'); } } });
  assert.equal((await call(handler, 'x'.repeat(8193))).status, 413);
  assert.equal((await call(handler, { id: 1, method: 'dashboard' })).status, 501);
  const failed = await call(handler, body);
  assert.equal(failed.status, 500);
  assert.ok(!failed.body.includes('secret'));
});

test('前后端传输契约端到端回传结果（不启动真实服务）', async () => {
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: { state: request => ({ conversationId: request.conversationId, usedTokens: 100 }) } });
  let received;
  const send = createWebHostTransport({ endpoint: '/__agy/powertools/rpc' }, {
    location: { origin, protocol: 'https:' }, receive: (id, result) => { received = { id, result }; },
    fetch: async (_, init) => {
      const res = await call(handler, init.body);
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
  });
  await send(JSON.stringify(body));
  assert.deepEqual(received, { id: 1, result: { conversationId: 'sample', usedTokens: 100 } });
});

test('真实回环HTTP验证内部网关认证与来源拒绝，测试后关闭监听', async () => {
  const handler = createWebHostHandler({ origin, authenticate: req => req.headers.authorization === 'Bearer fixture-only', handlers: { state: request => ({ conversationId: request.conversationId }) } });
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const url = `http://127.0.0.1:${server.address().port}/__agy/powertools/rpc`;
    const headers = { origin, 'x-agy-powertools': 'web', 'content-type': 'application/json' };
    const invoke = extra => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    const denied = await invoke({});
    assert.equal(denied.status, 401);
    await denied.text();
    const forged = await invoke({ authorization: 'Bearer fixture-only', origin: 'https://example.com' });
    assert.equal(forged.status, 403);
    await forged.text();
    const accepted = await invoke({ authorization: 'Bearer fixture-only' });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { id: 1, result: { conversationId: 'sample' } });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
