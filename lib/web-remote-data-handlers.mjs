import { isAbsolute } from 'node:path';
import { publicWebSettings } from './web-ui-settings.mjs';
import { validateSshDestination } from './ssh-remote.mjs';
import { pricedSession } from './native-host.mjs';
import { createPricingStore, estimateCost } from './pricing.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from './locales/index.mjs';

const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value || {}, key)).map(key => [key, value[key]]));
const REQUEST_FIELDS = ['id', 'conversationId', 'timestampMs', 'model', 'role', 'kind', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'thinkingTokens', 'responseTokens', 'cacheHitPercent', 'durationMs', 'ttftMs', 'streamingMs', 'tps', 'status', 'costUsd', 'turnNumber'];
const TURN_FIELDS = ['turnNumber', 'stepIndexStart', 'stepIndexEnd', 'startedAtMs', 'completedAtMs', 'durationMs', 'workedDurationMs', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'contextTokens', 'stepCount', 'status', 'costUsd'];
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function createWebRemoteDataHandlers({ target, remote, dataDir, settings }) {
  const host = validateSshDestination(target);
  if (!isAbsolute(dataDir || '') || typeof settings?.get !== 'function') throw new Error('必须指定服务器数据目录和设置');
  if (!['state', 'dashboard', 'search'].every(method => typeof remote?.[method] === 'function')) throw new Error('必须指定 SSH 远端数据桥');
  const pricing = createPricingStore(dataDir);
  // 只传递服务器固定目标和操作白名单参数，远端失败不读取本机会话。
  const call = async (method, params) => {
    try { return await remote[method](host, params); }
    catch { throw new Error('SSH 远端数据读取失败'); }
  };
  return {
    'settings.get'() { return publicWebSettings(settings.get()); },
    async state(request) {
      const conversationId = request?.conversationId;
      if (typeof conversationId !== 'string' || !VALID_ID.test(conversationId)) throw new Error('无效的会话标识');
      const parsed = await call('state', { conversationId });
      if (parsed?.conversationId !== conversationId) throw new Error('指定会话不存在');
      const value = pricedSession(parsed, pricing.get().rates, settings.get());
      return {
        ...pick(value, ['conversationId', 'modelName', 'contextWindow', 'telemetry']),
        settings: publicWebSettings(settings.get()),
        turns: (value.turns || []).slice(-100).map(turn => pick(turn, TURN_FIELDS)),
        requests: (value.requests || []).slice(-500).map(item => pick(item, REQUEST_FIELDS)),
        errors: [], sessions: [], privacyMode: true
      };
    },
    async dashboard() {
      const value = await call('dashboard', {});
      const prices = pricing.get();
      const mode = settings.get().pricingMode || 'standard';
      const requests = (value.requests || []).slice(0, 500).map(item => pick({ ...item, costUsd: estimateCost(item, prices.rates, { pricingMode: mode }) }, REQUEST_FIELDS));
      return {
        ...pick(value, ['totalRequests', 'totalErrors', 'days', 'updatedAtMs']),
        requests, errors: [], pricing: { ...prices, mode },
        truncated: (value.requests || []).length > requests.length,
        isRemoteSsh: true, accountEmails: [], devices: [], privacyMode: true
      };
    },
    async 'sessions.search'(request) {
      if (!settings.get().sessionSearch) throw new Error('全文搜索已关闭');
      const result = await call('search', { query: request?.query, maxResults: 20 });
      const results = (result.results || []).slice(0, 20);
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
    subagents() { throw new Error('网页只读 SSH 桥不支持子代理遥测'); }
  };
}
