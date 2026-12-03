import { DEFAULT_SETTINGS, normalizeSettings } from './settings.mjs';

// 明确列举展示设置，不随桌面设置新增字段扩大公开范围。
// 分支/编辑走原生 provider 而非 Node 桥：分支依赖 forkConversation（实测可用），
// 编辑额外要求上游 conversationOnlyRevertEnabled，由运行时探测拦截，故可放开配置。
export const WEB_UI_SETTING_KEYS = Object.freeze([
  'enabled', 'customFont', 'customFontWeight', 'compact', 'userBubbleTint', 'userBubblePreset',
  'userBubbleColor', 'userBubbleStrength', 'contextRing', 'speedStats', 'composerIndicatorTone',
  'composerIndicatorCompact', 'timing', 'toolDetails', 'turnMeta', 'sessionSearch', 'progress',
  'progressOrb', 'titlebarQuickPanel', 'composerWorkingBeam', 'composerWorkingBeamPalette',
  'composerWorkingBeamSpeed', 'sidebarRunningBeam', 'sidebarRunningBeamPalette',
  'sidebarRunningBeamStyle', 'sidebarRunningBeamSpeed', 'sidebarHideNativeSpinner',
  'sidebarRunningGroup', 'sidebarRunningGroupKeepUnread', 'keepTurnOutline', 'keepOverviewOpen',
  'pinOverview', 'language', 'overviewRange', 'pricingMode', 'tokenUnit', 'currency',
  'sidebarProjectLimit', 'composerQuota', 'composerQuotaWindow', 'overviewQuota',
  'composerQuotaHalo', 'composerQuotaHaloWindow', 'composerQuotaHaloTone', 'subagentTelemetry',
  'responseBranch', 'messageEdit'
]);

// 请求配置继承桌面已有值，但不属于网页可以修改的展示设置。
export const WEB_INHERITED_SETTING_KEYS = Object.freeze(['contextLimit', 'stageUpdates', 'efficientIO']);

// 桌面宿主专属能力不向网页开放。分支与编辑已改为原生 provider + 运行时能力探测，
// 因此不再在此固定关闭；其余项仍与桌面宿主绑定或涉及本机文件/账号操作。
const READ_ONLY_SETTINGS = Object.freeze({
  customCssEnabled: false, sshCommandPaste: false, sidebarFolderDrop: false,
  fileContextMenu: false, autoAllow: false,
  taskbarBadge: false, macAutoRelaunch: false,
  autoCheckUpdates: false, autoInstallUpdates: false, multiAccount: false,
  accountSwitcher: false, autoSwitchAccount: false, betaThinkingTranslate: false,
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
