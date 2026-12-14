import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { createWebDataHandlers } from '../lib/web-data-handlers.mjs';
import { createWebRemoteDataHandlers } from '../lib/web-remote-data-handlers.mjs';
import { readWebSessionViewOptions, WEB_SESSION_LIMITS, webSessionView } from '../lib/web-session-view.mjs';

test('长会话明细裁剪必须返回完整数量与截断标记', () => {
  const result = webSessionView({ turns: Array.from({ length: 101 }, () => ({})), requests: Array.from({ length: 501 }, () => ({})) });
  assert.equal(result.totalTurnCount, 101);
  assert.equal(result.totalRequestCount, 501);
  assert.equal(result.turnsTruncated, true);
  assert.equal(result.requestsTruncated, true);
  assert.equal(result.turns.length, 100);
  assert.equal(result.requests.length, 500);
  assert.deepEqual(result.turnRange, { start: 1, end: 101 });
  assert.deepEqual(result.requestRange, { start: 1, end: 501 });
});

test('明细支持明确的半开索引页及原 UI stepIndex 单轮定位，不泄漏正文', () => {
  const value = {
    turns: Array.from({ length: 120 }, (_, i) => ({ turnNumber: i + 1, stepIndexStart: i * 3, stepIndexEnd: i * 3 + 2, prompt: 'private prompt' })),
    requests: Array.from({ length: 600 }, (_, i) => ({ id: `req-${i}`, outputPreview: 'private output' }))
  };
  const first = webSessionView(value, 10000, { turnRange: { start: 0, end: 20 }, requestRange: { start: 0, end: 100 } });
  assert.deepEqual(first.turns.map(turn => turn.turnNumber), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(first.requests[0].id, 'req-0');
  assert.equal(first.requests.at(-1).id, 'req-99');
  assert.deepEqual(first.detailLimits, WEB_SESSION_LIMITS);
  assert.equal(first.turnsTruncated, true); assert.equal(first.requestsTruncated, true);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  const single = webSessionView(value, 10000, { turnStepIndex: 4 });
  assert.equal(single.turns.length, 1); assert.equal(single.turns[0].turnNumber, 2);
  assert.deepEqual(single.turnRange, { start: 1, end: 2 });
  const missing = webSessionView(value, 10000, { turnStepIndex: 1000 });
  assert.deepEqual(missing.turns, []);
  const beyond = webSessionView(value, 10000, { turnRange: { start: 150, end: 160 } });
  assert.deepEqual(beyond.turnRange, { start: 120, end: 120 });
  assert.deepEqual(beyond.turns, []);
  assert.equal(value.turns.length, 120); assert.equal(value.requests.length, 600);
});

test('范围契约拒绝超限、类型混淆、额外字段和混合单轮定位', () => {
  for (const range of [null, [], {}, { start: -1, end: 1 }, { start: 0, end: 0 }, { start: 2, end: 1 },
    { start: '0', end: 1 }, { start: 0.5, end: 1 }, { start: 0, end: 101 },
    { start: 0, end: Number.MAX_SAFE_INTEGER + 1 }, { start: 0, end: 1, path: 'private' }]) {
    assert.throws(() => readWebSessionViewOptions({ turnRange: range }), /范围无效/);
    assert.throws(() => webSessionView({}, 10000, { turnRange: range }), /范围无效/);
  }
  assert.throws(() => readWebSessionViewOptions({ requestRange: { start: 0, end: 501 } }), /范围无效/);
  for (const turnStepIndex of [-1, '0', 0.5, null]) assert.throws(() => readWebSessionViewOptions({ turnStepIndex }), /索引无效/);
  assert.throws(() => readWebSessionViewOptions({ turnStepIndex: 0, turnRange: { start: 0, end: 1 } }), /索引无效/);
});

const source = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
test('原统计弹层明确显示截断数量，完整会话不显示提示', () => {
  const context = vm.createContext({ h: (type, props, ...children) => ({ type, props, children }), uiText: zh => zh });
  vm.runInContext(source.slice(source.indexOf('    function SessionDetailNotice('), source.indexOf('    function SessionStatsDetails(')), context);
  assert.equal(context.SessionDetailNotice({ data: { turns: [{}], requests: [{}] } }), null);
  const notice = context.SessionDetailNotice({ data: { turns: [{}, {}], requests: [{}], totalTurnCount: 120,
    totalRequestCount: 600, turnsTruncated: true, requestsTruncated: true } });
  assert.equal(notice.props['data-testid'], 'agy-session-detail-notice');
  assert.equal(notice.props.role, 'note');
  assert.match(notice.children.join(''), /轮次明细 2\/120/);
  assert.match(notice.children.join(''), /请求明细 1\/600/);
  assert.match(notice.children.join(''), /全会话费用、Token 和模型汇总不受影响/);
  assert.match(source, /h\(SessionDetailNotice, \{ data: liveData \}\)/);
  // 上游用 r.requestIndex 优先、i+1 兜底，比按分页起点推算更准确（分页/筛选下都成立）。
  assert.match(source, /idx: Number\.isInteger\(r\?\.requestIndex\) && r\.requestIndex > 0 \? r\.requestIndex : i \+ 1/);
});

function originalUi() {
  const element = (type, props, ...children) => ({ type, props, children });
  const context = vm.createContext({ h: element, R: { Fragment: 'fragment' }, k0: 'toggle', Sy: 'tooltip',
    options: { toolDetails: true, language: 'zh-CN' }, uiText: zh => zh,
    duration: value => `${value}ms`, tokens: String, moneyText: String });
  const completed = source.slice(source.indexOf('    const completed = iso =>'), source.indexOf('    const row =', source.indexOf('    const completed = iso =>')));
  // 上游把 turn* 辅助（工具计数/身份键/详情键）提到 Completion 片段之外，单独执行片段时要一并带上。
  const identity = source.slice(source.indexOf('    const turnToolCount = t =>'), source.indexOf('    const loadTurnToolDetails'));
  const completion = source.slice(source.indexOf('    function ToolDetails('), source.indexOf('    function ResponseActions('));
  const meta = source.slice(source.indexOf('    function ResponseTurnMeta('), source.indexOf('    function MessageEdit('));
  const routing = source.slice(source.indexOf('    function resolveRoutingInfo('), source.indexOf('    const turnValueSig'));
  vm.runInContext(`${identity}\n${routing}\n${completed}\n${completion}\n${meta}`, context);
  return context;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pt-safe-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDataDir = join(root, 'app');
  const dataDir = join(root, 'settings');
  mkdirSync(appDataDir); mkdirSync(dataDir);
  const turn = { turnNumber: 1, stepIndexStart: 0, stepIndexEnd: 2, status: 'complete',
    startedAtMs: 1000, startedAtIso: '2026-01-01T00:00:00.000Z', completedAtMs: 4000,
    completedAtIso: '2026-01-01T00:00:03.000Z', durationMs: 3000, workedDurationMs: 3000,
    modelName: 'fixture-model', shortModel: 'fixture', models: ['fixture-model'],
    newInputTokens: 100, totalInputTokens: 200, cacheReadTokens: 100, outputTokens: 20,
    thinkingTokens: 10, cacheHitPercent: 50, requestCount: 2, tps: 10,
    isCompactionTurn: true, compactionCount: 1, compactionDurationMs: 2000,
    prompt: 'private prompt', assistantPreview: 'private response',
    toolCalls: [{ id: 'private-call', stepIndex: 1, groupKey: 'reads', durationMs: 1500,
      toolName: 'private tool', itemLabel: '/private/file', detailTitle: 'private command', outputPreview: 'private output' }],
    toolGroups: [{ groupKey: 'reads', groupLabel: '/private/file', items: [{ detailTitle: 'private command' }] }] };
  const request = { id: 'req-1', stepIndex: 1, model: 'fixture-model', inputTokens: 100,
    outputTokens: 20, tpsMode: 'stream', tpsDurationMs: 2000, retries: 2,
    retryErrors: ['private error'], error: 'private error', outputPreview: 'private output' };
  const parsed = { conversationId: 'sample', modelName: 'fixture-model', telemetry: {},
    turns: [turn], requests: [request], progress: { status: 'running', phase: 'tool', phaseDetail: '/private/file',
      phaseElapsedMs: 2000, phaseStartedAtMs: 1, startedAtMs: 1000, elapsedMs: 3000,
      retryCount: 2, activeSubagentCount: 1, silentSinceMs: 2000, silentMs: 1000,
      completed: 1, total: 2, percent: 50, toolCount: 3, stale: false,
      title: 'private task', current: 'private command', retryError: 'private error',
      retrySummary: { zh: 'private error', en: 'private error' },
      tasks: [{ title: 'private task', status: 'complete' }, { title: 'private task', status: 'running' }],
      recentActivity: [{ id: 'private-call', label: '/private/file', detail: 'private command', groupKey: 'reads', durationMs: 1500, status: 'running' }] } };
  const settings = { get: () => ({ pricingMode: 'standard' }) };
  const local = createWebDataHandlers({ appDataDir, dataDir, settings, parse: () => parsed });
  const remote = createWebRemoteDataHandlers({ target: 'fixture-remote', dataDir, settings,
    remote: { state: async () => parsed, dashboard: async () => ({}), search: async () => ({}) } });
  return { parsed, local, remote, appDataDir, dataDir, settings };
}

test('长会话 state 裁剪明细前计算全量模型汇总，不以当前页重新计价', t => {
  const f = fixture(t);
  f.parsed.requests = Array.from({ length: 600 }, (_, i) => ({ id: `req-${i}`, model: i < 550 ? 'fixture-first' : 'fixture-second',
    inputTokens: 100, cacheReadTokens: 20, outputTokens: 10, stepIndex: i }));
  f.parsed.telemetry = { totalTokens: 78000, requestCount: 600 };
  const value = f.local.state({ conversationId: 'sample' });
  assert.equal(value.requests.length, 500);
  assert.equal(value.telemetry.requestCount, 600);
  assert.equal(value.telemetry.totalTokens, 78000);
  assert.equal(value.modelBreakdown.reduce((sum, model) => sum + model.requestCount, 0), 600);
  assert.equal(value.modelBreakdown.reduce((sum, model) => sum + model.totalTokens, 0), 78000);
  const summary = { costUsd: value.costUsd, cacheSavingsUsd: value.cacheSavingsUsd, modelBreakdown: value.modelBreakdown, telemetry: value.telemetry };
  const page = { ...summary, ...webSessionView(f.parsed, 10000, { requestRange: { start: 0, end: 10 } }) };
  for (const key of Object.keys(summary)) assert.deepEqual(page[key], summary[key]);
});

for (const mode of ['local', 'remote']) {
  test(`${mode} state 保留原回合展示字段及请求速度重试元数据并隐藏正文`, async t => {
    const f = fixture(t);
    const value = await f[mode].state({ conversationId: 'sample' });
    const turn = value.turns[0];
    for (const key of ['completedAtIso', 'startedAtIso', 'modelName', 'shortModel', 'models', 'newInputTokens',
      'totalInputTokens', 'thinkingTokens', 'cacheHitPercent', 'requestCount', 'tps', 'durationMs',
      'isCompactionTurn', 'compactionCount', 'compactionDurationMs']) {
      assert.deepEqual(turn[key], f.parsed.turns[0][key], `${mode} ${key} 必须来自原解析结果`);
    }
    for (const key of ['stepIndex', 'tpsMode', 'tpsDurationMs', 'retries']) assert.equal(value.requests[0][key], f.parsed.requests[0][key]);
    assert.equal(turn.toolCalls.length, 1); assert.equal(turn.toolGroups.length, 1);
    assert.equal(turn.toolCalls[0].itemLabel, '文件读取 1');
    assert.equal(turn.toolCalls[0].outputPreview, '');
    assert.equal(turn.toolGroups[0].items[0], turn.toolCalls[0]);
    assert.deepEqual(value.progress.tasks, [{ title: '任务1（名称已隐藏）', status: 'complete' }, { title: '任务2（名称已隐藏）', status: 'running' }]);
    assert.equal(value.progress.recentActivity.length, 1);
    assert.equal(value.progress.recentActivity[0].label, '文件读取 1');
    assert.deepEqual(value.privacyCapabilities, { toolStats: true, taskStats: true, toolDetails: false, taskDetails: false, recentActivity: false });
    for (const key of ['status', 'phase', 'phaseElapsedMs', 'startedAtMs', 'elapsedMs', 'retryCount',
      'activeSubagentCount', 'silentSinceMs', 'silentMs', 'completed', 'total', 'percent', 'toolCount', 'stale']) {
      assert.equal(value.progress[key], f.parsed.progress[key]);
    }
    assert.equal(value.progress.phaseDetail, '');
    assert.ok(Math.abs(value.progress.phaseStartedAtMs - (Date.now() - 2000)) < 1000);
    assert.doesNotMatch(JSON.stringify(value), /private|\/private\//);
    const ui = originalUi();
    assert.doesNotThrow(() => ui.Completion({ turn, tooltipOnly: false, tooltipId: 'fixture-tip' }));
    assert.doesNotThrow(() => ui.ToolDetails({ turn }));
    const completion = ui.Completion({ turn, tooltipOnly: false, tooltipId: 'fixture-tip' });
    // 上游把内容包进一层 Fragment/div，节点深度会随版本变化，这里按「找到那个 toggle」来断言，
    // 而不是写死 children[0] 的层级。
    const findNode = (node, test) => {
      if (!node || typeof node !== 'object') return null;
      if (test(node)) return node;
      for (const child of node.children || []) {
        const hit = findNode(child, test);
        if (hit) return hit;
      }
      return null;
    };
    const toggle = findNode(completion, node => node.props?.dataTestId === 'agy-completion-tools-toggle');
    assert.ok(toggle, '应存在 agy-completion-tools-toggle');
    assert.equal(toggle.children[0].type, ui.ToolDetails);
    assert.equal(ui.ToolDetails({ turn }).children[0].props.trigger, '文件读取 (1)');
    const tipText = findNode(completion, node => typeof node.children?.[0] === 'string' && /完成于/.test(node.children[0]));
    assert.ok(tipText, '应显示完成时间');
    assert.doesNotMatch(JSON.stringify(completion), /Invalid Date/);
    const meta = ui.ResponseTurnMeta({ turn });
    assert.match(meta.props['data-pt-tip'], /fixture-model/);
    assert.match(meta.props['data-pt-tip'], /200/);
    assert.match(meta.props['data-pt-tip'], /压缩总耗时/);
  });
}

test('真实原 parser 完成时间可由原 Completion 消费，无工具数组异常', t => {
  const f = fixture(t);
  const logs = join(f.appDataDir, 'brain', 'sample', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), [
    { type: 'USER_INPUT', step_index: 0, content: 'private prompt', created_at: '2026-01-01T00:00:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 1, content: 'private response', input_tokens: 100, output_tokens: 30,
      created_at: '2026-01-01T00:00:01Z', tool_calls: [{ name: 'read_file', args: { Path: '/private/file' } }] },
    { type: 'GENERIC', step_index: 2, content: 'Created At: 2026-01-01T00:00:01Z\nCompleted At: 2026-01-01T00:00:03Z\nprivate output' },
    { type: 'USER_INPUT', step_index: 3, content: 'private next', created_at: '2026-01-01T00:00:04Z' }
  ].map(item => JSON.stringify(item)).join('\n'));
  const value = createWebDataHandlers({ appDataDir: f.appDataDir, dataDir: f.dataDir, settings: f.settings }).state({ conversationId: 'sample' });
  const turn = value.turns[0];
  assert.ok(turn.completedAtIso); assert.notEqual(turn.durationMs, null); assert.notEqual(turn.status, 'running');
  assert.equal(turn.toolCalls.length, 1); assert.equal(turn.toolCalls[0].groupKey, 'reads');
  assert.equal(turn.toolGroups[0].groupLabel, '文件读取');
  assert.equal(turn.toolCalls[0].outputPreview, '');
  assert.doesNotThrow(() => originalUi().Completion({ turn, tooltipOnly: false, tooltipId: 'fixture-tip' }));
  assert.doesNotMatch(JSON.stringify(value), /private/);
});

test('progress 只允许枚举状态与数值，缺失数组亦有安全默认值', () => {
  const value = webSessionView({ turns: [{ completedAtIso: null }], progress: {
    status: '/private/status', phase: 'private phase', phaseDetail: 'private detail',
    elapsedMs: { content: 'private' }, toolCount: 'private count', tasks: null, recentActivity: null
  } }, 10000);
  assert.equal(value.progress.status, 'idle'); assert.equal(value.progress.phase, '');
  assert.equal(Object.hasOwn(value.progress, 'elapsedMs'), false);
  assert.equal(Object.hasOwn(value.progress, 'toolCount'), false);
  assert.deepEqual(value.turns[0].toolCalls, []); assert.deepEqual(value.turns[0].toolGroups, []);
  assert.doesNotMatch(JSON.stringify(value), /private/);
  for (const phaseDetail of ['thinking', 'waiting-model']) {
    assert.equal(webSessionView({ progress: { status: 'running', phase: 'thinking', phaseDetail, phaseElapsedMs: 2000 } }, 10000).progress.phaseDetail, phaseDetail);
  }
  assert.equal(webSessionView({ progress: { status: 'running', phaseElapsedMs: 2000 } }, 10000).progress.phaseStartedAtMs, 8000);
});

function progressTree(progress, { trailOpen = false } = {}) {
  // 上游把最近活动默认折叠成一行汇总；要断言逐条 label 需要展开。
  let openState = trailOpen;
  const R = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useState: initial => {
      const value = typeof initial === 'function' ? initial() : initial;
      if (value === false && initial === false) return [openState, next => { openState = next; }];
      return [value, () => {}];
    }
  };
  const context = vm.createContext({ React: R, dq: 'icon', document: { createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} } } });
  vm.runInContext(readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8'), context);
  return context.__agyPanels({ t: v => v, options: () => ({ progress: true, language: 'zh-CN' }),
    state: () => ({ progress, trailOpen }), subscribe: () => () => {}, revision: () => 0 }).Progress();
}

