import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, normalizeSettings } from '../lib/settings.mjs';
import { publicWebSettings, WEB_UI_SETTING_KEYS } from '../lib/web-ui-settings.mjs';
import { createWebSettingsHandler, validateWebSettingsPatch } from '../lib/web-settings-handler.mjs';
import { createWebHostTransport } from '../lib/web-host-transport.mjs';
import { createMobileBundle } from '../lib/mobile-bundle.mjs';
import { validateWebHostRequest } from '../lib/web-host-handler.mjs';
import { createWebDataHandlers } from '../lib/web-data-handlers.mjs';
import { createWebRemoteDataHandlers } from '../lib/web-remote-data-handlers.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';

const privateSettings = {
  proxyUrl: 'http://secret:password@private-proxy:8080', syncDir: '/private/sync',
  externalWorkerTarget: 'private-worker', credentials: { token: 'private-token' },
  gatewayToken: 'private-gateway', certificatePath: '/private/cert'
};

function memoryStore() {
  let value = { ...DEFAULT_SETTINGS, ...privateSettings, stageUpdates: false, contextLimit: 500000, compact: false, autoAllow: true };
  const patches = [];
  return { patches, get: () => value, set(patch) { patches.push(patch); value = { ...value, ...patch }; return value; } };
}

test('原前端设置请求经校验后接入本机和SSH，窗口时间戳不进入保存', async () => {
  const store = memoryStore(), directory = mkdtempSync(join(tmpdir(), 'pt-web-settings-wire-'));
  const request = validateWebHostRequest({ id: 1, method: 'settings.set', settings: { tokenUnit: 'zh' }, windowStartedAtMs: 123 });
  assert.deepEqual(request, { id: 1, method: 'settings.set', settings: { tokenUnit: 'zh' } });
  const local = createWebDataHandlers({ appDataDir: directory, dataDir: directory, settings: store });
  const remote = createWebRemoteDataHandlers({ target: 'fixture-host', remote: { state() {}, dashboard() {}, search() {} }, dataDir: directory, settings: store });
  for (const handlers of [local, remote]) assert.equal((await handlers['settings.set'](request)).tokenUnit, 'zh');
  assert.throws(() => validateWebHostRequest({ ...request, host: 'other' }), /参数无效/);
  assert.throws(() => validateWebHostRequest({ ...request, settings: { proxyEnabled: true } }), /不允许/);
});

test('网页公开设置继承桌面请求值与真实展示键，不泄漏私有设置', () => {
  const store = memoryStore();
  const value = publicWebSettings({ ...store.get(), efficientIO: true });
  assert.equal(value.efficientIO, true);
  assert.equal(value.stageUpdates, false);
  assert.equal(value.contextLimit, 500000);
  assert.equal(value.compact, false);
  assert.equal(publicWebSettings().stageUpdates, DEFAULT_SETTINGS.stageUpdates);
  for (const key of ['composerQuota', 'composerQuotaWindow', 'overviewQuota', 'composerQuotaHalo', 'composerQuotaHaloWindow', 'composerQuotaHaloTone']) {
    assert.equal(value[key], DEFAULT_SETTINGS[key]);
    assert.ok(WEB_UI_SETTING_KEYS.includes(key));
  }
  for (const key of WEB_UI_SETTING_KEYS) assert.ok(Object.hasOwn(DEFAULT_SETTINGS, key), key);
  for (const key of Object.keys(privateSettings)) assert.equal(Object.hasOwn(value, key), false, key);
  // 分支与编辑已改为原生 provider + 运行时能力探测，不再在设置层固定关闭；
  // 其余桌面专属能力仍必须保持只读关闭。
  for (const key of ['autoAllow', 'externalSubagents', 'macAutoRelaunch']) assert.equal(value[key], false, key);
  for (const key of ['responseBranch', 'messageEdit']) {
    assert.ok(WEB_UI_SETTING_KEYS.includes(key), key);
    assert.equal(value[key], DEFAULT_SETTINGS[key], key);
  }
  assert.equal(WEB_UI_SETTING_KEYS.includes('stageUpdates'), false);
  assert.equal(WEB_UI_SETTING_KEYS.includes('contextLimit'), false);
});

