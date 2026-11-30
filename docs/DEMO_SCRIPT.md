# Nunchi 演示视频脚本（约 3 分 30 秒）

按 2026-11-30 定的结构：**PPT → 项目网页（公开证据页）→ AI 演示 → 链上安全 → 收尾**。画面和旁白用英文，操作说明用中文，每段旁白下面附中文大意。旁白约 430 词，每分钟约 125 词。比赛页面没有限制视频时长。

上一版脚本（以一笔真实成交为主线）在 git 历史里，2026-11-29 的版本。

## 录制前准备

1. **实盘在跑**：引擎在 `http://127.0.0.1:8789/`，合约里有 USDT，最好已经有一笔真实成交。仪表盘右上角语言切成 **English**。
2. **证据页打得开**：公开地址，或在本机运行 `python -m http.server 8790 --directory site` 后打开 `http://127.0.0.1:8790/`。
3. **PPT**：打开演示文稿，从第 1 页开始全屏放映。
4. **钱包**：这台电脑的 MetaMask 里已有所有者账户，并切到 HSKChain。解锁后再开始录。
5. **AI 复盘**：至少已经跑过一次（引擎启动后会自动跑）。
6. 用 OBS 或 `Win + Alt + R` 录屏，1920×1080，关掉通知。助记词、私钥、`.env` 和 API 密钥不入画。
7. 旁白里方括号的数字按录制时屏幕上的实际读数念，正负都照实。

可以分段录，再剪到一起。AI 的回复每次措辞会有点不同，数字以屏幕为准。

## 分镜与旁白

### 1. PPT：问题和思路（0:00–0:50）

画面：PPT 第 1、2、3、5 页（封面、问题、思路、AI 层），每页约 12 秒。

> This is Nunchi, an AI trading agent for HSK Chain. HSKSwap's main pools often trail the big exchanges for hours. In our two-week study, the WBTC pool was more than one percent away from the exchange sixty-two percent of the time. Swap at the wrong moment and you pay that gap. Nunchi waits until the pool is on your side of it. Replayed over six to seven months, waiting beat an immediate swap on every asset, buying and selling, by 0.2 to 0.4 percentage points on average. Around that sits an AI that talks with you, tests every change on history and reviews the market every hour.

中文大意：HSKSwap 主池经常比交易所慢几个小时，两周里 WBTC 池有 62% 的时间偏离超过 1%。Nunchi 等池子站到你这边再成交。回放六到七个月，每种资产的买卖都比立即兑换好 0.2–0.4 个百分点。外面再加一层 AI：能对话，改设置前先回测，每小时复盘。

### 2. 项目网页：谁都能核对（0:50–1:30）

画面：公开证据页。先停在三张价差卡片上，再下拉到七天走势图，最后停在 **Nunchi's fills on mainnet**，点开一笔交易的 Blockscout 链接。

> You don't have to take our word for it. This page runs in your own browser and reads the chain by itself. Right now the [WBTC] pool is [X] percent away from the exchange, and it last traded [N] hours ago. Here are the last seven days. And these are Nunchi's real fills on HSK Chain mainnet, read from the contract's events, each compared with the exchange just before the trade.

中文大意：这个页面在你自己的浏览器里从链上读数据，现在的价差、七天走势和 Nunchi 在主网上的真实成交都能自己核对。

还没有真实成交时：删掉最后一句和 Blockscout 的镜头，改说 "The contract is live and verified; its fills will show up here."

### 3. AI 演示（1:30–2:40）

画面：实盘仪表盘的 **Chat**。按顺序输入下面几句，每句等回复出现后停 2–3 秒。

| 输入 | 画面上指什么 |
|---|---|
| `What are my positions and P&L?` | 持仓、盈亏，以及它为什么在等 |
| `Buy 20 USDT of WETH within 4 hours.` | 草稿卡片和等待时间估计。点 **Confirm** 后切到 **Orders**，指向 **Next step** |
| `Backtest 25 USDT per auto-gap trade on WBTC with a 30-minute wait between trades against my current settings, and propose that change.` | 建议卡上当前和拟议的两组回放盈亏，以及 **Apply** |
| `Lower my risk: propose a 2% stop-loss for WETH auto-gap, and keep auto-gap off for WHSK.` | 风险和标的的调整。回放结果变差时 AI 会照实说 |
| `지금 WETH를 사면 거래소보다 비싸게 사는 건가요?`（现在买 WETH 比交易所贵吗？） | 用韩语问，用韩语答 |

最后切到 **AI review**，指向风险等级和最新结论。

> I can ask for my positions and profit in plain words. I ask for a buy: the AI drafts the order and tells me how long orders like this have usually waited. I confirm once, and from there the engine works alone. Every ten seconds it checks the pool against several exchanges and trades only when the price is good enough. Now I change how it trades: the size, the pace, the risk, the assets. Before it proposes anything, the agent replays the change on months of history and shows me both results. It speaks Korean too. And every hour it reviews the market by itself and logs what it saw.

中文大意：用一句话问持仓盈亏；一句话下单，AI 起草并估计要等多久，我只确认一次，之后引擎自己执行；调每笔金额、频率、风险和标的，AI 先用几个月的历史回放给我看两组结果；也会韩语；每小时自己复盘并留下记录。

注意：点 **Confirm** 会下真实订单，点 **Apply** 会改实盘的设置。不想真的下单，就停在卡片上，不点确认，旁白改成 "I could confirm it here."

### 4. 谁能动钱（2:40–3:10）

画面：**Owner panel** 点 **Pause trading**，在钱包里确认，状态变成 **Paused**；再点 **Resume trading** 恢复。然后打开 Blockscout 上的合约页，停在 **Contract** 标签的已验证标记上。

> The AI cannot confirm an order, sign or send. The engine's key can trade three pools only, inside per-trade and daily caps, and it can never withdraw. Those limits live in this verified contract on HSK Chain mainnet. I can pause it from my own wallet at any time, and only I can resume it or take the money out.

中文大意：AI 不能确认、签名或发送。引擎的密钥只能在限额内交易三个池子，不能提款。限额写在主网已验证的合约里，我随时能用自己的钱包暂停，只有我能恢复和提款。

### 5. 收尾（3:10–3:30）

画面：PPT 的结果页停 8 秒，再到最后一页，停在合约地址、GitHub 和证据页网址上。

> The results we claim come from replays, and we label them that way. The mainnet contract is real, and so is every fill on that page. The code, the data and the tests are all open. Nunchi means knowing the right moment to act.

中文大意：效果来自历史回放，我们都标明了；主网合约和页面上的每笔成交都是真的；代码、数据和测试全部公开。

## 上传

- 上传 YouTube，可见性选"公开"或"不公开列出"。标题可用 `Nunchi trades the lag on HSKSwap | HSK Chain Horizon Hackathon Seoul, Track 1`。
- 校对英文字幕里的资产名、正负号和小数。把视频链接填到 DoraHacks 的 **+ Video**、README 和演示文稿。
