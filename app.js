const form = document.querySelector("#analysis-form");
const marketInput = document.querySelector("#market-input");
const timeframeInput = document.querySelector("#timeframe");
const message = document.querySelector("#form-message");
const canvas = document.querySelector("#price-chart");
const context = canvas.getContext("2d");
const saveButton = document.querySelector("#save-trade");
const journalRows = document.querySelector("#journal-rows");
const emptyJournal = document.querySelector("#journal-empty");
const journalMessage = document.querySelector("#journal-message");
const screenshotInput = document.querySelector("#screenshot-input");
const screenshotPreview = document.querySelector("#screenshot-preview");
const liquidityToggle = document.querySelector("#liquidity-toggle");
const marketEndpoints = ["https://api.binance.com", "https://api.binance.us", "https://api1.binance.com"];
const footprintRows = document.querySelector("#footprint-rows");
const MIN_REWARD_RISK_RATIO = 2;
const liveQuotes = new Map();
const proChartStates = [];
let proChartsInitialized = false;
let proChartLayout = 4;
let chartMode = "line";
let currentAnalysis = null;
let screenshotUrl = null;
let analysisSequence = 0;
let alertTimer = null;
let alertMonitoring = false;
let lastAlertCandleTime = null;
let journalRefreshBusy = false;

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

function findLiquidityZones(candles, price, volatility) {
  const { highs, lows } = findSwings(candles, Math.max(2, candles.length - 100));
  const tolerance = Math.max(volatility * 0.35, price * 0.0005);
  const clusterPivots = (pivots, type, isRelevant) => {
    const clusters = [];
    for (const pivot of pivots) {
      const cluster = clusters.find((item) => Math.abs(item.price - pivot.price) <= tolerance
        && pivot.index - item.lastIndex >= 4);
      if (cluster) {
        cluster.items.push(pivot);
        cluster.price = cluster.items.reduce((sum, item) => sum + item.price, 0) / cluster.items.length;
        cluster.lastIndex = pivot.index;
      } else {
        clusters.push({ type, price: pivot.price, items: [pivot], lastIndex: pivot.index });
      }
    }
    return clusters
      .filter((cluster) => cluster.items.length >= 2 && isRelevant(cluster.price))
      .map((cluster) => ({
        type,
        price: cluster.price,
        low: Math.min(...cluster.items.map((item) => item.price)),
        high: Math.max(...cluster.items.map((item) => item.price)),
        touches: cluster.items.length,
        tolerance,
        distance: Math.abs(cluster.price - price),
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 2);
  };
  return [
    ...clusterPivots(highs, "buy-side", (level) => level > price),
    ...clusterPivots(lows, "sell-side", (level) => level < price),
  ];
}

function minimumRewardRisk(entry, stopDistance, direction, keyLevels) {
  const opposingLevel = direction === "LONG"
    ? keyLevels.resistances[0]
    : direction === "SHORT"
      ? keyLevels.supports[0]
      : null;
  const availableRewardRisk = opposingLevel
    ? Math.abs(opposingLevel.price - entry) / stopDistance
    : Infinity;
  return {
    opposingLevel,
    availableRewardRisk,
    meetsMinimum: availableRewardRisk >= MIN_REWARD_RISK_RATIO,
  };
}

function quoteAsset(symbol) {
  return ["USDT", "USDC", "FDUSD", "BUSD", "EUR", "BTC", "ETH", "BNB", "TRY"]
    .find((asset) => symbol.endsWith(asset)) || "QUOTE";
}

function tradePnl(entry, price, quantity, direction) {
  if (![entry, price, quantity].every((value) => Number.isFinite(value) && value > 0)) return null;
  return (direction === "SHORT" ? entry - price : price - entry) * quantity;
}

function analyze(candles, symbol, interval, source, market = {}) {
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
  const candidateDirection = isBullish ? "LONG" : isBearish ? "SHORT" : "WAIT";
  const entry = closes[last];
  const stopDistance = latestAtr * 1.5;
  const keyLevels = findKeyLevels(candles, entry, latestAtr);
  const rewardRisk = minimumRewardRisk(entry, stopDistance, candidateDirection, keyLevels);
  const direction = candidateDirection !== "WAIT" && !rewardRisk.meetsMinimum ? "WAIT" : candidateDirection;
  const stop = direction === "LONG" ? entry - stopDistance : direction === "SHORT" ? entry + stopDistance : null;
  const sign = direction === "LONG" ? 1 : -1;
  return {
    candles, symbol, interval, source, closes, ema20, ema50, rsi: latestRsi, atr: latestAtr, entry, direction, candidateDirection, stop,
    target1: stop === null ? null : entry + sign * stopDistance,
    target2: stop === null ? null : entry + sign * stopDistance * MIN_REWARD_RISK_RATIO,
    keyLevels,
    rewardRisk,
    liquidityZones: findLiquidityZones(candles, entry, latestAtr),
    time: candles[last].closeTime ?? candles[last].time,
    livePrice: Number.isFinite(market.livePrice) ? market.livePrice : null,
    fetchedAt: Number.isFinite(market.fetchedAt) ? market.fetchedAt : null,
    livePriceError: market.livePriceError ?? null,
  };
}

async function fetchMarket(symbol, interval, limit = 200) {
  const query = new URLSearchParams({ symbol, interval, limit: String(limit) });
  let rows = null;
  let lastStatus = null;
  for (const baseUrl of marketEndpoints) {
    try {
      const response = await fetch(`${baseUrl}/api/v3/klines?${query}`, { cache: "no-store" });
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
  let candles = rows.map((row) => ({ time: row[0], closeTime: row[6], open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]) }));
  const now = Date.now();
  if (candles.length && candles[candles.length - 1].closeTime > now) candles = candles.slice(0, -1);
  if (candles.some((candle) => !Number.isFinite(candle.close) || !Number.isFinite(candle.high) || !Number.isFinite(candle.low))) {
    throw new Error("Market data mein invalid candle mili.");
  }
  let livePrice = null;
  let livePriceError = null;
  try {
    livePrice = await fetchLivePrice(symbol);
  } catch (error) {
    livePriceError = error instanceof Error ? error.message : "Binance se live quote nahi mila; candle close abhi bhi available hai.";
  }
  return { candles, livePrice, livePriceError, fetchedAt: Date.now() };
}

async function fetchLivePrice(symbol) {
  let lastStatus = null;
  for (const baseUrl of marketEndpoints) {
    try {
      const response = await fetch(`${baseUrl}/api/v3/ticker/price?${new URLSearchParams({ symbol })}`, { cache: "no-store" });
      if (!response.ok) {
        lastStatus = response.status;
        continue;
      }
      const ticker = await response.json();
      const price = Number(ticker.price);
      if (!Number.isFinite(price) || price <= 0) throw new Error("Binance ne invalid live quote bheja.");
      return price;
    } catch (error) {
      if (error instanceof Error && error.message === "Binance ne invalid live quote bheja.") throw error;
    }
  }
  throw new Error(lastStatus ? `Live quote unavailable (HTTP ${lastStatus}).` : "Binance se live quote nahi mila.");
}

function simpleMovingAverage(values, period) {
  const output = Array(values.length).fill(null);
  if (values.length < period) return output;
  let total = values.slice(0, period).reduce((sum, value) => sum + value, 0);
  output[period - 1] = total / period;
  for (let index = period; index < values.length; index += 1) {
    total += values[index] - values[index - period];
    output[index] = total / period;
  }
  return output;
}

function bollingerBands(values, period = 20, multiplier = 2) {
  const middle = simpleMovingAverage(values, period);
  const upper = Array(values.length).fill(null);
  const lower = Array(values.length).fill(null);
  for (let index = period - 1; index < values.length; index += 1) {
    const window = values.slice(index - period + 1, index + 1);
    const mean = middle[index];
    const deviation = Math.sqrt(window.reduce((sum, value) => sum + (value - mean) ** 2, 0) / period);
    upper[index] = mean + multiplier * deviation;
    lower[index] = mean - multiplier * deviation;
  }
  return { middle, upper, lower };
}

function rsiSeries(values, period = 14) {
  const output = Array(values.length).fill(null);
  if (values.length <= period) return output;
  let gain = 0;
  let loss = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    gain += Math.max(change, 0);
    loss += Math.max(-change, 0);
  }
  gain /= period;
  loss /= period;
  output[period] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
    output[index] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  }
  return output;
}