test('纯UI保存返回原始公开设置，规范化有效值并保持桌面现值', async () => {
  const store = memoryStore();
  const handler = createWebSettingsHandler(store);
  const patch = {
    compact: true, composerQuotaHalo: true, composerQuotaHaloTone: 'monochrome',
    userBubbleColor: ' #abcdef ', customFont: ' Test Font ', customFontWeight: 500,
    sidebarProjectLimit: -1, composerWorkingBeamSpeed: 200
  };
  const result = await handler({ id: 1, method: 'settings.set', settings: patch });
  assert.equal(result.compact, true);
  assert.equal(result.userBubbleColor, '#ABCDEF');
  assert.equal(result.customFont, 'Test Font');
  assert.equal(result.stageUpdates, false);
  assert.equal(result.contextLimit, 500000);
  assert.equal(result.composerQuotaHalo, true);
  assert.equal(Object.hasOwn(result, 'settings'), false);
  assert.deepEqual(store.patches[0], Object.fromEntries(Object.keys(patch).map(key => [key, normalizeSettings(patch)[key]])));
  for (const [key, value] of Object.entries(privateSettings)) assert.deepEqual(store.get()[key], value);
  assert.equal(store.get().autoAllow, true);
  assert.equal(store.get().stageUpdates, false);
});

test('所有允许保存的默认值均严格验证并与桌面normalize一致', () => {
  const patch = Object.fromEntries(WEB_UI_SETTING_KEYS.map(key => [key, DEFAULT_SETTINGS[key]]));
  assert.deepEqual(validateWebSettingsPatch(patch), patch);
  for (const key of WEB_UI_SETTING_KEYS) {
    for (const value of [null, undefined, {}, [], () => true]) assert.throws(() => validateWebSettingsPatch({ [key]: value }), /设置/);
  }
  for (const sidebarProjectLimit of [0, 1, 2, 3, 4, 5, 10, -1]) {
    assert.equal(validateWebSettingsPatch({ sidebarProjectLimit }).sidebarProjectLimit, sidebarProjectLimit);
  }
});

test('未知项和危险设置拒绝整个patch，不写入桌面store', async () => {
  const store = memoryStore();
  const handler = createWebSettingsHandler(store);
  for (const key of [
    'unknown', 'keepMiniOverview', 'sectionOrder', 'promptHarness', 'toolDensity', 'promptStyle',
    'promptPreflightSummary', 'contextRingDelta', 'timingPlacement', 'requestRow',
    'stageUpdates', 'contextLimit', 'efficientIO', 'proxyEnabled', 'proxyUrl', 'syncDir',
    'certificatePath', 'gatewayToken', 'macAutoRelaunch', 'externalSubagents', 'externalPermission',
    'autoAllow', 'autoAllowScope', 'multiAccount', 'accountSwitcher', 'autoSwitchAccount',
    'customCssEnabled', 'sshCommandPaste', 'pasteCollapse', 'sidebarFolderDrop'
  ]) {
    await assert.rejects(handler({ id: 1, method: 'settings.set', settings: { compact: true, [key]: DEFAULT_SETTINGS[key] ?? true } }), /不允许/);
  }
  assert.equal(store.patches.length, 0);
  assert.equal(store.get().compact, false);
});

