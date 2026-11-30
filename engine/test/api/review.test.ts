import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReviewDeps, gapInWords } from '../../src/api/review.ts';
import type { RunnerApi } from '../../src/api/runner.ts';
import { POOLS } from '../../src/config.ts';
import type { Asset } from '../../src/config.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
import { openStateStore } from '../../src/store/index.ts';

const NOW = Date.parse('2026-11-30T22:38:00.000Z');

function market(asset: Asset, refMid: number, gapBps: number, buyEdgeBps: number, sellEdgeBps: number): MonitorRecord {
  return {
    asset, pool: POOLS[asset].address, timestamp: new Date(NOW).toISOString(), intervalMs: 10_000,
    poolMid: refMid * (1 + gapBps / 10_000), refMid, gapBps, disagreementBps: null, block: '0x1', sqrtPriceX96: null, poolTick: null,
    liquidity: null, oracle: null, usdtOracle: null, oracleDeviationBps: null, sources: [], rpcErrors: [],
    flags: { noReference: false, unreliableReference: false, rpcError: false, sourceErrors: [] },
    quotes: [{ sizeUsdt: 100, buy: null, sell: null, buyEdgeBps, sellEdgeBps }],
  };
}

test('the gap is put into words with its direction', () => {
  assert.equal(gapInWords(96.4), 'the pool is 96 bps above the exchange');
  assert.equal(gapInWords(-68), 'the pool is 68 bps below the exchange');
  assert.equal(gapInWords(0.3), 'the pool is level with the exchange');
  assert.equal(gapInWords(null), 'unknown');
});

test('the review input states directions in words and describes a position only where something is held', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hsk-review-input-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const store = await openStateStore({ dir, nowMs: NOW });
  const records = { WHSK: market('WHSK', 0.08, -76, 44, -108), WETH: market('WETH', 1_850, 68, -98, 38), WBTC: market('WBTC', 60_000, -85, 55, -115) };
  const { autoGap } = store.state;
  await store.commit({ ...store.state, autoGap: { ...autoGap,
    // 0.05 WETH bought for 90 USDT two hours ago, after closed trades that lost 1.50.
    WETH: { config: { ...autoGap.WETH.config, enabled: true }, state: { ...autoGap.WETH.state, inventoryRaw: 5n * 10n ** 16n,
      costBasisUsdtRaw: 90_000_000n, realizedPnlUsdt: -1.5, openedAtMs: NOW - 2 * 3_600_000 } },
    // Flat, after closed trades that lost 2.04.
    WBTC: { config: { ...autoGap.WBTC.config, enabled: true }, state: { ...autoGap.WBTC.state, realizedPnlUsdt: -2.04 } },
  } });
  const runner: RunnerApi = { mode: 'shadow', store, riskLimits: { dailyLossLimitUsdt: 20 }, getMarket: () => records,
    withState: work => work(), captureArrival: async () => { throw Error('unexpected order'); } };
  const deps = createReviewDeps({ runner, now: () => NOW, readMarket: () => records, readHistory: () => [] });
  const { assets, facts } = await deps.snapshot() as unknown as { assets: Record<Asset, any>; facts: string[] };
  assert.deepEqual(facts.map(line => line.split(':')[0]), ['WHSK', 'WETH', 'WBTC']);
  assert.equal(facts[0], 'WHSK: the pool is 76 bps below the exchange. For 100 USDT, after fee and price impact, '
    + 'buying now costs 44.0 bps less than the exchange reference (better); selling now gets 108.0 bps less than the exchange reference (worse). '
    + 'Engine: no position; not buying: auto-gap is off for this asset.');

  assert.equal(assets.WETH.market.poolVsExchange, 'the pool is 68 bps above the exchange');
  assert.match(assets.WETH.market.buyNow, /^buying now costs 98\.0 bps more than the exchange/);
  assert.match(assets.WETH.market.sellNow, /^selling now gets 38\.0 bps more than the exchange/);
  assert.equal(assets.WBTC.market.poolVsExchange, 'the pool is 85 bps below the exchange');
  assert.match(assets.WBTC.market.sellNow, /less than the exchange reference \(worse\)$/);
  assert.equal('gapBps' in assets.WETH.market, false, 'no signed gap is left for the model to flip');

  assert.equal(assets.WBTC.position, 'none');
  assert.match(assets.WBTC.engineState,
    /^no position; not buying: the pool is not cheap enough \(buying now costs 55\.0 bps less .*, after fee and price impact; the rule needs at least 80 bps less\)$/);
  assert.equal(assets.WBTC.autoGap.resultsSoFar.closedTradesPnlUsdt, -2.04);
  assert.equal(JSON.stringify(assets.WBTC).includes('hoursUntil'), false);
  assert.equal(JSON.stringify(assets.WBTC).includes('unrealized'), false);

  const { position } = assets.WETH;
  assert.equal(position.valueAtExchangeUsdt, 92.5);
  assert.equal(position.unrealizedPnlUsdt, 2.5);
  // Selling 92.50 at +38 bps brings 92.85 against a cost of 90, without the 1.50 lost earlier.
  assert.equal(position.exit.profitIfSoldNowUsdt, 2.85);
  assert.equal('ifSoldNowUsdt' in position.exit, false);
  assert.equal(position.exit.rule, 'take_profit');
  assert.equal(position.exit.heldHours, 2);
  assert.match(assets.WETH.engineState, new RegExp('^holding a position worth about 92\\.50 USDT \\(exchange price\\); '
    + 'not selling: the pool is not expensive enough \\(selling now gets 38\\.0 bps more .*; the take profit rule needs at least 80 bps more\\); '
    + 'not buying: inventory cap$'));
  assert.match(assets.WHSK.engineState, /^no position; not buying: auto-gap is off for this asset$/);
});
