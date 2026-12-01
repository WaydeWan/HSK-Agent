/**
 * Volatility-adaptive no-trade band for rebalancing. Pure functions with no I/O, shared by the draft route,
 * the chat tools and the historical replay, so the numbers in the evidence come from the code that runs.
 *
 * Inside this file weights, bands, volatility and costs are fractions: 0.02 is 2 percentage points of
 * portfolio weight, or 2%.
 */

const DAY_MS = 86_400_000;
const USDT_UNIT = 1e6;

export const ADAPTIVE_BAND_DEFAULTS = {
  /** Weight given to staying near the target relative to trading cost. Chosen on the first half of the history. */
  lambda: 0.2,
  minBand: 0.005,
  maxBand: 0.1,
  /** A breach trades back to target ± band × innerFraction, not all the way to the target. */
  innerFraction: 0.5,
  halfLifeMs: DAY_MS,
  /** With fewer returns than this the asset keeps the fixed band. */
  minSamples: 36,
  /** Size, as a share of the portfolio, of the trade whose price impact enters the cost estimate. */
  typicalTradeFraction: 0.02,
  poolFee: 0.003,
} as const;

export type AdaptiveBandParams = { [Key in keyof typeof ADAPTIVE_BAND_DEFAULTS]: number };

export interface PricePoint {
  readonly timestampMs: number;
  readonly price: number;
}

/**
 * Time-aware exponentially weighted variance of log returns. A return over dt contributes r² / dt, and its
 * weight grows with dt, so gaps in the series neither inflate nor hide volatility. Single moves are not capped:
 * HSK Chain prices arrive in sparse jumps, and capping them was measured to understate volatility about fivefold.
 */
export class EwmaVolatility {
  readonly #halfLifeMs: number;
  #rate: number | null = null;
  #last: PricePoint | null = null;
  #count = 0;

  constructor(halfLifeMs: number = ADAPTIVE_BAND_DEFAULTS.halfLifeMs) {
    if (!(halfLifeMs > 0)) throw new RangeError('The volatility half-life must be positive');
    this.#halfLifeMs = halfLifeMs;
  }

