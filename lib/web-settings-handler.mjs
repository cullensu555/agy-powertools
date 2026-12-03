import {
  DEFAULT_SETTINGS, normalizeSettings, SUPPORTED_LANGUAGES, CURRENCIES,
  OVERVIEW_RANGE_OPTIONS, PRICING_MODES, TOKEN_UNITS, USER_BUBBLE_PRESETS,
  WORKING_BEAM_PALETTES, SIDEBAR_BEAM_PALETTES, SIDEBAR_BEAM_STYLES,
  COMPOSER_INDICATOR_TONES, COMPOSER_HALO_TONES,
  THINKING_DISPLAY_MODES, THINKING_TRIGGER_MODES
} from './settings.mjs';
import { publicWebSettings, WEB_UI_SETTING_KEYS } from './web-ui-settings.mjs';

const ALLOWED_KEYS = new Set(WEB_UI_SETTING_KEYS);
const ENUMS = Object.freeze({
  language: SUPPORTED_LANGUAGES, currency: CURRENCIES, overviewRange: OVERVIEW_RANGE_OPTIONS,
  pricingMode: PRICING_MODES, tokenUnit: TOKEN_UNITS, userBubblePreset: USER_BUBBLE_PRESETS,
  composerIndicatorTone: COMPOSER_INDICATOR_TONES, composerQuotaWindow: ['auto', '5h', 'weekly', 'both'],
  composerQuotaHaloWindow: ['auto', 'weekly', '5h'], composerQuotaHaloTone: COMPOSER_HALO_TONES,
  composerWorkingBeamPalette: WORKING_BEAM_PALETTES, sidebarRunningBeamPalette: SIDEBAR_BEAM_PALETTES,
  sidebarRunningBeamStyle: SIDEBAR_BEAM_STYLES,
  betaThinkingDisplay: THINKING_DISPLAY_MODES,
  betaThinkingTrigger: THINKING_TRIGGER_MODES
});
const INTEGER_RANGES = Object.freeze({
  userBubbleStrength: [10, 100], composerWorkingBeamSpeed: [25, 200],
  sidebarRunningBeamSpeed: [25, 200]
});

function isPlainDataObject(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// 不使用 normalize 的默认回退来验证用户输入；任何无效项都使整个 patch 失败。
export function validateWebSettingsPatch(value) {
  if (!isPlainDataObject(value)) throw new Error('网页设置必须为普通对象');
  const patch = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !ALLOWED_KEYS.has(key)) throw new Error('网页设置选项不允许修改');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('网页设置不能包含访问器或隐藏字段');
    const item = descriptor.value;
    let valid = false;
    if (Object.hasOwn(ENUMS, key)) valid = typeof item === 'string' && ENUMS[key].includes(item);
    else if (Object.hasOwn(INTEGER_RANGES, key)) {
      const [min, max] = INTEGER_RANGES[key];
      valid = Number.isInteger(item) && item >= min && item <= max;
    } else if (key === 'sidebarProjectLimit') valid = typeof item === 'number' && [0, 1, 2, 3, 4, 5, 10, -1].includes(item);
    else if (key === 'customFontWeight') valid = typeof item === 'number' && [0, 300, 400, 500, 600, 700].includes(item);
    else if (key === 'customFont') valid = typeof item === 'string' && item.length <= 128 && !/[;{}\\<>\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(item);
    else if (key === 'userBubbleColor') valid = typeof item === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.trim());
    else if (typeof DEFAULT_SETTINGS[key] === 'boolean') valid = typeof item === 'boolean';
    if (!valid) throw new Error('网页设置值类型或范围无效');
    patch[key] = item;
  }
  const normalized = normalizeSettings(patch);
  return Object.fromEntries(Object.keys(patch).map(key => [key, normalized[key]]));
}

export function createWebSettingsHandler(settings) {
  if (typeof settings?.get !== 'function' || typeof settings?.set !== 'function') throw new Error('必须提供可读写的设置存储');
  return async function setWebSettings(request) {
    if (!isPlainDataObject(request) || Reflect.ownKeys(request).some(key => !['id', 'method', 'settings'].includes(key))) {
      throw new Error('网页设置请求参数无效');
    }
    const descriptor = Object.getOwnPropertyDescriptor(request, 'settings');
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('网页设置请求缺少有效的设置');
    const patch = validateWebSettingsPatch(descriptor.value);
    // store.set 合并已有桌面设置，不能传公开设置或 normalize 后的完整默认值覆盖私有项。
    return publicWebSettings(await settings.set(patch));
  };
}
