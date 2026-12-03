// Chrome DevTools Protocol（CDP）客户端。
//
// 从 Rust 内核 gateway/src/cdp.rs 移植，直接复用 Node 22 内置 WebSocket。
//
// 约束：
//   - 每次连接重新读 DevToolsActivePort（Antigravity 重启后端口会变，绝不缓存）。
//   - `eval()` 必须检查 `exceptionDetails`，否则页面里抛异常也会被当成成功。

import http from 'node:http';
import { devtoolsPort } from './gateway-upstream.mjs';

export function readDebugPort(opts = {}) {
  const port = devtoolsPort(opts);
  if (!port) {
    throw new Error('读不到 DevToolsActivePort（Antigravity 没在运行，或未以 --remote-debugging-port 启动）');
  }
  return port;
}

function httpGetJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.once('end', () => {
        if ((res.statusCode || 0) !== 200) {
          reject(new Error(`CDP HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(new Error(`CDP JSON 解析失败: ${err.message}`));
        }
      });
      res.once('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('CDP HTTP 超时'));
    });
    req.once('error', reject);
  });
}

export class CdpClient {
  constructor(ws, port) {
    this.ws = ws;
    this.port = port;
    this.seq = 0;
    this.pending = new Map();

    ws.addEventListener('message', event => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg && typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`${entry.method} 报错: ${JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result || {});
        }
      }
    });

    const onClose = reason => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.addEventListener('close', () => onClose('CDP 连接已关闭'));
    ws.addEventListener('error', () => onClose('CDP 连接错误'));
  }

  static async connect(opts = {}) {
    const port = typeof opts.port === 'number' ? opts.port : readDebugPort(opts);
    const version = await httpGetJson(`http://127.0.0.1:${port}/json/version`, 5000);
    const wsUrl = version?.webSocketDebuggerUrl;
    if (typeof wsUrl !== 'string' || !wsUrl.startsWith('ws://')) {
      throw new Error('调试端口没有返回有效的 webSocketDebuggerUrl');
    }

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('连 CDP WebSocket 超时'));
      }, 10_000);
      timer.unref?.();
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('连 CDP WebSocket 失败'));
      }, { once: true });
    });

    return new CdpClient(ws, port);
  }

  async listPages() {
    const list = await httpGetJson(`http://127.0.0.1:${this.port}/json/list`, 5000);
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (item?.type !== 'page') continue;
      const url = typeof item.url === 'string' ? item.url : '';
      if (
        url &&
        !url.startsWith('http://127.0.0.1') &&
        !url.startsWith('https://127.0.0.1') &&
        !url.startsWith('http://localhost') &&
        !url.startsWith('https://localhost')
      ) {
        continue;
      }
      if (typeof item.id === 'string' && item.id) {
        out.push({ id: item.id, url });
      }
    }
    return out;
  }

  send(method, params = {}, sessionId = null, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      this.seq += 1;
      const id = this.seq;
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`CDP 发送失败: ${err.message}`));
      }
    });
  }

  async attach(targetId) {
    const res = await this.send('Target.attachToTarget', { targetId, flatten: true });
    if (typeof res?.sessionId !== 'string' || !res.sessionId) {
      throw new Error('attach 没返回 sessionId');
    }
    return res.sessionId;
  }

  async detach(sessionId) {
    try {
      await this.send('Target.detachFromTarget', { sessionId });
    } catch {}
  }

  /**
   * 在目标页面执行 JS 表达式并返回值。
   * ⚠️ 必须检查 exceptionDetails，否则页面里抛异常也会被当成成功。
   */
  async eval(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: false },
      sessionId,
    );
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        '页面脚本执行异常';
      throw new Error(desc);
    }
    return res?.result?.value;
  }

  async reload(sessionId) {
    await this.send('Page.reload', { ignoreCache: false }, sessionId);
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}
