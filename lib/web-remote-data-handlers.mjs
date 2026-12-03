import { readWebSubagentIds, webSubagentSummary } from './web-subagent-stats.mjs';
import { isAbsolute } from 'node:path';
import { publicWebSettings } from './web-ui-settings.mjs';
import { createWebSettingsHandler } from './web-settings-handler.mjs';
import { readWebSearchOptions } from './web-host-handler.mjs';
import { validateSshDestination } from './ssh-remote.mjs';
import { pricedSession } from './native-host.mjs';
import { createExchangeRateStore, createPricingStore, estimateCost } from './pricing.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from './locales/index.mjs';
import { WEB_REQUEST_FIELDS as REQUEST_FIELDS, webSessionView } from './web-session-view.mjs';

const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value || {}, key)).map(key => [key, value[key]]));
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function createWebRemoteDataHandlers({ target, remote, dataDir, settings, translateThinking }) {
  const host = validateSshDestination(target);
  if (!isAbsolute(dataDir || '') || typeof settings?.get !== 'function') throw new Error('必须指定服务器数据目录和设置');
  if (!['state', 'dashboard', 'search'].every(method => typeof remote?.[method] === 'function')) throw new Error('必须指定 SSH 远端数据桥');
  const pricing = createPricingStore(dataDir);
  const fx = createExchangeRateStore(dataDir);
  const webSettings = () => publicWebSettings({ ...settings.get(), ...(typeof remote.subagents === 'function' ? {} : { subagentTelemetry: false }) });
  // 只传递服务器固定目标和操作白名单参数，远端失败不读取本机会话。
  const call = async (method, params) => {
    try { return await remote[method](host, params); }
    catch { throw new Error('SSH 远端数据读取失败'); }
  };
  return {
    'settings.get'() { return webSettings(); },
    async 'settings.set'(request) {
      await createWebSettingsHandler(settings)(request);
      return webSettings();
    },
    async state(request) {
      const conversationId = request?.conversationId;
      if (typeof conversationId !== 'string' || !VALID_ID.test(conversationId)) throw new Error('无效的会话标识');
      const parsed = await call('state', { conversationId });
      if (parsed?.conversationId !== conversationId) throw new Error('指定会话不存在');
      const value = pricedSession(parsed, pricing.get().rates, settings.get());
      const fxRates = fx.getRates();
      return {
        ...pick(value, ['conversationId', 'modelName', 'contextWindow', 'telemetry', 'costUsd', 'cacheSavingsUsd', 'modelBreakdown']),
        settings: webSettings(),
        fxRate: fxRates.CNY, fxRates,
        ...webSessionView(value, Date.now(), request),
        errors: [], sessions: [], privacyMode: true
      };
    },
    async 'subagents.stats'(request) {
      const ids = readWebSubagentIds(request);
      if (typeof remote.subagents !== 'function') throw new Error('SSH 远端不支持子代理统计');
      if (!ids.length) return { items: {} };
      const result = await call('subagents', { conversationIds: ids });
      const sessions = result?.sessions;
      if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) throw new Error('SSH 远端子代理数据无效');
      const rates = pricing.get().rates;
      const pricingMode = settings.get().pricingMode || 'standard';
      const items = {};
      for (const id of ids) {
        if (!Object.hasOwn(sessions, id)) continue;
        const summary = webSubagentSummary(sessions[id], id, rates, { pricingMode });
        if (summary) Object.defineProperty(items, id, { value: summary, enumerable: true });
      }
      return { items };
    },
    async dashboard() {
      const value = await call('dashboard', {});
      const prices = pricing.get();
      const fxRates = fx.getRates();
      const mode = settings.get().pricingMode || 'standard';
      const requests = (value.requests || []).slice(0, 500).map(item => pick({ ...item, costUsd: estimateCost(item, prices.rates, { pricingMode: mode }) }, REQUEST_FIELDS));
      return {
        ...pick(value, ['totalRequests', 'totalErrors', 'days', 'updatedAtMs']),
        requests, errors: [], pricing: { ...prices, mode },
        fxRate: fxRates.CNY, fxRates,
        truncated: (value.requests || []).length > requests.length,
        isRemoteSsh: true, accountEmails: [], devices: [], privacyMode: true
      };
    },
    async 'sessions.search'(request) {
      if (!settings.get().sessionSearch) throw new Error('全文搜索已关闭');
      const options = readWebSearchOptions(request);
      const result = await call('search', options);
      const results = (result.results || []).slice(0, options.maxResults);
      return {
        ...pick(result, ['query', 'scope', 'scannedConversations', 'truncated']),
        truncated: result.truncated === true || (result.results || []).length > results.length,
        results: results.map(item => pick(item, ['conversationId', 'fallbackTitle', 'turnNumber', 'stepIndexStart', 'stepIndex', 'kind', 'snippet', 'matchIndex', 'matchLength', 'timestampMs']))
      };
    },
    'i18n.pack'(request) {
      if (!SUPPORTED_LANGUAGES.includes(request?.language)) throw new Error('不支持此语言');
      return { pack: getLocalePack(request.language), custom: {} };
    },
    async 'beta.translateThinking'(request) {
      if (settings.get().betaThinkingTranslate !== true) {
        return { ok: false, text: '', cached: false, engineUsed: '', code: 'disabled', error: '思维过程翻译未启用' };
      }
      if (typeof translateThinking !== 'function') {
        return { ok: false, text: '', cached: false, engineUsed: '', code: 'unavailable', error: '思维过程翻译暂不可用' };
      }
      return translateThinking(request);
    }
  };
}
