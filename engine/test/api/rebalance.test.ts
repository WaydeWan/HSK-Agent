import assert from 'node:assert/strict';
import test from 'node:test';
import { holdingsFromBalances, parseHoldings, parseTargets, planRebalance } from '../../src/api/rebalance.ts';
import { RequestError } from '../../src/api/request.ts';

const prices = { WHSK: 0.08, WETH: 2000, WBTC: 60_000 };

test('rebalancing values holdings at the exchange and sells before it buys', () => {
  const holdings = parseHoldings({ USDT: 100, WETH: 0.1, WBTC: 0.005 });
  const plan = planRebalance({ holdings, targets: parseTargets({ USDT: 20, WETH: 50, WBTC: 30 }), prices });
  assert.equal(plan.totalValueUsdt, 600);
  assert.deepEqual(plan.legs.map(leg => [leg.side, leg.asset, Math.round(leg.amountUsdt)]), [
    ['sell', 'WBTC', 120], ['buy', 'WETH', 100],
  ]);
  const row = plan.rows.find(item => item.symbol === 'WETH')!;
  assert.ok(Math.abs(row.currentPct - 100 / 3) < 1e-9);
});

test('small drifts stay inside the band and invalid inputs are rejected', () => {
  const holdings = parseHoldings({ USDT: 500, WETH: 0.25 });
  const plan = planRebalance({ holdings, targets: parseTargets({ USDT: 49, WETH: 51 }), prices, bandPct: 2 });
  assert.equal(plan.legs.length, 0);
  assert.deepEqual(plan.skipped.map(item => item.asset), ['WETH']);
  assert.throws(() => parseTargets({ USDT: 60, WETH: 30 }), RequestError);
  assert.throws(() => parseTargets({ DOGE: 100 }), RequestError);
  assert.throws(() => parseHoldings({ WETH: -1 }), RequestError);
  assert.throws(() => planRebalance({ holdings: parseHoldings({}), targets: parseTargets({ USDT: 100 }), prices }), RequestError);
  assert.throws(() => planRebalance({ holdings: parseHoldings({ WBTC: 1 }), targets: parseTargets({ USDT: 100 }),
    prices: { ...prices, WBTC: null } }), RequestError);
  assert.deepEqual(holdingsFromBalances({ USDT: 25_000_000n, WHSK: 0n, WETH: 10n ** 17n, WBTC: 50_000n }),
    { USDT: 25, WHSK: 0, WETH: 0.1, WBTC: 0.0005 });
});

test('adaptive mode gives each asset its own band and trades back to the inner edge', () => {
  // 10,000 USDT: WETH is 4.0 points over its target and WBTC 1.0 point under.
  const holdings = parseHoldings({ USDT: 2700, WETH: 2.2, WBTC: 2900 / prices.WBTC });
  const targets = parseTargets({ USDT: 30, WETH: 40, WBTC: 30 });
  const fixed = planRebalance({ holdings, targets, prices });
  assert.deepEqual(fixed.legs.map(leg => [leg.side, leg.asset, Math.round(leg.amountUsdt)]), [['sell', 'WETH', 400]]);
  assert.equal('adaptive' in fixed, false);
  assert.equal(fixed.rows.some(row => 'band' in row), false);

  // WETH: volatile and in a thin pool. WBTC: no inputs, so it keeps the fixed 2-point band.
  const plan = planRebalance({ holdings, targets, prices, adaptive: { inputs: { WETH: { sigmaDaily: 0.05, depthUsdt: 40_000 } } } });
  assert.equal(plan.adaptive, true);
  const weth = plan.rows.find(row => row.symbol === 'WETH')!;
  assert.ok(weth.band && weth.band.bandPct > 2 && weth.band.bandPct < 4, `band ${weth.band?.bandPct}`);
  assert.equal(plan.rows.find(row => row.symbol === 'WBTC')!.band, undefined);
  // The sale stops at the inner edge of the band, so it is smaller than the fixed plan's 400 USDT.
  assert.deepEqual(plan.legs.map(leg => [leg.side, leg.asset]), [['sell', 'WETH']]);
  assert.ok(Math.abs(plan.legs[0].amountUsdt - (400 - 10_000 * weth.band.innerPct / 100)) < 1e-6);
  assert.deepEqual(plan.skipped.map(item => item.asset), ['WBTC']);

  // A calmer asset in a deep pool gets a narrower band than the fixed one; a wilder one is left alone.
  const calm = planRebalance({ holdings, targets, prices, adaptive: { inputs: { WBTC: { sigmaDaily: 0.01, depthUsdt: 400_000 } } } });
  assert.deepEqual(calm.legs.map(leg => [leg.side, leg.asset]), [['sell', 'WETH'], ['buy', 'WBTC']]);
  const wild = planRebalance({ holdings, targets, prices, adaptive: { inputs: { WETH: { sigmaDaily: 0.3, depthUsdt: 40_000 } } } });
  assert.equal(wild.legs.length, 0);
  assert.deepEqual(wild.skipped.map(item => item.asset), ['WETH', 'WBTC']);
});
