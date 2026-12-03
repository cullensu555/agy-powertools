import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_SSH_WEB_PORT,
  DEFAULT_WEB_PORT,
  GatewayConfig,
  SCHEMA,
  gatewayConfigPath,
  genToken,
  isPortFree,
  pickPort,
  salvageNum,
  salvageStr,
  tcpListening,
} from '../lib/gateway-config.mjs';

function withTempHome(fn) {
  const home = mkdtempSync(join(os.tmpdir(), 'agy-cfg-'));
  try {
    return fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('默认配置与 Rust Config::default 完全一致', () => {
  const cfg = GatewayConfig.default();
  assert.deepEqual(cfg.toJSON(), {
    web_port: 8898,
    token: '',
    web_enabled: true,
    ssh_enabled: false,
    ssh_web_enabled: false,
    ssh_web_port: 8897,
    ssh_target: '',
    zh_enabled: false,
    usage_enabled: true,
    schema: 2,
  });
  assert.equal(DEFAULT_WEB_PORT, 8898);
  assert.equal(DEFAULT_SSH_WEB_PORT, 8897);
  assert.equal(SCHEMA, 2);
});

test('配置文件不存在时 load 返回默认配置且不落盘', () => {
  withTempHome(home => {
    const cfg = GatewayConfig.load({ home });
    assert.equal(cfg.web_port, 8898);
    assert.equal(cfg.token, '');
    assert.equal(cfg.schema, 2);
    assert.throws(() => statSync(gatewayConfigPath({ home })));
  });
});

test('save 保证非空口令、原子落盘且权限收紧为 0700/0600', () => {
  withTempHome(home => {
    const cfg = GatewayConfig.default({ home });
    cfg.web_port = 18898;
    cfg.ssh_web_port = 18897;
    cfg.ssh_target = 'dev-box';
    cfg.save();

    // 调用 save() 本身克隆并补 token，落盘必须有合法 16 位十六进制口令
    const filePath = gatewayConfigPath({ home });
    const saved = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.match(saved.token, /^[0-9a-f]{16}$/);
    assert.equal(saved.web_port, 18898);
    assert.equal(saved.ssh_web_port, 18897);
    assert.equal(saved.ssh_target, 'dev-box');

    if (process.platform !== 'win32') {
      assert.equal(statSync(join(home, '.agyhub')).mode & 0o777, 0o700);
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
    }

    const reloaded = GatewayConfig.load({ home });
    assert.equal(reloaded.token, saved.token);
    assert.equal(reloaded.web_port, 18898);
    assert.equal(reloaded.ssh_web_port, 18897);
    assert.equal(reloaded.ssh_target, 'dev-box');
  });
});

test('老配置迁移：缺 schema 或 schema < 2 时强制关闭 ssh_enabled 且保留其他字段', () => {
  withTempHome(home => {
    const dir = join(home, '.agyhub');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        web_port: 18898,
        token: 'abcdef0123456789',
        ssh_enabled: true,
        zh_enabled: true,
      }),
    );

    const cfg = GatewayConfig.load({ home });
    assert.equal(cfg.ssh_enabled, false);
    assert.equal(cfg.schema, 2);
    assert.equal(cfg.web_port, 18898);
    assert.equal(cfg.token, 'abcdef0123456789');
    assert.equal(cfg.zh_enabled, true);
    // 缺失字段按 serde 缺省值补齐
    assert.equal(cfg.web_enabled, true);
    assert.equal(cfg.usage_enabled, true);
    assert.equal(cfg.ssh_web_enabled, false);
    assert.equal(cfg.ssh_web_port, 8897);
  });
});

test('schema >= 2 的配置保留用户的 ssh_enabled = true', () => {
  withTempHome(home => {
    const dir = join(home, '.agyhub');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        token: 'abcdef0123456789',
        ssh_enabled: true,
        schema: 2,
      }),
    );

    const cfg = GatewayConfig.load({ home });
    assert.equal(cfg.ssh_enabled, true);
    assert.equal(cfg.schema, 2);
  });
});

test('损坏的配置会备份一次、抢救口令/端口/target 并立即写回修复', () => {
  withTempHome(home => {
    const dir = join(home, '.agyhub');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'config.json');
    const brokenContent =
      '{\n  "web_port": 19900,\n  "token": "deadbeef12345678",\n  "ssh_web_port": 19901,\n  "ssh_target": "workstation",\n  "web_enabled": tru';
    writeFileSync(filePath, brokenContent);

    const logs = [];
    const cfg = GatewayConfig.load({ home, stderr: msg => logs.push(msg) });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /配置文件解析失败/);

    assert.equal(cfg.token, 'deadbeef12345678');
    assert.equal(cfg.web_port, 19900);
    assert.equal(cfg.ssh_web_port, 19901);
    assert.equal(cfg.ssh_target, 'workstation');
    assert.equal(cfg.schema, 2);

    // 坏文件已备份到 config.json.broken
    const bakPath = join(dir, 'config.json.broken');
    assert.equal(readFileSync(bakPath, 'utf8'), brokenContent);

    // 抢救到有效口令后已写回修好的配置，再次 load 不会重复报错
    const logs2 = [];
    const reloaded = GatewayConfig.load({ home, stderr: msg => logs2.push(msg) });
    assert.equal(logs2.length, 0);
    assert.equal(reloaded.token, 'deadbeef12345678');
    assert.equal(reloaded.web_port, 19900);

    // 再次破坏文件时，已有 .broken 备份不会被覆盖
    writeFileSync(filePath, '{"web_port": "bad-type"}');
    GatewayConfig.load({ home, stderr: () => {} });
    assert.equal(readFileSync(bakPath, 'utf8'), brokenContent);
  });
});

