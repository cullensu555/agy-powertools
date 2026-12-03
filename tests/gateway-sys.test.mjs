import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import {
  chmod600,
  chmod700,
  dataDir,
  findPids,
  homeDir,
  isOurPid,
  logsDir,
  matchesGatewayProcess,
  nowSecs,
  outputTimeout,
  parseLsappinfoList,
  parseLsofPidInfo,
  parsePsStartTime,
  pidAlive,
  pidCommand,
  pidExe,
  pidName,
  pidStartTime,
  pidUid,
  randomHex,
  rotateLog,
  runDir,
  stdoutIsTty,
  tcpListening,
  terminate,
} from '../lib/gateway-sys.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(os.tmpdir(), 'agy-sys-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('outputTimeout 正常返回输出，超时强杀并返回 null', async () => {
  const ok = await outputTimeout(process.execPath, ['-e', 'process.stdout.write("hello"); process.stderr.write("warn");'], 3000);
  assert.ok(ok);
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdoutText, 'hello');
  assert.equal(ok.stderrText, 'warn');

  const fail = await outputTimeout(process.execPath, ['-e', 'process.exit(7)'], 3000);
  assert.ok(fail);
  assert.equal(fail.ok, false);
  assert.equal(fail.status, 7);

  const started = Date.now();
  const timedOut = await outputTimeout(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], 150);
  assert.equal(timedOut, null);
  assert.ok(Date.now() - started < 2500);

  const missing = await outputTimeout('/nonexistent/agyhub-cmd-does-not-exist', [], 1000);
  assert.equal(missing, null);
});

test('outputTimeout 遇到孙进程握住管道写端时在宽限期后返回，不永久卡死', async () => {
  // 子进程立刻打印并退出，但派生一个后台孙进程继承 stdout 且挂住 5 秒
  const script = `
    const { spawn } = require('node:child_process');
    const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      detached: true,
      stdio: ['ignore', process.stdout, process.stderr],
    });
    process.stdout.write('parent-done:' + grand.pid);
    grand.unref();
    process.exit(0);
  `;
  const started = Date.now();
  const out = await outputTimeout(process.execPath, ['-e', script], {
    timeoutMs: 3000,
    pipeGraceMs: 120,
  });
  const elapsed = Date.now() - started;

  assert.ok(out);
  assert.equal(out.status, 0);
  assert.match(out.stdoutText, /^parent-done:\d+$/);
  assert.ok(elapsed < 2000, `期望不被孙进程卡住，实际耗时 ${elapsed}ms`);

  // 清理测试中派生的孙进程，避免残留
  const grandPid = Number(out.stdoutText.split(':')[1]);
  if (Number.isInteger(grandPid) && grandPid > 0) {
    try { process.kill(grandPid, 'SIGKILL'); } catch {}
  }
});

test('pidAlive / pidExe / pidName / pidCommand / pidUid / pidStartTime 对当前进程工作正常', async () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive(0x7fffffff), false);

  assert.equal(await pidExe(process.pid), process.execPath);
  assert.ok(await pidName(process.pid));
  assert.ok((await pidCommand(process.pid))?.includes(process.execPath));

  if (process.platform !== 'win32') {
    assert.equal(await pidUid(process.pid), process.getuid());
    const startTs = await pidStartTime(process.pid);
    assert.ok(typeof startTs === 'number' && startTs > 1700000000 && startTs <= nowSecs() + 5);
  }
});

test('parsePsStartTime 正确解析 POSIX lstart 格式并拒绝非法输入', () => {
  const ts = parsePsStartTime('Thu Dec  3 18:50:12 2026');
  assert.ok(typeof ts === 'number' && ts > 1700000000);
  assert.equal(parsePsStartTime(''), null);
  assert.equal(parsePsStartTime('not-a-date'), null);
});

