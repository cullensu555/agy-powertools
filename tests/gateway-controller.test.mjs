import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayController } from '../lib/gateway-controller.mjs';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('网关状态只显示真实运行链接，不透传口令和pid', async () => {
  const controller = createGatewayController({ run: async args => {
    assert.deepEqual(args, ['status']);
    return { version: '1.3.3', token: 'private', web: { running: false, url: 'hidden' }, ssh_web: { running: true, url: 'https://localhost:18897/' }, ca_trusted: true };
  } });
  const value = await controller({ method: 'gateway.status' });
  assert.equal(value.web.url, '');
  assert.equal(value.ssh_web.url, 'https://localhost:18897/');
  assert.equal(Object.hasOwn(value, 'token'), false);
});

test('启停固定命令，禁用先保存开关再停服务', async () => {
  const calls = [];
  const controller = createGatewayController({ run: async args => { calls.push(args); return { ok: true }; } });
  await controller({ method: 'gateway.setEnabled', kind: 'web', enabled: false });
  assert.deepEqual(calls, [['status'], ['set-enabled', 'web', '0'], ['stop-web']]);
  calls.length = 0;
  await controller({ method: 'gateway.setEnabled', kind: 'ssh_web', enabled: true, target: 'sample-host' });
  assert.deepEqual(calls, [['status'], ['set-enabled', 'ssh_web', '1'], ['start-ssh-web', '--target', 'sample-host']]);
});

test('无效SSH参数不修改配置，未知命令不会落到内核run', async () => {
  let calls = 0;
  const controller = createGatewayController({ run: async () => { calls++; return {}; } });
  await assert.rejects(controller({ method: 'gateway.setEnabled', kind: 'ssh_web', enabled: true, target: '--bad' }), /SSH/);
  await assert.rejects(controller({ method: 'gateway.execute', command: 'run' }), /不支持/);
  assert.equal(calls, 0);
});

test('旧网关运行时拒绝变更，不修改配置或替换服务', async () => {
  const calls = [];
  const controller = createGatewayController({ run: async args => { calls.push(args); return { web: { running: true, current: false } }; } });
  for (const request of [{ method: 'gateway.setEnabled', kind: 'web', enabled: false }, { method: 'gateway.rotateToken' }, { method: 'gateway.reconcile' }]) {
    const result = await controller(request);
    assert.equal(result.ok, false);
    assert.match(result.error, /旧 AgyHub/);
  }
  assert.deepEqual(calls, [['status'], ['status'], ['status']]);
});

test('同安装路径升级前的融合内核不误判为旧App，也不自动重启', async () => {
  const calls = [];
  const controller = createGatewayController({run: async args => { calls.push(args); return {ok: true, web: {running: true, current: false, owned: true}}; }});
  assert.equal((await controller({method: 'gateway.status'})).legacyActive, false);
  calls.length = 0;
  assert.equal((await controller({method: 'gateway.reconcile'})).ok, true);
  assert.ok(calls.every(args => args[0] === 'status'));
});

test('二维码仅从内核当前运行链接本地生成', async () => {
  const controller = createGatewayController({ run: async args => {
    assert.deepEqual(args, ['status']);
    return { web: { running: true, url: 'https://localhost:18898/?t=fixture' } };
  } });
  const value = await controller({ method: 'gateway.qr', kind: 'web', url: 'https://example.com' });
  assert.match(value.dataUrl, /^data:image\/gif;base64,/);
  assert.equal(value.url, 'https://localhost:18898/?t=fixture');
  await assert.rejects(controller({ method: 'gateway.qr', kind: 'ssh_web' }), /先启动/);
});

test('复制只取当前网关链接，不允许客户端指定剪贴板内容', async () => {
  let copied;
  const controller = createGatewayController({run: async () => ({web: {running: true, url: 'https://localhost:18898/?t=fixture'}}), clipboard: async value => { copied = value; }});
  assert.equal((await controller({method: 'gateway.copyLink', kind: 'web', url: 'untrusted'})).ok, true);
  assert.equal(copied, 'https://localhost:18898/?t=fixture');
  await assert.rejects(controller({method: 'gateway.copyLink', kind: 'ssh_web'}), /先启动/);
});

test('没有融合内核时明确不可用，不依赖旧AgyHub安装', async () => {
  const controller = createGatewayController({ binary: '/nonexistent/fusion-gateway' });
  assert.equal((await controller({ method: 'gateway.status' })).available, false);
});

test('网页访问设置位于账号与网络的代理下方，宿主命令已接线', () => {
  const panels = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  assert.ok(panels.indexOf("id:'accounts-web-access'") > panels.indexOf("id:'accounts-proxy'"));
  assert.ok(panels.includes("category:'accounts',custom:true"));
  assert.ok(panels.includes("'data-testid':'agy-web-access'"));
  const host = readFileSync(new URL('../lib/native-host.mjs', import.meta.url), 'utf8');
  assert.ok(host.includes('reply = await gatewayController(request)'));
  assert.ok(host.includes("join(pluginDir, 'lib', 'gateway-cli.mjs')"));
  assert.ok(host.includes("'gateway.trustCert'"));
  assert.ok(host.includes("atomicWriteFile(webManagedPath, JSON.stringify({ enabled: true }))"));
  assert.equal(host.includes("join(pluginDir, 'gateway', 'bin', 'agyhub')"), false);
});