function atrSeries(candles, period = 14) {
  const output = Array(candles.length).fill(null);
  const ranges = [];
  for (let index = 1; index < candles.length; index += 1) {
    const candle = candles[index];
    ranges.push(Math.max(candle.high - candle.low, Math.abs(candle.high - candles[index - 1].close), Math.abs(candle.low - candles[index - 1].close)));
    if (ranges.length >= period) {
      output[index] = ranges.slice(-period).reduce((sum, value) => sum + value, 0) / period;
    }
  }
  return output;
}

function buildProIndicators(candles) {
  const closes = candles.map((candle) => candle.close);
  const macdLine = Array(closes.length).fill(null);
  const fast = ema(closes, 12);
  const slow = ema(closes, 26);
  for (let index = 0; index < closes.length; index += 1) {
    if (Number.isFinite(fast[index]) && Number.isFinite(slow[index])) macdLine[index] = fast[index] - slow[index];
  }
  const validMacd = macdLine.slice(25);
  const signalValues = ema(validMacd, 9);
  const signal = Array(closes.length).fill(null);
  signalValues.forEach((value, index) => { signal[index + 25] = value; });
  const histogram = macdLine.map((value, index) => Number.isFinite(value) && Number.isFinite(signal[index]) ? value - signal[index] : null);
  let totalVolume = 0;
  let volumeWeighted = 0;
  const vwap = candles.map((candle) => {
    const volume = Number.isFinite(candle.volume) ? candle.volume : 0;
    totalVolume += volume;
    volumeWeighted += ((candle.high + candle.low + candle.close) / 3) * volume;
    return totalVolume > 0 ? volumeWeighted / totalVolume : null;
  });
  return {
    ema20: ema(closes, 20),
    ema50: ema(closes, 50),
    ema200: ema(closes, 200),
    sma20: simpleMovingAverage(closes, 20),
    bollinger: bollingerBands(closes),
    vwap,
    rsi: rsiSeries(closes),
    macd: { line: macdLine, signal, histogram },
    atr: atrSeries(candles),
  };
}

function selectedProIndicators(state) {
  return Object.fromEntries([...state.indicatorInputs].map(([name, input]) => [name, input.checked]));
}

