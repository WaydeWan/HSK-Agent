# Nunchi 演示视频脚本（4 分 13 秒）

PPT（13 页）→ 实机演示 → PPT。画面和旁白用英文，旁白 623 词，实机演示 1 分 51 秒。仪表盘用影子引擎（真实主网行情，模拟成交），证据页是公开页面。等 AI 回答和等成交的时间加速播放，画面上标 ▶▶ 和倍数；旁白是 AI 合成的声音，片尾注明。

助记词、私钥、`.env` 和 API 密钥不入画。比赛规则页写“请提供演示视频和 Git 链接”，没有限制时长。

## 第 1 部分：问题和思路（0:00–1:08）

| 时间 | 画面 | 旁白（英文） | 中文大意 |
|---|---|---|---|
| 0:00 | PPT 1 封面 | This is Nunchi, an AI trading agent for HSK Chain. In Korean, nunchi means reading the moment, and knowing when to act. | 这是 Nunchi，HSK Chain 上的 AI 交易 Agent。韩语里 nunchi（눈치）的意思是看准时机、懂得何时出手。 |
| 0:09 | PPT 2：先亮走势图，再亮 62% | Here is why the moment matters. The green line is Ethereum on the exchanges. The orange line is the HSKSwap pool, and on this day it changed price only eleven times. Over two weeks, the Bitcoin pool was more than one percent away from the exchange sixty-two percent of the time. | 时机为什么重要：绿线是交易所的以太坊价格，橙线是 HSKSwap 的池子，这一天它只变了 11 次价。两周里，比特币池有 62% 的时间偏离交易所超过 1%。 |
| 0:28 | PPT 3：急跌、急涨的柱子依次亮起 | And the gap is not random. After a sharp drop, the pool still quotes about two percent too high. After a sharp rise, it is still too low. Swap at the wrong moment, and you pay that gap. | 这个差价不是随机的。急跌之后，池子还高约 2%；急涨之后，池子还偏低。时机不对，差价就由你付。 |
| 0:41 | PPT 4：6,574 笔、+0.22 到 +0.37 依次亮起 | So every swap has two prices, and Nunchi waits for the better one. We replayed more than six thousand orders over six to seven months. Waiting beat swapping at once on every asset, buying and selling. | 所以每次兑换都有两个价格，Nunchi 等更好的那个。我们回放了六到七个月、六千多笔订单：每种资产、买卖两边，等待都比立即兑换好。 |
| 0:56 | PPT 5：先 −0.35%，再 +0.54% | Here is one of those orders. Swapping at once would have cost 0.35 percent against the exchange. Twelve hours later, Nunchi filled it half a percent better than the exchange. | 看其中一笔：立即兑换要比交易所亏 0.35%；12 小时后，Nunchi 的成交价比交易所好约 0.5%。 |

## 第 2 部分：实机演示（1:08–3:00，1:51）

