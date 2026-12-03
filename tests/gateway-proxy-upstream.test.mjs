import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  buildUpstreamHeaders,
  openUpstreamRequest,
  simpleGet,
} from '../lib/gateway-proxy.mjs';
import {
  devtoolsOk,
  devtoolsPort,
  devtoolsPortFile,
  extractDevtoolsCandidatePorts,
  findUpstream,
  invalidate,
  isSafeCsrfToken,
  localCsrf,
  parseLsofListenPorts,
  parseSshOfficialFromFlags,
  probeHttp,
  remoteCsrf,
  remotePort,
  setRemote,
  setRemoteCsrf,
  sshOfficial,
} from '../lib/gateway-upstream.mjs';

async function withTempHome(fn) {
  const home = mkdtempSync(join(os.tmpdir(), 'agy-up-'));
  try {
    return await fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function startHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('buildUpstreamHeaders 过滤 h2 伪头与逐跳头，强制 identity 与 Connection: close', () => {
  const headers = buildUpstreamHeaders(
    [
      [':method', 'POST'],
      [':path', '/rpc'],
      ['Host', 'lan.local:8898'],
      ['Connection', 'keep-alive'],
      ['Accept-Encoding', 'gzip, br'],
      ['TE', 'trailers'],
      ['Content-Type', 'application/grpc-web+proto'],
      ['X-Codeium-Csrf-Token', 'abc-123'],
    ],
    61000,
    Buffer.from('payload'),
  );
  assert.equal(headers.Host, '127.0.0.1:61000');
  assert.equal(headers['Accept-Encoding'], 'identity');
  assert.equal(headers.Connection, 'close');
  assert.equal(headers['Content-Length'], '7');
  assert.equal(headers['Content-Type'], 'application/grpc-web+proto');
  assert.equal(headers['X-Codeium-Csrf-Token'], 'abc-123');
  assert.equal(headers[':method'], undefined);
  assert.equal(headers.TE, undefined);
});

test('openUpstreamRequest 与 simpleGet 透明转发请求、支持流式分片与完整读取', async () => {
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/stream') {
      assert.equal(req.headers['accept-encoding'], 'identity');
      assert.equal(req.headers.connection, 'close');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('chunk-1\n');
      setTimeout(() => {
        res.write('chunk-2\n');
        res.end();
      }, 20);
      return;
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      res.writeHead(201, { 'Content-Type': 'text/html; charset=utf-8', 'X-Echo': req.headers['x-test'] || '' });
      res.end(`<html>${Buffer.concat(chunks).toString('utf8')}</html>`);
    });
  });

  try {
    // 1. POST + readAll
    const conn = await openUpstreamRequest({
      port: srv.port,
      method: 'POST',
      path: '/echo',
      headers: [['X-Test', 'ok'], [':scheme', 'https']],
      body: Buffer.from('hello'),
    });
    assert.equal(conn.head.status, 201);
    assert.equal(conn.head.isHtml(), true);
    assert.equal(conn.head.get('x-echo'), 'ok');
    const body = await conn.readAll();
    assert.equal(body.toString('utf8'), '<html>hello</html>');

    // 2. 流式逐块接收
    const streamConn = await openUpstreamRequest({ port: srv.port, method: 'GET', path: '/stream' });
    const received = [];
    for await (const chunk of streamConn.stream) {
      received.push(chunk.toString('utf8'));
    }
    assert.equal(received.join(''), 'chunk-1\nchunk-2\n');

    // 3. simpleGet
    const simple = await simpleGet(srv.port, '/echo');
    assert.equal(simple.head.status, 201);
    assert.equal(simple.body.toString('utf8'), '<html></html>');
  } finally {
    await srv.close();
  }
});

test('upstream: localCsrf 严格匹配 httpPort 并过滤不安全字符', async () => {
  await withTempHome(home => {
    const dir = join(home, '.gemini', 'antigravity', 'daemon');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hub_61234.json'), JSON.stringify({ httpPort: 61234, csrfToken: 'uuid-1234_ABCD' }));
    writeFileSync(join(dir, 'hub_61235.json'), JSON.stringify({ httpPort: 99999, csrfToken: 'wrong-port' }));
    writeFileSync(join(dir, 'hub_61236.json'), JSON.stringify({ httpPort: 61236, csrfToken: 'bad";alert(1)//' }));

    assert.equal(localCsrf(61234, { home }), 'uuid-1234_ABCD');
    assert.equal(localCsrf(61235, { home }), null);
    assert.equal(localCsrf(61236, { home }), null);
    assert.equal(localCsrf(61237, { home }), null);
    assert.equal(isSafeCsrfToken('abc-123_XYZ'), true);
    assert.equal(isSafeCsrfToken(''), false);
    assert.equal(isSafeCsrfToken('a"b'), false);
  });
});

