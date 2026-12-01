import assert from 'node:assert/strict';
import test from 'node:test';
import { poolMidPrice } from '../../src/chain/pools.ts';
import type { HistoricalSample } from '../../src/replay/data.ts';
import { ADAPTIVE_BAND_DEFAULTS } from '../../src/rebalance/policy.ts';
import { replayRebalance } from '../../src/rebalance/replay.ts';
import type { RebalanceReplayOptions } from '../../src/rebalance/replay.ts';

const TEN_MINUTES = 600_000;
const START_MS = Date.UTC(2026, 5, 1);
const DEPTH_USDT = 50_000;

/** A WETH observation: the exchange at refMid and the pool at poolPrice with a 50,000 USDT virtual reserve. */
function sample(index: number, refMid: number, poolPrice: number, previous: number | null): HistoricalSample {
  const sqrtPrice = Math.sqrt(poolPrice * 1e6 / 1e18);
  const sqrtPriceX96 = BigInt(Math.floor(sqrtPrice * 2 ** 96));
  return { asset: 'WETH', timestampMs: START_MS + index * TEN_MINUTES, block: `0x${(index + 1).toString(16)}`,
    sqrtPriceX96, liquidity: BigInt(Math.floor(DEPTH_USDT * 1e6 / sqrtPrice)), poolMid: poolMidPrice(sqrtPriceX96, 18),
    refMid, referenceReliable: true, prevPoolMid: previous };
}

function series(prices: readonly (readonly [refMid: number, poolPrice: number])[]): HistoricalSample[] {
  const samples: HistoricalSample[] = [];
  for (const [index, [refMid, poolPrice]] of prices.entries()) samples.push(sample(index, refMid, poolPrice, samples.at(-1)?.poolMid ?? null));
  return samples;
}

/** The exchange falls 10% at once. The pool stays at the old price for `lag` observations, then follows. */
function laggingDrop(lag: number, after: number) {
  return series([[2000, 2000], ...Array.from({ length: lag }, () => [1800, 2000] as const),
    ...Array.from({ length: after }, () => [1800, 1800] as const)]);
}

const base: Omit<RebalanceReplayOptions, 'execution'> = {
  targets: { USDT: 50, WETH: 50 }, capitalUsdt: 2_000, strategy: { kind: 'fixed', bandPct: 2 },
};

test('immediate execution buys from the stale pool and the agent waits for it to catch up', async () => {
  const samples = { WETH: laggingDrop(12, 30) };
  // A 10% fall takes the weight from 50% to 47.4%, outside the 2-point band, so both policies want to buy.
  const immediate = (await replayRebalance(samples, { ...base, execution: 'immediate' })).test;
  const agent = (await replayRebalance(samples, { ...base, execution: 'agent' })).test;

  // Immediate: the single 50 USDT leg fills in the first observation after the drop, 11% above the reference.
  assert.equal(immediate.fills, 1);
  assert.ok(immediate.costUsdt > 0.1 * immediate.turnoverUsdt, `cost ${immediate.costUsdt} on ${immediate.turnoverUsdt}`);
  // Agent: 2.6 points off target is past the band, where it accepts at most about 0.5% worse than the reference.
  // It waits out the lag and then pays the pool fee plus a small impact.
  assert.ok(agent.fills >= 1);
  assert.ok(agent.costUsdt > 0 && agent.costUsdt < 0.006 * agent.turnoverUsdt, `cost ${agent.costUsdt} on ${agent.turnoverUsdt}`);
  assert.ok(agent.costUsdt < immediate.costUsdt / 10);
  assert.ok(agent.maxDeviationPct < 2.7);
});

test('the agent never trades a pool that stays stale against it and a smart leg expires unfilled', async () => {
  const samples = { WETH: laggingDrop(200, 0) };
  const agent = (await replayRebalance(samples, { ...base, execution: 'agent' })).test;
  assert.equal(agent.fills, 0);
  assert.equal(agent.costUsdt, 0);

  const smart = (await replayRebalance(samples, { ...base, execution: 'smart' })).test;
  assert.equal(smart.fills, 0);
  assert.ok(smart.legs >= 1);
  // The first leg ran its whole 24-hour window (144 observations) without a fill.
  assert.ok(smart.unfilledUsdt >= 49, `unfilled ${smart.unfilledUsdt}`);
});

