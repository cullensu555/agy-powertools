import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, stat, readdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import http2 from 'node:http2';
import { EventEmitter } from 'node:events';
import { createGatewayWebRuntime, readGatewayBundle } from '../lib/gateway-web-runtime.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pt-runtime-test-'));
  const home = join(root, 'home'), dataDir = join(root, 'data'), assetDir = join(root, 'gateway', 'web');
  await mkdir(join(home, '.agyhub'), { recursive: true });
  await writeFile(join(home, '.agyhub', 'config.json'), JSON.stringify({ token: 'fixture-token' }));
  let state = { available: true, web: { running: true, port: 18801 }, ssh_web: { running: true, port: 18802, target: 'fixture-host' } };
  let values = { enabled: true, language: 'zh-CN', sessionSearch: true, proxyPassword: 'fixture-secret' };
  const calls = { controller: [], fetch: [], build: [], local: [], remote: [] };
  const settings = { get: () => values };
  const localHandlers = { 'settings.get': () => settings.get(), state: () => ({ conversationId: 'local-session', privacyMode: true }) };
  const options = {
    home, dataDir, assetDir, appDataDir: join(root, 'app'), settings,
    controller: async input => { calls.controller.push(input); return state; },
    remote: {},
    readCodeHash: async () => 'fixture-code-v1',
    fetchBundle: async input => { calls.fetch.push(input); return `fixture-main-${input.port}`; },
    buildBundle: async input => {
      calls.build.push(input);
      return { source: `if(location.origin===\"https://powertools.invalid\"){${JSON.stringify(input.targetBundleSource)};}` };
    },
    createLocalHandlers: input => { calls.local.push(input); return localHandlers; },
    createRemoteHandlers: input => {
      calls.remote.push(input);
      return { state: () => ({ target: input.target, privacyMode: true }) };
    },
    ...overrides
  };
  const runtime = createGatewayWebRuntime(options);
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  return { root, home, dataDir, assetDir, runtime, calls, settings, localHandlers,
    setState: value => { state = value; }, setSettings: value => { values = value; } };
}
function mockGateway(t, respond, { destroyThrows = false } = {}) {
  const clients = [];
  t.mock.method(http2, 'connect', () => {
    const client = new EventEmitter(), stream = new EventEmitter();
    client.destroyed = false;
    stream.rstCode = 0;
    stream.aborted = false;
    stream.destroyed = false;
    client.destroy = () => {
      client.destroyed = true;
      if (destroyThrows) throw new Error('fixture-destroy');
      client.emit('close');
    };
    client.request = headers => {
      assert.equal(headers[':path'], '/main.js');
      stream.end = () => setImmediate(() => respond(stream, client));
      return stream;
    };
    clients.push(client);
    return client;
  });
  return clients;
}
function completeGateway(stream, source, headers = {}) {
  stream.emit('response', { ':status': 200, ...headers });
  stream.emit('data', Buffer.isBuffer(source) ? source : Buffer.from(source));
  stream.emit('end');
  stream.destroyed = true;
  stream.emit('close');
}

async function rpc(config, scope, method, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: config.socketPath, path: '/__agy/powertools/rpc', method: 'POST', headers: {
      'x-agy-internal-key': config.key, 'x-agy-internal-scope': scope,
      'x-agy-internal-authority': 'fixture.test', origin: 'https://fixture.test',
      'x-agy-powertools': 'web', 'content-type': 'application/json', ...extra
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ id: 1, method, conversationId: 'fixture-session' }));
  });
}

test('runtime 默认关闭，创建和 tick 不访问控制器、数据或资源', async t => {
  const f = await fixture(t);
  await f.runtime.tick();
  assert.equal(f.calls.controller.length, 0);
  assert.equal(f.calls.local.length, 0);
  assert.equal(f.calls.build.length, 0);
  await assert.rejects(stat(f.dataDir), { code: 'ENOENT' });
  assert.deepEqual(f.runtime.status(), { active: false, stopped: false, busy: false, hostReady: false, scopes: [] });
  await f.runtime.stop();
  f.runtime.enable();
  await f.runtime.tick();
  assert.equal(f.runtime.status().active, false);
});