function renderProChart(state) {
  if (!state.market) return;
  const canvas = state.canvas;
  const bounds = canvas.getBoundingClientRect();
  if (bounds.width < 2 || bounds.height < 2) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.floor(bounds.width * ratio);
  canvas.height = Math.floor(bounds.height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const width = bounds.width;
  const height = bounds.height;
  ctx.clearRect(0, 0, width, height);
  const candles = state.market.candles;
  const start = Math.max(0, candles.length - 120);
  const visible = candles.slice(start);
  const indicators = state.indicators;
  const enabled = selectedProIndicators(state);
  const lowerPanels = [
    enabled.VOL && "VOL",
    enabled.RSI && "RSI",
    enabled.MACD && "MACD",
    enabled.ATR && "ATR",
  ].filter(Boolean);
  const left = 12;
  const right = width - 72;
  const top = 14;
  const axisBottom = 20;
  const lowerHeight = Math.min(54, Math.max(40, height * 0.16));
  const priceBottom = height - axisBottom - lowerPanels.length * lowerHeight;
  const x = (index) => left + (right - left) * index / Math.max(1, visible.length - 1);
  const priceValues = [];
  for (let index = start; index < candles.length; index += 1) {
    priceValues.push(candles[index].low, candles[index].high);
  }
  const overlaySeries = [];
  if (enabled.EMA20) overlaySeries.push([indicators.ema20, "#78d9a1"]);
  if (enabled.EMA50) overlaySeries.push([indicators.ema50, "#efb37d"]);
  if (enabled.EMA200) overlaySeries.push([indicators.ema200, "#ba9cff"]);
  if (enabled.SMA20) overlaySeries.push([indicators.sma20, "#75b9ff"]);
  if (enabled.VWAP) overlaySeries.push([indicators.vwap, "#f2db78"]);
  if (enabled.BB) overlaySeries.push([indicators.bollinger.upper, "#d59cff"], [indicators.bollinger.lower, "#d59cff"]);
  for (const [values] of overlaySeries) {
    priceValues.push(...values.slice(start).filter(Number.isFinite));
  }
  for (const line of state.priceLevels) priceValues.push(line.price);
  if (Number.isFinite(state.market.livePrice)) priceValues.push(state.market.livePrice);
  const min = Math.min(...priceValues);
  const max = Math.max(...priceValues);
  const range = Math.max(max - min, max * 0.001);
  const y = (price) => priceBottom - (price - min + range * 0.04) / (range * 1.08) * (priceBottom - top);
  state.plotGeometry = { min, max, range, top, priceBottom, left, right };
  const drawLine = (values, color, lineWidth = 1.4) => {
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    let started = false;
    values.slice(start).forEach((value, index) => {
      if (!Number.isFinite(value)) return;
      if (!started) { ctx.moveTo(x(index), y(value)); started = true; }
      else ctx.lineTo(x(index), y(value));
    });
    ctx.stroke();
  };
  ctx.strokeStyle = "#26333b";
  ctx.lineWidth = 1;
  for (let line = 0; line < 5; line += 1) {
    const lineY = top + (priceBottom - top) * line / 4;
    ctx.beginPath(); ctx.moveTo(left, lineY); ctx.lineTo(right, lineY); ctx.stroke();
    ctx.fillStyle = "#7f8e89";
    ctx.font = "9px monospace";
    ctx.textAlign = "left";
    ctx.fillText(money(max - (max - min) * line / 4), right + 5, lineY + 3);
  }
  if (enabled.BB) {
    const upper = indicators.bollinger.upper.slice(start);
    const lower = indicators.bollinger.lower.slice(start);
    ctx.beginPath();
    upper.forEach((value, index) => {
      if (Number.isFinite(value)) ctx.lineTo(x(index), y(value));
    });
    for (let index = lower.length - 1; index >= 0; index -= 1) {
      if (Number.isFinite(lower[index])) ctx.lineTo(x(index), y(lower[index]));
    }
    ctx.closePath();
    ctx.fillStyle = "#d59cff12";
    ctx.fill();
    drawLine(indicators.bollinger.upper, "#c397e8");
    drawLine(indicators.bollinger.lower, "#c397e8");
  }
  if (state.chartMode === "candles") {
    const candleWidth = Math.max(1, Math.min(7, (right - left) / visible.length * 0.65));
    visible.forEach((candle, index) => {
      const center = x(index);
      const rising = candle.close >= candle.open;
      const color = rising ? "#a8f0c2" : "#ff8585";
      const openY = y(candle.open);
      const closeY = y(candle.close);
      const bodyLeft = center - candleWidth / 2;
      const bodyTop = Math.min(openY, closeY);
      const bodyHeight = Math.max(1, Math.abs(closeY - openY));
      const depth = Math.max(1, Math.min(3, candleWidth * 0.4));
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(center, y(candle.high)); ctx.lineTo(center, y(candle.low)); ctx.stroke();
      ctx.fillStyle = rising ? "#478b68" : "#a84452";
      ctx.beginPath();
      ctx.moveTo(bodyLeft + candleWidth, bodyTop);
      ctx.lineTo(bodyLeft + candleWidth + depth, bodyTop - depth);
      ctx.lineTo(bodyLeft + candleWidth + depth, bodyTop + bodyHeight - depth);
      ctx.lineTo(bodyLeft + candleWidth, bodyTop + bodyHeight);
      ctx.closePath(); ctx.fill();
      const gradient = ctx.createLinearGradient(bodyLeft, 0, bodyLeft + candleWidth, 0);
      gradient.addColorStop(0, rising ? "#65b88a" : "#d95d69");
      gradient.addColorStop(0.45, color);
      gradient.addColorStop(1, rising ? "#6fc794" : "#ed6c78");
      ctx.fillStyle = gradient;
      ctx.fillRect(bodyLeft, bodyTop, candleWidth, bodyHeight);
      ctx.fillStyle = rising ? "#d1ffe1" : "#ffc3c6";
      ctx.fillRect(bodyLeft, bodyTop, Math.max(1, candleWidth * 0.18), bodyHeight);
    });
  } else {
    drawLine(candles.map((candle) => candle.close), "#dce8e2", 1.7);
  }
  for (const [values, color] of overlaySeries) {
    if (enabled.BB && (values === indicators.bollinger.upper || values === indicators.bollinger.lower)) continue;
    drawLine(values, color);
  }
  for (const level of state.priceLevels) {
    const levelY = y(level.price);
    ctx.save(); ctx.setLineDash([5, 4]); ctx.strokeStyle = "#ffe17d"; ctx.beginPath(); ctx.moveTo(left, levelY); ctx.lineTo(right, levelY); ctx.stroke(); ctx.restore();
    ctx.fillStyle = "#ffe17d"; ctx.font = "9px monospace"; ctx.fillText(`LEVEL ${money(level.price)}`, right + 5, levelY - 5);
  }
  if (Number.isFinite(state.market.livePrice)) {
    const liveY = y(state.market.livePrice);
    ctx.save(); ctx.setLineDash([2, 4]); ctx.strokeStyle = "#a7c7ff"; ctx.beginPath(); ctx.moveTo(left, liveY); ctx.lineTo(right, liveY); ctx.stroke(); ctx.restore();
    ctx.fillStyle = "#a7c7ff"; ctx.font = "9px monospace"; ctx.fillText(`LIVE ${money(state.market.livePrice)}`, right + 5, liveY - 5);
  }
  const panelTop = priceBottom + axisBottom;
  lowerPanels.forEach((name, panelIndex) => {
    const panelY = panelTop + panelIndex * lowerHeight;
    const panelBottom = panelY + lowerHeight - 4;
    ctx.strokeStyle = "#26333b"; ctx.beginPath(); ctx.moveTo(left, panelY); ctx.lineTo(right, panelY); ctx.stroke();
    ctx.fillStyle = "#91a29a"; ctx.font = "9px monospace"; ctx.fillText(name, left + 2, panelY + 11);
    if (name === "VOL") {
      const maxVolume = Math.max(1, ...visible.map((candle) => candle.volume || 0));
      visible.forEach((candle, index) => {
        const barHeight = (candle.volume || 0) / maxVolume * (lowerHeight - 18);
        ctx.fillStyle = candle.close >= candle.open ? "#68c99499" : "#f0787899";
        ctx.fillRect(x(index) - 1.5, panelBottom - barHeight, 3, barHeight);
      });
    } else if (name === "RSI") {
      const values = indicators.rsi.slice(start);
      for (const threshold of [30, 70]) {
        const thresholdY = panelBottom - threshold / 100 * (lowerHeight - 18);
        ctx.save(); ctx.setLineDash([3, 4]); ctx.strokeStyle = "#53645b"; ctx.beginPath(); ctx.moveTo(left, thresholdY); ctx.lineTo(right, thresholdY); ctx.stroke(); ctx.restore();
      }
      ctx.beginPath(); ctx.strokeStyle = "#d7a4ff"; ctx.lineWidth = 1.3;
      values.forEach((value, index) => {
        if (!Number.isFinite(value)) return;
        const valueY = panelBottom - value / 100 * (lowerHeight - 18);
        if (index === 0 || !Number.isFinite(values[index - 1])) ctx.moveTo(x(index), valueY);
        else ctx.lineTo(x(index), valueY);
      });
      ctx.stroke();
    } else if (name === "MACD") {
      const maxMacd = Math.max(1e-8, ...indicators.macd.line.slice(start).filter(Number.isFinite).map(Math.abs), ...indicators.macd.signal.slice(start).filter(Number.isFinite).map(Math.abs));
      const mid = panelY + lowerHeight / 2;
      ctx.strokeStyle = "#53645b"; ctx.beginPath(); ctx.moveTo(left, mid); ctx.lineTo(right, mid); ctx.stroke();
      visible.forEach((_, index) => {
        const value = indicators.macd.histogram[start + index];
        if (!Number.isFinite(value)) return;
        const barHeight = Math.abs(value) / maxMacd * (lowerHeight * 0.38);
        ctx.fillStyle = value >= 0 ? "#65c991" : "#f07878";
        ctx.fillRect(x(index) - 1, value >= 0 ? mid - barHeight : mid, 2, barHeight);
      });
      const macdY = (value) => mid - value / maxMacd * (lowerHeight * 0.38);
      for (const [values, color] of [[indicators.macd.line, "#82c6ff"], [indicators.macd.signal, "#efb37d"]]) {
        ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = 1.2;
        values.slice(start).forEach((value, index) => {
          if (!Number.isFinite(value)) return;
          if (index === 0 || !Number.isFinite(values[start + index - 1])) ctx.moveTo(x(index), macdY(value));
          else ctx.lineTo(x(index), macdY(value));
        });
        ctx.stroke();
      }
    } else {
      const values = indicators.atr.slice(start);
      const finite = values.filter(Number.isFinite);
      const maxAtr = Math.max(1e-8, ...finite);
      ctx.beginPath(); ctx.strokeStyle = "#f4ce79"; ctx.lineWidth = 1.3;
      values.forEach((value, index) => {
        if (!Number.isFinite(value)) return;
        const valueY = panelBottom - value / maxAtr * (lowerHeight - 18);
        if (index === 0 || !Number.isFinite(values[index - 1])) ctx.moveTo(x(index), valueY);
        else ctx.lineTo(x(index), valueY);
      });
      ctx.stroke();
    }
  });
  ctx.fillStyle = "#84928d"; ctx.font = "9px monospace"; ctx.textAlign = "left";
  ctx.fillText(new Date(visible[0].time).toLocaleDateString(), left, height - 4);
  ctx.textAlign = "right";
  ctx.fillText(new Date(visible.at(-1).time).toLocaleString(), right, height - 4);
  ctx.textAlign = "left";
  if (Number.isInteger(state.hoverIndex) && state.hoverIndex >= 0 && state.hoverIndex < visible.length) {
    const index = state.hoverIndex;
    const candle = visible[index];
    const hoverX = x(index);
    ctx.save(); ctx.setLineDash([3, 4]); ctx.strokeStyle = "#d4e2dc88"; ctx.beginPath(); ctx.moveTo(hoverX, top); ctx.lineTo(hoverX, height - axisBottom); ctx.stroke(); ctx.restore();
    const tooltip = `${new Date(candle.time).toLocaleString()}  O ${money(candle.open)} H ${money(candle.high)} L ${money(candle.low)} C ${money(candle.close)}`;
    ctx.fillStyle = "#101820e8"; ctx.fillRect(left, 1, Math.min(right - left, ctx.measureText(tooltip).width + 12), 14);
    ctx.fillStyle = "#e3ece7"; ctx.font = "9px monospace"; ctx.fillText(tooltip, left + 4, 11);
    state.status.textContent = `O ${money(candle.open)} · H ${money(candle.high)} · L ${money(candle.low)} · C ${money(candle.close)} · Vol ${money(candle.volume || 0)}`;
  } else {
    state.status.textContent = `${state.market.symbol} · ${state.market.interval} · ${visible.length} candles · ${new Date(state.market.fetchedAt).toLocaleTimeString()}`;
  }
}

async function loadProChart(state) {
  state.loadButton.disabled = true;
  try {
    const symbol = extractSymbol(state.symbolInput.value);
    const interval = state.intervalInput.value;
    state.status.textContent = `Loading ${symbol} ${interval}…`;
    const market = await fetchMarket(symbol, interval, 300);
    state.market = { ...market, symbol, interval };
    state.indicators = buildProIndicators(market.candles);
    state.priceLevels = [];
    state.hoverIndex = null;
    state.drawingLevel = false;
    state.drawButton.classList.remove("active");
    renderProChart(state);
  } catch (error) {
    state.status.textContent = error instanceof Error ? error.message : "Chart data load nahi hua.";
  } finally {
    state.loadButton.disabled = false;
  }
}

function applyProChartLayout(layout) {
  proChartLayout = [1, 2, 4].includes(layout) ? layout : 4;
  const grid = document.querySelector("#pro-chart-grid");
  grid.className = `pro-chart-grid layout-${proChartLayout}`;
  proChartStates.forEach((state, index) => { state.panel.hidden = index >= proChartLayout; });
  document.querySelectorAll(".pro-layout-button").forEach((button) => {
    button.classList.toggle("active", Number(button.dataset.chartLayout) === proChartLayout);
  });
}

function createProChartPanel(index, symbol, interval) {
  const panel = document.createElement("article");
  panel.className = "panel pro-chart-panel";
  const header = document.createElement("div");
  header.className = "pro-panel-heading";
  const title = document.createElement("strong");
  title.textContent = `CHART ${String(index + 1).padStart(2, "0")}`;
  const status = document.createElement("small");
  status.textContent = "Pair aur timeframe load karein.";
  header.append(title, status);
  const controls = document.createElement("div");
  controls.className = "pro-panel-controls";
  const symbolInput = document.createElement("input");
  symbolInput.value = symbol;
  symbolInput.maxLength = 20;
  symbolInput.setAttribute("aria-label", `Chart ${index + 1} Binance pair`);
  const intervalInput = document.createElement("select");
  for (const value of ["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value.toUpperCase();
    option.selected = value === interval;
    intervalInput.append(option);
  }
  const loadButton = document.createElement("button");
  loadButton.type = "button";
  loadButton.className = "chart-load-button";
  loadButton.textContent = "Load";
  const modeInput = document.createElement("select");
  modeInput.setAttribute("aria-label", `Chart ${index + 1} type`);
  for (const [value, label] of [["candles", "Candles"], ["line", "Line"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    modeInput.append(option);
  }
  const fullScreenButton = document.createElement("button");
  fullScreenButton.type = "button";
  fullScreenButton.className = "chart-tool-button";
  fullScreenButton.textContent = "Full screen";
  controls.append(symbolInput, intervalInput, loadButton, modeInput, fullScreenButton);
  const indicatorBar = document.createElement("div");
  indicatorBar.className = "pro-indicator-bar";
  const indicatorInputs = new Map();
  for (const [name, label] of [
    ["EMA20", "EMA 20"], ["EMA50", "EMA 50"], ["EMA200", "EMA 200"], ["SMA20", "SMA 20"],
    ["BB", "BB 20/2"], ["VWAP", "VWAP"], ["VOL", "Volume"], ["RSI", "RSI 14"], ["MACD", "MACD"], ["ATR", "ATR 14"],
  ]) {
    const wrapper = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = ["EMA20", "EMA50", "VOL"].includes(name);
    checkbox.addEventListener("change", () => renderProChart(state));
    wrapper.append(checkbox, document.createTextNode(label));
    indicatorBar.append(wrapper);
    indicatorInputs.set(name, checkbox);
  }
  const chartWrap = document.createElement("div");
  chartWrap.className = "pro-canvas-wrap";
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", `Interactive Binance ${symbol} chart`);
  chartWrap.append(canvas);
  const drawingControls = document.createElement("div");
  drawingControls.className = "pro-drawing-controls";
  const drawButton = document.createElement("button");
  drawButton.type = "button";
  drawButton.className = "chart-tool-button";
  drawButton.textContent = "Add horizontal level";
  const clearButton = document.createElement("button");
  clearButton.type = "button";
  clearButton.className = "chart-tool-button";
  clearButton.textContent = "Clear drawings";
  drawingControls.append(drawButton, clearButton);
  panel.append(header, controls, indicatorBar, chartWrap, drawingControls);
  const state = {
    panel, status, symbolInput, intervalInput, loadButton, modeInput, fullScreenButton,
    indicatorInputs, canvas, drawButton, priceLevels: [], chartMode: "candles",
    market: null, indicators: null, drawingLevel: false, hoverIndex: null,
  };
  loadButton.addEventListener("click", () => {
    void loadProChart(state);
  });
  modeInput.addEventListener("change", () => { state.chartMode = modeInput.value; renderProChart(state); });
  fullScreenButton.addEventListener("click", async () => {
    try {
      if (!document.fullscreenElement) await panel.requestFullscreen();
      else await document.exitFullscreen();
      renderProChart(state);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Fullscreen available nahi hai.";
    }
  });
  drawButton.addEventListener("click", () => {
    state.drawingLevel = !state.drawingLevel;
    drawButton.classList.toggle("active", state.drawingLevel);
    status.textContent = state.drawingLevel ? "Chart par click karke horizontal level place karein." : "Drawing mode off.";
  });
  clearButton.addEventListener("click", () => { state.priceLevels = []; renderProChart(state); });
  canvas.addEventListener("pointermove", (event) => {
    const bounds = canvas.getBoundingClientRect();
    const xPosition = event.clientX - bounds.left;
    const plotWidth = bounds.width - 84;
    const candleCount = Math.min(120, state.market?.candles.length || 0);
    if (candleCount < 1) return;
    state.hoverIndex = Math.max(0, Math.min(candleCount - 1, Math.round((xPosition - 12) / Math.max(1, plotWidth - 12) * (candleCount - 1))));
    renderProChart(state);
  });
  canvas.addEventListener("pointerleave", () => { state.hoverIndex = null; if (state.market) renderProChart(state); });
  canvas.addEventListener("click", (event) => {
    if (!state.drawingLevel || !state.market) return;
    const bounds = canvas.getBoundingClientRect();
    const geometry = state.plotGeometry;
    const clickY = event.clientY - bounds.top;
    if (!geometry || clickY < geometry.top || clickY > geometry.priceBottom) return;
    const value = geometry.min - geometry.range * 0.04
      + (geometry.priceBottom - clickY) / Math.max(1, geometry.priceBottom - geometry.top) * geometry.range * 1.08;
    if (!Number.isFinite(value) || value <= 0) return;
    state.priceLevels.push({ price: value });
    state.drawingLevel = false;
    drawButton.classList.remove("active");
    renderProChart(state);
  });
  proChartStates.push(state);
  return state;
}

function initializeProCharts() {
  if (proChartsInitialized) return;
  proChartsInitialized = true;
  const symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT"];
  const intervals = ["15m", "1h", "4h", "1d"];
  symbols.forEach((symbol, index) => createProChartPanel(index, symbol, intervals[index]));
  applyProChartLayout(proChartLayout);
  void Promise.all(proChartStates.map((state) => loadProChart(state)));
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
  const visibleZones = liquidityToggle.checked ? analysis.liquidityZones : [];
  const livePrice = analysis.livePrice;
  const all = series.concat(visible20.filter(Number.isFinite), visible50.filter(Number.isFinite));
  if (Number.isFinite(livePrice)) all.push(livePrice);
  const dataMin = Math.min(...all);
  const dataMax = Math.max(...all);
  const dataSpread = Math.max(dataMax - dataMin, dataMax * 0.001);
  const levels = [...analysis.keyLevels.supports, ...analysis.keyLevels.resistances]
    .filter((level) => level.price >= dataMin - dataSpread * 0.25 && level.price <= dataMax + dataSpread * 0.25);
  const min = Math.min(dataMin, ...levels.map((level) => level.price), ...visibleZones.map((zone) => zone.low - zone.tolerance * 0.15));
  const max = Math.max(dataMax, ...levels.map((level) => level.price), ...visibleZones.map((zone) => zone.high + zone.tolerance * 0.15));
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
      const bodyLeft = center - candleWidth / 2;
      const bodyTop = Math.min(openY, closeY);
      const bodyHeight = Math.max(1, Math.abs(closeY - openY));
      const depth = Math.max(1, Math.min(3, candleWidth * 0.45));
      context.strokeStyle = color;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(center, y(candle.high));
      context.lineTo(center, y(candle.low));
      context.stroke();
      context.fillStyle = bullish ? "#478b68" : "#a84452";
      context.beginPath();
      context.moveTo(bodyLeft + candleWidth, bodyTop);
      context.lineTo(bodyLeft + candleWidth + depth, bodyTop - depth);
      context.lineTo(bodyLeft + candleWidth + depth, bodyTop + bodyHeight - depth);
      context.lineTo(bodyLeft + candleWidth, bodyTop + bodyHeight);
      context.closePath();
      context.fill();
      const bodyGradient = context.createLinearGradient(bodyLeft, 0, bodyLeft + candleWidth, 0);
      bodyGradient.addColorStop(0, bullish ? "#65b88a" : "#d95d69");
      bodyGradient.addColorStop(0.35, color);
      bodyGradient.addColorStop(1, bullish ? "#6fc794" : "#ed6c78");
      context.fillStyle = bodyGradient;
      context.fillRect(bodyLeft, bodyTop, candleWidth, bodyHeight);
      context.fillStyle = bullish ? "#d1ffe1" : "#ffc3c6";
      context.fillRect(bodyLeft, bodyTop, Math.max(1, candleWidth * 0.18), bodyHeight);
      context.fillStyle = bullish ? "#d1ffe155" : "#ffc3c655";
      context.beginPath();
      context.moveTo(bodyLeft, bodyTop);
      context.lineTo(bodyLeft + depth, bodyTop - depth);
      context.lineTo(bodyLeft + candleWidth + depth, bodyTop - depth);
      context.lineTo(bodyLeft + candleWidth, bodyTop);
      context.closePath();
      context.fill();
    });
  } else {
    drawSeries(series, "#d4e2dc", 1.5);
  }
  drawSeries(visible20, "#a8f0c2", 1.4);
  drawSeries(visible50, "#eeb27c", 1.2);
  for (const zone of visibleZones) {
    const buySide = zone.type === "buy-side";
    const zoneTop = y(zone.high + zone.tolerance * 0.15);
    const zoneBottom = y(zone.low - zone.tolerance * 0.15);
    context.fillStyle = buySide ? "#ff92921a" : "#72d9a01a";
    context.fillRect(left, zoneTop, right - left, Math.max(2, zoneBottom - zoneTop));
    context.save();
    context.setLineDash([3, 4]);
    context.strokeStyle = buySide ? "#ff9292" : "#72d9a0";
    context.globalAlpha = 0.8;
    context.beginPath();
    context.moveTo(left, y(zone.price));
    context.lineTo(right, y(zone.price));
    context.stroke();
    context.restore();
    context.fillStyle = buySide ? "#ffb0a7" : "#a8f0c2";
    context.font = "10px monospace";
    context.textBaseline = "middle";
    context.fillText(buySide ? "BSL" : "SSL", right + 7, y(zone.price));
  }
  if (Number.isFinite(livePrice)) {
    context.save();
    context.setLineDash([2, 3]);
    context.strokeStyle = "#a7c7ff";
    context.beginPath();
    context.moveTo(left, y(livePrice));
    context.lineTo(right, y(livePrice));
    context.stroke();
    context.restore();
    context.fillStyle = "#a7c7ff";
    context.font = "10px monospace";
    context.textBaseline = "middle";
    context.fillText(`LIVE ${money(livePrice)}`, right + 7, y(livePrice));
  }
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
    {
      passed: analysis.candidateDirection === "WAIT" || analysis.rewardRisk.meetsMinimum,
      title: `Minimum reward:risk 1:${MIN_REWARD_RISK_RATIO}`,
      detail: analysis.candidateDirection === "WAIT"
        ? "Directional setup nahi hai, isliye reward:risk entry nahi dikhayi gayi."
        : analysis.rewardRisk.meetsMinimum
          ? `2R target nearest detected opposing level se pehle hai${analysis.rewardRisk.opposingLevel ? ` (${analysis.rewardRisk.availableRewardRisk.toFixed(1)}R tak room)` : ""}. Levels approximate hain.`
          : `Nearest opposing level sirf ${analysis.rewardRisk.availableRewardRisk.toFixed(1)}R door hai; minimum 2R nahi milta, isliye WAIT.`,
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
  document.querySelector("#chart-note").textContent = analysis.liquidityZones.length
    ? `${analysis.liquidityZones.length} estimated BSL/SSL zones repeat swing points se mark hue; actual orders visible nahi hote.`
    : "Recent candles mein repeat swing highs/lows nahi mile; isliye liquidity marker nahi hai. Actual orders visible nahi hote.";
  document.querySelector("#result-symbol").childNodes[0].textContent = analysis.symbol;
  document.querySelector("#result-timeframe").textContent = `· ${analysis.interval.toUpperCase()}`;
  const badge = document.querySelector("#data-badge");
  badge.textContent = analysis.source === "live" ? "BINANCE PUBLIC DATA" : "DEMO";
  badge.classList.toggle("live", analysis.source === "live");
  document.querySelector("#chart-updated").textContent = analysis.source === "live"
    ? `${analysis.livePrice === null ? analysis.livePriceError : `Live quote ${money(analysis.livePrice)}`} · Candle close ${money(analysis.entry)} at ${new Date(analysis.time).toLocaleString()} · fetched ${new Date(analysis.fetchedAt).toLocaleTimeString()}`
    : "Illustrative demo data · live quote unavailable";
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
  label.textContent = analysis.direction === "WAIT"
    ? analysis.candidateDirection !== "WAIT" ? "WAIT · MIN 1:2 R:R NOT MET" : "WAIT / NO SETUP"
    : `${analysis.direction} BIAS · MIN 1:2 R:R`;
  if (analysis.direction !== "WAIT") label.classList.add(analysis.direction === "LONG" ? "bullish" : "bearish");
  setupTitle.textContent = analysis.direction === "LONG"
    ? "Bullish momentum · 1:2 target available"
    : analysis.direction === "SHORT"
      ? "Bearish momentum · 1:2 target available"
      : analysis.candidateDirection !== "WAIT" ? "1:2 reward-risk space nahi mila" : "Rules align nahi hue";
  reason.textContent = analysis.direction === "LONG"
    ? `EMA 20 (${money(analysis.ema20.at(-1))}) EMA 50 (${money(analysis.ema50.at(-1))}) ke upar hai aur RSI ${analysis.rsi.toFixed(1)} hai. Yeh rule-based bullish context hai — confirmation nahi.`
    : analysis.direction === "SHORT"
      ? `EMA 20 (${money(analysis.ema20.at(-1))}) EMA 50 (${money(analysis.ema50.at(-1))}) ke neeche hai aur RSI ${analysis.rsi.toFixed(1)} hai. Yeh rule-based bearish context hai — confirmation nahi.`
      : analysis.candidateDirection !== "WAIT"
        ? `Nearest opposing swing level minimum 1:${MIN_REWARD_RISK_RATIO} target se pehle hai. 1:2 space na mile to app setup ko WAIT rakhta hai.`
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
    const market = await fetchMarket(symbol, interval);
    if (requestId !== analysisSequence) return;
    const analysis = analyze(market.candles, symbol, interval, "live", market);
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

function readAlerts() {
  try {
    const alerts = JSON.parse(localStorage.getItem("tradesutra-alerts") || "[]");
    return Array.isArray(alerts) ? alerts.slice(0, 20) : [];
  } catch {
    return [];
  }
}

function writeAlerts(alerts) {
  try {
    localStorage.setItem("tradesutra-alerts", JSON.stringify(alerts.slice(0, 10)));
  } catch {
    message.textContent = "Alert history browser storage mein save nahi hui.";
  }
}

function createAlertImage(analysis) {
  const snapshot = document.createElement("canvas");
  snapshot.width = 900;
  snapshot.height = 520;
  const ctx = snapshot.getContext("2d");
  ctx.fillStyle = "#0b1118";
  ctx.fillRect(0, 0, snapshot.width, snapshot.height);
  ctx.fillStyle = "#edf3f1";
  ctx.font = "700 34px sans-serif";
  ctx.fillText(`TradeSutra · ${analysis.symbol} ${analysis.direction} setup`, 44, 62);
  ctx.fillStyle = "#87aa98";
  ctx.font = "600 18px monospace";
  ctx.fillText(`${analysis.interval.toUpperCase()} · Educational setup · ${new Date(analysis.time).toLocaleString()}`, 44, 94);

  const candles = analysis.candles.slice(-80);
  const closes = candles.map((candle) => candle.close);
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const all = closes.concat(ema20.filter(Number.isFinite), ema50.filter(Number.isFinite));
  const min = Math.min(...all);
  const max = Math.max(...all);
  const spread = Math.max(max - min, max * 0.001);
  const chartLeft = 44;
  const chartTop = 122;
  const chartRight = 856;
  const chartBottom = 382;
  const x = (index) => chartLeft + (chartRight - chartLeft) * index / Math.max(1, closes.length - 1);
  const y = (value) => chartBottom - (value - min + spread * 0.05) / (spread * 1.1) * (chartBottom - chartTop);
  ctx.strokeStyle = "#26313b";
  ctx.lineWidth = 1;
  for (let line = 0; line < 5; line += 1) {
    const lineY = chartTop + (chartBottom - chartTop) * line / 4;
    ctx.beginPath();
    ctx.moveTo(chartLeft, lineY);
    ctx.lineTo(chartRight, lineY);
    ctx.stroke();
  }
  const drawSeries = (values, color, width) => {
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    let started = false;
    values.forEach((value, index) => {
      if (!Number.isFinite(value)) return;
      if (!started) { ctx.moveTo(x(index), y(value)); started = true; }
      else ctx.lineTo(x(index), y(value));
    });
    ctx.stroke();
  };
  drawSeries(closes, "#d4e2dc", 2);
  drawSeries(ema20, "#a8f0c2", 2);
  drawSeries(ema50, "#eeb27c", 2);
  if (analysis.stop !== null) {
    ctx.save();
    ctx.setLineDash([7, 7]);
    ctx.strokeStyle = "#ff8585";
    ctx.beginPath();
    ctx.moveTo(chartLeft, y(analysis.stop));
    ctx.lineTo(chartRight, y(analysis.stop));
    ctx.stroke();
    ctx.strokeStyle = "#72d9a0";
    ctx.beginPath();
    ctx.moveTo(chartLeft, y(analysis.target2));
    ctx.lineTo(chartRight, y(analysis.target2));
    ctx.stroke();
    ctx.restore();
  }

  ctx.fillStyle = "#171f28";
  ctx.fillRect(44, 406, 812, 70);
  ctx.fillStyle = "#edf3f1";
  ctx.font = "600 17px monospace";
  ctx.fillText(`Entry ${money(analysis.entry)}    Stop ${money(analysis.stop)}    Target 1 ${money(analysis.target1)}    Target 2 ${money(analysis.target2)}`, 64, 447);
  ctx.fillStyle = "#92a09f";
  ctx.font = "14px sans-serif";
  ctx.fillText("Educational context only — no guarantee or financial advice.", 64, 466);
  return snapshot.toDataURL("image/jpeg", 0.82);
}

function renderAlertFeed() {
  const feed = document.querySelector("#alert-feed");
  const alerts = readAlerts();
  feed.replaceChildren();
  if (!alerts.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "Abhi koi setup alert nahi mila.";
    feed.append(empty);
    return;
  }
  for (const alert of alerts) {
    const item = document.createElement("article");
    item.className = `alert-feed-item ${alert.direction.toLowerCase()}`;
    const heading = document.createElement("div");
    heading.className = "alert-feed-heading";
    const title = document.createElement("strong");
    title.textContent = `${alert.direction} · ${alert.symbol} · ${alert.interval.toUpperCase()}`;
    const time = document.createElement("span");
    time.textContent = new Date(alert.createdAt).toLocaleString();
    heading.append(title, time);
    const reason = document.createElement("p");
    reason.textContent = `Entry ${money(alert.entry)} · Stop ${money(alert.stop)} · Target ${money(alert.target2)} · RSI ${Number(alert.rsi).toFixed(1)}`;
    item.append(heading, reason);
    if (alert.image) {
      const image = document.createElement("img");
      image.src = alert.image;
      image.alt = `${alert.symbol} setup chart alert`;
      item.append(image);
    }
    const download = document.createElement("button");
    download.type = "button";
    download.className = "text-button";
    download.textContent = "Chart image download karein";
    download.addEventListener("click", () => {
      if (!alert.image) return;
      const link = document.createElement("a");
      link.href = alert.image;
      link.download = `${alert.symbol}-${alert.interval}-${alert.direction}-alert.jpg`;
      link.click();
    });
    item.append(download);
    feed.append(item);
  }
}

async function sendBrowserAlert(analysis) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const notification = new Notification(`TradeSutra: ${analysis.symbol} ${analysis.direction} setup`, {
    body: `Entry ${money(analysis.entry)} · Stop ${money(analysis.stop)} · Target 2 ${money(analysis.target2)} · Educational alert`,
  });
  notification.onclick = () => {
    window.focus();
    document.querySelector("#alerts").scrollIntoView({ behavior: "smooth" });
  };
}

function saveSetupAlert(analysis) {
  const candleKey = `${analysis.symbol}-${analysis.interval}-${analysis.time}`;
  if (lastAlertCandleTime === candleKey) return false;
  const seenKey = `alert-seen-${candleKey}-${analysis.direction}`;
  if (localStorage.getItem(seenKey) === "1") return false;
  localStorage.setItem(seenKey, "1");
  lastAlertCandleTime = candleKey;
  const alert = {
    id: `${Date.now()}-${analysis.direction}`,
    createdAt: new Date().toISOString(),
    symbol: analysis.symbol,
    interval: analysis.interval,
    direction: analysis.direction,
    entry: analysis.entry,
    stop: analysis.stop,
    target1: analysis.target1,
    target2: analysis.target2,
    rsi: analysis.rsi,
    image: createAlertImage(analysis),
  };
  writeAlerts([alert, ...readAlerts()]);
  renderAlertFeed();
  sendBrowserAlert(analysis);
  return true;
}

async function checkSetupAlerts() {
  if (!alertMonitoring) return;
  const pair = document.querySelector("#alert-pair").value;
  const interval = document.querySelector("#alert-timeframe").value;
  const direction = document.querySelector("#alert-direction").value;
  try {
    const symbol = extractSymbol(pair);
    const market = await fetchMarket(symbol, interval);
    const analysis = analyze(market.candles, symbol, interval, "live", market);
    const matchesDirection = direction === "BOTH" || analysis.direction === direction;
    if (analysis.direction !== "WAIT" && matchesDirection) {
      if (saveSetupAlert(analysis)) {
        document.querySelector("#alert-status").textContent = `${analysis.direction} setup alert created`;
        document.querySelector("#alert-next-check").textContent = `${symbol} · ${interval} · Browser notification + chart image ready`;
      } else {
        document.querySelector("#alert-status").textContent = "Monitoring active";
        document.querySelector("#alert-next-check").textContent = `${symbol} · ${interval} · Aaj ki setup candle ke liye check complete`;
      }
    } else {
      document.querySelector("#alert-status").textContent = "Monitoring active · no matching setup";
      document.querySelector("#alert-next-check").textContent = `${symbol} · ${interval} · Next closed candle check scheduled`;
    }
  } catch (error) {
    document.querySelector("#alert-status").textContent = "Monitoring paused";
    document.querySelector("#alert-next-check").textContent = error instanceof Error ? error.message : "Alert check fail hua.";
  }
  const intervalMs = interval === "15m" ? 60000 : interval === "1h" ? 60000 : interval === "4h" ? 300000 : 900000;
  document.querySelector("#alert-next-check").dataset.interval = String(intervalMs);
}

async function toggleAlerts() {
  if (alertMonitoring) {
    alertMonitoring = false;
    if (alertTimer) window.clearInterval(alertTimer);
    alertTimer = null;
    document.querySelector("#alert-toggle-label").textContent = "Alert monitoring start karein";
    document.querySelector("#alert-status").textContent = "Monitoring off";
    document.querySelector("#alert-status-dot").className = "alert-status-dot";
    document.querySelector("#alert-next-check").textContent = "Alert monitoring stopped.";
    return;
  }
  alertMonitoring = true;
  document.querySelector("#alert-toggle-label").textContent = "Alert monitoring stop karein";
  document.querySelector("#alert-status").textContent = "Monitoring active";
  document.querySelector("#alert-status-dot").className = "alert-status-dot active";
  await checkSetupAlerts();
  alertTimer = window.setInterval(checkSetupAlerts, 60000);
}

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

function formatPnlTotals(totals) {
  if (!totals.size) return "";
  return [...totals.entries()]
    .map(([asset, value]) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${money(Math.abs(value))} ${asset}`)
    .join(" · ");
}

function updateJournalDashboard(entries = readJournal()) {
  const openTrades = entries.filter((entry) => entry.status === "Open");
  const closedTrades = entries.filter((entry) => ["Win", "Loss"].includes(entry.status));
  const openTotals = new Map();
  const closedTotals = new Map();
  let openPnlPending = false;
  let closedPnlPending = false;
  for (const entry of openTrades) {
    const price = liveQuotes.get(entry.symbol);
    const pnl = Number.isFinite(price)
      ? tradePnl(Number(entry.fillEntry), price, Number(entry.quantity), entry.direction)
      : null;
    if (pnl !== null) {
      const asset = quoteAsset(entry.symbol);
      openTotals.set(asset, (openTotals.get(asset) || 0) + pnl);
    } else openPnlPending = true;
  }
  for (const entry of closedTrades) {
    const pnl = tradePnl(Number(entry.fillEntry), Number(entry.exitPrice), Number(entry.quantity), entry.direction);
    if (pnl === null) {
      closedPnlPending = true;
      continue;
    }
    const asset = quoteAsset(entry.symbol);
    closedTotals.set(asset, (closedTotals.get(asset) || 0) + pnl);
  }
  document.querySelector("#dashboard-open-count").textContent = String(openTrades.length);
  const openPnlText = formatPnlTotals(openTotals);
  const closedPnlText = formatPnlTotals(closedTotals);
  document.querySelector("#dashboard-open-pnl").textContent = openPnlText
    ? `${openPnlText}${openPnlPending ? " · partial" : ""}`
    : (openTrades.length ? "Entry/qty/quote pending" : "—");
  document.querySelector("#dashboard-closed-pnl").textContent = closedPnlText
    ? `${closedPnlText}${closedPnlPending ? " · partial" : ""}`
    : (closedPnlPending ? "Fill/exit/qty needed" : "—");
  const openPnlElement = document.querySelector("#dashboard-open-pnl");
  const closedPnlElement = document.querySelector("#dashboard-closed-pnl");
  openPnlElement.classList.toggle("pnl-negative", [...openTotals.values()].some((value) => value < 0));
  openPnlElement.classList.toggle("pnl-positive", openTotals.size > 0 && [...openTotals.values()].every((value) => value >= 0));
  closedPnlElement.classList.toggle("pnl-negative", [...closedTotals.values()].some((value) => value < 0));
  closedPnlElement.classList.toggle("pnl-positive", closedTotals.size > 0 && [...closedTotals.values()].every((value) => value >= 0));
  for (const cell of journalRows.querySelectorAll("[data-journal-pnl]")) {
    const entry = entries.find((item) => String(item.id) === cell.dataset.journalPnl);
    if (!entry || !["Open", "Win", "Loss"].includes(entry.status)) {
      cell.textContent = "—";
      cell.className = "trade-pnl";
      continue;
    }
    const price = entry.status === "Open" ? liveQuotes.get(entry.symbol) : Number(entry.exitPrice);
    const pnl = tradePnl(Number(entry.fillEntry), Number(price), Number(entry.quantity), entry.direction);
    if (pnl === null) {
      if (Number(entry.fillEntry) <= 0 || Number(entry.quantity) <= 0) {
        cell.textContent = "Fill/qty needed";
      } else if (entry.status === "Open") {
        cell.textContent = typeof liveQuotes.get(entry.symbol) === "object" ? "Quote unavailable" : "Live quote pending";
      } else {
        cell.textContent = "Exit needed";
      }
      cell.className = "trade-pnl";
      continue;
    }
    const unit = quoteAsset(entry.symbol);
    cell.textContent = `${pnl > 0 ? "+" : pnl < 0 ? "−" : ""}${money(Math.abs(pnl))} ${unit}`;
    cell.className = `trade-pnl ${pnl < 0 ? "pnl-negative" : "pnl-positive"}`;
  }
}

async function refreshJournalQuotes() {
  if (journalRefreshBusy) return;
  const symbols = [...new Set(readJournal()
    .filter((entry) => entry.status === "Open")
    .map((entry) => entry.symbol))];
  if (!symbols.length) {
    updateJournalDashboard();
    document.querySelector("#journal-market-updated").textContent = "Live P&L ke liye journal mein ek trade ko Open mark karein.";
    return;
  }
  journalRefreshBusy = true;
  try {
    const results = await Promise.all(symbols.map(async (symbol) => {
      try {
        return [symbol, await fetchLivePrice(symbol)];
      } catch (error) {
        return [symbol, { error: error instanceof Error ? error.message : "Live quote unavailable." }];
      }
    }));
    liveQuotes.clear();
    for (const [symbol, result] of results) {
      liveQuotes.set(symbol, result);
    }
    updateJournalDashboard();
    const failed = results.filter(([, result]) => typeof result !== "number").length;
    document.querySelector("#journal-market-updated").textContent = failed
      ? `Live quotes: ${symbols.length - failed}/${symbols.length} pairs · ${new Date().toLocaleTimeString()} · unavailable quotes par P&L calculate nahi hoga.`
      : `Live quotes updated ${new Date().toLocaleTimeString()} · har minute refresh.`;
  } finally {
    journalRefreshBusy = false;
  }
}

function journalNumberInput(entry, key, label) {
  const input = document.createElement("input");
  input.type = "number";
  input.min = "0";
  input.step = "any";
  input.className = "journal-number";
  input.value = Number.isFinite(Number(entry[key])) && Number(entry[key]) > 0 ? String(entry[key]) : "";
  input.placeholder = "—";
  input.setAttribute("aria-label", `${entry.symbol} ${label}`);
  input.addEventListener("change", () => {
    const value = Number(input.value);
    const updated = readJournal();
    const match = updated.find((item) => String(item.id) === String(entry.id));
    if (!match) return;
    match[key] = input.value && Number.isFinite(value) && value > 0 ? value : null;
    if (writeJournal(updated)) updateJournalDashboard(updated);
  });
  return input;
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
    for (const key of ["fillEntry", "exitPrice", "quantity"]) {
      const cell = document.createElement("td");
      cell.append(journalNumberInput(entry, key, key === "fillEntry" ? "actual fill entry" : key === "exitPrice" ? "exit price" : "quantity"));
      row.append(cell);
    }
    const pnlCell = document.createElement("td");
    pnlCell.dataset.journalPnl = String(entry.id);
    pnlCell.className = "trade-pnl";
    row.append(pnlCell);
    const statusCell = document.createElement("td");
    const status = document.createElement("select");
    status.className = "status-select";
    for (const optionValue of ["Planned", "Open", "Closed", "Win", "Loss", "Skipped"]) {
      const option = document.createElement("option");
      option.value = optionValue;
      option.textContent = optionValue;
      option.selected = optionValue === entry.status;
      status.append(option);
    }
    status.addEventListener("change", () => {
      const updated = readJournal();
      const match = updated.find((item) => String(item.id) === String(entry.id));
      if (!match) return;
      const nextStatus = status.value;
      const hasEntryAndQuantity = Number(match.fillEntry) > 0 && Number(match.quantity) > 0;
      if (nextStatus === "Open" && !hasEntryAndQuantity) {
        status.value = entry.status;
        journalMessage.textContent = "Open karne se pehle actual fill entry aur quantity enter karein.";
        journalMessage.className = "form-message error";
        return;
      }
      if (["Closed", "Win", "Loss"].includes(nextStatus) && (!hasEntryAndQuantity || Number(match.exitPrice) <= 0)) {
        status.value = entry.status;
        journalMessage.textContent = "Trade close karne se pehle actual fill entry, exit price aur quantity enter karein.";
        journalMessage.className = "form-message error";
        return;
      }
      match.status = ["Closed", "Win", "Loss"].includes(nextStatus)
        ? tradePnl(Number(match.fillEntry), Number(match.exitPrice), Number(match.quantity), match.direction) >= 0 ? "Win" : "Loss"
        : nextStatus;
      if (["Win", "Loss"].includes(match.status)) match.closedAt = new Date().toISOString();
      journalMessage.textContent = "";
      journalMessage.className = "form-message";
      if (writeJournal(updated)) renderJournal();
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
  updateJournalDashboard(entries);
  void refreshJournalQuotes();
}

saveButton.addEventListener("click", () => {
  if (!currentAnalysis || currentAnalysis.direction === "WAIT") return;
  const entries = readJournal();
  entries.unshift({
    ...currentAnalysis,
    candles: undefined,
    closes: undefined,
    ema20: undefined,
    ema50: undefined,
    fillEntry: null,
    exitPrice: null,
    quantity: null,
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    status: "Planned",
  });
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
  const header = ["Pair", "Bias", "Plan Entry", "Fill Entry", "Stop", "Target", "Exit Price", "Quantity", "PnL", "Quote Asset", "Status"];
  const rows = entries.map((entry) => [
    entry.symbol,
    entry.direction,
    entry.entry,
    entry.fillEntry,
    entry.stop,
    entry.target2,
    entry.exitPrice,
    entry.quantity,
    tradePnl(
      Number(entry.fillEntry),
      entry.status === "Open"
        ? Number(liveQuotes.get(entry.symbol))
        : ["Win", "Loss"].includes(entry.status) ? Number(entry.exitPrice) : null,
      Number(entry.quantity),
      entry.direction,
    ),
    quoteAsset(entry.symbol),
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
      ? "Candlestick chart with EMA, support, resistance, and liquidity zones"
      : "Price chart with EMA, support, resistance, and liquidity zones");
    if (currentAnalysis) renderChart(currentAnalysis);
  });
});

liquidityToggle.addEventListener("change", () => {
  if (currentAnalysis) renderChart(currentAnalysis);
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

document.querySelector("#alert-toggle").addEventListener("click", toggleAlerts);

document.querySelector("#notification-enable").addEventListener("click", async () => {
  if (!("Notification" in window)) {
    document.querySelector("#alert-next-check").textContent = "Is browser mein Notification API supported nahi hai.";
    return;
  }
  const permission = await Notification.requestPermission();
  document.querySelector("#alert-next-check").textContent = permission === "granted"
    ? "Browser notifications enabled hain."
    : "Browser notifications deny/blocked hain. In-app alerts active rahenge.";
});

document.querySelector("#clear-alerts").addEventListener("click", () => {
  if (!readAlerts().length) return;
  if (window.confirm("Setup alert history clear karni hai?")) {
    writeAlerts([]);
    renderAlertFeed();
  }
});

document.querySelectorAll(".pro-layout-button").forEach((button) => {
  button.addEventListener("click", () => {
    initializeProCharts();
    applyProChartLayout(Number(button.dataset.chartLayout));
  });
});
document.querySelector("#pro-refresh-all").addEventListener("click", () => {
  initializeProCharts();
  void Promise.all(proChartStates.slice(0, proChartLayout).map((state) => loadProChart(state)));
});
document.querySelector('a[href="#pro-charts"]').addEventListener("click", initializeProCharts);
window.addEventListener("resize", () => {
  if (currentAnalysis) renderChart(currentAnalysis);
  for (const state of proChartStates) renderProChart(state);
});
document.addEventListener("fullscreenchange", () => { for (const state of proChartStates) renderProChart(state); });
renderJournal();
window.setInterval(refreshJournalQuotes, 60_000);
renderAlertFeed();
renderAnalysis(analyze(demoCandles(), "BTCUSDT", "1h", "demo"));
resetFootprint("Demo candles mein actual Binance trade-level data nahi hota. Live analysis chalayein.", "DEMO ONLY");
if (window.location.hash === "#pro-charts") initializeProCharts();
