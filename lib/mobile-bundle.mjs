import { createHash } from 'node:crypto';
import { declaredNativeNames } from './native-cache.mjs';
import { publicWebSettings, WEB_UI_SETTING_KEYS } from './web-ui-settings.mjs';

export const WEB_HOST_ENDPOINT = '/__agy/powertools/rpc';
export const WEB_HOST_STARTUP_METHODS = Object.freeze(['settings.get', 'state']);

// 延迟加载宿主，避免 native-host 接线此模块时形成静态循环。
export async function createMobileBundle({ origin, targetBundleSource, settings, dataDir, fxRates, scope = 'web' }) {
  if (!['web', 'ssh_web'].includes(scope)) throw new Error('移动 bundle 范围无效');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) {
    throw new Error('移动 bundle 必须使用固定的同源 HTTPS 来源');
  }
  if (typeof targetBundleSource !== 'string' || !targetBundleSource || Buffer.byteLength(targetBundleSource) > 32 * 1024 * 1024) {
    throw new Error('必须提供目标页面 bundle 源码（不超过 32 MiB）');
  }
  const declaredNames = declaredNativeNames(targetBundleSource);
  if (!declaredNames.length) throw new Error('目标页面 bundle 未声明原生组件');
  const { nativeSource, nativeBundleHash } = await import('./native-host.mjs');
  const uiSettings = publicWebSettings(settings);
  const source = nativeSource(origin, declaredNames, {
    // 网页重置展示项时也不能用默认值改变桌面继承的请求配置。
    dataDir, settingsObj: uiSettings, defaultSettingsObj: publicWebSettings({
      stageUpdates: uiSettings.stageUpdates, contextLimit: uiSettings.contextLimit, efficientIO: uiSettings.efficientIO
    }),
    customI18nObj: [], customCss: '', fxRates
  });
  const bootstrap = `if(location.origin===${JSON.stringify(origin)}&&window===window.top){globalThis.__agyWebHostTransport=${JSON.stringify({ endpoint: WEB_HOST_ENDPOINT, scope })};globalThis.__agyWebWritableSettings=${JSON.stringify(WEB_UI_SETTING_KEYS)};}\n`;
  return {
    source: bootstrap + source, declaredNames,
    targetBundleHash: createHash('sha256').update(targetBundleSource).digest('hex'),
    bundleHash: nativeBundleHash(), settings: uiSettings,
    endpoint: WEB_HOST_ENDPOINT, startupMethods: [...WEB_HOST_STARTUP_METHODS]
  };
}
