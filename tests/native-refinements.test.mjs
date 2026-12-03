import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { requestEvents } from '../lib/analytics.mjs';
import { pricedSession } from '../lib/native-host.mjs';
import { webSessionView } from '../lib/web-session-view.mjs';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../lib/native-fonts.js', import.meta.url), 'utf8'), context);
const { catalog, localizedNames } = context.__agyFontTools;

function settingsPanels({ web = false, writable, category = 'general', data = null, progressOpen = true } = {}) {
  const calls = [], effects = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useRef: () => ({ current: null }),
    useEffect: fn => { effects.push(fn); },
    useMemo: fn => fn(), useCallback: fn => fn, useId: () => 'settings-test', useSyncExternalStore: () => 0
  };
  const passthrough = props => ({ type: 'control', props });
  const ctx = vm.createContext({
    React, Uy: passthrough, XP: passthrough, UP: passthrough, TP: passthrough, VP: passthrough, dq: passthrough,
    document: { head: { append() {} }, createElement: () => ({ dataset: {}, remove() {} }) },
    localStorage: { getItem: key => key === 'agy_powertools_settings_cat' ? category : key === 'agy-powertools:ov-open:progress' ? (progressOpen ? '1' : '0') : null },
    ...(web ? { __agyWebHostTransport: {}, __agyWebWritableSettings: writable } : {}),
    setTimeout: () => 1, clearTimeout() {}, __agyDashboard: { modelIdentity: id => ({ id }) }
  });
  vm.runInContext(readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8'), ctx);
  const panels = ctx.__agyPanels({
    t: value => value, options: () => ({ enabled: true, language: 'en', compact: false, progress: true }),
    settingsError: () => '', state: () => data, capabilities: () => ({ models: [] }),
    change: async patch => { calls.push(patch); }, request: async method => { calls.push(method); },
    exportSettings: async () => { calls.push('export'); }, importSettings: async () => { calls.push('import'); },
    resetSettings: async () => { calls.push('reset'); }
  });
  const nodes = tree => {
    if (!tree || typeof tree !== 'object') return [];
    if (Array.isArray(tree)) return tree.flatMap(nodes);
    return [tree, ...nodes(tree.props?.children), ...nodes(tree.props?.rightElement)];
  };
  return { panels, calls, effects, nodes, ctx };
}

test('网页通用开关缺少写入白名单时只读，桌面保持可用', async () => {
  for (const web of [false, true]) {
    const p = settingsPanels({ web });
    const tree = p.panels.Settings();
    const compact = p.nodes(tree).find(node => node.props?.['data-testid'] === 'agy-setting-compact');
    assert.equal(compact.props.disabled, web);
    if (compact.props.onCheckedChange) await compact.props.onCheckedChange(true);
    assert.equal(p.calls.length, web ? 0 : 1);
    assert.equal(p.nodes(tree).some(node => node.props?.['data-testid'] === 'agy-web-settings-notice'), web);
    p.panels.dispose();
  }
  const p = settingsPanels({ web: true, writable: ['compact'] });
  const compact = p.nodes(p.panels.Settings()).find(node => node.props?.['data-testid'] === 'agy-setting-compact');
  assert.equal(compact.props.disabled, false);
  await compact.props.onCheckedChange(true);
  assert.deepEqual(JSON.parse(JSON.stringify(p.calls)), [{ compact: true }]);
  p.panels.dispose();
});

test('网页专用设置区不挂载桌面操作，额度待接仍保持只读', () => {
  const p = settingsPanels({ web: true, writable: ['composerQuota', 'overviewQuota'], category: 'features' });
  const nodes = p.nodes(p.panels.Settings());
  for (const key of ['composerQuota', 'overviewQuota']) {
    assert.ok(nodes.some(node => node.props?.['data-testid'] === `agy-setting-${key}`));
    assert.ok(!nodes.some(node => node.props?.['data-testid'] === `agy-setting-row-${key}` && node.props?.description !== 'Read-only'));
  }
  p.panels.dispose();
  for (const category of ['accounts', 'beta']) {
    const q = settingsPanels({ web: true, category });
    const tree = q.nodes(q.panels.Settings());
    const custom = tree.filter(node => node.props?.['data-testid']?.startsWith('agy-web-readonly-'));
    assert.ok(custom.length > 0, category);
    assert.ok(!tree.some(node => ['NetworkProxySection', 'WebAccessSection', 'BetaCustomAiSection', 'ExternalSubagentsSection'].includes(node.type?.name)));
    q.panels.dispose();
  }
});

