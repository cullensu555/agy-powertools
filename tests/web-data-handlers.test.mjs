import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWebDataHandlers } from '../lib/web-data-handlers.mjs';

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

test('服务器配置必须是固定绝对路径，网页传入的路径不参与读取', () => {
  assert.throws(() => createWebDataHandlers({ appDataDir: '.', dataDir: '.', settings: { get() {} } }), /数据目录/);
  const options = fixture();
  let observed;
  const handlers = createWebDataHandlers({ ...options, dashboard: path => { observed = path; return { requests: [], days: [] }; } });
  handlers.dashboard({ appDataDir: '/other' });
  assert.equal(observed, options.appDataDir);
});
