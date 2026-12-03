// 开发验收：非默认端口、隔离 HOME；不操作真实登记服务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http2 from 'node:http2';
import { createGatewayController } from '../lib/gateway-controller.mjs';
import { createGatewayWebRuntime } from '../lib/gateway-web-runtime.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { getAppDataDir } from '../lib/session-parser.mjs';
import { createRemoteTelemetryBridge } from '../lib/ssh-remote.mjs';

export function mobileGatewayProfile(args, realHome = os.homedir()) {
  if (args.some(arg => arg !== '--ssh') || args.length > 1) throw new Error('仅支持可选参数 --ssh');
  if (!args.includes('--ssh')) return { kind: 'web', target: '', settings: { contextRing: true, language: 'zh-CN', macAutoRelaunch: false } };
  let target;
  try { target = JSON.parse(fs.readFileSync(path.join(realHome, '.agyhub/config.json'), 'utf8')).ssh_target; }
  catch { throw new Error('无法读取真实 SSH 网关配置'); }
  if (typeof target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(target)) throw new Error('真实配置中缺少有效的 SSH 目标');
  return {
    kind: 'ssh_web', target,
    settings: createSettingsStore(path.join(realHome, '.gemini/antigravity/plugin_data/agy-powertools')).get()
  };
}

// 验收允许 SSH 大组件有界慢下载；诊断只输出白名单数值，不暴露路径、目标或错误正文。
export function readMobileGatewayBundle({ port, token, timeoutMs = 60000 }, { connect = http2.connect, report = value => console.log(JSON.stringify(value)) } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token || /[\r\n;]/.test(token) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('测试资源读取配置无效');
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let client, timer, settled = false, status = 0, bytes = 0;
    const chunks = [];
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client?.destroy();
      report({ stage: 'bundle-download', outcome, status, bytes, elapsedMs: Date.now() - started });
      if (outcome === 'ok') resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new Error('测试目标组件读取失败'));
    };
    timer = setTimeout(() => finish('timeout'), timeoutMs);
    try {
      client = connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
      client.on('error', () => finish('connection-error'));
      const request = client.request({ ':path': '/main.js', cookie: `agygate=${token}` });
      request.on('response', headers => { if (Number.isInteger(headers[':status'])) status = headers[':status']; });
      request.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 32 * 1024 * 1024) { finish('size-limit'); return; }
        chunks.push(chunk);
      });
      request.on('error', () => finish('stream-error'));
      request.on('end', () => finish(status === 200 ? 'ok' : 'http-error'));
      request.end();
    } catch { finish('connection-error'); }
  });
}

