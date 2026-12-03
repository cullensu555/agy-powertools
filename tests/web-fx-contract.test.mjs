import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWebDataHandlers } from '../lib/web-data-handlers.mjs';
import { createWebRemoteDataHandlers } from '../lib/web-remote-data-handlers.mjs';
import { createExchangeRateStore, DEFAULT_FX_RATES, FX_CURRENCIES, formatCurrency, isValidFxRate } from '../lib/pricing.mjs';

function fixture(t, record) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pt-web-fx-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const cachePath = join(dataDir, 'fx-rate.json');
  if (record !== undefined) writeFileSync(cachePath, JSON.stringify(record));
  const settings = { get: () => ({ currency: 'CNY', pricingMode: 'standard' }) };
  const parsed = { conversationId: 'sample', requests: [], turns: [], telemetry: {},
    fxRate: 9, fxRates: { CNY: 9, unknown: 'fixture-secret' }, unknown: 'fixture-secret' };
  const dashboardValue = { requests: [], days: [], totalRequests: 0,
    fxRate: 9, fxRates: { CNY: 9, unknown: 'fixture-secret' }, unknown: 'fixture-secret' };
  const local = createWebDataHandlers({ dataDir, appDataDir: dataDir, settings,
    parse: () => parsed, dashboard: () => dashboardValue });
  const ssh = createWebRemoteDataHandlers({ dataDir, settings, target: 'fixture-ssh', remote: {
    state: async () => parsed, dashboard: async () => dashboardValue, search: async () => ({ results: [] })
  } });
  return { dataDir, cachePath, read: async () => [
    local.state({ conversationId: 'sample' }), local.dashboard(),
    await ssh.state({ conversationId: 'sample' }), await ssh.dashboard()
  ] };
}

function assertRates(outputs, expected) {
  for (const output of outputs) {
    assert.equal(output.fxRate, expected.CNY);
    assert.equal(typeof output.fxRate, 'number');
    assert.deepEqual(output.fxRates, expected);
    assert.deepEqual(Object.keys(output.fxRates).sort(), [...FX_CURRENCIES].sort());
    for (const [currency, value] of Object.entries(output.fxRates)) {
      assert.equal(isValidFxRate(value, currency), true);
      assert.equal(typeof value, 'number');
    }
    const json = JSON.stringify(output);
    for (const privateValue of ['fixture-secret', '/private/fx-cache', 'fx-rate.json']) {
      assert.equal(json.includes(privateValue), false);
    }
    assert.equal(Object.hasOwn(output, 'unknown'), false);
  }
}

test('本机与 SSH 的 state/dashboard 仅返回桌面同口径缓存数值映射，支持 USD/CNY 格式化', async t => {
  const rates = { ...DEFAULT_FX_RATES, CNY: 7.25, EUR: 0.91, JPY: 151 };
  const record = { rates: { ...rates, unknown: 'fixture-secret', USD: 99 },
    source: '/private/fx-cache/fixture-secret', updatedAt: 1, token: 'fixture-secret' };
  const options = fixture(t, record);
  const original = readFileSync(options.cachePath, 'utf8');
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('禁止汇率网络请求'); });
  const outputs = await options.read();
  assertRates(outputs, createExchangeRateStore(options.dataDir).getRates());
  assertRates(outputs, rates);
  for (const output of outputs) {
    assert.equal(formatCurrency(2, 'USD', output.fxRates), '$2.00');
    assert.equal(formatCurrency(2, 'CNY', output.fxRates), '¥14.50');
    assert.equal(formatCurrency(2, 'CNY', output.fxRate), '¥14.50');
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(readFileSync(options.cachePath, 'utf8'), original);
});

test('缺失及无效汇率缓存复用原 store 回退，不传播未知字段或非数值', async t => {
  for (const record of [undefined, { rates: { CNY: '7.25', EUR: -1, JPY: null, unknown: 123 }, token: 'fixture-secret' }]) {
    const options = fixture(t, record);
    assertRates(await options.read(), { ...DEFAULT_FX_RATES });
  }
});

test('同一 handler 在缓存更新后重新读取汇率而非使用启动快照', async t => {
  const options = fixture(t, { rates: { CNY: 7.25 } });
  assertRates(await options.read(), { ...DEFAULT_FX_RATES, CNY: 7.25 });
  writeFileSync(options.cachePath, JSON.stringify({ rates: { CNY: 7.125, EUR: 0.92 } }));
  assertRates(await options.read(), { ...DEFAULT_FX_RATES, CNY: 7.125, EUR: 0.92 });
});
