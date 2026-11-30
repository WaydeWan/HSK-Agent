# 入金步骤：日本的朋友买 ETH 转给你 → 你换成 USDT，用官方桥转到 HSK Chain

总额约 2 万日元的 ETH（约 0.076 ETH，125 美元）。朋友实际操作约 20 分钟，但交易所登记新地址后常要等一天左右，所以**第一步是登记地址**。ETH 到你的 MetaMask 后，你这边约 30–60 分钟。

交易所规则、价格和桥的到账时间核对于 2026-11-30（日本时间）。规则以各家页面为准。

## 先说结论

- **Gate 在日本用不了，也不需要 Kraken。** Gate 2024 年 7 月 22 日起不再给日本居民开户，Kraken 2023 年退出了日本。
- **为什么不需要交易所卖 HSK：** 机器人在 HSK Chain 上用的 USDT（`0xF1B5…9029`）就是以太坊上的 USDT 通过官方桥过去的那一种（链上核对过），所以以太坊上的 USDT 能用官方桥直接转过去。只差一点 HSK 当手续费，在以太坊上买几美元就够。
- **朋友只要做一件事：** 在日本国内交易所买 ETH，经自己的 MetaMask 转给你。手里已经有 ETH 的，跳过交易所，直接从钱包发。
- **MetaMask 只是中转。** MetaMask 自己收不了日元，里面的刷卡买币由第三方服务商提供，日本能不能用没查到确定的说法。朋友可以打开 MetaMask 的"购买"看看：有能用的服务商，就能省掉交易所那几步，后面一样。

## 两个会拖过截止时间的坑

1. **入金只用银行转账（銀行振込）。** 快捷入金（クイック入金）、便利店入金、ペイジー这类方式，好几家会把等额的币锁 **7 天**不能转出。
2. **新登记的收款地址不能马上用。** 2026 年 8 月金融厅和警察厅要求交易所防诈骗，之后 GMO 和 Coincheck 都加了等待期。所以先登记地址，再入金、买币，等待和入金可以同时进行。

| 交易所 | ETH 提币费 | 最低数量 | 新地址的等待 | 入金后的锁定 |
|---|---|---|---|---|
| bitFlyer | 0.005 ETH | 0.001 ETH | 没查到 | クイック入金锁 7 天。完成本人确认不满 90 天的，48 小时内入金超过 10 万日元的部分锁 48 小时（2 万日元不受影响） |
| bitbank | 0.005 ETH | 0.001 ETH | 没查到 | 没查到 |
| Coincheck | 0.005 ETH 起，随网络费浮动 | 没查到 | 有，时长不公布 | クイック入金、便利店入金锁 7 天。部分提币要用 My Number 卡再验证一次 |
| GMO コイン | 免费 | 0.1 ETH，**全数量转出**时不受限 | "宛先リスト審査完了"邮件发出后 **24 小时** | ペイジー入金锁 7 天 |
| SBI VC トレード | 免费 | 几乎没有 | 没查到，可能要审核 | クイック入金、SBI 新生银行即时入金锁 7 天。工作日 10 点前申请，原则上下一个银行营业日前转出 |

- 已经有账户的，用已有的那家，不要为了手续费新开户。
- GMO 的最低数量是 0.1 ETH。朋友买的 0.076 ETH 不到这个数，要选**全数量**转出，所以账户里不要留别的 ETH。
- 年龄限制：GMO 的 18、19 岁用户不能转出加密货币。

