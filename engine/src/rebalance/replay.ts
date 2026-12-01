import { ASSETS, POOLS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { parseTargets, planRebalance, REBALANCE_DEFAULTS } from '../api/rebalance.ts';
import type { AdaptiveInputs, RebalanceSymbol } from '../api/rebalance.ts';
import { assetAmountAtPrice, edgeBps, effectivePrice, usdtToRaw } from '../orders/amounts.ts';
import { SMART_ORDER_DEFAULTS } from '../orders/config.ts';
import { applyDecision, applyFill, createSmartOrder, decide } from '../orders/decide.ts';
import { createReplayQuoteProvider, replayQuote } from '../orders/quotes.ts';
import type { DecisionContext, OrderSide, SmartOrder } from '../orders/types.ts';
import { loadResearchDataset, researchDataDir } from '../replay/data.ts';
import type { HistoricalSample } from '../replay/data.ts';
import { isUsableSample } from '../replay/segments.ts';
import { ADAPTIVE_BAND_DEFAULTS, DRIFT_EDGE_DEFAULTS, EwmaVolatility, maxTradeForMove, poolDepthUsdt, requiredEdgeBps } from './policy.ts';
import type { AdaptiveBandParams, DriftEdgeParams } from './policy.ts';

/**
 * Historical replay of rebalancing policies. It plans with the product's own planRebalance, and in smart mode it
 * runs every leg through the product's own smart-order decision, so the replay and the engine share their code.
 *
 * Holdings are valued at the exchange reference, as the engine values them. Fills use the recorded pool price and
 * active liquidity at each ten-minute observation. A fill does not change later observations: the recorded path
 * already contains everyone else's trades, and ours are assumed to be arbitraged back before the next sample.
 */

const DAY_MS = 86_400_000;
const USDT_SCALE = 10 ** USDT.decimals;
const HISTORICAL_CONTEXT: DecisionContext = {
  enginePaused: false, contractPaused: false, risk: { allowed: true, reasons: [] }, operatorGasOk: true,
};

export type RebalanceStrategy =
  | { readonly kind: 'calendar'; readonly everyMs: number }
  | { readonly kind: 'fixed'; readonly bandPct: number }
  | { readonly kind: 'adaptive'; readonly params: AdaptiveBandParams };

/**
 * immediate: one clip per observation with no price condition. smart: the leg is an ordinary smart order.
 * agent: no legs; at every observation each asset trades one clip toward its target if the pool price meets the
 * drift-aware edge (requiredEdgeBps). This is the rule the unattended vault operator follows.
 */
export type RebalanceExecution = 'immediate' | 'smart' | 'agent';

export interface RebalanceReplayOptions {
  /** Target weights in percent for USDT and the assets, adding up to 100. */
  readonly targets: Partial<Record<RebalanceSymbol, number>>;
  readonly capitalUsdt: number;
  readonly strategy: RebalanceStrategy;
  readonly execution: RebalanceExecution;
  /** Statistics are kept separately before and from this time. Omit for a single period. */
  readonly splitAtMs?: number;
  readonly legWindowMs?: number;
  readonly clipMaxUsdt?: number;
  readonly minLegUsdt?: number;
  /** Immediate and agent execution: the largest pool price move one clip may cause, as a fraction. */
  readonly maxPoolMove?: number;
  /** Agent execution: the edge required at each distance from the target. */
  readonly edges?: DriftEdgeParams;
}

export interface RebalancePeriod {
  observations: number;
  days: number;
  /** Paid relative to the exchange reference at each fill: fee, price impact and the pool's gap. Negative is a gain. */
  costUsdt: number;
  costBps: number;
  turnoverUsdt: number;
  legs: number;
  fills: number;
  /** Leg amounts that expired unfilled. */
  unfilledUsdt: number;
  /** Root mean square distance of the asset weights from their targets, in percentage points. */
  rmsDeviationPct: number;
  maxDeviationPct: number;
  meanBandPct: number | null;
}

export interface RebalanceReplayResult {
  firstTimestampMs: number | null;
  lastTimestampMs: number | null;
  train: RebalancePeriod;
  test: RebalancePeriod;
}

interface Tally {
  observations: number; firstMs: number | null; lastMs: number | null; costUsdt: number; turnoverUsdt: number;
  legs: number; fills: number; unfilledUsdt: number; squares: number; weights: number; maxDeviation: number;
  bandSum: number; bandCount: number;
}

interface Leg {
  readonly side: OrderSide;
  readonly deadlineMs: number;
  remainingUsdt: number;
  order?: SmartOrder;
}

function emptyTally(): Tally {
  return { observations: 0, firstMs: null, lastMs: null, costUsdt: 0, turnoverUsdt: 0, legs: 0, fills: 0,
    unfilledUsdt: 0, squares: 0, weights: 0, maxDeviation: 0, bandSum: 0, bandCount: 0 };
}

function summarize(tally: Tally, capitalUsdt: number): RebalancePeriod {
  const days = tally.firstMs === null || tally.lastMs === null ? 0 : (tally.lastMs - tally.firstMs) / DAY_MS;
  return {
    observations: tally.observations, days, costUsdt: tally.costUsdt, costBps: tally.costUsdt / capitalUsdt * 10_000,
    turnoverUsdt: tally.turnoverUsdt, legs: tally.legs, fills: tally.fills, unfilledUsdt: tally.unfilledUsdt,
    rmsDeviationPct: tally.weights ? Math.sqrt(tally.squares / tally.weights) : 0, maxDeviationPct: tally.maxDeviation,
    meanBandPct: tally.bandCount ? tally.bandSum / tally.bandCount : null,
  };
}

function assetUnits(asset: Asset, raw: bigint): number {
  return Number(raw) / 10 ** POOLS[asset].token0.decimals;
}

/** Rounds down to whole raw USDT units so the conversion to a bigint is exact. */
function wholeUsdt(amount: number): number {
  return Math.floor(amount * USDT_SCALE) / USDT_SCALE;
}

export async function replayRebalance(
  samples: Readonly<Partial<Record<Asset, readonly HistoricalSample[]>>>, options: RebalanceReplayOptions,
): Promise<RebalanceReplayResult> {
  const { capitalUsdt, strategy, execution, splitAtMs = -Infinity, legWindowMs = SMART_ORDER_DEFAULTS.durationMs,
    clipMaxUsdt = SMART_ORDER_DEFAULTS.clipMaxUsdt, minLegUsdt = SMART_ORDER_DEFAULTS.clipMinUsdt, maxPoolMove = 0.01,
    edges = DRIFT_EDGE_DEFAULTS } = options;
  const targets = parseTargets(options.targets);
  const assets = ASSETS.filter(asset => targets[asset] > 0);
  if (!assets.length || !(capitalUsdt > 0)) throw new RangeError('A rebalance replay needs a positive capital and at least one asset target');

  // Start at the first observation where every asset in the portfolio can be traded, then use every later one.
  const byTime = new Map<number, Partial<Record<Asset, HistoricalSample>>>();
  let startMs = -Infinity;
  for (const asset of assets) {
    const series = samples[asset] ?? [];
    const first = series.find(sample => isUsableSample(sample));
    if (!first) return { firstTimestampMs: null, lastTimestampMs: null, train: summarize(emptyTally(), capitalUsdt), test: summarize(emptyTally(), capitalUsdt) };
    startMs = Math.max(startMs, first.timestampMs);
    for (const sample of series) {
      const row = byTime.get(sample.timestampMs) ?? {};
      row[asset] = sample;
      byTime.set(sample.timestampMs, row);
    }
  }
  const timeline = [...byTime.keys()].filter(timestampMs => timestampMs >= startMs).sort((a, b) => a - b);

  const holdings: Record<RebalanceSymbol, number> = { USDT: 0, WHSK: 0, WETH: 0, WBTC: 0 };
  const reference: Partial<Record<Asset, number>> = {};
  const volatility = Object.fromEntries(assets.map(asset => [asset,
    new EwmaVolatility(strategy.kind === 'adaptive' ? strategy.params.halfLifeMs : ADAPTIVE_BAND_DEFAULTS.halfLifeMs)])) as Record<Asset, EwmaVolatility>;
  // The estimator warms up on the history before the portfolio starts.
  for (const asset of assets) {
    for (const sample of samples[asset] ?? []) {
      if (sample.timestampMs >= startMs) break;
      if (sample.refMid !== null) volatility[asset].update({ timestampMs: sample.timestampMs, price: sample.refMid });
    }
  }
  const legs: Partial<Record<Asset, Leg>> = {};
  const tallies = { train: emptyTally(), test: emptyTally() };
  let funded = false;
  let nextCalendarMs = startMs;
  let orderCount = 0;

  for (const timestampMs of timeline) {
    const row = byTime.get(timestampMs)!;
    const tally = timestampMs < splitAtMs ? tallies.train : tallies.test;
    for (const asset of assets) {
      const refMid = row[asset]?.refMid ?? null;
      if (refMid === null) continue;
      reference[asset] = refMid;
      volatility[asset].update({ timestampMs, price: refMid });
    }
    if (assets.some(asset => reference[asset] === undefined)) continue;
    if (!funded) {
      // The portfolio starts on target, bought at the reference, so every policy starts from the same holdings.
      holdings.USDT = capitalUsdt * targets.USDT / 100;
      for (const asset of assets) holdings[asset] = capitalUsdt * targets[asset] / 100 / reference[asset]!;
      funded = true;
    }

    const totalValueUsdt = holdings.USDT + assets.reduce((sum, asset) => sum + holdings[asset] * reference[asset]!, 0);
    tally.observations++;
    tally.firstMs ??= timestampMs;
    tally.lastMs = timestampMs;
    for (const asset of assets) {
      const deviation = holdings[asset] * reference[asset]! / totalValueUsdt * 100 - targets[asset];
      tally.squares += deviation * deviation;
      tally.weights++;
      tally.maxDeviation = Math.max(tally.maxDeviation, Math.abs(deviation));
    }

    const fill = (asset: Asset, side: OrderSide, amountInRaw: bigint, amountOutRaw: bigint) => {
      const price = reference[asset]!;
      const [usdt, units] = side === 'buy'
        ? [Number(amountInRaw) / USDT_SCALE, assetUnits(asset, amountOutRaw)]
        : [Number(amountOutRaw) / USDT_SCALE, assetUnits(asset, amountInRaw)];
      holdings.USDT += side === 'buy' ? -usdt : usdt;
      holdings[asset] += side === 'buy' ? units : -units;
      tally.costUsdt += side === 'buy' ? usdt - units * price : units * price - usdt;
      tally.turnoverUsdt += units * price;
      tally.fills++;
      // What the fill used of its leg: a buy leg is USDT to spend, a sell leg is USDT worth of the asset at the reference.
      return side === 'buy' ? usdt : units * price;
    };

    // Work the open legs.
    for (const asset of assets) {
      const leg = legs[asset];
      if (!leg) continue;
      const sample = row[asset];
      const price = reference[asset]!;
      if (leg.order) {
        if (sample) {
          const decision = await decide(leg.order, sample, createReplayQuoteProvider({ [asset]: sample }), HISTORICAL_CONTEXT);
          leg.order = applyDecision(leg.order, decision);
          if (decision.action === 'trade') {
            const affordable = leg.side === 'sell'
              ? assetUnits(asset, decision.amountInRaw) <= holdings[asset]
              : Number(decision.amountInRaw) / USDT_SCALE <= holdings.USDT;
            if (affordable) {
              leg.order = applyFill(leg.order, { orderId: leg.order.id, timestampMs, block: sample.block,
                amountInRaw: decision.amountInRaw, amountOutRaw: decision.expectedOutRaw,
                effectivePrice: effectivePrice(asset, leg.side, decision.amountInRaw, decision.expectedOutRaw) ?? price,
                refPriceAtDecision: price, edgeBps: decision.edgeBps ?? 0 });
              leg.remainingUsdt -= fill(asset, leg.side, decision.amountInRaw, decision.expectedOutRaw);
            }
          }
        }
        if (leg.order.status !== 'active' || timestampMs >= leg.deadlineMs) {
          if (leg.order.status !== 'completed') tally.unfilledUsdt += Math.max(0, leg.remainingUsdt);
          delete legs[asset];
        }
        continue;
      }
      if (sample && sample.refMid !== null && sample.liquidity !== undefined && sample.liquidity > 0n) {
        const depthUsdt = poolDepthUsdt(sample.sqrtPriceX96, sample.liquidity);
        const available = leg.side === 'buy' ? holdings.USDT : holdings[asset] * price;
        const clipUsdt = wholeUsdt(Math.min(leg.remainingUsdt, clipMaxUsdt, maxTradeForMove(depthUsdt, leg.side, maxPoolMove), available));
        const amountInRaw = clipUsdt > 0 ? (leg.side === 'buy' ? usdtToRaw(clipUsdt) : assetAmountAtPrice(asset, usdtToRaw(clipUsdt), price)) : 0n;
        if (clipUsdt >= 1 && amountInRaw > 0n) {
          leg.remainingUsdt -= fill(asset, leg.side, amountInRaw, replayQuote(leg.side, amountInRaw, sample.sqrtPriceX96, sample.liquidity));
        }
      }
      if (leg.remainingUsdt < 1 || timestampMs >= leg.deadlineMs) {
        tally.unfilledUsdt += Math.max(0, leg.remainingUsdt < 1 ? 0 : leg.remainingUsdt);
        delete legs[asset];
      }
    }

    // Plan new legs for the assets that have none open.
    const calendarDue = strategy.kind === 'calendar' && timestampMs >= nextCalendarMs;
    if (strategy.kind === 'calendar' && !calendarDue) continue;
    if (calendarDue) nextCalendarMs = timestampMs + (strategy as { everyMs: number }).everyMs;
    let inputs: AdaptiveInputs | undefined;
    if (strategy.kind === 'adaptive') {
      inputs = {};
      for (const asset of assets) {
        const sample = row[asset];
        const sigmaDaily = volatility[asset].dailySigma;
        if (!sample || sample.liquidity === undefined || sample.liquidity <= 0n || sigmaDaily === null ||
          volatility[asset].count < strategy.params.minSamples) continue;
        inputs[asset] = { sigmaDaily, depthUsdt: poolDepthUsdt(sample.sqrtPriceX96, sample.liquidity) };
      }
    }
    const plan = planRebalance({ holdings, targets, prices: reference, minLegUsdt,
      bandPct: strategy.kind === 'fixed' ? strategy.bandPct : strategy.kind === 'calendar' ? 0 : REBALANCE_DEFAULTS.bandPct,
      ...(inputs && strategy.kind === 'adaptive' ? { adaptive: { inputs, params: strategy.params } } : {}) });
    for (const planned of plan.rows) {
      if (planned.band) {
        tally.bandSum += planned.band.bandPct;
        tally.bandCount++;
      }
    }
    if (execution === 'agent') {
      if (strategy.kind === 'calendar') throw new RangeError('Agent execution needs a band policy');
      for (const planned of plan.rows) {
        if (planned.symbol === 'USDT' || !assets.includes(planned.symbol)) continue;
        const asset = planned.symbol;
        const sample = row[asset];
        if (!sample || sample.refMid === null || sample.liquidity === undefined || sample.liquidity <= 0n) continue;
        // The agent heads for the target itself: a trade inside the band only happens at a price that pays for it.
        const required = requiredEdgeBps(planned.currentPct - planned.targetPct, planned.band?.bandPct ?? plan.bandPct, edges);
        const side: OrderSide = planned.deltaUsdt > 0 ? 'buy' : 'sell';
        const price = reference[asset]!;
        const available = side === 'buy' ? holdings.USDT : holdings[asset] * price;
        const clipUsdt = wholeUsdt(Math.min(Math.abs(planned.deltaUsdt), clipMaxUsdt, available,
          maxTradeForMove(poolDepthUsdt(sample.sqrtPriceX96, sample.liquidity), side, maxPoolMove)));
        if (clipUsdt < Math.min(minLegUsdt, clipMaxUsdt)) continue;
        const amountInRaw = side === 'buy' ? usdtToRaw(clipUsdt) : assetAmountAtPrice(asset, usdtToRaw(clipUsdt), price);
        if (amountInRaw === 0n) continue;
        const amountOutRaw = replayQuote(side, amountInRaw, sample.sqrtPriceX96, sample.liquidity);
        const edge = edgeBps(side, effectivePrice(asset, side, amountInRaw, amountOutRaw), sample.refMid);
        if (edge === null || edge < required) continue;
        fill(asset, side, amountInRaw, amountOutRaw);
      }
      continue;
    }
    for (const planned of plan.legs) {
      const { asset, side } = planned;
      if (legs[asset]) continue;
      const amountUsdt = wholeUsdt(planned.amountUsdt);
      const leg: Leg = { side, deadlineMs: timestampMs + legWindowMs, remainingUsdt: amountUsdt };
      if (execution === 'smart') {
        const amountInRaw = side === 'buy' ? usdtToRaw(amountUsdt) : assetAmountAtPrice(asset, usdtToRaw(amountUsdt), reference[asset]!);
        if (amountInRaw === 0n) continue;
        leg.order = createSmartOrder({ id: `rebalance-${++orderCount}`, asset, side, amountInRaw, createdAtMs: timestampMs,
          deadlineMs: leg.deadlineMs, clipMaxUsdt, clipMinUsdt: Math.min(minLegUsdt, clipMaxUsdt) });
      }
      legs[asset] = leg;
      tally.legs++;
    }
  }

  return { firstTimestampMs: tallies.train.firstMs ?? tallies.test.firstMs, lastTimestampMs: tallies.test.lastMs ?? tallies.train.lastMs,
    train: summarize(tallies.train, capitalUsdt), test: summarize(tallies.test, capitalUsdt) };
}

export const REBALANCE_REPLAY_DEFAULTS = {
  capitalsUsdt: [2_000, 10_000, 50_000],
  lambdas: [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2],
  fixedBandPct: REBALANCE_DEFAULTS.bandPct,
  calendarMs: DAY_MS,
} as const;

export async function loadRebalanceSamples(dataDir?: string) {
  return loadResearchDataset(researchDataDir(dataDir));
}
