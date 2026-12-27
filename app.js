const form = document.querySelector("#analysis-form");
const marketInput = document.querySelector("#market-input");
const timeframeInput = document.querySelector("#timeframe");
const message = document.querySelector("#form-message");
const canvas = document.querySelector("#price-chart");
const context = canvas.getContext("2d");
const saveButton = document.querySelector("#save-trade");
const journalRows = document.querySelector("#journal-rows");
const emptyJournal = document.querySelector("#journal-empty");
const screenshotInput = document.querySelector("#screenshot-input");
const screenshotPreview = document.querySelector("#screenshot-preview");
const marketEndpoints = ["https://api.binance.com", "https://api.binance.us", "https://api1.binance.com"];
const footprintRows = document.querySelector("#footprint-rows");
let chartMode = "line";
let currentAnalysis = null;
let screenshotUrl = null;
let analysisSequence = 0;

const intervals = new Set(["15m", "1h", "4h", "1d"]);
const money = (value) => Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: value < 1 ? 6 : 2 }) : "—";
const footprintPrice = (value, step) => Number.isFinite(value)
  ? value.toLocaleString("en-US", { maximumFractionDigits: Math.max(2, Math.min(10, Math.ceil(-Math.log10(step)) + 1)) })
  : "—";

function extractSymbol(raw) {
  const input = raw.trim().toUpperCase();
  if (!input) throw new Error("Pair ya Binance market URL enter karein.");
  let candidate = input;
  if (input.includes("://")) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new Error("URL sahi format mein nahi hai.");
    }
    if (!/(^|\.)binance\.com$/i.test(parsed.hostname)) throw new Error("Filhaal sirf Binance market URL supported hai.");
    candidate = parsed.pathname.match(/\/([A-Z0-9_]{6,})\/?$/i)?.[1]
      || parsed.searchParams.get("symbol")
      || "";
  }
  candidate = candidate.replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z0-9]{6,20}$/.test(candidate)) throw new Error("Pair jaise BTCUSDT ya valid Binance market URL enter karein.");
  return candidate;
}

function ema(values, period) {
  const output = Array(values.length).fill(null);
  if (values.length < period) return output;
  const multiplier = 2 / (period + 1);
  let average = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  output[period - 1] = average;
  for (let index = period; index < values.length; index += 1) {
    average = (values[index] - average) * multiplier + average;
    output[index] = average;
  }
  return output;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    gain += Math.max(change, 0);
    loss += Math.max(-change, 0);
  }
  gain /= period;
  loss /= period;
  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

function atr(candles, period = 14) {
  if (candles.length <= period) return null;
  const ranges = [];
  for (let index = 1; index < candles.length; index += 1) {
    const candle = candles[index];
    ranges.push(Math.max(candle.high - candle.low, Math.abs(candle.high - candles[index - 1].close), Math.abs(candle.low - candles[index - 1].close)));
  }
  return ranges.slice(-period).reduce((sum, value) => sum + value, 0) / period;
}

function findKeyLevels(candles, price, volatility) {
  const start = Math.max(2, candles.length - 120);
  const tolerance = Math.max(volatility * 0.4, price * 0.0005);
  const pivots = [];
  for (let index = start; index < candles.length - 2; index += 1) {
    const current = candles[index];
    const neighbors = candles.slice(index - 2, index + 3);
    if (neighbors.every((candle, offset) => offset === 2 || current.low < candle.low)) {
      pivots.push({ type: "support", price: current.low });
    }
    if (neighbors.every((candle, offset) => offset === 2 || current.high > candle.high)) {
      pivots.push({ type: "resistance", price: current.high });
    }
  }

  const clusters = [];
  for (const pivot of pivots) {
    const cluster = clusters.find((item) => item.type === pivot.type && Math.abs(item.price - pivot.price) <= tolerance);
    if (cluster) {
      cluster.price = (cluster.price * cluster.touches + pivot.price) / (cluster.touches + 1);
      cluster.touches += 1;
    } else {
      clusters.push({ ...pivot, touches: 1 });
    }
  }
  const select = (type, isRelevant) => {
    const candidates = clusters.filter((item) => item.type === type && isRelevant(item.price));
    const repeated = candidates.filter((item) => item.touches > 1);
    return (repeated.length ? repeated : candidates)
      .sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price))
      .slice(0, 2)
      .map((item) => ({ ...item, distance: Math.abs(item.price - price), atrDistance: volatility > 0 ? Math.abs(item.price - price) / volatility : Infinity }));
  };
  return {
    supports: select("support", (level) => level < price),
    resistances: select("resistance", (level) => level > price),
  };
}

function analyze(candles, symbol, interval, source) {
  if (candles.length < 60) throw new Error("Analysis ke liye kam se kam 60 candles zaroori hain.");
  const closes = candles.map((candle) => candle.close);
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const last = closes.length - 1;
  const latestRsi = rsi(closes);
  const latestAtr = atr(candles);
  if (latestRsi === null || latestAtr === null) throw new Error("Indicators calculate nahi ho sake. Doosra timeframe try karein.");
  const isBullish = ema20[last] > ema50[last] && latestRsi >= 50 && latestRsi < 70;
  const isBearish = ema20[last] < ema50[last] && latestRsi <= 50 && latestRsi > 30;
  const direction = isBullish ? "LONG" : isBearish ? "SHORT" : "WAIT";
  const entry = closes[last];
  const stopDistance = latestAtr * 1.5;
  const stop = direction === "LONG" ? entry - stopDistance : direction === "SHORT" ? entry + stopDistance : null;
  const sign = direction === "LONG" ? 1 : -1;
  const keyLevels = findKeyLevels(candles, entry, latestAtr);
  return { candles, symbol, interval, source, closes, ema20, ema50, rsi: latestRsi, atr: latestAtr, entry, direction, stop, target1: stop === null ? null : entry + sign * stopDistance, target2: stop === null ? null : entry + sign * stopDistance * 2, keyLevels, time: candles[last].time };
}

