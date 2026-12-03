// 开发验收：非默认端口、隔离 HOME；不操作真实登记服务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGatewayController } from '../lib/gateway-controller.mjs';
import { createGatewayWebRuntime } from '../lib/gateway-web-runtime.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { getAppDataDir } from '../lib/session-parser.mjs';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pt-browser-')));
const binary = path.join(home, 'install/gateway/bin/agyhub');
fs.mkdirSync(path.dirname(binary), { recursive: true });
fs.copyFileSync(path.join(root, 'gateway/bin/agyhub'), binary);
fs.chmodSync(binary, 0o755);
const run = args => JSON.parse(execFileSync(binary, args, { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 25000 }));
run(['set-port', 'web', '18898']);
run(['set-port', 'ssh_web', '18897']);
const configPath = path.join(home, '.agyhub/config.json');
const config = JSON.parse(fs.readFileSync(configPath));
config.token = 'mobile-test-only';
fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
const dataDir = path.join(home, '.gemini/antigravity/plugin_data/agy-powertools');
const settings = createSettingsStore(dataDir);
settings.set({ contextRing: true, language: 'zh-CN', macAutoRelaunch: false });
const controller = createGatewayController({ home, binary });
const runtime = createGatewayWebRuntime({ home, dataDir, assetDir: path.join(home, 'install/gateway/web'), appDataDir: getAppDataDir(), settings, controller, remote: {} });
let stopping = false;
const timer = setInterval(() => { void runtime.tick().catch(() => {}); }, 5000);
async function stop() {
  if (stopping) return;
  stopping = true; clearInterval(timer);
  await runtime.stop(); run(['stop-web']);
  console.log('隔离浏览器网关已停止');
}
process.on('SIGTERM', () => { void stop().finally(() => process.exit(0)); });
process.on('SIGINT', () => { void stop().finally(() => process.exit(0)); });
try {
  await controller({ method: 'gateway.setEnabled', kind: 'web', enabled: true });
  runtime.enable(); await runtime.tick();
  console.log('隔离浏览器网关就绪：18898；测试口令为固定公开夹具，无真实凭据');
} catch (error) { await stop(); throw error; }
