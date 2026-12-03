import qrcode from './vendor/qrcode.cjs';
import { execFile, spawn } from 'node:child_process';

export function writeGatewayClipboard(value) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') { reject(new Error('当前平台不支持原生复制')); return; }
    const child = spawn('/usr/bin/pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => reject(new Error('复制失败，请重试')));
    child.on('close', code => code === 0 ? resolve() : reject(new Error('复制失败，请重试')));
    child.stdin.on('error', () => reject(new Error('复制失败，请重试')));
    child.stdin.end(value);
  });
}
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function createGatewayController({ binary = fileURLToPath(new URL('./gateway-cli.mjs', import.meta.url)), run, home, env = process.env, clipboard = writeGatewayClipboard } = {}) {
  const execute = run || ((args, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const isJsEntry = typeof binary === 'string' && binary.endsWith('.mjs');
    const cmd = isJsEntry ? process.execPath : binary;
    const cmdArgs = isJsEntry ? [binary, ...args] : args;
    execFile(cmd, cmdArgs, { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8', env: { ...env, ...(home ? { HOME: home } : {}) } }, (error, stdout) => {
      // stderr不回传，避免命令诊断包含本机路径或访问口令。
      if (error) { reject(new Error('网关命令执行失败，请检查网关状态')); return; }
      try { resolve(JSON.parse(stdout.trim())); } catch { reject(new Error('网关返回格式无效')); }
    });
  }));
  const dispatch = async request => {
    if (!run && !existsSync(binary)) return { ok: false, available: false, error: '尚未安装融合网关内核' };
    const kind = request.kind === 'web' || request.kind === 'ssh_web' ? request.kind : null;
    if (request.method === 'gateway.setEnabled') {
      if (!kind || typeof request.enabled !== 'boolean') throw new Error('网关开关参数无效');
      if (kind === 'ssh_web' && request.enabled && (typeof request.target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(request.target))) throw new Error('请选择有效的 SSH 主机');
    }
    if (['gateway.setEnabled','gateway.rotateToken','gateway.reconcile'].includes(request.method)) {
      const state = await execute(['status']);
      const legacyActive = ['web','ssh_web'].some(name => (state[name]?.running || state[name]?.starting) && state[name]?.current !== true && state[name]?.owned !== true);
      if (legacyActive) return { ok: false, error: '旧 AgyHub 网关仍在运行，请先退出旧 App 并完成服务迁移' };
    }
    if (request.method === 'gateway.copyLink') {
      if (!kind) throw new Error('访问类型无效');
      const state = await execute(['status']);
      const item = state[kind];
      if (!item?.running || typeof item.url !== 'string' || !item.url.startsWith('https://') || item.url.length > 2048) throw new Error('请先启动网页访问');
      await clipboard(item.url);
      return { ok: true };
    }
    if (request.method === 'gateway.qr') {
      if (!kind) throw new Error('访问类型无效');
      const state = await execute(['status']);
      const item = state[kind];
      if (!item?.running || typeof item.url !== 'string' || !item.url.startsWith('https://') || item.url.length > 2048) throw new Error('请先启动网页访问');
      const code = qrcode(0, 'M');
      code.addData(item.url); code.make();
      return { ok: true, dataUrl: code.createDataURL(4, 16), url: item.url };
    }
    if (request.method === 'gateway.reconcile') {
      const state = await execute(['status']);
      for (const name of ['web', 'ssh_web']) {
        const item = state[name];
        if (!item?.enabled || item.running || item.starting) continue;
        let result;
        if (name === 'web') result = await execute(['start-web']);
        else if (typeof item.target === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(item.target)) result = await execute(['start-ssh-web', '--target', item.target]);
        else continue;
        if (result?.ok !== true) return { ok: false };
      }
      return { ok: true };
    }
    if (request.method === 'gateway.trustCert') {
      // 安装根证书会弹系统密码/Touch ID 授权框，给足 185 秒等待用户确认
      return execute(['trust-cert', '--json'], 185000);
    }
    const commands = { 'gateway.status': ['status'], 'gateway.hosts': ['ssh-hosts'], 'gateway.rotateToken': ['rotate-token'] };
    let args = commands[request.method];
    if (request.method === 'gateway.setEnabled') {
      if (!kind || typeof request.enabled !== 'boolean') throw new Error('网关开关参数无效');
      if (kind === 'ssh_web' && request.enabled && (typeof request.target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(request.target))) throw new Error('请选择有效的 SSH 主机');
      // 禁用持久开关后再停止服务，避免旧守护把用户刚关闭的服务拉起。
      const saved = await execute(['set-enabled', kind, request.enabled ? '1' : '0']);
      if (saved.ok === false) return saved;
      if (kind === 'ssh_web' && request.enabled) {
        if (typeof request.target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(request.target)) throw new Error('请选择有效的 SSH 主机');
        args = ['start-ssh-web', '--target', request.target];
      } else args = [request.enabled ? 'start-web' : kind === 'web' ? 'stop-web' : 'stop-ssh-web'];
    }
    if (!args) throw new Error('不支持此网关操作');
    const result = await execute(args);
    if (request.method !== 'gateway.status') return result;
    const service = value => ({ enabled: value?.enabled === true, running: value?.running === true, starting: value?.starting === true, url: value?.running ? value.url || '' : '', port: value?.port || 0, target: value?.target || '', error: value?.last_error || '' });
    const legacyActive = ['web','ssh_web'].some(name => (result[name]?.running || result[name]?.starting) && result[name]?.current !== true && result[name]?.owned !== true);
    return { ok: true, available: true, legacyActive, version: result.version, web: service(result.web), ssh_web: service(result.ssh_web), caTrusted: result.ca_trusted === true };
  };
  let queue = Promise.resolve();
  return request => {
    const next = queue.then(() => dispatch(request));
    queue = next.catch(() => {});
    return next;
  };
}