test('网页配置迁移重置和价格刷新均禁用且不发请求', async () => {
  const p = settingsPanels({ web: true, writable: ['pricingMode'], category: 'system' });
  const nodes = p.nodes(p.panels.Settings());
  for (const id of ['agy-export-settings-btn', 'agy-import-settings-btn', 'agy-reset-settings-btn']) {
    const control = nodes.find(node => node.props?.['data-testid'] === id);
    assert.equal(control.props.disabled, true, id);
    await control.props.onClick();
  }
  const input = nodes.find(node => node.props?.['data-testid'] === 'agy-import-settings-input');
  await input.props.onChange({ target: { value: '', files: [{ text: async () => '{}' }] } });
  const pricing = p.nodes(p.panels.Pricing({ dashboard: {} }));
  const refresh = pricing.find(node => node.props?.['data-testid'] === 'agy-price-refresh');
  assert.equal(refresh.props.disabled, true);
  await refresh.props.onClick();
  assert.deepEqual(p.calls, []);
  const about = p.panels.About();
  assert.ok(p.nodes(about).some(node => node.props?.['data-testid'] === 'agy-web-update-readonly'));
  p.panels.dispose();
});

test('网页超限任务仅用真实汇总显示进度和展开收起徽标，不生成任务列表', () => {
  const data = webSessionView({ progress: { status: 'running', tasks: Array.from({ length: 101 }, (_, i) => ({ title: `私密任务${i}`, status: i < 66 ? 'complete' : 'pending' })) } });
  assert.deepEqual(data.progress.tasks, []);
  assert.equal(data.progress.tasksTruncated, true);
  for (const progressOpen of [true, false]) {
    const p = settingsPanels({ web: true, data, progressOpen });
    const nodes = p.nodes(p.panels.Progress());
    assert.equal(nodes.find(node => node.props?.className === 'pt-ov-badge').props.children[0], '66/101');
    assert.equal(nodes.find(node => node.props?.['data-testid'] === 'agy-progress-pct')?.props.children[0], progressOpen ? '65%' : undefined);
    assert.ok(!nodes.some(node => node.props?.className === 'pt-task-list'));
    p.panels.dispose();
  }
});

test('网页任务汇总必须具备能力和有效计数，桌面及过期进度不回退', () => {
  const base = { progress: { tasks: [], tasksTruncated: true, completed: 66, total: 101, percent: 65 }, privacyCapabilities: { taskStats: true } };
  const cases = [
    { web: false, data: base },
    ...[undefined, {}, { taskStats: false }, { taskStats: 'true' }].map(privacyCapabilities => ({ web: true, data: { ...base, privacyCapabilities } })),
    ...[{ stale: true }, { tasksTruncated: false }, { total: 0 }, { total: -1 }, { total: 101.5 }, { total: Infinity }, { total: Number.MAX_SAFE_INTEGER + 1 }, { total: '101' }, { completed: -1 }, { completed: 102 }, { completed: 66.5 }, { completed: NaN }, { completed: null }].map(patch => ({ web: true, data: { ...base, progress: { ...base.progress, ...patch } } }))
  ];
  for (const options of cases) {
    const p = settingsPanels(options);
    const nodes = p.nodes(p.panels.Progress());
    assert.ok(!nodes.some(node => node.props?.['data-testid'] === 'agy-progress-pct'));
    assert.ok(!nodes.some(node => node.props?.className === 'pt-ov-badge'));
    assert.ok(!nodes.some(node => node.props?.className === 'pt-task-list'));
    p.panels.dispose();
  }
});

test('网页正常匿名任务和桌面任务仍按完整列表计数，不采纳不一致汇总百分比', () => {
  const data = webSessionView({ progress: { tasks: [{ title: '私密任务', status: 'complete' }, { title: '另一任务', status: 'pending' }] } });
  data.progress.completed = 66;
  data.progress.total = 101;
  data.progress.percent = 99;
  for (const web of [true, false]) {
    const p = settingsPanels({ web, data });
    const nodes = p.nodes(p.panels.Progress());
    assert.equal(nodes.find(node => node.props?.['data-testid'] === 'agy-progress-pct').props.children[0], '50%');
    assert.equal(nodes.find(node => node.props?.className === 'pt-ov-badge').props.children[0], '1/2');
    const labels = nodes.filter(node => node.props?.className === 'pt-task-label').map(node => node.props.children[0]);
    assert.deepEqual(labels, ['任务1（名称已隐藏）', '任务2（名称已隐藏）']);
    p.panels.dispose();
  }
  const p = settingsPanels({ web: true, data: { ...data, progress: { tasks: [], tasksTruncated: true, completed: 0, total: 101, percent: 99 } } });
  assert.equal(p.nodes(p.panels.Progress()).find(node => node.props?.['data-testid'] === 'agy-progress-pct').props.children[0], '0%');
  p.panels.dispose();
});

