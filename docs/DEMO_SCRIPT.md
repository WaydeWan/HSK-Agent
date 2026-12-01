# Nunchi 演示视频脚本（约 3 分 30 秒）

四段：**PPT 第 1–5 页 → 公开证据页 → 仪表盘 AI 演示 → PPT 第 12、13、14、20 页**。画面和旁白用英文，旁白 486 词。比赛规则页写“请提供演示视频和 Git 链接”，Q&A 第 31 条说交 Git 仓库、演示视频和项目基本信息就够，没有限制时长。

仪表盘用影子引擎（真实行情，模拟成交），旁白里会说明。助记词、私钥、`.env` 和 API 密钥不入画。

## 1. PPT：问题和思路（约 66 秒）

| 页 | 旁白 | 中文大意 |
|---|---|---|
| 1 | This is Nunchi, an AI trading agent for HSK Chain. In Korean, nunchi means knowing the right moment to act. | 这是 Nunchi，HSK Chain 上的 AI 交易 Agent。韩语里 nunchi 的意思是懂得何时出手。 |
| 2 | HSKSwap's main pools often trail the big exchanges for hours. In our two-week study, the WBTC pool was more than one percent away from the exchange sixty-two percent of the time. | HSKSwap 主池经常比大交易所慢几个小时。两周里，WBTC 池有 62% 的时间偏离超过 1%。 |
| 3 | And it is not random. After a sharp drop on the exchanges, the pool still quotes about two percent too high. After a sharp rise, it is still too low. Swap at the wrong moment, and you pay that gap. | 这不是随机的。交易所急跌后，池子还高约 2%；急涨后，池子还偏低。时机不对，这个差价就由你付。 |
| 4 | So every swap has two prices, and Nunchi waits for the better one. Replayed over six to seven months, waiting beat an immediate swap on every asset, buying and selling, by 0.2 to 0.4 percentage points on average. | 每次兑换都有两个价格，Nunchi 等更好的那个。回放六到七个月，每种资产买卖两边都比立即兑换平均好 0.2 到 0.4 个百分点。 |
| 5 | Here is one order, replayed. Swapping at once would have cost 0.35 percent more than the exchange price. Twelve hours later, Nunchi filled it half a percent better than the exchange. | 看一笔回放的订单：立即兑换比交易所贵 0.35%；12 小时后，Nunchi 的成交价比交易所好约 0.5%。 |

## 2. 证据页：谁都能核对（约 25 秒）

| 画面 | 旁白 | 中文大意 |
|---|---|---|
| 三张价差卡片 | You don't have to take our word for it. This page runs in your own browser and reads the chain by itself. These three cards show how far each pool is from the exchange right now, and when it last traded. | 不用听我们说。这个页面在你自己的浏览器里运行，自己读链上数据。三张卡片是每个池子现在离交易所多远、上次成交是什么时候。 |
| 七天走势 | And here are the last seven days. The line drifts while the exchange moves, and jumps when someone finally trades. | 这是最近七天。交易所在动，线就慢慢漂移；有人终于成交，线就跳一下。 |

## 3. 仪表盘：AI 演示（约 65 秒）

| 画面 | 旁白 | 中文大意 |
|---|---|---|
| 仪表盘顶部 | This is the dashboard. It runs on live prices, with simulated fills. | 这是仪表盘：真实行情，模拟成交。 |
| Chat：`Where is the best price on HSKSwap against the exchanges right now?` | I ask where the best price is right now. It checks all three pools and answers with the numbers. | 问现在哪里价格最好，它查完三个池子，用数字回答。 |
| Chat：`Buy 20 USDT of WHSK within 24 hours, at least 0.3% better than the exchange.` | Now I ask for a buy, at least 0.3 percent better than the exchange. It drafts the order, keeps that limit, and tells me how long such a price has usually taken. | 要一笔至少比交易所好 0.3% 的买单。它起草订单、守住这个底价，还告诉我通常要等多久。 |
| 点 **Confirm**，再点 **Orders** | I confirm once. From here the engine works alone. Every ten seconds it checks the pool against several exchanges, and it trades only when the price is good enough. | 我只确认一次，之后引擎自己干：每 10 秒对比几家交易所，价格够好才成交。 |
| Chat：`Backtest a 100 bps entry edge for WBTC auto-gap against my current settings, and propose that change.` | I can also change how it trades: the size, the pace, the risk, and the assets. Before it proposes a change, it replays it on months of history and shows me both results. | 还能改它怎么交易：金额、频率、风险、标的。提议之前先用几个月历史回放，两组结果都给我看。 |
| Chat：`Lower my risk: propose a 2% stop-loss for WETH auto-gap, and keep auto-gap off for WHSK.` | And when a change would make the result worse, it says so. | 如果改了结果反而变差，它会直说。 |
| Chat：`지금 WETH를 사면 거래소보다 비싸게 사는 건가요?` | It speaks Korean too, and Chinese. | 也会韩语和中文。 |
| **AI review** | And every hour it reviews the market by itself, and logs what it saw. | 每小时自己复盘一次，并留下记录。 |

## 4. PPT：谁能动钱，结果怎么标（约 45 秒）

| 页 | 旁白 | 中文大意 |
|---|---|---|
| 12 | The AI cannot confirm an order, sign, or send. The engine's key can trade three pools only, inside per-trade and daily caps, and it can never withdraw. | AI 不能确认、签名或发送。引擎的密钥只能在限额内交易三个池子，永远不能提款。 |
| 13 | Those limits live in a verified contract on HSK Chain. The owner can pause it from a separate wallet at any time, and only the owner can resume it or take the money out. | 这些限额写在 HSK Chain 上已验证的合约里。所有者随时能用另一个钱包暂停，只有所有者能恢复和取钱。 |
| 14 | The results we claim come from replays, and we label them that way. Month by month, thirty-eight of forty results beat an immediate swap. | 我们说的效果来自历史回放，都标明了。按月看，40 个结果里有 38 个比立即兑换好。 |
| 20 | The code, the data, and the tests are all open, so anyone can run them again. Nunchi. Better fills, at the right moment. | 代码、数据和测试全部公开，谁都能重跑。Nunchi：在对的时机，成交得更好。 |

## 上传

YouTube 标题可用 `Nunchi trades the lag on HSKSwap | HSK Chain Horizon Hackathon Seoul, Track 1`，可见性选“公开”或“不公开列出”。校对英文字幕里的资产名、正负号和小数，再把链接填到 DoraHacks 的 **+ Video**、README 和演示文稿。