async function fetchMarket(symbol, interval) {
  const query = new URLSearchParams({ symbol, interval, limit: "200" });
  let rows = null;
  let lastStatus = null;
  for (const baseUrl of marketEndpoints) {
    try {
      const response = await fetch(`${baseUrl}/api/v3/klines?${query}`);
      lastStatus = response.status;
      if (response.ok) {
        rows = await response.json();
        break;
      }
    } catch {
      // Try the next public Binance endpoint.
    }
  }
  if (!Array.isArray(rows)) {
    if (lastStatus === 400) throw new Error("Binance par yeh spot pair nahi mila. Pair spelling check karein.");
    throw new Error("Live market data abhi available nahi hai. Internet/Binance access check karein ya Demo data dekhein.");
  }
  if (!Array.isArray(rows)) throw new Error("Binance se anjaan response mila.");
  let candles = rows.map((row) => ({ time: row[0], closeTime: row[6], open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) }));
  const now = Date.now();
  if (candles.length && candles[candles.length - 1].closeTime > now) candles = candles.slice(0, -1);
  if (candles.some((candle) => !Number.isFinite(candle.close) || !Number.isFinite(candle.high) || !Number.isFinite(candle.low))) {
    throw new Error("Market data mein invalid candle mili.");
  }
  return candles;
}

function findSwings(candles, fromIndex = 2) {
  const highs = [];
  const lows = [];
  for (let index = fromIndex; index < candles.length - 2; index += 1) {
    const current = candles[index];
    const neighbors = candles.slice(index - 2, index + 3);
    if (neighbors.every((candle, offset) => offset === 2 || current.high > candle.high)) highs.push({ index, price: current.high });
    if (neighbors.every((candle, offset) => offset === 2 || current.low < candle.low)) lows.push({ index, price: current.low });
  }
  return { highs, lows };
}

