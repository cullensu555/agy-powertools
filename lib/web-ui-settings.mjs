import { DEFAULT_SETTINGS, normalizeSettings } from './settings.mjs';

// 明确列举展示设置，不随桌面设置新增字段扩大公开范围。
// 分支/编辑走原生 provider 而非 Node 桥：分支依赖 forkConversation（实测可用），
// 编辑额外要求上游 conversationOnlyRevertEnabled，由运行时探测拦截，故可放开配置。
export const WEB_UI_SETTING_KEYS = Object.freeze([
  'enabled', 'customFont', 'customFontWeight', 'compact', 'userBubbleTint', 'userBubblePreset',
  'userBubbleColor', 'userBubbleStrength', 'contextRing', 'speedStats', 'composerIndicatorTone',
  'composerIndicatorCompact', 'timing', 'toolDetails', 'turnMeta', 'progress',
  'progressOrb', 'titlebarQuickPanel', 'composerWorkingBeam', 'composerWorkingBeamPalette',
  'composerWorkingBeamSpeed', 'sidebarRunningBeam', 'sidebarRunningBeamPalette',
  'sidebarRunningBeamStyle', 'sidebarRunningBeamSpeed', 'sidebarHideNativeSpinner',
  'sidebarRunningGroup', 'sidebarRunningGroupKeepUnread', 'keepTurnOutline', 'keepOverviewOpen',
  'pinOverview', 'language', 'overviewRange', 'pricingMode', 'tokenUnit', 'currency',
  'sidebarProjectLimit', 'composerQuota', 'composerQuotaWindow', 'overviewQuota',
  'composerQuotaHalo', 'composerQuotaHaloWindow', 'composerQuotaHaloTone', 'subagentTelemetry',
  'responseBranch', 'messageEdit',
  'betaThinkingTranslate', 'betaThinkingDisplay', 'betaThinkingTrigger'
]);

// 请求配置与翻译引擎继承桌面已有值，但不允许网页修改或暴露底层 API 凭据。
// autoExpandThinking 属于纯前端展示行为（只操作当前页面 DOM），但它是「跟随桌面习惯」
// 的偏好：用户在桌面端打开了思考块默认展开，网页端应当保持一致，而不是各调一套。
// 因此放进继承组：读得到桌面值，网页端不提供修改入口。
export const WEB_INHERITED_SETTING_KEYS = Object.freeze([
  'contextLimit', 'stageUpdates', 'efficientIO', 'betaThinkingEngine',
  'autoExpandThinking',
]);

// 桌面宿主专属能力不向网页开放。分支、编辑与思维过程翻译已通过安全边界接入，
// 其余项仍与桌面宿主绑定或涉及本机文件/账号操作。
const READ_ONLY_SETTINGS = Object.freeze({
  customCssEnabled: false, sshCommandPaste: false, sidebarFolderDrop: false,
  fileContextMenu: false, autoAllow: false,
  taskbarBadge: false, macAutoRelaunch: false,
  autoCheckUpdates: false, autoInstallUpdates: false, multiAccount: false,
  accountSwitcher: false, autoSwitchAccount: false,
  betaActivityTranslate: false, betaSidebarTitleTranslate: false, betaComposerPredict: false,
  externalSubagents: false
});

export function publicWebSettings(value = DEFAULT_SETTINGS) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const keys = [...WEB_UI_SETTING_KEYS, ...WEB_INHERITED_SETTING_KEYS];
  const input = Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
  const normalized = normalizeSettings(input);
  return { ...Object.fromEntries(keys.map(key => [key, normalized[key]])), ...READ_ONLY_SETTINGS };
}
