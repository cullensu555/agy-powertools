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
  'pinOverview', 'language', 'overviewRange', 'pricingMode', 'tokenUnit', 'currency', 'contextLimit',
  'sidebarProjectLimit'
]);

// 网页只读桥不具备这些桌面能力；覆盖原生 UI 中的默认开启值。
const READ_ONLY_SETTINGS = Object.freeze({
  customCssEnabled: false, sshCommandPaste: false, sidebarFolderDrop: false,
  responseBranch: false, messageEdit: false, fileContextMenu: false, autoAllow: false,
  subagentTelemetry: false, taskbarBadge: false, macAutoRelaunch: false,
  autoCheckUpdates: false, autoInstallUpdates: false, multiAccount: false,
  accountSwitcher: false, autoSwitchAccount: false, betaThinkingTranslate: false,
  betaActivityTranslate: false, betaSidebarTitleTranslate: false, betaComposerPredict: false,
  externalSubagents: false
});

export function publicWebSettings(value = DEFAULT_SETTINGS) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const input = Object.fromEntries(WEB_UI_SETTING_KEYS.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
  const normalized = normalizeSettings(input);
  return { ...Object.fromEntries(WEB_UI_SETTING_KEYS.map(key => [key, normalized[key]])), ...READ_ONLY_SETTINGS };
}
