const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value || {}, key)).map(key => [key, value[key]]));

export const WEB_REQUEST_FIELDS = ['id', 'conversationId', 'timestampMs', 'model', 'role', 'kind', 'stepIndex', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'thinkingTokens', 'responseTokens', 'cacheHitPercent', 'durationMs', 'ttftMs', 'streamingMs', 'tps', 'tpsMode', 'tpsDurationMs', 'retries', 'status', 'costUsd', 'turnNumber'];
const TURN_FIELDS = ['turnNumber', 'stepIndexStart', 'stepIndexEnd', 'startedAtMs', 'startedAtIso', 'completedAtMs', 'completedAtIso', 'durationMs', 'workedDurationMs', 'inputTokens', 'newInputTokens', 'totalInputTokens', 'cacheReadTokens', 'outputTokens', 'thinkingTokens', 'contextTokens', 'stepCount', 'status', 'costUsd', 'modelName', 'shortModel', 'models', 'cacheHitPercent', 'requestCount', 'tps', 'isCompactionTurn', 'compactionCount', 'compactionDurationMs'];
const PROGRESS_NUMBERS = ['completed', 'total', 'percent', 'updatedAtMs', 'startedAtMs', 'toolCount', 'elapsedMs', 'phaseElapsedMs', 'phaseStartedAtMs', 'retryCount', 'activeSubagentCount', 'silentSinceMs', 'silentMs'];
const STATUSES = ['idle', 'running', 'complete', 'stopped', 'canceling', 'error'];
const PHASES = ['', 'background', 'subagent', 'waiting', 'tool', 'streaming', 'retrying', 'thinking'];

const TOOL_LABELS = Object.freeze({ commands: '命令', reads: '文件读取', edits: '文件修改', searches: '搜索', other: '工具调用' });
const TASK_STATUSES = ['pending', 'running', 'complete', 'skipped', 'failed'];
const ACTIVITY_STATUSES = ['running', 'complete', 'recorded'];
const records = value => Array.isArray(value) ? value : [];
const safeIndex = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;

export const WEB_SESSION_LIMITS = Object.freeze({ turns: 100, requests: 500, toolsPerTurn: 50, tools: 500, tasks: 100, recentActivity: 4 });

function safeTool(call, ordinal, stepIndex = 0) {
  const groupKey = typeof call?.groupKey === 'string' && Object.hasOwn(TOOL_LABELS, call.groupKey) ? call.groupKey : 'other';
  const groupLabel = TOOL_LABELS[groupKey];
  const durationMs = Number.isFinite(call?.durationMs) && call.durationMs >= 0 ? call.durationMs : null;
  return {
    id: `step-${safeIndex(call?.stepIndex, stepIndex)}-tool-${ordinal}`,
    stepIndex: safeIndex(call?.stepIndex, stepIndex), groupKey, groupLabel,
    itemLabel: `${groupLabel} ${ordinal + 1}`,
    detailTitle: durationMs === null ? '耗时未知（详情已隐藏）' : `耗时 ${durationMs} 毫秒（详情已隐藏）`,
    durationMs, outputPreview: ''
  };
}

// 索引从 0 开始，end 不包含在范围内；翻页仍沿用同一 DTO 和响应上限。
export function readWebSessionViewOptions(request = {}) {
  const options = {};
  for (const [key, limit] of [['turnRange', WEB_SESSION_LIMITS.turns], ['requestRange', WEB_SESSION_LIMITS.requests]]) {
    if (!Object.hasOwn(request, key)) continue;
    const range = request[key];
    if (!range || typeof range !== 'object' || Array.isArray(range) ||
        Object.keys(range).some(name => !['start', 'end'].includes(name)) ||
        !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
        range.start < 0 || range.end <= range.start || range.end - range.start > limit) {
      throw new Error('会话明细范围无效');
    }
    options[key] = { start: range.start, end: range.end };
  }
  if (Object.hasOwn(request, 'turnStepIndex')) {
    if (!Number.isSafeInteger(request.turnStepIndex) || request.turnStepIndex < 0 || options.turnRange) {
      throw new Error('会话轮次索引无效');
    }
    options.turnStepIndex = request.turnStepIndex;
  }
  return options;
}

function detailRange(total, requested, limit) {
  return requested
    ? { start: Math.min(requested.start, total), end: Math.min(requested.end, total) }
    : { start: Math.max(0, total - limit), end: total };
}

