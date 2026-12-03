import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Script, runInNewContext } from 'node:vm';
import { createMobileBundle, WEB_HOST_STARTUP_METHODS } from '../lib/mobile-bundle.mjs';
import { publicWebSettings, WEB_UI_SETTING_KEYS } from '../lib/web-ui-settings.mjs';
import { createWebDataHandlers } from '../lib/web-data-handlers.mjs';
import { createWebHostHandler, validateWebHostRequest } from '../lib/web-host-handler.mjs';
import { createWebHostTransport } from '../lib/web-host-transport.mjs';

const origin = 'https://localhost:18898';
const secrets = { proxyUrl: 'http://secret-user:secret-pass@private-proxy:8080', proxyBypass: 'private-host', syncDir: '/private/sync', syncSshHosts: 'private-ssh', credentials: { token: 'secret-token' }, externalWorkerTarget: 'private-target', betaAiModel: 'private-model' };
const settings = { ...secrets, enabled: true, contextRing: true, speedStats: true, language: 'zh-CN', pricingMode: 'standard', sessionSearch: true, autoAllow: true, multiAccount: true, autoInstallUpdates: true };

function assertPublic(value) {
  for (const key of Object.keys(secrets)) assert.equal(Object.hasOwn(value, key), false, key);
  assert.equal(value.contextRing, true);
  assert.equal(value.autoAllow, false);
  assert.equal(value.multiAccount, false);
  assert.equal(value.autoInstallUpdates, false);
}

test('公开UI设置仅复制明确展示字段并校验类型，不复制凭据或对象', () => {
  const value = publicWebSettings(settings);
  assertPublic(value);
  const invalid = publicWebSettings({ contextRing: secrets.credentials, customFont: '</script>', language: 'bad', currency: { token: 'secret-token' } });
  assert.equal(invalid.contextRing, true);
  assert.equal(invalid.customFont, '');
  assert.equal(invalid.currency, 'USD');
  assert.ok(!JSON.stringify(invalid).includes('secret-token'));
  assert.ok(!WEB_UI_SETTING_KEYS.includes('proxyUrl'));
});

test('移动bundle实际复用nativeSource和原生圆环，按目标bundle提取声明', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pt-mobile-'));
  const bundle = await createMobileBundle({ origin, dataDir, settings, targetBundleSource: 'const MobileReact={};let MobileRoute=()=>{};var MobilePanel=1;' });
  assert.deepEqual(bundle.declaredNames, ['MobileReact', 'MobileRoute', 'MobilePanel']);
  assert.match(bundle.targetBundleHash, /^[a-f0-9]{64}$/);
  assertPublic(bundle.settings);
  const ui = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  assert.ok(bundle.source.includes(ui));
  assert.ok(bundle.source.includes('__agyResolveNativeBindings(["MobileReact","MobileRoute","MobilePanel"])'));
  assert.ok(bundle.source.includes('globalThis.__agyWebHostTransport={"endpoint":"/__agy/powertools/rpc","scope":"web"}'));
  assert.ok(bundle.source.includes('!globalThis.createFileRoute'));
  for (const value of ['secret-user', 'secret-pass', 'private-proxy', 'private-ssh', 'secret-token', 'private-target', 'private-model']) assert.ok(!bundle.source.includes(value), value);
  new Script(bundle.source);
  const foreign = { location: { origin: 'https://example.com' }, window: {} };
  runInNewContext(bundle.source, foreign);
  assert.equal(foreign.__agyWebHostTransport, undefined);
  assert.equal(foreign.__agyInitialSettings, undefined);
  const window = {}; window.top = window;
  const retry = [];
  const awaitingRoute = { location: { origin }, window, document: { head: {}, body: {} }, ReactDOM: { createRoot() {} }, setTimeout: (fn, delay) => retry.push({ fn, delay }) };
  runInNewContext(bundle.source, awaitingRoute);
  assert.equal(awaitingRoute.__agyNativeBootPending, true);
  assert.equal(retry.length, 1);
  assert.equal(retry[0].delay, 100);
  assert.equal(awaitingRoute.__agyPowertools, undefined);
});

