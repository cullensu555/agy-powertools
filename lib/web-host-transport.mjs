// 网页仅替换传输，不直接暴露桌面宿主。服务端仍必须独立鉴权并校验方法和参数。
const WEB_HOST_METHODS = new Set(['settings.get', 'settings.set', 'state', 'dashboard', 'sessions.search', 'subagents.stats', 'i18n.pack', 'beta.translateThinking']);
const WEB_HOST_ENDPOINT = '/__agy/powertools/rpc';
const WEB_HOST_MAX_RESPONSE_BYTES = 1024 * 1024;

export function createWebHostTransport(config, {
  location = globalThis.location,
  fetch = globalThis.fetch?.bind(globalThis),
  receive = (...args) => globalThis.__agyPowertoolsReceive?.(...args)
} = {}) {
  if (!config || config.endpoint !== WEB_HOST_ENDPOINT || location?.protocol !== 'https:' || typeof fetch !== 'function') {
    throw new Error('网页宿主仅支持固定的同源 HTTPS 接口');
  }
  const origin = new URL(location.origin).origin;
  const endpoint = new URL(WEB_HOST_ENDPOINT, origin);
  if (endpoint.origin !== origin) throw new Error('网页宿主不允许跨域');
  const defaultTimeout = config.scope === 'ssh_web' ? 50000 : 10000;
  const maxTimeout = config.scope === 'ssh_web' ? 50000 : 30000;
  return async function send(raw, timeoutMs = defaultTimeout) {
    const request = JSON.parse(raw);
    if (!Number.isSafeInteger(request?.id) || request.id < 1 || !WEB_HOST_METHODS.has(request.method)) {
      throw new Error('网页宿主不支持此操作');
    }
    // 网页只发送统计定位与显示偏好；原生执行快照留在浏览器，不额外上传工具/错误正文。
    const { execution: _execution, ...webRequest } = request;
    // 凭据由同源安全 cookie 携带，禁止把口令拼进 URL 或使用跨域跳转。
    const controller = new AbortController();
    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, maxTimeout) : defaultTimeout;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(endpoint.href, {
        method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Agy-Powertools': 'web' },
        body: JSON.stringify(webRequest), signal: controller.signal
      });
      if (!response.ok) throw new Error(`网页宿主请求失败 (${response.status})`);
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
        throw new Error('网页宿主响应格式无效');
      }
      // 限制流式读取总量，不能先完整读取再判断大小。
      const reader = response.body?.getReader();
      if (!reader) throw new Error('网页宿主响应体无效');
      let bytes = 0, text = '';
      const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > WEB_HOST_MAX_RESPONSE_BYTES) throw new Error('网页宿主响应过大');
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      const reply = JSON.parse(text);
      if (!reply || typeof reply !== 'object' || Array.isArray(reply) || reply.id !== request.id || !Object.hasOwn(reply, 'result')) {
        throw new Error('网页宿主响应标识无效');
      }
      receive(request.id, reply.result);
    } finally {
      clearTimeout(timer);
    }
  };
}