function detectPricePatterns(analysis) {
  const candles = analysis.candles;
  const last = candles.at(-1);
  const previous = candles.at(-2);
  const beforePrevious = candles.at(-3);
  const candlePatterns = [];
  const structurePatterns = [];
  const range = Math.max(last.high - last.low, Number.EPSILON);
  const body = Math.abs(last.close - last.open);
  const upperWick = last.high - Math.max(last.open, last.close);
  const lowerWick = Math.min(last.open, last.close) - last.low;

  if (body / range <= 0.1) candlePatterns.push({ title: "Doji", detail: "Open aur close paas hain — indecision ka candle-shape, reversal proof nahi." });
  if (previous.close < previous.open && last.close > last.open && last.open <= previous.close && last.close >= previous.open) {
    candlePatterns.push({ title: "Bullish engulfing", detail: "Latest bullish body ne previous bearish body ko cover kiya." });
  }
  if (previous.close > previous.open && last.close < last.open && last.open >= previous.close && last.close <= previous.open) {
    candlePatterns.push({ title: "Bearish engulfing", detail: "Latest bearish body ne previous bullish body ko cover kiya." });
  }
  const middleRange = Math.max(previous.high - previous.low, Number.EPSILON);
  const firstBodyMidpoint = (beforePrevious.open + beforePrevious.close) / 2;
  if (beforePrevious.close < beforePrevious.open && Math.abs(previous.close - previous.open) / middleRange < 0.35
    && last.close > last.open && last.close > firstBodyMidpoint) {
    candlePatterns.push({ title: "Morning-star-like sequence", detail: "Bearish candle, small middle candle aur stronger bullish close ka 3-candle heuristic." });
  }
  if (beforePrevious.close > beforePrevious.open && Math.abs(previous.close - previous.open) / middleRange < 0.35
    && last.close < last.open && last.close < firstBodyMidpoint) {
    candlePatterns.push({ title: "Evening-star-like sequence", detail: "Bullish candle, small middle candle aur stronger bearish close ka 3-candle heuristic." });
  }
  if (body > 0 && lowerWick >= body * 2 && upperWick <= body) {
    candlePatterns.push({ title: last.close >= last.open ? "Hammer-like candle" : "Hanging-man-like candle", detail: "Long lower wick buyers ki rejection dikha sakti hai; trend context zaroori hai." });
  }
  if (body > 0 && upperWick >= body * 2 && lowerWick <= body) {
    candlePatterns.push({ title: last.close <= last.open ? "Shooting-star-like candle" : "Inverted-hammer-like candle", detail: "Long upper wick higher prices ki rejection dikha sakti hai." });
  }
  if (!candlePatterns.length) candlePatterns.push({ title: "Koi clear single-candle pattern nahi", detail: "Recent candle shapes common simple rules se match nahi hue." });

  const { highs, lows } = findSwings(candles, Math.max(2, candles.length - 100));
  const prior = candles.slice(-21, -1);
  const priorHigh = Math.max(...prior.map((candle) => candle.high));
  const priorLow = Math.min(...prior.map((candle) => candle.low));
  if (last.close > priorHigh) {
    structurePatterns.push({ title: "Bullish BOS candidate", detail: `Close ne pichhle 20 candles ka high ${money(priorHigh)} paar kiya.` });
    if (analysis.ema20.at(-2) < analysis.ema50.at(-2)) {
      structurePatterns.push({ title: "Possible bullish CHoCH", detail: "Recent EMA context bearish tha aur close ne prior range high break kiya; structure shift confirm nahi." });
    }
    const bullishBlock = candles.slice(-6, -1).reverse().find((candle) => candle.close < candle.open);
    if (bullishBlock) {
      structurePatterns.push({ title: "Bullish order-block candidate", detail: `Break se pehle ki opposite candle zone ${money(bullishBlock.low)}–${money(bullishBlock.high)} hai; institutional orders ka proof nahi.` });
    }
  }
  else if (last.high > priorHigh && last.close < priorHigh) structurePatterns.push({ title: "Buy-side sweep candidate", detail: `High ${money(last.high)} ne prior high ${money(priorHigh)} sweep kiya, par close wapas neeche raha.` });
  if (last.close < priorLow) {
    structurePatterns.push({ title: "Bearish BOS candidate", detail: `Close ne pichhle 20 candles ka low ${money(priorLow)} toda.` });
    if (analysis.ema20.at(-2) > analysis.ema50.at(-2)) {
      structurePatterns.push({ title: "Possible bearish CHoCH", detail: "Recent EMA context bullish tha aur close ne prior range low break kiya; structure shift confirm nahi." });
    }
    const bearishBlock = candles.slice(-6, -1).reverse().find((candle) => candle.close > candle.open);
    if (bearishBlock) {
      structurePatterns.push({ title: "Bearish order-block candidate", detail: `Break se pehle ki opposite candle zone ${money(bearishBlock.low)}–${money(bearishBlock.high)} hai; institutional orders ka proof nahi.` });
    }
  }
  else if (last.low < priorLow && last.close > priorLow) structurePatterns.push({ title: "Sell-side sweep candidate", detail: `Low ${money(last.low)} ne prior low ${money(priorLow)} sweep kiya, par close wapas upar raha.` });
  const rangeMidpoint = (priorHigh + priorLow) / 2;
  structurePatterns.push({
    title: `20-candle range · ${last.close >= rangeMidpoint ? "premium" : "discount"} half`,
    detail: `Range midpoint ${money(rangeMidpoint)} hai. Premium/discount label isi local range par based hai; range choice badalne se label badal sakta hai.`,
  });

  const levelTolerance = Math.max(analysis.atr * 0.35, analysis.entry * 0.0005);
  const lastTwoHighs = highs.slice(-2);
  const lastTwoLows = lows.slice(-2);
  if (lastTwoHighs.length === 2 && lastTwoHighs[1].index - lastTwoHighs[0].index >= 4
    && Math.abs(lastTwoHighs[1].price - lastTwoHighs[0].price) <= levelTolerance) {
    structurePatterns.push({ title: "Equal highs · buy-side liquidity area", detail: `Do swing highs ${money(lastTwoHighs[0].price)} aur ${money(lastTwoHighs[1].price)} paas hain; exact stop orders visible nahi hote.` });
    if (last.close < Math.min(lastTwoHighs[0].price, lastTwoHighs[1].price)) {
      structurePatterns.push({ title: "Possible double top", detail: "Similar swing highs ke baad close neeche hai; neckline/breakout confirmation is heuristic mein include nahi." });
    }
  }
  if (lastTwoLows.length === 2 && lastTwoLows[1].index - lastTwoLows[0].index >= 4
    && Math.abs(lastTwoLows[1].price - lastTwoLows[0].price) <= levelTolerance) {
    structurePatterns.push({ title: "Equal lows · sell-side liquidity area", detail: `Do swing lows ${money(lastTwoLows[0].price)} aur ${money(lastTwoLows[1].price)} paas hain; ye estimated zone hai.` });
    if (last.close > Math.max(lastTwoLows[0].price, lastTwoLows[1].price)) {
      structurePatterns.push({ title: "Possible double bottom", detail: "Similar swing lows ke baad close upar hai; neckline/breakout confirmation is heuristic mein include nahi." });
    }
  }
  const lastThreeHighs = highs.slice(-3);
  if (lastThreeHighs.length === 3 && lastThreeHighs[1].price > Math.max(lastThreeHighs[0].price, lastThreeHighs[2].price) + levelTolerance
    && Math.abs(lastThreeHighs[0].price - lastThreeHighs[2].price) <= levelTolerance * 2) {
    structurePatterns.push({ title: "Possible head-and-shoulders shape", detail: "Three recent swing highs shoulder-head-shoulder jaisi hain; neckline aur volume confirmation inspect karein." });
  }
  const lastThreeLows = lows.slice(-3);
  if (lastThreeLows.length === 3 && lastThreeLows[1].price < Math.min(lastThreeLows[0].price, lastThreeLows[2].price) - levelTolerance
    && Math.abs(lastThreeLows[0].price - lastThreeLows[2].price) <= levelTolerance * 2) {
    structurePatterns.push({ title: "Possible inverse head-and-shoulders shape", detail: "Three recent swing lows inverse pattern jaisi hain; neckline aur volume confirmation inspect karein." });
  }
  if (candles.length >= 3) {
    const first = candles.at(-3);
    const third = candles.at(-1);
    if (first.high < third.low) structurePatterns.push({ title: "Bullish FVG candidate", detail: `3-candle gap ${money(first.high)}–${money(third.low)}. Gap fill hona zaroori nahi.` });
    if (first.low > third.high) structurePatterns.push({ title: "Bearish FVG candidate", detail: `3-candle gap ${money(third.high)}–${money(first.low)}. Gap fill hona zaroori nahi.` });
  }
  if (!structurePatterns.length) structurePatterns.push({ title: "Clear structure trigger nahi mila", detail: "Recent 20-candle break, sweep, equal swing ya 3-candle gap rule match nahi hua." });
  return { candlePatterns, structurePatterns };
}