function treeText(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(treeText).join(' ');
  return node && typeof node === 'object' ? treeText(node.children) : '';
}

test('真实任务状态交原 Progress 消费，超限不以截断任务冒充完整百分比', () => {
  const statuses = ['complete', 'running', 'pending', 'failed', 'skipped'];
  const tasks = statuses.map(status => ({ title: 'private task', status }));
  const value = webSessionView({ progress: { status: 'running', tasks, completed: 999, total: 999, percent: 100 } });
  assert.deepEqual(value.progress.tasks.map(task => task.status), statuses);
  assert.equal(value.progress.completed, 1); assert.equal(value.progress.total, 5); assert.equal(value.progress.percent, 20);
  assert.equal(value.progress.tasksTruncated, false);
  const text = treeText(progressTree(value.progress));
  assert.match(text, /20%/); assert.match(text, /任务2（名称已隐藏）/); assert.doesNotMatch(text, /private/);
  const many = webSessionView({ progress: { tasks: Array.from({ length: 101 }, (_, i) => ({ title: 'private task', status: i < 100 ? 'complete' : 'pending' })) } });
  assert.deepEqual(many.progress.tasks, []); assert.equal(many.progress.tasksTruncated, true);
  assert.equal(many.progress.totalTaskCount, 101); assert.equal(many.progress.completed, 100);
  assert.equal(many.progress.total, 101); assert.equal(many.progress.percent, 99);
  assert.doesNotMatch(treeText(progressTree(many.progress)), /100%/);
  assert.deepEqual(webSessionView({ progress: { total: 50, completed: 25 } }).progress.tasks, []);
});