test('parseLsofPidInfo 与 parseLsappinfoList 在 /bin/ps 被管控拦截时准确解析进程信息', () => {
  const lsofSample = 'p40366\ncnode\nu501\nftxt\nn/opt/node/bin/node\nftxt\nn/usr/lib/dyld\n';
  assert.deepEqual(parseLsofPidInfo(lsofSample), {
    pid: 40366,
    comm: 'node',
    uid: 501,
    exe: '/opt/node/bin/node',
  });

  const appSample = [
    '99) "Antigravity" ASN:0x0-0x2c48c46:',
    '    bundleID="com.google.antigravity"',
    '    executable path="/Applications/Antigravity.app/Contents/MacOS/Antigravity"',
    '    pid = 32583 token=[sess=100021]',
  ].join('\n');
  assert.deepEqual(parseLsappinfoList(appSample), [
    { pid: 32583, exe: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' },
  ]);
});

test('matchesGatewayProcess 严格区分大小写并兼容 Rust 二进制与 Node 网关入口', () => {
  // 旧 Rust 二进制
  assert.equal(matchesGatewayProcess('/opt/bin/agyhub'), true);
  assert.equal(matchesGatewayProcess('/opt/bin/agyhub-macos-arm64'), true);
  assert.equal(matchesGatewayProcess('C:\\agy\\agyhub.exe'), true);

  // macOS 菜单栏 App（大写 AgyHub）绝不能误判成内核
  assert.equal(matchesGatewayProcess('/Applications/AgyHub.app/Contents/MacOS/AgyHub'), false);
  assert.equal(matchesGatewayProcess('/usr/bin/node', '/usr/bin/node /tmp/other.mjs'), false);

  // 新 Node 网关进程（含 Electron ELECTRON_RUN_AS_NODE=1 的 Antigravity Helper）
  assert.equal(matchesGatewayProcess('/opt/node/bin/node', '/opt/node/bin/node /app/lib/gateway-cli.mjs start-web'), true);
  assert.equal(matchesGatewayProcess('/opt/agy-node', '/opt/agy-node /app/gateway/bin/agyhub.mjs --port 18898'), true);
  assert.equal(
    matchesGatewayProcess(
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper',
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper /app/lib/gateway-cli.mjs run',
    ),
    true,
  );
  // 非 node 可执行文件带同名参数不误判
  assert.equal(matchesGatewayProcess('/usr/bin/cat', '/usr/bin/cat /app/lib/gateway-cli.mjs'), false);
});

test('isOurPid 不会把当前测试 runner 误判成网关进程', async () => {
  assert.equal(await isOurPid(process.pid), false);
  assert.equal(await isOurPid(0), false);
});

test('findPids 能找到当前进程且不返回无效 PID', async () => {
  const pids = await findPids(p => p === process.execPath || p.endsWith('/node') || p.endsWith('node.exe'));
  assert.ok(pids.includes(process.pid));
});

test('terminate 先 SIGTERM 优雅退出，忽略 SIGTERM 时超时升级 SIGKILL', async () => {
  // 场景 1：响应 SIGTERM 的进程
  const normal = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    assert.equal(pidAlive(normal.pid), true);
    const exited = await terminate(normal.pid, 1500);
    assert.equal(exited, true);
    assert.equal(pidAlive(normal.pid), false);
  } finally {
    try { normal.kill('SIGKILL'); } catch {}
  }

  // 场景 2：忽略 SIGTERM 的进程（验证升级到 SIGKILL）
  const stubborn = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000);'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  try {
    await new Promise(resolve => stubborn.stdout.once('data', resolve));
    const exited = await terminate(stubborn.pid, 150);
    assert.equal(exited, true);
    assert.equal(pidAlive(stubborn.pid), false);
  } finally {
    try { stubborn.kill('SIGKILL'); } catch {}
  }
});

test('tcpListening 准确检测 127.0.0.1 监听状态', async () => {
  assert.equal(await tcpListening(0), false);
  assert.equal(await tcpListening(70000), false);

  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    assert.equal(await tcpListening(port), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  assert.equal(await tcpListening(port), false);
});

test('randomHex / nowSecs / stdoutIsTty / 目录解析', () => {
  assert.equal(randomHex(0), '');
  assert.match(randomHex(8), /^[0-9a-f]{16}$/);
  assert.match(randomHex(16), /^[0-9a-f]{32}$/);
  assert.ok(nowSecs() > 1700000000);
  assert.equal(typeof stdoutIsTty(), 'boolean');

  const fakeHome = '/tmp/agy-fake-home';
  assert.equal(homeDir(fakeHome), fakeHome);
  assert.equal(dataDir({ home: fakeHome }), join(fakeHome, '.agyhub'));
  assert.equal(runDir({ home: fakeHome }), join(fakeHome, '.agyhub', 'run'));
  if (process.platform === 'darwin') {
    assert.equal(logsDir({ home: fakeHome }), join(fakeHome, 'Library', 'Logs'));
  } else {
    assert.equal(logsDir({ home: fakeHome }), join(fakeHome, '.agyhub', 'logs'));
  }
});

test('rotateLog 超过阈值滚动为 .1 且低于阈值不动', () => {
  withTempDir(dir => {
    const logPath = join(dir, 'AgyHub.log');
    writeFileSync(logPath, 'small');
    assert.equal(rotateLog(logPath, 100), false);
    assert.equal(existsSync(logPath), true);
    assert.equal(existsSync(`${logPath}.1`), false);

    writeFileSync(logPath, 'x'.repeat(200));
    assert.equal(rotateLog(logPath, 100), true);
    assert.equal(existsSync(logPath), false);
    assert.equal(readFileSync(`${logPath}.1`, 'utf8'), 'x'.repeat(200));
  });
});

test('chmod600 / chmod700 正确收紧 Unix 权限', () => {
  if (process.platform === 'win32') return;
  withTempDir(dir => {
    const sub = join(dir, 'priv');
    mkdirSync(sub, { mode: 0o755 });
    const file = join(sub, 'secret.json');
    writeFileSync(file, '{}', { mode: 0o644 });

    chmod700(sub);
    chmod600(file);
    assert.equal(statSync(sub).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});
