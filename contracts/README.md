# AgentExecutor

AgentExecutor holds trading tokens on HSK Chain. The owner funds it with direct ERC-20 transfers and controls the pool allowlist, limits, price guards, and withdrawals. The operator can execute swaps and pause trading. Ownership passes in two transactions, and the owner and operator must be distinct addresses. The contract has no upgrade mechanism, token approvals, arbitrary call entry point, or native HSK deposit function.

Each swap checks the deadline, input cap, and daily limits. Both the requested input and the actual output must be positive. The callback pays only the expected input token to the active pool, up to the requested amount. A swap reverts atomically if the output is too small or a price guard fails. The daily limits count successful swaps and the USDT leg in six-decimal units, using days defined by `block.timestamp / 1 days`. Buys are charged at the requested USDT input and sells at their USDT output. An exact-input swap can fill partially at the pool price limit. The execution price uses the amount actually paid, while the event reports the requested input.

The TWAP guard compares the pool's tick after execution with its average tick over the configured window. A zero window disables the guard. With a fresh asset oracle, buys face a maximum USDT-per-asset price and sells face a minimum. A fresh optional USDT/USD feed adjusts the price for the dollar value of USDT. A missing or unavailable USDT/USD price uses $1. An unavailable asset price skips the oracle guard and sets `oracleUsed` to `false` in `Executed`.

The contract does not verify that an order ID is unique, interpret `reasonHash`, enforce an off-chain order, compare quotes across venues, or guarantee liquidity, execution, savings, or returns. The operator supplies the deadline and output floor and can choose any enabled pool and direction within the configured bounds. The owner decides which pool addresses and oracle feeds to trust.

## Contract interface

The constructor takes `(owner, operator, usdt, initialPools, maxSwapsPerDay, maxNotionalUsdtPerDay)`. It sets the supplied owner and operator, applies the limits, and configures each initial pool as part of deployment. Each `PoolSettings` entry uses the same field order as `setPool`.

| Function | Caller | Effect |
|---|---|---|
| `execute(pool, zeroForOne, amountIn, minAmountOut, deadline, orderId, reasonHash)` | Operator | Swaps token0 for token1 when `zeroForOne` is true, or token1 for token0 otherwise. Returns `amountOut` in output-token base units and emits `Executed`. |
| `uniswapV3SwapCallback(amount0Delta, amount1Delta, data)` | Active pool only | Pays the positive input-token delta for the current swap, with callback identity, direction, and amount checks. |
| `setOperator(newOperator)` | Owner | Replaces the operator. The address must differ from the current and pending owner. |
| `setPool(pool, enabled, maxAssetIn, maxUsdtIn, oracle, maxOracleAge, maxOracleDevBps, twapWindow, maxTwapDevTicks)` | Owner | Reads `token0`, `token1`, and asset decimals from the pool and token. Requires exactly one USDT side and updates all pool settings. |
| `disablePool(pool)` | Owner | Removes a pool from the active allowlist. |
| `setDailyLimits(maxSwaps, maxNotionalUsdt)` | Owner | Updates both daily limits. The current day's recorded usage still applies. |
| `setUsdtOracle(oracle, maxAge)` | Owner | Sets the optional USDT/USD feed and maximum age. Use the zero address to clear the feed. |
| `pause()` | Owner or operator | Blocks `execute`. |
| `unpause()` | Owner | Re-enables `execute`. |
| `withdraw(token, amount)` | Owner | Transfers ERC-20 tokens to the current owner. |
| `transferOwnership(newOwner)` | Owner | Nominates a pending owner. |
| `acceptOwnership()` | Pending owner | Accepts ownership and clears the nomination. |
| `dailyUsage()` | Anyone | Returns `(day, swaps, notionalUsdt)` for the current day. |
| `pools(pool)` | Anyone | Returns the pool's stored configuration, including asset address, decimals, and token ordering. |
| `owner()`, `pendingOwner()`, `operator()`, `paused()`, `usdt()` | Anyone | Read addresses and pause status. |
| `maxSwapsPerDay()`, `maxNotionalUsdtPerDay()` | Anyone | Read the global daily limits. |
| `usdtUsdOracle()`, `maxUsdtOracleAge()` | Anyone | Read the USDT/USD feed settings. |
| `MIN_SQRT_RATIO()`, `MAX_SQRT_RATIO()` | Anyone | Read the Uniswap V3 square-root price bounds. |

Token amounts use their token's smallest unit. For example, 100 USDT is `100000000`. Ages and windows use seconds. Pool oracle tolerance uses basis points from 0 to 10,000, maximum TWAP deviation uses a nonnegative number of ticks, and asset decimals are limited to 65. The immutable USDT address is expected to identify a six-decimal token.

