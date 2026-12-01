// Rehearses the RebalanceVault and its unattended operator on a NEW local Anvil fork of HSK mainnet.
// Every write goes to 127.0.0.1. Nothing is sent to a real chain and no real key is read.
//
//   node scripts/vault-fork-rehearsal.ts [--port 8546] [--upstream https://mainnet.hsk.xyz] [--out <dir>] [--keep-running]
//
// Needs anvil (ANVIL_BIN, the Foundry bin folder or PATH) and a built contracts/out (run `forge build` first).
// The pool state is the real mainnet state at the fork block. The exchange reference is set by this script,
// relative to the pool price, so that each phase shows one rule. Evidence type: anvil fork.
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestClient, createWalletClient, encodeFunctionData, erc20Abi, http, parseEther, publicActions } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { readPools } from '../src/chain/pools.ts';
import { RpcClient } from '../src/chain/rpc.ts';
import { ENGINE_DIR, POOLS, USDT } from '../src/config.ts';
import type { Asset } from '../src/config.ts';
import { createVaultAgent, createVaultLogger, readVault, readVaultLog, vaultRevertName, verifyVaultLog } from '../src/rebalance/vault.ts';
import type { MarketView } from '../src/rebalance/vault.ts';
import { rebalanceVaultAbi } from '../src/rebalance/vaultAbi.ts';

const VAULT_ASSETS = ['WHSK', 'WETH'] as const satisfies readonly Asset[];
// The same limits as contracts/script/DeployRebalanceVault.s.sol.
const LIMITS = { twapWindow: 1_800, minDriftBps: 50, crossTolBps: 25, keeperBandBps: 1_000, maxSlippageBps: 150,
  maxImpactTicks: 150, maxOracleDevBps: 0, maxOracleAge: 86_400, maxTradeQuote: 100_000_000n, dailyQuoteLimit: 1_000_000_000n };
const TARGET_BPS = 2_000;
const ZERO = '0x0000000000000000000000000000000000000000' as const;