function findHistoricalAnalogue(analysis, windowSize = 20, outcomeBars = 5) {
  const closes = analysis.closes;
  const currentStart = closes.length - windowSize;
  const latestReturns = [];
  for (let index = currentStart + 1; index < closes.length; index += 1) {
    latestReturns.push(closes[index] / closes[index - 1] - 1);
  }
  const scale = (values) => Math.sqrt(values.reduce((sum, value) => sum + value ** 2, 0) / values.length) || 1e-8;
  const currentScale = scale(latestReturns);
  let best = null;
  const lastCandidateStart = currentStart - windowSize - outcomeBars;
  for (let start = 0; start <= lastCandidateStart; start += 1) {
    const returns = [];
    for (let index = start + 1; index < start + windowSize; index += 1) returns.push(closes[index] / closes[index - 1] - 1);
    const candidateScale = scale(returns);
    const distance = Math.sqrt(returns.reduce((sum, value, index) => sum + ((value / candidateScale) - (latestReturns[index] / currentScale)) ** 2, 0) / returns.length);
    if (!best || distance < best.distance) {
      const matchEnd = start + windowSize - 1;
      const outcome = (closes[matchEnd + outcomeBars] / closes[matchEnd] - 1) * 100;
      best = { start, matchEnd, distance, outcome, time: analysis.candles[start].time };
    }
  }
  return best;
}

async function fetchTradeFootprint(analysis) {
  const candle = analysis.candles.at(-1);
  const maxPages = 10;
  const pageSize = 1000;
  let trades = [];
  let endpoint = null;
  let nextTradeId = null;
  let reachedCandleEnd = false;
  for (let page = 0; page < maxPages; page += 1) {
    let response = null;
    const endpoints = endpoint ? [endpoint] : marketEndpoints;
    for (const baseUrl of endpoints) {
      const query = new URLSearchParams({ symbol: analysis.symbol, limit: String(pageSize) });
      if (nextTradeId === null) {
        query.set("startTime", String(candle.time));
        query.set("endTime", String(candle.closeTime));
      } else {
        query.set("fromId", String(nextTradeId));
      }
      try {
        const result = await fetch(`${baseUrl}/api/v3/aggTrades?${query}`);
        if (result.ok) {
          response = await result.json();
          endpoint = baseUrl;
          break;
        }
      } catch {
        // Try the next public Binance endpoint.
      }
    }
    if (!Array.isArray(response)) throw new Error("Binance trade-level footprint data abhi available nahi hai.");
    const pageTrades = response
      .filter((trade) => trade[5] >= candle.time && trade[5] <= candle.closeTime)
      .map((trade) => ({ id: trade[0], price: Number(trade[1]), quantity: Number(trade[2]), time: trade[5], buyerIsMaker: trade[6] }));
    trades = trades.concat(pageTrades);
    const lastTrade = response.at(-1);
    if (!lastTrade || lastTrade[5] >= candle.closeTime || response.length < pageSize) {
      reachedCandleEnd = true;
      break;
    }
    nextTradeId = Number(lastTrade[0]) + 1;
  }
  if (!trades.length) throw new Error("Selected closed candle mein aggregate trade sample nahi mila.");
  const step = Math.max(analysis.atr / 20, analysis.entry * 0.00001);
  const buckets = new Map();
  let buyTotal = 0;
  let sellTotal = 0;
  for (const trade of trades) {
    const bucketPrice = Math.floor(trade.price / step) * step;
    const bucket = buckets.get(bucketPrice) || { price: bucketPrice, buy: 0, sell: 0 };
    if (trade.buyerIsMaker) {
      bucket.sell += trade.quantity;
      sellTotal += trade.quantity;
    } else {
      bucket.buy += trade.quantity;
      buyTotal += trade.quantity;
    }
    buckets.set(bucketPrice, bucket);
  }
  return {
    trades: trades.length,
    buyTotal,
    sellTotal,
    buckets: [...buckets.values()].sort((a, b) => b.price - a.price),
    complete: reachedCandleEnd,
    from: trades[0].time,
    to: trades.at(-1).time,
    step,
  };
}

function renderChart(analysis) {
  const bounds = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(bounds.width * ratio));
  canvas.height = Math.max(1, Math.floor(bounds.height * ratio));
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  const width = bounds.width;
  const height = bounds.height;
  context.clearRect(0, 0, width, height);
  const start = Math.max(0, analysis.closes.length - 80);
  const series = analysis.closes.slice(start);
  const visible20 = analysis.ema20.slice(start);
  const visible50 = analysis.ema50.slice(start);
  const visibleCandles = analysis.candles.slice(start);
  const all = series.concat(visible20.filter(Number.isFinite), visible50.filter(Number.isFinite));
  const dataMin = Math.min(...all);
  const dataMax = Math.max(...all);
  const dataSpread = Math.max(dataMax - dataMin, dataMax * 0.001);
  const levels = [...analysis.keyLevels.supports, ...analysis.keyLevels.resistances]
    .filter((level) => level.price >= dataMin - dataSpread * 0.25 && level.price <= dataMax + dataSpread * 0.25);
  const min = Math.min(dataMin, ...levels.map((level) => level.price));
  const max = Math.max(dataMax, ...levels.map((level) => level.price));
  const spread = Math.max(max - min, max * 0.001);
  const left = 4;
  const right = Math.max(left + 1, width - 102);
  const top = 9;
  const bottom = height - 13;
  const x = (index) => left + (right - left) * index / Math.max(1, series.length - 1);
  const y = (value) => bottom - (value - min + spread * 0.05) / (spread * 1.1) * (bottom - top);
  context.strokeStyle = "#202b34";
  context.lineWidth = 1;
  for (let line = 0; line < 4; line += 1) {
    const lineY = top + (bottom - top) * line / 3;
    context.beginPath(); context.moveTo(left, lineY); context.lineTo(right, lineY); context.stroke();
  }
  const drawSeries = (values, color, lineWidth) => {
    context.beginPath(); context.strokeStyle = color; context.lineWidth = lineWidth;
    let started = false;
    values.forEach((value, index) => {
      if (!Number.isFinite(value)) return;
      if (!started) { context.moveTo(x(index), y(value)); started = true; }
      else context.lineTo(x(index), y(value));
    });
    context.stroke();
  };
  if (chartMode === "candles") {
    const candleWidth = Math.max(1, Math.min(7, (right - left) / visibleCandles.length * 0.62));
    visibleCandles.forEach((candle, index) => {
      const center = x(index);
      const bullish = candle.close >= candle.open;
      const color = bullish ? "#a8f0c2" : "#ff8585";
      const openY = y(candle.open);
      const closeY = y(candle.close);
      context.strokeStyle = color;
      context.fillStyle = color;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(center, y(candle.high));
      context.lineTo(center, y(candle.low));
      context.stroke();
      context.fillRect(center - candleWidth / 2, Math.min(openY, closeY), candleWidth, Math.max(1, Math.abs(closeY - openY)));
    });
  } else {
    drawSeries(series, "#d4e2dc", 1.5);
  }
  drawSeries(visible20, "#a8f0c2", 1.4);
  drawSeries(visible50, "#eeb27c", 1.2);
  for (const level of levels) {
    const lineY = y(level.price);
    const support = level.type === "support";
    context.save();
    context.setLineDash([4, 4]);
    context.strokeStyle = support ? "#72d9a0" : "#ff9292";
    context.globalAlpha = 0.8;
    context.beginPath();
    context.moveTo(left, lineY);
    context.lineTo(right, lineY);
    context.stroke();
    context.restore();
    context.fillStyle = support ? "#a8f0c2" : "#ffb0a7";
    context.font = "10px monospace";
    context.textBaseline = "middle";
    context.fillText(`${support ? "S" : "R"} ${money(level.price)}`, right + 7, lineY);
  }
}