test('inside the band the agent trades only when the pool pays for it', async () => {
  // The exchange is 2% lower (weight 49.5%, inside the band). A fair pool is not good enough to buy from...
  const fair = (await replayRebalance({ WETH: series([[2000, 2000], ...Array.from({ length: 20 }, () => [1960, 1960] as const)]) },
    { ...base, capitalUsdt: 10_000, execution: 'agent' })).test;
  assert.equal(fair.fills, 0);
  // ...but a pool 1.5% below the exchange is: the fill beats the reference after the fee and the agent gains.
  const cheap = (await replayRebalance({ WETH: series([[2000, 2000], ...Array.from({ length: 20 }, () => [1960, 1930.6] as const)]) },
    { ...base, capitalUsdt: 10_000, execution: 'agent' })).test;
  assert.ok(cheap.fills >= 1);
  assert.ok(cheap.costUsdt < 0, `cost ${cheap.costUsdt}`);
});

test('a daily rebalance trades on schedule and periods are tallied on each side of the split', async () => {
  // Two days of a slow rise of about 3% a day.
  const prices = Array.from({ length: 289 }, (_, index) => {
    const price = 2000 * 1.0002 ** index;
    return [price, price] as const;
  });
  const samples = { WETH: series(prices) };
  const splitAtMs = START_MS + 144 * TEN_MINUTES;
  const result = await replayRebalance(samples, { ...base, capitalUsdt: 10_000, strategy: { kind: 'calendar', everyMs: 86_400_000 },
    execution: 'immediate', splitAtMs });
  assert.equal(result.train.observations, 144);
  assert.equal(result.test.observations, 145);
  assert.equal(result.firstTimestampMs, START_MS);
  assert.equal(result.lastTimestampMs, START_MS + 288 * TEN_MINUTES);
  // Nothing to do at the start; one leg after each full day.
  assert.equal(result.train.legs, 0);
  assert.equal(result.test.legs, 2);
  assert.ok(result.test.costUsdt > 0);
  assert.ok(result.test.rmsDeviationPct > 0 && result.test.rmsDeviationPct < 1);
});

test('the adaptive band reports its width after the warm-up and trades back to its inner edge', async () => {
  // A noisy flat market for a day, then a 20% fall with the pool in step.
  const quiet = Array.from({ length: 144 }, (_, index) => {
    const price = 2000 * (index % 2 ? 1.004 : 1);
    return [price, price] as const;
  });
  const samples = { WETH: series([...quiet, ...Array.from({ length: 30 }, () => [1600, 1600] as const)]) };
  const strategy = { kind: 'adaptive', params: { ...ADAPTIVE_BAND_DEFAULTS } } as const;
  const adaptive = (await replayRebalance(samples, { ...base, capitalUsdt: 10_000, strategy, execution: 'immediate' })).test;
  assert.ok(adaptive.meanBandPct !== null && adaptive.meanBandPct > 0.5 && adaptive.meanBandPct < 10);
  assert.ok(adaptive.legs >= 1);
  const fixed = (await replayRebalance(samples, { ...base, capitalUsdt: 10_000, execution: 'immediate' })).test;
  assert.equal(fixed.meanBandPct, null);
  // The fixed band goes all the way to the target, so it trades more than the adaptive band does.
  assert.ok(adaptive.turnoverUsdt < fixed.turnoverUsdt);
});

test('a replay needs tradable history and a valid portfolio', async () => {
  const empty = await replayRebalance({ WETH: [] }, { ...base, execution: 'agent' });
  assert.equal(empty.firstTimestampMs, null);
  assert.equal(empty.test.observations, 0);
  await assert.rejects(replayRebalance({}, { ...base, targets: { USDT: 100 }, execution: 'agent' }), RangeError);
  await assert.rejects(replayRebalance({ WETH: laggingDrop(1, 1) },
    { ...base, strategy: { kind: 'calendar', everyMs: 86_400_000 }, execution: 'agent' }), RangeError);
});