test('gateway.trustCert 转发 trust-cert --json 并给足密码确认超时', async () => {
  const seen = [];
  const controller = createGatewayController({
    run: async (args, timeoutMs) => {
      seen.push({ args, timeoutMs });
      return { ok: true, trusted: true };
    }
  });
  const res = await controller({ method: 'gateway.trustCert' });
  assert.deepEqual(res, { ok: true, trusted: true });
  assert.deepEqual(seen[0].args, ['trust-cert', '--json']);
  assert.ok(seen[0].timeoutMs >= 180000);
});

test('隔离渲染网页访问组件：未运行时开关不为假开态，未信任证书显示一键安装按钮', async () => {
  const panels = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const start = panels.indexOf('    function WebAccessSection(){');
  const end = panels.indexOf('    function NetworkProxySection', start);
  const state = [{ available: true, caTrusted: false, web: { enabled: true, running: false, url: '' }, ssh_web: { enabled: false, running: false, url: '' } }, [], '', false, '', {}, ''];
  const calls = [];
  let index = 0;
  const context = vm.createContext({
    R: { useState: () => { const i = index++; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }]; }, useEffect() {} },
    h: (type, props, ...children) => ({ type, props, children }),
    Uy: 'native-button', XP: 'native-switch', UP: 'native-row', TP: 'native-card', Select: 'native-select', section: (label, node) => node,
    text: zh => zh, URL, navigator: { clipboard: { writeText: async () => {} } },
    env: { request: async (method, payload, timeoutMs) => { calls.push({ method, payload, timeoutMs }); return { ok: true, trusted: true }; } },
    setInterval, clearInterval, confirm: () => false
  });
  const tree = vm.runInContext(panels.slice(start, end) + '\nWebAccessSection()', context);
  const nodes = [];
  const walk = node => { if (Array.isArray(node)) { node.forEach(walk); return; } if (node && typeof node === 'object') { nodes.push(node); (node.children || []).forEach(walk); if (node.props?.rightElement) walk(node.props.rightElement); } };
  walk(tree);
  const toggleWeb = nodes.find(node => node.props?.['data-testid'] === 'agy-web-toggle-web');
  assert.equal(toggleWeb.props.checked, false);
  const installBtn = nodes.find(node => node.type === 'native-button' && node.children?.includes('安装本机证书'));
  assert.ok(installBtn);
  installBtn.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].method, 'gateway.trustCert');
  assert.ok(calls[0].timeoutMs >= 180000);
});

test('隔离渲染网页访问组件，启停发送固定命令并显示证书入口', async () => {
  const panels = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const start = panels.indexOf('    function WebAccessSection(){');
  const end = panels.indexOf('    function NetworkProxySection', start);
  const state = [{ available: true, caTrusted: true, web: { enabled: false, running: true, url: 'https://localhost:18898/' }, ssh_web: { enabled: true, running: true, url: 'https://localhost:18897/' } }, ['sample-host'], 'sample-host', false, '', {}, ''];
  const calls = [];
  let index = 0;
  const context = vm.createContext({
    R: { useState: () => { const i = index++; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }]; }, useEffect() {} },
    h: (type, props, ...children) => ({ type, props, children }),
    Uy: 'native-button', XP: 'native-switch', UP: 'native-row', TP: 'native-card', Select: 'native-select', section: (label, node) => node,
    text: zh => zh, URL, navigator: { clipboard: { writeText: async () => {} } },
    env: { request: async (method, payload) => { calls.push({ method, payload }); return method === 'gateway.status' ? state[0] : { ok: true }; } },
    setInterval, clearInterval, confirm: () => false
  });
  const tree = vm.runInContext(panels.slice(start, end) + '\nWebAccessSection()', context);
  const nodes = [];
  const walk = node => { if (Array.isArray(node)) { node.forEach(walk); return; } if (node && typeof node === 'object') { nodes.push(node); (node.children || []).forEach(walk); if (node.props?.rightElement) walk(node.props.rightElement); } };
  walk(tree);
  assert.ok(nodes.some(node => node.props?.['data-testid'] === 'agy-web-access'));
  // 两栏共用一张根 CA，证书下载统一收口为底部一处（不重复显示两次）
  const certLinks = nodes.filter(node => node.type === 'a' && node.props.href === 'https://localhost:18898/__agy/ca.crt');
  assert.equal(certLinks.length, 1);
  assert.equal(certLinks[0].props['data-testid'], 'agy-web-ca-download');
  assert.ok(nodes.some(node => node.type === 'a' && node.props.href === 'https://localhost:18898/'));
  const select = nodes.find(node => node.type === 'native-select');
  assert.equal(Boolean(select.props.disabled), false);
  const enable = nodes.find(node => node.props?.['data-testid'] === 'agy-web-toggle-web');
  assert.equal(enable.type, 'native-switch');
  assert.equal(Boolean(enable.props.disabled), false);
  enable.props.onCheckedChange(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].method, 'gateway.setEnabled');
  assert.equal(calls[0].payload.kind, 'web');
  assert.equal(calls[0].payload.enabled, true);
});
