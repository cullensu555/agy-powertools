import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { resolveWebEditSupport, readConversationOnlyFlag, WEB_EDIT_REASONS } from '../lib/web-edit-guard.mjs';

test('编辑重发只在上游明确开启仅对话回退时放行', () => {
  assert.deepEqual(resolveWebEditSupport({ featureFlag: true, hasRevert: true }), { allowed: true, reason: WEB_EDIT_REASONS.native });
  // 上游明确关闭：回退会连工作区文件一起还原，必须拒绝而不是降级执行。
  assert.deepEqual(resolveWebEditSupport({ featureFlag: false, hasRevert: true }), { allowed: false, reason: WEB_EDIT_REASONS.filesRevertOnly });
  // 读不到开关时不得猜默认值。
  assert.deepEqual(resolveWebEditSupport({ featureFlag: null, hasRevert: true }), { allowed: false, reason: WEB_EDIT_REASONS.unknown });
  // 连回退方法都没有时优先报 no-revert。
  assert.deepEqual(resolveWebEditSupport({ featureFlag: true, hasRevert: false }), { allowed: false, reason: WEB_EDIT_REASONS.noRevert });
  assert.deepEqual(resolveWebEditSupport(), { allowed: false, reason: WEB_EDIT_REASONS.noRevert });
});

test('特性开关从 provider 的 get 读取，缺失或异常都返回 null', () => {
  const withFlag = { get: key => key === 'conversationView' ? { conversationOnlyRevertEnabled: true } : undefined };
  const offFlag = { get: () => ({ conversationOnlyRevertEnabled: false }) };
  const missing = { get: () => ({}) };
  const throwing = { get: () => { throw new Error('boom'); } };
  assert.equal(readConversationOnlyFlag([{ value: withFlag }]), true);
  assert.equal(readConversationOnlyFlag([{ value: offFlag }]), false);
  assert.equal(readConversationOnlyFlag([{ value: missing }]), null);
  assert.equal(readConversationOnlyFlag([{ value: throwing }]), null);
  assert.equal(readConversationOnlyFlag([{ value: null }, {}]), null);
  assert.equal(readConversationOnlyFlag(), null);
  assert.equal(readConversationOnlyFlag([{ value: withFlag }], value => value.get('conversationView')), true);
});

// 页面内联实现必须与独立模块保持同一判定，避免两处规则漂移。
test('native-client 内联的对话回退判定与独立模块一致', () => {
  const source = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');
  assert.match(source, /function editSupport\(element\)/);
  assert.match(source, /conversationOnlyRevertEnabled/);
  assert.match(source, /editSupport,ensureRequestHook/);
  for (const reason of ['no-revert', 'native', 'files-revert-only', 'unknown']) {
    assert.ok(source.includes(`'${reason}'`), `缺少判定分支 ${reason}`);
  }
});

test('native-client 在编辑入口与提交处都做拦截', () => {
  const source = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');
  const editResend = source.slice(source.indexOf('async function editAndResend'), source.indexOf('async function forkPoint'));
  assert.ok(editResend.includes('editSupport(element)'), 'editAndResend 必须校验能力');
  const submit = source.slice(source.indexOf('async function submitPendingEditDirectly'), source.indexOf('function mountInlineEdit'));
  assert.ok(submit.includes('editSupport(edit.element)'), '内联提交必须校验能力');
  const begin = source.slice(source.indexOf('async function beginEdit'), source.indexOf('function resumeEdit'));
  assert.ok(begin.includes('editSupport(element)'), 'beginEdit 必须提前拒绝');
});

// 隔离上下文里验证 adapter 暴露 editSupport 且按上游开关返回结果。
test('adapter.editSupport 依据原生开关返回允许或拒绝', () => {
  const make = (flag, { webHost = false } = {}) => {
    const service = { forkConversation() {}, stepHandler: { revertToIndex() {} } };
    const flagProvider = { get: () => ({ conversationOnlyRevertEnabled: flag }) };
    const element = {
      '__reactFiber$fixture': { tag: 10, type: {}, memoizedProps: { value: service }, return: null }
    };
    // provider 链需要能拿到带 get 的开关对象。
    element.__reactFiber$fixture.return = { tag: 10, type: {}, memoizedProps: { value: flagProvider }, return: null };
    const sandbox = { document: { querySelector: () => element } };
    if (webHost) sandbox.__agyWebHostTransport = { endpoint: '/agy-web-host' };
    const context = vm.createContext(sandbox);
    vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), context);
    return context.__agyNativeAdapter.editSupport(element);
  };
  assert.deepEqual(JSON.parse(JSON.stringify(make(true))), { allowed: true, reason: 'native' });
  assert.deepEqual(JSON.parse(JSON.stringify(make(false))), { allowed: false, reason: 'files-revert-only' });
  // 字段存在但不是布尔（undefined）属于"读不到"，不能被当成明确关闭或明确开启。
  // 网页宿主没有文件快照兜底，读不到必须拦；桌面端有原生快照，维持放行。
  assert.deepEqual(JSON.parse(JSON.stringify(make(undefined, { webHost: true }))), { allowed: false, reason: 'unknown' });
  assert.deepEqual(JSON.parse(JSON.stringify(make(undefined))), { allowed: true, reason: 'unknown' });
  assert.deepEqual(JSON.parse(JSON.stringify(make(true, { webHost: true }))), { allowed: true, reason: 'native' });
});