test('移动 bootstrap scope 由构建配置显式给出，不由目标源码推导', async () => {
  const bundle = await createMobileBundle({ origin, scope: 'ssh_web', targetBundleSource: 'const MobileReact={};' });
  assert.ok(bundle.source.includes('globalThis.__agyWebHostTransport={"endpoint":"/__agy/powertools/rpc","scope":"ssh_web"}'));
  await assert.rejects(createMobileBundle({ origin, scope: 'desktop', targetBundleSource: 'const A=1;' }), /范围无效/);
});

test('移动bundle拒绝非固定HTTPS来源与缺失目标声明', async () => {
  for (const origin of ['http://localhost:18898', 'https://localhost:18898/path', 'https://user:pass@localhost:18898']) {
    await assert.rejects(createMobileBundle({ origin, targetBundleSource: 'const A=1;' }), /HTTPS/);
  }
  await assert.rejects(createMobileBundle({ origin, targetBundleSource: '' }), /目标页面/);
  await assert.rejects(createMobileBundle({ origin, targetBundleSource: '/* no declarations */' }), /未声明/);
});

test('真实网页数据层启动settings.get随后state完成，不启动监听器', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pt-mobile-contract-'));
  const handlers = createWebDataHandlers({ appDataDir: root, dataDir: root, settings: { get: () => settings }, parse: conversationId => ({ conversationId, turns: [], requests: [], telemetry: { inputTokens: 100 } }) });
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers });
  const received = [];
  const send = createWebHostTransport({ endpoint: '/__agy/powertools/rpc' }, {
    location: { origin, protocol: 'https:' }, receive: (id, result) => received.push({ id, result }),
    fetch: async (url, init) => {
      assert.equal(new URL(url).origin, origin);
      const req = Readable.from([init.body]);
      Object.assign(req, { url: '/__agy/powertools/rpc', method: 'POST', headers: { origin, 'x-agy-powertools': 'web', 'content-type': 'application/json' } });
      const res = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } };
      await handler(req, res);
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
  });
  assert.deepEqual(WEB_HOST_STARTUP_METHODS, ['settings.get', 'state']);
  await send(JSON.stringify({ id: 1, method: 'settings.get', credentials: secrets.credentials }));
  await send(JSON.stringify({ id: 2, method: 'state', conversationId: 'sample' }));
  assertPublic(received[0].result);
  assert.equal(received[1].result.conversationId, 'sample');
  assertPublic(received[1].result.settings);
  assert.deepEqual(received[1].result.settings, received[0].result);
  assert.deepEqual(validateWebHostRequest({ id: 1, method: 'settings.get', settings, appDataDir: '/private' }), { id: 1, method: 'settings.get' });
});

test('settings.get即使接线到未过滤处理器也由HTTP边界过滤', async () => {
  const handler = createWebHostHandler({ origin, authenticate: () => true, handlers: { 'settings.get': () => settings, state: () => ({ conversationId: 'sample', settings }) } });
  const req = Readable.from([JSON.stringify({ id: 1, method: 'settings.get' })]);
  Object.assign(req, { url: '/__agy/powertools/rpc', method: 'POST', headers: { origin, 'x-agy-powertools': 'web', 'content-type': 'application/json' } });
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  await handler(req, res);
  assert.equal(res.status, 200);
  assertPublic(JSON.parse(res.body).result);
  const stateReq = Readable.from([JSON.stringify({ id: 2, method: 'state', conversationId: 'sample' })]);
  Object.assign(stateReq, { url: req.url, method: req.method, headers: req.headers });
  await handler(stateReq, res);
  assert.equal(res.status, 200);
  assertPublic(JSON.parse(res.body).result.settings);
});