test('启用后发布私有 UDS 和两个独立目标资源，只向构建器传展示设置', async t => {
  const f = await fixture(t);
  f.runtime.enable();
  await f.runtime.tick();
  const configPath = join(f.dataDir, 'web-host.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.match(config.key, /^[a-f0-9]{64}$/);
  assert.equal((await stat(dirname(config.socketPath))).mode & 0o777, 0o700);
  assert.equal((await stat(config.socketPath)).mode & 0o777, 0o600);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  assert.deepEqual(f.calls.fetch, [{ port: 18801, token: 'fixture-token' }, { port: 18802, token: 'fixture-token', timeoutMs: 60000 }]);
  assert.equal(f.calls.local.length, 0);
  for (const [index, scope] of ['web', 'ssh_web'].entries()) {
    const source = await readFile(join(f.assetDir, `powertools-${scope}.js`), 'utf8');
    assert.match(source, /location\.protocol==="https:"/);
    assert.match(source, new RegExp(`fixture-main-${18801 + index}`));
    assert.ok(!source.includes(config.key));
    assert.ok(!source.includes('fixture-token'));
    assert.ok(!source.includes('fixture-secret'));
    assert.equal(f.calls.build[index].settings.autoAllow, false);
    assert.equal(f.calls.build[index].settings.proxyPassword, undefined);
    assert.equal(f.calls.build[index].targetBundlePath, undefined);
  }
  assert.deepEqual(f.runtime.status().scopes, ['web', 'ssh_web']);
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 2);
  await f.runtime.stop();
  await assert.rejects(stat(configPath), { code: 'ENOENT' });
  await assert.rejects(stat(dirname(config.socketPath)), { code: 'ENOENT' });
  assert.equal(f.runtime.status().hostReady, false);
});

test('真实移动 bundle 的 bootstrap 与 nativeSource 来源守卫均兼容 LAN', async t => {
  const { createMobileBundle } = await import('../lib/mobile-bundle.mjs');
  const f = await fixture(t, {
    fetchBundle: async () => 'const MobileReact={};let MobileRoute=()=>{};var MobilePanel=1;',
    buildBundle: createMobileBundle
  });
  f.runtime.enable();
  await f.runtime.tick();
  for (const scope of ['web', 'ssh_web']) {
    const source = await readFile(join(f.assetDir, `powertools-${scope}.js`), 'utf8');
    assert.equal(source.includes('https://powertools.invalid'), false);
    assert.equal(source.match(/location\.protocol==="https:"/g)?.length, 2);
    assert.match(source, /^if\(location\.protocol==="https:"&&window===window\.top\)/);
    assert.match(source, /if\(location\.protocol==="https:" && window===window\.top/);
  }
});

test('内部 RPC 按 scope 绑定本地和 SSH 数据，过滤设置并拒绝危险方法', async t => {
  const f = await fixture(t);
  f.runtime.enable();
  await f.runtime.tick();
  const config = JSON.parse(await readFile(join(f.dataDir, 'web-host.json'), 'utf8'));
  const local = await rpc(config, 'web', 'state');
  assert.equal(local.status, 200);
  assert.equal(local.body.result.conversationId, 'local-session');
  assert.equal(f.calls.local[0].settings, f.settings);
  assert.equal(f.calls.local[0].appDataDir, join(f.root, 'app'));
  const remote = await rpc(config, 'ssh_web', 'state');
  assert.equal(remote.body.result.target, 'fixture-host');
  assert.equal(f.calls.remote.length, 1);
  await rpc(config, 'ssh_web', 'state');
  assert.equal(f.calls.remote.length, 1);
  const settings = await rpc(config, 'web', 'settings.get');
  assert.equal(settings.body.result.proxyPassword, undefined);
  assert.equal(settings.body.result.autoAllow, false);
  assert.equal((await rpc(config, 'web', 'gateway.stop')).status, 400);
  assert.equal((await rpc(config, 'web', 'state', { 'x-agy-internal-key': 'wrong' })).status, 401);
  f.setState({ available: true, ssh_web: { running: true, port: 18802, target: 'second-host' } });
  assert.equal((await rpc(config, 'ssh_web', 'state')).body.result.target, 'second-host');
  assert.equal(f.calls.remote.length, 2);
  f.setState({ available: true, ssh_web: { running: false } });
  assert.equal((await rpc(config, 'ssh_web', 'state')).status, 500);
});

test('一个 scope 构建失败不阻止另一个，下一轮只重试失败资源', async t => {
  let attempts = 0;
  const f = await fixture(t, { fetchBundle: async ({ port }) => {
    if (port === 18801 && ++attempts === 1) throw new Error('fixture-failure');
    return `fixture-main-${port}`;
  } });
  f.runtime.enable();
  await assert.rejects(f.runtime.tick(), /网页资源生成失败/);
  assert.deepEqual(f.runtime.status().scopes, ['ssh_web']);
  assert.equal(f.runtime.status().busy, false);
  await f.runtime.tick();
  assert.equal(attempts, 2);
  assert.equal(f.calls.build.length, 2);
  assert.deepEqual(f.runtime.status().scopes, ['ssh_web', 'web']);
});

test('资源只因公开设置、目标、token 或运行状态变化重新构建', async t => {
  const f = await fixture(t);
  f.runtime.enable();
  await f.runtime.tick();
  f.setSettings({ enabled: true, language: 'zh-CN', sessionSearch: true, proxyPassword: 'changed-secret' });
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 2);
  f.setSettings({ enabled: true, language: 'en', sessionSearch: true });
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 4);
  await writeFile(join(f.home, '.agyhub', 'config.json'), JSON.stringify({ token: 'new-fixture-token' }));
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 6);
  f.setState({ available: true, web: { running: false }, ssh_web: { running: true, port: 18802, target: 'fixture-host' } });
  await f.runtime.tick();
  assert.deepEqual(f.runtime.status().scopes, ['ssh_web']);
  f.setState({ available: true, web: { running: true, port: 18801 }, ssh_web: { running: true, port: 18802, target: 'fixture-host' } });
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 7);
});