`Executed` indexes `orderId` and `pool`. Its remaining fields are `zeroForOne`, requested `amountIn`, `amountOut`, `execPriceE18`, `oraclePriceE18`, `oracleUsed`, `tickAfter`, and `reasonHash`. Prices use 18 decimals. If the asset oracle is skipped, its event price is zero.

## Threat model

| Scenario | What the contract does and where risk remains |
|---|---|
| Leaked operator key | The key can trade within the allowlist, guards, and limits, or pause trading. It cannot withdraw, change settings, or resume trading. It can use the full limits, incur fees, and leave the contract holding an unwanted asset. The owner can pause and replace the operator. |
| APRO access control | Verified on a mainnet fork (2026-11-26): the APRO feeds on HSK Chain answer externally owned accounts but revert `No access` for contracts APRO has not allowlisted. A deployed executor therefore cannot read them. `Deploy.s.sol` leaves the oracle guard off unless `APRO_ORACLE_GUARD=true`. The engine reads APRO off-chain for every fill. `testForkAproDeniesExecutorReadsSoGuardIsSkipped` documents this behaviour. |
| Stale oracle | A missing, stale, invalid, or reverting feed is treated as unavailable. With an unavailable asset feed, the TWAP and amount limits still apply, and `oracleUsed` is false. With an unavailable USDT/USD feed, the oracle calculation assumes USDT is worth $1, which exposes it to a depeg. |
| Manipulated pool | The post-swap tick check limits departures from the same pool's TWAP. A sustained price move can move that average, and TWAP protection is disabled if its window is zero. A fresh independent oracle can limit adverse fills. Allowlisting a pool requires trusting its code and token accounting. |
| Owner key loss | If a pending owner was nominated, that address can accept ownership. Otherwise the contract has no recovery path, and withdrawals, configuration, and unpausing become unavailable. An unpaused operator can still trade under the existing settings. |

## Build and test with PowerShell

Use Foundry with Solidity 0.8.26. The unit suite is independent of the network once the compiler is installed. The fork suite requires historical state at blocks 30,646,775, 30,182,039, and 30,459,839. Its tests return early when `HSK_RPC_URL` is unset.

```powershell
Set-Location E:\HSK\contracts
forge build
forge test
forge test --match-path "test/AgentExecutor.t.sol"
$env:HSK_RPC_URL="https://mainnet.hsk.xyz"; forge test --match-path "test/fork/*"
```

## Deploy from PowerShell

The scripts use the supplied MetaMask address as the owner. The operator key signs and funds the deployment. Use a separate operator wallet and enter its key locally when prompted. The constructor applies the pool settings during deployment, so the operator needs no owner authorization.

```powershell
Set-Location E:\HSK\contracts
$env:OWNER_ADDRESS = Read-Host 'Public MetaMask owner address'
$env:OPERATOR_PRIVATE_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Operator private key (0x-prefixed)' -AsSecureString)).Password
```

### Testnet rehearsal (chain 133)

The testnet script deploys with no pools. It uses `0x000000000000000000000000000000000000dEaD` as the default USDT placeholder. To fix a real six-decimal test token as USDT, set `TESTNET_USDT_ADDRESS` to its address before deployment. MetaMask can rehearse owner operations on the executor, including ERC-20 withdrawal using any test token it holds.

```powershell
$env:HSK_TESTNET_RPC_URL = 'https://testnet.hsk.xyz'
forge script script/DeployTestnet.s.sol:DeployTestnet --rpc-url $env:HSK_TESTNET_RPC_URL
forge script script/DeployTestnet.s.sol:DeployTestnet --rpc-url $env:HSK_TESTNET_RPC_URL --broadcast
```

### Mainnet (chain 177)

| Setting | Initial value |
|---|---|
| Enabled pools | WHSK/USDT, WETH/USDT, WBTC/USDT |
| USDT input cap per pool | 100 USDT |
| Asset input cap | 1,300 WHSK, 0.06 WETH, or 0.0017 WBTC |
| APRO asset oracle | Off by default (`oracle = 0x0`), because APRO rejects contract reads. With `APRO_ORACLE_GUARD=true`: max age 24 hours, deviation 300 bps |
| TWAP window and maximum deviation | 600 seconds and 300 ticks |
| Daily limits across all pools | 50 swaps and 1,000 USDT |
| Optional USDT/USD oracle | Unset. The owner can enable the APRO feed `0x823d7f90f7A3498DB6595886b6B5dC95E6B0B7f3` with a max age such as `86400` seconds. |