test('工具安全类别、序号、有限非负耗时及最近活动都不透传原文字段', () => {
  const calls = ['commands', 'reads', 'edits', 'searches', 'other', '/private/group'].map((groupKey, i) => ({
    groupKey, id: 'private id', stepIndex: i < 2 ? 7 : 'private index', ordinal: 'private ordinal',
    toolName: 'private name', itemLabel: '/private/file', detailTitle: 'private command', outputPreview: 'private output',
    durationMs: [0, 12.5, -1, Infinity, NaN, 'private duration'][i]
  }));
  const result = webSessionView({ turns: [{ stepIndexStart: 2, toolCalls: calls, toolGroups: [{ groupKey: 'private' }] }],
    progress: { recentActivity: calls.map(call => ({ ...call, label: 'private', detail: 'private', status: 'private status' })) } });
  const turn = result.turns[0];
  assert.deepEqual(turn.toolCalls.map(call => call.groupKey), ['commands', 'reads', 'edits', 'searches', 'other', 'other']);
  assert.deepEqual(turn.toolCalls.map(call => call.durationMs), [0, 12.5, null, null, null, null]);
  assert.deepEqual(turn.toolCalls.map(call => call.id), ['step-7-tool-0', 'step-7-tool-1', 'step-2-tool-2', 'step-2-tool-3', 'step-2-tool-4', 'step-2-tool-5']);
  assert.equal(turn.toolGroups.length, 5); assert.equal(turn.toolGroups.at(-1).items.length, 2);
  assert.equal(turn.toolCalls[1].detailTitle, '耗时 12.5 毫秒（详情已隐藏）');
  assert.equal(result.progress.recentActivity.length, 4); assert.equal(result.progress.recentActivity[0].label, '文件修改 3');
  assert.equal(result.progress.recentActivity[0].status, 'recorded');
  assert.match(treeText(progressTree({ ...result.progress, status: 'complete' }, { trailOpen: true })), /文件修改 3/);
  assert.doesNotMatch(JSON.stringify(result), /private|toolName|ordinal/);
  const confused = webSessionView({ turns: [{ toolCalls: [{ groupKey: ['reads'], durationMs: { private: true } }] }] });
  assert.equal(confused.turns[0].toolCalls[0].groupKey, 'other');
  assert.equal(confused.turns[0].toolCalls[0].durationMs, null);
  assert.equal(result.totalToolCount, 6); assert.equal(result.toolsTruncated, false);
});

