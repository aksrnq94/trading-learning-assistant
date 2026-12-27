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
let currentAnalysis = null;
let screenshotUrl = null;

const intervals = new Set(["15m", "1h", "4h", "1d"]);
const money = (value) => Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: value < 1 ? 6 : 2 }) : "—";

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
  const endpoints = [
    "https://api.binance.com",
    "https://api.binance.us",
    "https://api1.binance.com",
  ];
  let rows = null;
  let lastStatus = null;
  for (const baseUrl of endpoints) {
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
  drawSeries(series, "#d4e2dc", 1.5);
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
  message.textContent = "Market data load ho raha hai…";
  message.className = "form-message";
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
    renderAnalysis(analyze(candles, symbol, interval, "live"));
    message.textContent = "";
    message.className = "form-message success";
  } catch (error) {
    showError(error);
  } finally {
    analyzeButton.classList.remove("loading");
    analyzeButtonLabel.textContent = "Market analysis";
  }
});

document.querySelector("#demo-button").addEventListener("click", () => {
  try {
    renderAnalysis(analyze(demoCandles(), "BTCUSDT", "1h", "demo"));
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

window.addEventListener("resize", () => { if (currentAnalysis) renderChart(currentAnalysis); });
renderJournal();
renderAnalysis(analyze(demoCandles(), "BTCUSDT", "1h", "demo"));
