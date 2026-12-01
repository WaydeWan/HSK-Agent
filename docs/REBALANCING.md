# Rebalancing: what the history shows and what the vault enforces

Nunchi rebalances in two ways. A user can give target weights and confirm the legs, which then run as smart orders. Or an owner can fund a `RebalanceVault` and let an operator keep it on target unattended. This page covers the evidence behind the unattended rule, the contract that bounds it, and the rehearsal on a mainnet fork.

**Status.** The policy, replay, vault contract and operator are in this repository with tests. The vault has run on a local fork of HSK mainnet. It is not deployed on mainnet. The dashboard and chat still draft rebalances with the fixed 2% band and smart-order legs.

## The finding

On HSKSwap, what a rebalance costs is set mostly by when it trades. A weight leaves its band because the exchange price moved, and at that moment the pool usually still quotes the old price. A rebalance that swaps at once sells into, or buys from, a stale pool.

We replayed three ways of executing the same 2% band on the recorded pool states. The table is for the vault's default portfolio, 60% USDT, 20% WHSK and 20% WETH, from 2026-08-31 to 2026-11-27. Cost is what the fills paid relative to the exchange price at each fill, in basis points of the portfolio, and a negative cost is a gain. Tracking is the root-mean-square distance of the asset weights from their targets, in percentage points.

| Portfolio size | Swap at once: cost / tracking | Smart-order legs | Drift-aware agent | Agent with the vault's 0.5-point minimum drift |
| ---: | ---: | ---: | ---: | ---: |
| 2,000 USDT | 43.6 bps / 0.89 pp | −7.8 / 0.97 | −4.3 / 0.49 | −4.3 / 0.49 |
| 10,000 USDT | 41.0 / 0.93 | −6.3 / 1.07 | −9.8 / 0.50 | −8.5 / 0.52 |
| 50,000 USDT | 28.2 / 0.95 | −12.4 / 1.05 | −11.8 / 0.57 | −6.7 / 0.64 |

- **Swapping at once** cost 28–44 bps of the portfolio in 88 days. A daily rebalance that swaps at once cost 16–32 bps.
- **Smart-order legs** wait for a good pool price and came out ahead, but each leg has a deadline and 108, 757 and 17,005 USDT of legs expired unfilled, so the weights stayed about a point off target.
- **The drift-aware agent** matched the smart orders on price with about half their tracking error, and has no legs that expire.

Across the four standard portfolios (each asset 50/50 against USDT, and 40/20/20/20) at three sizes, the second-half averages were +42.5 bps and 0.85 pp for swapping at once, −10.8 bps and 1.40 pp for smart-order legs and −6.3 bps and 1.00 pp for the agent. WBTC is the weak case: its pool stayed more than 1% from Binance in 41% of the second-half samples, and a WBTC portfolio tracked 1.7–1.9 pp off target under the agent because it would not trade at those prices.

## The rule

The agent has no legs and no deadlines. At every tick it looks at each asset's distance from its target and asks one question: does the pool's price, after fee and impact, meet the edge required at this distance?

| Distance from target | Edge the agent requires against the exchange price |
|---|---|
| At the target | +50 bps: it trades only when the lagging pool pays it to |
| At the band (2 points by default) | −30 bps, about the pool fee against a fair pool |
| Twice the band and beyond | −100 bps: being off target is now the larger risk |

The requirement is interpolated between those points ([`requiredEdgeBps`](../engine/src/rebalance/policy.ts)). The three numbers are the smart order's target and worst edge and the stop order's maximum discount, which the product already used, so the rule was not fitted to this history. Each trade is one clip of at most 100 USDT, sized so that it moves the pool by at most 1% and never passes the target.

## Tested and not adopted as the default: the volatility-adaptive band

We built a band that widens with an asset's volatility and its pool's cost, δ = (3c(w(1−w)σ)²/2λ)^⅓, with λ chosen on the first half of each history ([`adaptiveBand`](../engine/src/rebalance/policy.ts)). Once prices are drift-aware it did not improve on a fixed band. With λ = 0.2 it averaged −2.4 bps at 0.93 pp over the standard portfolios in the second half. A fixed 1.5% band gave −3.6 bps at 0.94 pp, and the fixed bands of 1%, 2% and 3% gave +1.7 / 0.87, −6.3 / 1.00 and −9.1 / 1.10. The adaptive band sits on the same line as the fixed ones. It stays in the code as an option of `planRebalance` and of the replay, and the default remains the fixed 2% band.

## RebalanceVault: the contract bounds the agent

`AgentExecutor` limits how much its operator may trade and at what price. [`RebalanceVault`](../contracts/src/RebalanceVault.sol) also limits the direction. The owner sets target weights and limits. The bot key can then do one thing: trade an asset that is off target toward its target.

| Rule enforced on chain | Script default |
|---|---|
| A trade must end closer to the target, and may pass it by at most the overshoot tolerance | 0.25 points |
| No trade while the asset is within the minimum drift of its target | 0.5 points |
| The fill may not be worse than the pool's own average price by more than the slippage limit | 1.5% against a 30-minute average |
| The swap stops at an impact limit and fills partly instead of pushing the pool further | 150 ticks |
| Per-trade and daily caps on the value traded | 100 and 1,000 USDT |
| The bot's own minimum output is checked pro rata on a partial fill | set by the agent for each trade |
| Past the keeper band anyone may trigger the rebalance, with size and direction computed by the contract | 10 points |
| Only the owner can withdraw, change targets or limits, replace the bot or resume after a pause | |

The contract is not upgradeable and has no arbitrary call. A leaked bot key cannot withdraw or move the portfolio away from the owner's weights. By trading at the worst price the guards allow, it could cost the vault about 1.5% of the daily cap, 15 USDT a day with the defaults. The [contract runbook](../contracts/README.md#rebalancevault) has the interface, the threat model and the deployment commands.

