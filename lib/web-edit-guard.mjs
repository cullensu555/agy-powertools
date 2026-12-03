// 上游 revertToCascadeStep 的第四个参数 conversationOnly 决定回退是否只动对话。
// 未开启该项时，回退会连工作区文件一起还原；网页端没有独立的文件快照，
// 因此只在上游明确告知已开启时才允许编辑重发，未知一律不放行。

export const WEB_EDIT_REASONS = Object.freeze({
  native: 'native',
  noRevert: 'no-revert',
  filesRevertOnly: 'files-revert-only',
  unknown: 'unknown'
});

export function resolveWebEditSupport({ featureFlag = null, hasRevert = false } = {}) {
  if (hasRevert !== true) return { allowed: false, reason: WEB_EDIT_REASONS.noRevert };
  if (featureFlag === true) return { allowed: true, reason: WEB_EDIT_REASONS.native };
  if (featureFlag === false) return { allowed: false, reason: WEB_EDIT_REASONS.filesRevertOnly };
  return { allowed: false, reason: WEB_EDIT_REASONS.unknown };
}

// 从 provider 链上读取上游特性开关；读不到或值不是布尔都返回 null，绝不猜默认值。
export function readConversationOnlyFlag(providers = [], getFlag = null) {
  const resolve = group => group && typeof group === 'object' && typeof group.conversationOnlyRevertEnabled === 'boolean'
    ? group.conversationOnlyRevertEnabled : null;
  for (const provider of Array.isArray(providers) ? providers : []) {
    const value = provider?.value;
    if (!value || typeof value !== 'object') continue;
    if (typeof getFlag === 'function') {
      let group;
      try { group = getFlag(value); } catch { continue; }
      const resolved = resolve(group);
      if (resolved !== null) return resolved;
      continue;
    }
    if (typeof value.get !== 'function') continue;
    let group;
    try { group = value.get('conversationView'); } catch { continue; }
    const resolved = resolve(group);
    if (resolved !== null) return resolved;
  }
  return null;
}
