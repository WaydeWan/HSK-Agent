import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, decodeErrorResult, encodeFunctionData, erc20Abi,
  getAddress, http, isAddress, isAddressEqual, keccak256, parseEther, parseEventLogs, stringToHex, zeroAddress,
} from 'viem';
import type { Address, Hex, Transport } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { reliableReference } from '../api/reports.ts';
import { RpcClient } from '../chain/rpc.ts';
import { ASSETS, ENGINE_DIR, POOLS, RPC_CONFIG, USDT } from '../config.ts';
import type { Asset } from '../config.ts';
import { liveRpcSchema } from '../exec/preflight.ts';
import { createVaultBotAccount, publicSettings, redactError } from '../exec/security.ts';
import { createMonitor } from '../monitor.ts';
import { edgeBps, effectivePrice } from '../orders/amounts.ts';
import { DECISION_DEFAULTS } from '../orders/config.ts';
import { planVaultTrades, VAULT_AGENT_DEFAULTS, vaultReason } from './agent.ts';
import type { ClipDecision, MarketPoint, VaultAgentParams, VaultPlan, VaultPlanRow, VaultState } from './agent.ts';
import { rebalanceVaultAbi } from './vaultAbi.ts';

/**
 * The unattended operator of a RebalanceVault. Every tick it reads the vault, values it at the exchange
 * reference, and sends at most one clip per asset toward the owner's targets when the pool's price meets the
 * drift-aware edge. The decision is the one the historical replay measures (./agent.ts).
 *
 * It simulates by default. A transaction is signed only with --live, and on chain 177 only with
 * --confirm-mainnet. The key it signs with is the vault's bot key: the contract lets that key trade toward the
 * targets inside the owner's limits and nothing else, so a wrong decision here costs at most a bad price inside
 * those limits. Each trade carries the hash of the decision record this process writes to its log.
 */

const DAY_SECONDS = 86_400n;
const MAX_GAS = 1_500_000n;
const DEFAULT_VAULT_LOG_DIR = join(ENGINE_DIR, 'data', 'rebalance');

export type VaultEvidence = 'mainnet' | 'testnet' | 'anvil fork';
export type MarketView = Readonly<Partial<Record<Asset, MarketPoint>>>;

export interface VaultSnapshot extends VaultState {
  readonly address: Address;
  readonly blockNumber: bigint;
  readonly blockTimestamp: bigint;
  readonly owner: Address;
  readonly bot: Address;
}

type VaultClient = ReturnType<typeof createVaultClient>;

function createVaultClient(rpcUrl: string, transport?: Transport) {
  return createPublicClient({
    transport: transport ?? http(rpcUrl, { retryCount: 0, timeout: 10_000, fetchOptions: { redirect: 'error' } }),
    cacheTime: 0, pollingInterval: 1000, rpcSchema: liveRpcSchema,
  });
}

