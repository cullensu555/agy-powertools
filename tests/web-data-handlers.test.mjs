import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWebDataHandlers } from '../lib/web-data-handlers.mjs';
import { pricedSession } from '../lib/native-host.mjs';
import { createPricingStore } from '../lib/pricing.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pt-web-data-'));
  const appDataDir = join(root, 'app');
  const dataDir = join(root, 'settings');
  const logs = join(appDataDir, 'brain', 'sample', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  mkdirSync(dataDir);
  writeFileSync(join(logs, 'transcript.jsonl'), [
    { type: 'USER_INPUT', step_index: 0, content: 'unique-search-sample private prompt', created_at: '2026-01-01T00:00:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 1, content: 'private response', input_tokens: 100, cache_read_tokens: 20, output_tokens: 30, created_at: '2026-01-01T00:00:01Z' }
  ].map(item => JSON.stringify(item)).join('\n'));
  return { appDataDir, dataDir, settings: { get: () => ({ sessionSearch: true, pricingMode: 'standard' }) } };
}

test('真实临时会话解析返回用量但不返回正文与工具内容', () => {
  const handlers = createWebDataHandlers(fixture());
  const value = handlers.state({ conversationId: 'sample' });
  assert.equal(value.conversationId, 'sample');
  assert.equal(value.telemetry.inputTokens, 100);
  assert.equal(value.telemetry.cacheReadTokens, 20);
  assert.equal(value.telemetry.outputTokens, 30);
  assert.equal(value.turns.length, 1);
  assert.ok(!JSON.stringify(value).includes('private prompt'));
  assert.ok(!JSON.stringify(value).includes('private response'));
  assert.ok(!JSON.stringify(value).includes('outputPreview'));
});

test('网页会话累计费用复用原版全请求计价，不受500条响应截断影响', () => {
  const options = fixture();
  const rates = createPricingStore(options.dataDir).get().rates;
  const models = rates.slice(0, 2).map(rate => rate.model);
  assert.equal(models.length, 2);
  const parsed = { conversationId: 'sample', telemetry: {}, turns: [],
    requests: Array.from({ length: 501 }, (_, i) => ({ id: `req-${i}`, model: models[i % 2], inputTokens: 10000, cacheReadTokens: 5000, outputTokens: 1000 })) };
  const expected = pricedSession(parsed, rates, options.settings.get());
  const value = createWebDataHandlers({ ...options, parse: () => parsed }).state({ conversationId: 'sample' });
  assert.equal(value.requests.length, 500);
  assert.equal(value.costUsd, expected.costUsd);
  assert.equal(value.cacheSavingsUsd, expected.cacheSavingsUsd);
  assert.deepEqual(value.modelBreakdown, expected.modelBreakdown);
  assert.equal(value.modelBreakdown.reduce((sum, model) => sum + model.requestCount, 0), 501);
  assert.ok(value.costUsd > 0);
  const truncated = pricedSession({ ...parsed, requests: parsed.requests.slice(-500) }, rates, options.settings.get());
  assert.ok(value.costUsd > truncated.costUsd);
});

test('不存在的会话不回退到最新会话', () => {
  const handlers = createWebDataHandlers(fixture());
  assert.throws(() => handlers.state({ conversationId: 'missing' }), /不存在/);
});

test('真实搜索限制片段，不返回复制全文或文件路径', async () => {
  const handlers = createWebDataHandlers(fixture());
  const value = await handlers['sessions.search']({ query: 'unique-search-sample' });
  assert.equal(value.results.length, 1);
  assert.ok(value.results[0].snippet.includes('unique-search-sample'));
  assert.equal(Object.hasOwn(value.results[0], 'copyText'), false);
  assert.equal(Object.hasOwn(value.results[0], 'filePath'), false);
});

test('本机真实搜索消费正文代码范围及会话包含排除列表', async () => {
  const options = fixture();
  for (const id of ['fixture-text', 'fixture-code', 'fixture-excluded']) {
    const logs = join(options.appDataDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const content = id === 'fixture-code' ? '```js\nconst scopeNeedle = 1;\n```' : 'scopeNeedle 正文';
    writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', step_index: 0, content }));
  }
  const handlers = createWebDataHandlers(options);
  const search = params => handlers['sessions.search']({ query: 'scopeNeedle', ...params });
  const code = await search({ scope: 'code' });
  assert.deepEqual(code.results.map(item => item.conversationId), ['fixture-code']);
  assert.equal(code.scope, 'code');
  const text = await search({ scope: 'text', conversationIds: ['fixture-text', 'fixture-excluded'], excludeIds: ['fixture-excluded'] });
  assert.deepEqual(text.results.map(item => item.conversationId), ['fixture-text']);
  assert.equal(text.scope, 'text');
  assert.deepEqual((await search({ conversationIds: [] })).results, []);
  assert.deepEqual((await search({ conversationIds: ['fixture-code'], excludeIds: ['fixture-code'] })).results, []);
});

test('本机搜索保留安全预算并执行响应数量上限及隐私 pick', async () => {
  const options = fixture();
  let observed;
  const handlers = createWebDataHandlers({ ...options, search: async (query, params) => {
    observed = { query, params };
    return { query, scope: params.scope, results: Array.from({ length: 101 }, () => ({ conversationId: 'sample', snippet: 'sample', copyText: 'private full', filePath: '/private' })) };
  } });
  const request = { query: 'sample', scope: 'code', conversationIds: ['sample'], excludeIds: [], maxResults: 24 };
  const value = await handlers['sessions.search'](request);
  assert.deepEqual(observed, { query: 'sample', params: {
    scope: 'code', conversationIds: ['sample'], excludeIds: [], maxResults: 24,
    appDataDir: options.appDataDir, maxConversations: 100, maxFileBytes: 1024 * 1024, tailBytes: 512 * 1024
  } });
  assert.equal(value.results.length, 24);
  assert.equal(value.truncated, true);
  assert.equal(Object.hasOwn(value.results[0], 'copyText'), false);
  assert.equal(Object.hasOwn(value.results[0], 'filePath'), false);
  assert.equal((await handlers['sessions.search']({ query: 'sample', maxResults: 100 })).results.length, 100);
  assert.equal((await handlers['sessions.search']({ query: 'sample' })).results.length, 20);
  observed = undefined;
  for (const patch of [{ scope: 'local' }, { excludeIds: ['../sample'] }, { conversationIds: Array(101).fill('sample') }, { maxResults: 101 }, { host: 'other' }, { appDataDir: '/other' }]) {
    await assert.rejects(handlers['sessions.search']({ query: 'sample', ...patch }), /无效/);
  }
  assert.equal(observed, undefined);
});

test('服务器配置必须是固定绝对路径，网页传入的路径不参与读取', () => {
  assert.throws(() => createWebDataHandlers({ appDataDir: '.', dataDir: '.', settings: { get() {} } }), /数据目录/);
  const options = fixture();
  let observed;
  const handlers = createWebDataHandlers({ ...options, dashboard: path => { observed = path; return { requests: [], days: [] }; } });
  handlers.dashboard({ appDataDir: '/other' });
  assert.equal(observed, options.appDataDir);
});
