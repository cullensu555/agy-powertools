import test from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  CA_CERT,
  CA_KEY,
  SRV_CERT,
  SRV_KEY,
  caFingerprint,
  createDynamicTlsContext,
  ensureCerts,
  existingCaFingerprint,
  generateCa,
  ifaceRank,
  localIps,
  sanCoversIps,
} from '../lib/gateway-cert.mjs';
import { installTrust, isTrusted } from '../lib/gateway-trust.mjs';

async function withTempDir(fn) {
  const dir = mkdtempSync(join(os.tmpdir(), 'agy-cert-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('cert: 网卡优先级排序 en0 优于 utun/bridge 和 link-local', () => {
  assert.equal(ifaceRank('en0', '192.0.2.10'), 0);
  assert.equal(ifaceRank('utun3', '198.51.100.1'), 5);
  assert.equal(ifaceRank('bridge100', '198.51.100.2'), 5);
  assert.equal(ifaceRank('en1', '169.254.1.5'), 9);

  const ips = localIps({
    lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    utun0: [{ family: 'IPv4', internal: false, address: '198.51.100.9' }],
    en0: [{ family: 'IPv4', internal: false, address: '192.0.2.20' }],
    en1: [{ family: 'IPv4', internal: false, address: '169.254.12.34' }],
  });
  assert.deepEqual(ips, ['127.0.0.1', '192.0.2.20', '198.51.100.9', '169.254.12.34']);
});

test('cert: 生成 CA 与服务器证书、验证签名链、复用 CA、IP 变化重签且并发互斥一致', async () => {
  await withTempDir(async dir => {
    const ipsA = ['127.0.0.1', '192.0.2.11'];
    // 并发调用 ensureCerts，必须通过 O_EXCL 锁串行化并得到同一张 CA
    const [b1, b2] = await Promise.all([
      ensureCerts(dir, { ips: ipsA, disableLegacyLookup: true }),
      ensureCerts(dir, { ips: ipsA, disableLegacyLookup: true }),
    ]);

    assert.equal(b1.caFingerprint, b2.caFingerprint);
    assert.match(b1.caFingerprint, /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/);
    assert.equal(existingCaFingerprint(dir), b1.caFingerprint);
    assert.equal(caFingerprint(b1.caPem), b1.caFingerprint);

    // 验证 X.509 签名链与 SAN
    const caX509 = new X509Certificate(b1.caPem);
    const srvX509 = new X509Certificate(b1.certPem);
    assert.equal(caX509.ca, true);
    assert.equal(srvX509.ca, false);
    assert.equal(srvX509.verify(caX509.publicKey), true);
    assert.equal(sanCoversIps(b1.certPem, ipsA), true);

    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, CA_KEY)).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, SRV_KEY)).mode & 0o777, 0o600);
    }

    // 相同 IP 再次调用不重签
    const b3 = await ensureCerts(dir, { ips: ipsA, disableLegacyLookup: true });
    assert.equal(b3.reissued, false);
    assert.equal(b3.caFingerprint, b1.caFingerprint);

    // 换 Wi-Fi（新 IP）只重签服务器证书，根 CA 绝对不能换
    const ipsB = ['127.0.0.1', '192.0.2.22'];
    const b4 = await ensureCerts(dir, { ips: ipsB, disableLegacyLookup: true });
    assert.equal(b4.reissued, true);
    assert.equal(b4.caFingerprint, b1.caFingerprint);
    assert.equal(sanCoversIps(b4.certPem, ipsB), true);
    assert.equal(new X509Certificate(b4.certPem).verify(caX509.publicKey), true);

    // 热替换 TLS SecureContext 可正常切换
    const dyn = createDynamicTlsContext(b1);
    const ctx1 = dyn.getContext();
    dyn.replace(b4);
    assert.notEqual(dyn.getContext(), ctx1);
  });
});

test('cert: 优先复用旧版 .agy-certs 中的根 CA 而不新造 CA', async () => {
  await withTempDir(async root => {
    const legacyDir = join(root, 'legacy');
    const targetDir = join(root, 'certs');
    mkdirSync(legacyDir, { recursive: true });
    const oldCa = await generateCa();
    const oldFp = caFingerprint(oldCa.certPem);
    writeFileSync(join(legacyDir, CA_CERT), oldCa.certPem);
    writeFileSync(join(legacyDir, CA_KEY), oldCa.keyPem);

    const bundle = await ensureCerts(targetDir, {
      ips: ['127.0.0.1', '192.0.2.33'],
      legacyCertsDir: legacyDir,
    });
    assert.equal(bundle.caFingerprint, oldFp);
    assert.equal(existingCaFingerprint(targetDir), oldFp);
  });
});

test('cert: 旧版 Rust flock 遗留的空 .lock 文件不会阻塞 JS 证书生成与复用', async () => {
  await withTempDir(async dir => {
    // 模拟 Rust 版遗留在 certs/ 下的 0 字节 .lock 文件
    writeFileSync(join(dir, '.lock'), '');
    const started = Date.now();
    const bundle = await ensureCerts(dir, { ips: ['127.0.0.1'], disableLegacyLookup: true });
    assert.ok(bundle.caFingerprint);
    assert.ok(Date.now() - started < 5000, '不应被旧版 .lock 阻塞');
  });
});

test('trust: verify-cert 校验信任状态，用户取消密码框时不二次弹窗', async () => {
  await withTempDir(async dir => {
    assert.equal(await isTrusted(dir, { platform: 'darwin' }), false);

    writeFileSync(join(dir, CA_CERT), 'ca');
    writeFileSync(join(dir, SRV_CERT), 'srv');

    // 已受信任时直接短路，不调 add-trusted-cert
    const calls1 = [];
    const ok1 = await installTrust(dir, false, {
      platform: 'darwin',
      log: () => {},
      outputTimeout: async (cmd, args) => {
        calls1.push([cmd, args[0]]);
        return { ok: true, status: 0, stdoutText: '', stderrText: '' };
      },
    });
    assert.equal(ok1, true);
    assert.ok(calls1.every(([, sub]) => sub === 'verify-cert'));

    // 用户取消登录钥匙串弹窗时，不得继续弹系统钥匙串密码框
    const addCalls = [];
    const ok2 = await installTrust(dir, true, {
      platform: 'darwin',
      log: () => {},
      outputTimeout: async (_cmd, args) => {
        if (args[0] === 'add-trusted-cert') {
          addCalls.push(args);
          return { ok: false, status: 1, stdoutText: '', stderrText: 'User canceled the operation (-128)' };
        }
        return { ok: false, status: 1, stdoutText: '', stderrText: '' };
      },
    });
    assert.equal(ok2, false);
    assert.equal(addCalls.length, 1);
  });
});
