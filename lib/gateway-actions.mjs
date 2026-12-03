// 桌面版 Antigravity 注入巡检（SSH 入口解锁、中文还原等兼容能力）。
//
// 从 Rust 内核 gateway/src/actions.rs 移植。
//
// 约束：
//   - SSH 解锁刷新同一窗口前必须先落盘 `reloaded` 记录，防止反复刷新死循环。
//   - 关闭中文时先落盘配置再调 restoreZhUi，避免巡检中途回注。

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, readDebugPort } from './gateway-cdp.mjs';
import { injectLoad, injectSave } from './gateway-state.mjs';
import { dataDir, nowSecs } from './gateway-sys.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = resolve(MODULE_DIR, '..', 'gateway', 'assets');

function loadAssetText(name) {
  try {
    return readFileSync(join(ASSETS_DIR, name), 'utf8');
  } catch {
    return '';
  }
}

const SSH_UNLOCK_OFF = '(function(){var S=window.__AGY_SSH_UNLOCK__;if(S){S.off=true;}return true;})()';
const PROBE_JS = `(function(){
  var s = window.__AGY_SSH_UNLOCK__;
  return {
    zh: !!window.__AGY_ZH__,
    ssh: !!(s && !s.off),
    usage: !!window.__AGY_USAGE__,
    patched: s ? (s.patched || 0) : 0,
    ready: document.readyState
  };
})()`;

function truncate(str, max) {
  const s = String(str || '');
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function loadZhPack(opts = {}) {
  const customDir = join(dataDir(opts), 'zh-pack');
  const readPair = dir => {
    try {
      const dict = readFileSync(join(dir, 'zh-dict.json'), 'utf8');
      const rules = readFileSync(join(dir, 'zh-rules.json'), 'utf8');
      const injector = readFileSync(join(dir, 'zh-inject.js'), 'utf8');
      JSON.parse(dict);
      JSON.parse(rules);
      return { dict, rules, injector };
    } catch {
      return null;
    }
  };
  return readPair(customDir) || readPair(ASSETS_DIR);
}

function buildZhExpr(opts = {}) {
  const pack = loadZhPack(opts);
  if (!pack) throw new Error('内置中文词库解析失败');
  return `(function(){
${pack.injector}
function __agyZhStart(){try{__AGY_ZH_INSTALL__(${pack.dict},${pack.rules});}catch(e){console.warn('[agy-zh]',e);}}
if(document.body){__agyZhStart();}
else{document.addEventListener('DOMContentLoaded',__agyZhStart,{once:true});}
return true;
})()`;
}

function buildUsageDesktopExpr() {
  const pricing = loadAssetText('pricing.json');
  const script = loadAssetText('usage-indicator.js');
  if (!script) return '';
  return `(function(){
  try {
    if (!document.getElementById('agy-pricing')) {
      var el = document.createElement('script');
      el.id = 'agy-pricing';
      el.type = 'application/json';
      el.textContent = ${JSON.stringify(pricing)};
      (document.head || document.documentElement).appendChild(el);
    }
  } catch (e) {}
})();
${script}`;
}

async function installSshHook(cdp, sid, mayReload) {
  const hook = loadAssetText('ssh-unlock-hook.js');
  if (!hook) throw new Error('缺少 ssh-unlock-hook.js');
  await cdp.eval(sid, hook);
  if (!mayReload) return false;

  try { await cdp.send('Page.enable', {}, sid); } catch {}
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: hook }, sid);
  await cdp.reload(sid);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 400));
    try {
      const probe = await cdp.eval(sid, PROBE_JS);
      if (probe?.ssh && probe?.ready === 'complete') return true;
    } catch {}
  }
  return true;
}

