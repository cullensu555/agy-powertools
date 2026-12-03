// 接管必须由调用方明确启用；安装插件不应自动替换旧 AgyHub 服务。
export function createGatewaySupervisor({ controller, isManaged, now = Date.now }) {
  if (typeof controller !== 'function' || typeof isManaged !== 'function') throw new Error('必须提供控制器和接管状态');
  let stopped = false, busy = false, failures = 0, retryAt = 0;
  return {
    async tick() {
      if (stopped || busy || !isManaged() || now() < retryAt) return;
      busy = true;
      try {
        const result = await controller({ method: 'gateway.reconcile' });
        if (result?.ok !== true) throw new Error('网关恢复失败');
        failures = 0; retryAt = 0;
      } catch {
        failures++;
        retryAt = now() + Math.min(60000, 5000 * 2 ** Math.min(failures - 1, 4));
      } finally { busy = false; }
    },
    stop() { stopped = true; },
    status() { return { stopped, busy, failures, retryAt }; }
  };
}
