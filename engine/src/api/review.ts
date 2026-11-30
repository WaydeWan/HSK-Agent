import { AUTO_GAP_SETTING_KEYS, edgeInWords } from '../agent/backend.ts';
import type { AutoGapSettingKey } from '../agent/backend.ts';
import { roundForModel, tidyNumbers } from '../agent/index.ts';
import { createOpenAIClient } from '../agent/openai.ts';
import { ReviewConflictError } from '../agent/review.ts';
import type { Completer, Reviewer, ReviewDeps, Snapshot } from '../agent/review.ts';
import { URGENT_EXIT_EDGE_BPS } from '../autogap/config.ts';
import { ASSETS, SUMMARY_CONFIG, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { SHADOW_EVIDENCE } from '../store/index.ts';
import { radarOverview, radarReviewSummary } from './radar.ts';
import type { RadarController } from './radar.ts';
import { RequestError } from './request.ts';
import { autoGapOverview, backtestAutoGapSettings, commitAutoGapSettings, riskOverview } from './runner.ts';
import type { RunnerApi } from './runner.ts';

type JsonValue = Parameters<typeof roundForModel>[0];
type MarketReader = () => unknown;
type HistoryPoint = { t: string; refMid: number | null; gapBps: number | null; buyEdgeBps: number | null; sellEdgeBps: number | null };
type HistoryReader = (asset: Asset, hours: number, maxPoints: number, nowMs: number) => unknown;

const HOUR_MS = 3_600_000;

/** A completer for one review, or null when no API key is configured. Read per review, like the chat route. */
export function createReviewCompleter(): Completer | null {
  try {
    return createOpenAIClient({ timeoutMs: 120_000 });
  } catch {
    return null;
  }
}

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function finite(values: (number | null | undefined)[]) {
  return values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
}

type Status = ReturnType<typeof autoGapOverview>[Asset]['status'];

/** The pool against the exchange in words, so the model cannot flip the sign. */
export function gapInWords(gapBps: unknown) {
  if (typeof gapBps !== 'number' || !Number.isFinite(gapBps)) return 'unknown';
  const bps = Math.round(Math.abs(gapBps));
  return bps === 0 ? 'the pool is level with the exchange' : `the pool is ${bps} bps ${gapBps > 0 ? 'above' : 'below'} the exchange`;
}

/** One plain sentence of what the rules are doing for an asset, so the model cannot mistake holding for buying. */
function engineState(enabled: boolean, held: boolean, inventoryUsdt: number | null, status: Status) {
  const parts = [!held ? 'no position' : `holding a position worth ${inventoryUsdt === null ? 'an unknown amount' : `about ${inventoryUsdt.toFixed(2)} USDT`} (exchange price)`];
  // For a position, why it is not sold comes first; the entry rule matters only for adding to it.
  if (status.exit) {
    const { met, currentSellEdgeBps, requiredSellEdgeBps } = status.exit;
    const rule = status.exit.rule.replace('_', ' ');
    parts.push(met ? `selling now under the ${rule} rule`
      : `not selling: the pool is not expensive enough (${edgeInWords('sell', currentSellEdgeBps) ?? 'no sell quote'}, after fee and price impact; the ${rule} rule ${requiredSellEdgeBps < 0 ? `accepts at most ${-requiredSellEdgeBps} bps less` : `needs at least ${requiredSellEdgeBps} bps more`})`);
  }
  const block = status.entry.blockedBy;
  parts.push(block === null ? 'buying now: the buy edge meets the entry threshold'
    : block === 'edge' ? `not buying${held ? ' more' : ''}: the pool is not cheap enough (${edgeInWords('buy', status.entry.currentBuyEdgeBps)}, after fee and price impact; the rule needs at least ${status.entry.requiredBuyEdgeBps} bps less)`
    : `not buying: ${block === 'disabled' && !enabled ? 'auto-gap is off for this asset' : block.replace('_', ' ')}`);
  return parts.join('; ');
}

function historyStats(points: HistoryPoint[], nowMs: number) {
  const gaps = finite(points.map(point => point.gapBps));
  const sells = finite(points.map(point => point.sellEdgeBps));
  const buys = finite(points.map(point => point.buyEdgeBps));
  const refs = points.filter(point => typeof point.refMid === 'number' && Number.isFinite(point.refMid) && point.refMid > 0);
  const last = refs.at(-1)?.refMid ?? null;
  const hourAgo = refs.find(point => Date.parse(point.t) >= nowMs - HOUR_MS)?.refMid ?? null;
  const first = refs[0]?.refMid ?? null;
  const change = (from: number | null) => from && last ? (last / from - 1) * 100 : null;
  return {
    samples: points.length,
    /** Positive: the pool was above the exchange. */
    poolAboveExchangeBps: { min: gaps.length ? Math.min(...gaps) : null, median: median(gaps), max: gaps.length ? Math.max(...gaps) : null },
    bestBuyEdgeBps: buys.length ? Math.max(...buys) : null,
    bestSellEdgeBps: sells.length ? Math.max(...sells) : null,
    shareOfTimeSellEdgeAbove0: sells.length ? sells.filter(value => value > 0).length / sells.length : null,
    exchangeChange1hPct: change(hourAgo),
    exchangeChange24hPct: change(first),
  };
}

export function createReviewDeps({ runner, now, readMarket, readHistory, radar }: {
  runner: RunnerApi;
  now: () => number;
  readMarket: MarketReader;
  readHistory: HistoryReader;
  radar?: RadarController;
}): ReviewDeps {
  function settings(asset: Asset) {
    const config = runner.store.state.autoGap[asset]?.config;
    if (!config) return null;
    return Object.fromEntries(AUTO_GAP_SETTING_KEYS.map(key => [key, config[key]])) as Record<AutoGapSettingKey, number | boolean>;
  }

  return {
    probe() {
      const market = runner.getMarket();
      const state = runner.store.state;
      return {
        nowMs: now(), fillCount: runner.store.fills.length,
        assets: Object.fromEntries(ASSETS.map(asset => {
          const entry = state.autoGap[asset];
          return [asset, {
            refMid: market[asset]?.refMid ?? null, gapBps: market[asset]?.gapBps ?? null,
            openedAtMs: entry && entry.state.inventoryRaw > 0n ? entry.state.openedAtMs : null,
          }];
        })),
      };
    },

    async snapshot(): Promise<Snapshot> {
      const nowMs = now();
      const market = (await readMarket() ?? {}) as Partial<Record<Asset, Record<string, unknown> & {
        quotes?: { sizeUsdt: number; buyEdgeBps: number | null; sellEdgeBps: number | null }[];
        flags?: { noReference?: boolean; unreliableReference?: boolean };
      }>>;
      const overview = autoGapOverview(runner, nowMs);
      const risk = riskOverview(runner);
      const state = runner.store.state;
      const assets: Record<string, unknown> = {};
      /** One line per asset, first in the input, so that numbers of different assets are not mixed up. */
      const facts: string[] = [];
      for (const asset of ASSETS) {
        const record = market[asset];
        const quote = record?.quotes?.find(item => item?.sizeUsdt === SUMMARY_CONFIG.edgeSizeUsdt);
        const entry = overview[asset];
        const { config, status } = entry;
        const held = entry.state.inventoryRaw > 0n;
        const costUsdt = Number(entry.state.costBasisUsdtRaw) / 10 ** USDT.decimals;
        const points = (await readHistory(asset, 24, 288, nowMs) ?? []) as HistoryPoint[];
        const poolVsExchange = gapInWords(record?.gapBps);
        const buyNow = edgeInWords('buy', quote?.buyEdgeBps) ?? 'no quote';
        const sellNow = edgeInWords('sell', quote?.sellEdgeBps) ?? 'no quote';
        const doing = engineState(config.enabled, held, entry.inventoryUsdt, status);
        facts.push(`${asset}: ${poolVsExchange}. For ${SUMMARY_CONFIG.edgeSizeUsdt} USDT, after fee and price impact, ${buyNow}; ${sellNow}. Engine: ${doing}.`);
        assets[asset] = {
          market: record ? {
            poolMid: record.poolMid ?? null, exchangeReference: record.refMid ?? null, poolVsExchange,
            ageSeconds: record.ageSeconds ?? null, stale: record.stale ?? null,
            referenceReliable: record.flags?.noReference === false && record.flags?.unreliableReference === false,
            quoteSizeUsdt: SUMMARY_CONFIG.edgeSizeUsdt, buyNow, sellNow,
          } : null,
          last24h: historyStats(points, nowMs),
          engineState: doing,
          // Without inventory there is no position, no exit and no open profit or loss to describe.
          position: held ? {
            valueAtExchangeUsdt: entry.inventoryUsdt, costUsdt,
            unrealizedPnlUsdt: entry.inventoryUsdt === null ? null : entry.inventoryUsdt - costUsdt,
            exit: status.exit && { ...status.exit, ifSoldNowUsdt: undefined,
              profitIfSoldNowUsdt: status.exit.ifSoldNowUsdt === null ? null : status.exit.ifSoldNowUsdt - entry.state.realizedPnlUsdt },
            exitRules: {
              maxHoldHours: config.maxHoldMs / HOUR_MS, unwindEdgeBps: config.unwindEdgeBps,
              hardUnwindHours: config.hardUnwindMs / HOUR_MS, urgentExitEdgeBps: URGENT_EXIT_EDGE_BPS,
            },
          } : 'none',
          autoGap: {
            enabled: config.enabled,
            settings: {
              entryEdgeBps: config.entryEdgeBps, takeProfitEdgeBps: config.takeProfitEdgeBps, clipUsdt: config.clipUsdt,
              maxInventoryUsdt: config.maxInventoryUsdt, cooldownMinutes: config.cooldownMs / 60_000, stopLossBps: config.stopLossBps,
            },
            // With auto-gap off, the entry numbers are beside the point.
            entry: config.enabled ? status.entry : { blockedBy: status.entry.blockedBy },
            resultsSoFar: {
              fills: entry.state.fills.length, closedTradesPnlUsdt: entry.state.realizedPnlUsdt,
              edgeCapturedUsdt: entry.pnl.edgeCaptureUsdt, priceMovesWhileHoldingUsdt: entry.pnl.inventoryDriftUsdt,
            },
          },
          activeUserOrders: Object.values(state.orders).filter(order => order.status === 'active' && order.asset === asset)
            .map(order => ({ kind: order.kind, side: order.side, progress: Number(order.filledInRaw) / Number(order.amountInRaw) })),
        };
      }
      const fills = runner.store.fills.slice(-8).map(fill => ({
        asset: fill.asset, side: fill.side, strategy: fill.strategy, edgeBps: fill.edgeBps, simulated: fill.simulated,
        atUtc: new Date(fill.timestampMs).toISOString(),
        usdt: Number(fill.side === 'buy' ? fill.amountInRaw : fill.amountOutRaw) / 10 ** USDT.decimals,
      }));
      const snapshot = {
        generatedAtUtc: new Date(nowMs).toISOString(), mode: runner.mode, evidence: runner.evidence ?? SHADOW_EVIDENCE,
        facts, assets,
        radar: radar ? radarReviewSummary(radarOverview(runner, radar, nowMs), nowMs) : null,
        risk: {
          paused: risk.paused, tradingAllowed: risk.verdict.allowed, reasons: risk.verdict.reasons,
          dailyLossLimitUsdt: risk.limits.dailyLossLimitUsdt,
          dayStartValueUsdt: risk.state.startValueUsdt, currentValueUsdt: risk.state.currentValueUsdt,
        },
        recentFills: fills,
      };
      return tidyNumbers(roundForModel(JSON.parse(JSON.stringify(snapshot)) as JsonValue)) as Snapshot;
    },

    settings,
    backtest: (asset, changes) => backtestAutoGapSettings(runner, asset, changes),
    withState: work => runner.withState(work),
    applyLocked: (asset, changes) => commitAutoGapSettings(runner, asset, changes),
  };
}

type ReviewRoute = { method: 'GET' | 'POST'; run: (body: Record<string, unknown>) => Promise<unknown> };

export function createReviewRoutes(reviewer: Reviewer | undefined) {
  const guard = <T>(work: (active: Reviewer) => Promise<T>) => async () => {
    if (!reviewer) throw new RequestError(503, 'AI review is not running');
    try {
      return await work(reviewer);
    } catch (error) {
      if (error instanceof ReviewConflictError) throw new RequestError(409, error.message);
      throw error;
    }
  };
  const routes = new Map<string, ReviewRoute>([
    ['/api/agent/reviews', { method: 'GET', run: guard(active => active.list(20)) }],
    ['/api/agent/reviews/latest', { method: 'GET', run: guard(active => active.latest()) }],
    ['/api/agent/reviews/run', { method: 'POST', run: guard(async active => {
      await active.run('manual');
      return active.latest();
    }) }],
    ['/api/agent/autopilot', { method: 'POST', run: async body => {
      if (typeof body.enabled !== 'boolean') throw new RequestError(400, 'enabled must be a boolean');
      return guard(active => active.setAutopilot(body.enabled as boolean))();
    } }],
  ]);

  return function findReviewRoute(path: string): ReviewRoute | undefined {
    const exact = routes.get(path);
    if (exact) return exact;
    const decision = /^\/api\/agent\/reviews\/([0-9a-f-]{36})\/proposals\/(\d)\/(apply|dismiss)$/.exec(path);
    if (decision) {
      const [, id, index, action] = decision;
      return { method: 'POST', run: guard(async active => {
        await active.decide(id, Number(index), action as 'apply' | 'dismiss');
        return active.latest();
      }) };
    }
    return undefined;
  };
}
