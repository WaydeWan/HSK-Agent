import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256, stringToHex } from 'viem';
import { POOLS } from '../../src/config.ts';
import type { Asset } from '../../src/config.ts';
import { edgeBps, effectivePrice } from '../../src/orders/amounts.ts';
import { planVaultTrades, vaultReason } from '../../src/rebalance/agent.ts';
import type { MarketPoint, VaultLimits, VaultState } from '../../src/rebalance/agent.ts';
import { parseVaultArgs } from '../../src/rebalance/vault.ts';

const PRICES = { WHSK: 0.08, WETH: 2000, WBTC: 100_000 } as const;
const LIMITS: VaultLimits = { twapWindow: 1_800, minDriftBps: 50, crossTolBps: 25, keeperBandBps: 1_000, maxSlippageBps: 150,
  maxImpactTicks: 150, maxOracleDevBps: 0, maxOracleAge: 86_400, maxTradeQuote: 100_000_000n, dailyQuoteLimit: 1_000_000_000n };

function sqrtPriceX96(asset: Asset, price: number) {
  return BigInt(Math.floor(Math.sqrt(price * 1e6 / 10 ** POOLS[asset].token0.decimals) * 2 ** 96));
}

/** A pool at poolPrice with a 500,000 USDT virtual reserve, and the exchange at refMid. */
function point(asset: Asset, refMid: number | null, poolPrice: number = PRICES[asset]): MarketPoint {
  const sqrtPrice = Math.sqrt(poolPrice * 1e6 / 10 ** POOLS[asset].token0.decimals);
  return { refMid, sqrtPriceX96: sqrtPriceX96(asset, poolPrice), liquidity: BigInt(Math.floor(500_000 * 1e6 / sqrtPrice)) };
}

/** A vault with 20% targets for WHSK and WETH whose own average prices equal PRICES. */
function vault(usdt: number, holdingsUsdt: Partial<Record<Asset, number>>, overrides: Partial<VaultState> = {}): VaultState {
  const assets = (['WHSK', 'WETH'] as const).map((asset, index) => ({ index, asset, targetBps: 2_000,
    valueUsdt: holdingsUsdt[asset] ?? 0, twapSqrtPriceX96: sqrtPriceX96(asset, PRICES[asset]) }));
  const total = usdt + assets.reduce((sum, row) => sum + row.valueUsdt, 0);
  return { paused: false, quoteBalanceRaw: BigInt(Math.round(usdt * 1e6)), totalQuoteRaw: BigInt(Math.round(total * 1e6)),
    limits: LIMITS, usedTodayRaw: 0n,
    assets: assets.map(({ valueUsdt, ...row }) => ({ ...row, weightPpm: Math.round(valueUsdt / total * 1e6),
      balanceRaw: BigInt(Math.round(valueUsdt / PRICES[row.asset] * 1e6)) * 10n ** BigInt(POOLS[row.asset].token0.decimals - 6) })),
    ...overrides };
}

const fair = { WHSK: point('WHSK', PRICES.WHSK), WETH: point('WETH', PRICES.WETH) };

test('far from target the agent accepts the pool fee and the minimum output carries its price limit', () => {
  const plan = planVaultTrades(vault(2_000, {}), fair);
  assert.equal(plan.totalValueUsdt, 2_000);
  assert.deepEqual(plan.rows.map(row => [row.asset, row.action, row.decision?.side, row.decision?.clipUsdt, row.decision?.boundBy]),
    [['WHSK', 'trade', 'buy', 100, 'clip size'], ['WETH', 'trade', 'buy', 100, 'clip size']]);
  for (const row of plan.rows) {
    const { decision, minOutRaw } = row;
    assert.ok(decision && minOutRaw !== undefined);
    assert.equal(decision.requiredEdgeBps, -100);
    // A fair pool charges its 0.3% fee plus a small impact.
    assert.ok(decision.expectedEdgeBps! < -30 && decision.expectedEdgeBps! > -33, String(decision.expectedEdgeBps));
    // minOut is exactly the worst fill the rule allows: one raw unit less would be below the required edge.
    assert.ok(decision.expectedOutRaw > minOutRaw);
    const atMinimum = edgeBps('buy', effectivePrice(row.asset, 'buy', decision.amountInRaw, minOutRaw), row.refMid);
    assert.ok(Math.abs(atMinimum! + 100) < 1e-6, String(atMinimum));
    assert.match(row.reason, /20\.00 pp under target; at this distance the agent accepts −100\.0 bps/);
  }
});

