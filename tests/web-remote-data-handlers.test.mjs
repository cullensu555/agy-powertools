import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWebRemoteDataHandlers } from '../lib/web-remote-data-handlers.mjs';
import { searchTranscripts } from '../lib/transcript-search.mjs';
import { publicWebSettings } from '../lib/web-ui-settings.mjs';
import { pricedSession } from '../lib/native-host.mjs';
import { createPricingStore, estimateCost } from '../lib/pricing.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { mkdirSync } from 'node:fs';
import { createSettingsStore } from '../lib/settings.mjs';
import { mobileGatewayProfile, readMobileGatewayBundle } from '../scripts/test-mobile-gateway.mjs';
import { EventEmitter } from 'node:events';

test('手机网关默认本机模式，SSH 模式读取配置且完整保留原展示设置', t => {
  const home = mkdtempSync(join(tmpdir(), 'pt-mobile-profile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(mobileGatewayProfile([], home).kind, 'web');
  assert.throws(() => mobileGatewayProfile(['--unknown'], home), /--ssh/);
  assert.throws(() => mobileGatewayProfile(['--ssh', '--ssh'], home), /--ssh/);
  assert.throws(() => mobileGatewayProfile(['--ssh'], home), /配置/);
  mkdirSync(join(home, '.agyhub'));
  const configPath = join(home, '.agyhub/config.json');
  writeFileSync(configPath, JSON.stringify({ ssh_target: 'fixture-remote', token: 'fixture-private-token' }));
  const settings = createSettingsStore(join(home, '.gemini/antigravity/plugin_data/agy-powertools'));
  const original = settings.set({ contextRing: false, language: 'en', macAutoRelaunch: true, composerQuotaHalo: true });
  const profile = mobileGatewayProfile(['--ssh'], home);
  assert.equal(profile.kind, 'ssh_web');
  assert.equal(profile.target, 'fixture-remote');
  assert.deepEqual(profile.settings, original);
  assert.equal(JSON.stringify(profile).includes('fixture-private-token'), false);
  writeFileSync(configPath, JSON.stringify({ ssh_target: 'fixture;unsafe-private-target' }));
  assert.throws(() => mobileGatewayProfile(['--ssh'], home), error => {
    assert.equal(error.message.includes('unsafe-private-target'), false);
    return /SSH/.test(error.message);
  });
});

test('手机验收读取器超时有界、连接回收且诊断不暴露目标凭据', async () => {
  const reports = [];
  let destroyed = 0;
  const client = new EventEmitter();
  client.destroy = () => { destroyed++; };
  client.request = () => {
    const request = new EventEmitter();
    request.end = () => {
      request.emit('response', { ':status': 200, secret: 'fixture-private-token' });
      request.emit('data', Buffer.from('partial'));
    };
    return request;
  };
  await assert.rejects(readMobileGatewayBundle({ port: 18801, token: 'fixture-private-token', timeoutMs: 10 }, {
    connect: () => client, report: value => reports.push(value)
  }), /组件读取失败/);
  assert.equal(destroyed, 1);
  assert.equal(reports.length, 1);
  assert.deepEqual(Object.keys(reports[0]), ['stage', 'outcome', 'status', 'bytes', 'elapsedMs']);
  assert.equal(reports[0].outcome, 'timeout');
  assert.equal(reports[0].status, 200);
  assert.equal(reports[0].bytes, 7);
  assert.equal(JSON.stringify(reports).includes('fixture-private-token'), false);
});

test('手机验收读取器保留完整组件并区分 HTTP、连接及体积失败', async () => {
  for (const outcome of ['ok', 'http-error', 'connection-error', 'size-limit']) {
    const reports = [];
    let destroyed = 0;
    const client = new EventEmitter();
    client.destroy = () => { destroyed++; };
    client.request = () => {
      const request = new EventEmitter();
      request.end = () => {
        if (outcome === 'connection-error') { client.emit('error', new Error('/private/ssh/config raw-secret')); return; }
        request.emit('response', { ':status': outcome === 'http-error' ? 502 : 200 });
        request.emit('data', outcome === 'size-limit' ? Buffer.alloc(32 * 1024 * 1024 + 1) : Buffer.from('完整组件'));
        request.emit('end');
      };
      return request;
    };
    const pending = readMobileGatewayBundle({ port: 18801, token: 'fixture-private-token', timeoutMs: 100 }, {
      connect: () => client, report: value => reports.push(value)
    });
    if (outcome === 'ok') assert.equal(await pending, '完整组件');
    else await assert.rejects(pending, /组件读取失败/);
    assert.equal(destroyed, 1);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].outcome, outcome);
    assert.equal(JSON.stringify(reports).includes('raw-secret'), false);
  }
  for (const timeoutMs of [0, -1, Infinity, 120001]) {
    assert.throws(() => readMobileGatewayBundle({ port: 18801, token: 'fixture', timeoutMs }), /配置无效/);
  }
});