The first command runs a simulation. Run the broadcast command yourself after checking the simulation.

```powershell
$env:HSK_RPC_URL = 'https://mainnet.hsk.xyz'
forge script script/Deploy.s.sol:Deploy --rpc-url $env:HSK_RPC_URL
forge script script/Deploy.s.sol:Deploy --rpc-url $env:HSK_RPC_URL --broadcast
Remove-Item Env:OPERATOR_PRIVATE_KEY
```

### Verify on Blockscout

Read the executor address from the deployment output or `broadcast/Deploy.s.sol/177/run-latest.json`. Use the same source, compiler, and optimizer settings as deployment.

```powershell
$executorAddress = Read-Host 'Mainnet executor address'
forge verify-contract $executorAddress src/AgentExecutor.sol:AgentExecutor --rpc-url $env:HSK_RPC_URL --chain 177 --verifier blockscout --verifier-url 'https://hsk.blockscout.com/api/' --guess-constructor-args --watch
```

Forge can also verify immediately after broadcasting by adding `--verify --verifier blockscout --verifier-url 'https://hsk.blockscout.com/api/'` to the mainnet broadcast command. [Foundry CLI reference](https://www.getfoundry.sh/reference/forge/verify-contract), [Blockscout verification guide](https://docs.blockscout.com/devs/verification/foundry-verification).

Checked on 2026-11-26: the HSK Chain Blockscout verification API is up, lists solc `v0.8.26` and the `shanghai` EVM version, and accepts standard JSON input.

**Fallback: manual upload.** If both commands fail, verify in the browser with the pre-generated `verify/AgentExecutor.standard-input.json`. It was made with `forge verify-contract … --show-standard-json-input` from this source and these settings.
1. Open the contract on `https://hsk.blockscout.com`, then Contract → Verify & publish.
2. Choose "Solidity (Standard JSON input)".
3. Compiler `v0.8.26+commit.8a97fa7a`, contract name `AgentExecutor`.
4. Upload the file. Blockscout reads the constructor arguments from the creation transaction.

Regenerate the file if `src/AgentExecutor.sol` or `foundry.toml` changes before deployment.

# RebalanceVault

RebalanceVault holds USDT and up to four assets and keeps them near target weights that the owner sets. Each asset trades only against USDT, in one pool the owner chose. AgentExecutor limits how much the operator may trade and at what price. RebalanceVault also limits the direction: the bot key can trade an asset only toward its target. The contract has no upgrade mechanism, token approvals, or arbitrary call entry point, and tokens leave only to the owner.

Status: not deployed on mainnet. The evidence is 18 unit tests, 4 fork tests against the real HSKSwap pools at block 30,646,775, a deployment simulation against mainnet state, and a rehearsal on a local fork in which the engine's operator drove the vault through ten fills. The operator, the replay behind its rule and the rehearsal are described in [docs/REBALANCING.md](../docs/REBALANCING.md).

## What every trade must satisfy

Weights are valued at each pool's time-weighted average price over `twapWindow`. A trade that fails any check reverts with its swap.

| Check | Rule |
|---|---|
| Caller | `rebalance` is for the bot. `keeperRebalance` is for anyone, and the contract chooses its direction and size. |
| Drift | The asset is at least `minDriftBps` from its target for the bot, or `keeperBandBps` for anyone. |
| Direction | The asset ends closer to its target than it started, and passes the target by at most `crossTolBps`. |
| Pool impact | The swap stops at the average tick plus or minus `maxImpactTicks`. An order too large for the pool fills partly. |
| Price | The output is at most `maxSlippageBps` worse than the average price. A better price is never rejected. The bot's own `minOut` applies pro rata to a partial fill. |
| Size | The USDT value traded is within `maxTradeQuote` per trade and `dailyQuoteLimit` per UTC day. |
| Oracle (optional) | With a feed and `maxOracleDevBps` set, the fill is at most that much worse than the feed. A stale, empty or unreadable feed stops the trade. |
| Callback | The swap callback pays the active pool once, in the input token, and never more than requested. |

Each `Rebalanced` event carries the weights before and after, the average price used, the caller and `reasonHash`, the hash of the agent's decision record for that trade.

## Contract interface

The constructor takes `(owner, bot, usdt, limits, initialAssets)` and configures the assets at creation, so the deployer needs no owner right.

| Function | Caller | Effect |
|---|---|---|
| `rebalance(index, buyAsset, amountIn, minOut, deadline, reasonHash)` | Bot | Buys the asset with USDT when `buyAsset` is true, or sells it for USDT. Returns the output amount. |
| `keeperRebalance(index)` | Anyone | Once the asset is past the keeper band, trades it toward its target. Size is the drift at the average price, capped at `maxTradeQuote`. |
| `addAsset`, `setAsset`, `setTargets` | Owner | Configure assets and target weights in basis points. Targets may add up to at most 100%; the rest is USDT. |
| `setLimits(limits)` | Owner | Replaces all limits. `crossTolBps` must be below `minDriftBps`, and a non-zero `keeperBandBps` above it. |
| `setBot(bot)` | Owner | Replaces the bot. |
| `pause()` | Owner or bot | Blocks `rebalance` and `keeperRebalance`. |
| `unpause()` | Owner | Re-enables them. |
| `withdraw(token, amount)` | Owner | Transfers tokens to the owner, also while paused. |
| `transferOwnership(to)`, `acceptOwnership()` | Owner, pending owner | Two-step ownership transfer. |
| `portfolio()` | Anyone | Total value, USDT balance, and each asset's value and weight (parts per million) at the average prices. |
| `assets(index)`, `assetCount()`, `limits()`, `twapSqrtPrice(index)`, `currentDay()`, `usedToday()` | Anyone | Read configuration and daily usage. |

## Threat model

| Scenario | What the contract does and where risk remains |
|---|---|
| Leaked bot key | The key can trade only when an asset is off target, only toward the target, within the price guards and caps, or pause. It cannot withdraw, configure, resume, or move the portfolio away from the owner's weights. By trading against itself it can cost the vault up to about `maxSlippageBps` of `dailyQuoteLimit` per day: 15 USDT with the script defaults. |
| Bot offline | Past the keeper band anyone can trigger the rebalance. A caller can time the call, but the direction, size and price guards are the contract's. |
| Manipulated pool | Weights and guards use the pool's own average price. Holding a thin pool away from the market for the whole window moves that average, and with it the drift the contract sees and the price it accepts. The daily cap bounds the amount exposed. An independent on-chain feed would close this, and none is readable (next row). |
| APRO access control | The APRO feeds on HSK Chain reject reads from contracts that APRO has not allowlisted, so the script deploys with the oracle guard off. If the owner configures a feed that the vault cannot read, trades for that asset revert. |
| Owner key loss | A nominated pending owner can accept ownership. Otherwise withdrawals and configuration become unavailable, while the bot and the keeper can still rebalance under the existing settings. |

## Test, deploy and verify with PowerShell

The unit suite runs with `forge test`. The fork suite needs `HSK_RPC_URL` and historical state at block 30,646,775.

```powershell
Set-Location E:\HSK\contracts
forge test --match-path "test/RebalanceVault.t.sol"
$env:HSK_RPC_URL="https://mainnet.hsk.xyz"; forge test --match-path "test/fork/RebalanceVault.fork.t.sol"
```

`DeployRebalanceVault.s.sol` deploys a vault for WHSK and WETH against USDT. The bot key signs and funds the deployment and receives no owner right. The owner is the MetaMask address in `OWNER_ADDRESS` and funds the vault afterwards with ordinary token transfers. The simulation estimated 4.9 million gas.

| Setting | Script default |
|---|---|
| Targets | 20% WHSK and 20% WETH, the rest in USDT. Override with `TARGET_WHSK_BPS` and `TARGET_WETH_BPS`. |
| Average price window | 1,800 seconds |
| Minimum drift, overshoot tolerance, keeper band | 0.5, 0.25 and 10 percentage points |
| Price guard and pool impact limit | 1.5% and 150 ticks |
| Caps | 100 USDT per trade and 1,000 USDT per day |
| Oracle guard | Off |

```powershell
$env:OWNER_ADDRESS = Read-Host 'Public MetaMask owner address'
$env:REBALANCE_BOT_PRIVATE_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Bot private key (0x-prefixed)' -AsSecureString)).Password
$env:HSK_RPC_URL = 'https://mainnet.hsk.xyz'
forge script script/DeployRebalanceVault.s.sol:DeployRebalanceVault --rpc-url $env:HSK_RPC_URL
forge script script/DeployRebalanceVault.s.sol:DeployRebalanceVault --rpc-url $env:HSK_RPC_URL --broadcast
Remove-Item Env:REBALANCE_BOT_PRIVATE_KEY
```

Verify as for AgentExecutor, with `src/RebalanceVault.sol:RebalanceVault`. For a manual upload use `verify/RebalanceVault.standard-input.json`. It carries this source with the AgentExecutor file's compiler settings, and compiling it with solc 0.8.26 gives the same bytecode as `forge build`. Regenerate it if `src/RebalanceVault.sol` or `foundry.toml` changes before deployment.