function renderReasoning(analysis) {
  const bullishTrend = analysis.ema20.at(-1) > analysis.ema50.at(-1);
  const trendAligned = analysis.direction === "WAIT" || (analysis.direction === "LONG" ? bullishTrend : !bullishTrend);
  const rsiAligned = bullishTrend
    ? analysis.rsi >= 50 && analysis.rsi < 70
    : analysis.rsi <= 50 && analysis.rsi > 30;
  const reasons = [
    {
      passed: trendAligned,
      title: `EMA trend ${bullishTrend ? "bullish" : "bearish"}`,
      detail: `EMA 20 ${money(analysis.ema20.at(-1))} ${bullishTrend ? "EMA 50 ke upar" : "EMA 50 ke neeche"} (${money(analysis.ema50.at(-1))}) hai.`,
    },
    {
      passed: rsiAligned,
      title: `RSI ${analysis.rsi.toFixed(1)}`,
      detail: analysis.direction === "LONG"
        ? "Long rule ke liye RSI 50–70 ke beech hona chahiye."
        : analysis.direction === "SHORT"
          ? "Short rule ke liye RSI 30–50 ke beech hona chahiye."
          : bullishTrend
            ? "Long rule ko RSI 50–70 chahiye; 70+ par rules WAIT dikhate hain."
            : "Short rule ko RSI 30–50 chahiye; 30 se neeche par rules WAIT dikhate hain.",
    },
    {
      passed: true,
      title: `ATR-based risk distance ${money(analysis.atr * 1.5)}`,
      detail: `Example stop distance 1.5 × ATR (${money(analysis.atr)}) se nikala gaya hai; volatility badalne par yeh bhi badalta hai.`,
    },
  ];
  const nearestResistance = analysis.keyLevels.resistances[0];
  const nearestSupport = analysis.keyLevels.supports[0];
  const nearbyLevel = analysis.direction === "LONG"
    ? nearestResistance
    : analysis.direction === "SHORT"
      ? nearestSupport
      : [nearestSupport, nearestResistance].filter(Boolean).sort((a, b) => a.distance - b.distance)[0];
  if (nearbyLevel) {
    const levelName = nearbyLevel.type === "support" ? "Support" : "Resistance";
    reasons.push({
      passed: nearbyLevel.atrDistance > 1,
      title: `${levelName} ${nearbyLevel.atrDistance.toFixed(1)} ATR door`,
      detail: `${money(nearbyLevel.price)} par recent swing level mila. Paas ka level price ko rok sakta hai; yeh sirf context hai, confirmation nahi.`,
    });
  } else {
    reasons.push({
      passed: true,
      title: "Nearby swing context",
      detail: "Recent candles se clear nearby support/resistance nahi mila; chart par marked levels approximate hain.",
    });
  }
  const list = document.querySelector("#reason-list");
  list.replaceChildren();
  for (const reason of reasons) {
    const item = document.createElement("li");
    item.className = reason.passed ? "reason-pass" : "reason-fail";
    const title = document.createElement("strong");
    title.textContent = `${reason.passed ? "✓" : "×"} ${reason.title}`;
    const detail = document.createElement("span");
    detail.textContent = reason.detail;
    item.append(title, detail);
    list.append(item);
  }
}

function renderPatternList(selector, items) {
  const container = document.querySelector(selector);
  container.replaceChildren();
  for (const item of items) {
    const card = document.createElement("div");
    card.className = "pattern-item";
    const title = document.createElement("strong");
    title.textContent = item.title;
    const detail = document.createElement("p");
    detail.textContent = item.detail;
    card.append(title, detail);
    container.append(card);
  }
}

function renderMarketContext(analysis) {
  const patterns = detectPricePatterns(analysis);
  renderPatternList("#candle-patterns", patterns.candlePatterns);
  renderPatternList("#structure-patterns", patterns.structurePatterns);
  const match = findHistoricalAnalogue(analysis);
  const container = document.querySelector("#historical-match");
  container.replaceChildren();
  if (!match) {
    const note = document.createElement("p");
    note.textContent = "Comparison ke liye enough non-overlapping history nahi hai.";
    container.append(note);
    return;
  }
  const date = document.createElement("strong");
  date.textContent = new Date(match.time).toLocaleString();
  const result = document.createElement("p");
  const sign = match.outcome > 0 ? "+" : "";
  result.textContent = `Us 20-candle close-return shape ke baad agle 5 candles mein ${sign}${match.outcome.toFixed(2)}% move hua tha.`;
  const caution = document.createElement("small");
  caution.textContent = `Nearest historical match · normalized shape distance ${match.distance.toFixed(2)} · past result prediction nahi hai.`;
  container.append(date, result, caution);
}

