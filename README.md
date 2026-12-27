# Trading Learning Assistant

Hindi-first, browser-only trading education and manual market-analysis tool. It reads public Binance candle data, explains a small set of technical indicators, and calculates example stop-loss and take-profit levels. It does not place trades or provide personalized financial advice.

## Run locally

Open `index.html` in a modern browser, or start a local web server from this directory:

```bash
python3 -m http.server 8000
```

Then visit `http://localhost:8000`. Public market data requires an internet connection. The included demo mode works without one.

## Use

1. Enter a Binance spot pair such as `BTCUSDT`, or paste a Binance market URL containing that pair.
2. Choose a timeframe and select **Market analysis**.
3. Review the EMA/RSI/ATR-based trend summary, the rule-by-rule explanation for the current LONG/SHORT/WAIT view, example entry, stop, targets, and risk-size calculator.
4. Use the chart's nearest support and resistance overlays as approximate context. They are grouped from recent swing highs/lows and are not guaranteed reversal points.
5. Add a setup to the paper journal to track it manually. Journal data stays in that browser's local storage.

The screenshot control displays a local image for reference only; this version does not automatically read chart values from screenshots. Use a market pair/URL for calculated analysis.

## GitHub Pages

The workflow in `.github/workflows/deploy.yml` publishes the static app from the `main` branch. In the repository's **Settings → Pages → Build and deployment**, select **GitHub Actions** if it is not already selected. Subsequent pushes to `main` deploy automatically.

## Limitations

- Binance public spot candles only; no exchange credentials, order placement, or private account data.
- Technical rules are educational examples, not predictions. Markets can move against any setup; verify data and levels before making decisions.
- Stop/target examples use the most recently closed candle and a 1.5× ATR stop with a 2R target. A directional setup is shown only when EMA20/EMA50 and RSI rules align.
- Support/resistance marks are approximate clusters of recent pivot highs/lows; the chart may show only levels close to the visible price range.
- The app is client-side and uses Binance's public API, so availability and regional access depend on Binance and the browser.
