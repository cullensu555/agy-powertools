import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { createWebDataHandlers } from '../lib/web-data-handlers.mjs';
import { createWebRemoteDataHandlers } from '../lib/web-remote-data-handlers.mjs';
import { validateWebHostRequest, createWebHostHandler } from '../lib/web-host-handler.mjs';
import { createWebHostTransport } from '../lib/web-host-transport.mjs';
import { webSubagentSummary } from '../lib/web-subagent-stats.mjs';
import { summarizeSubagentSession } from '../lib/subagents.mjs';
import { createPricingStore } from '../lib/pricing.mjs';
import { collectPackage, validatePackage } from '../lib/package.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pt-web-subagents-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDataDir = join(root, 'app'), dataDir = join(root, 'settings');
  mkdirSync(dataDir);
  const logs = join(appDataDir, 'brain', 'fixture-worker', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), [
    { type: 'USER_INPUT', step_index: 0, content: 'private prompt', created_at: '2026-01-01T00:00:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 1, content: 'private body', input_tokens: 100, cache_read_tokens: 20, output_tokens: 30, created_at: '2026-01-01T00:00:01Z' }
  ].map(JSON.stringify).join('\n'));
  return { appDataDir, dataDir, settings: { get: () => ({ subagentTelemetry: true, pricingMode: 'standard' }) } };
}

test('安装包包含安全子代理统计适配且缺少时拒绝，仅内存校验不安装', () => {
  const bundle = collectPackage(fileURLToPath(new URL('..', import.meta.url)));
  assert.ok(bundle.files.some(file => file.path === 'lib/web-subagent-stats.mjs'));
  assert.throws(() => validatePackage({ ...bundle, files: bundle.files.filter(file => file.path !== 'lib/web-subagent-stats.mjs') }), /web-subagent-stats/);
});

const batch = { id: 1, method: 'subagents.stats', conversationIds: ['fixture-worker'], windowStartedAtMs: 123 };

