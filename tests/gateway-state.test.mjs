import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import {
  Kind,
  clearError,
  currentExeId,
  defaultInjectState,
  defaultLive,
  injectFresh,
  injectLoad,
  injectSave,
  installationOwnsExecutable,
  lastError,
  listenPid,
  live,
  ownedByCurrentInstallation,
  portHolderName,
  readInfo,
  register,
  setError,
  stop,
  unregister,
} from '../lib/gateway-state.mjs';

async function withTempHome(fn) {
  const home = mkdtempSync(join(os.tmpdir(), 'agy-state-'));
  try {
    return await fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('register / readInfo / unregister 仅注销匹配 pid 的登记记录', async () => {
  await withTempHome(home => {
    register(
      Kind.Web,
      { pid: 1001, port: 18898, ready: true, target: '', started: 100, exe_id: 'v1', start_time: 50 },
      { home },
    );
    const info = readInfo(Kind.Web, { home });
    assert.deepEqual(info, {
      pid: 1001,
      port: 18898,
      ready: true,
      target: '',
      started: 100,
      exe_id: 'v1',
      start_time: 50,
    });

    // 不同 pid 注销不能误删新进程登记
    unregister(Kind.Web, 9999, { home });
    assert.ok(readInfo(Kind.Web, { home }));

    unregister(Kind.Web, 1001, { home });
    assert.equal(readInfo(Kind.Web, { home }), null);
  });
});

test('setError / lastError / clearError 正常读写与清理', async () => {
  await withTempHome(home => {
    assert.equal(lastError(Kind.Web, { home }), '');
    setError(Kind.Web, '  端口被占用  \n', { home });
    assert.equal(lastError(Kind.Web, { home }), '端口被占用');
    clearError(Kind.Web, { home });
    assert.equal(lastError(Kind.Web, { home }), '');
  });
});

test('live 识别已登记存活进程、starting 状态、exe_id 匹配以及过期登记清理', async () => {
  await withTempHome(async home => {
    const exeId = '2.19.12-1000-200';
    register(
      Kind.Web,
      { pid: 4321, port: 18898, ready: true, target: '', started: 10, exe_id: exeId, start_time: 999 },
      { home },
    );

    const running = await live(Kind.Web, 18898, {
      home,
      pidAlive: () => true,
      isOurPid: async () => true,
      pidStartTime: async () => 999,
      tcpListening: async p => p === 18898,
      currentExeId: () => exeId,
    });
    assert.deepEqual(running, {
      pid: 4321,
      port: 18898,
      running: true,
      starting: false,
      target: '',
      current: true,
    });

    // ready=false 时报告 starting=true, running=false
    register(
      Kind.SshWeb,
      { pid: 4322, port: 18897, ready: false, target: 'dev-host', started: 11, exe_id: 'old', start_time: 888 },
      { home },
    );
    const starting = await live(Kind.SshWeb, 18897, {
      home,
      pidAlive: () => true,
      isOurPid: async () => true,
      pidStartTime: async () => 888,
      tcpListening: async () => false,
      currentExeId: () => exeId,
    });
    assert.deepEqual(starting, {
      pid: 4322,
      port: 18897,
      running: false,
      starting: true,
      target: 'dev-host',
      current: false,
    });

    // start_time 对不上（PID 被复用）时，必须判为失效并删除过期登记文件
    const stale = await live(Kind.Web, 0, {
      home,
      pidAlive: () => true,
      isOurPid: async () => true,
      pidStartTime: async () => 12345,
      tcpListening: async () => false,
      currentExeId: () => exeId,
    });
    assert.deepEqual(stale, defaultLive());
    assert.equal(readInfo(Kind.Web, { home }), null);
  });
});

test('live 兜底识别老版本进程，同时排除另一个服务已登记的 pid', async () => {
  await withTempHome(async home => {
    // ssh_web 登记了 pid 7001 监听在 18898 上
    register(
      Kind.SshWeb,
      { pid: 7001, port: 18898, ready: true, target: 'remote', started: 1, exe_id: 'v1', start_time: 1 },
      { home },
    );

    // web 查 fallbackPort 18898，遇到 ssh_web 的 pid 7001 必须排除，绝不误认
    const webOverlap = await live(Kind.Web, 18898, {
      home,
      tcpListening: async () => true,
      listenPid: async () => 7001,
      isOurPid: async () => true,
    });
    assert.deepEqual(webOverlap, defaultLive());

    // 换成一个未登记但确认为 agyhub 的旧进程 7002 → 兜底识别，current=false
    const legacy = await live(Kind.Web, 18898, {
      home,
      tcpListening: async () => true,
      listenPid: async () => 7002,
      isOurPid: async pid => pid === 7002,
    });
    assert.deepEqual(legacy, {
      pid: 7002,
      port: 18898,
      running: true,
      starting: false,
      target: '',
      current: false,
    });

    // 非 agyhub 进程占用该端口 → 绝不接管
    const stranger = await live(Kind.Web, 18898, {
      home,
      tcpListening: async () => true,
      listenPid: async () => 8888,
      isOurPid: async () => false,
    });
    assert.deepEqual(stranger, defaultLive());
  });
});

test('installationOwnsExecutable 与 ownedByCurrentInstallation 区分融合备份与旧菜单栏 App', async () => {
  await withTempHome(async home => {
    const current = '/installation/lib/gateway-cli.mjs';
    assert.equal(installationOwnsExecutable(current, current, { home }), true);
    assert.equal(
      installationOwnsExecutable('/Applications/AgyHub.app/Contents/MacOS/agyhub', current, { home }),
      false,
    );
    assert.equal(
      installationOwnsExecutable('/unrelated/powertools/gateway/bin/agyhub', current, { home }),
      false,
    );

    // 构造合法的升级备份目录与 .agy-install.json 回执
    const backupId = '12345678-1234-1234-1234-1234567890ab';
    const pluginDir = join(
      home,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agy-powertools',
      'backups',
      backupId,
      'plugin',
    );
    mkdirSync(join(pluginDir, 'gateway', 'bin'), { recursive: true });
    mkdirSync(join(pluginDir, 'lib'), { recursive: true });
    const backupRustBin = join(pluginDir, 'gateway', 'bin', 'agyhub');
    const backupNodeCli = join(pluginDir, 'lib', 'gateway-cli.mjs');
    writeFileSync(backupRustBin, '');
    writeFileSync(backupNodeCli, '');
    writeFileSync(
      join(pluginDir, '.agy-install.json'),
      JSON.stringify({
        id: 'agy-powertools',
        files: [{ path: 'gateway/bin/agyhub' }, { path: 'lib/gateway-cli.mjs' }],
      }),
    );

    assert.equal(installationOwnsExecutable(backupRustBin, current, { home }), true);
    assert.equal(installationOwnsExecutable(backupNodeCli, current, { home }), true);

    // 通过命令行识别 Node 备份入口
    const ownedNode = await ownedByCurrentInstallation(
      { pid: 5001, port: 18898, running: true, starting: false, target: '', current: false },
      {
        home,
        currentExecutable: current,
        pidExe: async () => '/opt/node/bin/node',
        pidCommand: async () => `/opt/node/bin/node ${backupNodeCli} --port 18898`,
      },
    );
    assert.equal(ownedNode, true);

    // 旧菜单栏 App 必须判定为 owned=false
    const legacyApp = await ownedByCurrentInstallation(
      { pid: 5002, port: 18898, running: true, starting: false, target: '', current: false },
      {
        home,
        currentExecutable: current,
        pidExe: async () => '/Applications/AgyHub.app/Contents/MacOS/agyhub',
        pidCommand: async () => '/Applications/AgyHub.app/Contents/MacOS/agyhub',
      },
    );
    assert.equal(legacyApp, false);
  });
});

test('stop 只停确认存活的网关进程并注销登记，未运行时返回 null', async () => {
  await withTempHome(async home => {
    const stoppedEmpty = await stop(Kind.Web, 0, { home });
    assert.equal(stoppedEmpty, null);

    register(
      Kind.Web,
      { pid: 6100, port: 18898, ready: true, target: '', started: 1, exe_id: 'v1', start_time: 77 },
      { home },
    );
    const killed = [];
    const pid = await stop(Kind.Web, 18898, {
      home,
      pidAlive: () => true,
      isOurPid: async () => true,
      pidStartTime: async () => 77,
      tcpListening: async () => true,
      terminate: async (targetPid, graceMs) => {
        killed.push({ targetPid, graceMs });
        return true;
      },
    });
    assert.equal(pid, 6100);
    assert.deepEqual(killed, [{ targetPid: 6100, graceMs: 3000 }]);
    assert.equal(readInfo(Kind.Web, { home }), null);
  });
});

test('listenPid 与 portHolderName 在真实本地监听端口上返回当前测试进程', async () => {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    const pid = await listenPid(port);
    // 某些受限沙箱环境可能拦截 lsof，能拿到时必须等于当前进程 PID
    if (pid != null) {
      assert.equal(pid, process.pid);
      const holder = await portHolderName(port);
      assert.ok(holder.length > 0);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('currentExeId 返回 <version>-<mtime>-<size> 且文件变动后标识随之变化', async () => {
  await withTempHome(home => {
    const fakeEntry = join(home, 'entry.mjs');
    writeFileSync(fakeEntry, 'console.log(1);\n');
    const id1 = currentExeId({ version: '2.19.12', entryPath: fakeEntry });
    assert.match(id1, /^2\.19\.12-\d+-\d+$/);

    writeFileSync(fakeEntry, 'console.log(123456789);\n');
    const id2 = currentExeId({ version: '2.19.12', entryPath: fakeEntry });
    assert.notEqual(id2, id1);
  });
});

test('injectLoad / injectSave / injectFresh 持久化并按 60 秒和调试端口判定新鲜度', async () => {
  await withTempHome(home => {
    assert.deepEqual(injectLoad({ home }), defaultInjectState());

    const st = {
      ...defaultInjectState(),
      ts: 1000,
      devtools_port: 9222,
      pages: 2,
      zh: true,
      ssh: true,
      ssh_active: true,
      usage: true,
      reloaded: { 'page-1': 998 },
    };
    injectSave(st, { home });
    assert.equal(existsSync(join(home, '.agyhub', 'run', 'inject.json')), true);
    assert.deepEqual(injectLoad({ home }), st);

    assert.equal(injectFresh(st, 9222, { nowSecs: () => 1060 }), true);
    assert.equal(injectFresh(st, 9222, { nowSecs: () => 1061 }), false);
    assert.equal(injectFresh(st, 9333, { nowSecs: () => 1010 }), false);
    assert.equal(injectFresh(st, null, { nowSecs: () => 1010 }), false);
  });
});
