import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { positionsOverview } from '../../src/api/positions.ts';
import type { RunnerApi } from '../../src/api/runner.ts';
import { createServer } from '../../src/api/server.ts';
import { POOLS } from '../../src/config.ts';
import type { Asset } from '../../src/config.ts';
import type { MonitorRecord } from '../../src/monitor.ts';
import { openStateStore } from '../../src/store/index.ts';
import type { RecordedFill } from '../../src/store/index.ts';

const NOW = Date.parse('2026-11-30T10:00:00.000Z');
const USDT_RAW = 1_000_000n;

function fill(asset: Asset, side: 'buy' | 'sell', amountInRaw: bigint, amountOutRaw: bigint, minute: number,
  extra: Record<string, unknown> = {}) {
  return { asset, side, amountInRaw, amountOutRaw, timestampMs: NOW + minute * 60_000, orderId: `o${minute}`, strategy: 'user',
    effectivePrice: 1, refPriceAtDecision: 1, edgeBps: 0, reasonHash: '0x0', simulated: false, ...extra } as unknown as RecordedFill;
}

const references: Partial<Record<Asset, number | null>> = { WHSK: 0.08, WETH: 2_000, WBTC: 60_000 };
const reference = (asset: Asset) => references[asset] ?? null;
const near = (actual: number | null | undefined, expected: number) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('a funded live contract without fills reports its balance and no position', () => {
  const view = positionsOverview({ mode: 'live', evidence: 'mainnet live', fills: [], reference,
    balances: { USDT: 50n * USDT_RAW, WHSK: 0n, WETH: 0n, WBTC: 0n } });
  assert.deepEqual(view.contractBalances, { USDT: 50, WHSK: 0, WETH: 0, WBTC: 0, totalValueUsdt: 50 });
  assert.equal(view.fillCount, 0);
  assert.deepEqual(view.assets.WETH, { amount: 0, averageCost: null, referencePrice: 2_000, costUsdt: 0, valueUsdt: 0,
    unrealizedPnlUsdt: 0, realizedPnlUsdt: 0, totalPnlUsdt: 0, buys: 0, sells: 0 });
  assert.deepEqual(view.totals, { costUsdt: 0, valueUsdt: 0, realizedPnlUsdt: 0, unrealizedPnlUsdt: 0, totalPnlUsdt: 0,
    gasHsk: 0, gasUsdt: 0 });
});

test('user and auto-gap fills share one average cost, in time order, with gas kept apart', () => {
  const fills = [
    // Recorded out of order on purpose: the sale happened last.
    fill('WETH', 'sell', 10n ** 16n, 21n * USDT_RAW, 30, { feeWei: '100000000000000000' }),
    fill('WETH', 'buy', 19n * USDT_RAW, 10n ** 16n, 10, { feeWei: '200000000000000000' }),
    fill('WETH', 'buy', 21n * USDT_RAW, 10n ** 16n, 20, { strategy: 'autogap' }),
  ];
  const view = positionsOverview({ mode: 'live', evidence: 'mainnet live', fills, reference,
    balances: { USDT: 31n * USDT_RAW, WHSK: 0n, WETH: 10n ** 16n, WBTC: 0n } });
  const weth = view.assets.WETH;
  near(weth.amount, 0.01);
  near(weth.averageCost, 2_000);
  near(weth.costUsdt, 20);
  near(weth.realizedPnlUsdt, 1);
  near(weth.unrealizedPnlUsdt, 0);
  near(weth.totalPnlUsdt, 1);
  assert.equal(weth.buys, 2);
  assert.equal(weth.sells, 1);
  assert.equal('soldWithoutRecordedBuy' in weth, false);
  near(view.totals.totalPnlUsdt, 1);
  near(view.totals.gasHsk, 0.3);
  near(view.totals.gasUsdt, 0.024);
  near(view.contractBalances?.totalValueUsdt, 51);
});

test('selling deposited tokens adds no profit, and a missing reference leaves values unknown', () => {
  const fills = [
    fill('WBTC', 'buy', 30n * USDT_RAW, 50_000n, 1),
    fill('WBTC', 'sell', 100_000n, 62n * USDT_RAW, 2),
    fill('WHSK', 'buy', 20n * USDT_RAW, 250n * 10n ** 18n, 3),
  ];
  const view = positionsOverview({ mode: 'shadow', evidence: 'shadow', fills, balances: null,
    reference: asset => asset === 'WHSK' ? null : reference(asset) });
  near(view.assets.WBTC.realizedPnlUsdt, 1);
  near(view.assets.WBTC.soldWithoutRecordedBuy, 0.0005);
  assert.equal(view.assets.WBTC.amount, 0);
  near(view.assets.WHSK.averageCost, 0.08);
  assert.equal(view.assets.WHSK.valueUsdt, null);
  assert.equal(view.assets.WHSK.unrealizedPnlUsdt, null);
  assert.equal(view.totals.valueUsdt, null);
  assert.equal(view.totals.totalPnlUsdt, null);
  near(view.totals.realizedPnlUsdt, 1);
  assert.equal(view.contractBalances, null);

  const unreadable = positionsOverview({ mode: 'live', evidence: 'mainnet live', fills: [], reference,
    balances: { USDT: 5n * USDT_RAW, WHSK: null, WETH: 0n, WBTC: 0n } });
  assert.equal(unreadable.contractBalances?.WHSK, null);
  assert.equal(unreadable.contractBalances?.totalValueUsdt, null);
});

test('the positions route reads the runner, and ignores a stale or unreliable reference', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hsk-positions-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const store = await openStateStore({ dir, nowMs: NOW });
  const record = (asset: Asset, refMid: number, ageMs: number, unreliableReference = false) => ({
    asset, pool: POOLS[asset].address, timestamp: new Date(NOW - ageMs).toISOString(), refMid,
    flags: { noReference: false, unreliableReference, rpcError: false, sourceErrors: [] },
  }) as unknown as MonitorRecord;
  const runner = { mode: 'live', evidence: 'mainnet live', riskLimits: { dailyLossLimitUsdt: 10 },
    store: { state: store.state, fills: [fill('WETH', 'buy', 20n * USDT_RAW, 10n ** 16n, -5)], commit: store.commit },
    getMarket: () => ({ WETH: record('WETH', 2_100, 5_000), WBTC: record('WBTC', 60_000, 120_000), WHSK: record('WHSK', 0.08, 1_000, true) }),
    balances: () => ({ USDT: 30n * USDT_RAW, WHSK: 0n, WETH: 10n ** 16n, WBTC: 0n }),
    withState: async <T>(callback: () => Promise<T>) => callback(),
    captureArrival: async () => ({ arrivalReference: null, immediateQuote: null }),
  } as unknown as RunnerApi;
  const server = createServer({ runner, logDir: dir, now: () => NOW });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/positions`);
  assert.equal(response.status, 200);
  const view = await response.json() as ReturnType<typeof positionsOverview>;
  assert.equal(view.mode, 'live');
  near(view.assets.WETH.unrealizedPnlUsdt, 1);
  assert.equal(view.assets.WBTC.referencePrice, null);
  assert.equal(view.assets.WHSK.referencePrice, null);
  near(view.totals.totalPnlUsdt, 1);
  near(view.contractBalances?.totalValueUsdt, 51);
});