test('inside the band the agent waits for a price that pays and trades when the pool lags the exchange', () => {
  // 3,000 + 900 + 900: both assets are 1.25 points under their 20% target, inside the 2-point band.
  const state = vault(3_000, { WHSK: 900, WETH: 900 });
  const waiting = planVaultTrades(state, fair);
  assert.deepEqual(waiting.rows.map(row => [row.action, row.decision?.wait]), [['wait', 'price'], ['wait', 'price']]);
  assert.match(waiting.rows[0].reason, /the agent needs \+0\.0 bps against the exchange price and the pool offers −3\d\.\d bps/);

  // The exchange is 1% above the WETH pool: buying there beats the reference by about 0.7%.
  const plan = planVaultTrades(state, { ...fair, WETH: point('WETH', PRICES.WETH * 1.01) });
  const weth = plan.rows.find(row => row.asset === 'WETH')!;
  assert.equal(weth.action, 'trade');
  assert.ok(weth.decision!.expectedEdgeBps! > 60);
  assert.equal(weth.decision!.boundBy, 'distance to target');
  assert.ok(weth.decision!.clipUsdt > 50 && weth.decision!.clipUsdt < 60);
  assert.equal(plan.rows.find(row => row.asset === 'WHSK')!.action, 'wait');
});

test('sells come first and a sale is sized inside the limits the vault measures at its own price', () => {
  // WHSK is far over target and WETH far under. The exchange prices WHSK 2% below the pool average.
  const state = vault(600, { WHSK: 900, WETH: 0 });
  const plan = planVaultTrades(state, { WHSK: point('WHSK', PRICES.WHSK * 0.98, PRICES.WHSK * 0.98), WETH: fair.WETH });
  assert.deepEqual(plan.rows.map(row => [row.asset, row.decision?.side]), [['WHSK', 'sell'], ['WETH', 'buy']]);
  const sell = plan.rows[0].decision!;
  assert.equal(sell.boundBy, 'vault per-trade limit');
  // 100 USDT at the vault's average price is 98 USDT at the reference, so the vault counts this sale as 100.
  assert.ok(Math.abs(sell.clipUsdt - 98) < 1e-6);
  const units = Number(sell.amountInRaw) / 1e18;
  assert.ok(units * PRICES.WHSK <= 100 && units * PRICES.WHSK > 99.99);
});

test('the vault limits bound the clip and the agent does not plan what the contract would refuse', () => {
  const state = vault(2_000, {});
  const capped = planVaultTrades({ ...state, limits: { ...LIMITS, maxTradeQuote: 50_000_000n } }, fair);
  assert.deepEqual(capped.rows.map(row => [row.decision?.clipUsdt, row.decision?.boundBy]),
    [[50, 'vault per-trade limit'], [50, 'vault per-trade limit']]);
  const daily = planVaultTrades({ ...state, usedTodayRaw: 970_000_000n }, fair);
  assert.deepEqual(daily.rows.map(row => [row.action, row.decision?.clipUsdt, row.decision?.boundBy]),
    [['trade', 30, 'vault daily limit'], ['trade', 30, 'vault daily limit']]);
  const spent = planVaultTrades({ ...state, usedTodayRaw: 990_000_000n }, fair);
  assert.deepEqual(spent.rows.map(row => [row.action, row.decision?.wait]), [['wait', 'too-small'], ['wait', 'too-small']]);
  assert.match(spent.rows[0].reason, /set by the vault daily limit\) is below the 20 USDT minimum/);

  // 0.4 points off target at the vault's own price: the contract would revert with DriftTooSmall.
  const near = planVaultTrades(vault(1_000, { WHSK: 326, WETH: 326 }), { ...fair, WHSK: point('WHSK', PRICES.WHSK * 1.02) });
  assert.equal(near.rows.find(row => row.asset === 'WHSK')!.action, 'wait');
  assert.match(near.rows.find(row => row.asset === 'WHSK')!.reason, /the vault allows no trade within 0\.5 pp of the target/);

  // The exchange says WETH is over target, the vault's average says under: no trade until they agree.
  const split = planVaultTrades(vault(1_000, { WHSK: 330, WETH: 320 }), { ...fair, WETH: point('WETH', PRICES.WETH * 1.1) });
  const weth = split.rows.find(row => row.asset === 'WETH')!;
  assert.ok(weth.deviationPct > 0 && weth.chainDeviationPct < -0.5);
  assert.match(weth.reason, /the agent trades only when both agree/);
});