test('值类型、范围和注入均严格拒绝，不使用默认回退或隐式转换', () => {
  for (const patch of [
    { compact: 'false' }, { compact: 0 }, { customFontWeight: '500' }, { customFontWeight: 350 },
    { userBubbleColor: '#abc' }, { customFont: '</style>' }, { customFont: 'x; color:red' },
    { customFont: 'x'.repeat(129) }, { language: 'unknown' }, { composerQuotaHaloTone: 'unknown' },
    { composerWorkingBeamSpeed: 24 }, { composerWorkingBeamSpeed: 201 }, { sidebarRunningBeamSpeed: 25.5 },
    { sidebarRunningBeamSpeed: NaN }, { userBubbleStrength: 9 }, { userBubbleStrength: 101 },
    { sidebarProjectLimit: 6 }, { sidebarProjectLimit: 100 }, { sidebarProjectLimit: '1' },
    JSON.parse('{"__proto__":{"polluted":true}}'), { constructor: {} }, { prototype: {} },
    Object.create({ compact: true }), [], new Date(), null
  ]) assert.throws(() => validateWebSettingsPatch(patch), /设置/);
  let accessed = false;
  const getter = Object.defineProperty({}, 'compact', { enumerable: true, get() { accessed = true; return true; } });
  assert.throws(() => validateWebSettingsPatch(getter), /访问器/);
  assert.equal(accessed, false);
  assert.throws(() => validateWebSettingsPatch({ [Symbol('secret')]: true }), /不允许/);
  assert.throws(() => validateWebSettingsPatch(Object.defineProperty({}, 'compact', { value: true })), /隐藏字段/);
  assert.deepEqual(validateWebSettingsPatch(Object.assign(Object.create(null), { compact: true })), { compact: true });
  assert.equal({}.polluted, undefined);
});

test('处理器拒绝请求包裹注入和缺少settings，构造时要求可读写store', async () => {
  assert.throws(() => createWebSettingsHandler({ get() {} }), /存储/);
  const store = memoryStore();
  const handler = createWebSettingsHandler(store);
  for (const request of [
    { settings: { compact: true }, proxyUrl: 'private' }, {}, [],
    Object.create({ settings: { compact: true } }),
    Object.defineProperty({}, 'settings', { get() { throw new Error('不可执行'); } })
  ]) await assert.rejects(handler(request), /网页设置/);
  assert.equal(store.patches.length, 0);
});

test('网页传输允许settings.set但不开放settings.save/reset与宿主操作', async () => {
  const received = [];
  let calls = 0;
  const send = createWebHostTransport({ endpoint: '/__agy/powertools/rpc' }, {
    location: { origin: 'https://localhost:18898', protocol: 'https:' },
    receive: (id, result) => received.push({ id, result }),
    fetch: async (_url, init) => {
      calls++;
      const request = JSON.parse(init.body);
      assert.equal(request.method, 'settings.set');
      assert.deepEqual(request.settings, { compact: false });
      return new Response(JSON.stringify({ id: request.id, result: publicWebSettings({ compact: false }) }), { headers: { 'Content-Type': 'application/json' } });
    }
  });
  await send(JSON.stringify({ id: 1, method: 'settings.set', settings: { compact: false } }));
  assert.equal(received[0].result.compact, false);
  for (const method of ['settings.save', 'settings.reset', 'proxy.set', 'gateway.start', 'accounts.switch']) {
    await assert.rejects(send(JSON.stringify({ id: 2, method })), /不支持/);
  }
  assert.equal(calls, 1);
});

test('移动bundle初始及默认设置均保留桌面stageUpdates=false且不泄漏私有设置', async () => {
  const value = memoryStore().get();
  const bundle = await createMobileBundle({
    origin: 'https://localhost:18898', targetBundleSource: 'const MobileReact={};let MobilePanel=()=>{};', settings: value
  });
  assert.equal(bundle.settings.stageUpdates, false);
  assert.equal(bundle.settings.contextLimit, 500000);
  assert.ok(bundle.source.includes('"stageUpdates":false'));
  assert.ok(!bundle.source.includes('"stageUpdates":true'));
  for (const secret of ['private-proxy', 'private-token', 'private-worker', 'private-gateway', '/private/cert']) assert.ok(!bundle.source.includes(secret), secret);
  new Script(bundle.source);
});
