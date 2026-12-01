import { ASSETS, POOLS, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { positivePrice } from '../orders/amounts.ts';
import type { RecordedFill } from '../store/index.ts';

/**
 * What Nunchi holds and what it has made, for the chat. Positions come from the engine's recorded fills (user orders
 * and auto-gap together, average cost), marked at the exchange reference. Live mode adds the executor contract's
 * token balances, which also include deposits and exclude withdrawals, so the two can differ.
 */

type PositionInputs = {
  readonly mode: 'shadow' | 'live';
  readonly evidence: string;
  readonly fills: readonly RecordedFill[];
  readonly balances: Readonly<Record<string, bigint | null>> | null;
  /** A recent reliable exchange reference, or null. */
  readonly reference: (asset: Asset) => number | null;
};

const decimals = (asset: Asset) => POOLS[asset].token0.decimals;
const units = (raw: bigint, places: number) => Number(raw) / 10 ** places;
const usdt = (raw: bigint) => units(raw, USDT.decimals);

function book(fills: readonly RecordedFill[]) {
  let inventoryRaw = 0n;
  let costRaw = 0n;
  let realizedRaw = 0n;
  let unmatchedRaw = 0n;
  let buys = 0;
  let sells = 0;
  for (const fill of fills) {
    if (fill.side === 'buy') {
      inventoryRaw += fill.amountOutRaw;
      costRaw += fill.amountInRaw;
      buys++;
      continue;
    }
    sells++;
    // Tokens the owner deposited have no recorded cost, so selling them adds nothing to the P&L.
    const matchedRaw = fill.amountInRaw < inventoryRaw ? fill.amountInRaw : inventoryRaw;
    unmatchedRaw += fill.amountInRaw - matchedRaw;
    if (matchedRaw === 0n) continue;
    const basisRaw = costRaw * matchedRaw / inventoryRaw;
    realizedRaw += fill.amountOutRaw * matchedRaw / fill.amountInRaw - basisRaw;
    inventoryRaw -= matchedRaw;
    costRaw -= basisRaw;
  }
  return { inventoryRaw, costRaw, realizedRaw, unmatchedRaw, buys, sells };
}

export function positionsOverview({ mode, evidence, fills, balances, reference }: PositionInputs) {
  const ordered = [...fills].sort((a, b) => a.timestampMs - b.timestampMs);
  const prices = Object.fromEntries(ASSETS.map(asset => {
    const price = reference(asset);
    return [asset, positivePrice(price) ? price : null];
  })) as Record<Asset, number | null>;

  let costUsdt = 0;
  let realizedPnlUsdt = 0;
  let valueUsdt: number | null = 0;
  const assets = Object.fromEntries(ASSETS.map(asset => {
    const { inventoryRaw, costRaw, realizedRaw, unmatchedRaw, buys, sells } = book(ordered.filter(fill => fill.asset === asset));
    const amount = units(inventoryRaw, decimals(asset));
    const cost = usdt(costRaw);
    const realized = usdt(realizedRaw);
    const price = prices[asset];
    const value = inventoryRaw === 0n ? 0 : price === null ? null : amount * price;
    costUsdt += cost;
    realizedPnlUsdt += realized;
    valueUsdt = valueUsdt === null || value === null ? null : valueUsdt + value;
    return [asset, {
      amount,
      // Not named *Usdt: a WHSK price needs more than two decimals.
      averageCost: inventoryRaw === 0n ? null : cost / amount,
      referencePrice: price,
      costUsdt: cost,
      valueUsdt: value,
      unrealizedPnlUsdt: value === null ? null : value - cost,
      realizedPnlUsdt: realized,
      totalPnlUsdt: value === null ? null : realized + value - cost,
      buys, sells,
      ...(unmatchedRaw > 0n && { soldWithoutRecordedBuy: units(unmatchedRaw, decimals(asset)) }),
    }];
  }));
  const unrealizedPnlUsdt = valueUsdt === null ? null : valueUsdt - costUsdt;

  // Live fills record the fee their transaction paid; simulated fills have none.
  const gasWei = ordered.reduce((sum, fill) => sum + BigInt((fill as { feeWei?: string }).feeWei ?? 0), 0n);
  const gasHsk = units(gasWei, 18);

  let contract: Record<string, number | null> | null = null;
  if (balances) {
    const amounts = Object.fromEntries((['USDT', ...ASSETS] as const).map(symbol => {
      const raw = balances[symbol];
      return [symbol, raw === null || raw === undefined ? null : units(raw, symbol === 'USDT' ? USDT.decimals : decimals(symbol))];
    })) as Record<'USDT' | Asset, number | null>;
    let total: number | null = amounts.USDT;
    for (const asset of ASSETS) {
      const held = amounts[asset];
      const price = prices[asset];
      if (held === 0) continue;
      total = total === null || held === null || price === null ? null : total + held * price;
    }
    contract = { ...amounts, totalValueUsdt: total };
  }

  return {
    mode, evidence, fillCount: ordered.length, contractBalances: contract, assets,
    totals: {
      costUsdt, valueUsdt, realizedPnlUsdt, unrealizedPnlUsdt,
      totalPnlUsdt: unrealizedPnlUsdt === null ? null : realizedPnlUsdt + unrealizedPnlUsdt,
      gasHsk, gasUsdt: gasWei === 0n ? 0 : prices.WHSK === null ? null : gasHsk * prices.WHSK,
    },
    basis: 'Average cost of every recorded fill (user orders and auto-gap), marked at the exchange reference, before gas. '
      + 'Selling into the pool now can fetch more or less. null means there is no recent reliable reference price.',
  };
}
