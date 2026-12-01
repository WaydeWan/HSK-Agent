import { POOLS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { planRebalance, REBALANCE_DEFAULTS } from '../api/rebalance.ts';
import { poolMidPrice } from '../chain/pools.ts';
import { assetAmountAtPrice, edgeBps, effectivePrice, positivePrice, thresholdOutputRaw, usdtToRaw } from '../orders/amounts.ts';
import { SMART_ORDER_DEFAULTS } from '../orders/config.ts';
import { replayQuote } from '../orders/quotes.ts';
import type { OrderSide } from '../orders/types.ts';
import { DRIFT_EDGE_DEFAULTS, maxTradeForMove, poolDepthUsdt, requiredEdgeBps } from './policy.ts';
import type { DriftEdgeParams } from './policy.ts';

/**
 * The decisions of the agent that rebalances on its own. Pure functions with no I/O: the historical replay and
 * the vault operator both call decideClip, so the rule that was measured is the rule that trades.
 */

const USDT_SCALE = 10 ** USDT.decimals;

/** Rounds down to whole raw USDT units so the conversion to a bigint is exact. */
function wholeUsdt(amount: number): number {
  return Math.floor(amount * USDT_SCALE) / USDT_SCALE;
}

export interface ClipInput {
  readonly asset: Asset;
  /** Current weight minus target weight, in percentage points, at the exchange reference. */
  readonly deviationPct: number;
  /** Target value minus current value, in USDT at the exchange reference. Positive means the asset is bought. */
  readonly deltaUsdt: number;
  readonly bandPct: number;
  readonly refMid: number;
  readonly sqrtPriceX96: bigint;
  readonly liquidity: bigint;
  /** Named upper limits on the clip, in USDT at the reference. The pool-depth limit is added here. */
  readonly capsUsdt: Readonly<Record<string, number>>;
  /** A clip smaller than this is not worth its gas. */
  readonly minClipUsdt: number;
  /** The largest pool price move one clip may cause, as a fraction. */
  readonly maxPoolMove: number;
  readonly edges?: DriftEdgeParams;
}

export interface ClipDecision {
  readonly action: 'trade' | 'wait';
  readonly side: OrderSide;
  /** The edge against the exchange reference the agent insists on at this distance from the target. */
  readonly requiredEdgeBps: number;
  readonly clipUsdt: number;
  /** The limit that set the clip size. */
  readonly boundBy: string;
  readonly amountInRaw: bigint;
  /** Estimated from the pool's current price and active liquidity. */
  readonly expectedOutRaw: bigint;
  readonly expectedEdgeBps: number | null;
  /** Why the agent waits: the clip is below the minimum, or the pool's price does not meet the required edge. */
  readonly wait?: 'too-small' | 'price';
}

/** One clip toward the target, sent only if the pool's price meets the edge required at this drift. */
export function decideClip(input: ClipInput): ClipDecision {
  const { asset, deviationPct, deltaUsdt, bandPct, refMid, sqrtPriceX96, liquidity, minClipUsdt, maxPoolMove,
    edges = DRIFT_EDGE_DEFAULTS } = input;
  const required = requiredEdgeBps(deviationPct, bandPct, edges);
  const side: OrderSide = deltaUsdt > 0 ? 'buy' : 'sell';
  const caps: Record<string, number> = { ...input.capsUsdt,
    'pool depth': maxTradeForMove(poolDepthUsdt(sqrtPriceX96, liquidity), side, maxPoolMove) };
  let boundBy = 'distance to target';
  let limit = Math.abs(deltaUsdt);
  for (const [name, cap] of Object.entries(caps)) {
    if (cap < limit) [boundBy, limit] = [name, cap];
  }
  const clipUsdt = wholeUsdt(Math.max(0, limit));
  const waiting = { action: 'wait' as const, side, requiredEdgeBps: required, clipUsdt, boundBy };
  if (clipUsdt < minClipUsdt) return { ...waiting, amountInRaw: 0n, expectedOutRaw: 0n, expectedEdgeBps: null, wait: 'too-small' };
  const amountInRaw = side === 'buy' ? usdtToRaw(clipUsdt) : assetAmountAtPrice(asset, usdtToRaw(clipUsdt), refMid);
  if (amountInRaw === 0n) return { ...waiting, amountInRaw, expectedOutRaw: 0n, expectedEdgeBps: null, wait: 'too-small' };
  const expectedOutRaw = replayQuote(side, amountInRaw, sqrtPriceX96, liquidity);
  const expectedEdgeBps = edgeBps(side, effectivePrice(asset, side, amountInRaw, expectedOutRaw), refMid);
  if (expectedEdgeBps === null || expectedEdgeBps < required) {
    return { ...waiting, amountInRaw, expectedOutRaw, expectedEdgeBps, wait: 'price' };
  }
  return { action: 'trade', side, requiredEdgeBps: required, clipUsdt, boundBy, amountInRaw, expectedOutRaw, expectedEdgeBps };
}

/** The limits a RebalanceVault enforces on chain, as read from the contract. */
export interface VaultLimits {
  readonly twapWindow: number;
  readonly minDriftBps: number;
  readonly crossTolBps: number;
  readonly keeperBandBps: number;
  readonly maxSlippageBps: number;
  readonly maxImpactTicks: number;
  readonly maxOracleDevBps: number;
  readonly maxOracleAge: number;
  readonly maxTradeQuote: bigint;
  readonly dailyQuoteLimit: bigint;
}

export interface VaultAssetState {
  readonly index: number;
  readonly asset: Asset;
  readonly targetBps: number;
  readonly balanceRaw: bigint;
  /** The pool's average price over the vault's window. The vault values its holdings at this price. */
  readonly twapSqrtPriceX96: bigint;
  /** The asset's weight as the vault computes it, in parts per million. */
  readonly weightPpm: number;
}

export interface VaultState {
  readonly paused: boolean;
  readonly quoteBalanceRaw: bigint;
  /** Total value in raw USDT as the vault computes it, at average pool prices. */
  readonly totalQuoteRaw: bigint;
  readonly limits: VaultLimits;
  /** Raw USDT already traded in the current UTC day. */
  readonly usedTodayRaw: bigint;
  readonly assets: readonly VaultAssetState[];
}

export interface MarketPoint {
  /** The exchange reference, or null when it is missing or unreliable. */
  readonly refMid: number | null;
  readonly sqrtPriceX96: bigint | null;
  readonly liquidity: bigint | null;
}

export interface VaultAgentParams {
  /** Half-width of the band in percentage points. It sets how fast the required edge relaxes with drift. */
  readonly bandPct: number;
  readonly clipMaxUsdt: number;
  readonly minClipUsdt: number;
  /** The largest pool price move one clip may cause, as a fraction. */
  readonly maxPoolMove: number;
  readonly edges: DriftEdgeParams;
}

export const VAULT_AGENT_DEFAULTS: VaultAgentParams = {
  bandPct: REBALANCE_DEFAULTS.bandPct,
  clipMaxUsdt: SMART_ORDER_DEFAULTS.clipMaxUsdt,
  minClipUsdt: SMART_ORDER_DEFAULTS.clipMinUsdt,
  maxPoolMove: 0.01,
  edges: DRIFT_EDGE_DEFAULTS,
};

export interface VaultPlanRow {
  readonly index: number;
  readonly asset: Asset;
  readonly targetPct: number;
  /** Weight at the exchange reference, as the agent values the vault. */
  readonly currentPct: number;
  readonly deviationPct: number;
  /** Weight at the pool's average price, as the vault values itself. */
  readonly chainPct: number;
  readonly chainDeviationPct: number;
  readonly refMid: number | null;
  readonly poolMid: number | null;
  readonly action: 'trade' | 'wait';
  /** One sentence a person can read. */
  readonly reason: string;
  readonly decision?: ClipDecision;
  /** The least output for the full input that still meets the required edge. The vault enforces it pro rata. */
  readonly minOutRaw?: bigint;
}

export interface VaultPlan {
  readonly totalValueUsdt: number | null;
  readonly bandPct: number;
  readonly rows: readonly VaultPlanRow[];
}

function signed(value: number, digits = 1): string {
  return (value >= 0 ? '+' : '−') + Math.abs(value).toFixed(digits);
}

/**
 * What the agent would do with a vault right now. The agent values the vault at the exchange reference and the
 * vault values itself at its pool's average price. A trade is planned only when both agree on the direction, it
 * is sized so that neither view passes the target, and it stays inside every limit the vault enforces, so a
 * planned trade is one the contract should accept. Sells come first: their USDT funds the buys.
 */
export function planVaultTrades(state: VaultState, market: Readonly<Partial<Record<Asset, MarketPoint>>>,
  params: VaultAgentParams = VAULT_AGENT_DEFAULTS): VaultPlan {
  const { bandPct, clipMaxUsdt, minClipUsdt, maxPoolMove, edges } = params;
  const holdings = { USDT: Number(state.quoteBalanceRaw) / USDT_SCALE, WHSK: 0, WETH: 0, WBTC: 0 };
  const targets = { USDT: 100, WHSK: 0, WETH: 0, WBTC: 0 };
  const prices: Partial<Record<Asset, number>> = {};
  for (const { asset, targetBps, balanceRaw } of state.assets) {
    holdings[asset] += Number(balanceRaw) / 10 ** POOLS[asset].token0.decimals;
    targets[asset] += targetBps / 100;
    targets.USDT -= targetBps / 100;
    const refMid = market[asset]?.refMid ?? null;
    if (positivePrice(refMid)) prices[asset] = refMid;
  }
  const chainView = (row: VaultAssetState) => {
    const chainPct = row.weightPpm / 10_000;
    return { index: row.index, asset: row.asset, targetPct: row.targetBps / 100, chainPct,
      chainDeviationPct: chainPct - row.targetBps / 100, refMid: market[row.asset]?.refMid ?? null,
      poolMid: market[row.asset]?.sqrtPriceX96 ? poolMidPrice(market[row.asset]!.sqrtPriceX96!, POOLS[row.asset].token0.decimals) : null };
  };
  const missing = state.assets.filter(({ asset }) => prices[asset] === undefined).map(({ asset }) => asset);
  if (missing.length || state.paused) {
    // Without a reliable reference for every asset the vault cannot be valued, so nothing trades.
    const reason = state.paused ? 'The vault is paused.' : `No reliable exchange reference for ${missing.join(', ')}.`;
    return { totalValueUsdt: null, bandPct, rows: state.assets.map(row => {
      const view = chainView(row);
      return { ...view, currentPct: view.chainPct, deviationPct: view.chainDeviationPct, action: 'wait' as const, reason };
    }) };
  }
  const plan = planRebalance({ holdings, targets, prices, bandPct, minLegUsdt: minClipUsdt });
  const totalChainUsdt = Number(state.totalQuoteRaw) / USDT_SCALE;
  const dailyLeftUsdt = Math.max(0, Number(state.limits.dailyQuoteLimit - state.usedTodayRaw)) / USDT_SCALE;
  const rows = state.assets.map((row): VaultPlanRow => {
    const view = chainView(row);
    const planned = plan.rows.find(candidate => candidate.symbol === row.asset)!;
    const deviationPct = planned.currentPct - planned.targetPct;
    const base = { ...view, currentPct: planned.currentPct, deviationPct };
    const where = `${row.asset} is ${Math.abs(deviationPct).toFixed(2)} pp ${deviationPct < 0 ? 'under' : 'over'} target`;
    const point = market[row.asset];
    if (!point?.sqrtPriceX96 || !point.liquidity || point.liquidity <= 0n) {
      return { ...base, action: 'wait', reason: `${where}; the pool state is unavailable.` };
    }
    if (Math.abs(view.chainDeviationPct) * 100 < state.limits.minDriftBps) {
      return { ...base, action: 'wait', reason: `${where}; the vault allows no trade within ${state.limits.minDriftBps / 100} pp of the target.` };
    }
    if (planned.deltaUsdt === 0 || Math.sign(deviationPct) !== Math.sign(view.chainDeviationPct)) {
      return { ...base, action: 'wait',
        reason: `${where} at the exchange price but ${view.chainDeviationPct < 0 ? 'under' : 'over'} at the pool average; the agent trades only when both agree.` };
    }
    const side: OrderSide = planned.deltaUsdt > 0 ? 'buy' : 'sell';
    // The vault measures a sale at its average pool price. The same units are worth this much more or less at the reference.
    const twapPrice = poolMidPrice(row.twapSqrtPriceX96, POOLS[row.asset].token0.decimals);
    const chainToReference = side === 'sell' ? planned.price / twapPrice : 1;
    const decision = decideClip({ asset: row.asset, deviationPct, deltaUsdt: planned.deltaUsdt, bandPct,
      refMid: planned.price, sqrtPriceX96: point.sqrtPriceX96, liquidity: point.liquidity, minClipUsdt, maxPoolMove, edges,
      capsUsdt: {
        'distance to target at the pool average': totalChainUsdt * Math.abs(view.chainDeviationPct) / 100 * chainToReference,
        'clip size': clipMaxUsdt,
        'vault per-trade limit': Number(state.limits.maxTradeQuote) / USDT_SCALE * chainToReference,
        'vault daily limit': dailyLeftUsdt * chainToReference,
        'vault balance': side === 'buy' ? holdings.USDT : planned.valueUsdt,
      } });
    const offered = decision.expectedEdgeBps === null ? 'no usable price' : `${signed(decision.expectedEdgeBps)} bps`;
    if (decision.action === 'wait') {
      return { ...base, action: 'wait', decision, reason: decision.wait === 'too-small'
        ? `${where}; the largest clip allowed (${decision.clipUsdt.toFixed(2)} USDT, set by the ${decision.boundBy}) is below the ${minClipUsdt} USDT minimum.`
        : `${where}; at this distance the agent needs ${signed(decision.requiredEdgeBps)} bps against the exchange price and the pool offers ${offered}.` };
    }
    const [numerator, denominator] = thresholdOutputRaw(row.asset, side, decision.amountInRaw, planned.price, decision.requiredEdgeBps);
    return { ...base, action: 'trade', decision, minOutRaw: (numerator + denominator - 1n) / denominator,
      reason: `${where}; at this distance the agent accepts ${signed(decision.requiredEdgeBps)} bps against the exchange price and the pool offers ${offered}, so it ${side}s ${decision.clipUsdt.toFixed(2)} USDT worth.` };
  });
  const order = (row: VaultPlanRow) => (row.decision?.side === 'sell' ? 0 : 1);
  return { totalValueUsdt: plan.totalValueUsdt, bandPct,
    rows: [...rows].sort((a, b) => order(a) - order(b) || Math.abs(b.deviationPct) - Math.abs(a.deviationPct)) };
}

/** The decision record whose hash goes on chain with the trade. Key order is fixed, so the text is reproducible. */
export function vaultReason(fields: { vault: string; chainId: number; block: bigint; timestampMs: number; bandPct: number;
  totalValueUsdt: number; row: VaultPlanRow & { decision: ClipDecision; minOutRaw: bigint } }): string {
  const { row } = fields;
  return JSON.stringify({
    v: 1, agent: 'nunchi-rebalance', vault: fields.vault, chainId: fields.chainId, block: fields.block.toString(),
    timestampMs: fields.timestampMs, assetIndex: row.index, asset: row.asset, side: row.decision.side,
    targetPct: row.targetPct, currentPct: row.currentPct, deviationPct: row.deviationPct, chainPct: row.chainPct,
    bandPct: fields.bandPct, totalValueUsdt: fields.totalValueUsdt, refMid: row.refMid, poolMid: row.poolMid,
    requiredEdgeBps: row.decision.requiredEdgeBps, expectedEdgeBps: row.decision.expectedEdgeBps,
    clipUsdt: row.decision.clipUsdt, boundBy: row.decision.boundBy, amountInRaw: row.decision.amountInRaw.toString(),
    expectedOutRaw: row.decision.expectedOutRaw.toString(), minOutRaw: row.minOutRaw.toString(), rule: row.reason,
  });
}
