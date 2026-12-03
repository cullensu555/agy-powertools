import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  BUNDLE_CONTENT_TYPE,
  BUNDLE_ROUTE,
  MAX_BUNDLE_BYTES,
  bundleAvailable,
  bundlePath,
  loadBundle,
  readBundle,
} from '../lib/gateway-assets.mjs';
import {
  MAX_REQUEST_BODY,
  WebRpcError,
  WebRpcErrorCode,
  forwardWebRpc,
  readWebHostConfig,
  timeoutForScope,
  validateWebRpcRequest,
} from '../lib/gateway-web-rpc.mjs';

async function withTempDir(prefix, fn) {
  const base = realpathSync(os.tmpdir());
  const dir = mkdtempSync(join(base, prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('assets: 双 scope 严格隔离、缺省返回 null、拒绝符号链接和超限文件', async () => {
  assert.equal(BUNDLE_ROUTE, '/__agy/powertools.js');
  assert.equal(BUNDLE_CONTENT_TYPE, 'application/javascript; charset=utf-8');

  await withTempDir('agy-bundle-', async root => {
    // 目录不存在时可选返回 null / false
    assert.equal(await loadBundle({ gatewayRoot: root, sshWeb: false }), null);
    assert.equal(await bundleAvailable({ gatewayRoot: root, sshWeb: false }), false);

    mkdirSync(join(root, 'web'), { recursive: true });
    writeFileSync(bundlePath(false, { gatewayRoot: root }), 'local bundle');
    writeFileSync(bundlePath(true, { gatewayRoot: root }), 'ssh bundle');

    assert.equal((await loadBundle({ gatewayRoot: root, sshWeb: false })).toString('utf8'), 'local bundle');
    assert.equal((await loadBundle({ gatewayRoot: root, sshWeb: true })).toString('utf8'), 'ssh bundle');
    assert.equal(await bundleAvailable({ gatewayRoot: root, sshWeb: false }), true);

    // 删掉 ssh_web 绝不回退到 web
    unlinkSync(bundlePath(true, { gatewayRoot: root }));
    assert.equal(await loadBundle({ gatewayRoot: root, sshWeb: true }), null);
    assert.equal(await bundleAvailable({ gatewayRoot: root, sshWeb: true }), false);
    assert.equal(await bundleAvailable({ gatewayRoot: root, sshWeb: false }), true);

    // 0 字节与超过 4 MiB 均拒绝
    const webFile = bundlePath(false, { gatewayRoot: root });
    truncateSync(webFile, 0);
    assert.throws(() => readBundle(webFile), /超出大小限制/);
    truncateSync(webFile, MAX_BUNDLE_BYTES + 1);
    assert.throws(() => readBundle(webFile), /超出大小限制/);

    // 文件符号链接逃逸拒绝
    const outside = join(root, 'outside.js');
    writeFileSync(outside, 'secret');
    unlinkSync(webFile);
    symlinkSync(outside, webFile);
    assert.throws(() => readBundle(webFile));

    // 目录符号链接逃逸拒绝
    rmSync(join(root, 'web'), { recursive: true, force: true });
    symlinkSync(root, join(root, 'web'));
    assert.throws(() => readBundle(webFile), /本地目录/);
  });
});

test('web-rpc: 校验请求 origin/authority/scope/body 限制与超时预算', () => {
  assert.equal(timeoutForScope('web'), 30_000);
  assert.equal(timeoutForScope('ssh_web'), 45_000);

  const ok = validateWebRpcRequest('https://localhost:8898', 'localhost:8898', 'web', '{"method":"x"}');
  assert.equal(ok.toString('utf8'), '{"method":"x"}');

  assert.throws(
    () => validateWebRpcRequest('https://evil.test', 'localhost:8898', 'web', '{}'),
    err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.InvalidRequest,
  );
  assert.throws(
    () => validateWebRpcRequest('https://u@localhost:8898', 'u@localhost:8898', 'web', '{}'),
    err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.InvalidRequest,
  );
  assert.throws(
    () => validateWebRpcRequest('https://localhost:8898', 'localhost:8898', 'other', '{}'),
    err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.InvalidRequest,
  );
  assert.throws(
    () => validateWebRpcRequest('https://localhost:8898', 'localhost:8898', 'web', Buffer.alloc(MAX_REQUEST_BODY + 1)),
    err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.RequestTooLarge,
  );
});

test('web-rpc: 配置文件权限、符号链接、非法 key/socketPath 校验', async () => {
  await withTempDir('agy-rpc-cfg-', dir => {
    const validKey = 'a'.repeat(64);
    const cfgPath = join(dir, 'web-host.json');
    const writeCfg = obj => {
      writeFileSync(cfgPath, JSON.stringify(obj), { mode: 0o600 });
      chmodSync(cfgPath, 0o600);
    };

    writeCfg({ socketPath: join(dir, 's.sock'), key: validKey });
    assert.equal(readWebHostConfig(dir, ['web-host.json']).key, validKey);

    // 权限过宽（0644）拒绝
    chmodSync(cfgPath, 0o644);
    assert.throws(
      () => readWebHostConfig(dir, ['web-host.json']),
      err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.InvalidConfig,
    );
    chmodSync(cfgPath, 0o600);

    // 符号链接文件拒绝
    symlinkSync(cfgPath, join(dir, 'link.json'));
    assert.throws(
      () => readWebHostConfig(dir, ['link.json']),
      err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.InvalidConfig,
    );

    // 符号链接父目录拒绝
    symlinkSync(dir, join(dir, 'parent-link'));
    assert.throws(
      () => readWebHostConfig(dir, ['parent-link', 'web-host.json']),
      err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.InvalidConfig,
    );

    // 非法字段拒绝
    for (const [socketPath, key] of [
      ['relative.sock', validKey],
      ['/tmp/../s.sock', validKey],
      ['/tmp/s.sock\n', validKey],
      [join(dir, 's.sock'), 'z'.repeat(64)],
      [join(dir, 's.sock'), 'a'.repeat(63)],
    ]) {
      writeCfg({ socketPath, key });
      assert.throws(
        () => readWebHostConfig(dir, ['web-host.json']),
        err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.InvalidConfig,
      );
    }

    // 缺失返回 Unavailable
    assert.throws(
      () => readWebHostConfig(dir, ['missing.json']),
      err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.Unavailable,
    );
  });
});

test('web-rpc: 真实 UDS 转发固定头与响应回传，并处理超时', async () => {
  await withTempDir('agy-rpc-uds-', async home => {
    const cfgDir = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
    mkdirSync(cfgDir, { recursive: true });
    const sockPath = join(home, 'h.sock');
    const key = '0123456789abcdef'.repeat(4);
    const cfgPath = join(cfgDir, 'web-host.json');
    writeFileSync(cfgPath, JSON.stringify({ socketPath: sockPath, key }), { mode: 0o600 });
    chmodSync(cfgPath, 0o600);

    let seenHeaders = null;
    const server = http.createServer((req, res) => {
      seenHeaders = req.headers;
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (body.includes('slow')) {
          setTimeout(() => {
            res.writeHead(200);
            res.end('{}');
          }, 500);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echo: JSON.parse(body) }));
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, resolve);
    });

    try {
      const res = await forwardWebRpc(
        'https://localhost:18898',
        'localhost:18898',
        'web',
        JSON.stringify({ method: 'ping' }),
        { home },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body.toString('utf8')), { ok: true, echo: { method: 'ping' } });
      assert.equal(seenHeaders['x-agy-internal-key'], key);
      assert.equal(seenHeaders['x-agy-internal-scope'], 'web');
      assert.equal(seenHeaders['x-agy-internal-authority'], 'localhost:18898');
      assert.equal(seenHeaders['x-agy-powertools'], 'web');
      assert.equal(seenHeaders.origin, 'https://localhost:18898');

      await assert.rejects(
        forwardWebRpc('https://localhost:18898', 'localhost:18898', 'web', JSON.stringify({ method: 'slow' }), {
          home,
          timeoutMs: 80,
        }),
        err => err instanceof WebRpcError && err.rpcCode === WebRpcErrorCode.Timeout,
      );
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