const privateFields = {
  path: '/private/remote/transcript.jsonl', filePath: '/private/remote/transcript.jsonl',
  appDataDir: '/private/remote', workspace: '/private/project',
  account: { email: 'private@example.test' }, remoteAccount: { refreshToken: 'raw-secret' },
  remoteAccountTimeline: [{ email: 'private@example.test' }], credential: 'raw-secret',
  content: 'private prompt', copyText: 'private full transcript', toolOutput: 'private tool output',
  outputPreview: 'private response', error: 'private raw error'
};

function fixture(t, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pt-web-remote-data-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const currentSettings = { sessionSearch: true, pricingMode: 'standard', language: 'zh-CN', ...privateFields };
  const parsed = {
    ...privateFields, conversationId: 'sample', modelName: 'gemini-4-carbon',
    contextWindow: { used: 150, limit: 1000 }, telemetry: { inputTokens: 100, outputTokens: 30 },
    turns: [{ ...privateFields, turnNumber: 1, stepIndexStart: 0, stepIndexEnd: 1 }],
    requests: [{ ...privateFields, id: 'request-1', conversationId: 'sample', model: 'gemini-4-carbon',
      stepIndex: 1, inputTokens: 100, cacheReadTokens: 20, outputTokens: 30, timestampMs: Date.UTC(2026, 0, 1) }],
    errors: [{ message: 'private raw error' }], sessions: [{ conversationId: 'private-other-session' }]
  };
  const dashboardValue = { ...privateFields, requests: parsed.requests, errors: parsed.errors,
    accountEmails: ['private@example.test'], devices: [{ path: '/private/remote' }],
    totalRequests: 1, totalErrors: 1, days: [{ date: '2026-01-01', requests: 1, tokens: 150 }], updatedAtMs: 123 };
  const searchValue = { ...privateFields, query: 'sample', scope: 'all', scannedConversations: 1, truncated: false,
    results: [{ ...privateFields, conversationId: 'sample', fallbackTitle: '会话', kind: 'user', snippet: 'sample 片段', matchIndex: 0, matchLength: 6 }] };
  const remote = Object.fromEntries(Object.entries({ state: parsed, dashboard: dashboardValue, search: searchValue, subagents: { sessions: { sample: parsed } } }).map(([method, result]) => [method, async (host, params) => {
    calls.push({ method, host, params });
    return result;
  }]));
  const options = { target: 'fixed-ssh-alias', remote: { ...remote, ...overrides }, dataDir, settings: { get: () => currentSettings } };
  return { options, handlers: createWebRemoteDataHandlers(options), calls, currentSettings, parsed, dashboardValue, searchValue };
}

function assertPrivate(value) {
  const json = JSON.stringify(value);
  for (const secret of ['/private/', 'private@example.test', 'raw-secret', 'private prompt', 'private full transcript', 'private tool output', 'private response', 'private raw error', 'private-other-session']) {
    assert.equal(json.includes(secret), false, `不得泄露 ${secret}`);
  }
}

test('固定目标校验且不接受网页覆盖目标、目录或 execution', async t => {
  const { handlers, options, calls } = fixture(t);
  const request = { conversationId: 'sample', query: 'sample', target: 'other-host', host: 'other-host',
    appDataDir: '/other', dataDir: '/other', configFile: '/other', scope: 'local', execution: { path: '/other' }, maxResults: 9999, force: true };
  await handlers.state(request);
  await handlers.dashboard(request);
  await assert.rejects(handlers['sessions.search'](request), /无效/);
  await handlers['sessions.search']({ query: 'sample' });
  assert.deepEqual(calls, [
    { method: 'state', host: 'fixed-ssh-alias', params: { conversationId: 'sample' } },
    { method: 'dashboard', host: 'fixed-ssh-alias', params: {} },
    { method: 'search', host: 'fixed-ssh-alias', params: { query: 'sample', scope: 'all', maxResults: 20 } }
  ]);
  for (const target of [undefined, '', '-option', 'host;command', 'host other', { host: 'alias' }]) {
    assert.throws(() => createWebRemoteDataHandlers({ ...options, target }), /SSH/);
  }
  assert.throws(() => createWebRemoteDataHandlers({ ...options, dataDir: '.' }), /数据目录/);
  assert.throws(() => createWebRemoteDataHandlers({ ...options, settings: {} }), /设置/);
  assert.throws(() => createWebRemoteDataHandlers({ ...options, remote: {} }), /远端数据桥/);
});

