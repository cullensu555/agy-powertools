import { summarizeSubagentSession, shortSubagentModel } from './subagents.mjs';

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const FIELDS = new Set(['id', 'method', 'windowStartedAtMs', 'conversationIds']);
const CONTEXT_NUMBERS = ['usedTokens', 'maxTokens', 'reportedMaxTokens', 'estimatedUsedTokens', 'usedPercent', 'freePercent', 'preCompactUsedTokens', 'preCompactPercent', 'compactions', 'inputTokens', 'cacheReadTokens', 'outputTokens'];
const TELEMETRY_NUMBERS = ['turnCount', 'stepCount', 'modelTimeMs', 'toolTimeMs', 'avgTtftMs', 'p50TtftMs', 'p90TtftMs', 'lastTtftMs', 'bufferedTtftCount', 'ttftCount', 'genuineTtftCount', 'tps', 'peakTps', 'latestTps', 'requestCount', 'errorCount', 'thinkingTokens', 'toolCount', 'timedOutputTokens', 'generationTimeMs', 'totalTokens', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'cacheHitPercent'];
const numbers = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] === null || Number.isFinite(value?.[key])).map(key => [key, value[key]]));
const modelLabel = value => typeof value === 'string' && value.length <= 128 && /^(?:gemini|claude|gpt|o[1-9]|deepseek|qwen|llama|mistral|codestral|kimi|glm|grok|codex)(?:[ ._()+-]|\d)/i.test(value) && /^[a-zA-Z0-9][a-zA-Z0-9 ._()+-]*$/.test(value) ? value : '未知模型';

export function readWebSubagentIds(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !FIELDS.has(key)) || !Array.isArray(value.conversationIds) || value.conversationIds.length > 64) throw new Error('子代理参数无效');
  if (value.conversationIds.some(id => typeof id !== 'string' || !ID_RE.test(id))) throw new Error('子代理会话标识无效');
  return [...new Set(value.conversationIds)];
}

export function webSubagentSummary(parsed, conversationId, rates, options) {
  // 显式核对 ID，解析器或远端返回其他会话时绝不借用其统计。
  if (!parsed || parsed.conversationId !== conversationId) return null;
  const summary = summarizeSubagentSession(parsed, rates, options);
  const context = summary.contextWindow || {};
  const modelName = modelLabel(summary.modelName);
  return {
    conversationId, modelName, shortModel: shortSubagentModel(modelName),
    contextWindow: {
      ...numbers(context, CONTEXT_NUMBERS),
      compactedPending: context.compactedPending === true,
      hasOrchestrator: context.hasOrchestrator === true,
      source: ['post-compact-estimate', 'provider-usage', 'client-estimate', 'transcript'].includes(context.source) ? context.source : '',
      // 分类标签可能含路径、技能标题或提示词，网页只提供总体和模型统计。
      categories: [],
      models: (Array.isArray(context.models) ? context.models : []).slice(0, 32).map((model, index) => ({
        ...numbers(model, ['usedTokens', 'maxTokens', 'usedPercent', 'compactions']),
        key: `model-${index}`, role: ['planner', 'execution'].includes(model?.role) ? model.role : '',
        fullName: modelLabel(model?.fullName), shortName: shortSubagentModel(modelLabel(model?.fullName)),
        isCurrent: model?.isCurrent === true
      }))
    },
    telemetry: numbers(summary.telemetry, TELEMETRY_NUMBERS),
    costUsd: summary.costUsd === null || Number.isFinite(summary.costUsd) ? summary.costUsd : null
  };
}