function makeNames(records) {
  const strings = records.map(([, , value]) => Buffer.from(value,'utf16le').swap16());
  const data = Buffer.alloc(6 + 12*records.length);
  data.writeUInt16BE(records.length,2);
  data.writeUInt16BE(data.length,4);
  let offset = 0;
  records.forEach(([lang,id],i) => {
    [3,1,lang,id,strings[i].length,offset].forEach((v,j) => data.writeUInt16BE(v,6+12*i+2*j));
    offset += strings[i].length;
  });
  return Buffer.concat([data,...strings]);
}

function fontFixture(collection) {
  const table = makeNames([[0x804,1,'旧族名'],[0x804,16,'示例字体'],[0x404,1,'範例字體'],[0xc04,1,'香港字體'],[0x409,6,'Example-Regular']]);
  const first = collection ? 20 : 0;
  const dummy = makeNames([[0x804,16,'另一字体'],[0x409,6,'Other']]);
  const header = Buffer.alloc(first + (collection ? 56 : 28));
  function directory(at, offset, length) {
    header.writeUInt32BE(0x10000,at);
    header.writeUInt16BE(1,at+4);
    header.write('name',at+12);
    header.writeUInt32BE(offset,at+20);
    header.writeUInt32BE(length,at+24);
  }
  if (collection) {
    header.write('ttcf'); header.writeUInt32BE(2,8); header.writeUInt32BE(first,12); header.writeUInt32BE(first+28,16);
    directory(first,header.length,dummy.length);
  }
  directory(first+(collection?28:0),header.length+(collection?dummy.length:0),table.length);
  return new Blob([header,collection?dummy:'',table,Buffer.alloc(65536)]);
}

test('OpenType family localization reads bounded slices, selects the TTC face and prefers name ID 16', async () => {
  for (const collection of [false,true]) {
    const blob = fontFixture(collection), reads = [];
    const result = await localizedNames({family:'Example', postscriptName:'Example-Regular', blob:async()=>({size:blob.size,slice(a,b){reads.push(b-a);return blob.slice(a,b);}})});
    assert.deepEqual({...result},{cn:'示例字体',tw:'範例字體',hk:'香港字體'});
    assert.ok(reads.reduce((a,b)=>a+b,0)<1024);
  }
  await assert.rejects(localizedNames({blob:async()=>new Blob(['invalid'])}), /bounds/);
});

test('catalog keeps the canonical family and combines installed style weights', () => {
  const faces = ['Light','Regular','Medium Italic','SemiBold','Bold','Thin','ExtraBold'].map(style=>({family:'Microsoft YaHei',style}));
  const [entry] = catalog(faces,()=>true);
  assert.equal(entry.family,'Microsoft YaHei');
  assert.equal(entry.cn,'微软雅黑');
  assert.equal(entry.tw,'微軟雅黑');
  assert.deepEqual([...entry.weights],[300,400,500,600,700,100,800]);
});

test('prices request events at both turn boundaries and distinguishes a priced zero from unavailable rates', () => {
  const generation = (stepIndices, inputTokens, modelName='Gemini 4 Neon') => ({stepIndices,inputTokens,modelName,cacheReadTokens:0,outputTokens:0});
  const requests = requestEvents({times:new Map(),generations:[generation([7],0),generation([4,2],1e6),generation([4],1e6),generation([5],1e6),generation([],1e6),generation([10],1e6,'Unknown')]},'fixture');
  const parsed = {requests,turns:[[2,4],[6,7],[8,9],[10,10]].map(([stepIndexStart,stepIndexEnd])=>({stepIndexStart,stepIndexEnd}))};
  const rate = {model:'gemini-4-neon',input:1,output:1,cache:1,until:'2100-01-01',next:{input:3,output:1,cache:1}};
  for (const [pricingMode, expected] of [['standard',6],['promo',2]]) {
    const result = pricedSession(parsed,[rate],{pricingMode});
    assert.deepEqual(result.turns.map(t=>t.costUsd),[expected,0,null,null]);
    assert.equal(result.costUsd,2*expected);
  }
});
