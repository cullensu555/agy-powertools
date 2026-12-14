import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createWebdavClient, parseWebdavListing, SNAPSHOT_MAX_BYTES, webdavEndpoint } from '../lib/webdav-client.mjs';

const file = `agy-v1-${'a'.repeat(64)}-workstation.json.gz`;
const row = href => `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getcontentlength>12</d:getcontentlength><d:getlastmodified>Wed, 02 Dec 2026 05:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const xml = body => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`;

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

const rejectsCode = (promise, code) => assert.rejects(promise, { code });

test('normalizes HTTP and HTTPS origins and validates the collection path', () => {
  assert.equal(webdavEndpoint('http://NAS.example:80/dav', '/My folder').directory.href, 'http://nas.example/dav/My%20folder/');
  assert.equal(webdavEndpoint('https://NAS.example:443/dav').origin, 'https://nas.example');
  for (const url of ['ftp://nas.example', 'file:///tmp', 'https://a:b@nas.example', 'https://@nas.example', 'https://nas.example/dav?token=test', 'https://nas.example/a/%2e%2e/b', 'https://nas.example/a%252fb', 'https://nas.example\\dav', 'http:///nas.example']) {
    assert.throws(() => webdavEndpoint(url), { code: 'webdavEndpoint' }, url);
  }
  assert.throws(() => webdavEndpoint('https://nas.example', '../folder'), { code: 'webdavEndpoint' });
});

test('loopback WebDAV uses Basic auth, method-preserving redirects and conditional PUT', async t => {
  const attempts = [];
  const origin = await serve(t, (req, res) => {
    attempts.push({ method: req.method, path: req.url, auth: req.headers.authorization, condition: req.headers['if-none-match'] });
    req.resume();
    if (req.url === '/root/') res.writeHead(307, { Location: '/direct/' }).end();
    else if (req.method === 'PROPFIND') res.writeHead(207).end(xml(req.headers.depth === '1' ? row(`/root/sync/${file}`) : ''));
    else if (req.method === 'MKCOL') res.writeHead(201).end();
    else if (req.method === 'PUT') res.writeHead(201).end();
    else res.writeHead(200).end('snapshot');
  });
  const client = createWebdavClient(webdavEndpoint(`${origin}/root`, 'sync'), { username: 'test', password: 'pass' });
  await client.test();
  await client.ensureFolder();
  assert.deepEqual(await client.list(), [{ file, fingerprint: 'a'.repeat(64), device: 'workstation', bytes: 12, timestamp: Date.parse('2026-12-02T05:00:00Z') }]);
  await client.upload(file, Buffer.from('snapshot'));
  assert.equal((await client.download(file)).toString(), 'snapshot');
  assert.deepEqual(attempts.map(row => row.method), ['PROPFIND', 'PROPFIND', 'MKCOL', 'PROPFIND', 'PUT', 'GET']);
  assert(attempts.every(row => row.auth === 'Basic dGVzdDpwYXNz'));
  assert.equal(attempts[4].condition, '*');
});

test('write redirects and cross-origin redirects are rejected before authorization can be forwarded', async t => {
  let forwarded = 0;
  const destination = await serve(t, (_req, res) => { forwarded++; res.end(); });
  let redirect = { status: 302, location: '/changed' };
  const origin = await serve(t, (req, res) => {
    req.resume();
    if (req.url === '/changed') forwarded++;
    res.writeHead(redirect.status, { Location: redirect.location }).end();
  });
  const client = createWebdavClient(webdavEndpoint(origin, 'sync'), { password: 'local-password' });
  for (const status of [301, 302, 303]) {
    redirect.status = status;
    await rejectsCode(client.upload(file, Buffer.alloc(0)), 'webdavRedirect');
    await rejectsCode(client.ensureFolder(), 'webdavRedirect');
    await rejectsCode(client.list(), 'webdavRedirect');
  }
  redirect = { status: 307, location: destination };
  await rejectsCode(client.download(file), 'webdavRedirect');
  const secure = createWebdavClient(webdavEndpoint('https://nas.example'), {
    fetchImpl: async () => new Response(null, { status: 307, headers: { Location: 'http://nas.example/dav' } })
  });
  await rejectsCode(secure.download(file), 'webdavRedirect');
  assert.equal(forwarded, 0);
});

test('listing rejects DTDs and entities, ignores foreign or traversing hrefs, and caps entries', () => {
  const { directory } = webdavEndpoint('https://nas.example/dav/', 'sync');
  for (const declaration of ['<!DOCTYPE d:multistatus SYSTEM "https://elsewhere.example/a">', '<!ENTITY fox "a">']) {
    assert.throws(() => parseWebdavListing(declaration + xml(''), directory), { code: 'webdavXml' });
  }
  const unusable = [
    `https://evil.example/dav/sync/${file}`, `/other/sync/${file}`, `/dav/sync/sub/${file}`,
    `/dav/sync/bad/../${file}`, `/dav/sync/bad/%2E%2E/${file}`, `/dav/sync/%2f${file}`,
    `/dav/sync/${file}?token=1`, `/dav/sync/${file}/`, `https://@nas.example/dav/sync/${file}`
  ];
  assert.deepEqual(parseWebdavListing(xml(unusable.map(row).join('')), directory), []);
  assert.equal(parseWebdavListing(xml(row(`https://nas.example/dav/sync/${file}`)), directory)[0].file, file);
  assert.equal(parseWebdavListing(xml(row(`/dav/sync/${file}`).replace('200 OK', '404 Not Found')), directory).length, 0);
  assert.throws(() => parseWebdavListing(xml(row(`/dav/sync/${file}`).repeat(502)), directory), { code: 'webdavLimit' });
  assert.throws(() => parseWebdavListing('<d:multistatus><d:response></d:multistatus>', directory), { code: 'webdavXml' });
});

test('streaming XML and snapshot limits work with and without Content-Length', async t => {
  const origin = await serve(t, (req, res) => {
    req.resume();
    if (req.method === 'PROPFIND') res.writeHead(207).write(Buffer.alloc(2 * 1024 * 1024 + 1));
    else if (req.headers.authorization) res.writeHead(200, { 'Content-Length': SNAPSHOT_MAX_BYTES + 1 });
    else res.writeHead(200).write(Buffer.alloc(SNAPSHOT_MAX_BYTES + 1));
    res.end();
  });
  const endpoint = webdavEndpoint(origin);
  const client = createWebdavClient(endpoint);
  await rejectsCode(client.list(), 'webdavLimit');
  await rejectsCode(client.download(file), 'webdavLimit');
  await rejectsCode(createWebdavClient(endpoint, { password: 'password' }).download(file), 'webdavLimit');
});