function option(name: string, fallback: string) {
  const index = process.argv.indexOf(name);
  return index > 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Rehearsal check failed: ${message}`);
}

function findAnvil() {
  const name = process.platform === 'win32' ? 'anvil.exe' : 'anvil';
  const local = join(homedir(), '.foundry', 'bin', name);
  return process.env.ANVIL_BIN ?? (existsSync(local) ? local : name);
}

async function requireFreePort(port: number) {
  await new Promise<void>((resolveFree, reject) => {
    const probe = createServer().once('error', () => reject(new Error(`Local port ${port} is busy`)))
      .once('listening', () => probe.close(() => resolveFree())).listen(port, '127.0.0.1');
  });
}

async function main() {
  const port = Number(option('--port', '8546'));
  const upstream = option('--upstream', 'https://mainnet.hsk.xyz');
  const out = option('--out', await fs.mkdtemp(join(tmpdir(), 'hsk-vault-fork-')));
  const rpcUrl = `http://127.0.0.1:${port}`;
  const artifactPath = join(ENGINE_DIR, '..', 'contracts', 'out', 'RebalanceVault.sol', 'RebalanceVault.json');
  check(existsSync(artifactPath), 'contracts/out is missing; run `forge build` in contracts/ first');
  const artifact = JSON.parse(await fs.readFile(artifactPath, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  await requireFreePort(port);
  await fs.mkdir(out, { recursive: true });

  const anvil = spawn(findAnvil(), ['--fork-url', upstream, '--host', '127.0.0.1', '--port', String(port), '--chain-id', '177', '--silent'],
    { stdio: 'ignore' });
  const stop = () => { anvil.kill(); };
  process.once('exit', stop);
  try {
    const test = createTestClient({ mode: 'anvil', transport: http(rpcUrl, { timeout: 30_000 }) }).extend(publicActions);
    for (let attempt = 0; ; attempt++) {
      if (anvil.exitCode !== null) throw new Error('anvil exited before it was ready');
      if (await test.getChainId().then(id => id === 177, () => false)) break;
      if (attempt > 120) throw new Error('Timed out waiting for the local fork');
      await delay(500);
    }
    check(/^anvil\b/i.test(await test.request({ method: 'web3_clientVersion' } as never)), 'the local node is not Anvil');
    const forkBlock = await test.getBlockNumber();

    // Fresh keys that exist only for this run.
    const bot = privateKeyToAccount(generatePrivateKey());
    const owner = privateKeyToAccount(generatePrivateKey());
    const stranger = privateKeyToAccount(generatePrivateKey());
    for (const account of [bot, owner, stranger]) await test.setBalance({ address: account.address, value: parseEther('10') });
    const wallet = (account: typeof bot) => createWalletClient({ account, transport: http(rpcUrl, { timeout: 30_000 }) });

    // 1. The bot key deploys and receives no owner right, as in the deployment script.
    const deployHash = await wallet(bot).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, chain: null,
      args: [owner.address, bot.address, USDT.address, LIMITS,
        VAULT_ASSETS.map(asset => ({ token: POOLS[asset].token0.address, pool: POOLS[asset].address, oracle: ZERO, targetBps: TARGET_BPS }))] });
    const deployed = await test.waitForTransactionReceipt({ hash: deployHash });
    check(deployed.status === 'success' && deployed.contractAddress, 'the vault deployment failed');
    const vault = deployed.contractAddress as Address;

    // 2. Fund the vault with USDT taken from a pool the vault does not trade. This works only on a local fork.
    const donor = POOLS.WBTC.address as Address;
    async function deposit(usdt: bigint) {
      await test.setBalance({ address: donor, value: parseEther('1') });
      await test.impersonateAccount({ address: donor });
      const hash = await test.request({ method: 'eth_sendTransaction', params: [{ from: donor, to: USDT.address as Address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [vault, usdt] }) }] } as never) as Hex;
      check((await test.waitForTransactionReceipt({ hash })).status === 'success', 'the USDT deposit failed');
      await test.stopImpersonatingAccount({ address: donor });
    }
    await deposit(2_000_000_000n);

    const rpc = new RpcClient({ url: rpcUrl, timeoutMs: 30_000 });
    /** The pool state now, with an exchange reference set at the given distance from the pool price. */
    async function market(referenceVsPoolBps: number): Promise<MarketView> {
      const pools = await readPools(rpc, await rpc.getBlockNumber(), []);
      return Object.fromEntries(pools.map(pool => [pool.asset, { sqrtPriceX96: pool.sqrtPriceX96, liquidity: pool.liquidity,
        refMid: pool.poolMid === null ? null : pool.poolMid * (1 + referenceVsPoolBps / 10_000) }])) as MarketView;
    }

    const logDir = join(out, 'log');
    const agent = await createVaultAgent({ rpcUrl, vaultAddress: vault, live: true, confirmMainnet: true,
      botKeySource: () => bot, log: createVaultLogger(logDir) });
    check(agent.evidence === 'anvil fork', 'the operator did not recognise the fork');
    const weights = async () => Object.fromEntries((await readVault(agent.client, vault)).assets.map(row => [row.asset, row.weightPpm / 10_000]));
    const phases: Record<string, unknown>[] = [];
    async function advance(seconds: number) {
      await test.increaseTime({ seconds });
      await test.mine({ blocks: 1 });
    }

    // A. All USDT, 20 pp under each target, with the exchange price equal to the pool price: this far from the
    // target the agent accepts the pool fee and buys one clip per asset per tick.
    // A fork has no other traders, so a burst of clips moves a thin pool away from its own 30-minute average.
    // The vault refuses the clip that would fill more than its slippage limit below that average.
    const filledIn = (trades: Awaited<ReturnType<typeof agent.tick>>['trades']) => trades.filter(trade => trade.outcome === 'filled').length;
    let fills = 0;
    let burstRefusal: string | undefined;
    for (let tick = 0; tick < 4 && !burstRefusal; tick++) {
      const { trades } = await agent.tick(await market(0));
      check(trades.length > 0 && trades.every(trade => trade.side === 'buy' && trade.outcome !== 'failed'), 'a far-from-target buy failed');
      fills += filledIn(trades);
      burstRefusal = trades.flatMap(trade => trade.outcome === 'refused' ? [`${trade.asset}: ${trade.error}`] : [])[0];
    }
    check(burstRefusal?.endsWith('SlippageVsTwap'), `expected the vault to stop the burst at its average-price floor, saw ${burstRefusal}`);
    phases.push({ phase: 'A1: far from target, clips seconds apart', fills, vaultRefused: burstRefusal, weightsPct: await weights() });
    // With ticks 30 minutes apart the average follows the pool and the remaining clips fill.
    for (let tick = 0; tick < 8; tick++) {
      await advance(1_800);
      const { trades } = await agent.tick(await market(0));
      check(trades.every(trade => trade.outcome === 'filled' && trade.side === 'buy'), 'a spaced buy did not fill');
      fills += trades.length;
      if (trades.length === 0) break;
    }
    const afterA = await weights();
    check(VAULT_ASSETS.every(asset => Math.abs(afterA[asset] - 20) < 0.5), 'the vault did not reach its targets');
    phases.push({ phase: 'A2: far from target, ticks 30 minutes apart', fillsSoFar: fills, weightsPct: afterA });

    // B. A deposit leaves both assets 1.8 pp under target, inside the 2 pp band. At the exchange price the pool
    // charges its fee, which is more than the agent accepts this close to the target, so it waits.
    await deposit(200_000_000n);
    await advance(1_800);
    const waiting = await agent.tick(await market(0));
    check(waiting.trades.length === 0 && waiting.plan.rows.every(row => row.decision?.wait === 'price'), 'the agent did not wait for a price');
    phases.push({ phase: 'B: inside the band, pool at the exchange price', fills: 0, reasons: waiting.plan.rows.map(row => row.reason) });

    // What the keys cannot do, checked against the contract itself at this drift.
    const state = await readVault(agent.client, vault);
    const weth = state.assets.find(row => row.asset === 'WETH')!;
    const deadline = state.blockTimestamp + 600n;
    const refusals: Record<string, string> = {};
    async function refused(label: string, expected: string, call: () => Promise<unknown>) {
      const name = await call().then(() => 'accepted', error => vaultRevertName(error) ?? String(error));
      check(name === expected, `${label}: expected ${expected}, saw ${name}`);
      refusals[label] = name;
    }
    const vaultCall = { address: vault, abi: rebalanceVaultAbi } as const;
    await refused('bot sells an asset that is under its target', 'NotTowardTarget', () => agent.client.simulateContract({ ...vaultCall,
      functionName: 'rebalance', account: bot.address, args: [BigInt(weth.index), false, weth.balanceRaw / 20n, 0n, deadline, `0x${'00'.repeat(32)}`] }));
    await refused('bot withdraws', 'NotOwner', () => agent.client.simulateContract({ ...vaultCall, functionName: 'withdraw',
      account: bot.address, args: [USDT.address as Address, 1n] }));
    await refused('stranger trades', 'NotBot', () => agent.client.simulateContract({ ...vaultCall, functionName: 'rebalance',
      account: stranger.address, args: [BigInt(weth.index), true, 20_000_000n, 0n, deadline, `0x${'00'.repeat(32)}`] }));
    await refused('stranger rebalances inside the keeper band', 'DriftTooSmall', () => agent.client.simulateContract({ ...vaultCall,
      functionName: 'keeperRebalance', account: stranger.address, args: [BigInt(weth.index)] }));
    phases.push({ phase: 'What the keys cannot do', refusals });

    // C. The exchange price is now 0.6% above the pool: buying on the pool is cheap, so the same drift trades.
    const cheap = await agent.tick(await market(60));
    check(cheap.trades.length === 2 && cheap.trades.every(trade => trade.outcome === 'filled' && (trade.edgeBps ?? -1) > 0),
      'the agent did not take the favourable price');
    phases.push({ phase: 'C: inside the band, pool 0.6% below the exchange price', fills: cheap.trades.length,
      edgesBps: cheap.trades.map(trade => trade.outcome === 'filled' ? trade.edgeBps : null), weightsPct: await weights() });

    // D. Every fill's on-chain reason hash matches the decision record in the log.
    const records = await readVaultLog(logDir);
    const verified = await verifyVaultLog(agent.client, vault, records);
    check(verified.length === fills + cheap.trades.length && verified.every(row => row.matches), 'a logged reason does not match its on-chain hash');
    const filled = records.flatMap(record => record.type === 'trade' && record.outcome === 'filled' ? [record] : []);
    const end = await readVault(agent.client, vault);
    const summary = {
      evidence: 'anvil fork', upstream, forkBlock: forkBlock.toString(), vault, bot: bot.address, owner: owner.address,
      phases, fills: filled.length, reasonHashesVerified: verified.length,
      usdtSpent: filled.reduce((sum, record) => sum + Number(record.amountInRaw), 0) / 10 ** USDT.decimals,
      meanEdgeBps: filled.reduce((sum, record) => sum + (record.edgeBps ?? 0), 0) / filled.length,
      meanGasUsed: Math.round(filled.reduce((sum, record) => sum + Number(record.gasUsed), 0) / filled.length),
      usedTodayUsdt: Number(end.usedTodayRaw) / 10 ** USDT.decimals, finalWeightsPct: await weights(), logDir,
    };
    await fs.writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(summary, null, 2));
    console.log(`Rehearsal passed. Files: ${out}`);
    if (process.argv.includes('--keep-running')) {
      // Leaves the fork up so the operator command can be tried against the vault by hand.
      console.log(`The fork stays up. Try: node src/rebalance/vault.ts --rpc ${rpcUrl} --vault ${vault} --once\nCtrl+C stops it.`);
      await new Promise(resolveStop => process.once('SIGINT', resolveStop));
    }
  } finally {
    stop();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
