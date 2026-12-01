import { parseArgs } from 'node:util';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
import { REBALANCE_SYMBOLS } from '../api/rebalance.ts';
import type { RebalanceSymbol } from '../api/rebalance.ts';
import { isUsableSample } from '../replay/segments.ts';
import { ADAPTIVE_BAND_DEFAULTS } from './policy.ts';
import { loadRebalanceSamples, REBALANCE_REPLAY_DEFAULTS, replayRebalance } from './replay.ts';
import type { RebalanceExecution, RebalancePeriod, RebalanceStrategy } from './replay.ts';

const USAGE = `Usage: node src/rebalance/run.ts [options]

Replays rebalancing policies on the recorded pool and exchange history: a daily rebalance, the fixed band and the
volatility-adaptive band. Each asset is held 50/50 against USDT. The adaptive band's lambda is chosen on the first
half of each history and every policy is reported on the second half.

  --data-dir <dir>       Research data directory (default: NUNCHI_DATA_DIR or research/data)
  --execution <mode>     immediate, smart, agent or all (default: all)
  --capital <usdt,...>   Portfolio sizes (default: ${REBALANCE_REPLAY_DEFAULTS.capitalsUsdt.join(',')})
  --lambda <value,...>   Candidate lambdas (default: ${REBALANCE_REPLAY_DEFAULTS.lambdas.join(',')})
  --band-pct <pp>        Width of the fixed band (default: ${REBALANCE_REPLAY_DEFAULTS.fixedBandPct})
  --targets <weights>    Replay one portfolio instead, for example USDT=60,WHSK=20,WETH=20
  --min-drift-pct <pp>   Agent mode: no trade closer to the target than this (RebalanceVault enforces 0.5; default: 0)
  --json                 Print JSON instead of Markdown
  --help                 Show this message`;

type Samples = Awaited<ReturnType<typeof loadRebalanceSamples>>['samples'];
interface Row {
  portfolio: string;
  capitalUsdt: number;
  policy: string;
  lambda: number | null;
  train: RebalancePeriod;
  test: RebalancePeriod;
}

function numbers(value: string | undefined, fallback: readonly number[], label: string): number[] {
  if (value === undefined) return [...fallback];
  const parsed = value.split(',').map(Number);
  if (!parsed.length || parsed.some(item => !(item > 0) || !Number.isFinite(item))) throw new Error(`${label} needs positive numbers`);
  return parsed;
}

/** The midpoint in time between the first tradable observation and the last one. */
function splitTime(samples: Samples, assets: readonly Asset[]): number {
  const starts = assets.map(asset => samples[asset].find(sample => isUsableSample(sample))?.timestampMs ?? Infinity);
  const ends = assets.map(asset => samples[asset].at(-1)?.timestampMs ?? -Infinity);
  const start = Math.max(...starts);
  const end = Math.min(...ends);
  if (!(end > start)) throw new Error(`No tradable history for ${assets.join(', ')}`);
  return start + (end - start) / 2;
}

type Portfolio = { name: string; assets: Asset[]; targets: Partial<Record<RebalanceSymbol, number>> };

const DEFAULT_PORTFOLIOS: Portfolio[] = [
  ...ASSETS.map(asset => ({ name: `${asset} 50 / USDT 50`, assets: [asset], targets: { USDT: 50, [asset]: 50 } })),
  { name: 'USDT 40 / WHSK 20 / WETH 20 / WBTC 20', assets: [...ASSETS], targets: { USDT: 40, WHSK: 20, WETH: 20, WBTC: 20 } },
];

function parsePortfolio(value: string): Portfolio {
  const targets: Partial<Record<RebalanceSymbol, number>> = {};
  for (const pair of value.split(',')) {
    const [symbol, weight] = pair.split('=');
    if (!REBALANCE_SYMBOLS.includes(symbol as RebalanceSymbol) || !(Number(weight) > 0)) {
      throw new Error('--targets expects weights such as USDT=60,WHSK=20,WETH=20');
    }
    targets[symbol as RebalanceSymbol] = Number(weight);
  }
  const assets = ASSETS.filter(asset => targets[asset] !== undefined);
  if (!assets.length) throw new Error('--targets needs at least one asset');
  return { name: Object.entries(targets).map(([symbol, weight]) => `${symbol} ${weight}`).join(' / '), assets, targets };
}