function resetFootprint(messageText, badgeText = "WAITING") {
  document.querySelector("#footprint-badge").textContent = badgeText;
  document.querySelector("#footprint-badge").classList.remove("live", "partial");
  document.querySelector("#footprint-caption").textContent = messageText;
  document.querySelector("#flow-buy").textContent = "—";
  document.querySelector("#flow-sell").textContent = "—";
  document.querySelector("#flow-delta").textContent = "—";
  footprintRows.replaceChildren();
  document.querySelector("#footprint-empty").hidden = false;
}

function renderFootprint(analysis, flow) {
  const badge = document.querySelector("#footprint-badge");
  badge.textContent = flow.complete ? "CANDLE COVERED" : "PARTIAL SAMPLE";
  badge.classList.toggle("live", flow.complete);
  badge.classList.toggle("partial", !flow.complete);
  const from = new Date(flow.from).toLocaleTimeString();
  const to = new Date(flow.to).toLocaleTimeString();
  document.querySelector("#footprint-caption").textContent =
    `${analysis.symbol} ${analysis.interval.toUpperCase()} closed candle · ${flow.trades.toLocaleString()} aggregate trades · price bucket ~${footprintPrice(flow.step, flow.step)} · ${from}–${to}${flow.complete ? "" : " · 10,000 trade page cap reached; partial data"}`;
  const delta = flow.buyTotal - flow.sellTotal;
  document.querySelector("#flow-buy").textContent = money(flow.buyTotal);
  document.querySelector("#flow-sell").textContent = money(flow.sellTotal);
  const deltaElement = document.querySelector("#flow-delta");
  deltaElement.textContent = `${delta > 0 ? "+" : ""}${money(delta)}`;
  deltaElement.className = delta >= 0 ? "flow-positive" : "flow-negative";
  const maxVolume = Math.max(...flow.buckets.map((bucket) => bucket.buy + bucket.sell));
  footprintRows.replaceChildren();
  for (const bucket of flow.buckets.slice(0, 24)) {
    const row = document.createElement("tr");
    const imbalance = bucket.buy >= bucket.sell * 3 && bucket.buy > 0
      ? "BUY 3:1"
      : bucket.sell >= bucket.buy * 3 && bucket.sell > 0
        ? "SELL 3:1"
        : "—";
    const values = [
      footprintPrice(bucket.price, flow.step),
      money(bucket.buy),
      money(bucket.sell),
      `${bucket.buy - bucket.sell > 0 ? "+" : ""}${money(bucket.buy - bucket.sell)}`,
      imbalance,
    ];
    for (const [index, value] of values.entries()) {
      const cell = document.createElement("td");
      cell.textContent = value;
      if (index === 1) cell.className = "flow-positive";
      if (index === 2) cell.className = "flow-negative";
      if (index === 3) cell.className = bucket.buy >= bucket.sell ? "flow-positive" : "flow-negative";
      if (index === 4 && imbalance !== "—") cell.className = imbalance.startsWith("BUY") ? "flow-positive" : "flow-negative";
      if (index === 1 || index === 2) {
        const bar = document.createElement("span");
        bar.className = `flow-bar ${index === 1 ? "buy-bar" : "sell-bar"}`;
        bar.style.width = `${Math.max(2, (index === 1 ? bucket.buy : bucket.sell) / maxVolume * 100)}%`;
        cell.append(bar);
      }
      row.append(cell);
    }
    footprintRows.append(row);
  }
  document.querySelector("#footprint-empty").hidden = true;
}

function renderAnalysis(analysis) {
  currentAnalysis = analysis;
  document.querySelector("#result-symbol").childNodes[0].textContent = analysis.symbol;
  document.querySelector("#result-timeframe").textContent = `· ${analysis.interval.toUpperCase()}`;
  const badge = document.querySelector("#data-badge");
  badge.textContent = analysis.source === "live" ? "BINANCE PUBLIC DATA" : "DEMO";
  badge.classList.toggle("live", analysis.source === "live");
  document.querySelector("#chart-updated").textContent = analysis.source === "live"
    ? `Closed candle · ${new Date(analysis.time).toLocaleString()}`
    : "Illustrative demo data";
  document.querySelector("#metric-price").textContent = money(analysis.entry);
  document.querySelector("#metric-rsi").textContent = analysis.rsi.toFixed(1);
  document.querySelector("#metric-atr").textContent = money(analysis.atr);
  const trend = analysis.ema20.at(-1) > analysis.ema50.at(-1);
  const trendElement = document.querySelector("#metric-trend");
  trendElement.textContent = trend ? "Bullish ↑" : "Bearish ↓";
  trendElement.style.color = trend ? "var(--green)" : "var(--red)";
  const label = document.querySelector("#setup-label");
  const setupIcon = document.querySelector("#setup-icon");
  const setupTitle = document.querySelector("#setup-title");
  const reason = document.querySelector("#setup-reason");
  label.className = "setup-label";
  setupIcon.textContent = analysis.direction === "WAIT" ? "◎" : analysis.direction === "LONG" ? "↗" : "↘";
  label.textContent = analysis.direction === "WAIT" ? "WAIT / NO SETUP" : `${analysis.direction} BIAS · RULES ALIGNED`;
  if (analysis.direction !== "WAIT") label.classList.add(analysis.direction === "LONG" ? "bullish" : "bearish");
  setupTitle.textContent = analysis.direction === "LONG" ? "Bullish momentum aligned" : analysis.direction === "SHORT" ? "Bearish momentum aligned" : "Rules align nahi hue";
  reason.textContent = analysis.direction === "LONG"
    ? `EMA 20 (${money(analysis.ema20.at(-1))}) EMA 50 (${money(analysis.ema50.at(-1))}) ke upar hai aur RSI ${analysis.rsi.toFixed(1)} hai. Yeh rule-based bullish context hai — confirmation nahi.`
    : analysis.direction === "SHORT"
      ? `EMA 20 (${money(analysis.ema20.at(-1))}) EMA 50 (${money(analysis.ema50.at(-1))}) ke neeche hai aur RSI ${analysis.rsi.toFixed(1)} hai. Yeh rule-based bearish context hai — confirmation nahi.`
      : `EMA trend aur RSI (${analysis.rsi.toFixed(1)}) ek saath directional setup support nahi karte. Behtar ho sakta hai wait karein; zabardasti entry nahi.`;
  renderReasoning(analysis);
  const support = analysis.keyLevels.supports[0];
  const resistance = analysis.keyLevels.resistances[0];
  document.querySelector("#nearest-support").textContent = support
    ? `${money(support.price)} · ${support.atrDistance.toFixed(1)} ATR neeche · ${support.touches} touch${support.touches === 1 ? "" : "es"}`
    : "Recent swing low nahi mila";
  document.querySelector("#nearest-resistance").textContent = resistance
    ? `${money(resistance.price)} · ${resistance.atrDistance.toFixed(1)} ATR upar · ${resistance.touches} touch${resistance.touches === 1 ? "" : "es"}`
    : "Recent swing high nahi mila";
  renderMarketContext(analysis);
  document.querySelector("#level-entry").textContent = money(analysis.entry);
  document.querySelector("#level-stop").textContent = analysis.stop === null ? "—" : money(analysis.stop);
  document.querySelector("#level-target1").textContent = analysis.target1 === null ? "—" : money(analysis.target1);
  document.querySelector("#level-target2").textContent = analysis.target2 === null ? "—" : money(analysis.target2);
  saveButton.disabled = analysis.direction === "WAIT";
  document.querySelector("#chart-empty").hidden = true;
  renderChart(analysis);
  updatePositionSize();
}