export function webSessionView(value, now = Date.now(), request = {}) {
  const options = readWebSessionViewOptions(request);
  const turns = value.turns || [], requests = value.requests || [];
  const turnIndex = Object.hasOwn(options, 'turnStepIndex')
    ? turns.findIndex(turn => turn.stepIndexStart <= options.turnStepIndex && turn.stepIndexEnd >= options.turnStepIndex)
    : null;
  const turnRange = turnIndex === null ? detailRange(turns.length, options.turnRange, WEB_SESSION_LIMITS.turns)
    : turnIndex < 0 ? { start: 0, end: 0 } : { start: turnIndex, end: turnIndex + 1 };
  const requestRange = detailRange(requests.length, options.requestRange, WEB_SESSION_LIMITS.requests);
  const progress = value.progress || {};
  const safeProgress = Object.fromEntries(PROGRESS_NUMBERS
    .filter(key => progress[key] === null || Number.isFinite(progress[key]))
    .map(key => [key, progress[key]]));
  safeProgress.status = STATUSES.includes(progress.status) ? progress.status : 'idle';
  safeProgress.phase = PHASES.includes(progress.phase) ? progress.phase : '';
  safeProgress.stale = progress.stale === true;
  // phaseDetail 通常含工具、文件或子代理标题；只保留解析器的纯状态标记。
  safeProgress.phaseDetail = ['thinking', 'waiting-model'].includes(progress.phaseDetail) ? progress.phaseDetail : '';
  if (safeProgress.status === 'running' && Number.isFinite(safeProgress.phaseElapsedMs)) {
    safeProgress.phaseStartedAtMs = now - safeProgress.phaseElapsedMs;
  }
  const tasks = records(progress.tasks);
  safeProgress.totalTaskCount = tasks.length;
  safeProgress.tasksTruncated = tasks.length > WEB_SESSION_LIMITS.tasks;
  // 原 UI 只按数组计算百分比；超限时宁可不展示列表，也不能把局部进度冒充全量。
  safeProgress.tasks = safeProgress.tasksTruncated ? [] : tasks.map((task, i) => ({
    title: `任务${i + 1}（名称已隐藏）`,
    status: TASK_STATUSES.includes(task?.status) ? task.status : 'pending'
  }));
  if (Array.isArray(progress.tasks)) {
    safeProgress.completed = tasks.filter(task => task?.status === 'complete').length;
    safeProgress.total = tasks.length;
    safeProgress.percent = tasks.length ? Math.round(safeProgress.completed / tasks.length * 100) : null;
  }
  const activity = records(progress.recentActivity);
  safeProgress.recentActivity = activity.slice(-WEB_SESSION_LIMITS.recentActivity).map((call, i) => {
    const ordinal = activity.length - Math.min(activity.length, WEB_SESSION_LIMITS.recentActivity) + i;
    const safe = safeTool(call, ordinal);
    return { id: safe.id, label: safe.itemLabel, detail: safe.detailTitle, groupKey: safe.groupKey,
      durationMs: safe.durationMs, status: ACTIVITY_STATUSES.includes(call?.status) ? call.status : 'recorded' };
  });
  const totalToolCount = turns.reduce((sum, turn) => sum + records(turn.toolCalls).length, 0);
  let remainingTools = WEB_SESSION_LIMITS.tools - safeProgress.recentActivity.length;
  let returnedToolCount = 0;
  const safeTurns = turns.slice(turnRange.start, turnRange.end).map((turn, turnOffset) => {
    const calls = records(turn.toolCalls);
    const toolCalls = calls.slice(0, Math.min(WEB_SESSION_LIMITS.toolsPerTurn, remainingTools))
      .map((call, i) => safeTool(call, i, safeIndex(turn.stepIndexStart, turnRange.start + turnOffset)));
    remainingTools -= toolCalls.length;
    returnedToolCount += toolCalls.length;
    const groups = new Map();
    for (const call of toolCalls) {
      if (!groups.has(call.groupKey)) groups.set(call.groupKey, { groupKey: call.groupKey, groupLabel: call.groupLabel, items: [] });
      groups.get(call.groupKey).items.push(call);
    }
    return { ...pick(turn, TURN_FIELDS), toolCalls, toolGroups: [...groups.values()],
      totalToolCount: calls.length, toolsTruncated: toolCalls.length < calls.length };
  });
  return {
    turns: safeTurns,
    requests: requests.slice(requestRange.start, requestRange.end).map(item => pick(item, WEB_REQUEST_FIELDS)),
    totalTurnCount: turns.length,
    totalRequestCount: requests.length,
    totalToolCount,
    toolsTruncated: returnedToolCount < totalToolCount,
    turnsTruncated: turnRange.end - turnRange.start < turns.length,
    requestsTruncated: requestRange.end - requestRange.start < requests.length,
    turnRange, requestRange,
    detailLimits: WEB_SESSION_LIMITS,
    progress: safeProgress,
    privacyCapabilities: { toolStats: true, taskStats: true, toolDetails: false, taskDetails: false, recentActivity: false }
  };
}