test('远端返回不同或缺失会话 ID 时拒绝，非法会话不读取远端', async t => {
  for (const value of [{ conversationId: 'other' }, {}, null]) {
    const { handlers } = fixture(t, { state: async () => value });
    await assert.rejects(handlers.state({ conversationId: 'sample' }), /不存在/);
  }
  const { handlers, calls } = fixture(t);
  for (const conversationId of [undefined, '', '../sample', 'sample/other', 'a'.repeat(129)]) {
    await assert.rejects(handlers.state({ conversationId }), /无效/);
  }
  assert.equal(calls.length, 0);
});

test('远端会话复用原生计价并按网页契约过滤隐私', async t => {
  const { handlers, parsed, options } = fixture(t);
  const value = await handlers.state({ conversationId: 'sample' });
  const expected = pricedSession(parsed, createPricingStore(options.dataDir).get().rates, options.settings.get());
  assert.equal(value.conversationId, 'sample');
  assert.deepEqual(value.contextWindow, parsed.contextWindow);
  assert.deepEqual(value.telemetry, parsed.telemetry);
  assert.equal(value.costUsd, expected.costUsd);
  assert.equal(value.cacheSavingsUsd, expected.cacheSavingsUsd);
  assert.ok(value.costUsd > 0);
  assert.equal(value.turns[0].costUsd, expected.turns[0].costUsd);
  assert.ok(value.turns[0].costUsd > 0);
  assert.deepEqual(value.errors, []);
  assert.deepEqual(value.sessions, []);
  assert.equal(value.privacyMode, true);
  assert.deepEqual(value.settings, publicWebSettings(options.settings.get()));
  assertPrivate(value);
});

test('会话只返回最近 100 轮与 500 个请求', async t => {
  const { handlers, parsed, options } = fixture(t);
  const turn = parsed.turns[0];
  const request = parsed.requests[0];
  parsed.turns = Array.from({ length: 101 }, (_, index) => ({ ...turn, turnNumber: index + 1 }));
  parsed.requests = Array.from({ length: 501 }, (_, index) => ({ ...request, id: `request-${index}` }));
  const value = await handlers.state({ conversationId: 'sample' });
  assert.equal(value.turns.length, 100);
  assert.equal(value.turns[0].turnNumber, 2);
  assert.equal(value.requests.length, 500);
  assert.equal(value.requests[0].id, 'request-1');
  const expected = pricedSession(parsed, createPricingStore(options.dataDir).get().rates, options.settings.get());
  assert.equal(value.costUsd, expected.costUsd, 'SSH累计费用必须保留完整会话请求，不能按返回列表重算');
});

test('远端 dashboard 复用服务器计价且过滤账号、目录与原始错误', async t => {
  const { handlers, dashboardValue, options } = fixture(t);
  const value = await handlers.dashboard();
  const rates = createPricingStore(options.dataDir).get().rates;
  assert.equal(value.requests[0].costUsd, estimateCost(dashboardValue.requests[0], rates, { pricingMode: 'standard' }));
  assert.deepEqual(value.days, dashboardValue.days);
  assert.equal(value.totalRequests, 1);
  assert.equal(value.isRemoteSsh, true);
  assert.deepEqual(value.accountEmails, []);
  assert.deepEqual(value.devices, []);
  assert.deepEqual(value.errors, []);
  assert.equal(value.truncated, false);
  assertPrivate(value);
  dashboardValue.requests = Array.from({ length: 501 }, () => dashboardValue.requests[0]);
  const limited = await handlers.dashboard();
  assert.equal(limited.requests.length, 500);
  assert.equal(limited.truncated, true);
});

test('服务器 pricingMode 决定 dashboard 与原生会话费用', async t => {
  const { handlers, options, currentSettings, parsed } = fixture(t);
  writeFileSync(join(options.dataDir, 'pricing.json'), JSON.stringify({ rates: [{
    model: 'gemini-4-carbon', input: 1, cache: 0.1, output: 2, until: '2099-01-01', next: { input: 4, cache: 0.4, output: 8 }
  }] }));
  const standard = await handlers.dashboard();
  currentSettings.pricingMode = 'promo';
  const promo = await handlers.dashboard({ pricingMode: 'standard' });
  assert.equal(promo.pricing.mode, 'promo');
  assert.ok(promo.requests[0].costUsd < standard.requests[0].costUsd);
  const state = await handlers.state({ conversationId: 'sample', pricingMode: 'standard' });
  const expected = pricedSession(parsed, createPricingStore(options.dataDir).get().rates, currentSettings);
  assert.equal(state.turns[0].costUsd, expected.turns[0].costUsd);
});