function demoCandles() {
  const candles = [];
  for (let index = 0; index < 200; index += 1) {
    const base = 61000 + index * 22 + Math.sin(index / 7) * 420 + Math.sin(index / 17) * 280;
    const close = base + Math.sin(index * 1.91) * 85;
    candles.push({ time: Date.now() - (200 - index) * 3600000, open: close - 70, high: close + 145, low: close - 175, close });
  }
  return candles;
}

function showError(error) {
  message.textContent = error instanceof Error ? error.message : "Anjaan error aaya. Dobara try karein.";
  message.className = "form-message error";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const requestId = ++analysisSequence;
  message.textContent = "Market data load ho raha hai…";
  message.className = "form-message";
  resetFootprint("Market candles load hone ka intezaar…", "LOADING");
  saveButton.disabled = true;
  const analyzeButton = form.querySelector(".analyze-button");
  const analyzeButtonLabel = document.querySelector("#analyze-button-label");
  analyzeButton.classList.add("loading");
  analyzeButtonLabel.textContent = "Loading";
  try {
    const symbol = extractSymbol(marketInput.value);
    const interval = timeframeInput.value;
    if (!intervals.has(interval)) throw new Error("Timeframe supported nahi hai.");
    const candles = await fetchMarket(symbol, interval);
    if (requestId !== analysisSequence) return;
    const analysis = analyze(candles, symbol, interval, "live");
    renderAnalysis(analysis);
    message.textContent = "";
    message.className = "form-message success";
    resetFootprint("Binance aggregate trade flow load ho raha hai…", "LOADING");
    try {
      const footprint = await fetchTradeFootprint(analysis);
      if (requestId === analysisSequence) renderFootprint(analysis, footprint);
    } catch (error) {
      if (requestId === analysisSequence) resetFootprint(error instanceof Error ? error.message : "Footprint data load nahi hua.", "UNAVAILABLE");
    }
  } catch (error) {
    if (requestId === analysisSequence) showError(error);
  } finally {
    if (requestId === analysisSequence) {
      analyzeButton.classList.remove("loading");
      analyzeButtonLabel.textContent = "Market analysis";
    }
  }
});

document.querySelector("#demo-button").addEventListener("click", () => {
  try {
    analysisSequence += 1;
    form.querySelector(".analyze-button").classList.remove("loading");
    document.querySelector("#analyze-button-label").textContent = "Market analysis";
    renderAnalysis(analyze(demoCandles(), "BTCUSDT", "1h", "demo"));
    resetFootprint("Demo candles mein actual Binance trade-level data nahi hota. Live analysis chalayein.", "DEMO ONLY");
    marketInput.value = "BTCUSDT";
    timeframeInput.value = "1h";
    message.textContent = "Demo data illustrative hai; live market data nahi.";
    message.className = "form-message";
  } catch (error) {
    showError(error);
  }
});

function updatePositionSize() {
  const size = document.querySelector("#position-size");
  const capital = Number(document.querySelector("#capital-input").value);
  const riskPercent = Number(document.querySelector("#risk-input").value);
  if (!currentAnalysis || currentAnalysis.direction === "WAIT" || !Number.isFinite(capital) || capital <= 0 || !Number.isFinite(riskPercent) || riskPercent <= 0 || riskPercent > 5) {
    size.textContent = currentAnalysis?.direction === "WAIT" ? "Directional setup nahi" : "Valid values enter karein";
    return;
  }
  const riskAmount = capital * riskPercent / 100;
  const quantity = riskAmount / Math.abs(currentAnalysis.entry - currentAnalysis.stop);
  size.textContent = `${quantity.toFixed(6)} units · $${money(riskAmount)} risk`;
}

document.querySelector("#capital-input").addEventListener("input", updatePositionSize);
document.querySelector("#risk-input").addEventListener("input", updatePositionSize);

