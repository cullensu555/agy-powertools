import { readWebSubagentIds, webSubagentSummary } from './web-subagent-stats.mjs';
import { publicWebSettings } from './web-ui-settings.mjs';
import { createWebSettingsHandler } from './web-settings-handler.mjs';
import { isAbsolute } from 'node:path';
import { parseSessionData } from './session-parser.mjs';
import { usageDashboard } from './analytics.mjs';
import { pricedSession } from './native-host.mjs';
import { createExchangeRateStore, createPricingStore, estimateCost } from './pricing.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from './locales/index.mjs';
import { searchTranscriptsAsync } from './transcript-search.mjs';
import { readWebSearchOptions } from './web-host-handler.mjs';
import { WEB_REQUEST_FIELDS as REQUEST_FIELDS, webSessionView } from './web-session-view.mjs';

const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value || {}, key)).map(key => [key, value[key]]));

export function createWebDataHandlers({ appDataDir, dataDir, settings, parse = parseSessionData, dashboard = usageDashboard, search = searchTranscriptsAsync, translateThinking }) {
  // 路径只能由启动方指定，不能接受网页请求中覆盖服务器目录。
  if (!isAbsolute(appDataDir || '') || !isAbsolute(dataDir || '') || typeof settings?.get !== 'function') throw new Error('必须指定服务器数据目录和设置');
  const pricing = createPricingStore(dataDir);
  const fx = createExchangeRateStore(dataDir);
  return {
    'settings.get'() { return publicWebSettings(settings.get()); },
    'settings.set'(request) { return createWebSettingsHandler(settings)(request); },
    state(request) {
      const parsed = parse(request.conversationId, { appDataDir, includeSessions: false, strict: true });
      if (parsed.conversationId !== request.conversationId) throw new Error('指定会话不存在');
      const value = pricedSession(parsed, pricing.get().rates, settings.get());
      const fxRates = fx.getRates();
      return {
        ...pick(value, ['conversationId', 'modelName', 'contextWindow', 'telemetry', 'costUsd', 'cacheSavingsUsd', 'modelBreakdown']),
        settings: publicWebSettings(settings.get()),
        fxRate: fxRates.CNY, fxRates,
        ...webSessionView(value, Date.now(), request),
        // 不返回提示词、工具输出、本机路径或原始错误内容。
        errors: [], sessions: [], privacyMode: true
      };
    },
    'subagents.stats'(request) {
      const ids = readWebSubagentIds(request);
      const rates = pricing.get().rates;
      const pricingMode = settings.get().pricingMode || 'standard';
      const items = {};
      for (const id of ids) {
        try {
          const parsed = parse(id, { appDataDir, includeSessions: false, strict: true });
          const summary = webSubagentSummary(parsed, id, rates, { pricingMode });
          if (summary) Object.defineProperty(items, id, { value: summary, enumerable: true });
        } catch { /* 缺失或不可读子会话不回退其他会话，也不泄露原始错误。 */ }
      }
      return { items };
    },
    dashboard() {
      const value = dashboard(appDataDir);
      const prices = pricing.get();
      const fxRates = fx.getRates();
      const mode = settings.get().pricingMode || 'standard';
      const requests = (value.requests || []).slice(0, 500).map(item => pick({ ...item, costUsd: estimateCost(item, prices.rates, { pricingMode: mode }) }, REQUEST_FIELDS));
      return {
        ...pick(value, ['totalRequests', 'totalErrors', 'days', 'updatedAtMs']),
        requests, errors: [], pricing: { ...prices, mode },
        fxRate: fxRates.CNY, fxRates,
        truncated: (value.requests || []).length > requests.length,
        isRemoteSsh: false, accountEmails: [], devices: [], privacyMode: true
      };
    },
    async 'sessions.search'(request) {
      if (!settings.get().sessionSearch) throw new Error('全文搜索已关闭');
      const { query, ...options } = readWebSearchOptions(request);
      const result = await search(query, { ...options, appDataDir, maxConversations: 100, maxFileBytes: 1024 * 1024, tailBytes: 512 * 1024 });
      const results = (result.results || []).slice(0, options.maxResults);
      return {
        ...pick(result, ['query', 'scope', 'scannedConversations', 'truncated']),
        truncated: result.truncated === true || (result.results || []).length > results.length,
        results: results.map(item => pick(item, ['conversationId', 'fallbackTitle', 'turnNumber', 'stepIndexStart', 'stepIndex', 'kind', 'snippet', 'matchIndex', 'matchLength', 'timestampMs']))
      };
    },
    'i18n.pack'(request) {
      if (!SUPPORTED_LANGUAGES.includes(request.language)) throw new Error('不支持此语言');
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