| 时间 | 画面 | 旁白（英文） | 中文大意 |
|---|---|---|---|
| 1:08 | 实机：公开证据页的三张卡片，指到“15 h ago” | Now the live part. This public page runs in your own browser, and reads the chain and the exchanges by itself. Right now, the Bitcoin pool is more than two percent below the exchange. Its last trade was fifteen hours ago. | 现在看实机。这个公开页面在你自己的浏览器里运行，自己读链上和交易所的数据。此刻比特币池比交易所低 2% 以上，上一次成交是 15 小时前。 |
| 1:24 | 实机：七天走势 | Over seven days, the gap drifts while the exchange moves, and snaps back when someone finally trades. | 七天里，交易所在动，差价就慢慢漂移；有人终于成交，差价就弹回来。 |
| 1:32 | 实机：仪表盘顶部，三个池子的差价 | This is the agent's dashboard. It runs on live mainnet prices, with simulated fills, and compares all three pools with several exchanges every ten seconds. | 这是 Agent 的仪表盘：真实主网行情，模拟成交，每 10 秒把三个池子和几家交易所比一遍。 |
| 1:44 | 实机：在聊天里问 Where is the best price… | I ask where the best price is right now. The AI checks every pool, and answers with the engine's own numbers. | 我问现在哪里价格最好。AI 查完每个池子，用引擎自己的数字回答。 |
| 1:51 | 实机：Buy 50 USDT of WETH…，出现草稿卡片 | Now I ask for a buy, at least 0.3 percent better than the exchange. It drafts the order, keeps that floor, and tells me the odds and the usual wait. | 现在要一笔至少比交易所好 0.3% 的买单。它起草订单、守住这个底价，还告诉我成交概率和通常要等多久。 |
| 2:02 | 实机：点 Confirm → Orders → 成交记分牌 +118.2 bps | The AI cannot confirm an order. I do, once. From here the engine works alone, and it trades only when the price is good enough. This one filled in nine seconds, 1.2 percent better than the exchange. | AI 不能确认订单，由我确认一次。之后引擎自己干，价格够好才成交。这一笔 9 秒成交，比交易所好 1.2%。 |
| 2:17 | 实机：What is my WBTC position and its P&L? | It also answers for my positions, with profit and loss. | 它也会回答我的持仓和盈亏。 |
| 2:22 | 实机：Backtest 25 USDT…，提议卡片 29.67 → 37.54 | It can change how it trades, too: the size, the pace, the risk, and the assets. Before proposing anything, it replays the change on six months of history, through the same code the engine runs. | 它还能改交易方式：金额、频率、风险、标的。提议之前，先用引擎同一套代码在六个月历史上回放。 |
| 2:34 | 实机：Lower my risk…，提议卡片 47.61 → 47.43 | Here, a tighter stop would have made things slightly worse, and it says so. Nothing changes until I click Apply. | 这里，收紧止损反而会差一点，它直说了。我不点 Apply，什么都不会变。 |
| 2:41 | 实机：切到韩语界面、用韩语提问，再切中文界面 | The whole product speaks Korean and Chinese. Here I ask, in Korean, whether buying now is expensive. It says no, and shows the numbers. | 整个产品都支持韩语和中文。我用韩语问现在买贵不贵，它说不贵，并列出数字。 |
| 2:52 | 实机：AI review 面板 | And without being asked, every hour and after big moves, it reviews the market and its own decisions, and logs what it saw. | 没人问的时候，它每小时、以及大波动之后，也会自己复盘市场和自己的决定，并留下记录。 |

## 第 3 部分：安全、结果和收尾（3:00–4:13）

| 时间 | 画面 | 旁白（英文） | 中文大意 |
|---|---|---|---|
| 3:00 | PPT 9：四个方块和所有者依次亮起 | So who can move money? Not the AI. It has no tool to confirm, sign, or send. The engine simulates every trade first. And a verified contract on HSK Chain caps each trade and each day, guards the price, and lets only the owner withdraw. | 那谁能动钱？不是 AI，它没有确认、签名或发送的工具。引擎先模拟每一笔交易。HSK Chain 上已验证的合约限制单笔和每日金额、看住价格，只有所有者能提款。 |
| 3:19 | PPT 10：月度热力图和 38 of 40 | The results we claim come from replays, and we label them that way. Month by month, thirty-eight of forty beat an immediate swap. | 我们说的效果来自历史回放，都标明了。按月看，40 个结果里有 38 个比立即兑换好。 |
| 3:29 | PPT 11 | The newest part is rebalancing. When the exchange moves, a portfolio drifts, while the pool still quotes the old price. Rebalancing at once paid 28 to 44 basis points over 88 days. Our agent waits for the pool, and gained 4 to 12. Its vault rejects any trade that moves away from the target. | 最新的部分是再平衡。交易所价格一动，组合就偏了，而池子还报旧价。88 天里，立即再平衡要付 28 到 44 个基点；我们的 Agent 等池子，反而赚 4 到 12 个。它的金库会拒绝任何偏离目标的交易。 |
| 3:51 | PPT 12 | Behind it are 436 tests, four mainnet-fork rehearsals, and decision hashes anyone can check. | 背后是 436 个测试、4 次主网分叉演练，以及谁都能核对的决策哈希。 |
| 3:59 | PPT 13（右上角写明旁白是 AI 合成） | Users get better prices on swaps they already make, and every gap Nunchi closes moves HSKSwap back toward the market. Nunchi. Better fills, at the right moment. | 用户本来就要做的兑换能拿到更好的价格，Nunchi 每填上一个差价，也让 HSKSwap 更贴近市场。Nunchi：在对的时机，成交得更好。 |

## 上传

YouTube 标题：`Nunchi: an AI agent that trades HSKSwap's lag | HSK Chain Horizon Hackathon Seoul, Track 1`，可见性是“不公开列出”，英文字幕已经在画面里。链接已填到 DoraHacks 的 **+ Video**。