来源：[bitFlyer 快捷入金限制](https://bitflyer.com/ja-jp/FAQ/quick-deposit-restriction)、[bitFlyer 48 小时限制](https://bitflyer.com/pub/20261002-introducing-cooldown-for-crypto-transfers-ja.pdf)、[bitFlyer 手续费](https://bitflyer.com/ja-jp/s/commission)、[bitbank 手续费](https://bitbank.cc/guide/fee)、[bitbank 提币](https://bitbank.cc/guide/withdrawal)、[Coincheck 手续费](https://coincheck.com/info/fee)、[Coincheck 新地址限制](https://faq.coincheck.com/answer/6a571318c390d0384a25a2b7/)、[Coincheck 入金锁定（CoinPost）](https://coinpost.jp/crypto/exchange/coincheck-open-account/)、[GMO 入出金](https://coin.z.com/jp/corp/guide/deposit-withdrawal/)、[GMO 新地址限制](https://coin.z.com/jp/news/2026/08/16413/)、[SBI VC 入金锁定](https://www.sbivc.co.jp/faqs/content/dokbb1fmd)、[SBI VC 出库时间](https://www.sbivc.co.jp/faqs/content/e43mhlr_rd8b)、[SBI VC 服务概要](https://www.sbivc.co.jp/services/service-overview)。bitFlyer 的页面拒绝自动访问，它的内容来自搜索结果里的官方页面摘要。

## 朋友的步骤（在日本）

1. **建 MetaMask。** 装 MetaMask，新建一个钱包，助记词写在纸上自己保管。这个钱包只用来中转。复制自己的地址。
2. **登记地址。** 在交易所的提币（"送付"、"出金"或"出庫"）页面，把自己的 MetaMask 地址加进去：
   - 币种 **ETH**，网络 **Ethereum（イーサリアム）**。
   - 钱包类型选"プライベートウォレット"（或"個人ウォレット"、MetaMask），收款人选"本人"。问到转出目的，按实际情况填。
   - 记下等待到什么时候（GMO 的会员页面会显示可以转出的时间）。
3. **入金。** 从自己名下的银行账户**银行转账**约 **2 万日元**。不要用快捷入金、便利店入金或ペイジー。
4. **买 ETH。** 用全部 2 万日元买 ETH，约 0.076 个。
5. **提到自己的 MetaMask。** 等待期一过就提。GMO 选全数量。
6. **转给你。** 到账后，在 MetaMask（Ethereum 网络）点"发送"：
   1. 先发约 **0.003 ETH**（5 美元）到你的地址试一下。
   2. 你确认收到后，再发剩下的，MetaMask 里留约 0.0005 ETH 付手续费。

也可以不经过 MetaMask，在交易所直接填你的地址，收款人选"本人以外"，并填你的名字和国家。审核可能更久，是否允许以交易所的规定为准。

## 你的步骤（MetaMask，以太坊主网）

在电脑上做最方便，链接点开就是填好的：先把**自己的**助记词导入电脑 MetaMask（账户列表 → 添加钱包 → 导入钱包），切到自己的账户。网站问连接哪个账户时，只勾这个账户。在手机上做，就把链接复制到 MetaMask 自带的浏览器里打开。下面的报价和页面核对于 2026-11-30 06:00 UTC。

1. **确认 ETH 到账**：在 `https://etherscan.io` 搜你的地址。
2. **买一点 HSK 当手续费**：打开 [Uniswap，0.003 ETH → HSK](https://app.uniswap.org/swap?chain=ethereum&inputCurrency=NATIVE&outputCurrency=0xe7c6bf469e97eeb0bfb74c8dbff5bd47d4c1c98a&value=0.003&field=input)。
   - 报价约 61 个 HSK，Uniswap 不收手续费。低于 55 个就先停下。
   - 链接里的 HSK 合约是 `0xe7c6bf469e97eeb0bfb74c8dbff5bd47d4c1c98a`。同名的假币很多，只认这个地址。
3. **换出 USDT**：打开 [Uniswap，0.06 ETH → USDT](https://app.uniswap.org/swap?chain=ethereum&inputCurrency=NATIVE&outputCurrency=0xdAC17F958D2ee523a2206206994597C13D831ec7&value=0.06&field=input)。
   - 报价约 100 USDT，合约是 `0xdAC17F958D2ee523a2206206994597C13D831ec7`。
   - 钱包里至少留 **0.003 ETH** 付后面的手续费。
   - 先买 HSK 再换 USDT：HSK 买不到就不要继续，没有 HSK 就没法在 HSK Chain 上发交易。
4. **用官方桥转到 HSK Chain**（Superbridge 提供，第一次打开要同意它的条款），方向是 **Ethereum → HSKChain**。
   1. 先转 [HSK](https://bridge.hashkeychain.net/?fromChainId=1&toChainId=177&tokenAddress=0xe7c6bf469e97eeb0bfb74c8dbff5bd47d4c1c98a)（全部）。要确认两笔交易：授权和转账。
   2. 在 `https://hsk.blockscout.com` 搜你的地址，看到 HSK 到账后，再转 [USDT](https://bridge.hashkeychain.net/?fromChainId=1&toChainId=177&tokenAddress=0xdAC17F958D2ee523a2206206994597C13D831ec7)，同样是授权和转账。数量填你要用的就行，建议 **50**，至少 25（引擎的最小订单是 20 USDT）；剩下的留在以太坊上，以后随时能再转。
   3. 以太坊确认后约 1 分钟到账（11/27–11/29 的几笔 HSK 是 58–66 秒，11/16 的两笔 USDT 是 62 秒）。
   4. 在 MetaMask 里切到 HSKChain，导入 USDT `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029`。网络和代币的设置见 [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md) 第 0.1 步。
5. **HSK 不够 50 个时**：在 `https://app.hskswap.com` 用几美元 USDT 换 HSK。这个池子很深。
6. 继续 [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md) 第 0.3 步：转 20 HSK 给机器人，所有者至少留 5 个，USDT 等合约部署后再存进去。

**费用。** 以太坊上大约 6 笔交易，11/30 的 Gas 价约 0.1 gwei，每笔约 0.1 美元。Uniswap 网页这两笔兑换不另收手续费（MetaMask 自带的兑换约收 0.875%）。加上交易所的提币手续费（免费到 0.005 ETH），合计约 1–9 美元。

## 时间表

| 美西时间 | 日本时间 | 谁 | 做什么 |
|---|---|---|---|
| 11/29（日）晚 | 11/30（一）白天 | 朋友 | 建 MetaMask、登记地址、银行转账、买 ETH |
| 11/29（日）晚 | 11/30（一）白天 | 你 | 电脑导入自己的钱包、填 `OWNER_ADDRESS`、生成机器人钱包 |
| 11/30（一） | 12/1（二） | 朋友 | 提到 MetaMask，先转 0.003 ETH 试，再转剩下的 |
| 11/30–12/1 | 12/1–12/2 | 你 | 换币、过桥、部署、存入、第一笔真实成交 |
| **12/1（二）12:00 前** | **12/2（三）05:00 前** | | ETH 还没到，就先用影子模式录视频，主网留到入选之后 |
| 12/2（三）18:00 | 12/3（四）11:00 | 你 | 内部截止 |
| 12/2（三）20:00 | 12/3（四）13:00 | | 官方截止 |

## 注意

- **收款地址必须来自你自己的助记词。** 别人给过你助记词的钱包，不要用来收款。
- 每一步都先核对网络。交易所 → MetaMask → 你，全程都是 **Ethereum 主网**，不要选 Arbitrum、Base、OP、Polygon 或 BSC。
- 地址只复制粘贴，不要手打。粘贴后核对前 6 位和后 4 位。
- 代币只认上面写的合约地址。以太坊和 HSK Chain 上都有同名的假币。
- 官方桥反方向（比赛后把钱提回以太坊）要等 7 天多：2026-11-30 查最近 10 笔完成的提款，最快 7.05 天，中间还要在以太坊上多确认两笔。所以 USDT 先少转，不够再补。
- 如果队友或朋友手里已经有 HSK Chain 上的 HSK，请他转 30 个给你，就可以跳过买 HSK 和桥 HSK 那两步。
- 有 SSN 的美国朋友也能走这条路：在 MetaMask 里刷卡买 ETH，直接发给你，你的步骤不变。

---

## For the friend (English)

Thanks for helping! The total is about ¥20,000 of ETH (about 0.076 ETH), sent to your friend's wallet. Every account stays yours.

1. Install MetaMask and create a new wallet. Write the recovery phrase on paper and keep it to yourself. Copy your address.
2. **Register that address first** on a Japanese exchange you already use (bitFlyer, bitbank, Coincheck, GMO Coin, SBI VC Trade…). Asset **ETH**, network **Ethereum**, private wallet (プライベートウォレット), owner 本人 (yourself). New addresses are often blocked for a while: GMO Coin blocks them for 24 hours after its review email, and Coincheck does not publish how long.
3. Deposit about **¥20,000 by bank transfer (銀行振込)** from your own bank account. Do not use クイック入金, convenience-store or ペイジー deposits: several exchanges lock the same amount of crypto for 7 days.
4. Buy ETH with all of it.
5. When the address is usable, withdraw the ETH to your MetaMask. GMO Coin's minimum is 0.1 ETH unless you send the full balance (全数量), so choose the full balance there.
6. In MetaMask (Ethereum network), tap **Send**:
   1. Send about **0.003 ETH** to your friend's address as a test.
   2. After they confirm it arrived, send the rest, keeping about 0.0005 ETH for the network fee.

Check that the network is Ethereum at every step. After pasting an address, compare its first 6 and last 4 characters.
