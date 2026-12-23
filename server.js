import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TF_MS, TF_SETS, closedCandles, analyse, decide, levels, backtest, defaultSpread } from "./strategy.js";

const app = express();
const dir = path.dirname(fileURLToPath(import.meta.url));
app.use(express.json({ limit: "100kb" }));

async function getCandles(symbol, interval, apiKey, size) {
  const url = new URL("https://api.twelvedata.com/time_series");
  url.search = new URLSearchParams({ symbol, interval, outputsize: String(size), timezone: "UTC", apikey: apiKey });
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  const data = await response.json();
  if (!response.ok || data.status === "error" || !data.values) {
    throw new Error(data.message || `Data unavailable for ${interval}`);
  }
  return closedCandles(data.values, interval);
}

async function load(body, size) {
  const { symbol, timeframe = "4h", style = "swing" } = body || {};
  const apiKey = body?.apiKey || process.env.TWELVE_DATA_API_KEY;
  if (!symbol || !apiKey) throw Object.assign(new Error("Symbol and Twelve Data API key are required"), { status: 400 });
  if (!TF_SETS[timeframe]) throw Object.assign(new Error("Unsupported timeframe"), { status: 400 });
  const series = Object.fromEntries(await Promise.all(
    TF_SETS[timeframe].map(async t => [t, await getCandles(symbol, t, apiKey, size)])));
  return { symbol, timeframe, style, series };
}

// Stale data means the market is closed or the feed has stopped.
function isStale(candle, interval, now = Date.now()) {
  const limit = interval === "1week" ? 14 * TF_MS["1day"]
    : interval === "1day" ? 4 * TF_MS["1day"]
    : 2 * TF_MS[interval] + 120e3;
  return !candle || now - candle.end > limit;
}

app.get("/", (req, res) => res.sendFile(path.join(dir, "index.html")));
app.get("/api/health", (req, res) => res.json({ status: "online" }));

app.post("/api/signal", async (req, res) => {
  try {
    const { symbol, timeframe, style, series } = await load(req.body, 101);
    const stale = Object.keys(series).find(t => isStale(series[t].at(-1), t));
    if (stale) return res.status(422).json({ error: `Market closed or data is old (${stale}).` });

    const analyses = Object.fromEntries(Object.entries(series).map(([t, c]) => [t, analyse(c, symbol)]));
    const d = decide(analyses, timeframe);
    const breakdown = Object.entries(analyses).map(([t, a]) => ({ timeframe: t, direction: a.direction, score: a.score, rsi: a.rsi }));
    if (!d.signal) return res.status(422).json({ error: "No confirmed setup.", breakdown });

    const a = analyses[timeframe];
    const l = levels(d.signal, a.last, a.atr, symbol, style);
    const p = a.last > 500 ? 2 : a.last > 50 ? 3 : a.last > 5 ? 4 : 5;
    res.json({
      symbol, signal: d.signal, agree: d.agree, total: 4,
      entry: a.last.toFixed(p), stopLoss: l.stopLoss.toFixed(p), takeProfit: l.takeProfit.toFixed(p),
      candleClosed: series[timeframe].at(-1).end,
      validUntil: series[timeframe].at(-1).end + TF_MS[timeframe],
      breakdown,
      readings: [
        { name: "EMA 20/50", value: a.fast > a.slow ? "Bullish" : "Bearish" },
        { name: "Momentum", value: a.momentum > 0 ? "Positive" : a.momentum < 0 ? "Negative" : "Flat" },
        { name: "RSI", value: a.rsi.toFixed(1) },
        { name: "Recent move", value: (100 * a.momentum / a.last).toFixed(3) + "%" },
        { name: "Recent high / low", value: a.recentHigh.toFixed(p) + " / " + a.recentLow.toFixed(p) },
        { name: "Timeframes", value: `${d.buys} buy / ${d.sells} sell / ${d.mixed} mixed` }
      ]
    });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || "Market data request failed" });
  }
});

app.post("/api/backtest", async (req, res) => {
  try {
    const { symbol, timeframe, style, series } = await load(req.body, 5000);
    const asked = Number(req.body.spread);
    const spread = req.body.spread !== "" && req.body.spread != null && asked >= 0 ? asked : defaultSpread(symbol);
    res.json({ symbol, timeframe, style, ...backtest(series, timeframe, symbol, style, spread) });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || "Backtest failed" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log(`GPT Trade Pro running on port ${PORT}`));