test('运行中的 Powertools 源码哈希变化重建两个资源，未变化不重复构建', async t => {
  let codeHash = 'fixture-code-v1';
  const f = await fixture(t, { readCodeHash: async () => codeHash });
  f.runtime.enable();
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 2);
  codeHash = 'fixture-code-v2';
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 4);
  await f.runtime.tick();
  assert.equal(f.calls.build.length, 4);
});

test('网关不可用、legacy 或无运行目标时不创建宿主', async t => {
  const f = await fixture(t);
  f.runtime.enable();
  for (const state of [{ available: false }, { available: true, legacyActive: true }, { available: true, web: { running: false } }]) {
    f.setState(state);
    await f.runtime.tick();
    assert.equal(f.runtime.status().hostReady, false);
  }
  await assert.rejects(stat(f.dataDir), { code: 'ENOENT' });
});

test('并发 tick 复用任务，stop 等待 fetch 完成但不再构建或发布', async t => {
  const entered = deferred(), finish = deferred();
  const f = await fixture(t, { fetchBundle: async () => { entered.resolve(); return finish.promise; } });
  f.runtime.enable();
  const tick = f.runtime.tick();
  assert.equal(f.runtime.tick(), tick);
  await entered.promise;
  let stopped = false;
  const stop = f.runtime.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  finish.resolve('fixture-source');
  await Promise.all([tick, stop]);
  assert.equal(f.calls.build.length, 0);
  assert.deepEqual(await readdir(f.assetDir), []);
  await assert.rejects(stat(join(f.dataDir, 'web-host.json')), { code: 'ENOENT' });
});

test('stop 等待正在构建的资源，构建返回后不落盘', async t => {
  const entered = deferred(), finish = deferred();
  const f = await fixture(t, { buildBundle: async () => { entered.resolve(); return finish.promise; } });
  f.runtime.enable();
  const tick = f.runtime.tick();
  await entered.promise;
  const stop = f.runtime.stop();
  assert.equal(f.runtime.stop(), stop);
  finish.resolve({ source: 'fixture-source' });
  await Promise.all([tick, stop]);
  assert.deepEqual(await readdir(f.assetDir), []);
});

