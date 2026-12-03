import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebInternalHost, startWebInternalHost, WEB_INTERNAL_ENDPOINT, WEB_INTERNAL_HEADERS } from '../lib/web-internal-host.mjs';

const origin = 'https://localhost:18898';
const state = { id: 1, method: 'state', conversationId: 'sample' };

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'agy-internal-'));
  await chmod(directory, 0o700);
  const socketPath = join(directory, 'bridge.sock');
  const internalKey = randomBytes(32).toString('hex');
  const calls = [];
  const host = createWebInternalHost({
    socketPath, internalKey,
    handlersForScope: scope => ({
      state: value => { calls.push({ scope, value }); return { scope, conversationId: value.conversationId }; },
      'settings.get': () => ({ language: 'zh-CN', appDataDir: 'hidden', customCssEnabled: true })
    }),
    ...options
  });
  t.after(async () => { await host.stop(); await rm(directory, { recursive: true, force: true }); });
  await host.start();
  return { host, directory, socketPath, internalKey, calls };
}

function invoke(f, { body = state, headers = {}, method = 'POST', path = WEB_INTERNAL_ENDPOINT, chunks } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: f.socketPath, method, path, agent: false,
      headers: {
        'content-type': 'application/json', origin, 'x-agy-powertools': 'web',
        [WEB_INTERNAL_HEADERS.key]: f.internalKey, [WEB_INTERNAL_HEADERS.scope]: 'web',
        [WEB_INTERNAL_HEADERS.authority]: 'localhost:18898', ...headers
      }
    }, res => {
      const parts = [];
      res.on('data', chunk => parts.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(parts).toString('utf8')) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('测试请求超时')));
    if (chunks) { for (const chunk of chunks) req.write(chunk); req.end(); }
    else req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

test('Unix socket 权限、启动幂等和停止生命周期，不暴露 TCP 服务器', async t => {
  const f = await fixture(t);
  assert.equal((await lstat(f.directory)).mode & 0o777, 0o700);
  const socket = await lstat(f.socketPath);
  assert.ok(socket.isSocket());
  assert.equal(socket.mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(f.host), ['start', 'stop']);
  await f.host.start();
  await f.host.stop();
  await f.host.stop();
  await assert.rejects(invoke(f));
  await assert.rejects(f.host.start(), /已停止/);
  await assert.rejects(lstat(f.socketPath), { code: 'ENOENT' });
});

test('每次校验随机内部密钥，认证失败不触达 handlers', async t => {
  const f = await fixture(t);
  for (const key of ['', randomBytes(32).toString('hex'), 'short']) {
    assert.equal((await invoke(f, { headers: { [WEB_INTERNAL_HEADERS.key]: key } })).status, 401);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await invoke(f)).status, 200);
  assert.equal((await invoke(f, { headers: { [WEB_INTERNAL_HEADERS.key]: '' } })).status, 401);
  assert.equal(f.calls.length, 1);
});

test('HTTPS 来源必须规范且与内部 authority 同源', async t => {
  const f = await fixture(t);
  for (const headers of [
    { origin: '' }, { origin: 'http://localhost:18898' },
    { origin: 'https://localhost:18899' }, { origin: `${origin}/` },
    { [WEB_INTERNAL_HEADERS.authority]: 'localhost:18899' },
    { [WEB_INTERNAL_HEADERS.authority]: '' }, { 'x-agy-powertools': '' }
  ]) assert.equal((await invoke(f, { headers })).status, 403);
  assert.equal(f.calls.length, 0);
});

test('只允许固定路径、POST 和白名单方法，参数不决定范围或目录', async t => {
  const f = await fixture(t);
  assert.equal((await invoke(f, { method: 'GET' })).status, 405);
  for (const path of ['/other', `${WEB_INTERNAL_ENDPOINT}?scope=web`]) {
    assert.equal((await invoke(f, { path })).status, 404);
  }
  for (const body of [{ ...state, method: 'file.open' }, { ...state, conversationId: '../other' }, '{']) {
    assert.equal((await invoke(f, { body })).status, 400);
  }
  assert.equal((await invoke(f, { body: { id: 2, method: 'dashboard' } })).status, 501);
  const accepted = await invoke(f, { body: { ...state, scope: 'ssh_web', appDataDir: '/private', host: 'ignored' } });
  assert.equal(accepted.status, 200);
  assert.deepEqual(f.calls, [{ scope: 'web', value: state }]);
});

