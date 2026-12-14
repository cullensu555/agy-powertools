import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebHostTransport } from '../lib/web-host-transport.mjs';
import { nativeSource } from '../lib/native-host.mjs';

const location = { protocol: 'https:', origin: 'https://localhost:18898' };
const config = { endpoint: '/__agy/powertools/rpc' };
const raw = JSON.stringify({ id: 1, method: 'state', conversationId: 'test-conversation' });
const response = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

test('网页桥同源携带cookie并回传原有请求结果', async () => {
  let received;
  const send = createWebHostTransport(config, { location, receive: (id, result) => { received = { id, result }; }, fetch: async (url, init) => {
    assert.equal(url, 'https://localhost:18898/__agy/powertools/rpc');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.mode, 'same-origin');
    assert.equal(JSON.parse(init.body).method, 'state');
    return response({ id: 1, result: { ok: true } });
  } });
  await send(raw);
  assert.deepEqual(received, { id: 1, result: { ok: true } });
});

test('网页统计请求不会额外上传原生执行正文快照', async () => {
  const send = createWebHostTransport(config, { location, fetch: async (_, init) => {
    const payload = JSON.parse(init.body);
    assert.equal(Object.hasOwn(payload, 'execution'), false);
    assert.equal(payload.conversationId, 'test-conversation');
    assert.equal(payload.turnStepIndex, 2);
    assert.equal(init.body.includes('private-command'), false);
    return response({ id: 1, result: {} });
  } });
  await send(JSON.stringify({ id: 1, method: 'state', conversationId: 'test-conversation', turnStepIndex: 2, execution: { tool: 'private-command' } }));
});

test('拒绝HTTP、跨域地址和非固定路径', () => {
  for (const endpoint of ['https://example.com/rpc', '//example.com/rpc', '/other']) {
    assert.throws(() => createWebHostTransport({ endpoint }, { location, fetch() {} }), /同源 HTTPS/);
  }
  assert.throws(() => createWebHostTransport(config, { location: { ...location, protocol: 'http:' }, fetch() {} }), /HTTPS/);
});

test('危险操作和无效id在请求发送前拒绝', async () => {
  let calls = 0;
  const send = createWebHostTransport(config, { location, fetch: async () => { calls++; } });
  for (const method of ['accounts.list', 'file.open', 'launcher.macCreate', 'update.install']) {
    await assert.rejects(send(JSON.stringify({ id: 1, method })), /不支持/);
  }
  await assert.rejects(send(JSON.stringify({ id: 0, method: 'state' })), /不支持/);
  assert.equal(calls, 0);
});

test('拒绝错误HTTP、内容类型和响应id', async () => {
  for (const res of [new Response('', { status: 401 }), new Response('html'), response({ id: 2, result: {} })]) {
    const send = createWebHostTransport(config, { location, fetch: async () => res });
    await assert.rejects(send(raw), /失败|格式|标识/);
  }
});

test('超时会取消fetch，不留下请求', async () => {
  const send = createWebHostTransport(config, { location, fetch: (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }) });
  await assert.rejects(send(raw, 5), /aborted/);
});

test('响应体超过1MiB时拒绝', async () => {
  const send = createWebHostTransport(config, { location, fetch: async () => new Response('x'.repeat(1024 * 1024 + 1), { headers: { 'Content-Type': 'application/json' } }) });
  await assert.rejects(send(raw), /响应过大/);
});

test('网页 SSH 默认与上限为 50 秒，本地保持 10 秒默认且不把 scope 发给 RPC', async t => {
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    timers.push(ms);
    return realSetTimeout(callback, ms);
  });
  for (const [scope, supplied, expected] of [
    ['web', undefined, 10000], ['ssh_web', undefined, 50000],
    ['web', 60000, 30000], ['ssh_web', 60000, 50000], ['ssh_web', 5, 5]
  ]) {
    const send = createWebHostTransport({ ...config, scope }, { location, fetch: async (_, init) => {
      assert.equal(JSON.parse(init.body).scope, undefined);
      assert.equal(init.headers['x-agy-internal-scope'], undefined);
      return response({ id: 1, result: {} });
    } });
    await send(raw, supplied);
    assert.equal(timers.at(-1), expected);
  }
});

test('注入包包含网页桥但不会默认开启', () => {
  const source = nativeSource(location.origin, [], { settingsObj: { language: 'zh-CN' }, fxRates: {} });
  // 注入包只带传输实现；端点与 scope 由 mobile-bundle 的 bootstrap 在网页上单独写入全局变量。
  assert.ok(source.includes('function createWebHostTransport'));
  assert.ok(source.includes('WEB_HOST_ENDPOINT'));
  assert.doesNotMatch(source, /globalThis\.__agyWebHostTransport\s*=(?!=)/);
});