test('子代理请求兼容原 UI 64 项批量、去重和空列表，拒绝越界与覆盖参数', () => {
  const source = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  assert.match(source, /request\('subagents\.stats',\s*\{\s*conversationIds:\s*batch\b/);
  assert.deepEqual(validateWebHostRequest(batch), { id: 1, method: 'subagents.stats', conversationIds: ['fixture-worker'] });
  assert.equal(validateWebHostRequest({ ...batch, conversationIds: Array(64).fill('fixture-worker') }).conversationIds.length, 1);
  assert.deepEqual(validateWebHostRequest({ ...batch, conversationIds: [] }).conversationIds, []);
  for (const patch of [{ conversationId: 'fixture-worker' }, { conversationIds: undefined }, { conversationIds: 'fixture-worker' }, { conversationIds: Array(65).fill('fixture-worker') }, { conversationIds: ['../worker'] }, { conversationIds: [null] }, { conversationIds: ['a'.repeat(129)] }, { target: 'other' }, { appDataDir: '/other' }, { execution: {} }, { prompt: 'private' }]) {
    assert.throws(() => validateWebHostRequest({ ...batch, ...patch }), /无效/);
  }
});

test('本机临时会话返回完整统计，缺失会话跳过且空列表不读取', t => {
  const options = fixture(t), handlers = createWebDataHandlers(options);
  const result = handlers['subagents.stats']({ conversationIds: ['fixture-worker', 'fixture-missing'] });
  assert.deepEqual(Object.keys(result.items), ['fixture-worker']);
  assert.equal(result.items['fixture-worker'].telemetry.totalTokens, 150);
  assert.equal(result.items['fixture-worker'].telemetry.requestCount, 0, '仅 transcript 样本没有数据库请求记录，不能伪造请求数');
  assert.ok(!JSON.stringify(result).includes('private'));
  let reads = 0;
  const mock = createWebDataHandlers({ ...options, parse: (id, params) => {
    reads++;
    assert.deepEqual(params, { appDataDir: options.appDataDir, includeSessions: false, strict: true });
    return { conversationId: 'fixture-other' };
  } });
  assert.deepEqual(mock['subagents.stats']({ conversationIds: [] }), { items: {} });
  assert.equal(reads, 0);
  assert.deepEqual(mock['subagents.stats']({ conversationIds: ['fixture-worker'] }), { items: {} });
  assert.equal(reads, 1);
  assert.throws(() => mock['subagents.stats']({ conversationIds: ['fixture-worker'], appDataDir: '/other' }), /无效/);
});

test('递归统计白名单保留原版费用和上下文，不透传路径、正文与工具命令', t => {
  const options = fixture(t), rates = createPricingStore(options.dataDir).get().rates;
  const privateFields = { path: '/private/project', prompt: 'private prompt', command: 'private command', content: 'private body' };
  const parsed = { ...privateFields, conversationId: 'fixture-worker', modelName: rates[0].model,
    requests: Array.from({ length: 501 }, () => ({ model: rates[0].model, inputTokens: 10000, outputTokens: 1000 })),
    contextWindow: { ...privateFields, usedTokens: 123, maxTokens: 1000, usedPercent: 12.3, compactedPending: true,
      categories: [{ label: '/private/project', tokens: 123 }], models: [{ ...privateFields, fullName: rates[0].model, usedTokens: 123, isCurrent: true, role: 'execution' }] },
    telemetry: { ...privateFields, totalTokens: 500, requestCount: 501, toolCount: 3, tps: 15, avgTtftMs: 20 }
  };
  const result = webSubagentSummary(parsed, parsed.conversationId, rates, { pricingMode: 'standard' });
  assert.equal(result.costUsd, summarizeSubagentSession(parsed, rates, { pricingMode: 'standard' }).costUsd);
  assert.equal(result.contextWindow.usedPercent, 12.3);
  assert.equal(result.contextWindow.models[0].usedTokens, 123);
  assert.equal(result.telemetry.requestCount, 501);
  assert.equal(result.shortModel, summarizeSubagentSession(parsed, rates).shortModel);
  assert.deepEqual(result.contextWindow.categories, []);
  for (const secret of ['/private/', 'private prompt', 'private command', 'private body']) assert.ok(!JSON.stringify(result).includes(secret));
  const bad = webSubagentSummary({ ...parsed, modelName: '/private/project', telemetry: { totalTokens: 'private prompt' } }, parsed.conversationId, rates);
  assert.equal(webSubagentSummary({ ...parsed, modelName: 'private prompt' }, parsed.conversationId, rates).modelName, '未知模型');
  assert.equal(bad.modelName, '未知模型');
  assert.equal(Object.hasOwn(bad.telemetry, 'totalTokens'), false);
});

test('SSH 固定目标批量统计只消费指定 ID，远端失败不回退本机或暴露错误', async t => {
  const options = fixture(t), calls = [];
  const parsed = { conversationId: 'fixture-worker', modelName: 'gemini-4-carbon', requests: [], telemetry: { totalTokens: 123 }, contextWindow: {} };
  const remote = { state() {}, dashboard() {}, search() {}, async subagents(host, params) {
    calls.push({ host, params });
    return { sessions: { 'fixture-worker': parsed, 'fixture-missing': { ...parsed, conversationId: 'fixture-other' }, 'fixture-other': parsed } };
  } };
  const handlers = createWebRemoteDataHandlers({ ...options, target: 'fixture-fixed-target', remote });
  const result = await handlers['subagents.stats']({ conversationIds: ['fixture-worker', 'fixture-missing'] });
  assert.deepEqual(Object.keys(result.items), ['fixture-worker']);
  assert.deepEqual(calls, [{ host: 'fixture-fixed-target', params: { conversationIds: ['fixture-worker', 'fixture-missing'] } }]);
  await handlers['subagents.stats']({ conversationIds: [] });
  assert.equal(calls.length, 1);
  await assert.rejects(handlers['subagents.stats']({ conversationIds: ['fixture-worker'], target: 'other' }), /无效/);
  remote.subagents = async () => { throw new Error('/private/ssh private secret'); };
  await assert.rejects(handlers['subagents.stats']({ conversationIds: ['fixture-worker'] }), { message: 'SSH 远端数据读取失败' });
  remote.subagents = async () => ({});
  await assert.rejects(handlers['subagents.stats']({ conversationIds: ['fixture-worker'] }), /数据无效/);
});

test('原 UI 批量契约经模拟网页传输到本机处理器，无服务或网络', async t => {
  const options = fixture(t), origin = 'https://localhost:18898';
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: createWebDataHandlers(options) });
  let received;
  const send = createWebHostTransport({ endpoint: '/__agy/powertools/rpc' }, {
    location: { origin, protocol: 'https:' }, receive: (id, result) => { received = { id, result }; },
    fetch: async (_, init) => {
      const req = Readable.from([init.body]);
      Object.assign(req, { url: '/__agy/powertools/rpc', method: 'POST', headers: { origin, 'x-agy-powertools': 'web', 'content-type': 'application/json' } });
      const res = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } };
      await handler(req, res);
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
  });
  await send(JSON.stringify(batch));
  assert.equal(received.id, 1);
  assert.equal(received.result.items['fixture-worker'].telemetry.totalTokens, 150);
});
