import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ADAPTIVE_BAND_DEFAULTS, adaptiveBand, assetBand, DRIFT_EDGE_DEFAULTS, EwmaVolatility, ewmaDailySigma,
  maxTradeForMove, poolDepthUsdt, requiredEdgeBps, tradeCost,
} from '../../src/rebalance/policy.ts';
import { replayQuote } from '../../src/orders/quotes.ts';

const TEN_MINUTES = 600_000;
const near = (actual: number, expected: number, tolerance: number) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

/** A deterministic price path with a fixed absolute log return per step. */
function path(steps: number, stepReturn: number, stepMs = TEN_MINUTES) {
  let price = 100;
  return Array.from({ length: steps + 1 }, (_, index) => {
    if (index > 0) price *= Math.exp(index % 2 ? stepReturn : -stepReturn * 0.999);
    return { timestampMs: index * stepMs, price };
  });
}

test('the volatility estimate does not depend on the sampling interval and ignores invalid prices', () => {
  // 0.25% per ten minutes is 3% per day: 0.0025 × √144.
  const fine = ewmaDailySigma(path(600, 0.0025));
  near(fine.sigmaDaily!, 0.03, 0.0005);
  assert.equal(fine.samples, 600);
  // The same variance rate sampled four times less often gives the same daily figure.
  near(ewmaDailySigma(path(150, 0.005, 4 * TEN_MINUTES)).sigmaDaily!, 0.03, 0.0005);

  const estimator = new EwmaVolatility();
  assert.equal(estimator.dailySigma, null);
  for (const point of [{ timestampMs: 0, price: 100 }, { timestampMs: 1, price: Number.NaN }, { timestampMs: 2, price: 0 },
    { timestampMs: 0, price: 500 }]) estimator.update(point);
  assert.equal(estimator.dailySigma, null);
  assert.equal(estimator.count, 0);
  assert.throws(() => new EwmaVolatility(0), RangeError);
});

test('pool depth predicts the average impact of a replay quote and bounds the price move', () => {
  // WETH at 2,000 USDT with a 50,000 USDT virtual reserve.
  const sqrtPrice = Math.sqrt(2000 * 1e6 / 1e18);
  const sqrtPriceX96 = BigInt(Math.floor(sqrtPrice * 2 ** 96));
  const liquidity = BigInt(Math.floor(50_000 * 1e6 / sqrtPrice));
  near(poolDepthUsdt(sqrtPriceX96, liquidity), 50_000, 1);
  assert.equal(poolDepthUsdt(0n, liquidity), 0);

  // A 500 USDT buy: 0.3% fee plus 500 / 50,000 = 1% average impact.
  const out = Number(replayQuote('buy', 500_000_000n, sqrtPriceX96, liquidity)) / 1e18;
  near(500 / out / 2000 - 1, tradeCost(500, 50_000), 0.0002);
  assert.equal(tradeCost(500, 0), Infinity);

  // The largest buy for a 1% price move leaves the pool 1% higher; a sale leaves it 1% lower.
  const buy = maxTradeForMove(50_000, 'buy', 0.01);
  near(((1 + buy * 0.997 / 50_000) ** 2 - 1), 0.01, 1e-9);
  const sell = maxTradeForMove(50_000, 'sell', 0.01);
  near(1 - (1 / (1 + sell * 0.997 / 50_000)) ** 2, 0.01, 1e-9);
  assert.equal(maxTradeForMove(0, 'buy', 0.01), 0);
  assert.equal(maxTradeForMove(50_000, 'sell', 1), 0);
});

test('the adaptive band widens with volatility and thin pools and respects its limits', () => {
  const base = { target: 0.5, sigmaDaily: 0.04, cost: 0.005, lambda: 0.2, minBand: 0.005, maxBand: 0.1 };
  const band = adaptiveBand(base);
  near(band, Math.cbrt(3 * 0.005 * (0.25 * 0.04) ** 2 / 0.4), 1e-12);
  assert.ok(adaptiveBand({ ...base, sigmaDaily: 0.08 }) > band);
  assert.ok(adaptiveBand({ ...base, cost: 0.02 }) > band);
  assert.ok(adaptiveBand({ ...base, lambda: 2 }) < band);
  assert.equal(adaptiveBand({ ...base, sigmaDaily: 0 }), 0.005);
  assert.equal(adaptiveBand({ ...base, sigmaDaily: 5 }), 0.1);
  assert.equal(adaptiveBand({ ...base, cost: Infinity }), 0.1);
  assert.throws(() => adaptiveBand({ ...base, lambda: 0 }), RangeError);

  const thin = assetBand({ targetPct: 50, totalValueUsdt: 50_000, sigmaDaily: 0.04, depthUsdt: 40_000 });
  const deep = assetBand({ targetPct: 50, totalValueUsdt: 50_000, sigmaDaily: 0.04, depthUsdt: 400_000 });
  assert.ok(thin.bandPct > deep.bandPct);
  near(thin.costBps, (0.003 + 1000 / 40_000) * 10_000, 1e-9);
  near(thin.innerPct, thin.bandPct * ADAPTIVE_BAND_DEFAULTS.innerFraction, 1e-12);
  assert.equal(thin.sigmaDailyPct, 4);
});

test('the required edge relaxes as the asset moves away from its target', () => {
  const { insideBps, bandBps, hardBps } = DRIFT_EDGE_DEFAULTS;
  assert.equal(requiredEdgeBps(0, 2), insideBps);
  assert.equal(requiredEdgeBps(1, 2), (insideBps + bandBps) / 2);
  assert.equal(requiredEdgeBps(-2, 2), bandBps);
  assert.equal(requiredEdgeBps(3, 2), (bandBps + hardBps) / 2);
  assert.equal(requiredEdgeBps(4, 2), hardBps);
  assert.equal(requiredEdgeBps(-25, 2), hardBps);
  assert.throws(() => requiredEdgeBps(1, 0), RangeError);
  assert.throws(() => requiredEdgeBps(Number.NaN, 2), RangeError);
});