test('内部请求头仅选择服务端配置的 web/ssh_web 范围', async t => {
  const f = await fixture(t);
  const accepted = await invoke(f, { headers: { [WEB_INTERNAL_HEADERS.scope]: 'ssh_web' }, body: { ...state, scope: 'web' } });
  assert.equal(accepted.body.result.scope, 'ssh_web');
  for (const scope of ['', 'desktop', '../web']) {
    assert.equal((await invoke(f, { headers: { [WEB_INTERNAL_HEADERS.scope]: scope } })).status, 403);
  }
  const webOnly = await fixture(t, { scopes: ['web'] });
  assert.equal((await invoke(webOnly, { headers: { [WEB_INTERNAL_HEADERS.scope]: 'ssh_web' } })).status, 403);
  assert.equal(webOnly.calls.length, 0);
});

test('settings/state 正常返回，settings 不泄漏桌面配置', async t => {
  const f = await fixture(t);
  assert.deepEqual((await invoke(f)).body, { id: 1, result: { scope: 'web', conversationId: 'sample' } });
  const settings = await invoke(f, { body: { id: 2, method: 'settings.get' } });
  assert.equal(settings.status, 200);
  assert.equal(settings.body.result.language, 'zh-CN');
  assert.equal(settings.body.result.customCssEnabled, false);
  assert.ok(!Object.hasOwn(settings.body.result, 'appDataDir'));
  assert.equal(settings.headers['cache-control'], 'no-store');
});

test('请求限制 32768 字节，响应限制 1 MiB，异常不暴露内部路径', async t => {
  const f = await fixture(t, { handlersForScope: () => ({
    state: () => 'x'.repeat(1024 * 1024), dashboard: () => { throw new Error('/private/hidden'); }
  }) });
  assert.equal((await invoke(f, { body: 'x'.repeat(32769), headers: { 'content-length': 32769 } })).status, 413);
  assert.equal((await invoke(f, { chunks: ['x'.repeat(16384), 'x'.repeat(16385)] })).status, 413);
  assert.equal((await invoke(f)).status, 413);
  const failed = await invoke(f, { body: { id: 3, method: 'dashboard' } });
  assert.deepEqual(failed.body, { error: '数据读取失败' });
  assert.equal(failed.status, 500);
});

test('超时取消响应并向只读 handler 传递中止信号', async t => {
  let signal;
  const f = await fixture(t, { timeoutMs: 80, handlersForScope: () => ({ state: (_, context) => {
    signal = context.signal;
    return new Promise(() => {});
  } }) });
  assert.equal((await invoke(f)).status, 504);
  assert.equal(signal.aborted, true);
});

test('SSH 超时按已认证 scope 独立选择，正文 scope 不能扩大本地预算', async t => {
  const f = await fixture(t, { timeoutMs: 30, sshTimeoutMs: 150, handlersForScope: () => ({
    state: () => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 70))
  }) });
  assert.equal((await invoke(f, { body: { ...state, scope: 'ssh_web' } })).status, 504);
  assert.equal((await invoke(f, { headers: { [WEB_INTERNAL_HEADERS.scope]: 'ssh_web' } })).status, 200);
});

test('配置边界拒绝 TCP 地址、短密钥、任意范围及无界超时', () => {
  const options = { socketPath: join(tmpdir(), 'unused.sock'), internalKey: randomBytes(32).toString('hex'), handlersForScope: () => ({}) };
  for (const patch of [{ socketPath: 'localhost:1234' }, { internalKey: 'short' }, { scopes: ['desktop'] },
    { scopes: [] }, { timeoutMs: 0 }, { timeoutMs: 30001 }, { sshTimeoutMs: 0 }, { sshTimeoutMs: 40001 }, { handlersForScope: null }]) {
    assert.throws(() => createWebInternalHost({ ...options, ...patch }), { message: '内部宿主配置无效' });
  }
});

test('缺失或非 700 父目录拒绝，既有文件及 socket 不覆盖', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-internal-'));
  await chmod(directory, 0o700);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'bridge.sock');
  const options = { socketPath, internalKey: randomBytes(32).toString('hex'), handlersForScope: () => ({}) };
  await writeFile(socketPath, 'existing');
  const occupied = createWebInternalHost(options);
  await assert.rejects(occupied.start(), { message: '内部宿主启动失败' });
  await occupied.stop();
  assert.equal(await readFile(socketPath, 'utf8'), 'existing');
  await rm(socketPath);
  const existing = createNetServer();
  await new Promise((resolve, reject) => { existing.once('error', reject); existing.listen(socketPath, resolve); });
  try {
    await assert.rejects(startWebInternalHost(options), { message: '内部宿主启动失败' });
    assert.ok((await lstat(socketPath)).isSocket());
  } finally { await new Promise(resolve => existing.close(resolve)); }
  await chmod(directory, 0o755);
  await assert.rejects(startWebInternalHost(options), { message: '内部宿主启动失败' });
  await assert.rejects(startWebInternalHost({ ...options, socketPath: join(directory, 'missing', 'bridge.sock') }), { message: '内部宿主启动失败' });
});
