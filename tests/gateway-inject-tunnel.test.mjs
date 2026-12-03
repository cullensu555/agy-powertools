import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  APP_NAME_LOCAL,
  APP_NAME_SSH,
  AgyStatus,
  builtinAsset,
  flattenPngOnWhite,
  guideHtml,
  manifestJson,
  patchHtml,
} from '../lib/gateway-inject.mjs';
import {
  RemoteTunnel,
  parseDiscovery,
  parseRemoteListenPorts,
  resolveControlPath,
  sshHint,
} from '../lib/gateway-tunnel.mjs';
import { ensureInjected } from '../lib/gateway-actions.mjs';
import { devtoolsPortFile } from '../lib/gateway-upstream.mjs';
import { injectLoad } from '../lib/gateway-state.mjs';

function makeRgba1x1Png(r, g, b, a) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const body = Buffer.concat([t, data]);
    let crc = 0xffffffff;
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const cBuf = Buffer.alloc(4);
    cBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, body, cBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const scanline = Buffer.from([0, r, g, b, a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(scanline)), chunk('IEND', Buffer.alloc(0))]);
}

test('inject: HTML 注入仅在可用时加载同源 /__agy/powertools.js，绝不注入旧用量或旧中文脚本', async () => {
  const html = '<html><head><title>Old</title><script>window.__APP_CONFIG__={"csrfToken":""}</script></head><body></body></html>';
  const patched = patchHtml(html, 0, true, { sshWeb: false, csrfToken: 'tok-local-1' });
  assert.equal(patched.split('<script defer src="/__agy/powertools.js"></script>').length - 1, 1);
  assert.ok(patched.indexOf('/__agy/powertools.js') < patched.indexOf('</head>'));
  assert.ok(patched.includes(`<title>${APP_NAME_LOCAL}</title>`));
  assert.ok(patched.includes('"csrfToken":"tok-local-1"'));
  assert.ok(patched.includes('window.__AGY_GATEWAY__ = true'));
  assert.ok(patched.includes('data-agy-gateway'));
  // 底部浮层自带一键下载根证书按钮与点击后的安装步骤弹窗（同时兜底 iOS Safari）
  assert.ok(patched.includes('href="/__agy/ca.crt"'));
  assert.ok(patched.includes('showCertGuideModal'));
  assert.ok(patched.includes('证书信任设置'));

  for (const legacy of ['agy-usage-indicator', 'agy-pricing', '__AGY_USAGE__', '__AGY_ZH_INSTALL__']) {
    assert.equal(patched.includes(legacy), false);
  }

  // SSH 模式标题与 manifest 名称必须是 Agy SSH，且 start_url 必须是 "/"
  const sshPatched = patchHtml('<html><body></body></html>', 0, false, { sshWeb: true });
  assert.equal(sshPatched.includes('/__agy/powertools.js'), false);
  assert.ok(sshPatched.includes(APP_NAME_SSH));

  const manifest = JSON.parse(manifestJson({ sshWeb: true }));
  assert.equal(manifest.name, APP_NAME_SSH);
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.id, '/__agy/');

  // 内置免口令资源不包含 /__agy/powertools.js，包含 ca.crt/manifest/diag
  assert.equal(await builtinAsset('/__agy/powertools.js', 'CA'), null);
  const ca = await builtinAsset('/__agy/ca.crt', '---CA---');
  assert.equal(ca.body.toString('utf8'), '---CA---');
  assert.equal(ca.contentType, 'application/x-x509-ca-cert');
  const diag = await builtinAsset('/__agy/diag', '');
  assert.ok(diag.body.toString('utf8').includes('window.isSecureContext'));
  const swProbe = await builtinAsset('/__agy/sw-probe.js', '');
  assert.equal(swProbe.contentType, 'application/javascript; charset=utf-8');
  assert.ok(swProbe.body.toString('utf8').includes('skipWaiting'));
});

test('inject: PNG 白底合成去掉 alpha 通道并输出合法 RGB PNG', () => {
  // 完全透明黑色像素 (0,0,0,0) 合成到白底应变为 (255,255,255) 且 colortype=2
  const rgbaPng = makeRgba1x1Png(0, 0, 0, 0);
  const flat = flattenPngOnWhite(rgbaPng);
  assert.ok(flat);
  // IHDR 在偏移 16..29，colortype 在 16 + 9 = 25
  assert.equal(flat[25], 2);
});

test('inject: guideHtml 针对四种状态输出可操作中文指引', () => {
  for (const status of Object.values(AgyStatus)) {
    const html = guideHtml(status, '192.0.2.5', 18898);
    assert.ok(html.includes('192.0.2.5'));
    assert.ok(html.includes('18898'));
  }
});