/** Reads the whole vault at one block and checks that it trades the markets this engine knows. No writes. */
export async function readVault(client: VaultClient, vaultAddress: Address): Promise<VaultSnapshot> {
  const block = await client.getBlock({ blockTag: 'latest' });
  const at = { address: vaultAddress, abi: rebalanceVaultAbi, blockNumber: block.number } as const;
  const code = await client.getCode({ address: vaultAddress, blockNumber: block.number });
  if (!code || code === '0x') throw new Error(`No contract at ${vaultAddress}`);
  const [owner, bot, paused, quote, currentDay, usedToday, count, limits, portfolio] = await Promise.all([
    client.readContract({ ...at, functionName: 'owner' }),
    client.readContract({ ...at, functionName: 'bot' }),
    client.readContract({ ...at, functionName: 'paused' }),
    client.readContract({ ...at, functionName: 'quote' }),
    client.readContract({ ...at, functionName: 'currentDay' }),
    client.readContract({ ...at, functionName: 'usedToday' }),
    client.readContract({ ...at, functionName: 'assetCount' }),
    client.readContract({ ...at, functionName: 'limits' }),
    client.readContract({ ...at, functionName: 'portfolio' }),
  ]);
  if (!isAddressEqual(quote, USDT.address as Address)) throw new Error('The vault is not quoted in the configured USDT');
  const [totalQuoteRaw, quoteBalanceRaw, , weightsPpm] = portfolio;
  const assets = await Promise.all(Array.from({ length: Number(count) }, async (_, index) => {
    const config = await client.readContract({ ...at, functionName: 'assets', args: [BigInt(index)] });
    const asset = ASSETS.find(symbol => isAddressEqual(POOLS[symbol].address as Address, config.pool));
    if (!asset || !config.tokenIsToken0 || !isAddressEqual(POOLS[asset].token0.address as Address, config.token)
      || config.tokenDecimals !== POOLS[asset].token0.decimals) {
      throw new Error(`Vault asset ${index} does not match a market this engine knows`);
    }
    const [balanceRaw, twapSqrtPriceX96] = await Promise.all([
      client.readContract({ address: config.token, abi: erc20Abi, functionName: 'balanceOf', args: [vaultAddress], blockNumber: block.number }),
      client.readContract({ ...at, functionName: 'twapSqrtPrice', args: [BigInt(index)] }),
    ]);
    return { index, asset, targetBps: config.targetBps, balanceRaw, twapSqrtPriceX96, weightPpm: Number(weightsPpm[index]) };
  }));
  const [twapWindow, minDriftBps, crossTolBps, keeperBandBps, maxSlippageBps, maxImpactTicks, maxOracleDevBps,
    maxOracleAge, maxTradeQuote, dailyQuoteLimit] = limits;
  return {
    address: vaultAddress, blockNumber: block.number, blockTimestamp: block.timestamp, owner, bot, paused,
    quoteBalanceRaw, totalQuoteRaw, assets,
    limits: { twapWindow, minDriftBps, crossTolBps, keeperBandBps, maxSlippageBps, maxImpactTicks, maxOracleDevBps,
      maxOracleAge, maxTradeQuote, dailyQuoteLimit },
    // The contract resets its daily counter lazily, on the first trade of a new UTC day.
    usedTodayRaw: currentDay === block.timestamp / DAY_SECONDS ? usedToday : 0n,
  };
}

/** The name of the vault error behind a failed call or simulation, or null when it is not one of the vault's. */
export function vaultRevertName(error: unknown): string | null {
  if (!(error instanceof BaseError)) return null;
  const reverted = error.walk(cause => cause instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName) return reverted.data.errorName;
  // Some nodes attach the revert data to a generic JSON-RPC error.
  const raw = error.walk(cause => typeof cause === 'object' && cause !== null && 'data' in cause
    && typeof cause.data === 'string' && /^0x[0-9a-f]{8,}$/i.test(cause.data));
  if (raw && 'data' in raw) {
    try {
      return decodeErrorResult({ abi: rebalanceVaultAbi, data: raw.data as Hex }).errorName;
    } catch { /* Not one of the vault's errors. */ }
  }
  return null;
}

export type VaultTradeOutcome =
  /** Dry run: the vault would accept the trade and return this output. Nothing was sent. */
  | { outcome: 'simulated'; simulatedOutRaw: string }
  /** The vault's own rules reject the trade right now. Nothing was sent and no gas was spent. */
  | { outcome: 'refused'; error: string }
  | { outcome: 'skipped'; error: string }
  | { outcome: 'filled'; txHash: Hex; block: string; gasUsed: string; feeWei: string; amountInRaw: string;
      amountOutRaw: string; weightBeforePpm: string; weightAfterPpm: string; edgeBps: number | null }
  | { outcome: 'failed'; error: string; txHash?: Hex; uncertain?: boolean };

export type VaultLogRecord = {
  timestamp: string; vault: Address; chainId: number; evidence: VaultEvidence; mode: 'dry-run' | 'live'; block: string;
} & ({ type: 'plan'; totalValueUsdt: number | null; bandPct: number; rows: ReturnType<typeof planRowRecord>[] }
  | ({ type: 'trade'; asset: Asset; side: 'buy' | 'sell'; reason: string; reasonHash: Hex } & VaultTradeOutcome));

function planRowRecord(row: VaultPlanRow) {
  const { decision } = row;
  return { asset: row.asset, targetPct: row.targetPct, currentPct: row.currentPct, chainPct: row.chainPct,
    refMid: row.refMid, poolMid: row.poolMid, action: row.action, reason: row.reason,
    ...(decision ? { side: decision.side, requiredEdgeBps: decision.requiredEdgeBps, expectedEdgeBps: decision.expectedEdgeBps,
      clipUsdt: decision.clipUsdt, boundBy: decision.boundBy } : {}) };
}

