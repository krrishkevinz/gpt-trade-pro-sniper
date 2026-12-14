
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();

app.use(cors());
app.use(express.json({ limit: "100kb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

const VERSION = "3.1.0";

// DEMO ACCOUNT RISK SETTINGS
const DEMO_BALANCE = Number(
  process.env.DEMO_ACCOUNT_BALANCE || 39597.26
);

const DEFAULT_RISK_PERCENT = 0.5;
const MAX_RISK_PERCENT = 1.0;
const MAX_OPEN_TRADES = 1;
const AUTO_TRADING_ENABLED = false;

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

function getRiskSettings() {
  return {
    accountType: "DEMO",
    accountCurrency: "USD",
    demoBalance: DEMO_BALANCE,
    defaultRiskPercent: DEFAULT_RISK_PERCENT,
    maximumRiskPercent: MAX_RISK_PERCENT,
    defaultRiskAmount:
      Number((DEMO_BALANCE * DEFAULT_RISK_PERCENT / 100).toFixed(2)),
    maximumRiskAmount:
      Number((DEMO_BALANCE * MAX_RISK_PERCENT / 100).toFixed(2)),
    maximumOpenTrades: MAX_OPEN_TRADES,
    automaticTrading: AUTO_TRADING_ENABLED,
    lotSizeCalculation: "Requires broker contract specifications",
    tradeLimitStatus: "Requires MT5 open-position connection"
  };
}

function ema(values, period) {
  const multiplier = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result =
      values[i] * multiplier +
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

  const rs = (gains / period) / (losses / period);

  return 100 - 100 / (1 + rs);
}

function getPipSize(symbol) {
  const pair = symbol.replace("/", "").toUpperCase();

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

function getTrend(candles) {
  const closes = candles.map(c => c.close);

  if (closes.length < 50) {
    return { direction: "UNKNOWN" };
  }

  const fast = ema(closes.slice(-50), 9);
  const slow = ema(closes.slice(-50), 21);
  const last = closes[closes.length - 1];

  if (fast > slow && last > fast) {
    return { direction: "BULLISH", fast, slow };
  }

  if (fast < slow && last < fast) {
    return { direction: "BEARISH", fast, slow };
  }

  return { direction: "NEUTRAL", fast, slow };
}

function analyzeStructure(candles) {
  const recent = candles.slice(-21, -1);

  const previousHigh = Math.max(...recent.map(c => c.high));
  const previousLow = Math.min(...recent.map(c => c.low));

  const last = candles[candles.length - 1];

  const close = last.close;
  const open = last.open;
  const high = last.high;
  const low = last.low;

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
    bearishRejection,
    bullishCHOCH: bullishBOS,
    bearishCHOCH: bearishBOS
  };
}

function detectFVG(candles) {
  const result = {
    bullish: false,
    bearish: false,
    bullishZone: null,
    bearishZone: null
  };

  if (candles.length < 3) return result;

  const a = candles[candles.length - 3];
  const c = candles[candles.length - 1];

  if (c.low > a.high) {
    result.bullish = true;
    result.bullishZone = {
      low: a.high,
      high: c.low
    };
  }

  if (c.high < a.low) {
    result.bearish = true;
    result.bearishZone = {
      low: c.high,
      high: a.low
    };
  }

  return result;
}

function detectZones(candles) {
  const recent = candles.slice(-20);

  const demand = Math.min(...recent.map(c => c.low));
  const supply = Math.max(...recent.map(c => c.high));

  return { demand, supply };
}

function nearZone(price, zone, tolerance) {
  return Math.abs(price - zone) <= tolerance;
}

async function getMarketData(symbol, interval) {
  const url = new URL(
    "https://api.twelvedata.com/time_series"
  );

  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", "120");
  url.searchParams.set("apikey", API_KEY);

  const response = await fetch(url, {
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error("Market data provider unavailable.");
  }

  const data = await response.json();

  if (data.status === "error" || !data.values) {
    throw new Error(
      data.message || "Market data unavailable."
    );
  }

  const candles = data.values
    .slice()
    .reverse()
    .map(c => ({
      datetime: c.datetime,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close)
    }));

  if (
    candles.length < 50 ||
    candles.some(c =>
      !Number.isFinite(c.open) ||
      !Number.isFinite(c.high) ||
      !Number.isFinite(c.low) ||
      !Number.isFinite(c.close)
    )
  ) {
    throw new Error("Insufficient valid candle data.");
  }

  return candles;
}

function noSetup(res, details) {
  return res.status(422).json({
    noSetup: true,
    error: "No qualifying BUY or SELL setup.",
    riskManagement: getRiskSettings(),
    ...details
  });
}

// DASHBOARD
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// HEALTH
app.get("/health", (req, res) => {
  res.json({
    status: "healthy",
    bot: "GPT Trade Pro Sniper",
    version: VERSION
  });
});

// RISK SETTINGS
app.get("/api/risk-settings", (req, res) => {
  res.json({
    status: "success",
    riskManagement: getRiskSettings()
  });
});

// SIGNAL ENGINE
app.post("/api/signal", async (req, res) => {
  try {
    const { symbol, timeframe, style } = req.body || {};

    if (!symbol || !timeframe) {
      return res.status(400).json({
        error: "Symbol and timeframe are required."
      });
    }

    if (!["scalping", "swing"].includes(style)) {
      return res.status(400).json({
        error: "Select scalping or swing trading."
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

    if (!Number.isFinite(DEMO_BALANCE) || DEMO_BALANCE <= 0) {
      return res.status(503).json({
        error: "Invalid demo account balance configuration."
      });
    }

    const cleanSymbol = String(symbol)
      .trim()
      .replace("_", "/")
      .toUpperCase();

    const requestedIntervals = [
      interval,
      "1h",
      "4h",
      "1day"
    ];

    const uniqueIntervals = [...new Set(requestedIntervals)];

    const marketResults = await Promise.all(
      uniqueIntervals.map(async currentInterval => ({
        interval: currentInterval,
        candles: await getMarketData(
          cleanSymbol,
          currentInterval
        )
      }))
    );

    const markets = {};

    marketResults.forEach(item => {
      markets[item.interval] = item.candles;
    });

    const candles = markets[interval];
    const closes = candles.map(c => c.close);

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

    const trend1H = getTrend(markets["1h"]);
    const trend4H = getTrend(markets["4h"]);
    const trend1D = getTrend(markets["1day"]);

    const higherTrends = [
      trend1H.direction,
      trend4H.direction,
      trend1D.direction
    ];

    const bullishConfirmations =
      higherTrends.filter(t => t === "BULLISH").length;

    const bearishConfirmations =
      higherTrends.filter(t => t === "BEARISH").length;

    const structure = analyzeStructure(candles);
    const fvg = detectFVG(candles);
    const zones = detectZones(candles);

    const tolerance = Math.abs(last) * 0.002;

    const nearDemand = nearZone(
      last,
      zones.demand,
      tolerance
    );

    const nearSupply = nearZone(
      last,
      zones.supply,
      tolerance
    );

    const buyChecks = [
      bullishTrend,
      rsi >= 50 && rsi <= 70,
      bullishMomentum,
      structure.bullishBOS ||
        structure.bullishRejection ||
        fvg.bullish
    ];

    const sellChecks = [
      bearishTrend,
      rsi >= 30 && rsi <= 50,
      bearishMomentum,
      structure.bearishBOS ||
        structure.bearishRejection ||
        fvg.bearish
    ];

    const buyScore = buyChecks.filter(Boolean).length;
    const sellScore = sellChecks.filter(Boolean).length;

    const buyConfirmed = bullishConfirmations >= 2;
    const sellConfirmed = bearishConfirmations >= 2;

    let signal = null;

    if (buyScore === 4 && buyConfirmed) {
      signal = "BUY";
    } else if (sellScore === 4 && sellConfirmed) {
      signal = "SELL";
    }

    if (!signal) {
      return noSetup(res, {
        symbol: cleanSymbol,
        timeframe,
        style,
        buyScore,
        sellScore,
        bullishConfirmations,
        bearishConfirmations,
        higherTimeframeTrends: {
          "1H": trend1H.direction,
          "4H": trend4H.direction,
          "1D": trend1D.direction
        }
      });
    }

    const recent = candles.slice(-20);

    const recentHigh = Math.max(
      ...recent.map(c => c.high)
    );

    const recentLow = Math.min(
      ...recent.map(c => c.low)
    );

    const entry = last;

    const stopLoss = signal === "BUY"
      ? recentLow
      : recentHigh;

    const risk = Math.abs(entry - stopLoss);

    if (!Number.isFinite(risk) || risk <= 0) {
      return res.status(422).json({
        error: "Unable to calculate a valid stop loss.",
        riskManagement: getRiskSettings()
      });
    }

    const pipSize = getPipSize(cleanSymbol);

    let targetDistance;
    let targetType;

    if (pipSize !== null) {
      targetDistance = pipSize * 10;
      targetType = "10 pips";
    } else {
      targetDistance = risk * 2;
      targetType = "2R risk/reward";
    }

    const calculatedRiskReward = targetDistance / risk;

    // Reject trades where the target is smaller than the stop distance.
    if (
      !Number.isFinite(calculatedRiskReward) ||
      calculatedRiskReward < 1
    ) {
      return noSetup(res, {
        symbol: cleanSymbol,
        timeframe,
        style,
        reason: "Target is less than 1:1 reward-to-risk.",
        calculatedRiskReward:
          Number(calculatedRiskReward.toFixed(2))
      });
    }

    const takeProfit = signal === "BUY"
      ? entry + targetDistance
      : entry - targetDistance;

    let confidence =
      70 +
      (signal === "BUY"
        ? bullishConfirmations
        : bearishConfirmations) * 5;

    if (
      signal === "BUY" &&
      (structure.bullishBOS || fvg.bullish)
    ) confidence += 5;

    if (
      signal === "SELL" &&
      (structure.bearishBOS || fvg.bearish)
    ) confidence += 5;

    confidence = Math.min(confidence, 90);

    const riskSettings = getRiskSettings();

    return res.json({
      signal,
      confidence,
      symbol: cleanSymbol,
      timeframe,
      style,

      entry: roundPrice(entry, cleanSymbol),
      stopLoss: roundPrice(stopLoss, cleanSymbol),
      takeProfit: roundPrice(takeProfit, cleanSymbol),

      targetDistance,
      targetType,

      riskReward:
        calculatedRiskReward.toFixed(2) + ":1",

      riskManagement: riskSettings,

      readings: [
        { name: "EMA 9", value: fastEMA },
        { name: "EMA 21", value: slowEMA },
        { name: "RSI 14", value: rsi },
        { name: "BUY score", value: buyScore },
        { name: "SELL score", value: sellScore },
        { name: "Higher TF bullish", value: bullishConfirmations },
        { name: "Higher TF bearish", value: bearishConfirmations },
        { name: "Swing high", value: recentHigh },
        { name: "Swing low", value: recentLow }
      ],

      higherTimeframeTrends: {
        "1H": trend1H.direction,
        "4H": trend4H.direction,
        "1D": trend1D.direction
      },

      structure: {
        bullishBOS: structure.bullishBOS,
        bearishBOS: structure.bearishBOS,
        bullishCHOCH: structure.bullishCHOCH,
        bearishCHOCH: structure.bearishCHOCH,
        bullishRejection: structure.bullishRejection,
        bearishRejection: structure.bearishRejection
      },

      fairValueGap: fvg,

      supplyDemand: {
        demand: zones.demand,
        supply: zones.supply,
        nearDemand,
        nearSupply
      },

      marketTime: candles[candles.length - 1].datetime,

      execution: {
        automaticTrading: false,
        mt5Connected: false,
        orderSent: false,
        message: "Signal only. No trade has been placed."
      },

      note:
        "Rule-based technical estimate, not a guaranteed prediction. Confidence is not a measured win probability. Risk amounts are limits, not lot-size calculations."
    });

  } catch (error) {
    console.error("Signal error:", error.message);

    return res.status(500).json({
      error: error.message || "Signal engine error."
    });
  }
});

app.listen(PORT, () => {
  console.log(
    "GPT Trade Pro Sniper v" +
    VERSION +
    " running on port " +
    PORT
  );
});
