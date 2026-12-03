import { mkdir, mkdtemp, readFile, writeFile, rename, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import http2 from 'node:http2';
import { createWebInternalHost } from './web-internal-host.mjs';
import { publicWebSettings } from './web-ui-settings.mjs';

// 只从已登记的网关读目标 main.js，不接受网页指定路径。
export function readGatewayBundle({ port, token, timeoutMs = 20000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token || /[\r\n;]/.test(token)) throw new Error('网关配置无效');
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
    let settled = false;
    const finish = (error, source) => {
      if (settled) return;
      settled = true; clearTimeout(timer); client.destroy();
      error ? reject(new Error('无法读取目标网页组件')) : resolve(source);
    };
    const timer = setTimeout(() => finish(new Error()), timeoutMs);
    client.on('error', () => finish(new Error()));
    const request = client.request({ ':path': '/main.js', cookie: `agygate=${token}` });
    let status = 0, size = 0;
    const chunks = [];
    request.on('response', headers => { status = headers[':status']; });
    request.on('data', chunk => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) { finish(new Error()); return; }
      chunks.push(chunk);
    });
    request.on('error', () => finish(new Error()));
    request.on('end', () => status === 200 ? finish(null, Buffer.concat(chunks).toString('utf8')) : finish(new Error()));
    request.end();
  });
}

export function createGatewayWebRuntime({
  home, dataDir, assetDir, appDataDir, settings, controller, remote,
  fetchBundle = readGatewayBundle,
  buildBundle = async options => (await import('./mobile-bundle.mjs')).createMobileBundle(options),
  createLocalHandlers = async options => (await import('./web-data-handlers.mjs')).createWebDataHandlers(options),
  createRemoteHandlers = async options => (await import('./web-remote-data-handlers.mjs')).createWebRemoteDataHandlers(options),
  createInternalHost = createWebInternalHost
}) {
  let stopped = false, host = null, active = false, pending = null, stopping = null;
  let hostDirectory = null, hostConfig = null, localHandlers = null;
  const stamps = new Map();
  const remoteHandlers = new Map();
  const configPath = join(dataDir, 'web-host.json');
  const gatewayConfigPath = join(home, '.agyhub', 'config.json');
  const handlersForScope = async scope => {
    if (stopped || !active) throw new Error('网页宿主已停用');
    if (scope === 'web') {
      localHandlers ??= Promise.resolve(createLocalHandlers({ appDataDir, dataDir, settings }));
      try { return await localHandlers; }
      catch (error) { localHandlers = null; throw error; }
    }
    if (scope !== 'ssh_web') throw new Error('网页范围无效');
    const status = await controller({ method: 'gateway.status' });
    const target = status?.ssh_web?.target;
    if (!status?.ssh_web?.running || typeof target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(target)) throw new Error('SSH 网页尚未连接');
    if (!remoteHandlers.has(target)) {
      remoteHandlers.clear();
      remoteHandlers.set(target, Promise.resolve(createRemoteHandlers({ target, remote, dataDir, settings })));
    }
    try { return await remoteHandlers.get(target); }
    catch (error) { remoteHandlers.delete(target); throw error; }
  };
  const publish = async (destination, source) => {
    if (stopped) return false;
    const temporary = destination + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      await writeFile(temporary, source, { mode: 0o600, flag: 'wx' });
      if (stopped) return false;
      await rename(temporary, destination);
      return true;
    } finally { await unlink(temporary).catch(() => {}); }
  };
  const ensureHost = async () => {
    if (host || stopped) return;
    // mkdtemp 创建 0700 私有目录；短路径兼容 macOS Unix socket 长度限制。
    const directory = await mkdtemp(join(tmpdir(), 'ptw-'));
    let next;
    try {
      if (stopped) return;
      const socketPath = join(directory, 'host.sock');
      const internalKey = randomBytes(32).toString('hex');
      next = createInternalHost({ socketPath, internalKey, handlersForScope });
      await next.start();
      if (stopped) return;
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const source = JSON.stringify({ socketPath, key: internalKey });
      if (!await publish(configPath, source)) return;
      host = next; hostDirectory = directory; hostConfig = source;
    } finally {
      if (host !== next || !next) {
        try { await next?.stop(); }
        finally { await rmdir(directory).catch(() => {}); }
      }
    }
  };
  const runTick = async () => {
    const state = await controller({ method: 'gateway.status' });
    if (stopped || !state?.available || state.legacyActive) return;
    for (const scope of ['web', 'ssh_web']) if (!state[scope]?.running) stamps.delete(scope);
    if (!state.web?.running && !state.ssh_web?.running) return;
    await ensureHost();
    if (stopped) return;
    const config = JSON.parse(await readFile(gatewayConfigPath, 'utf8'));
    if (stopped) return;
    await mkdir(assetDir, { recursive: true, mode: 0o700 });
    let failed = false;
    for (const scope of ['web', 'ssh_web']) {
      if (stopped) return;
      const item = state[scope];
      if (!item?.running) continue;
      const uiSettings = publicWebSettings(settings.get());
      const stamp = JSON.stringify([item.port, item.target, config.token, uiSettings]);
      if (stamps.get(scope) === stamp) continue;
      try {
        const targetBundleSource = await fetchBundle({ port: item.port, token: config.token });
        if (stopped) return;
        const built = await buildBundle({ origin: 'https://powertools.invalid', targetBundleSource, settings: uiSettings, dataDir });
        if (stopped) return;
        // 网关已鉴权，同源 HTTPS 守卫兼容 LAN IP 和可信主机名；不注入内部密钥。
        const source = built.source.replaceAll('location.origin===\"https://powertools.invalid\"', 'location.protocol===\"https:\"');
        if (await publish(join(assetDir, `powertools-${scope}.js`), source)) stamps.set(scope, stamp);
      } catch { failed = true; }
    }
    if (failed && !stopped) throw new Error('网页资源生成失败');
  };
  return {
    tick() {
      if (stopped || !active) return Promise.resolve();
      if (pending) return pending;
      pending = runTick().finally(() => { pending = null; });
      return pending;
    },
    enable() { if (!stopped) active = true; },
    stop() {
      if (stopping) return stopping;
      stopped = true; active = false;
      stopping = (async () => {
        await pending?.catch(() => {});
        try { await host?.stop(); }
        finally {
          host = null;
          // 仅回收自己发布的配置，不删除其他 runtime 接管后的配置。
          if (hostConfig && await readFile(configPath, 'utf8').catch(() => null) === hostConfig) await unlink(configPath).catch(() => {});
          if (hostDirectory) await rmdir(hostDirectory).catch(() => {});
          stamps.clear(); remoteHandlers.clear(); localHandlers = null;
        }
      })();
      return stopping;
    },
    status() { return { active, stopped, busy: !!pending, hostReady: !!host, scopes: [...stamps.keys()] }; }
  };
}