function readJournal() {
  try {
    const saved = JSON.parse(localStorage.getItem("tradesutra-journal") || "[]");
    if (!Array.isArray(saved)) throw new Error("Journal data format sahi nahi.");
    return saved;
  } catch (error) {
    message.textContent = error instanceof Error ? `Journal load nahi hua: ${error.message}` : "Journal load nahi hua.";
    return [];
  }
}

function writeJournal(entries) {
  try {
    localStorage.setItem("tradesutra-journal", JSON.stringify(entries));
    return true;
  } catch {
    message.textContent = "Browser storage mein journal save nahi hua. Storage space ya privacy settings check karein.";
    return false;
  }
}

function renderJournal() {
  const entries = readJournal();
  journalRows.replaceChildren();
  emptyJournal.hidden = entries.length > 0;
  for (const entry of entries) {
    const row = document.createElement("tr");
    const values = [entry.symbol, entry.direction, money(entry.entry), money(entry.stop), money(entry.target2)];
    for (const [index, value] of values.entries()) {
      const cell = document.createElement("td");
      cell.textContent = value;
      if (index === 1) cell.className = entry.direction === "LONG" ? "bias-long" : "bias-short";
      row.append(cell);
    }
    const statusCell = document.createElement("td");
    const status = document.createElement("select");
    status.className = "status-select";
    for (const optionValue of ["Planned", "Open", "Win", "Loss", "Skipped"]) {
      const option = document.createElement("option");
      option.value = optionValue;
      option.textContent = optionValue;
      option.selected = optionValue === entry.status;
      status.append(option);
    }
    status.addEventListener("change", () => {
      const updated = readJournal();
      const match = updated.find((item) => item.id === entry.id);
      if (match) { match.status = status.value; writeJournal(updated); }
    });
    statusCell.append(status);
    row.append(statusCell);
    const actionCell = document.createElement("td");
    const remove = document.createElement("button");
    remove.className = "delete-entry";
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `${entry.symbol} journal entry delete karein`);
    remove.addEventListener("click", () => {
      if (writeJournal(readJournal().filter((item) => item.id !== entry.id))) renderJournal();
    });
    actionCell.append(remove);
    row.append(actionCell);
    journalRows.append(row);
  }
}

saveButton.addEventListener("click", () => {
  if (!currentAnalysis || currentAnalysis.direction === "WAIT") return;
  const entries = readJournal();
  entries.unshift({ ...currentAnalysis, candles: undefined, closes: undefined, ema20: undefined, ema50: undefined, id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, status: "Planned" });
  if (writeJournal(entries)) {
    renderJournal();
    message.textContent = "Setup paper journal mein save hua.";
    message.className = "form-message success";
  }
});

document.querySelector("#clear-journal").addEventListener("click", () => {
  const entries = readJournal();
  if (entries.length === 0) return;
  if (window.confirm("Pura paper journal clear karna hai?")) {
    if (writeJournal([])) renderJournal();
  }
});

document.querySelector("#export-journal").addEventListener("click", () => {
  const entries = readJournal();
  if (entries.length === 0) {
    message.textContent = "Export ke liye journal mein pehle ek entry save karein.";
    message.className = "form-message error";
    document.querySelector("#journal").scrollIntoView({ behavior: "smooth" });
    return;
  }
  const header = ["Pair", "Bias", "Entry", "Stop", "Target", "Status"];
  const rows = entries.map((entry) => [
    entry.symbol,
    entry.direction,
    entry.entry,
    entry.stop,
    entry.target2,
    entry.status,
  ]);
  const csv = [header, ...rows]
    .map((row) => row.map((value) => `"${String(value ?? "").replaceAll('"', '""')}"`).join(","))
    .join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "tradesutra-paper-journal.csv";
  link.click();
  URL.revokeObjectURL(url);
  message.textContent = "Journal CSV export ready hai.";
  message.className = "form-message success";
});

screenshotInput.addEventListener("change", () => {
  const file = screenshotInput.files?.[0];
  if (!file) return;
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    message.textContent = "PNG, JPG, ya WebP screenshot select karein.";
    screenshotInput.value = "";
    return;
  }
  if (screenshotUrl) URL.revokeObjectURL(screenshotUrl);
  screenshotUrl = URL.createObjectURL(file);
  screenshotPreview.src = screenshotUrl;
  screenshotPreview.hidden = false;
  message.textContent = "Screenshot preview ready. App image se chart values abhi extract nahi karta.";
});

document.querySelectorAll(".chart-mode-button").forEach((button) => {
  button.addEventListener("click", () => {
    chartMode = button.dataset.chartMode;
    document.querySelectorAll(".chart-mode-button").forEach((option) => {
      option.classList.toggle("active", option === button);
    });
    document.querySelector("#chart-price-legend").textContent = chartMode === "candles" ? "OHLC candle" : "Close";
    canvas.setAttribute("aria-label", chartMode === "candles"
      ? "Candlestick chart with EMA, support and resistance levels"
      : "Price chart with EMA, support and resistance levels");
    if (currentAnalysis) renderChart(currentAnalysis);
  });
});

document.querySelector("#concept-search").addEventListener("input", (event) => {
  const query = event.target.value.trim().toLowerCase();
  const cards = [...document.querySelectorAll(".lesson-card")];
  let visible = 0;
  for (const card of cards) {
    const matches = `${card.dataset.concept} ${card.textContent}`.toLowerCase().includes(query);
    card.hidden = !matches;
    if (matches) visible += 1;
  }
  document.querySelector("#concept-empty").hidden = visible > 0;
});

window.addEventListener("resize", () => { if (currentAnalysis) renderChart(currentAnalysis); });
renderJournal();
renderAnalysis(analyze(demoCandles(), "BTCUSDT", "1h", "demo"));
resetFootprint("Demo candles mein actual Binance trade-level data nahi hota. Live analysis chalayein.", "DEMO ONLY");