export interface VaultAgentOptions {
  rpcUrl: string;
  vaultAddress: string;
  live?: boolean;
  confirmMainnet?: boolean;
  params?: VaultAgentParams;
  botKeySource?: () => PrivateKeyAccount;
  log?: (record: VaultLogRecord) => void | Promise<void>;
  transport?: Transport;
  now?: () => number;
  receiptTimeoutMs?: number;
}

export async function createVaultAgent(options: VaultAgentOptions) {
  const { rpcUrl, live = false, confirmMainnet = false, params = VAULT_AGENT_DEFAULTS, log = () => {}, now = Date.now,
    receiptTimeoutMs = 60_000 } = options;
  if (!isAddress(options.vaultAddress) || isAddressEqual(options.vaultAddress, zeroAddress)) {
    throw new Error('A valid nonzero vault address is required (--vault or REBALANCE_VAULT_ADDRESS)');
  }
  const vault = getAddress(options.vaultAddress);
  const client = createVaultClient(rpcUrl, options.transport);
  const chainId = await client.getChainId();
  if (chainId !== 133 && chainId !== 177) throw new Error(`Unsupported chain ID ${chainId}; expected HSK 133 or 177`);
  let local = false;
  try {
    local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(rpcUrl).hostname.toLowerCase());
  } catch { /* A custom transport needs no URL. */ }
  const anvil = chainId === 177 && local && /^anvil\b/i.test(await client.request({ method: 'web3_clientVersion' }));
  const evidence: VaultEvidence = anvil ? 'anvil fork' : chainId === 177 ? 'mainnet' : 'testnet';
  const mode = live ? 'live' as const : 'dry-run' as const;
  const first = await readVault(client, vault);

  let account: PrivateKeyAccount | undefined;
  if (live) {
    if (chainId === 177 && !confirmMainnet) throw new Error('Chain 177 live mode requires --confirm-mainnet (including Anvil forks)');
    try {
      account = (options.botKeySource ?? createVaultBotAccount)();
    } catch (error) {
      throw new Error(redactError(error));
    }
    if (!isAddressEqual(account.address, first.bot)) throw new Error('The signer is not the vault bot');
    if (isAddressEqual(first.bot, first.owner)) throw new Error('The vault bot and owner must be different keys');
    const [latest, pending] = await Promise.all((['latest', 'pending'] as const).map(blockTag =>
      client.getTransactionCount({ address: account!.address, blockTag })));
    if (latest !== pending) throw new Error('The bot has a pending transaction; reconcile it before startup');
  }
  let failures = 0;
  let blocked = false;

  function header(block: bigint) {
    return { timestamp: new Date(now()).toISOString(), vault, chainId, evidence, mode, block: block.toString() };
  }

  async function send(state: VaultSnapshot, row: VaultPlanRow & { decision: ClipDecision; minOutRaw: bigint },
    reasonHash: Hex): Promise<VaultTradeOutcome> {
    const { decision } = row;
    const wallClock = BigInt(Math.floor(now() / 1000));
    const deadline = (wallClock > state.blockTimestamp ? wallClock : state.blockTimestamp) + 120n;
    const call = { address: vault, abi: rebalanceVaultAbi, functionName: 'rebalance', account: state.bot,
      args: [BigInt(row.index), decision.side === 'buy', decision.amountInRaw, row.minOutRaw, deadline, reasonHash] } as const;
    let simulatedOutRaw: bigint;
    try {
      simulatedOutRaw = (await client.simulateContract({ ...call, blockTag: 'latest' })).result;
    } catch (error) {
      const name = vaultRevertName(error);
      if (name) return { outcome: 'refused', error: name };
      throw error;
    }
    if (!account) return { outcome: 'simulated', simulatedOutRaw: simulatedOutRaw.toString() };
    if (!isAddressEqual(account.address, state.bot)) {
      // The owner replaced the bot. A transaction from this key would be mined and revert.
      blocked = true;
      return { outcome: 'failed', error: 'SIGNER_IS_NO_LONGER_THE_VAULT_BOT' };
    }

    if (await client.getChainId() !== chainId) {
      blocked = true;
      return { outcome: 'failed', error: 'RPC_CHAIN_CHANGED' };
    }
    const [estimate, gasPrice, gasBalance, nonce, pendingNonce] = await Promise.all([
      client.estimateContractGas({ ...call, blockTag: 'latest' }), client.getGasPrice(),
      client.getBalance({ address: account.address, blockTag: 'latest' }),
      client.getTransactionCount({ address: account.address, blockTag: 'latest' }),
      client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    ]);
    if (nonce !== pendingNonce) return { outcome: 'skipped', error: 'BOT_TRANSACTION_PENDING' };
    if (estimate <= 0n || estimate > MAX_GAS) return { outcome: 'skipped', error: 'GAS_ESTIMATE_OUT_OF_RANGE' };
    const buffered = (estimate * 13n + 9n) / 10n;
    const gas = buffered > MAX_GAS ? MAX_GAS : buffered;
    if (gasBalance < gas * gasPrice || gasBalance < parseEther(String(DECISION_DEFAULTS.minOperatorGasHsk))) {
      return { outcome: 'skipped', error: 'INSUFFICIENT_BOT_GAS' };
    }
    const serializedTransaction = await account.signTransaction({ type: 'legacy', chainId, to: vault, nonce, gas,
      gasPrice, value: 0n, data: encodeFunctionData(call) });
    const txHash = keccak256(serializedTransaction);
    // The node might accept a broadcast even if its response is lost, so a transaction is never sent twice.
    try {
      const reported = await client.sendRawTransaction({ serializedTransaction });
      if (reported.toLowerCase() !== txHash) throw new Error('BROADCAST_HASH_MISMATCH');
      const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: receiptTimeoutMs,
        checkReplacement: false, retryCount: 0 });
      const fields = { txHash, block: receipt.blockNumber.toString(), gasUsed: receipt.gasUsed.toString(),
        feeWei: (receipt.gasUsed * receipt.effectiveGasPrice).toString() };
      if (receipt.status !== 'success') return { outcome: 'failed', error: 'TRANSACTION_REVERTED', txHash };
      const events = parseEventLogs({ abi: rebalanceVaultAbi, eventName: 'Rebalanced', strict: true,
        logs: receipt.logs.filter(entry => isAddressEqual(entry.address, vault)) });
      const event = events[0]?.args;
      if (events.length !== 1 || !event || event.reasonHash.toLowerCase() !== reasonHash.toLowerCase()
        || event.assetIndex !== BigInt(row.index) || event.buyAsset !== (decision.side === 'buy')) {
        throw new Error('REBALANCED_EVENT_MISMATCH');
      }
      return { outcome: 'filled', ...fields, amountInRaw: event.amountIn.toString(), amountOutRaw: event.amountOut.toString(),
        weightBeforePpm: event.weightBeforePpm.toString(), weightAfterPpm: event.weightAfterPpm.toString(),
        edgeBps: edgeBps(decision.side, effectivePrice(row.asset, decision.side, event.amountIn, event.amountOut), row.refMid) };
    } catch (error) {
      blocked = true;
      return { outcome: 'failed', error: redactError(error), txHash, uncertain: true };
    }
  }

  /** One pass: plan, then try each planned trade once, reading the vault again after every attempt. */
  async function tick(market: MarketView) {
    if (blocked) throw new Error('The vault operator has stopped after failed sends; check the last transaction before restarting');
    const attempted = new Set<number>();
    const trades: Extract<VaultLogRecord, { type: 'trade' }>[] = [];
    let plan: VaultPlan | undefined;
    for (;;) {
      const state = await readVault(client, vault);
      const current = planVaultTrades(state, market, params);
      if (!plan) {
        plan = current;
        await log({ ...header(state.blockNumber), type: 'plan', totalValueUsdt: plan.totalValueUsdt, bandPct: plan.bandPct,
          rows: plan.rows.map(planRowRecord) });
      }
      const row = current.rows.find(candidate => candidate.action === 'trade' && !attempted.has(candidate.index));
      if (!row?.decision || row.minOutRaw === undefined || current.totalValueUsdt === null || blocked) break;
      attempted.add(row.index);
      const reason = vaultReason({ vault, chainId, block: state.blockNumber, timestampMs: now(), bandPct: current.bandPct,
        totalValueUsdt: current.totalValueUsdt, row: { ...row, decision: row.decision, minOutRaw: row.minOutRaw } });
      const reasonHash = keccak256(stringToHex(reason));
      const outcome = await send(state, { ...row, decision: row.decision, minOutRaw: row.minOutRaw }, reasonHash)
        .catch((error: unknown): VaultTradeOutcome => ({ outcome: 'failed', error: redactError(error) }));
      if (outcome.outcome === 'filled') failures = 0;
      else if (outcome.outcome === 'failed' && ++failures >= 3) blocked = true;
      const record = { ...header(state.blockNumber), type: 'trade' as const, asset: row.asset, side: row.decision.side,
        reason, reasonHash, ...outcome };
      trades.push(record);
      await log(record);
    }
    return { plan: plan!, trades, blocked };
  }

  return { vault, chainId, evidence, mode, signer: account?.address ?? null, startup: first, client, tick,
    get blocked() { return blocked; } };
}