The average-price guard uses the pool itself because APRO's feeds on HSK Chain reject reads from contracts outside its allowlist. A pool held away from the market for the whole 30-minute window would move that average. The daily cap bounds what is exposed.

## The operator

[`engine/src/rebalance/vault.ts`](../engine/src/rebalance/vault.ts) runs the rule against a vault. Each tick it reads the vault at one block, takes the exchange reference and pool state from the engine's monitor, and plans at most one clip per asset.

- **Two valuations must agree.** The agent values the vault at the exchange reference and the vault values itself at its pool average. A trade is planned only when both put the asset on the same side of its target, and it is sized so that neither view passes the target.
- **The contract enforces the agent's price.** The minimum output sent with each trade is exactly the worst fill the required edge allows, and the vault checks it pro rata.
- **Simulation first.** Every trade is simulated with `eth_call`. A refusal by the vault's rules is logged, costs no gas and does not count as a failure. Three failed sends stop the operator.
- **Dry run by default.** Nothing is signed without `--live`, and on chain 177 without `--confirm-mainnet`. The key is read from `REBALANCE_BOT_PRIVATE_KEY` in the environment or the repository `.env`.
- **Every trade explains itself.** The decision record, a JSON text with the weights, prices, required and expected edge, clip and a one-sentence reason, is written to the log, and its keccak-256 hash goes on chain in the `Rebalanced` event. `--verify` recomputes the hashes from the log and compares them with the chain.

```powershell
cd engine
node src/rebalance/vault.ts --vault 0x... --once                 # plan and simulate, send nothing
node src/rebalance/vault.ts --vault 0x... --live --confirm-mainnet
node src/rebalance/vault.ts --vault 0x... --verify               # check logged reasons against on-chain hashes
```

A plan line reads like this:

```text
→ WHSK is 15.01 pp under target; at this distance the agent accepts −100.0 bps against the exchange price and the pool offers −32.4 bps, so it buys 100.00 USDT worth.
· WETH is 1.77 pp under target; at this distance the agent needs −20.7 bps against the exchange price and the pool offers −39.2 bps.
```

## Mainnet fork rehearsal

[`engine/scripts/vault-fork-rehearsal.ts`](../engine/scripts/vault-fork-rehearsal.ts) starts a local Anvil fork of HSK mainnet, deploys the vault with the script defaults, funds it with 2,000 USDT and runs the operator in live mode with a key generated for the run. The pools are the real WHSK and WETH pools at the fork block. No other trader exists on a fork, so the script sets the exchange reference relative to the pool price and advances the clock between ticks. Evidence type: anvil fork. On 2026-12-01 at block 30,873,902:

1. **Far from target.** Starting from 100% USDT, the operator bought both assets in 100 USDT clips at −32 bps (WHSK) and −54 bps (WETH) against the reference, which is the pool fee plus impact.
2. **The vault stopped a burst.** With clips seconds apart, the third WETH clip would have filled more than 1.5% below the pool's 30-minute average. The vault refused it in simulation (`SlippageVsTwap`), nothing was sent, and the operator went on. With ticks 30 minutes apart the remaining clips filled, and both assets reached 19.9–20.1%.
3. **Inside the band it waited.** After a 200 USDT deposit both assets were 1.8 points under target. The rule required −21 to −25 bps and the pool offered −31 and −39 bps, so nothing traded.
4. **The keys could not do more.** At that drift the contract rejected a sale of the underweight asset by the bot (`NotTowardTarget`), a withdrawal by the bot (`NotOwner`), a trade by a stranger (`NotBot`) and a keeper call inside the keeper band (`DriftTooSmall`).
5. **When the pool lagged, it traded.** With the exchange 0.6% above the pool the same drift traded at +28.9 and +20.9 bps.
6. **Every reason matched.** The ten fills spent 876.06 USDT and used 216,000–357,000 gas each. The hash of each logged decision record equalled the `reasonHash` in its `Rebalanced` event.

```powershell
cd contracts; forge build; cd ../engine
node scripts/vault-fork-rehearsal.ts
```

## Reproduce the replay

Run from `engine/`. The full grid takes about a minute.

```powershell
node src/rebalance/run.ts --data-dir ../research/data/extended
node src/rebalance/run.ts --data-dir ../research/data/extended --targets USDT=60,WHSK=20,WETH=20
node src/rebalance/run.ts --data-dir ../research/data/extended --targets USDT=60,WHSK=20,WETH=20 --execution agent --min-drift-pct 0.5
node src/rebalance/run.ts --data-dir ../research/data/extended --execution agent --band-pct 1.5
```

## Limits of this evidence

- **Fills do not move later prices.** The replay fills against the recorded pool state at each ten-minute observation and leaves the following observations unchanged. That flatters repeated fills in one direction, and the 50,000 USDT rows lean on it most. On the fork, where nobody trades the pool back, two 100 USDT clips moved the WETH pool about 1%.
- **One clip per observation.** The live operator ticks every minute, and the replay sees the pool every ten.
- **The two halves differ.** In the first half WHSK's pool was about a tenth as deep and WETH rallied 49% with its pool trailing. Every table reports the second half. The edge schedule was not tuned, but we looked at both halves while building the rule.
- **In-range liquidity.** Quotes use the active liquidity at each observation and do not model crossing into another tick range.
- **The vault's guards are not in the replay**, except the minimum drift in the last column of the first table. The average-price guard and the daily cap can only remove trades.
- **Gas is excluded.** A vault trade used about 280,000 gas on the fork.
- **The exchange reference is the benchmark.** A negative cost means the pool paid more than the exchange price at that moment. It is an execution edge and does not include what the assets did afterwards.