test('大工具记录保持单轮50、全响应500上限及真实总数，摘要不撑破1MiB', () => {
  const call = { groupKey: 'reads', stepIndex: 1, durationMs: Number.MAX_VALUE, itemLabel: 'private'.repeat(20000), outputPreview: 'private'.repeat(20000) };
  const turns = Array.from({ length: 101 }, (_, i) => ({ turnNumber: i + 1, stepIndexStart: i, stepIndexEnd: i, toolCalls: Array(80).fill(call) }));
  const result = webSessionView({ turns, progress: { recentActivity: Array(10).fill(call) } });
  assert.equal(result.totalToolCount, 8080); assert.equal(result.toolsTruncated, true);
  assert.equal(result.turns[0].totalToolCount, 80); assert.equal(result.turns[0].toolsTruncated, true);
  assert.equal(result.turns[0].toolCalls.length, 50);
  assert.equal(result.turns.reduce((sum, turn) => sum + turn.toolCalls.length, 0) + result.progress.recentActivity.length, 500);
  assert.ok(result.turns.every(turn => turn.toolCalls.length <= 50));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const page = webSessionView({ turns }, 10000, { turnStepIndex: 0 });
  assert.equal(page.turns.length, 1); assert.equal(page.turns[0].toolCalls.length, 50);
  assert.equal(page.totalToolCount, 8080); assert.equal(page.toolsTruncated, true);
});
