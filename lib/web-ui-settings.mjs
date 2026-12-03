import { DEFAULT_SETTINGS, normalizeSettings } from './settings.mjs';

// 明确列举展示设置，不随桌面设置新增字段扩大公开范围。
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
  'composerQuotaHalo', 'composerQuotaHaloWindow', 'composerQuotaHaloTone', 'subagentTelemetry'
]);

// 请求配置继承桌面已有值，但不属于网页可以修改的展示设置。
export const WEB_INHERITED_SETTING_KEYS = Object.freeze(['contextLimit', 'stageUpdates', 'efficientIO']);

// 桌面宿主专属能力不向网页开放。分支和编辑虽走原生 provider 而非 Node 桥，
// 但尚未验证目标网页 provider 的权限和 conversationOnly 行为，不能仅凭桌面实现默认开启。
const READ_ONLY_SETTINGS = Object.freeze({
  customCssEnabled: false, sshCommandPaste: false, sidebarFolderDrop: false,
  responseBranch: false, messageEdit: false, fileContextMenu: false, autoAllow: false,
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