test('损坏配置未抢救到合法口令时：拒绝短口令/非 hex 口令且不覆写原文件', () => {
  withTempHome(home => {
    const dir = join(home, '.agyhub');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'config.json');
    const raw = '{"token": "not-hex-xyz", "web_port": 80, "ssh_web_port": 18999';
    writeFileSync(filePath, raw);

    const cfg = GatewayConfig.load({ home, stderr: () => {} });
    assert.equal(cfg.token, '');
    // < 1024 的端口和截断未闭合的端口均不采信
    assert.equal(cfg.web_port, 8898);
    assert.equal(cfg.ssh_web_port, 8897);
    // 无有效 token 时不覆盖原损坏文件
    assert.equal(readFileSync(filePath, 'utf8'), raw);
  });
});

test('salvageStr / salvageNum 严格拒绝截断值、转义串与低端口', () => {
  assert.equal(salvageStr('{"token": "a1b2c3d4"}', 'token'), 'a1b2c3d4');
  assert.equal(salvageStr('{"token": "a1b2', 'token'), null);
  assert.equal(salvageStr('{"token": "a1\\"b2"}', 'token'), null);
  assert.equal(salvageStr('{"token": ""}', 'token'), null);

  assert.equal(salvageNum('{"web_port": 18898, "x": 1}', 'web_port'), 18898);
  assert.equal(salvageNum('{"web_port": 18898}', 'web_port'), 18898);
  assert.equal(salvageNum('{"web_port": 18898', 'web_port'), null);
  assert.equal(salvageNum('{"web_port": 443,}', 'web_port'), null);
  assert.equal(salvageNum('{"web_port": 70000,}', 'web_port'), null);
});

test('normalize 校正 0 端口与两服务端口冲突，portOf 返回对应端口', () => {
  const cfg = GatewayConfig.default();
  cfg.web_port = 0;
  cfg.ssh_web_port = 0;
  assert.equal(cfg.normalize(), true);
  assert.equal(cfg.portOf('web'), 8898);
  assert.equal(cfg.portOf('ssh_web'), 8897);
  assert.equal(cfg.normalize(), false);

  // web_port 恰好占了 8897 时，ssh_web_port 顺延避开
  cfg.web_port = 8897;
  cfg.ssh_web_port = 8897;
  assert.equal(cfg.normalize(), true);
  assert.equal(cfg.ssh_web_port, 8898);

  assert.throws(() => cfg.portOf('other'), /未知的服务类型/);
});

test('ensureToken 与 rotateToken 持久化且每次生成 16 位十六进制随机串', () => {
  withTempHome(home => {
    const cfg = GatewayConfig.default({ home });
    const t1 = cfg.ensureToken();
    assert.match(t1, /^[0-9a-f]{16}$/);
    assert.equal(cfg.ensureToken(), t1);
    assert.equal(GatewayConfig.load({ home }).token, t1);

    const t2 = cfg.rotateToken();
    assert.match(t2, /^[0-9a-f]{16}$/);
    assert.notEqual(t2, t1);
    assert.equal(GatewayConfig.load({ home }).token, t2);
  });

  const sample = new Set(Array.from({ length: 16 }, () => genToken()));
  assert.equal(sample.size, 16);
});

test('isPortFree 双步校验：同时拦截 0.0.0.0 占用与仅 127.0.0.1 占用', async () => {
  assert.equal(await isPortFree(0), false);
  assert.equal(await isPortFree(-1), false);
  assert.equal(await isPortFree(70000), false);

  // 场景 1：仅监听 127.0.0.1（macOS 下 0.0.0.0 bind 可能不报错，必须靠回环连接拦住）
  const loopbackServer = net.createServer();
  await new Promise((resolve, reject) => {
    loopbackServer.once('error', reject);
    loopbackServer.listen(0, '127.0.0.1', resolve);
  });
  const loopbackPort = loopbackServer.address().port;
  try {
    assert.equal(await tcpListening(loopbackPort), true);
    assert.equal(await isPortFree(loopbackPort), false);
  } finally {
    await new Promise(resolve => loopbackServer.close(resolve));
  }
  assert.equal(await isPortFree(loopbackPort), true);

  // 场景 2：监听 0.0.0.0
  const anyServer = net.createServer();
  await new Promise((resolve, reject) => {
    anyServer.once('error', reject);
    anyServer.listen(0, '0.0.0.0', resolve);
  });
  const anyPort = anyServer.address().port;
  try {
    assert.equal(await isPortFree(anyPort), false);
    const picked = await pickPort(anyPort, anyPort + 1);
    assert.notEqual(picked, anyPort);
    assert.notEqual(picked, anyPort + 1);
    assert.ok(picked > anyPort + 1 && picked <= anyPort + 100);
  } finally {
    await new Promise(resolve => anyServer.close(resolve));
  }
});

test('pickPort 避开 avoid、支持 0 兜底默认端口、无空闲时退回 preferred', async () => {
  const p1 = await pickPort(20000, 20000, { checkPortFree: async p => p >= 20000 });
  assert.equal(p1, 20001);

  const p2 = await pickPort(0, 8898, { checkPortFree: async p => p === 8899 });
  assert.equal(p2, 8899);

  const p3 = await pickPort(30000, 0, { checkPortFree: async () => false });
  assert.equal(p3, 30000);
});