export type VaultAgent = Awaited<ReturnType<typeof createVaultAgent>>;

/**
 * Checks published decision records against the chain: for every logged fill, the hash of the logged reason must
 * equal the reasonHash in that transaction's Rebalanced event. Anyone with the log and an RPC can run it.
 */
export async function verifyVaultLog(client: VaultClient, vault: Address, records: readonly VaultLogRecord[]) {
  const fills = records.filter((record): record is Extract<VaultLogRecord, { type: 'trade'; outcome: 'filled' }> =>
    record.type === 'trade' && record.outcome === 'filled' && isAddressEqual(record.vault, vault));
  return Promise.all(fills.map(async record => {
    const receipt = await client.getTransactionReceipt({ hash: record.txHash });
    const events = parseEventLogs({ abi: rebalanceVaultAbi, eventName: 'Rebalanced', strict: true,
      logs: receipt.logs.filter(entry => isAddressEqual(entry.address, vault)) });
    const onChain = events[0]?.args.reasonHash ?? null;
    const recomputed = keccak256(stringToHex(record.reason));
    return { txHash: record.txHash, asset: record.asset, side: record.side, onChain, recomputed,
      matches: events.length === 1 && onChain?.toLowerCase() === recomputed.toLowerCase() };
  }));
}

export async function readVaultLog(dir: string): Promise<VaultLogRecord[]> {
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter(name => name.endsWith('.jsonl')).sort();
  const records: VaultLogRecord[] = [];
  for (const name of names) {
    for (const line of (await fs.readFile(join(dir, name), 'utf8')).split('\n')) {
      if (line.trim()) records.push(JSON.parse(line) as VaultLogRecord);
    }
  }
  return records;
}