/** 巡检所有 Antigravity 页面并按需补注入。 */
export async function ensureInjected(wantZh, wantSsh, wantUsage, forceSshReload = false, opts = {}) {
  const port = readDebugPort(opts);
  const st = injectLoad(opts);
  if (st.devtools_port !== port) {
    st.reloaded = {};
  }

  const rep = { pages: 0, zh_ok: 0, ssh_ok: 0, ssh_active: 0, usage_ok: 0, actions: [], errors: [] };
  let errMsg = '';
  let cdp = null;

  try {
    const connect = opts.connectCdp || (() => CdpClient.connect({ ...opts, port }));
    cdp = await connect();
    const pages = await cdp.listPages();
    rep.pages = pages.length;
    if (pages.length === 0) {
      throw new Error('没有找到 Antigravity 页面（窗口可能还没打开）');
    }

    const zhSrc = wantZh ? buildZhExpr(opts) : null;
    const usageSrc = wantUsage ? buildUsageDesktopExpr() : '';

    for (const p of pages) {
      let sid;
      try {
        sid = await cdp.attach(p.id);
      } catch (err) {
        rep.errors.push(`attach 失败: ${err.message}`);
        continue;
      }

      try {
        const probe = (await cdp.eval(sid, PROBE_JS).catch(() => null)) || {};
        const hadZh = Boolean(probe.zh);
        let hasSsh = Boolean(probe.ssh);

        if (wantSsh && !hasSsh) {
          const mayReload = forceSshReload || !Object.hasOwn(st.reloaded, p.id);
          // 刷新之前立即落盘，防止超时中断导致死循环反复刷页
          if (mayReload) {
            st.reloaded[p.id] = nowSecs();
            injectSave(st, opts);
          }
          try {
            const reloaded = await installSshHook(cdp, sid, mayReload);
            rep.actions.push(`SSH 钩子已装${reloaded ? '并刷新' : ''}: ${truncate(p.url, 50)}`);
            hasSsh = true;
          } catch (err) {
            rep.errors.push(`SSH 注入失败: ${err.message}`);
          }
        }
        if (hasSsh) {
          rep.ssh_ok += 1;
          const after = (await cdp.eval(sid, PROBE_JS).catch(() => null)) || {};
          if (Number(after.patched) > 0) rep.ssh_active += 1;
        }

        if (zhSrc) {
          let stillHasZh = hadZh;
          if (wantSsh && !probe.ssh) {
            const after = (await cdp.eval(sid, PROBE_JS).catch(() => null)) || {};
            stillHasZh = Boolean(after.zh);
          }
          if (stillHasZh) {
            rep.zh_ok += 1;
          } else {
            try {
              await cdp.eval(sid, zhSrc);
              rep.zh_ok += 1;
              rep.actions.push(`已注入中文: ${truncate(p.url, 50)}`);
            } catch (err) {
              rep.errors.push(`中文注入失败: ${err.message}`);
            }
          }
        }

        if (wantUsage && usageSrc) {
          const after = (await cdp.eval(sid, PROBE_JS).catch(() => null)) || {};
          if (after.usage) {
            rep.usage_ok += 1;
          } else {
            try {
              await cdp.eval(sid, usageSrc);
              rep.usage_ok += 1;
              rep.actions.push(`已注入用量指示器: ${truncate(p.url, 50)}`);
            } catch (err) {
              rep.errors.push(`用量指示器注入失败: ${err.message}`);
            }
          }
        }
      } finally {
        await cdp.detach(sid);
      }
    }

    if (wantSsh) {
      const aliveIds = new Set(pages.map(p => p.id));
      for (const id of Object.keys(st.reloaded)) {
        if (!aliveIds.has(id)) delete st.reloaded[id];
      }
    }
  } catch (err) {
    errMsg = err.message || String(err);
  } finally {
    cdp?.close();
  }

  st.ts = nowSecs();
  st.devtools_port = port;
  if (!errMsg) {
    st.pages = rep.pages;
    st.zh = wantZh && rep.pages > 0 && rep.zh_ok === rep.pages;
    st.ssh = wantSsh && rep.pages > 0 && rep.ssh_ok === rep.pages;
    st.ssh_active = wantSsh && rep.ssh_active > 0;
    st.usage = wantUsage && rep.pages > 0 && rep.usage_ok === rep.pages;
    st.error = rep.errors.join('; ');
    injectSave(st, opts);
    return rep;
  }

  st.pages = 0;
  st.zh = false;
  st.ssh = false;
  st.ssh_active = false;
  st.usage = false;
  st.error = errMsg;
  injectSave(st, opts);
  throw new Error(errMsg);
}

/** 关闭 SSH 解锁钩子。 */
export async function sshUnlockOff(opts = {}) {
  const port = readDebugPort(opts);
  const cdp = await (opts.connectCdp || (() => CdpClient.connect({ ...opts, port })))();
  try {
    const pages = await cdp.listPages();
    let count = 0;
    for (const p of pages) {
      const sid = await cdp.attach(p.id);
      try {
        await cdp.eval(sid, SSH_UNLOCK_OFF);
        count += 1;
      } finally {
        await cdp.detach(sid);
      }
    }
    const st = injectLoad(opts);
    st.ssh = false;
    st.ssh_active = false;
    injectSave(st, opts);
    return `已关闭 ${count} 个页面的 SSH 解锁钩子`;
  } finally {
    cdp.close();
  }
}

/** 关闭中文时还原界面。 */
export async function restoreZhUi(keepSshHook = false, opts = {}) {
  const restoreJs = loadAssetText('stop-zh-restore.js');
  const port = readDebugPort(opts);
  const cdp = await (opts.connectCdp || (() => CdpClient.connect({ ...opts, port })))();
  try {
    const pages = await cdp.listPages();
    let count = 0;
    for (const p of pages) {
      const sid = await cdp.attach(p.id);
      try {
        if (restoreJs) {
          await cdp.eval(sid, restoreJs);
        }
        if (keepSshHook) {
          await installSshHook(cdp, sid, false);
        }
        count += 1;
      } finally {
        await cdp.detach(sid);
      }
    }
    const st = injectLoad(opts);
    st.zh = false;
    injectSave(st, opts);
    return `已还原 ${count} 个页面的界面`;
  } finally {
    cdp.close();
  }
}