async function replayGrid(samples: Samples, execution: RebalanceExecution, capitals: readonly number[], lambdas: readonly number[],
  minDriftPct = 0, portfolios: readonly Portfolio[] = DEFAULT_PORTFOLIOS, fixedBandPct: number = REBALANCE_REPLAY_DEFAULTS.fixedBandPct) {
  const rows: Row[] = [];
  const periods: { portfolio: string; startMs: number | null; splitMs: number; endMs: number | null }[] = [];
  for (const portfolio of portfolios) {
    const splitAtMs = splitTime(samples, portfolio.assets);
    for (const capitalUsdt of capitals) {
      const run = async (policy: string, strategy: RebalanceStrategy, lambda: number | null = null) => {
        const result = await replayRebalance(samples, { targets: portfolio.targets, capitalUsdt, strategy, execution, splitAtMs, minDriftPct });
        rows.push({ portfolio: portfolio.name, capitalUsdt, policy, lambda, train: result.train, test: result.test });
        if (!periods.some(period => period.portfolio === portfolio.name)) {
          periods.push({ portfolio: portfolio.name, startMs: result.firstTimestampMs, splitMs: splitAtMs, endMs: result.lastTimestampMs });
        }
      };
      if (execution !== 'agent') await run('daily', { kind: 'calendar', everyMs: REBALANCE_REPLAY_DEFAULTS.calendarMs });
      await run('fixed', { kind: 'fixed', bandPct: fixedBandPct });
      for (const lambda of lambdas) await run('adaptive', { kind: 'adaptive', params: { ...ADAPTIVE_BAND_DEFAULTS, lambda } }, lambda);
    }
  }

  // One lambda for every portfolio: the cheapest on the first half whose tracking was no worse than the fixed band's.
  const training = (policy: string, lambda: number | null) => {
    const chosen = rows.filter(row => row.policy === policy && row.lambda === lambda);
    return { costBps: chosen.reduce((sum, row) => sum + row.train.costBps, 0) / chosen.length,
      rmsDeviationPct: chosen.reduce((sum, row) => sum + row.train.rmsDeviationPct, 0) / chosen.length };
  };
  const fixed = training('fixed', null);
  const candidates = lambdas.map(lambda => ({ lambda, ...training('adaptive', lambda) }));
  const eligible = candidates.filter(candidate => candidate.rmsDeviationPct <= fixed.rmsDeviationPct);
  const selected = [...(eligible.length ? eligible : candidates)].sort((a, b) => a.costBps - b.costBps)[0];
  const shown = rows.filter(row => row.policy !== 'adaptive' || row.lambda === selected.lambda);
  // Second-half averages of the policies shown, across the portfolios.
  const testing = [...new Set(shown.map(row => row.policy))].map(policy => {
    const chosen = shown.filter(row => row.policy === policy);
    return { policy, costBps: chosen.reduce((sum, row) => sum + row.test.costBps, 0) / chosen.length,
      rmsDeviationPct: chosen.reduce((sum, row) => sum + row.test.rmsDeviationPct, 0) / chosen.length };
  });
  return { execution, fixedBandPct, minDriftPct, periods, fixedTraining: fixed, candidates, selectedLambda: selected.lambda,
    trackingConstraintMet: eligible.length > 0, testing, rows: shown, allRows: rows };
}

const fmt = (value: number | null, digits = 2) => value === null ? '' : value.toFixed(digits);

const TITLES: Record<RebalanceExecution, string> = {
  immediate: 'Legs fill at once, one clip per observation',
  smart: 'Legs run as smart orders',
  agent: 'Agent: drift-aware edge, one clip per observation',
};