export function createVaultLogger(dir: string) {
  return async (record: VaultLogRecord) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.appendFile(join(dir, record.timestamp.slice(0, 10) + '.jsonl'), JSON.stringify(record) + '\n', 'utf8');
  };
}

export function parseVaultArgs(args: readonly string[]) {
  const parsed = { vault: undefined as string | undefined, rpcUrl: undefined as string | undefined, live: false,
    confirmMainnet: false, once: false, verify: false, intervalMs: 60_000, logDir: DEFAULT_VAULT_LOG_DIR,
    bandPct: VAULT_AGENT_DEFAULTS.bandPct, clipMaxUsdt: VAULT_AGENT_DEFAULTS.clipMaxUsdt,
    reference: {} as Partial<Record<Asset, number>> };
  const seen = new Set<string>();
  const value = (index: number) => {
    if (!args[index] || args[index].startsWith('--')) throw new Error(`Missing value for ${args[index - 1]}`);
    return args[index];
  };
  const positive = (text: string, name: string, max: number) => {
    const number = Number(text);
    if (!/^\d+(?:\.\d+)?$/.test(text) || !(number > 0) || number > max) throw new Error(`${name} requires a number above 0 and up to ${max}`);
    return number;
  };
  for (let i = 0; i < args.length; i++) {
    if (seen.has(args[i])) throw new Error('Repeated vault operator option');
    seen.add(args[i]);
    switch (args[i]) {
      case '--vault': parsed.vault = value(++i); break;
      case '--rpc': parsed.rpcUrl = value(++i); break;
      case '--live': parsed.live = true; break;
      case '--confirm-mainnet': parsed.confirmMainnet = true; break;
      case '--once': parsed.once = true; break;
      case '--verify': parsed.verify = true; break;
      case '--interval': parsed.intervalMs = Math.round(positive(value(++i), '--interval', 86_400) * 1000); break;
      case '--log-dir': parsed.logDir = resolve(value(++i)); break;
      case '--band-pct': parsed.bandPct = positive(value(++i), '--band-pct', 50); break;
      case '--clip-usdt': parsed.clipMaxUsdt = positive(value(++i), '--clip-usdt', 100_000); break;
      case '--reference':
        for (const pair of value(++i).split(',')) {
          const [symbol, price] = pair.split('=');
          if (!ASSETS.includes(symbol as Asset)) throw new Error('--reference expects pairs such as WHSK=0.31,WETH=1700');
          parsed.reference[symbol as Asset] = positive(price ?? '', '--reference', 1e9);
        }
        break;
      default: throw new Error('Unknown vault operator option');
    }
  }
  if (parsed.confirmMainnet && !parsed.live) throw new Error('--confirm-mainnet requires --live');
  if (parsed.verify && (parsed.live || parsed.once)) throw new Error('--verify only reads; it takes no --live or --once');
  return parsed;
}