test('upstream: probeHttp 识别 csrfToken，findUpstream 按 last_known -> lsof -> devtools 依次回退并支持远端钉死', async () => {
  const realUpstream = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><script>window.__APP_CONFIG__={"csrfToken":"tok-999"}</script></html>');
  });
  const fakeUpstream = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('not antigravity');
  });

  try {
    assert.equal(await probeHttp(realUpstream.port), true);
    assert.equal(await probeHttp(fakeUpstream.port), false);

    await withTempHome(async home => {
      // lsof 返回假端口 + 真端口，应命中真端口并写入 last_known
      const found = await findUpstream(true, {
        home,
        listListenPorts: async () => [fakeUpstream.port, realUpstream.port],
        candidatesFromDevtools: async () => [],
      });
      assert.equal(found, realUpstream.port);

      // 第二次即使 lsof 返回空，靠 last_known 仍应立刻命中
      const fromLastKnown = await findUpstream(false, {
        home,
        listListenPorts: async () => [],
        candidatesFromDevtools: async () => [],
      });
      assert.equal(fromLastKnown, realUpstream.port);

      // lsof 与 last_known 都失效时，回退到 devtools 候选
      const foundViaDevtools = await findUpstream(true, {
        home: join(home, 'fresh'),
        listListenPorts: async () => [],
        candidatesFromDevtools: async () => [fakeUpstream.port, realUpstream.port],
      });
      assert.equal(foundViaDevtools, realUpstream.port);
    });

    // 远端模式钉死后，即便 force=true 也直接返回远端端口
    setRemote(54321);
    setRemoteCsrf('remote-tok-1');
    try {
      assert.equal(remotePort(), 54321);
      assert.equal(remoteCsrf(), 'remote-tok-1');
      assert.equal(await findUpstream(true), 54321);
    } finally {
      setRemote(0);
      setRemoteCsrf('');
      invalidate();
    }
  } finally {
    await realUpstream.close();
    await fakeUpstream.close();
  }
});

test('upstream: parseLsofListenPorts / extractDevtoolsCandidatePorts / devtoolsPort / sshOfficial', async () => {
  const lsofSample = [
    'node      100 user  10u IPv4 0x1 0t0 TCP 127.0.0.1:8080 (LISTEN)',
    'language_ 200 user  11u IPv4 0x2 0t0 TCP 127.0.0.1:62135 (LISTEN)',
    'language_ 200 user  12u IPv4 0x3 0t0 TCP 127.0.0.1:62134 (LISTEN)',
    'language_ 200 user  13u IPv4 0x4 0t0 TCP 127.0.0.1:62134 (LISTEN)',
  ].join('\n');
  assert.deepEqual(parseLsofListenPorts(lsofSample), [62134, 62135]);

  const candidates = extractDevtoolsCandidatePorts(
    '[{"url":"https://127.0.0.1:62134/index.html"},{"url":"http://127.0.0.1:9222/"}]',
    9222,
  );
  assert.deepEqual(candidates, [62135, 62133, 62136, 62132, 62137, 62134]);

  assert.equal(
    parseSshOfficialFromFlags(JSON.stringify({ experimentConfig: { experiments: [{ keyString: 'enable-ssh-remote' }] } })),
    true,
  );
  assert.equal(
    parseSshOfficialFromFlags(
      JSON.stringify({ experimentConfig: { experiments: [{ keyString: 'enable-ssh-remote', disabled: true }] } }),
    ),
    false,
  );
  assert.equal(
    parseSshOfficialFromFlags(JSON.stringify({ experimentConfig: { experiments: [] } })),
    false,
  );

  // sshOfficial 缓存与 2.34+ 首页空 csrfToken 回退 localCsrf
  await withTempHome(async home => {
    const devFile = devtoolsPortFile({ home });
    mkdirSync(join(devFile, '..'), { recursive: true });
    writeFileSync(devFile, '9222\n/devtools/browser/abc\n');
    assert.equal(devtoolsPort({ home }), 9222);
    assert.equal(await devtoolsOk({ home, tcpListening: async p => p === 9222 }), true);

    const daemonDir = join(home, '.gemini', 'antigravity', 'daemon');
    mkdirSync(daemonDir, { recursive: true });
    writeFileSync(join(daemonDir, 'hub_61001.json'), JSON.stringify({ httpPort: 61001, csrfToken: 'daemon-csrf' }));

    let calls = 0;
    const mockFetch = async (port, method, path, headers) => {
      calls += 1;
      if (path === '/') return '{"csrfToken":""}';
      assert.equal(headers.find(([k]) => k === 'x-codeium-csrf-token')?.[1], 'daemon-csrf');
      return JSON.stringify({ experimentConfig: { experiments: [{ keyString: 'enable-ssh-remote', disabled: false }] } });
    };

    assert.equal(await sshOfficial(61001, { home, httpSimple: mockFetch, nowSecs: () => 2000 }), true);
    assert.equal(calls, 2);
    // 10 分钟内命中缓存，不再请求上游
    assert.equal(await sshOfficial(61001, { home, httpSimple: mockFetch, nowSecs: () => 2500 }), true);
    assert.equal(calls, 2);
  });
});
