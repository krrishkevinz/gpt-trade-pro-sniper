
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();

app.use(cors());
app.use(express.json({ limit: "100kb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

// Supported timeframes
const INTERVALS = {
  "1m": "1min",
  "1min": "1min",
  "5m": "5min",
  "5min": "5min",
  "15m": "15min",
  "15min": "15min",
  "30m": "30min",
  "30min": "30min",
  "1h": "1h",
  "4h": "4h",
  "1D": "1day",
  "1day": "1day"
};

// Forex pip size
function getPipSize(symbol) {
  const pair = symbol.replace("/", "").toUpperCase();

  if (!/^[A-Z]{6}$/.test(pair)) return null;

  return pair.endsWith("JPY") ? 0.01 : 0.0001;
}

// EMA calculation
function ema(values, period) {
  const multiplier = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result = values[i] * multiplier +
      result * (1 - multiplier);
  }

  return result;
}

// RSI calculation
function calculateRSI(values, period = 14) {
  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    if (change < 0) losses -= change;
  }

  if (losses === 0) return gains === 0 ? 50 : 100;

  const averageGain = gains / period;
  const averageLoss = losses / period;

  const rs = averageGain / averageLoss;

  return 100 - (100 / (1 + rs));
}

// Dashboard
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Health check
app.get("/health", (req, res) => {
  res.json({
    status: "healthy",
    bot: "GPT Trade Pro Sniper"
  });
});

// Signal engine
app.post("/api/signal", async (req, res) => {
  try {
    const { symbol, timeframe, style } = req.body || {};

    if (!symbol || !timeframe) {
      return res.status(400).json({
        error: "Symbol and timeframe are required."
      });
    }

    const interval = INTERVALS[timeframe];

    if (!interval) {
      return res.status(400).json({
        error: "Unsupported timeframe."
      });
    }

    if (!API_KEY) {
      return res.status(503).json({
        error: "Twelve Data API key is missing in Render."
      });
    }

    const cleanSymbol = String(symbol)
      .trim()
      .replace("_", "/")
      .toUpperCase();

    const url = new URL(
      "https://api.twelvedata.com/time_series"
    );

    url.searchParams.set("symbol", cleanSymbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("outputsize", "100");
    url.searchParams.set("apikey", API_KEY);

    const response = await fetch(url);

    if (!response.ok) {
      return res.status(502).json({
        error: "Market data provider unavailable."
      });
    }

    const market = await response.json();

    if (market.status === "error" || !market.values) {
      return res.status(502).json({
        error: market.message || "Market data unavailable."
      });
    }

    const candles = market.values.slice().reverse();

    const closes = candles.map(c => Number(c.close));

    if (
      closes.length < 50 ||
      closes.some(v => !Number.isFinite(v))
    ) {
      return res.status(422).json({
        error: "Insufficient valid candle data."
      });
    }

    const fastEMA = ema(closes.slice(-50), 9);
    const slowEMA = ema(closes.slice(-50), 21);
    const rsi = calculateRSI(closes);

    const last = closes[closes.length - 1];
    const previous = closes[closes.length - 2];

    const bullish =
      fastEMA > slowEMA &&
      last > fastEMA;

    const bearish =
      fastEMA < slowEMA &&
      last < fastEMA;

    let signal = null;
    let confidence = 0;

    if (
      bullish &&
      rsi >= 50 &&
      rsi <= 70 &&
      last > previous
    ) {
      signal = "BUY";
      confidence = 70;
    } else if (
      bearish &&
      rsi >= 30 &&
      rsi <= 50 &&
      last < previous
    ) {
      signal = "SELL";
      confidence = 70;
    }

    if (!signal) {
      return res.status(422).json({
        noSetup: true,
        error: "No qualifying BUY or SELL setup.",
        symbol: cleanSymbol,
        timeframe
      });
    }

    const recent = candles.slice(-20);

    const highs = recent.map(c => Number(c.high));
    const lows = recent.map(c => Number(c.low));

    if (
      highs.some(v => !Number.isFinite(v)) ||
      lows.some(v => !Number.isFinite(v))
    ) {
      return res.status(422).json({
        error: "Invalid candle data."
      });
    }

    const recentHigh = Math.max(...highs);
    const recentLow = Math.min(...lows);

    const entry = last;

    const stopLoss = signal === "BUY"
      ? recentLow
      : recentHigh;

    const risk = Math.abs(entry - stopLoss);

    if (!Number.isFinite(risk) || risk <= 0) {
      return res.status(422).json({
        error: "Invalid stop loss."
      });
    }

    let takeProfit;
    let targetDistance;
    let targetType;

    const pipSize = getPipSize(cleanSymbol);

    if (pipSize !== null) {
      // Forex: fixed 10-pip target
      targetDistance = pipSize * 10;

      takeProfit = signal === "BUY"
        ? entry + targetDistance
        : entry - targetDistance;

      targetType = "10 pips";
    } else {
      // Gold and Bitcoin: retain a 1:2 risk/reward target.
      targetDistance = risk * 2;

      takeProfit = signal === "BUY"
        ? entry + targetDistance
        : entry - targetDistance;

      targetType = "2R risk/reward";
    }

    return res.json({
      signal,
      confidence,
      symbol: cleanSymbol,
      timeframe,
      style: style || "swing",
      entry,
      stopLoss,
      takeProfit,
      targetDistance,
      targetType,
      riskReward: (targetDistance / risk).toFixed(2) + ":1",
      readings: [
        { name: "EMA 9", value: fastEMA },
        { name: "EMA 21", value: slowEMA },
        { name: "RSI 14", value: rsi },
        { name: "Recent range", value: recentHigh - recentLow }
      ],
      forecasts: [],
      marketTime: candles[candles.length - 1].datetime,
      note: "Technical estimate, not a guaranteed prediction."
    });

  } catch (error) {
    console.error("Signal error:", error.message);

    return res.status(500).json({
      error: "Signal engine error."
    });
  }
});

app.listen(PORT, () => {
  console.log(
    "GPT Trade Pro Sniper running on port " + PORT
  );
});
