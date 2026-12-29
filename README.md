# Trading Learning Assistant

Hindi-first, browser-only trading education and manual market-analysis tool. It reads public Binance candle and aggregate-trade data, shows price-action context and a capped footprint view, and calculates example stop-loss and take-profit levels. It does not place trades or provide personalized financial advice.

## Run locally

Open `index.html` in a modern browser, or start a local web server from this directory:

```bash
python3 -m http.server 8000
```

Then visit `http://localhost:8000`. Public market data requires an internet connection. The included demo mode works without one.

## Use

1. Enter a Binance spot pair such as `BTCUSDT`, or paste a Binance market URL containing that pair.
2. Choose a timeframe and select **Market analysis**.
3. Switch the price display between a close/EMA line and OHLC candlesticks with shaded 3D-style facets. Compare the latest closed-candle close with the separate Binance live quote and its local fetch time. Toggle estimated equal-swing liquidity zones (BSL/SSL) on the chart. Review the EMA/RSI/ATR-based trend summary and its rule-by-rule LONG/SHORT/WAIT explanation.
4. Review approximate support/resistance, candlestick and SMC/ICT structure heuristics, plus a same-pair historical analogue. The analogue compares 20-candle close-return shapes from the loaded history and reports the next five candles' past move; it is not a backtest or forecast.
5. For live Binance analysis, inspect the footprint for the latest closed candle. It groups public aggregate trades by estimated price bucket and infers aggressor side from Binance's buyer-maker flag.
6. Browse or search the concept library, then save a setup to the paper journal. Before marking a trade **Open**, enter its actual fill price and quantity; the dashboard shows estimated unrealized P&L from Binance spot quotes, refreshed about once a minute while the page is open. Enter an exit price and mark it **Closed** to record realized P&L. Journal data stays in that browser's local storage.
7. Open **Alerts**, choose pair/timeframe/direction, enable browser notifications, and start monitoring. The app checks after each browser poll (about once a minute) while the tab remains open, showing the latest setup alert and a downloadable chart image.

The screenshot control displays a local image for reference only; this version does not automatically read chart values from screenshots. Use a market pair/URL for calculated analysis.

## GitHub Pages

The workflow in `.github/workflows/deploy.yml` publishes the static app from the `main` branch. In the repository's **Settings → Pages → Build and deployment**, select **GitHub Actions** if it is not already selected. Subsequent pushes to `main` deploy automatically.

## Limitations

- Binance public spot candles and aggregate trades only; no exchange credentials, order placement, or private account data.
- Technical rules are educational examples, not predictions. Markets can move against any setup; verify data and levels before making decisions.
- Stop/target examples use the most recently closed candle, a 1.5× ATR stop, and a final target at a minimum 2R. The app shows a directional setup/alert only when EMA20/EMA50 and RSI rules align and the nearest detected opposing support/resistance leaves at least 2R of room; otherwise it shows WAIT. The 1R level is an intermediate checkpoint, not a full-exit target. This approximate OHLC check cannot guarantee a realized 1:2 result; fees, slippage, gaps, and execution can change outcomes.
- Support/resistance and BSL/SSL liquidity marks are approximate clusters of recent pivot highs/lows; the chart may show only levels close to the visible price range. Liquidity marks do not reveal actual resting orders.
- Candle, double-top/bottom, head-and-shoulders, BOS, sweep, equal-swing, and FVG labels are OHLC heuristics; they do not verify institutional activity, unfilled orders, or a complete SMC/ICT methodology.
- Footprint uses up to 10,000 Binance aggregate trades for the latest closed candle. A cap-limited sample is labeled partial; it is exchange-specific and does not show the full market, hidden orders, or exact participant identity.
- Historical analogues search only the loaded 200 candles for one nearest normalized close-return shape and show its next five-candle move. A single historical match has no predictive guarantee.
- Browser alerts are client-side and work only while the page/tab is open. GitHub Pages cannot guarantee background delivery, push notifications, or monitoring when the browser/device is closed. Alert history is stored locally.
- Paper-trade P&L is an estimate in the pair's quote asset, not necessarily USD. It excludes fees, funding, leverage, slippage, and taxes; the dashboard does not connect to exchange accounts or place/track real orders.
- The app is client-side and uses Binance's public API, so availability and regional access depend on Binance and the browser.