test('nothing trades without a reliable reference, without pool state or while the vault is paused', () => {
  const state = vault(2_000, {});
  const blind = planVaultTrades(state, { ...fair, WETH: point('WETH', null) });
  assert.equal(blind.totalValueUsdt, null);
  assert.ok(blind.rows.every(row => row.action === 'wait' && /No reliable exchange reference for WETH/.test(row.reason)));
  const stale = planVaultTrades(state, { ...fair, WHSK: { refMid: PRICES.WHSK, sqrtPriceX96: null, liquidity: null } });
  assert.deepEqual(stale.rows.map(row => [row.asset, row.action]), [['WHSK', 'wait'], ['WETH', 'trade']]);
  const paused = planVaultTrades({ ...state, paused: true }, fair);
  assert.ok(paused.rows.every(row => row.action === 'wait' && row.reason === 'The vault is paused.'));
});

test('the decision record is reproducible text and its hash changes with any field', () => {
  const plan = planVaultTrades(vault(2_000, {}), fair);
  const row = plan.rows[0];
  const fields = { vault: '0x00000000000000000000000000000000000000aa', chainId: 177, block: 123n, timestampMs: 1_796_000_000_000,
    bandPct: plan.bandPct, totalValueUsdt: plan.totalValueUsdt!, row: { ...row, decision: row.decision!, minOutRaw: row.minOutRaw! } };
  const reason = vaultReason(fields);
  assert.equal(reason, vaultReason(fields));
  const record = JSON.parse(reason);
  assert.deepEqual([record.agent, record.asset, record.side, record.amountInRaw, record.minOutRaw, record.requiredEdgeBps, record.rule],
    ['nunchi-rebalance', 'WHSK', 'buy', '100000000', row.minOutRaw!.toString(), -100, row.reason]);
  assert.notEqual(keccak256(stringToHex(reason)), keccak256(stringToHex(vaultReason({ ...fields, block: 124n }))));
});

test('the operator command simulates by default and keeps fixed prices away from live keys', () => {
  const defaults = parseVaultArgs(['--vault', '0xabc']);
  assert.deepEqual([defaults.live, defaults.once, defaults.intervalMs, defaults.bandPct, defaults.clipMaxUsdt], [false, false, 60_000, 2, 100]);
  const parsed = parseVaultArgs(['--vault', '0xabc', '--live', '--confirm-mainnet', '--interval', '30', '--band-pct', '1.5',
    '--clip-usdt', '50', '--reference', 'WHSK=0.08,WETH=1700.5']);
  assert.deepEqual([parsed.live, parsed.confirmMainnet, parsed.intervalMs, parsed.bandPct, parsed.clipMaxUsdt, parsed.reference],
    [true, true, 30_000, 1.5, 50, { WHSK: 0.08, WETH: 1700.5 }]);
  assert.throws(() => parseVaultArgs(['--confirm-mainnet']), /requires --live/);
  assert.throws(() => parseVaultArgs(['--verify', '--live']), /only reads/);
  assert.throws(() => parseVaultArgs(['--reference', 'DOGE=1']), /expects pairs/);
  assert.throws(() => parseVaultArgs(['--band-pct', '0']), /above 0/);
  assert.throws(() => parseVaultArgs(['--once', '--once']), /Repeated/);
  assert.throws(() => parseVaultArgs(['--send-everything']), /Unknown/);
});
