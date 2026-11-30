# Nunchi 演示视频脚本（约 3 分 25 秒）

按 2026-11-30 定的结构：**PPT → 项目网页（公开证据页）→ AI 演示 → 安全 → 收尾**，不讲实盘。画面和旁白用英文，操作说明用中文，每段旁白下面附中文大意。旁白约 430 词，每分钟约 125 词。

比赛规则页写“请提供演示视频和 Git 链接”，Q&A 第 31 条说交 Git 仓库、演示视频和项目基本信息就够，没有限制时长。

上一版脚本（以一笔真实成交为主线）在 git 历史里，2026-11-29 的版本。

## 录制前准备

1. **引擎在跑**：用影子引擎 `http://127.0.0.1:8787/`（真实行情，模拟成交），右上角语言切成 **English**。不要用 8789 的实盘引擎录。
2. **证据页打得开**：`https://waydewan.github.io/HSK-Agent/`。
3. **PPT**：打开演示文稿，从第 1 页开始全屏放映。
4. **AI 复盘**：至少已经跑过一次（引擎启动后会自动跑）。
5. 用 OBS 或 `Win + Alt + R` 录屏，1920×1080，关掉通知。助记词、私钥、`.env` 和 API 密钥不入画。
6. 旁白里方括号的数字按录制时屏幕上的实际读数念，正负都照实。

可以分段录，再剪到一起。AI 的回复每次措辞会有点不同，数字以屏幕为准。

## 分镜与旁白

### 1. PPT：问题和思路（0:00–1:10）

画面：PPT 第 1–5 页（封面、问题、信号、思路、一笔订单的回放），每页约 14 秒。

> This is Nunchi, an AI trading agent for HSK Chain. HSKSwap's main pools often trail the big exchanges for hours. In our two-week study, the WBTC pool was more than one percent away from the exchange sixty-two percent of the time. And it is not random. After a sharp drop on the exchanges, the pool still quotes about two percent too high. After a sharp rise, it is still too low. Swap at the wrong moment and you pay that gap. Nunchi waits until the pool is on your side of it. Replayed over six to seven months, waiting beat an immediate swap on every asset, buying and selling, by 0.2 to 0.4 percentage points on average. Here is one order from that replay: swapping at once would have cost 0.35 percent more than the exchange. Twelve hours later, Nunchi filled it half a percent better.

中文大意：HSKSwap 主池经常比交易所慢几个小时，两周里 WBTC 池有 62% 的时间偏离超过 1%。这不是随机的：交易所急跌之后，池子还高约 2%；急涨之后，池子还偏低。Nunchi 等池子站到你这边再成交。回放六到七个月，每种资产的买卖都比立即兑换好 0.2–0.4 个百分点。最后看回放里的一笔订单：立即兑换要比交易所贵 0.35%，等了 12 小时，成交价比交易所便宜 0.54%。

### 2. 项目网页：谁都能核对（1:10–1:40）

画面：公开证据页。先停在三张价差卡片上，再下拉到七天走势图。

> You don't have to take our word for it. This page runs in your own browser and reads the chain by itself. Right now the [WBTC] pool is [X] percent away from the exchange, and it last traded [N] hours ago. Here are the last seven days: the line drifts while the exchange moves, and jumps when someone finally trades.

中文大意：这个页面在你自己的浏览器里从链上读数据，现在的价差和七天走势都能自己核对。

### 3. AI 演示（1:40–2:40）

画面：仪表盘的 **Chat**。按顺序输入下面几句，每句等回复出现后停 2–3 秒。

| 输入 | 画面上指什么 |
|---|---|
| `Is it better to buy or sell WETH on HSKSwap right now?` | 现在池子对哪一边有利，差多少 |
| `Buy 20 USDT of WHSK within 24 hours, at least 0.3% better than the exchange.` | 草稿卡片上的 **Min edge +30 bps** 和等待时间估计。点 **Confirm** 后切到 **Orders**，指向 **Next step**（影子引擎，模拟成交，可以放心点） |
| `Backtest a 100 bps entry edge for WBTC auto-gap against my current settings, and propose that change.` | 建议卡上当前和拟议的两组回放盈亏，以及 **Apply**。2026-11-30 试过：回放从 29.67 到 37.65 USDT |
| `Lower my risk: propose a 2% stop-loss for WETH auto-gap, and keep auto-gap off for WHSK.` | 风险和标的的调整。回放结果变差时 AI 会照实说 |
| `지금 WETH를 사면 거래소보다 비싸게 사는 건가요?`（现在买 WETH 比交易所贵吗？） | 用韩语问，用韩语答 |

最后切到 **AI review**，指向风险等级和最新结论。不要问持仓盈亏，那里显示的是模拟盘的数字。

> I can ask which side the pool favours right now. I ask for a buy, at least 0.3 percent better than the exchange: the AI drafts the order, keeps that floor, and tells me how long such a price has usually taken. I confirm once, and from there the engine works alone. Every ten seconds it checks the pool against several exchanges and trades only when the price is good enough. Now I change how it trades: the size, the pace, the risk, the assets. Before it proposes anything, the agent replays the change on months of history and shows me both results. It speaks Korean too. And every hour it reviews the market by itself and logs what it saw.

中文大意：问现在池子对哪一边有利；一句话下单并要求至少比交易所好 0.3%，AI 起草、守住这个底价并估计要等多久，我只确认一次，之后引擎自己执行；调每笔金额、频率、风险和标的，AI 先用几个月的历史回放给我看两组结果；也会韩语；每小时自己复盘并留下记录。

### 4. 谁能动钱（2:40–3:05）

画面：PPT 第 12 页（Architecture），再到第 13 页（Safety）。

> The AI cannot confirm an order, sign or send. The engine's key can trade three pools only, inside per-trade and daily caps, and it can never withdraw. Those limits live in this verified contract on HSK Chain. The owner can pause it from a separate wallet at any time, and only the owner can resume it or take the money out.

中文大意：AI 不能确认、签名或发送。引擎的密钥只能在限额内交易三个池子，不能提款。限额写在已验证的合约里，所有者随时能用单独的钱包暂停，只有所有者能恢复和提款。

### 5. 收尾（3:05–3:25）

画面：PPT 第 14 页（Results）停 8 秒，再到第 19 页，停在证据页网址和 GitHub 上。

> The results we claim come from replays, and we label them that way. The code, the data and the tests are all open, and anyone can run them again. Nunchi means knowing the right moment to act.

中文大意：效果来自历史回放，我们都标明了；代码、数据和测试全部公开，谁都能重跑。

## 上传

- 上传 YouTube，可见性选"公开"或"不公开列出"。标题可用 `Nunchi trades the lag on HSKSwap | HSK Chain Horizon Hackathon Seoul, Track 1`。
- 校对英文字幕里的资产名、正负号和小数。把视频链接填到 DoraHacks 的 **+ Video**、README 和演示文稿。