function formatMarkdown(reports: Awaited<ReturnType<typeof replayGrid>>[], dataDir: string | undefined): string {
  const fixedName = `fixed ${reports[0].fixedBandPct}%`;
  const day = (timestampMs: number | null) => timestampMs === null ? '' : new Date(timestampMs).toISOString().slice(0, 10);
  const lines = ['# Rebalancing replay', '',
    `Data: ${dataDir ?? 'default research directory'}. Holdings are valued at the exchange reference. Cost is what the fills paid `
    + 'relative to that reference: pool fee, price impact and the pool gap. A negative cost is a gain. Deviation is the distance '
    + 'of an asset weight from its target in percentage points (pp). Every table reports the second half of each history.', '',
    '| Portfolio | First half | Second half |', '| --- | --- | --- |',
    ...reports[0].periods.map(period => `| ${period.portfolio} | ${day(period.startMs)} → ${day(period.splitMs)} | ${day(period.splitMs)} → ${day(period.endMs)} |`), ''];
  if (reports.length > 1) {
    const fixedRows = (report: typeof reports[number]) => report.rows.filter(row => row.policy === 'fixed');
    lines.push(`## The ${fixedName} band, executed ${reports.length} ways`, '',
      `| Portfolio | Capital | ${reports.map(report => `${report.execution} cost bps | ${report.execution} RMS pp`).join(' | ')} |`,
      `| --- | ---: | ${reports.map(() => '---: | ---:').join(' | ')} |`);
    for (const [index, row] of fixedRows(reports[0]).entries()) {
      lines.push(`| ${row.portfolio} | ${row.capitalUsdt} | ${reports.map(report => {
        const period = fixedRows(report)[index].test;
        return `${fmt(period.costBps, 1)} | ${fmt(period.rmsDeviationPct)}`;
      }).join(' | ')} |`);
    }
    lines.push('');
  }
  for (const report of reports) {
    lines.push(`## ${TITLES[report.execution]}`, '',
      `Adaptive band: lambda ${report.selectedLambda}, chosen on the first half${report.trackingConstraintMet ? '' : ' (no candidate met the tracking constraint)'}.`
      + (report.execution === 'agent' && report.minDriftPct > 0 ? ` No trade closer than ${report.minDriftPct} pp to the target.` : ''), '',
      '| Portfolio | Capital | Policy | Cost USDT | Cost bps | Turnover USDT | Legs | Fills | Unfilled USDT | RMS deviation pp | Max deviation pp | Mean band pp |',
      '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of report.rows) {
      const period = row.test;
      lines.push(`| ${[row.portfolio, row.capitalUsdt, row.policy === 'fixed' ? fixedName : row.policy,
        fmt(period.costUsdt), fmt(period.costBps, 1), fmt(period.turnoverUsdt, 0), report.execution === 'agent' ? '' : period.legs, period.fills,
        report.execution === 'agent' ? '' : fmt(period.unfilledUsdt, 0),
        fmt(period.rmsDeviationPct), fmt(period.maxDeviationPct), fmt(period.meanBandPct)].join(' | ')} |`);
    }
    lines.push('', 'Second-half averages across the portfolios:', '', '| Policy | Cost bps | RMS deviation pp |', '| --- | ---: | ---: |',
      ...report.testing.map(row => `| ${row.policy === 'fixed' ? fixedName : row.policy} | ${fmt(row.costBps, 1)} | ${fmt(row.rmsDeviationPct)} |`),
      '', 'First-half averages across the portfolios, used to choose lambda:', '',
      '| Policy | Cost bps | RMS deviation pp |', '| --- | ---: | ---: |',
      `| ${fixedName} | ${fmt(report.fixedTraining.costBps, 1)} | ${fmt(report.fixedTraining.rmsDeviationPct)} |`,
      ...report.candidates.map(candidate => `| adaptive λ=${candidate.lambda} | ${fmt(candidate.costBps, 1)} | ${fmt(candidate.rmsDeviationPct)} |`), '');
  }
  return lines.join('\n');
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, execution: { type: 'string', default: 'all' },
      capital: { type: 'string' }, lambda: { type: 'string' }, 'min-drift-pct': { type: 'string' }, 'band-pct': { type: 'string' }, targets: { type: 'string' }, json: { type: 'boolean', default: false }, help: { type: 'boolean', default: false } } });
    if (values.help) {
      console.log(USAGE);
    } else {
      if (!['immediate', 'smart', 'agent', 'all'].includes(values.execution)) throw new Error('--execution requires immediate, smart, agent or all');
      const modes: RebalanceExecution[] = values.execution === 'all' ? ['immediate', 'smart', 'agent'] : [values.execution as RebalanceExecution];
      const capitals = numbers(values.capital, REBALANCE_REPLAY_DEFAULTS.capitalsUsdt, '--capital');
      const lambdas = numbers(values.lambda, REBALANCE_REPLAY_DEFAULTS.lambdas, '--lambda');
      const minDriftPct = values['min-drift-pct'] === undefined ? 0 : Number(values['min-drift-pct']);
      if (!(minDriftPct >= 0) || minDriftPct > 50) throw new Error('--min-drift-pct requires a number from 0 to 50');
      const fixedBandPct = values['band-pct'] === undefined ? REBALANCE_REPLAY_DEFAULTS.fixedBandPct : Number(values['band-pct']);
      if (!(fixedBandPct > 0) || fixedBandPct > 50) throw new Error('--band-pct requires a number above 0 and up to 50');
      const { samples } = await loadRebalanceSamples(values['data-dir']);
      const reports = [];
      for (const mode of modes) reports.push(await replayGrid(samples, mode, capitals, lambdas, minDriftPct,
        values.targets === undefined ? DEFAULT_PORTFOLIOS : [parsePortfolio(values.targets)], fixedBandPct));
      console.log(values.json ? JSON.stringify(reports, null, 2) : formatMarkdown(reports, values['data-dir']));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 1;
  }
}