function formatRow(row: ReturnType<typeof planRowRecord>) {
  return `  ${row.action === 'trade' ? '→' : '·'} ${row.reason}`;
}

async function main() {
  const args = parseVaultArgs(process.argv.slice(2));
  const settings = publicSettings();
  const rpcUrl = args.rpcUrl ?? settings.rpcUrl;
  const vaultAddress = args.vault ?? process.env.REBALANCE_VAULT_ADDRESS?.trim() ?? '';
  const logger = createVaultLogger(args.logDir);
  const agent = await createVaultAgent({
    rpcUrl, vaultAddress, live: args.live, confirmMainnet: args.confirmMainnet,
    params: { ...VAULT_AGENT_DEFAULTS, bandPct: args.bandPct, clipMaxUsdt: args.clipMaxUsdt,
      minClipUsdt: Math.min(VAULT_AGENT_DEFAULTS.minClipUsdt, args.clipMaxUsdt) },
    log: async record => {
      await logger(record);
      if (record.type === 'plan') {
        console.log(`[${record.timestamp}] block ${record.block}, vault worth ${record.totalValueUsdt?.toFixed(2) ?? '?'} USDT`);
        for (const line of new Set(record.rows.map(formatRow))) console.log(line);
      } else {
        const { timestamp: _t, vault: _v, chainId: _c, evidence: _e, mode: _m, block: _b, type: _y, reason: _r, ...shown } = record;
        console.log(`    ${JSON.stringify(shown)}`);
      }
    },
  });
  if (args.verify) {
    const rows = await verifyVaultLog(agent.client, agent.vault, await readVaultLog(args.logDir));
    for (const row of rows) console.log(`${row.matches ? 'match   ' : 'MISMATCH'} ${row.txHash} ${row.side} ${row.asset}`);
    console.log(`${rows.filter(row => row.matches).length} of ${rows.length} logged fills match their on-chain reason hash.`);
    if (rows.some(row => !row.matches)) process.exitCode = 1;
    return;
  }
  const fixed = Object.keys(args.reference).length > 0;
  // Fixed reference prices are for fork rehearsals. A key never signs against them on a real chain.
  if (fixed && args.live && agent.evidence !== 'anvil fork') throw new Error('--reference cannot be combined with --live outside a local Anvil fork');
  console.log(`RebalanceVault ${agent.vault} on chain ${agent.chainId} (${agent.evidence}), ${agent.mode}`
    + `${agent.signer ? `, signing as ${agent.signer}` : ', nothing will be sent'}; log: ${args.logDir}`);
  const monitor = createMonitor({ rpc: new RpcClient({ url: rpcUrl }), orderSizesUsdt: [] });
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  while (!controller.signal.aborted) {
    const started = Date.now();
    try {
      const records = await monitor.collect(controller.signal);
      const market = Object.fromEntries(records.map(record => [record.asset, {
        refMid: args.reference[record.asset] ?? (fixed ? null : reliableReference(record)),
        sqrtPriceX96: record.sqrtPriceX96 === null ? null : BigInt(record.sqrtPriceX96),
        liquidity: record.liquidity === null ? null : BigInt(record.liquidity),
      }])) as MarketView;
      const { blocked } = await agent.tick(market);
      if (blocked) throw new Error('Stopped after failed sends');
    } catch (error) {
      console.error(redactError(error));
      if (agent.blocked || args.once) {
        process.exitCode = 1;
        break;
      }
    }
    if (args.once) break;
    await delay(Math.max(0, args.intervalMs - (Date.now() - started)), undefined, { signal: controller.signal }).catch(() => {});
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(redactError(error));
    process.exitCode = 1;
  });
}