export async function main({ stopAfterReady = false, bundleTimeoutMs = 60000 } = {}) {
  const realHome = os.homedir();
  const profile = mobileGatewayProfile(process.argv.slice(2), realHome);
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  // macOS 系统 tmpdir 很长，SSH ControlPath 会超过 Unix socket 的 104 字节限制。
  const home = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'pt-browser-')));
  const binary = path.join(home, 'install/gateway/bin/agyhub');
  let runtime, remote, timer, stopping, portsIsolated = false, stage = '初始化';
  const run = args => {
    try {
      return JSON.parse(execFileSync(binary, args, {
        env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 25000,
        // SSH 命令诊断可能含目标或私有路径，不转发原始输出。
        stdio: ['ignore', 'pipe', 'pipe']
      }));
    } catch { throw new Error('隔离网关命令失败'); }
  };
  async function stop() {
    if (stopping) return stopping;
    clearInterval(timer);
    stopping = (async () => {
      const failures = [];
      try { await runtime?.stop(); } catch { failures.push('网页宿主'); }
      for (const command of portsIsolated ? ['stop-web', 'stop-ssh-web'] : []) {
        // 不按端口兜底停另一个测试实例，只停本 HOME 登记过的服务。
        const service = command === 'stop-web' ? 'web' : 'ssh_web';
        if (!fs.existsSync(path.join(home, '.agyhub/run', `${service}.json`))) continue;
        try { if (run([command]).ok === false) failures.push(command); }
        catch { failures.push(command); }
      }
      // 现有桥公开的关闭 API 是 close；关闭 stdin 并等待自有 SSH 子进程退出。
      try { await remote?.close(); } catch { failures.push('SSH 数据桥'); }
      if (failures.length) throw new Error('隔离服务清理失败');
      console.log('隔离浏览器网关与 SSH 数据桥已停止');
    })();
    return stopping;
  }
  const onSignal = () => { void stop().then(() => process.exit(0), () => { console.error('隔离服务清理失败'); process.exit(1); }); };
  try {
    if (profile.kind === 'web') {
      // 隔离本机网关仍连接当前上游，只复制认证发现记录；绝不复制网关 run/PID。
      const discovery = path.join(realHome, '.gemini/antigravity/daemon');
      const testDiscovery = path.join(home, '.gemini/antigravity/daemon');
      fs.mkdirSync(testDiscovery, { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(discovery)) {
        if (!/^hub_\d+\.json$/.test(name)) continue;
        const record = JSON.parse(fs.readFileSync(path.join(discovery, name), 'utf8'));
        if (Number.isInteger(record.httpPort) && typeof record.csrfToken === 'string') {
          fs.writeFileSync(path.join(testDiscovery, name), JSON.stringify(record), { mode: 0o600 });
        }
      }
    }
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.copyFileSync(path.join(root, 'gateway/bin/agyhub'), binary);
    fs.chmodSync(binary, 0o755);
    const configPath = path.join(home, '.agyhub/config.json');
    // 先写两个隔离端口；未启动的 web 端口可以已被另一验收实例占用。
    // 禁止用默认端口配置执行 status/stop，以免内核认领真实服务。
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath, JSON.stringify({ web_port: 18898, ssh_web_port: 18897, web_enabled: false, ssh_web_enabled: false }), { mode: 0o600 });
    portsIsolated = true;
    stage = '隔离端口配置';
    run(['set-port', profile.kind, profile.kind === 'web' ? '18898' : '18897']);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.token = 'mobile-test-only';
    if (profile.kind === 'ssh_web') config.ssh_target = profile.target;
    fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const dataDir = path.join(home, '.gemini/antigravity/plugin_data/agy-powertools');
    const settings = createSettingsStore(dataDir);
    stage = '测试展示设置';
    settings.set(profile.settings);
    // HOME 隔离仅用于网关登记；数据桥需要真实 SSH 配置及身份，不复制密钥或运行记录。
    remote = profile.kind === 'ssh_web' ? createRemoteTelemetryBridge({ env: { ...process.env, HOME: realHome } }) : null;
    const controller = createGatewayController({ home, binary, run: args => {
      const result = run(args);
      if (args[0] === 'status') {
        for (const service of ['web', 'ssh_web']) {
          // 内核会将同用户同端口的其他测试实例识别成 legacy；本脚本不接管它。
          if (!fs.existsSync(path.join(home, '.agyhub/run', `${service}.json`))) {
            result[service] = { ...result[service], running: false, starting: false, url: '' };
          }
        }
      }
      return result;
    } });
    runtime = createGatewayWebRuntime({
      home, dataDir, assetDir: path.join(home, 'install/gateway/web'), appDataDir: getAppDataDir(), settings, controller, remote: remote || {},
      fetchBundle: options => readMobileGatewayBundle({ ...options, timeoutMs: bundleTimeoutMs }),
      buildBundle: async options => {
        const started = Date.now();
        try {
          const built = await (await import('../lib/mobile-bundle.mjs')).createMobileBundle(options);
          console.log(JSON.stringify({ stage: 'bundle-build', outcome: 'ok', bytes: Buffer.byteLength(built.source), elapsedMs: Date.now() - started }));
          return built;
        } catch {
          console.log(JSON.stringify({ stage: 'bundle-build', outcome: 'failed', elapsedMs: Date.now() - started }));
          throw new Error('测试手机组件生成失败');
        }
      }
    });
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    stage = '隔离服务启动';
    const result = await controller({ method: 'gateway.setEnabled', kind: profile.kind, enabled: true, ...(profile.kind === 'ssh_web' ? { target: profile.target } : {}) });
    if (result?.ok !== true) throw new Error('隔离网关启动失败');
    stage = '隔离服务就绪';
    const deadline = Date.now() + 60000;
    let state;
    do {
      state = await controller({ method: 'gateway.status' });
      if (state[profile.kind]?.running) break;
      if (!state[profile.kind]?.starting || Date.now() >= deadline) throw new Error('隔离网关未就绪');
      await new Promise(resolve => setTimeout(resolve, 250));
    } while (true);
    stage = '手机资源生成';
    runtime.enable();
    await runtime.tick();
    if (!state[profile.kind]?.running || state[profile.kind].port !== (profile.kind === 'web' ? 18898 : 18897) || (profile.kind === 'ssh_web' && state.web?.running)) throw new Error('隔离网关状态不符合预期');
    if (stopAfterReady) { await stop(); return; }
    timer = setInterval(() => { void runtime.tick().catch(() => {}); }, 5000);
    console.log(`隔离浏览器网关就绪：${profile.kind === 'web' ? 18898 : 18897}；测试口令为固定公开夹具，无真实凭据`);
  } catch {
    await stop();
    throw new Error(`隔离浏览器网关启动失败（${stage}），原始诊断已隐藏`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