test('tunnel: discovery 多对象解析、远端端口提取、ControlPath <=104 字节与错误提示', () => {
  const disc = `
    {
      "httpPort": 61234,
      "csrfToken": "remote-uuid-1234"
    }
    {
      "httpPort": 61235,
      "csrfToken": "bad\\"quote"
    }
  `;
  const tokens = parseDiscovery(disc);
  assert.equal(tokens.get(61234), 'remote-uuid-1234');
  assert.equal(tokens.has(61235), false);

  const ssOut = [
    'LISTEN 0 128 127.0.0.1:61235 0.0.0.0:* users:(("language_server_linux_x64",pid=10,fd=3))',
    'LISTEN 0 128 127.0.0.1:61234 0.0.0.0:* users:(("language_server_linux_x64",pid=10,fd=4))',
    'LISTEN 0 128 127.0.0.1:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))',
  ].join('\n');
  assert.deepEqual(parseRemoteListenPorts(ssOut), [61234, 61235]);

  // 超长临时 HOME 时 ControlPath 自动切到 /tmp 短目录，展开后 <= 104 字节
  const longHome = '/tmp/' + 'a'.repeat(90);
  const ctrl = resolveControlPath({ home: longHome });
  const expandedLen = Buffer.byteLength(ctrl.path.replace('%C', '0'.repeat(40)), 'utf8');
  assert.ok(expandedLen < 104, `ControlPath 展开后过长: ${expandedLen}`);

  assert.match(sshHint('Permission denied (publickey)'), /ssh-copy-id/);
  assert.match(sshHint('Host key verification failed'), /主机指纹/);
});

test('tunnel: RemoteTunnel.start 跳过非 HTTP 候选端口并撤掉失败转发，命中明文 HTTP 后提取 csrfToken', async () => {
  const cancelled = [];
  let spawnCount = 0;
  const tunnel = new RemoteTunnel('dev-box', 0, {
    home: '/tmp/agy-short',
    outputTimeout: async (_cmd, args) => {
      if (args.includes('cancel')) {
        cancelled.push(args);
        return { ok: true, status: 0, stdoutText: '', stderrText: '' };
      }
      if (args.includes('exit')) {
        return { ok: true, status: 0, stdoutText: '', stderrText: '' };
      }
      return {
        ok: true,
        status: 0,
        stdoutText:
          'LISTEN 0 128 127.0.0.1:50001 0.0.0.0:* users:(("language_server",pid=1,fd=3))\n' +
          'LISTEN 0 128 127.0.0.1:50002 0.0.0.0:* users:(("language_server",pid=1,fd=4))\n' +
          '---agyhub-discovery---\n{"httpPort":50002,"csrfToken":"tok-50002"}\n',
        stderrText: '',
      };
    },
    spawn: () => {
      spawnCount += 1;
      return { pid: 10000 + spawnCount, kill() {} };
    },
    waitPort: async () => true,
    // 第一个候选（50001）当 HTTPS 返回 false，第二个（50002）命中
    probeHttp: async () => spawnCount === 2,
  });

  await tunnel.start();
  assert.equal(tunnel.remotePort, 50002);
  assert.equal(tunnel.csrfToken, 'tok-50002');
  assert.equal(cancelled.length, 1);
  assert.equal(await tunnel.alive(), true);
  tunnel.stop();
});

test('actions: ensureInjected 在刷新页面前先落盘 reloaded，二次巡检不重复刷页', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'agy-act-'));
  try {
    const devFile = devtoolsPortFile({ home });
    mkdirSync(join(devFile, '..'), { recursive: true });
    writeFileSync(devFile, '9222\n');

    let reloadCount = 0;
    const mockCdp = {
      async listPages() {
        return [{ id: 'page-1', url: 'http://127.0.0.1:61000/' }];
      },
      async attach() {
        return 'sid-1';
      },
      async detach() {},
      async send() {
        return {};
      },
      async reload() {
        reloadCount += 1;
        // 断言刷新发生那一刻，reloaded 记录已经落盘
        assert.ok(injectLoad({ home }).reloaded['page-1']);
      },
      async eval(_sid, expr) {
        if (expr.includes('__AGY_SSH_UNLOCK__') && expr.includes('readyState')) {
          return { zh: false, ssh: reloadCount > 0, usage: false, patched: reloadCount > 0 ? 1 : 0, ready: 'complete' };
        }
        return true;
      },
      close() {},
    };

    const rep1 = await ensureInjected(false, true, false, false, { home, connectCdp: async () => mockCdp });
    assert.equal(rep1.pages, 1);
    assert.equal(rep1.ssh_ok, 1);
    assert.equal(reloadCount, 1);

    // 即使页面再次丢掉钩子（模拟用户手动 Cmd+R），非 force 巡检绝不再次刷页
    const mockCdpAfterManualReload = {
      ...mockCdp,
      async eval(_sid, expr) {
        if (expr.includes('readyState')) return { zh: false, ssh: false, usage: false, patched: 0, ready: 'complete' };
        return true;
      },
    };
    await ensureInjected(false, true, false, false, { home, connectCdp: async () => mockCdpAfterManualReload });
    assert.equal(reloadCount, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
