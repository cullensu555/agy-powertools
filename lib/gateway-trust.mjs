// 本地根 CA 信任检查与安装（macOS 钥匙串 + Windows 根存储）。
//
// 从 Rust 内核 gateway/src/trust.rs 移植。
//
// 关键判定方式：
//   不能只查钥匙串里有没有同名证书（用户可能导入了但未设为「始终信任」，或是旧 CA）。
//   macOS 直接让系统验证当前服务器证书能否通过 SSL 链校验：
//     /usr/bin/security verify-cert -c agy-gate.crt -p ssl -n localhost -L -q
//   返回 0 才是真的可信。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CA_CERT, SRV_CERT } from './gateway-cert.mjs';
import { homeDir, outputTimeout } from './gateway-sys.mjs';

const CA_CN = 'Antigravity Local CA';

function loginKeychain(opts = {}) {
  return join(homeDir(opts.home), 'Library', 'Keychains', 'login.keychain-db');
}

/** 当前服务器证书在本机是否受信任（本机浏览器打开不报不安全）。 */
export async function isTrusted(certDir, opts = {}) {
  const runner = opts.outputTimeout || outputTimeout;
  const platform = opts.platform || process.platform;
  const srv = join(certDir, SRV_CERT);
  if (!existsSync(srv)) return false;

  if (platform === 'darwin') {
    const out = await runner(
      '/usr/bin/security',
      ['verify-cert', '-c', srv, '-p', 'ssl', '-n', 'localhost', '-L', '-q'],
      5000,
    );
    return Boolean(out?.ok);
  }

  if (platform === 'win32') {
    const out = await runner('certutil.exe', ['-user', '-verifystore', 'Root', CA_CN], 5000);
    return Boolean(out?.ok);
  }

  return false;
}

async function isCaTrusted(caCertPath, opts = {}) {
  const runner = opts.outputTimeout || outputTimeout;
  const platform = opts.platform || process.platform;
  if (!existsSync(caCertPath)) return false;

  if (platform === 'darwin') {
    const out = await runner(
      '/usr/bin/security',
      ['verify-cert', '-c', caCertPath, '-p', 'ssl', '-L', '-q'],
      5000,
    );
    return Boolean(out?.ok);
  }

  if (platform === 'win32') {
    const out = await runner('certutil.exe', ['-user', '-verifystore', 'Root', CA_CN], 5000);
    return Boolean(out?.ok);
  }

  return false;
}

/**
 * 安装根 CA 到系统信任库（先尝试用户级登录钥匙串，仅在需要时回退系统钥匙串）。
 * @returns {Promise<boolean>} 装完后经系统校验确认可信返回 true。
 */
export async function installTrust(certDir, force = false, opts = {}) {
  const runner = opts.outputTimeout || outputTimeout;
  const platform = opts.platform || process.platform;
  const log = typeof opts.log === 'function' ? opts.log : msg => process.stderr.write(`${msg}\n`);

  const caCert = join(certDir, CA_CERT);
  if (!existsSync(caCert)) {
    log(`  ✗ 根证书还不存在：${caCert}`);
    return false;
  }

  const trustedNow = async () => (await isTrusted(certDir, opts)) || (await isCaTrusted(caCert, opts));

  if (!force && (await trustedNow())) {
    log('  ✓ 根证书已受信任');
    return true;
  }

  if (platform === 'win32') {
    const out = await runner('certutil.exe', ['-user', '-addstore', 'Root', caCert], 120_000);
    if (out?.ok && (await trustedNow())) {
      log('  ✓ 已装入当前用户受信任根证书存储');
      return true;
    }
    log(`  ✗ 自动安装失败，请手动双击 ${caCert} 安装到「受信任的根证书颁发机构」`);
    return false;
  }

  if (platform !== 'darwin') {
    log(`  ! 当前平台需手动导入根证书：${caCert}`);
    return false;
  }

  log('  将把本地根证书加入钥匙串并设为受信任的根：');
  log(`    ${caCert}`);
  log(`  证书名：${CA_CN}`);
  log('  macOS 会弹窗要求输入登录密码（或指纹），这是系统行为。');

  const attempts = [
    {
      name: '登录钥匙串',
      args: ['add-trusted-cert', '-r', 'trustRoot', '-p', 'ssl', '-k', loginKeychain(opts), caCert],
    },
    {
      name: '系统钥匙串',
      args: ['add-trusted-cert', '-d', '-r', 'trustRoot', '-p', 'ssl', '-k', '/Library/Keychains/System.keychain', caCert],
    },
  ];

  for (const attempt of attempts) {
    const out = await runner('/usr/bin/security', attempt.args, 180_000);
    if (out?.ok) {
      if (await trustedNow()) {
        log(`  ✓ 已装入${attempt.name}并设为受信任的根`);
        log('  浏览器若仍提示不安全，完全退出浏览器再打开。');
        return true;
      }
      log(`  ! 已写入${attempt.name}，但系统验证仍不通过，继续尝试`);
      continue;
    }
    if (out) {
      const last = out.stderrText.trim().split(/\r?\n/).pop() || '';
      log(`  ! ${attempt.name}写入失败${last ? `：${last}` : ''}`);
      // 用户主动点取消时不弹第二个密码框
      if (last.includes('canceled') || last.includes('cancelled') || last.includes('-128')) {
        break;
      }
    } else {
      log(`  ! ${attempt.name}写入超时（密码框没有被确认）`);
    }
  }

  log(`  ✗ 自动安装没有成功，请手动双击 ${caCert} 并在钥匙串中将 "${CA_CN}" 设为「始终信任」。`);
  return false;
}
