
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();

app.use(cors());
app.use(express.json({ limit: "100kb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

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

function ema(values, period) {
  const multiplier = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result = values[i] * multiplier +
      result * (1 - multiplier);
  }

  return result;
}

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

function getPipSize(symbol) {
  const pair = symbol.replace("/", "").toUpperCase();

  // Only ordinary six-letter currency pairs.
  if (!/^[A-Z]{6}$/.test(pair)) return null;

  if (pair.endsWith("JPY")) return 0.01;

  return 0.0001;
}

function roundPrice(value, symbol) {
  return Number(value.toFixed(
    symbol.includes("JPY") ? 3 :
    symbol === "BTC/USD" ? 2 :
    symbol === "XAU/USD" ? 2 : 5
  ));
}

function analyzeStructure(candles) {
  const recent = candles.slice(-21, -1);

  const previousHigh = Math.max(
    ...recent.map(c => Number(c.high))
  );

  const previousLow = Math.min(
    ...recent.map(c => Number(c.low))
  );

  const last = candles[candles.length - 1];

  const close = Number(last.close);
  const open = Number(last.open);
  const high = Number(last.high);
  const low = Number(last.low);

  const range = high - low;
  const body = Math.abs(close - open);
  const lowerWick = Math.min(open, close) - low;
  const upperWick = high - Math.max(open, close);

  const bullishBOS = close > previousHigh;
  const bearishBOS = close < previousLow;

  const bullishRejection =
    range > 0 &&
    lowerWick > body * 1.5 &&
    close > open;

  const bearishRejection =
    range > 0 &&
    upperWick > body * 1.5 &&
    close < open;

  return {
    previousHigh,
    previousLow,
    bullishBOS,
    bearishBOS,
    bullishRejection,
    bearishRejection
  };
}

// Dashboard
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Health
app.get("/health", (req, res) => {
  res.json({
    status: "healthy",
    bot: "GPT Trade Pro Sniper",
    version: "2.0.0"
  });
});

// Advanced signal engine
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

    const bullishTrend =
      fastEMA > slowEMA && last > fastEMA;

    const bearishTrend =
      fastEMA < slowEMA && last < fastEMA;

    const bullishMomentum = last > previous;
    const bearishMomentum = last < previous;

    const structure = analyzeStructure(candles);

    const buyChecks = [
      bullishTrend,
      rsi >= 50 && rsi <= 70,
      bullishMomentum,
      structure.bullishBOS || structure.bullishRejection
    ];

    const sellChecks = [
      bearishTrend,
      rsi >= 30 && rsi <= 50,
      bearishMomentum,
      structure.bearishBOS || structure.bearishRejection
    ];

    const buyScore = buyChecks.filter(Boolean).length;
    const sellScore = sellChecks.filter(Boolean).length;

    let signal = null;
    let confidence = 0;

    // Require trend, momentum and structure confirmation.
    if (buyScore === 4) {
      signal = "BUY";
      confidence = 75 + (structure.bullishBOS ? 5 : 0);
    } else if (sellScore === 4) {
      signal = "SELL";
      confidence = 75 + (structure.bearishBOS ? 5 : 0);
    }

    if (!signal) {
      return res.status(422).json({
        noSetup: true,
        error: "No qualifying BUY or SELL setup.",
        symbol: cleanSymbol,
        timeframe,
        buyScore,
        sellScore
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
        error: "Unable to calculate a valid stop loss."
      });
    }

    const pipSize = getPipSize(cleanSymbol);

    let targetDistance;
    let targetType;

    if (pipSize !== null) {
      targetDistance = pipSize * 10;
      targetType = "10 pips";
    } else {
      // Gold and Bitcoin require separate broker-specific
      // target settings before automatic trading.
      targetDistance = risk * 2;
      targetType = "2R risk/reward";
    }

    const takeProfit = signal === "BUY"
      ? entry + targetDistance
      : entry - targetDistance;

    return res.json({
      signal,
      confidence,
      symbol: cleanSymbol,
      timeframe,
      style: style || "swing",
      entry: roundPrice(entry, cleanSymbol),
      stopLoss: roundPrice(stopLoss, cleanSymbol),
      takeProfit: roundPrice(takeProfit, cleanSymbol),
      targetDistance,
      targetType,
      riskReward: (targetDistance / risk).toFixed(2) + ":1",
      readings: [
        { name: "EMA 9", value: fastEMA },
        { name: "EMA 21", value: slowEMA },
        { name: "RSI 14", value: rsi },
        { name: "Buy structure score", value: buyScore },
        { name: "Sell structure score", value: sellScore },
        { name: "Swing high", value: recentHigh },
        { name: "Swing low", value: recentLow }
      ],
      structure: {
        bullishBOS: structure.bullishBOS,
        bearishBOS: structure.bearishBOS,
        bullishRejection: structure.bullishRejection,
        bearishRejection: structure.bearishRejection
      },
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