test('宿主启动失败始终 stop 并回收随机目录，下次 tick 可重试', async t => {
  let attempts = 0, stops = 0;
  const directories = [];
  const f = await fixture(t, { createInternalHost: ({ socketPath }) => {
    directories.push(dirname(socketPath));
    return { start: async () => { if (++attempts === 1) throw new Error('fixture-start-failed'); }, stop: async () => { stops++; } };
  } });
  f.runtime.enable();
  await assert.rejects(f.runtime.tick(), /fixture-start-failed/);
  assert.equal(stops, 1);
  await assert.rejects(stat(directories[0]), { code: 'ENOENT' });
  await f.runtime.tick();
  assert.equal(f.runtime.status().hostReady, true);
  await f.runtime.stop();
  assert.equal(stops, 2);
});

test('宿主配置发布失败不泄漏宿主或临时目录', async t => {
  let stops = 0, directory;
  const f = await fixture(t, { createInternalHost: ({ socketPath }) => {
    directory = dirname(socketPath);
    return { start: async () => {}, stop: async () => { stops++; } };
  } });
  await writeFile(f.dataDir, 'fixture-blocked-directory');
  f.runtime.enable();
  await assert.rejects(f.runtime.tick());
  assert.equal(stops, 1);
  assert.equal(f.runtime.status().hostReady, false);
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('启动中 stop 等待宿主关闭，不写配置或资源', async t => {
  const entered = deferred(), finish = deferred();
  let stops = 0, directory;
  const f = await fixture(t, { createInternalHost: ({ socketPath }) => {
    directory = dirname(socketPath);
    return { start: async () => { entered.resolve(); await finish.promise; }, stop: async () => { stops++; } };
  } });
  f.runtime.enable();
  const tick = f.runtime.tick();
  await entered.promise;
  const stop = f.runtime.stop();
  finish.resolve();
  await Promise.all([tick, stop]);
  assert.equal(stops, 1);
  await assert.rejects(stat(f.dataDir), { code: 'ENOENT' });
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('stop 不删除另一实例已经接管的配置', async t => {
  const f = await fixture(t);
  f.runtime.enable();
  await f.runtime.tick();
  const configPath = join(f.dataDir, 'web-host.json');
  await writeFile(configPath, 'fixture-other-owner');
  await f.runtime.stop();
  assert.equal(await readFile(configPath, 'utf8'), 'fixture-other-owner');
});

test('读取器拒绝无效端口与 cookie 注入，不连接真实网关', () => {
  for (const input of [{ port: 0, token: 'fixture' }, { port: 65536, token: 'fixture' }, { port: 18801, token: '' }, { port: 18801, token: 'fixture\r\nheader' }, { port: 18801, token: 'fixture;other=1' }]) {
    assert.throws(() => readGatewayBundle(input), /网关配置无效/);
  }
});

test('读取器接受完整 classic 脚本，有无 Content-Length 均严格解码且不执行', async t => {
  const source = 'const NativeFixture="中文";throw new Error("不能执行");';
  for (const headers of [{}, { 'content-length': String(Buffer.byteLength(source)) }]) {
    await t.test(JSON.stringify(headers), async t => {
      const clients = mockGateway(t, stream => completeGateway(stream, source, headers));
      assert.equal(await readGatewayBundle({ port: 18801, token: 'fixture' }), source);
      assert.equal(clients[0].destroyed, true);
    });
  }
});

test('读取器拒绝 HTTP 200 截断、异常流、无效 UTF-8 和非 classic 脚本', async t => {
  const partial = (stream, client, event) => {
    stream.emit('response', { ':status': 200 });
    stream.emit('data', Buffer.from('const NativeFixture=1;'));
    event(stream, client);
  };
  const cases = [
    ['语法截断', stream => completeGateway(stream, 'const NativeFixture=()=>{')],
    ['长度不符', stream => completeGateway(stream, 'const NativeFixture=1;', { 'content-length': '100' })],
    ['长度非法', stream => completeGateway(stream, 'const NativeFixture=1;', { 'content-length': 'invalid' })],
    ['UTF-8 截断', stream => completeGateway(stream, Buffer.concat([Buffer.from('//'), Buffer.from([0xe4, 0xb8])]))],
    ['module 不支持', stream => completeGateway(stream, 'import value from "fixture";')],
    ['stream reset 带 end', (stream, client) => partial(stream, client, stream => { stream.rstCode = 8; stream.emit('end'); stream.emit('close'); })],
    ['aborted 带 end', (stream, client) => partial(stream, client, stream => { stream.aborted = true; stream.emit('aborted'); stream.emit('end'); stream.emit('close'); })],
    ['stream close 未 end', (stream, client) => partial(stream, client, stream => stream.emit('close'))],
    ['client close 未 end', (stream, client) => partial(stream, client, (_, client) => client.emit('close'))],
    ['stream error', (stream, client) => partial(stream, client, stream => stream.emit('error', new Error('fixture-stream')))],
    ['client error', (stream, client) => partial(stream, client, (_, client) => client.emit('error', new Error('fixture-client')))],
    ['destroyed 带 end', (stream, client) => partial(stream, client, stream => { stream.destroyed = true; stream.emit('end'); stream.emit('close'); })],
    ['end 后 reset', (stream, client) => partial(stream, client, stream => { stream.emit('end'); stream.rstCode = 8; stream.emit('close'); })],
    ['end 后 client error', (stream, client) => partial(stream, client, (stream, client) => { stream.emit('end'); client.emit('error', new Error('fixture-client')); stream.emit('close'); })],
    ['end 后 client close', (stream, client) => partial(stream, client, (stream, client) => { stream.emit('end'); client.emit('close'); stream.emit('close'); })],
    ['client destroyed 带 end', (stream, client) => partial(stream, client, (stream, client) => { client.destroyed = true; stream.emit('end'); stream.emit('close'); })],
    ['非 200', stream => { stream.emit('response', { ':status': 404 }); stream.emit('end'); stream.emit('close'); }]
  ];
  for (const [name, respond] of cases) await t.test(name, async t => {
    mockGateway(t, respond);
    await assert.rejects(readGatewayBundle({ port: 18801, token: 'fixture', timeoutMs: 1000 }), /无法读取目标网页组件/);
  });
  await t.test('destroy 异常', async t => {
    mockGateway(t, stream => completeGateway(stream, 'const NativeFixture=1;'), { destroyThrows: true });
    await assert.rejects(readGatewayBundle({ port: 18801, token: 'fixture' }), /无法读取目标网页组件/);
  });
});

test('截断、超时和 error 下载不覆盖资源或缓存 stamp，下一轮重试完整脚本', async t => {
  for (const failure of ['截断', '超时', 'error']) await t.test(failure, async t => {
    let attempts = 0;
    mockGateway(t, (stream, client) => {
      if (++attempts > 1) { completeGateway(stream, 'const NativeFixture=1;'); return; }
      stream.emit('response', { ':status': 200 });
      stream.emit('data', Buffer.from('const NativeFixture=()=>{'));
      if (failure === '截断') { stream.emit('end'); stream.emit('close'); }
      if (failure === 'error') client.emit('error', new Error('fixture-failure'));
    });
    const f = await fixture(t, { fetchBundle: options => readGatewayBundle({ ...options, timeoutMs: 30 }) });
    f.setState({ available: true, web: { running: true, port: 18801 } });
    await mkdir(f.assetDir, { recursive: true });
    const asset = join(f.assetDir, 'powertools-web.js');
    await writeFile(asset, 'fixture-existing-resource');
    f.runtime.enable();
    await assert.rejects(f.runtime.tick(), /网页资源生成失败/);
    assert.equal(await readFile(asset, 'utf8'), 'fixture-existing-resource');
    assert.deepEqual(await readdir(f.assetDir), ['powertools-web.js']);
    assert.equal(f.calls.build.length, 0);
    assert.deepEqual(f.runtime.status().scopes, []);
    await f.runtime.tick();
    assert.equal(attempts, 2);
    assert.equal(f.calls.build.length, 1);
    assert.match(await readFile(asset, 'utf8'), /const NativeFixture=1/);
    assert.deepEqual(f.runtime.status().scopes, ['web']);
    await f.runtime.tick();
    assert.equal(attempts, 2);
  });
});

test('网页 SSH bridge 独立预算、延迟创建和 stop 幂等关闭，外部 bridge 不归 runtime 所有', async t => {
  let creates = 0, closes = 0;
  const bridge = { close: async () => { closes++; } };
  const f = await fixture(t, { remote: undefined, createRemoteBridge: options => {
    creates++;
    assert.deepEqual(options, { connectTimeoutMs: 10000, requestTimeoutMs: 25000 });
    return bridge;
  } });
  f.runtime.enable();
  await f.runtime.tick();
  assert.equal(creates, 0);
  assert.deepEqual(f.calls.build.map(input => input.scope), ['web', 'ssh_web']);
  const config = JSON.parse(await readFile(join(f.dataDir, 'web-host.json'), 'utf8'));
  await rpc(config, 'web', 'state');
  assert.equal(creates, 0);
  await rpc(config, 'ssh_web', 'state');
  await rpc(config, 'ssh_web', 'state');
  assert.equal(creates, 1);
  assert.equal(f.calls.remote[0].remote, bridge);
  await Promise.all([f.runtime.stop(), f.runtime.stop()]);
  assert.equal(closes, 1);
  const external = await fixture(t, { remote: bridge });
  external.runtime.enable();
  await external.runtime.tick();
  const externalConfig = JSON.parse(await readFile(join(external.dataDir, 'web-host.json'), 'utf8'));
  await rpc(externalConfig, 'ssh_web', 'state');
  await external.runtime.stop();
  assert.equal(closes, 1);
});

test('stop 后未完成的 SSH scope 查询不能新建 bridge', async t => {
  const waiting = deferred(), release = deferred();
  let block = false, creates = 0, handlersForScope;
  const f = await fixture(t, {
    remote: undefined,
    controller: async () => {
      if (block) { waiting.resolve(); await release.promise; }
      return { available: true, web: { running: true, port: 18801 }, ssh_web: { running: true, port: 18802, target: 'fixture-host' } };
    },
    createInternalHost: options => {
      handlersForScope = options.handlersForScope;
      return { start: async () => {}, stop: async () => {} };
    },
    createRemoteBridge: () => { creates++; return { close: async () => {} }; }
  });
  f.runtime.enable();
  await f.runtime.tick();
  block = true;
  const read = assert.rejects(handlersForScope('ssh_web'), /已停用/);
  await waiting.promise;
  await f.runtime.stop();
  release.resolve();
  await read;
  assert.equal(creates, 0);
});

test('native 集成手机开关独立且延迟 import，打包明确包含 runtime 所需模块', async () => {
  const native = await readFile(new URL('../lib/native-host.mjs', import.meta.url), 'utf8');
  assert.match(native, /join\(dataDir, 'web-managed\.json'\)/);
  assert.match(native, /\.enabled === true/);
  assert.match(native, /await import\('\.\/gateway-web-runtime\.mjs'\)/);
  assert.match(native, /setInterval\(webRuntimeTick, 5000\)/);
  assert.match(native, /await webRuntimePending/);
  assert.match(native, /appDataDir: getAppDataDir\(\), settings, controller: gatewayController,\s*\n\s*translateThinking:/);
  const packaging = await readFile(new URL('../lib/package.mjs', import.meta.url), 'utf8');
  for (const name of ['gateway-web-runtime.mjs', 'mobile-bundle.mjs', 'web-internal-host.mjs', 'web-remote-data-handlers.mjs', 'web-ui-settings.mjs', 'vendor/qrcode.cjs']) {
    assert.ok(packaging.includes(`'lib/${name}'`));
  }
});
