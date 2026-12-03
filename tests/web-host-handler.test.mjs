import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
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

test('原前端搜索窗口时间戳仅作为元数据，不改变筛选契约', () => {
  const request = validateWebHostRequest({ id: 1, method: 'sessions.search', query: '配置', scope: 'code', excludeIds: ['sample-child'], maxResults: 24, windowStartedAtMs: 123 });
  assert.equal(request.scope, 'code');
  assert.deepEqual(request.excludeIds, ['sample-child']);
  assert.equal(Object.hasOwn(request, 'windowStartedAtMs'), false);
});

test('会话历史范围与单步骤定位只传合法有界参数', () => {
  assert.deepEqual(validateWebHostRequest({ ...body, turnRange: { start: 0, end: 100 }, requestRange: { start: 0, end: 500 } }), { ...body, turnRange: { start: 0, end: 100 }, requestRange: { start: 0, end: 500 } });
  assert.equal(validateWebHostRequest({ ...body, turnStepIndex: 5 }).turnStepIndex, 5);
  for (const range of [{ start: -1, end: 2 }, { start: 0, end: 101 }, { start: 0, end: 1, path: '/private' }]) {
    assert.throws(() => validateWebHostRequest({ ...body, turnRange: range }));
  }
  assert.throws(() => validateWebHostRequest({ ...body, turnStepIndex: 1, turnRange: { start: 0, end: 1 } }));
});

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

test('搜索参数保留合法范围与列表，拒绝未知字段和无效输入', async () => {
  const request = { id: 2, method: 'sessions.search', query: 'sample', scope: 'code', conversationIds: ['sample'], excludeIds: ['fixture-subagent'], maxResults: 24 };
  assert.deepEqual(validateWebHostRequest(request), request);
  assert.deepEqual(validateWebHostRequest({ id: 2, method: 'sessions.search', query: 'sample' }), {
    id: 2, method: 'sessions.search', query: 'sample', scope: 'all', maxResults: 20
  });
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: {
    'sessions.search': () => { throw new Error('无效请求不应读取数据'); }
  } });
  for (const patch of [
    { scope: 'local' }, { scope: null }, { scope: {} },
    { conversationIds: 'sample' }, { conversationIds: ['../sample'] }, { conversationIds: [null] },
    { conversationIds: Array(101).fill('sample') }, { excludeIds: Array(101).fill('sample') },
    { excludeIds: ['sample/other'] }, { excludeIds: ['a'.repeat(129)] }, { excludeIds: {} },
    ...[0, -1, 101, 1.5, '24', null].map(maxResults => ({ maxResults })),
    ...['appDataDir', 'dataDir', 'host', 'target', 'path', 'force', 'budgetMs', 'execution'].map(key => ({ [key]: '/private' })),
    { query: ' ' }, { query: 'x'.repeat(257) }, { query: 123 }
  ]) {
    assert.throws(() => validateWebHostRequest({ ...request, ...patch }));
    assert.equal((await call(handler, { ...request, ...patch })).status, 400);
  }
  for (const scope of ['all', 'text', 'code']) {
    assert.equal(validateWebHostRequest({ ...request, scope, maxResults: 100, conversationIds: Array(100).fill('sample'), excludeIds: [] }).scope, scope);
  }
});

test('限制请求大小，未接入方法明确返回501，后台异常不暴露路径', async () => {
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: { state: () => { throw Error('/private/secret'); } } });
  assert.equal((await call(handler, 'x'.repeat(32769))).status, 413);
  assert.equal((await call(handler, { id: 1, method: 'dashboard' })).status, 501);
  const failed = await call(handler, body);
  assert.equal(failed.status, 500);
  assert.ok(!failed.body.includes('secret'));
});