  update({ timestampMs, price }: PricePoint): void {
    if (!(price > 0) || !Number.isFinite(price)) return;
    if (this.#last && timestampMs > this.#last.timestampMs) {
      const dt = timestampMs - this.#last.timestampMs;
      const logReturn = Math.log(price / this.#last.price);
      const sample = logReturn * logReturn / dt;
      const weight = 1 - 0.5 ** (dt / this.#halfLifeMs);
      this.#rate = this.#rate === null ? sample : (1 - weight) * this.#rate + weight * sample;
      this.#count++;
    }
    if (!this.#last || timestampMs > this.#last.timestampMs) this.#last = { timestampMs, price };
  }

  /** Number of returns seen. */
  get count(): number { return this.#count; }

  /** Volatility per square root of a day, or null before the first return. */
  get dailySigma(): number | null {
    return this.#rate === null ? null : Math.sqrt(this.#rate * DAY_MS);
  }
}

export function ewmaDailySigma(points: readonly PricePoint[], halfLifeMs: number = ADAPTIVE_BAND_DEFAULTS.halfLifeMs) {
  const estimator = new EwmaVolatility(halfLifeMs);
  for (const point of points) estimator.update(point);
  return { sigmaDaily: estimator.dailySigma, samples: estimator.count };
}

/**
 * The pool's virtual USDT reserve at its current price, L × √P, in USDT. Within the active tick range a buy of
 * x USDT is filled on average x / depth above the mid, and a sale of x USDT worth of the asset the same below.
 */
export function poolDepthUsdt(sqrtPriceX96: bigint, liquidity: bigint): number {
  if (sqrtPriceX96 <= 0n || liquidity <= 0n) return 0;
  return Number(liquidity) * (Number(sqrtPriceX96) / 2 ** 96) / USDT_UNIT;
}

/** Cost of one trade as a fraction of its size: the pool fee plus its own average price impact. */
export function tradeCost(tradeUsdt: number, depthUsdt: number, fee: number = ADAPTIVE_BAND_DEFAULTS.poolFee): number {
  return depthUsdt > 0 ? fee + Math.max(0, tradeUsdt) / depthUsdt : Infinity;
}

/** The largest trade, in USDT, that moves the pool price by at most maxMove (a fraction) within the active range. */
export function maxTradeForMove(depthUsdt: number, side: 'buy' | 'sell', maxMove: number,
  fee: number = ADAPTIVE_BAND_DEFAULTS.poolFee): number {
  if (!(depthUsdt > 0) || !(maxMove > 0) || maxMove >= 1) return 0;
  const net = side === 'buy' ? Math.sqrt(1 + maxMove) - 1 : 1 / Math.sqrt(1 - maxMove) - 1;
  return depthUsdt * net / (1 - fee);
}

/**
 * Half-width of the no-trade band for one asset, as a fraction of portfolio weight.
 *
 * With a proportional cost c and a weight that wanders by about w(1 − w)σ per √day, the band that minimises
 * λ × (squared distance from target) + trading cost is δ = (3c (w(1 − w)σ)² / 2λ)^⅓. It widens when the asset is
 * volatile, because more of the drift is noise that reverses, and when the pool is thin, because c carries the
 * expected price impact.
 */
export function adaptiveBand({ target, sigmaDaily, cost, lambda, minBand, maxBand }: {
  target: number; sigmaDaily: number; cost: number; lambda: number; minBand: number; maxBand: number;
}): number {
  if (!(lambda > 0) || !(maxBand >= minBand) || !(minBand > 0)) throw new RangeError('Invalid adaptive band parameters');
  if (!Number.isFinite(cost)) return maxBand;
  const noise = target * (1 - target) * sigmaDaily;
  const band = Math.cbrt(3 * Math.max(0, cost) * noise * noise / (2 * lambda));
  return Math.min(maxBand, Math.max(minBand, band));
}

export interface AssetBand {
  /** Half-width of the no-trade band, in percentage points of portfolio weight. */
  readonly bandPct: number;
  /** A breach trades back to this distance from the target, in percentage points. */
  readonly innerPct: number;
  readonly sigmaDailyPct: number;
  readonly costBps: number;
  readonly depthUsdt: number;
}

/** The band for one asset of a portfolio worth totalValueUsdt, from its volatility and its pool's depth. */
export function assetBand({ targetPct, totalValueUsdt, sigmaDaily, depthUsdt, params = ADAPTIVE_BAND_DEFAULTS }: {
  targetPct: number; totalValueUsdt: number; sigmaDaily: number; depthUsdt: number; params?: AdaptiveBandParams;
}): AssetBand {
  const cost = tradeCost(totalValueUsdt * params.typicalTradeFraction, depthUsdt, params.poolFee);
  const band = adaptiveBand({ target: targetPct / 100, sigmaDaily, cost, lambda: params.lambda,
    minBand: params.minBand, maxBand: params.maxBand });
  return { bandPct: band * 100, innerPct: band * params.innerFraction * 100, sigmaDailyPct: sigmaDaily * 100,
    costBps: Number.isFinite(cost) ? cost * 10_000 : Infinity, depthUsdt };
}

/**
 * Drift-aware price discipline for an agent that rebalances on its own. The further an asset is from its target,
 * the less the agent insists on a good price relative to the exchange reference:
 *
 * - near the target it trades only when the lagging pool pays it to (insideBps better than the reference after
 *   fee and impact);
 * - at the band it accepts bandBps, about the pool fee against a fair pool;
 * - from hardMultiple × band outward it accepts hardBps, because holding the wrong weights is now the larger risk.
 *
 * The threshold is interpolated between those points. Edges are in basis points and positive when the fill beats
 * the reference, as everywhere else in the engine. The defaults reuse the smart order's target and worst edge and
 * the stop order's maximum discount, so the rule adds no tuned number.
 */
export const DRIFT_EDGE_DEFAULTS = { insideBps: 50, bandBps: -30, hardBps: -100, hardMultiple: 2 } as const;
export type DriftEdgeParams = { [Key in keyof typeof DRIFT_EDGE_DEFAULTS]: number };

export function requiredEdgeBps(deviationPct: number, bandPct: number, params: DriftEdgeParams = DRIFT_EDGE_DEFAULTS): number {
  const deviation = Math.abs(deviationPct);
  if (!(bandPct > 0) || !(params.hardMultiple > 1) || !Number.isFinite(deviation)) {
    throw new RangeError('Invalid band or deviation for a drift-aware edge');
  }
  if (deviation < bandPct) return params.insideBps + (params.bandBps - params.insideBps) * deviation / bandPct;
  const hardPct = bandPct * params.hardMultiple;
  if (deviation >= hardPct) return params.hardBps;
  return params.bandBps + (params.hardBps - params.bandBps) * (deviation - bandPct) / (hardPct - bandPct);
}
