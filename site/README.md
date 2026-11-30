# Live evidence page

A static page that lets anyone check Nunchi's claims without installing anything. The visitor's browser reads everything itself:

- **Pool prices and trades** from HSK Chain mainnet through the public RPC (`slot0` and `Swap` events of the three main HSKSwap pools).
- **Exchange prices** from Binance (ETH, BTC) and Gate (HSK). These are the two exchanges whose public APIs a browser can call directly.
- **Nunchi's fills** from the `Executed` events of the `AgentExecutor` contract. Each fill's price is the one the contract recorded, and it is compared with the close of the last full one-minute exchange bar before its block.

It shows the gap between each pool and the exchange right now, the same gap over the last seven days, and every fill with its transaction link. There is no build step and no server of ours behind it.

## Preview

```
python3 -m http.server 8790 --directory site
```

Then open `http://127.0.0.1:8790/`.

## The contract

`CONFIG.executor` and `CONFIG.executorFromBlock` in `app.js` hold the mainnet contract and its deployment block (30,840,141), so the page lists every fill since deployment. With `executorFromBlock` set to null it lists the fills of the last seven days.

To look at an address without editing the file, add `?executor=0x…` to the URL. The page then labels everything as a preview of that address and makes no claim that it is Nunchi's.

## Publishing

Published at https://waydewan.github.io/HSK-Agent/. The folder is self-contained and uses relative paths, so any static host works. GitHub Pages cannot publish this folder from a branch (it accepts only the repository root or `/docs`), so the workflow `.github/workflows/pages.yml` uploads it. In the repository settings, set Pages → Source to **GitHub Actions** once.

## Limits

- The public RPC accepts `eth_getLogs` ranges of at most 5,000 blocks, so the first load makes about 60 small requests. Later refreshes read only new blocks.
- The page uses one exchange per asset, while the engine takes the median of several, so the two references can differ slightly. HSK trades thinly on Gate.
- The gap ignores the 0.3% pool fee and price impact. A fill's edge says how the fill compared with the exchange at that moment, not whether the position made money afterwards. A fill with no one-minute exchange bar shows a dash; no coarser bar stands in for it.
- A pool the page does not know still gets a row and a transaction link, without a price.
- The page scans each block once and does not re-scan after a chain reorganisation. Reloading it reads the window again.

`lib.js` holds the calculations and is covered by `engine/test/site.test.ts`.
