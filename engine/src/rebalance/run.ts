import { parseArgs } from 'node:util';
import { ASSETS } from '../config.ts';
import type { Asset } from '../config.ts';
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

async function replayGrid(samples: Samples, execution: RebalanceExecution, capitals: readonly number[], lambdas: readonly number[]) {
  const portfolios: { name: string; assets: Asset[]; targets: Partial<Record<RebalanceSymbol, number>> }[] = [
    ...ASSETS.map(asset => ({ name: `${asset} 50 / USDT 50`, assets: [asset], targets: { USDT: 50, [asset]: 50 } })),
    { name: 'USDT 40 / WHSK 20 / WETH 20 / WBTC 20', assets: [...ASSETS], targets: { USDT: 40, WHSK: 20, WETH: 20, WBTC: 20 } },
  ];
  const rows: Row[] = [];
  for (const portfolio of portfolios) {
    const splitAtMs = splitTime(samples, portfolio.assets);
    for (const capitalUsdt of capitals) {
      const run = async (policy: string, strategy: RebalanceStrategy, lambda: number | null = null) => {
        const result = await replayRebalance(samples, { targets: portfolio.targets, capitalUsdt, strategy, execution, splitAtMs });
        rows.push({ portfolio: portfolio.name, capitalUsdt, policy, lambda, train: result.train, test: result.test });
      };
      if (execution !== 'agent') await run('daily', { kind: 'calendar', everyMs: REBALANCE_REPLAY_DEFAULTS.calendarMs });
      await run('fixed', { kind: 'fixed', bandPct: REBALANCE_REPLAY_DEFAULTS.fixedBandPct });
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
  return { execution, fixedTraining: fixed, candidates, selectedLambda: selected.lambda, trackingConstraintMet: eligible.length > 0,
    rows: rows.filter(row => row.policy !== 'adaptive' || row.lambda === selected.lambda), allRows: rows };
}

const fmt = (value: number | null, digits = 2) => value === null ? '' : value.toFixed(digits);

const TITLES: Record<RebalanceExecution, string> = {
  immediate: 'Legs fill at once, one clip per observation',
  smart: 'Legs run as smart orders',
  agent: 'Agent: drift-aware edge, one clip per observation',
};

function formatMarkdown(reports: Awaited<ReturnType<typeof replayGrid>>[], dataDir: string | undefined): string {
  const fixedName = `fixed ${REBALANCE_REPLAY_DEFAULTS.fixedBandPct}%`;
  const lines = ['# Rebalancing replay', '',
    `Data: ${dataDir ?? 'default research directory'}. Holdings are valued at the exchange reference. Cost is what the fills paid `
    + 'relative to that reference: pool fee, price impact and the pool gap. A negative cost is a gain. Deviation is the distance '
    + 'of an asset weight from its target in percentage points (pp). Every table reports the second half of each history.', ''];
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
      `Adaptive band: lambda ${report.selectedLambda}, chosen on the first half${report.trackingConstraintMet ? '' : ' (no candidate met the tracking constraint)'}.`, '',
      '| Portfolio | Capital | Policy | Cost USDT | Cost bps | Turnover USDT | Legs | Fills | Unfilled USDT | RMS deviation pp | Max deviation pp | Mean band pp |',
      '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of report.rows) {
      const period = row.test;
      lines.push(`| ${[row.portfolio, row.capitalUsdt, row.policy === 'fixed' ? fixedName : row.policy,
        fmt(period.costUsdt), fmt(period.costBps, 1), fmt(period.turnoverUsdt, 0), report.execution === 'agent' ? '' : period.legs, period.fills,
        report.execution === 'agent' ? '' : fmt(period.unfilledUsdt, 0),
        fmt(period.rmsDeviationPct), fmt(period.maxDeviationPct), fmt(period.meanBandPct)].join(' | ')} |`);
    }
    lines.push('', 'First-half averages across the portfolios, used to choose lambda:', '',
      '| Policy | Cost bps | RMS deviation pp |', '| --- | ---: | ---: |',
      `| ${fixedName} | ${fmt(report.fixedTraining.costBps, 1)} | ${fmt(report.fixedTraining.rmsDeviationPct)} |`,
      ...report.candidates.map(candidate => `| adaptive λ=${candidate.lambda} | ${fmt(candidate.costBps, 1)} | ${fmt(candidate.rmsDeviationPct)} |`), '');
  }
  return lines.join('\n');
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, execution: { type: 'string', default: 'all' },
      capital: { type: 'string' }, lambda: { type: 'string' }, json: { type: 'boolean', default: false }, help: { type: 'boolean', default: false } } });
    if (values.help) {
      console.log(USAGE);
    } else {
      if (!['immediate', 'smart', 'agent', 'all'].includes(values.execution)) throw new Error('--execution requires immediate, smart, agent or all');
      const modes: RebalanceExecution[] = values.execution === 'all' ? ['immediate', 'smart', 'agent'] : [values.execution as RebalanceExecution];
      const capitals = numbers(values.capital, REBALANCE_REPLAY_DEFAULTS.capitalsUsdt, '--capital');
      const lambdas = numbers(values.lambda, REBALANCE_REPLAY_DEFAULTS.lambdas, '--lambda');
      const { samples } = await loadRebalanceSamples(values['data-dir']);
      const reports = [];
      for (const mode of modes) reports.push(await replayGrid(samples, mode, capitals, lambdas));
      console.log(values.json ? JSON.stringify(reports, null, 2) : formatMarkdown(reports, values['data-dir']));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 1;
  }
}
