import { publicWebSettings } from './web-ui-settings.mjs';
import { isAbsolute } from 'node:path';
import { parseSessionData } from './session-parser.mjs';
import { usageDashboard } from './analytics.mjs';
import { pricedSession } from './native-host.mjs';
import { createPricingStore, estimateCost } from './pricing.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from './locales/index.mjs';
import { searchTranscriptsAsync } from './transcript-search.mjs';

const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value || {}, key)).map(key => [key, value[key]]));
const REQUEST_FIELDS = ['id', 'conversationId', 'timestampMs', 'model', 'role', 'kind', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'thinkingTokens', 'responseTokens', 'cacheHitPercent', 'durationMs', 'ttftMs', 'streamingMs', 'tps', 'status', 'costUsd', 'turnNumber'];
const TURN_FIELDS = ['turnNumber', 'stepIndexStart', 'stepIndexEnd', 'startedAtMs', 'completedAtMs', 'durationMs', 'workedDurationMs', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'contextTokens', 'stepCount', 'status', 'costUsd'];

export function createWebDataHandlers({ appDataDir, dataDir, settings, parse = parseSessionData, dashboard = usageDashboard, search = searchTranscriptsAsync }) {
  // 路径只能由启动方指定，不能接受网页请求中覆盖服务器目录。
  if (!isAbsolute(appDataDir || '') || !isAbsolute(dataDir || '') || typeof settings?.get !== 'function') throw new Error('必须指定服务器数据目录和设置');
  const pricing = createPricingStore(dataDir);
  return {
    'settings.get'() { return publicWebSettings(settings.get()); },
    state(request) {
      const parsed = parse(request.conversationId, { appDataDir, includeSessions: false, strict: true });
      if (parsed.conversationId !== request.conversationId) throw new Error('指定会话不存在');
      const value = pricedSession(parsed, pricing.get().rates, settings.get());
      return {
        ...pick(value, ['conversationId', 'modelName', 'contextWindow', 'telemetry']),
        settings: publicWebSettings(settings.get()),
        turns: (value.turns || []).slice(-100).map(turn => pick(turn, TURN_FIELDS)),
        requests: (value.requests || []).slice(-500).map(item => pick(item, REQUEST_FIELDS)),
        // 不返回提示词、工具输出、本机路径或原始错误内容。
        errors: [], sessions: [], privacyMode: true
      };
    },
    dashboard() {
      const value = dashboard(appDataDir);
      const prices = pricing.get();
      const mode = settings.get().pricingMode || 'standard';
      const requests = (value.requests || []).slice(0, 500).map(item => pick({ ...item, costUsd: estimateCost(item, prices.rates, { pricingMode: mode }) }, REQUEST_FIELDS));
      return {
        ...pick(value, ['totalRequests', 'totalErrors', 'days', 'updatedAtMs']),
        requests, errors: [], pricing: { ...prices, mode },
        truncated: (value.requests || []).length > requests.length,
        isRemoteSsh: false, accountEmails: [], devices: [], privacyMode: true
      };
    },
    async 'sessions.search'(request) {
      if (!settings.get().sessionSearch) throw new Error('全文搜索已关闭');
      const result = await search(request.query, { appDataDir, maxResults: 20, maxConversations: 100, maxFileBytes: 1024 * 1024, tailBytes: 512 * 1024 });
      return {
        ...pick(result, ['query', 'scope', 'scannedConversations', 'truncated']),
        results: (result.results || []).map(item => pick(item, ['conversationId', 'fallbackTitle', 'turnNumber', 'stepIndexStart', 'stepIndex', 'kind', 'snippet', 'matchIndex', 'matchLength', 'timestampMs']))
      };
    },
    'i18n.pack'(request) {
      if (!SUPPORTED_LANGUAGES.includes(request.language)) throw new Error('不支持此语言');
      return { pack: getLocalePack(request.language), custom: {} };
    }
  };
}