test('网页版思维过程翻译 RPC 校验参数、调用处理函数并阻止超长或非法字段', async () => {
  const valid = validateWebHostRequest({
    id: 7,
    method: 'beta.translateThinking',
    reqId: 'tr-1',
    text: 'Let me check the logs.',
    targetLang: 'zh-CN',
    contextPrev: 'prev',
  });
  assert.deepEqual(valid, {
    id: 7,
    method: 'beta.translateThinking',
    reqId: 'tr-1',
    text: 'Let me check the logs.',
    targetLang: 'zh-CN',
    contextPrev: 'prev',
  });
  assert.throws(() => validateWebHostRequest({ id: 8, method: 'beta.translateThinking', text: 'a', apiKey: 'leak' }));
  assert.throws(() => validateWebHostRequest({ id: 9, method: 'beta.translateThinking', text: 'a'.repeat(24001) }));

  const handler = createWebHostHandler({
    origin,
    authenticate: () => true,
    handlers: {
      'beta.translateThinking': async req => ({ ok: true, text: `译:${req.text}`, cached: false, engineUsed: 'free' }),
    },
  });
  const ok = await call(handler, { id: 10, method: 'beta.translateThinking', text: 'hello', targetLang: 'zh-CN' });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { id: 10, result: { ok: true, text: '译:hello', cached: false, engineUsed: 'free' } });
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

test('原生搜索组件的非空 query 经网页传输到达只读处理器', async () => {
  let received, observed;
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: {
    'sessions.search': request => { observed = request; return { results: [], scannedConversations: 3 }; }
  } });
  const send = createWebHostTransport({ endpoint: '/__agy/powertools/rpc' }, {
    location: { origin, protocol: 'https:' }, receive: (id, result) => { received = { id, result }; },
    fetch: async (_, init) => {
      const res = await call(handler, init.body);
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
  });
  const source = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const start = source.indexOf('    function NativeSearchEnhancer({ input }) {');
  const end = source.indexOf('      if (!ready) return null;', start);
  assert.ok(start >= 0 && end > start);
  let sequence = 0;
  for (const [query, scope] of [['  查找  ', 'all'], ['  sample  ', 'text'], ['sample', 'code'], ['', 'all'], ['   ', 'all'], ['a', 'all']]) {
    const effects = [], timers = [];
    let stateIndex = 0;
    const context = vm.createContext({
      R: {
        useState: value => [stateIndex++ === 1 ? scope : (typeof value === 'function' ? value() : value), () => {}],
        useRef: value => ({ current: value }), useEffect: effect => effects.push(effect)
      },
      adapter: { conversationDirectory: () => ({ subagentIds: ['fixture-subagent'] }) },
      setTimeout: callback => { timers.push(callback); return 1; }, clearTimeout() {},
      request: async (method, params) => {
        await send(JSON.stringify({ id: ++sequence, method, ...params }));
        return received.result;
      }
    });
    vm.runInContext(source.slice(start, end) + '}\nglobalThis.search = NativeSearchEnhancer;', context);
    observed = undefined;
    context.search({ input: { value: query } });
    effects[1]();
    for (const timer of timers) await timer();
    if (!query.trim() || query.trim() === 'a') {
      assert.equal(observed, undefined);
    } else {
      assert.deepEqual(observed, { id: sequence, method: 'sessions.search', query: query.trim(), scope, excludeIds: ['fixture-subagent'], maxResults: 24 });
      assert.equal(received.result.scannedConversations, 3);
    }
  }
});

test('原生分支被受限 service 拒绝时不回退到网页 Node 操作桥', async () => {
  const calls = [];
  const service = {
    forkConversation(request) { calls.push(JSON.parse(JSON.stringify(request))); return Promise.reject(new Error('Permission denied')); },
    startCascade() { throw new Error('不应调用兜底'); }
  };
  const element = { '__reactFiber$fixture': { tag: 10, type: {}, memoizedProps: { value: service }, return: null } };
  const context = vm.createContext({
    document: { querySelector: () => element },
    fetch() { throw new Error('不应调用网页桥'); },
    __agyWebHostTransport: { endpoint: '/__agy/powertools/rpc' }
  });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), context);
  await assert.rejects(context.__agyNativeAdapter.fork('fixture-source', -1, { autoRename: false }), /Permission denied/);
  assert.deepEqual(calls, [{ sourceCascadeId: 'fixture-source', forkAtStepIndex: -1, targetForkWorkspace: 1 }]);
  await assert.rejects(context.__agyNativeAdapter.fork('../invalid', -1), /Invalid/);
  assert.equal(calls.length, 1);
  for (const method of ['forkConversation', 'conversation.fork', 'conversation.revert', 'file.open', 'command.execute']) {
    assert.throws(() => validateWebHostRequest({ id: 1, method }));
  }
});

test('原生消息编辑被拒绝时保留 conversationOnly 且不发送替换消息', async () => {
  const calls = [];
  const message = { cascadeId: 'fixture-source', metadata: { index: 4 }, step: {
    items: [{ chunk: { case: 'text', value: 'fixture original' } }], media: []
  } };
  const chat = {
    sendMessage() { throw new Error('回退失败后不应发送'); },
    stepHandler: { revertToIndex(...args) {
      calls.push(JSON.parse(JSON.stringify(args)));
      return Promise.reject(new Error('Permission denied'));
    } }
  };
  const element = { '__reactFiber$fixture': { tag: 0, memoizedProps: message,
    return: { tag: 10, type: {}, memoizedProps: { value: chat },
      // 上游声明仅对话回退，编辑才允许进入回退阶段；本用例验证的是回退失败后的行为。
      return: { tag: 10, type: {}, memoizedProps: { value: { get: k => k === 'conversationView' ? { conversationOnlyRevertEnabled: true } : undefined } }, return: null } } } };
  const context = vm.createContext({
    document: { querySelector: () => element }, HU: metadata => metadata.index,
    fetch() { throw new Error('不应调用网页桥'); }
  });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), context);
  await assert.rejects(context.__agyNativeAdapter.editAndResend(element, 'fixture replacement'), /Permission denied/);
  assert.deepEqual(calls, [['fixture-source', 3, { conversationOnly: true }]]);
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
