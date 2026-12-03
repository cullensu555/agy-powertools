import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewaySupervisor } from '../lib/gateway-supervisor.mjs';
import { createGatewayController } from '../lib/gateway-controller.mjs';

test('默认未接管不执行恢复，停止后不再运行', async () => {
  let managed = false, calls = 0;
  const supervisor = createGatewaySupervisor({ controller: async () => { calls++; return { ok: true }; }, isManaged: () => managed });
  await supervisor.tick(); assert.equal(calls, 0);
  managed = true;
  await supervisor.tick(); assert.equal(calls, 1);
  supervisor.stop(); await supervisor.tick(); assert.equal(calls, 1);
});

test('恢复失败退避，成功后清除失败状态', async () => {
  let clock = 0, fail = true, calls = 0;
  const supervisor = createGatewaySupervisor({ controller: async () => { calls++; if (fail) throw Error('failed'); return { ok: true }; }, isManaged: () => true, now: () => clock });
  await supervisor.tick(); assert.equal(supervisor.status().retryAt, 5000);
  await supervisor.tick(); assert.equal(calls, 1);
  clock = 5000; fail = false;
  await supervisor.tick(); assert.equal(supervisor.status().failures, 0);
});

test('只恢复明确启用且未运行的服务，关闭服务不拉起', async () => {
  const calls = [];
  const controller = createGatewayController({ run: async args => {
    calls.push(args);
    return args[0] === 'status' ? { web: { enabled: false }, ssh_web: { enabled: true, running: false, target: 'sample-host' } } : { ok: true };
  } });
  await controller({ method: 'gateway.reconcile' });
  assert.deepEqual(calls, [['status'], ['status'], ['start-ssh-web', '--target', 'sample-host']]);
});

test('状态查询与用户启停串行执行', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const controller = createGatewayController({ run: async args => {
    calls.push(args[0]);
    if (args[0] === 'status') { await gate; return {}; }
    return { ok: true };
  } });
  const status = controller({ method: 'gateway.status' });
  const stop = controller({ method: 'gateway.setEnabled', kind: 'web', enabled: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['status']);
  release(); await Promise.all([status, stop]);
  assert.deepEqual(calls, ['status', 'status', 'set-enabled', 'stop-web']);
});