test('搜索必须开启，消费数量上限且不返回路径或全文', async t => {
  const { handlers, currentSettings, searchValue, calls } = fixture(t);
  currentSettings.sessionSearch = false;
  await assert.rejects(handlers['sessions.search']({ query: 'sample', sessionSearch: true }), /已关闭/);
  assert.equal(calls.length, 0);
  currentSettings.sessionSearch = true;
  searchValue.results = Array.from({ length: 25 }, () => searchValue.results[0]);
  const value = await handlers['sessions.search']({ query: 'sample', maxResults: 24 });
  assert.equal(value.results.length, 24);
  assert.equal(value.truncated, true);
  assert.equal(value.results[0].snippet, 'sample 片段');
  assert.equal(Object.hasOwn(value.results[0], 'filePath'), false);
  assert.equal(Object.hasOwn(value.results[0], 'copyText'), false);
  assertPrivate(value);
});

test('SSH 搜索透传正文代码范围和包含排除列表，拒绝无效参数不调用远端', async t => {
  const { handlers, calls, searchValue } = fixture(t);
  for (const scope of ['all', 'text', 'code']) {
    const params = { query: 'sample', scope, conversationIds: ['sample'], excludeIds: ['fixture-subagent'], maxResults: 24 };
    await handlers['sessions.search'](params);
    assert.deepEqual(calls.at(-1), { method: 'search', host: 'fixed-ssh-alias', params });
  }
  searchValue.results = Array.from({ length: 101 }, () => searchValue.results[0]);
  assert.equal((await handlers['sessions.search']({ query: 'sample', maxResults: 100 })).results.length, 100);
  assert.equal((await handlers['sessions.search']({ query: 'sample' })).results.length, 20);
  const count = calls.length;
  for (const patch of [
    { scope: 'local' }, { conversationIds: 'sample' }, { conversationIds: Array(101).fill('sample') },
    { excludeIds: ['../sample'] }, { excludeIds: [null] }, { maxResults: 101 }, { maxResults: '24' },
    { host: 'other' }, { target: 'other' }, { appDataDir: '/other' }, { force: true }, { query: '' }
  ]) {
    await assert.rejects(handlers['sessions.search']({ query: 'sample', ...patch }), /无效/);
  }
  assert.equal(calls.length, count);
});

test('SSH 搜索桥使用桌面搜索契约执行正文代码与会话筛选', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'pt-remote-search-'));
  t.after(() => rmSync(appDataDir, { recursive: true, force: true }));
  for (const id of ['fixture-text', 'fixture-code', 'fixture-excluded']) {
    const logs = join(appDataDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const content = id === 'fixture-code' ? '```js\nconst scopeNeedle = 1;\n```' : 'scopeNeedle 正文';
    writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', step_index: 0, content }));
  }
  const hosts = [];
  const { handlers } = fixture(t, { search: async (host, params) => {
    hosts.push(host);
    return searchTranscripts(params.query, { ...params, appDataDir });
  } });
  const code = await handlers['sessions.search']({ query: 'scopeNeedle', scope: 'code' });
  assert.deepEqual(code.results.map(item => item.conversationId), ['fixture-code']);
  const text = await handlers['sessions.search']({ query: 'scopeNeedle', scope: 'text', conversationIds: ['fixture-text', 'fixture-excluded'], excludeIds: ['fixture-excluded'] });
  assert.deepEqual(text.results.map(item => item.conversationId), ['fixture-text']);
  assert.deepEqual(hosts, ['fixed-ssh-alias', 'fixed-ssh-alias']);
  for (const value of [code, text]) {
    assert.equal(Object.hasOwn(value.results[0], 'copyText'), false);
    assert.equal(Object.hasOwn(value.results[0], 'filePath'), false);
  }
});

test('远端读取失败明确报错，不回退本机且不泄露 SSH 原始错误', async t => {
  const fail = async () => { throw new Error('/private/ssh/config private@example.test raw-secret'); };
  const { handlers } = fixture(t, { state: fail, dashboard: fail, search: fail });
  for (const [method, request] of [['state', { conversationId: 'sample' }], ['dashboard', {}], ['sessions.search', { query: 'sample' }]]) {
    await assert.rejects(handlers[method](request), error => {
      assert.equal(error.message, 'SSH 远端数据读取失败');
      assertPrivate({ message: error.message });
      return true;
    });
  }
});

test('设置与语言包复用公共契约，旧远端桥禁用子代理展示', t => {
  const { handlers, options, calls } = fixture(t);
  assert.deepEqual(handlers['settings.get'](), publicWebSettings(options.settings.get()));
  assertPrivate(handlers['settings.get']());
  const language = SUPPORTED_LANGUAGES[0];
  assert.deepEqual(handlers['i18n.pack']({ language }), { pack: getLocalePack(language), custom: {} });
  assert.throws(() => handlers['i18n.pack']({ language: 'unsupported-language' }), /不支持/);
  const legacy = createWebRemoteDataHandlers({ ...options, remote: { ...options.remote, subagents: undefined } });
  assert.equal(legacy['settings.get']().subagentTelemetry, false);
  assert.equal(handlers['settings.get']().subagentTelemetry, true);
  assert.equal(calls.length, 0);
});
