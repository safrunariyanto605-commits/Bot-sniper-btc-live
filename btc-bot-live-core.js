export const todayKey = () => new Date().toISOString().slice(0, 10);

export const fmtId = (num, dec = 2) => {
  const n = Number(num);
  if (!Number.isFinite(n)) return "-";
  return n.toLocaleString("id-ID", {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });
};

export const TF_INTERVAL_MAP = {
  M5: "5m",
  M15: "15m",
  H1: "1h",
};

export const TF_MS_MAP = {
  M5: 5 * 60 * 1000,
  M15: 15 * 60 * 1000,
  H1: 60 * 60 * 1000,
};

export const TF_HORIZON_MAP = {
  M5: "15 menit sampai 1 jam",
  M15: "15 menit sampai 3 jam",
  H1: "1 jam sampai 8 jam",
};

export const SIGNAL_MAX_AGE_MS = 3 * 60 * 60 * 1000;
export const PENDING_LIMIT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export function mapScoreToConfidence(score) {
  const absScore = Math.abs(Number(score) || 0);
  const table = {
    0: 40,
    1: 48,
    2: 55,
    3: 64,
    4: 73,
    5: 82,
  };
  if (absScore in table) return table[absScore];
  return Math.min(92, 82 + (absScore - 5) * 4);
}

// ==================== OTAK UTAMA MODE LIVE - FINAL ====================
// Perbaikan final: double onAfterSuccess, dryRun LIMIT stuck, partial fill hilang,
// minus 4164, rollback proteksi, cancel proteksi pakai ID tersimpan,
// updateConfig tidak timpa manual kustom, marginType diblokir saat posisi terbuka,
// restore sync catat PnL, pending dibersihkan kalau proteksi gagal.
export class BtcBotCoreLive {
  constructor(initialConfig = {}, liveAdapter = null) {
    const initMode = initialConfig.mode === "MANUAL" ? "MANUAL" : "LIVE_AUTO";
    const safeBalance = Math.max(1, Number(initialConfig.balance ?? 10) || 10);
    const rawRisk = Number(initialConfig.riskPct ?? 1.0);
    const safeRisk = Number.isFinite(rawRisk) && rawRisk > 0 ? Math.max(0.1, Math.min(1.0, rawRisk)) : 1.0;
    const rawLev = Number(initialConfig.leverage ?? 5);
    const safeLev = Number.isFinite(rawLev) ? Math.max(1, Math.min(5, Math.round(rawLev))) : 5;
    const initMarginType = initialConfig.marginType === "CROSSED" ? "CROSSED" : "ISOLATED";

    this.config = {
      symbol: "BTCUSDT",
      timeframe: "M15",
      riskPct: safeRisk,
      leverage: safeLev,
      marginType: initMarginType,
      balance: safeBalance,
      dailyLossLimitPct: 3.0,
      apiErrorThreshold: 3,
      apiCooldownMs: 5 * 60 * 1000,
      mode: initMode,
      running: true,
      liveArmed: false,
      testnet: false,
      dryRun: false,
      ...initialConfig,
      maxRiskPct: 1.0,
      maxLeverage: 5,
      feeRate: 0.0004,
      slippageRate: 0.0002,
      minQty: 0.001,
      minNotional: 5,
    };

    this._enforceSafetyBounds();

    this.liveSignal = {
      status: "LOADING",
      side: "NEUTRAL",
      style: "Scalping",
      horizon: TF_HORIZON_MAP[this.config.timeframe] || "15 menit sampai 3 jam",
      confidence: null,
      score: null,
      entry: null,
      sl: null,
      tp1: null,
      tp2: null,
      tp3: null,
      lockedEntry: null,
      lockedSl: null,
      lockedTp1: null,
      lockedTp2: null,
      lockedTp3: null,
      ema50Invalidation: null,
      rsiInvalidation: null,
      lockedEma50Invalidation: null,
      lockedRsiInvalidation: null,
      change24hPct: null,
      rangePct: null,
      summary: "Menunggu data pasar live dari Binance Futures...",
      invalidation: "Menunggu data candle live untuk evaluasi invalidasi.",
      source: "Binance Futures",
      refPrice: null,
      stamp: null,
      timestampMs: null,
    };

    this._manualEma50Touched = false;
    this._manualRsiTouched = false;

    this.manualDraft = {
      side: "SELL",
      orderType: "MARKET",
      entry: "",
      sl: "",
      tp1: "",
      tp2: "",
      tp3: "",
      sizingMode: "RISK",
      qty: "",
      riskPct: this.config.riskPct,
      leverage: this.config.leverage,
      balance: this.config.balance,
      ema50Invalidation: null,
      rsiInvalidation: null,
    };

    this.manualSaved = null;

    this.candles = [];
    this.marketReady = false;
    this._lastCandleRolloverNoticeMs = 0;
    this._limitPollInFlight = false;

    this.state = {
      price: null,
      ema20: null,
      ema50: null,
      ema100: null,
      rsi14: null,
      swingHigh: null,
      swingLow: null,
      invalidated: false,
      invalidationReason: null,
      position: null,
      pendingOrder: null,
      realizedPnl: 0,
      dailyRealizedPnl: 0,
      dailyPnlDate: todayKey(),
      dailyLossStopped: false,
      lockedDailyBalance: null,
      totalFeePaid: 0,
      totalSlippageCost: 0,
      consecutiveApiErrors: 0,
      apiCooldownUntil: 0,
      isClosing: false,
      wins: 0,
      losses: 0,
      logs: [],
      validationError: null,
      lastBackupAt: null,
    };

    this.liveAdapter = liveAdapter;
    this._log(
      "LIVE",
      `Otak ${this.config.symbol} ${this.config.timeframe} aktif (${this.config.mode}, margin=${this.config.marginType}, testnet=${this.config.testnet ? "ON" : "OFF"}, dryRun=${this.config.dryRun ? "ON" : "OFF"}).`
    );
    this.backupState();
  }

  _enforceSafetyBounds() {
    this.config.maxRiskPct = 1.0;
    this.config.maxLeverage = 5;
    this.config.feeRate = 0.0004;
    this.config.slippageRate = 0.0002;
    this.config.minQty = 0.001;
    this.config.minNotional = 5;
    this.config.timeframe = TF_INTERVAL_MAP[this.config.timeframe] ? this.config.timeframe : "M15";
    this.config.mode = this.config.mode === "MANUAL" ? "MANUAL" : "LIVE_AUTO";
    this.config.marginType = this.config.marginType === "CROSSED" ? "CROSSED" : "ISOLATED";
    this.config.testnet = Boolean(this.config.testnet);
    this.config.dryRun = Boolean(this.config.dryRun);

    const risk = Number(this.config.riskPct);
    this.config.riskPct = Number.isFinite(risk) && risk > 0 ? Math.max(0.1, Math.min(1.0, risk)) : 1.0;

    const lev = Number(this.config.leverage);
    this.config.leverage = Number.isFinite(lev) ? Math.max(1, Math.min(5, Math.round(lev))) : 5;

    const bal = Number(this.config.balance);
    this.config.balance = Number.isFinite(bal) && bal >= 1 ? bal : 10;

    const dLimit = Number(this.config.dailyLossLimitPct);
    this.config.dailyLossLimitPct = Number.isFinite(dLimit) && dLimit > 0 ? dLimit : 3.0;
  }

  _lockDailyBalanceIfNeeded(overrideBalance = null) {
    this._syncDailyPnlDate();
    if (this.state.lockedDailyBalance === null || !Number.isFinite(Number(this.state.lockedDailyBalance))) {
      const candidate = Number(overrideBalance ?? this.config.balance);
      this.state.lockedDailyBalance = Number.isFinite(candidate) && candidate >= 1 ? candidate : this.config.balance;
    }
  }

  _syncDailyPnlDate() {
    const currentDay = todayKey();
    if (this.state.dailyPnlDate !== currentDay) {
      this.state.dailyPnlDate = currentDay;
      this.state.dailyRealizedPnl = 0;
      this.state.lockedDailyBalance = Number.isFinite(Number(this.config.balance)) && Number(this.config.balance) >= 1
        ? Number(this.config.balance)
        : 10;
      if (this.state.dailyLossStopped) {
        this.state.dailyLossStopped = false;
        this._log("INFO", `Pergantian hari (${currentDay}): dailyRealizedPnl direset ke 0, batas dikunci ke ${fmtId(this.state.lockedDailyBalance)} USDT.`);
      }
    } else if (this.state.lockedDailyBalance === null) {
      this.state.lockedDailyBalance = Number(this.config.balance);
    }
  }

  _log(level, message) {
    this.state.logs = [
      {
        id: `live_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        time: new Date().toLocaleTimeString("id-ID", { hour12: false }),
        level,
        message,
      },
      ...this.state.logs,
    ].slice(0, 120);
  }

  _roundStep(val, step = 0.001) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return 0;
    const inv = 1 / step;
    return Number((Math.floor(num * inv) / inv).toFixed(3));
  }

  _applyExecutionPrice(rawPrice, side, isEntry) {
    const px = Number(rawPrice);
    if (!Number.isFinite(px) || px <= 0) return NaN;
    if (this.config.dryRun) return Number(px.toFixed(2));
    const slip = px * this.config.slippageRate;
    if (isEntry) {
      return Number((side === "BUY" ? px + slip : px - slip).toFixed(2));
    }
    return Number((side === "BUY" ? px - slip : px + slip).toFixed(2));
  }

  _calcFee(price, qty) {
    if (this.config.dryRun) return 0;
    const p = Number(price);
    const q = Number(qty);
    if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0 || q <= 0) return 0;
    return Number((p * q * this.config.feeRate).toFixed(4));
  }

  _calcRsiFromCloses(closes, period = 14) {
    if (!Array.isArray(closes) || closes.length < period + 1) return null;
    const valid = closes.map(Number).filter((v) => Number.isFinite(v) && v > 0);
    if (valid.length < period + 1) return null;

    let sumGain = 0;
    let sumLoss = 0;
    for (let i = 1; i <= period; i++) {
      const diff = valid[i] - valid[i - 1];
      if (diff > 0) sumGain += diff;
      else sumLoss += Math.abs(diff);
    }

    let avgGain = sumGain / period;
    let avgLoss = sumLoss / period;

    for (let i = period + 1; i < valid.length; i++) {
      const diff = valid[i] - valid[i - 1];
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? Math.abs(diff) : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }

    if (avgLoss === 0) {
      return avgGain === 0 ? 50.0 : 100.0;
    }
    const rs = avgGain / avgLoss;
    const rsi = 100 - 100 / (1 + rs);
    return Number(Math.max(0, Math.min(100, rsi)).toFixed(1));
  }

  _calcEmaSeries(closes, period) {
    if (!Array.isArray(closes) || closes.length === 0) return [];
    const valid = closes.map(Number);
    const out = new Array(valid.length).fill(null);
    if (valid.length < period) {
      return out;
    }

    let smaSum = 0;
    for (let i = 0; i < period; i++) {
      smaSum += valid[i];
    }
    let ema = smaSum / period;
    out[period - 1] = Number(ema.toFixed(2));

    const k = 2 / (period + 1);
    for (let i = period; i < valid.length; i++) {
      ema = valid[i] * k + ema * (1 - k);
      out[i] = Number(ema.toFixed(2));
    }
    return out;
  }

  _computeSwingFromPriorCandles(candleList, lookback = 20) {
    if (!Array.isArray(candleList) || candleList.length < 2) {
      return { swingHigh: null, swingLow: null };
    }
    const prior = candleList.slice(0, -1).slice(-lookback);
    if (!prior.length) return { swingHigh: null, swingLow: null };

    const highs = prior.map((c) => Number(c.h)).filter((v) => Number.isFinite(v) && v > 0);
    const lows = prior.map((c) => Number(c.l)).filter((v) => Number.isFinite(v) && v > 0);

    return {
      swingHigh: highs.length ? Number(Math.max(...highs).toFixed(2)) : null,
      swingLow: lows.length ? Number(Math.min(...lows).toFixed(2)) : null,
    };
  }

  recordApiError(contextLabel, err) {
    const now = Date.now();
    this.state.consecutiveApiErrors += 1;
    const msg = err && err.message ? err.message : String(err);
    this._log("ERROR", `${contextLabel} gagal (${this.state.consecutiveApiErrors}/${this.config.apiErrorThreshold}): ${msg}`);

    if (this.state.consecutiveApiErrors >= this.config.apiErrorThreshold) {
      this.state.apiCooldownUntil = now + this.config.apiCooldownMs;
      this.state.consecutiveApiErrors = 0;
      this._log("COOLDOWN", "Error API 3x beruntun! Jeda eksekusi baru 5 menit diaktifkan.");
    }
    this.backupState();
  }

  resetApiError() {
    this.state.consecutiveApiErrors = 0;
  }

  isInApiCooldown() {
    const now = Date.now();
    if (this.state.apiCooldownUntil > now) {
      return true;
    }
    if (this.state.apiCooldownUntil !== 0 && this.state.apiCooldownUntil <= now) {
      this.state.apiCooldownUntil = 0;
      this._log("INFO", "Jeda 5 menit akibat error API selesai.");
    }
    return false;
  }

  clearInvalidation(reason = "Reset manual oleh user") {
    if (!this.state.invalidated && !this.state.invalidationReason) {
      return this.getSnapshot();
    }
    this.state.invalidated = false;
    this.state.invalidationReason = null;
    this.state.validationError = null;
    this._log("RESET_INVALIDATION", `Status invalidasi dibersihkan (${reason}). Entry baru diizinkan kembali.`);
    this.backupState();
    return this.getSnapshot();
  }

  _checkDailyLossStop() {
    this._lockDailyBalanceIfNeeded();
    const baseForLimit = Number(this.state.lockedDailyBalance) || Number(this.config.balance);
    const maxDailyLoss = -Math.abs((baseForLimit * this.config.dailyLossLimitPct) / 100);

    if (this.state.dailyRealizedPnl <= maxDailyLoss && !this.state.dailyLossStopped) {
      this.state.dailyLossStopped = true;
      this._log(
        "AUTO_STOP",
        `Batas rugi harian ${this.config.dailyLossLimitPct}% tercapai (${fmtId(this.state.dailyRealizedPnl)} USDT / batas ${fmtId(maxDailyLoss)} USDT dari modal terkunci ${fmtId(baseForLimit)} USDT). Entry baru diblokir; posisi terbuka tetap dijaga.`
      );
    }
  }

  isSignalExpired(signalObj = this.liveSignal) {
    const ts = Number(signalObj?.timestampMs);
    if (!Number.isFinite(ts) || ts <= 0) return true;
    return Date.now() - ts > SIGNAL_MAX_AGE_MS;
  }

  isManualSavedExpired(savedObj = this.manualSaved) {
    if (!savedObj) return false;
    const ts = Number(savedObj.savedAtMs);
    if (!Number.isFinite(ts) || ts <= 0) return true;
    return Date.now() - ts > SIGNAL_MAX_AGE_MS;
  }

  backupState() {
    const payload = {
      savedAt: new Date().toISOString(),
      config: { ...this.config },
      manualDraft: { ...this.manualDraft },
      manualEma50Touched: Boolean(this._manualEma50Touched),
      manualRsiTouched: Boolean(this._manualRsiTouched),
      manualSaved: this.manualSaved ? { ...this.manualSaved } : null,
      candles: this.candles.map((c) => ({ ...c })),
      marketReady: Boolean(this.marketReady),
      liveSignal: { ...this.liveSignal },
      state: {
        price: this.state.price,
        ema20: this.state.ema20,
        ema50: this.state.ema50,
        ema100: this.state.ema100,
        rsi14: this.state.rsi14,
        swingHigh: this.state.swingHigh,
        swingLow: this.state.swingLow,
        invalidated: this.state.invalidated,
        invalidationReason: this.state.invalidationReason,
        position: this.state.position ? { ...this.state.position } : null,
        pendingOrder: this.state.pendingOrder ? { ...this.state.pendingOrder } : null,
        realizedPnl: this.state.realizedPnl,
        dailyRealizedPnl: this.state.dailyRealizedPnl,
        dailyPnlDate: this.state.dailyPnlDate,
        dailyLossStopped: this.state.dailyLossStopped,
        lockedDailyBalance: this.state.lockedDailyBalance,
        totalFeePaid: this.state.totalFeePaid,
        totalSlippageCost: this.state.totalSlippageCost,
        wins: this.state.wins,
        losses: this.state.losses,
      },
    };
    this.state.lastBackupAt = payload.savedAt;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("BTC_BOT_CORE_LIVE_BACKUP", JSON.stringify(payload));
      }
    } catch (_) {}
    return payload;
  }

  restoreState(verifiedRemotePositions = null) {
    try {
      if (typeof localStorage === "undefined") return false;
      const raw = localStorage.getItem("BTC_BOT_CORE_LIVE_BACKUP");
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (parsed.config) {
        this.config = {
          ...this.config,
          ...parsed.config,
        };
        this._enforceSafetyBounds();
      }
      if (typeof parsed.manualEma50Touched === "boolean") {
        this._manualEma50Touched = parsed.manualEma50Touched;
      }
      if (typeof parsed.manualRsiTouched === "boolean") {
        this._manualRsiTouched = parsed.manualRsiTouched;
      }
      if (parsed.manualDraft) {
        this.manualDraft = {
          ...this.manualDraft,
          ...parsed.manualDraft,
        };
      }
      if (parsed.manualSaved) {
        this.manualSaved = { ...parsed.manualSaved };
      }
      if (Array.isArray(parsed.candles) && parsed.candles.length > 0) {
        this.candles = parsed.candles.map((c) => ({ ...c }));
        this.marketReady = Boolean(parsed.marketReady);
      }
      if (parsed.liveSignal && parsed.liveSignal.timestampMs) {
        this.liveSignal = { ...this.liveSignal, ...parsed.liveSignal };
      }
      if (parsed.state) {
        this.state = {
          ...this.state,
          ...parsed.state,
          isClosing: false,
          pendingOrder: parsed.state.pendingOrder ? { ...parsed.state.pendingOrder } : null,
        };
      }

      if (Array.isArray(verifiedRemotePositions) && this.state.position) {
        this._applyRemotePositionRisk(verifiedRemotePositions);
      }

      this._lockDailyBalanceIfNeeded();
      this._log("RESTORE", "Backup state LIVE dipulihkan.");
      return true;
    } catch (_) {
      return false;
    }
  }

  _applyRemotePositionRisk(positions) {
    if (!this.state.position || !Array.isArray(positions)) return false;
    const sym = String(this.state.position.symbol || this.config.symbol).toUpperCase();
    const activeRemote = positions.find(
      (p) => String(p?.symbol || "").toUpperCase() === sym && Math.abs(Number(p?.positionAmt || 0)) > 0
    );

    if (!activeRemote) {
      const pos = this.state.position;
      const pxNow = Number(this.state.price);
      if (pos && Number.isFinite(pxNow) && pxNow > 0) {
        this._recordRealizedCloseStats(pos, pos.qty, pxNow, pxNow, "RESTORE_SYNC_EST", true, null);
        this._log("RESTORE_SYNC", `Posisi ${sym} sudah tidak aktif di Binance (positionRisk). PnL dicatat dari harga live saat restore (estimasi) dan posisi hantu dibersihkan.`);
      } else {
        this.state.position = null;
        this._log("RESTORE_SYNC", `Posisi ${sym} sudah tidak aktif di Binance (positionRisk). Posisi hantu dibersihkan tanpa PnL karena harga live belum tersedia.`);
      }
      this.state.isClosing = false;
      this._checkDailyLossStop();
      this.backupState();
      return true;
    }

    const remoteQty = this._roundStep(Math.abs(Number(activeRemote.positionAmt)), this.config.minQty);
    const remoteEntry = Number(activeRemote.entryPrice);
    let changed = false;

    if (remoteQty >= this.config.minQty && remoteQty !== Number(this.state.position.qty)) {
      this.state.position.qty = remoteQty;
      changed = true;
    }
    if (Number.isFinite(remoteEntry) && remoteEntry > 0 && Math.abs(remoteEntry - Number(this.state.position.entry)) > 0.01) {
      this.state.position.entry = Number(remoteEntry.toFixed(2));
      changed = true;
    }

    if (changed) {
      this._log(
        "RESTORE_SYNC",
        `Posisi ${sym} disinkronkan dari Binance: Qty ${this.state.position.qty.toFixed(3)} @ ${fmtId(this.state.position.entry)}.`
      );
      this.backupState();
    }
    return changed;
  }

  async syncPositionRiskOnRestore() {
    if (!this.state.position && !this.state.pendingOrder) return this.getSnapshot();
    if (!this.liveAdapter) return this.getSnapshot();
    try {
      if (typeof this.liveAdapter.syncServerTime === "function") {
        await this.liveAdapter.syncServerTime().catch(() => {});
      }
      if (this.state.position && typeof this.liveAdapter.fetchPositionRisk === "function") {
        const positions = await this.liveAdapter.fetchPositionRisk(this.config.symbol);
        if (Array.isArray(positions)) {
          this._applyRemotePositionRisk(positions);
        }
      }
      if (this.state.pendingOrder) {
        await this.pollPendingLimitOrder();
      }
    } catch (err) {
      this._log("WARN", `Gagal verifikasi positionRisk saat restore: ${err && err.message ? err.message : String(err)}`);
    }
    return this.getSnapshot();
  }

  _computeDetailedSignal(px, ema20, ema50, ema100, rsi14, swingHigh, swingLow, change24hPct, existingSignal = null) {
    const priceNum = Number(px);
    if (!Number.isFinite(priceNum) || priceNum <= 0) {
      return {
        ...this.liveSignal,
        status: "LOADING",
        side: "NEUTRAL",
        horizon: TF_HORIZON_MAP[this.config.timeframe] || "15 menit sampai 3 jam",
      };
    }

    let score = 0;
    const reasons = [];

    if (Number.isFinite(Number(ema20)) && Number.isFinite(Number(ema50))) {
      if (ema20 < ema50) {
        score -= 2;
        reasons.push(`EMA20 (${fmtId(ema20)}) < EMA50 (${fmtId(ema50)}) [-2]`);
      } else if (ema20 > ema50) {
        score += 2;
        reasons.push(`EMA20 (${fmtId(ema20)}) > EMA50 (${fmtId(ema50)}) [+2]`);
      }
    }

    if (Number.isFinite(Number(ema100))) {
      if (priceNum < ema100) {
        score -= 1;
        reasons.push(`Harga < EMA100 (${fmtId(ema100)}) [-1]`);
      } else if (priceNum > ema100) {
        score += 1;
        reasons.push(`Harga > EMA100 (${fmtId(ema100)}) [+1]`);
      }
    }

    if (Number.isFinite(Number(rsi14))) {
      if (rsi14 >= 60) {
        score += 1;
        reasons.push(`RSI14 ${rsi14.toFixed(1)} >= 60 [+1]`);
      } else if (rsi14 <= 40) {
        score -= 1;
        reasons.push(`RSI14 ${rsi14.toFixed(1)} <= 40 [-1]`);
      } else {
        reasons.push(`RSI14 ${rsi14.toFixed(1)} netral [0]`);
      }
    }

    const chg = Number.isFinite(Number(change24hPct)) ? Number(change24hPct) : this.liveSignal.change24hPct;
    if (Number.isFinite(Number(chg))) {
      if (chg >= 1.0) {
        score += 1;
        reasons.push(`24h ${chg >= 0 ? "+" : ""}${chg.toFixed(2)}% [+1]`);
      } else if (chg <= -1.0) {
        score -= 1;
        reasons.push(`24h ${chg.toFixed(2)}% [-1]`);
      } else {
        reasons.push(`24h ${chg >= 0 ? "+" : ""}${chg.toFixed(2)}% [0]`);
      }
    }

    let rangePct = null;
    if (Number.isFinite(Number(swingLow)) && Number.isFinite(Number(swingHigh)) && swingHigh > swingLow) {
      rangePct = Math.max(0, Math.min(100, Math.round(((priceNum - swingLow) / (swingHigh - swingLow)) * 100)));
      if (rangePct <= 20) {
        score += 1;
        reasons.push(`Range ${rangePct}% (<=20%) [+1]`);
      } else if (rangePct >= 80) {
        score -= 1;
        reasons.push(`Range ${rangePct}% (>=80%) [-1]`);
      } else {
        reasons.push(`Range ${rangePct}% (20-80%) [0]`);
      }
    }

    const side = score > 0 ? "BUY" : score < 0 ? "SELL" : "NEUTRAL";
    const confidence = mapScoreToConfidence(score);
    const nowMs = Date.now();

    const prevExpired = existingSignal ? this.isSignalExpired(existingSignal) : true;
    const sameSideActiveLock =
      existingSignal &&
      existingSignal.side === side &&
      side !== "NEUTRAL" &&
      !prevExpired &&
      Number.isFinite(Number(existingSignal.lockedEntry)) &&
      Number.isFinite(Number(existingSignal.lockedSl));

    if (
      this.state.invalidated &&
      !this.state.position &&
      existingSignal &&
      existingSignal.side !== side &&
      side !== "NEUTRAL"
    ) {
      this.state.invalidated = false;
      this.state.invalidationReason = null;
      this._log("AUTO_RESET_INVALIDATION", `Arah sinyal berubah ke ${side}; status invalidasi lama direset otomatis.`);
    } else if (this.state.invalidated && !this.state.position && prevExpired && side !== "NEUTRAL") {
      this.state.invalidated = false;
      this.state.invalidationReason = null;
      this._log("AUTO_RESET_INVALIDATION", `Sinyal sebelumnya kadaluarsa; status invalidasi direset untuk sinyal ${side} baru.`);
    }

    let lockedEntry;
    let lockedSl;
    let lockedTp1;
    let lockedTp2;
    let lockedTp3;

    if (sameSideActiveLock) {
      lockedEntry = Number(existingSignal.lockedEntry);
      lockedSl = Number(existingSignal.lockedSl);
      lockedTp1 = existingSignal.lockedTp1;
      lockedTp2 = existingSignal.lockedTp2;
      lockedTp3 = existingSignal.lockedTp3;
    } else if (side === "NEUTRAL") {
      lockedEntry = Number(priceNum.toFixed(2));
      lockedSl = null;
      lockedTp1 = null;
      lockedTp2 = null;
      lockedTp3 = null;
    } else {
      const baseEntry = Number(priceNum.toFixed(2));
      const slDist = Math.max(80, Number((baseEntry * 0.0033).toFixed(2)));
      lockedEntry = baseEntry;
      lockedSl =
        side === "SELL"
          ? Number((lockedEntry + slDist).toFixed(2))
          : Number((lockedEntry - slDist).toFixed(2));
      lockedTp1 =
        side === "SELL"
          ? Number((lockedEntry - slDist * 2).toFixed(2))
          : Number((lockedEntry + slDist * 2).toFixed(2));
      lockedTp2 =
        side === "SELL"
          ? Number((lockedEntry - slDist * 3).toFixed(2))
          : Number((lockedEntry + slDist * 3).toFixed(2));
      lockedTp3 =
        side === "SELL"
          ? Number((lockedEntry - slDist * 4).toFixed(2))
          : Number((lockedEntry + slDist * 4).toFixed(2));
    }

    const currentEma50Round = Number.isFinite(Number(ema50)) ? Math.round(Number(ema50)) : null;
    const currentRsiInv = side === "SELL" ? 55 : side === "BUY" ? 45 : null;

    const lockedEma50Invalidation =
      sameSideActiveLock && Number.isFinite(Number(existingSignal.lockedEma50Invalidation))
        ? Number(existingSignal.lockedEma50Invalidation)
        : currentEma50Round;

    const lockedRsiInvalidation =
      sameSideActiveLock && Number.isFinite(Number(existingSignal.lockedRsiInvalidation))
        ? Number(existingSignal.lockedRsiInvalidation)
        : currentRsiInv;

    const horizon = TF_HORIZON_MAP[this.config.timeframe] || "15 menit sampai 3 jam";

    const summary =
      side === "NEUTRAL"
        ? `Skor teknikal ${score} (NEUTRAL — Tidak Ada Sinyal). Faktor: ${reasons.join(" • ") || "menunggu indikator"}.`
        : `Struktur ${this.config.timeframe} ${side} (Skor ${score}, Confidence ${confidence}%): ${reasons.join(" • ")}.`;

    const invalidation =
      side === "SELL"
        ? `Sinyal SELL batal jika candle ${this.config.timeframe} tutup solid di atas swing high (${swingHigh !== null ? fmtId(swingHigh) : "-"}) atau harga > EMA50 terkunci (${lockedEma50Invalidation ?? "-"}) dengan RSI > ${lockedRsiInvalidation ?? "-"}.`
        : side === "BUY"
        ? `Sinyal BUY batal jika candle ${this.config.timeframe} tutup solid di bawah swing low (${swingLow !== null ? fmtId(swingLow) : "-"}) atau harga < EMA50 terkunci (${lockedEma50Invalidation ?? "-"}) dengan RSI < ${lockedRsiInvalidation ?? "-"}.`
        : `Tidak ada sinyal aktif (skor 0). Menunggu struktur arah yang jelas pada ${this.config.timeframe}.`;

    const stampMs = sameSideActiveLock ? Number(existingSignal.timestampMs) : nowMs;
    const stampStr = sameSideActiveLock
      ? existingSignal.stamp
      : new Date(nowMs).toLocaleString("id-ID", { hour12: false });

    return {
      status: side,
      side,
      style: "Scalping",
      horizon,
      confidence,
      score,
      entry: lockedEntry,
      sl: lockedSl,
      tp1: lockedTp1,
      tp2: lockedTp2,
      tp3: lockedTp3,
      lockedEntry,
      lockedSl,
      lockedTp1,
      lockedTp2,
      lockedTp3,
      ema50Invalidation: lockedEma50Invalidation,
      rsiInvalidation: lockedRsiInvalidation,
      lockedEma50Invalidation,
      lockedRsiInvalidation,
      liveEma50: currentEma50Round,
      change24hPct: Number.isFinite(Number(chg)) ? Number(chg.toFixed(2)) : null,
      rangePct,
      summary,
      invalidation,
      source: "Binance Futures",
      refPrice: Number(priceNum.toFixed(2)),
      stamp: stampStr,
      timestampMs: stampMs,
    };
  }

  _recalculateIndicatorsAndSignal(change24hPct = undefined) {
    if (!Array.isArray(this.candles) || this.candles.length === 0) return;

    const closes = this.candles.map((c) => Number(c.c));
    const e20Arr = this._calcEmaSeries(closes, 20);
    const e50Arr = this._calcEmaSeries(closes, 50);
    const e100Arr = this._calcEmaSeries(closes, 100);

    for (let i = 0; i < this.candles.length; i++) {
      this.candles[i].ema20 = e20Arr[i];
      this.candles[i].ema50 = e50Arr[i];
      this.candles[i].ema100 = e100Arr[i];
    }

    const lastIdx = this.candles.length - 1;
    const px =
      Number.isFinite(Number(this.state.price)) && this.state.price > 0
        ? Number(this.state.price)
        : Number(this.candles[lastIdx].c);

    this.state.price = Number(px.toFixed(2));
    this.state.ema20 = e20Arr[lastIdx];
    this.state.ema50 = e50Arr[lastIdx];
    this.state.ema100 = e100Arr[lastIdx];
    this.state.rsi14 = this._calcRsiFromCloses(closes, 14);

    const swings = this._computeSwingFromPriorCandles(this.candles, 20);
    this.state.swingHigh = swings.swingHigh;
    this.state.swingLow = swings.swingLow;

    const chgArg = change24hPct !== undefined ? change24hPct : this.liveSignal.change24hPct;
    this.liveSignal = this._computeDetailedSignal(
      this.state.price,
      this.state.ema20,
      this.state.ema50,
      this.state.ema100,
      this.state.rsi14,
      this.state.swingHigh,
      this.state.swingLow,
      chgArg,
      this.liveSignal
    );

    if (!this._manualEma50Touched && this.liveSignal.ema50Invalidation !== null) {
      this.manualDraft.ema50Invalidation = this.liveSignal.ema50Invalidation;
    }
    if (!this._manualRsiTouched && this.liveSignal.rsiInvalidation !== null) {
      this.manualDraft.rsiInvalidation = this.liveSignal.rsiInvalidation;
    }
  }

  applyMarketCandles(rawCandles = [], refPrice = null, change24hPct = null) {
    if (!Array.isArray(rawCandles) || rawCandles.length === 0) return this.getSnapshot();
    const tfMs = TF_MS_MAP[this.config.timeframe] || 15 * 60 * 1000;
    const cleaned = rawCandles
      .map((c, idx) => ({
        openTime: Number.isFinite(Number(c.openTime))
          ? Number(c.openTime)
          : Date.now() - (rawCandles.length - 1 - idx) * tfMs,
        o: Number(c.o),
        h: Number(c.h),
        l: Number(c.l),
        c: Number(c.c),
      }))
      .filter(
        (c) =>
          Number.isFinite(c.o) &&
          Number.isFinite(c.h) &&
          Number.isFinite(c.l) &&
          Number.isFinite(c.c) &&
          c.o > 0 &&
          c.h > 0 &&
          c.l > 0 &&
          c.c > 0
      );
    if (!cleaned.length) return this.getSnapshot();

    this.candles = cleaned.slice(-200);
    const lastIdx = this.candles.length - 1;
    const px =
      Number.isFinite(Number(refPrice)) && Number(refPrice) > 0
        ? Number(refPrice)
        : this.candles[lastIdx].c;

    this.state.price = Number(px.toFixed(2));
    this.marketReady = true;

    this._recalculateIndicatorsAndSignal(change24hPct);
    this.backupState();
    return this.getSnapshot();
  }

  calculateSizing(entryPrice = this.state.price, slPrice = this.liveSignal.sl, override = null) {
    const balance = Math.max(1, Number(override?.balance ?? this.config.balance) || 10);
    const leverage = Math.max(1, Math.min(5, Math.round(Number(override?.leverage ?? this.config.leverage) || 5)));
    const entry = Number(entryPrice) || Number(this.state.price) || Number(this.liveSignal.entry) || 0;
    const sl = Number(slPrice) || 0;
    const slDistance = entry > 0 && sl > 0 ? Math.max(0.01, Math.abs(entry - sl)) : 0;

    const sizingMode = override?.sizingMode === "QTY" ? "QTY" : "RISK";
    let qty = 0;
    let riskAmount = 0;
    let actualRiskPct = 0;
    let overRisk = false;

    if (sizingMode === "QTY") {
      qty = this._roundStep(override?.qty, this.config.minQty);
      riskAmount = Number((qty * slDistance).toFixed(2));
      actualRiskPct = balance > 0 ? Number(((riskAmount / balance) * 100).toFixed(2)) : 0;
      overRisk = actualRiskPct > this.config.maxRiskPct;
    } else {
      const rawR = Number(override?.riskPct ?? this.config.riskPct);
      const boundedRisk = Number.isFinite(rawR) && rawR > 0 ? Math.max(0.1, Math.min(1.0, rawR)) : 1.0;
      riskAmount = Number(((balance * boundedRisk) / 100).toFixed(2));
      qty = slDistance > 0 ? this._roundStep(riskAmount / slDistance, this.config.minQty) : 0;
      actualRiskPct = balance > 0 ? Number(((riskAmount / balance) * 100).toFixed(2)) : 0;
      overRisk = actualRiskPct > this.config.maxRiskPct;
    }

    const notional = entry > 0 ? Number((qty * entry).toFixed(2)) : 0;
    const requiredMargin = leverage > 0 ? Number((notional / leverage).toFixed(2)) : 0;
    const valid =
      !overRisk &&
      entry > 0 &&
      sl > 0 &&
      qty >= this.config.minQty &&
      notional >= this.config.minNotional &&
      requiredMargin <= balance;

    return {
      sizingMode,
      riskAmount,
      riskPct: actualRiskPct,
      overRisk,
      slDistance,
      qty,
      notional,
      requiredMargin,
      leverage,
      balance,
      valid,
    };
  }

  unrealizedPnl(px = this.state.price) {
    const pos = this.state.position;
    if (!pos || !Number.isFinite(Number(px))) return 0;
    const diff = pos.side === "BUY" ? Number(px) - pos.entry : pos.entry - Number(px);
    return Number((diff * pos.qty).toFixed(2));
  }

  updateConfig(patch = {}) {
    const cleanPatch = { ...patch };
    delete cleanPatch.maxRiskPct;
    delete cleanPatch.maxLeverage;
    delete cleanPatch.feeRate;
    delete cleanPatch.slippageRate;
    delete cleanPatch.minQty;
    delete cleanPatch.minNotional;

    if (this.state.position || this.state.pendingOrder) {
      if (
        (cleanPatch.testnet !== undefined && Boolean(cleanPatch.testnet) !== Boolean(this.config.testnet)) ||
        (cleanPatch.dryRun !== undefined && Boolean(cleanPatch.dryRun) !== Boolean(this.config.dryRun)) ||
        (cleanPatch.mode !== undefined && cleanPatch.mode !== this.config.mode) ||
        (cleanPatch.marginType !== undefined && cleanPatch.marginType !== this.config.marginType)
      ) {
        this.state.validationError = "Tidak dapat mengubah testnet, dryRun, mode, atau marginType saat posisi atau order pending masih aktif.";
        this._log("LOCKED", this.state.validationError);
        return this.getSnapshot();
      }
    }

    const oldLev = this.config.leverage;
    const oldBal = this.config.balance;

    const nextMode =
      cleanPatch.mode === "MANUAL"
        ? "MANUAL"
        : cleanPatch.mode === "LIVE_AUTO" || cleanPatch.mode === "LIVE"
        ? "LIVE_AUTO"
        : this.config.mode;

    this.config = {
      ...this.config,
      ...cleanPatch,
      mode: nextMode,
    };
    this._enforceSafetyBounds();

    if (this.manualDraft.leverage === oldLev) {
      this.manualDraft.leverage = this.config.leverage;
    }
    if (this.manualDraft.balance === oldBal) {
      this.manualDraft.balance = this.config.balance;
    }
    this.liveSignal.horizon = TF_HORIZON_MAP[this.config.timeframe] || "15 menit sampai 3 jam";
    this.state.validationError = null;

    this._log(
      "CONFIG",
      `Mode ${this.config.mode} • TF ${this.config.timeframe} • Risk ${this.config.riskPct.toFixed(1)}% • Lev ${this.config.leverage}x (${this.config.marginType}) • Balance ${this.config.balance} USDT • Testnet ${this.config.testnet ? "ON" : "OFF"} • DryRun ${this.config.dryRun ? "ON" : "OFF"} • Armed ${this.config.liveArmed ? "ON" : "OFF"}`
    );
    this.backupState();
    return this.getSnapshot();
  }

  setManualDraft(patch = {}) {
    const merged = { ...this.manualDraft, ...patch };
    merged.side = merged.side === "BUY" ? "BUY" : "SELL";
    merged.orderType = merged.orderType === "LIMIT" ? "LIMIT" : "MARKET";

    const lev = Number(merged.leverage);
    merged.leverage = Number.isFinite(lev) ? Math.max(1, Math.min(5, Math.round(lev))) : this.config.leverage;

    const bal = Number(merged.balance);
    merged.balance = Number.isFinite(bal) && bal >= 1 ? bal : this.config.balance;

    if (patch.sizingMode === "QTY" || patch.sizingMode === "RISK") {
      merged.sizingMode = patch.sizingMode;
    } else if (patch.qty !== undefined && patch.riskPct === undefined) {
      merged.sizingMode = "QTY";
    } else if (patch.riskPct !== undefined && patch.qty === undefined) {
      merged.sizingMode = "RISK";
    }

    if (patch.qty !== undefined) {
      if (patch.qty === "" || patch.qty === null) {
        merged.qty = "";
      } else {
        const qNum = Number(patch.qty);
        merged.qty = Number.isFinite(qNum) ? String(this._roundStep(qNum, this.config.minQty)) : "";
      }
    }

    if (patch.riskPct !== undefined) {
      if (patch.riskPct === "" || patch.riskPct === null) {
        merged.riskPct = "";
      } else {
        const rNum = Number(patch.riskPct);
        merged.riskPct = Number.isFinite(rNum) ? rNum : "";
      }
    }

    if (patch.ema50Invalidation !== undefined) {
      if (patch.ema50Invalidation === "" || patch.ema50Invalidation === null) {
        this._manualEma50Touched = false;
        merged.ema50Invalidation = this.liveSignal.ema50Invalidation;
      } else {
        const e50 = Number(patch.ema50Invalidation);
        if (Number.isFinite(e50)) {
          this._manualEma50Touched = true;
          merged.ema50Invalidation = e50;
        }
      }
    }

    if (patch.rsiInvalidation !== undefined) {
      if (patch.rsiInvalidation === "" || patch.rsiInvalidation === null) {
        this._manualRsiTouched = false;
        merged.rsiInvalidation = this.liveSignal.rsiInvalidation;
      } else {
        const rInv = Number(patch.rsiInvalidation);
        if (Number.isFinite(rInv)) {
          this._manualRsiTouched = true;
          merged.rsiInvalidation = rInv;
        }
      }
    }

    this.manualDraft = merged;
    this.state.validationError = null;
    return this.getSnapshot();
  }

  validateSaveSetting(input = this.manualDraft) {
    const side = input.side === "BUY" ? "BUY" : "SELL";
    const orderType = input.orderType === "LIMIT" ? "LIMIT" : "MARKET";
    const rawEntry = input.entry;
    const livePx = Number(this.state.price);
    const hasLivePx = Number.isFinite(livePx) && livePx > 0;

    const entry =
      rawEntry === "" || rawEntry === null || rawEntry === undefined
        ? livePx
        : Number(rawEntry);

    if (!Number.isFinite(entry) || entry <= 0) {
      return { ok: false, error: "Entry tidak valid (harus lebih dari 0)." };
    }

    if (input.sl === "" || input.sl === null || input.sl === undefined) {
      return { ok: false, error: "Stop Loss (SL) wajib diisi." };
    }
    const sl = Number(input.sl);
    if (!Number.isFinite(sl) || sl <= 0) {
      return { ok: false, error: "SL tidak valid (harus lebih dari 0)." };
    }

    if (side === "SELL" && !(sl > entry)) {
      return { ok: false, error: "Arah SL salah untuk SELL: SL harus lebih tinggi dari Entry." };
    }
    if (side === "BUY" && !(sl < entry)) {
      return { ok: false, error: "Arah SL salah untuk BUY: SL harus lebih rendah dari Entry." };
    }

    const tp1 = Number(input.tp1);
    const tp2 = Number(input.tp2);
    const tp3 = Number(input.tp3);
    if (
      !Number.isFinite(tp1) ||
      !Number.isFinite(tp2) ||
      !Number.isFinite(tp3) ||
      tp1 <= 0 ||
      tp2 <= 0 ||
      tp3 <= 0
    ) {
      return { ok: false, error: "TP1, TP2, dan TP3 wajib diisi dengan angka > 0." };
    }

    if (side === "SELL") {
      if (!(entry > tp1 && tp1 > tp2 && tp2 > tp3)) {
        return { ok: false, error: "TP SELL tidak urut: Entry > TP1 > TP2 > TP3." };
      }
      if (orderType === "MARKET" && hasLivePx) {
        if (livePx >= sl) {
          return { ok: false, error: `Peringatan: harga live (${fmtId(livePx)}) sudah melewati/menyentuh SL (${fmtId(sl)}).` };
        }
        if (livePx <= tp1) {
          return { ok: false, error: `Peringatan: harga live (${fmtId(livePx)}) sudah melewati/menyentuh TP1 (${fmtId(tp1)}).` };
        }
      }
    } else {
      if (!(entry < tp1 && tp1 < tp2 && tp2 < tp3)) {
        return { ok: false, error: "TP BUY tidak urut: Entry < TP1 < TP2 < TP3." };
      }
      if (orderType === "MARKET" && hasLivePx) {
        if (livePx <= sl) {
          return { ok: false, error: `Peringatan: harga live (${fmtId(livePx)}) sudah melewati/menyentuh SL (${fmtId(sl)}).` };
        }
        if (livePx >= tp1) {
          return { ok: false, error: `Peringatan: harga live (${fmtId(livePx)}) sudah melewati/menyentuh TP1 (${fmtId(tp1)}).` };
        }
      }
    }

    const leverage = Number(input.leverage);
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > 5) {
      return { ok: false, error: "Leverage harus di antara 1x sampai 5x." };
    }

    const balance = Number(input.balance);
    if (!Number.isFinite(balance) || balance < 1) {
      return { ok: false, error: "Balance minimal 1 USDT." };
    }

    const sizingMode = input.sizingMode === "QTY" ? "QTY" : "RISK";
    let riskPctForCalc = 1.0;

    if (sizingMode === "RISK") {
      if (input.riskPct === "" || input.riskPct === null || input.riskPct === undefined) {
        return { ok: false, error: "Risk (%) wajib diisi." };
      }
      const rVal = Number(input.riskPct);
      if (!Number.isFinite(rVal) || rVal <= 0 || rVal > 1.0) {
        return { ok: false, error: "Risk tidak valid: harus lebih dari 0% dan maksimal 1.0%." };
      }
      riskPctForCalc = rVal;
    } else {
      const qVal = Number(input.qty);
      if (!Number.isFinite(qVal) || qVal < this.config.minQty) {
        return { ok: false, error: `Qty manual minimal ${this.config.minQty} BTC.` };
      }
    }

    const sizingPriceRef = orderType === "MARKET" && hasLivePx ? livePx : entry;
    const sizing = this.calculateSizing(sizingPriceRef, sl, {
      sizingMode,
      qty: input.qty,
      riskPct: riskPctForCalc,
      leverage,
      balance,
    });

    if (sizing.overRisk) {
      return {
        ok: false,
        error: `Over-risk ditolak: risiko aktual ${sizing.riskPct.toFixed(2)}% melebihi batas maksimal ${this.config.maxRiskPct.toFixed(1)}%.`,
      };
    }
    if (sizing.qty < this.config.minQty) {
      return { ok: false, error: `Qty terhitung (${sizing.qty}) di bawah minimal ${this.config.minQty} BTC.` };
    }
    if (sizing.notional < this.config.minNotional) {
      return { ok: false, error: `Notional (${sizing.notional} USDT) di bawah minimal ${this.config.minNotional} USDT.` };
    }
    if (sizing.requiredMargin > balance) {
      return { ok: false, error: `Margin (${sizing.requiredMargin} USDT) melebihi balance (${balance} USDT).` };
    }

    const ema50Invalidation =
      input.ema50Invalidation === "" || input.ema50Invalidation === null || input.ema50Invalidation === undefined
        ? this.liveSignal.ema50Invalidation
        : Number(input.ema50Invalidation);
    const rsiInvalidation =
      input.rsiInvalidation === "" || input.rsiInvalidation === null || input.rsiInvalidation === undefined
        ? this.liveSignal.rsiInvalidation
        : Number(input.rsiInvalidation);

    return {
      ok: true,
      summary: {
        side,
        orderType,
        entry,
        sl,
        tp1,
        tp2,
        tp3,
        qty: sizing.qty,
        riskAmount: sizing.riskAmount,
        riskPct: sizing.riskPct,
        margin: sizing.requiredMargin,
        notional: sizing.notional,
        leverage,
        balance,
        sizingMode,
        ema50Invalidation: Number.isFinite(ema50Invalidation) ? ema50Invalidation : null,
        rsiInvalidation: Number.isFinite(rsiInvalidation) ? rsiInvalidation : null,
      },
    };
  }

  validateExecutionSpec(spec) {
    if (!this.config.liveArmed) {
      return { ok: false, error: "Eksekusi ditolak: LIVE ARMED masih OFF." };
    }
    const side = spec.side === "BUY" ? "BUY" : "SELL";
    const entry = Number(spec.entry);
    const sl = Number(spec.sl);
    const qty = this._roundStep(spec.qty, this.config.minQty);
    const leverage = Math.max(1, Math.min(5, Math.round(Number(spec.leverage) || this.config.leverage)));
    const balance = Math.max(1, Number(spec.balance) || this.config.balance);

    if (!Number.isFinite(entry) || entry <= 0) {
      return { ok: false, error: "Harga entry tidak valid." };
    }
    if (!Number.isFinite(sl) || sl <= 0) {
      return { ok: false, error: "SL tidak valid." };
    }
    if (side === "SELL" && !(sl > entry)) {
      return { ok: false, error: "Arah SL SELL tidak valid (SL harus > entry)." };
    }
    if (side === "BUY" && !(sl < entry)) {
      return { ok: false, error: "Arah SL BUY tidak valid (SL harus < entry)." };
    }
    if (qty < this.config.minQty) {
      return { ok: false, error: `Qty minimal ${this.config.minQty} BTC.` };
    }
    const slDist = Math.abs(entry - sl);
    const actualRiskPct = balance > 0 ? (qty * slDist * 100) / balance : 999;
    if (actualRiskPct > this.config.maxRiskPct + 1e-6) {
      return {
        ok: false,
        error: `Over-risk ditolak: risiko aktual ${actualRiskPct.toFixed(2)}% > ${this.config.maxRiskPct.toFixed(1)}%.`,
      };
    }
    const notional = Number((qty * entry).toFixed(2));
    const margin = Number((notional / leverage).toFixed(2));
    if (notional < this.config.minNotional) {
      return { ok: false, error: `Notional minimal ${this.config.minNotional} USDT.` };
    }
    if (margin > balance) {
      return { ok: false, error: "Margin melebihi balance USDT." };
    }
    return { ok: true, qty, margin, notional };
  }

  saveManualSetting(input = this.manualDraft) {
    this.setManualDraft(input);
    const check = this.validateSaveSetting(this.manualDraft);
    if (!check.ok) {
      this.manualSaved = null;
      this.state.validationError = check.error;
      this._log("VALIDASI_GAGAL", `${check.error} (manualSaved lama dibatalkan).`);
      this.backupState();
      return this.getSnapshot();
    }

    const nowMs = Date.now();
    this.state.validationError = null;
    this.manualSaved = {
      ...check.summary,
      savedAt: new Date(nowMs).toLocaleTimeString("id-ID", { hour12: false }),
      savedAtMs: nowMs,
    };

    this._log(
      "MANUAL_SAVED",
      `Simpan Manual [${check.summary.orderType}] • ${check.summary.side} @ ${fmtId(check.summary.entry)} | Qty ${check.summary.qty.toFixed(3)} | Risk ${check.summary.riskPct.toFixed(2)}% ($${fmtId(check.summary.riskAmount)}) | Margin $${fmtId(check.summary.margin)}`
    );
    this.backupState();
    return this.getSnapshot();
  }

  setRunning(val) {
    this._syncDailyPnlDate();
    this.config.running = Boolean(val);
    this.state.validationError = null;
    this._log("STATUS", `Engine LIVE ${this.config.running ? "RUNNING" : "STOPPED"}`);
    this.backupState();
    return this.getSnapshot();
  }

  setLiveArmed(val) {
    this.config.liveArmed = Boolean(val);
    this.state.validationError = null;
    this._log("AUTH", `Eksekusi LIVE ${this.config.liveArmed ? "ARMED" : "LOCKED"}`);
    this.backupState();
    return this.getSnapshot();
  }

  _checkCommonEntryGuards() {
    this._checkDailyLossStop();
    if (!this.marketReady || !Number.isFinite(Number(this.state.price)) || Number(this.state.price) <= 0) {
      this.state.validationError = "Menunggu data pasar Binance Futures live.";
      this._log("WARN", "Eksekusi ditolak: data pasar live belum siap.");
      return false;
    }
    if (!this.config.running) {
      this.state.validationError = "Bot sedang STOPPED.";
      this._log("WARN", "Eksekusi ditolak: engine sedang STOPPED.");
      return false;
    }
    if (this.state.dailyLossStopped) {
      this.state.validationError = "Batas rugi harian tercapai; entry baru diblokir.";
      this._log("AUTO_STOP", "Entry baru ditolak karena batas rugi harian tercapai.");
      return false;
    }
    if (this.isInApiCooldown()) {
      this.state.validationError = "Sedang dalam jeda 5 menit akibat error API.";
      this._log("COOLDOWN", "Entry ditolak: cooldown API aktif.");
      return false;
    }
    if (!this.config.liveArmed) {
      this.state.validationError = "Aktifkan LIVE ARMED terlebih dahulu.";
      this._log("WARN", "Eksekusi ditolak: LIVE ARMED masih OFF.");
      return false;
    }
    if (this.state.position) {
      this.state.validationError = "Posisi live aktif sudah terbuka.";
      this._log("WARN", "Eksekusi ditolak: posisi aktif sudah ada.");
      return false;
    }
    if (this.state.pendingOrder) {
      this.state.validationError = `Masih ada order ${this.state.pendingOrder.orderType} PENDING (${this.state.pendingOrder.side} @ ${fmtId(this.state.pendingOrder.limitPrice)}).`;
      this._log("WARN", "Eksekusi ditolak: order LIMIT pending masih aktif.");
      return false;
    }
    if (this.state.invalidated) {
      this.state.validationError = "Sinyal Batal, entry baru ditolak.";
      this._log("BLOCKED", "Sinyal Batal, entry baru ditolak.");
      return false;
    }
    return true;
  }

  async _placeProtectionOrdersOnExchange(payload) {
    if (this.config.dryRun) {
      return { ok: true, dryRun: true, slPlaced: true, tpPlaced: true };
    }
    if (!this.liveAdapter || typeof this.liveAdapter.onPlaceProtectionOrders !== "function") {
      return { ok: false, error: "Adapter belum mendukung pemasangan order STOP_MARKET & TAKE_PROFIT_MARKET di Binance." };
    }
    try {
      const protRes = await this.liveAdapter.onPlaceProtectionOrders(payload);
      this._log("PROTECTION", `Order STOP_MARKET (SL ${fmtId(payload.sl)}) & TAKE_PROFIT_MARKET (TP3 ${fmtId(payload.tp3)}) terkirim ke Binance Futures.`);
      return { ok: true, ...(protRes || {}), slPlaced: true, tpPlaced: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async _cancelProtectionOrdersOnExchange(pos) {
    if (!pos || this.config.dryRun) return;
    if (!this.liveAdapter || typeof this.liveAdapter.cancelProtectionOrders !== "function") return;
    try {
      await this.liveAdapter.cancelProtectionOrders(pos);
      this._log("PROTECTION_CANCEL", `Order proteksi lama untuk ${pos.symbol} dibatalkan di Binance.`);
    } catch (err) {
      this._log("WARN", `Gagal membatalkan order proteksi lama: ${err?.message || String(err)}`);
    }
  }

  async _updateStopLossOnExchange(pos, newSlPrice) {
    if (!pos || this.config.dryRun) return;
    if (!this.liveAdapter || typeof this.liveAdapter.updateStopLossOrder !== "function") {
      this._log("CRITICAL_WARN", `SL breakeven (${fmtId(newSlPrice)}) tercatat di engine; adapter belum mendukung update order SL di Binance.`);
      return;
    }
    try {
      await this.liveAdapter.updateStopLossOrder({
        symbol: pos.symbol,
        side: pos.side,
        qty: pos.qty,
        stopPrice: newSlPrice,
        slOrderId: pos.protectionOrders?.slOrderId || null,
      });
      this._log("PROTECTION_UPDATE", `Order STOP_MARKET di Binance diperbarui ke breakeven ${fmtId(newSlPrice)}.`);
    } catch (err) {
      this._log("CRITICAL_WARN", `Gagal update STOP_MARKET ke breakeven di Binance: ${err?.message || String(err)}`);
    }
  }

  async _finalizeFilledPosition(payload, refPriceForSlippage, fillPriceOverride = null) {
    const finalPayload = { ...payload };
    if (Number.isFinite(Number(fillPriceOverride)) && Number(fillPriceOverride) > 0) {
      finalPayload.entry = Number(Number(fillPriceOverride).toFixed(2));
    }

    const protResult = await this._placeProtectionOrdersOnExchange(finalPayload);
    if (!protResult.ok) {
      this._log("CRITICAL_WARN", `Pemasangan order proteksi SL/TP gagal: ${protResult.error}. Membatalkan proteksi sebagian dan menutup posisi.`);
      await this._cancelProtectionOrdersOnExchange(finalPayload);
      if (!this.config.dryRun && this.liveAdapter && typeof this.liveAdapter.onCloseOrder === "function") {
        await this.liveAdapter
          .onCloseOrder({
            symbol: finalPayload.symbol,
            side: finalPayload.side,
            qty: finalPayload.qty,
            exitPrice: refPriceForSlippage,
            reason: "ROLLBACK_PROTECTION_FAILED",
          })
          .catch(() => {});
      }
      this.state.pendingOrder = null;
      this.state.validationError = `Open dibatalkan karena proteksi SL/TP gagal: ${protResult.error}`;
      this.backupState();
      return this.getSnapshot();
    }

    finalPayload.protectionOrders = protResult;

    this._lockDailyBalanceIfNeeded(finalPayload.balance);
    const entryFee = this._calcFee(finalPayload.entry, finalPayload.qty);
    const slipCost =
      this.config.dryRun || finalPayload.orderType === "LIMIT"
        ? 0
        : Number((Math.abs(Number(finalPayload.entry) - Number(refPriceForSlippage)) * Number(finalPayload.qty)).toFixed(4));

    this.state.totalFeePaid = Number((this.state.totalFeePaid + entryFee).toFixed(4));
    this.state.totalSlippageCost = Number((this.state.totalSlippageCost + slipCost).toFixed(4));
    this.state.validationError = null;
    this.state.pendingOrder = null;
    this.state.position = finalPayload;

    this._log(
      "LIVE_ORDER",
      `OPEN [${finalPayload.source}/${finalPayload.orderType}] ${finalPayload.side} ${finalPayload.qty.toFixed(3)} BTC @ ${fmtId(finalPayload.entry)} (Lev ${finalPayload.leverage}x, Fee $${entryFee.toFixed(4)})`
    );
    this.backupState();
    return this.getSnapshot();
  }

  async _commitOpenedPosition(payload, livePx) {
    const isLimit = payload.orderType === "LIMIT";
    let adapterRes = null;
    let usedRealFill = false;

    try {
      if (this.config.dryRun) {
        payload.orderId = `dryrun_${Date.now()}`;
        adapterRes = {
          orderId: payload.orderId,
          status: isLimit ? "NEW" : "FILLED",
          avgPrice: isLimit ? null : livePx,
        };
        this.resetApiError();
      } else {
        if (!this.liveAdapter || typeof this.liveAdapter.onOpenOrder !== "function") {
          throw new Error("liveAdapter.onOpenOrder tidak tersedia");
        }
        if (typeof this.liveAdapter.syncServerTime === "function") {
          await this.liveAdapter.syncServerTime().catch(() => {});
        }
        if (typeof this.liveAdapter.setMarginType === "function") {
          try {
            await this.liveAdapter.setMarginType(payload.symbol, this.config.marginType);
          } catch (mErr) {
            const msg = String(mErr?.message || mErr || "").toLowerCase();
            if (!msg.includes("no need to change margin type")) {
              throw mErr;
            }
          }
        }
        if (typeof this.liveAdapter.setLeverage === "function") {
          await this.liveAdapter.setLeverage(payload.symbol, payload.leverage);
        }
        adapterRes = await this.liveAdapter.onOpenOrder(payload);
        if (adapterRes && adapterRes.orderId) {
          payload.orderId = String(adapterRes.orderId);
        }
        this.resetApiError();
      }
    } catch (err) {
      this.recordApiError("onOpenOrder/setLeverage/setMarginType", err);
      this.state.validationError = `Order gagal dikirim: ${err && err.message ? err.message : String(err)}`;
      return this.getSnapshot();
    }

    const rawAvg = Number(adapterRes?.avgPrice);
    const rawFill = Number(adapterRes?.fillPrice);
    const executedQty = Number(adapterRes?.executedQty ?? 0);
    const orderStatus = String(adapterRes?.status || "").toUpperCase();

    if (Number.isFinite(rawAvg) && rawAvg > 0) {
      payload.entry = Number(rawAvg.toFixed(2));
      usedRealFill = true;
    } else if (Number.isFinite(rawFill) && rawFill > 0) {
      payload.entry = Number(rawFill.toFixed(2));
      usedRealFill = true;
    }

    if (isLimit) {
      const immediateFilled =
        usedRealFill ||
        orderStatus === "FILLED" ||
        (Number.isFinite(executedQty) && executedQty >= Number(payload.qty));

      if (!immediateFilled) {
        const nowMs = Date.now();
        this.state.pendingOrder = {
          orderId: payload.orderId || `limit_${nowMs}`,
          symbol: payload.symbol,
          side: payload.side,
          orderType: "LIMIT",
          limitPrice: Number(payload.entry),
          qty: payload.qty,
          executedQty: Number.isFinite(executedQty) && executedQty > 0 ? this._roundStep(executedQty, this.config.minQty) : 0,
          createdAtMs: nowMs,
          expiresAtMs: nowMs + PENDING_LIMIT_MAX_AGE_MS,
          positionPayload: payload,
        };
        this.state.validationError = null;
        this._log(
          "PENDING_LIMIT",
          `Order LIMIT ${payload.side} ${payload.qty.toFixed(3)} BTC @ ${fmtId(payload.entry)} berstatus PENDING (ID: ${this.state.pendingOrder.orderId}). Menunggu fill via polling.`
        );
        this.backupState();
        return this.getSnapshot();
      }
    }

    return await this._finalizeFilledPosition(payload, livePx, usedRealFill ? payload.entry : null);
  }

  async pollPendingLimitOrder(currentPx = this.state.price) {
    const pending = this.state.pendingOrder;
    if (!pending || this._limitPollInFlight) return false;

    this._limitPollInFlight = true;
    try {
      const nowMs = Date.now();
      const pxNum = Number(currentPx);
      const limitPx = Number(pending.limitPrice);
      const priceCrossed =
        Number.isFinite(pxNum) && pxNum > 0 &&
        ((pending.side === "BUY" && pxNum <= limitPx) ||
          (pending.side === "SELL" && pxNum >= limitPx));

      if (this.config.dryRun) {
        if (priceCrossed) {
          this._log("LIMIT_FILLED", `Order LIMIT dryRun ${pending.side} ${pending.qty.toFixed(3)} BTC terkonfirmasi FILL simulasi @ ${fmtId(limitPx)} (harga menyentuh limit).`);
          const dryPayload = { ...pending.positionPayload };
          await this._finalizeFilledPosition(dryPayload, pxNum > 0 ? pxNum : limitPx, limitPx);
          return true;
        }
        if (nowMs >= Number(pending.expiresAtMs || 0)) {
          this.state.pendingOrder = null;
          this._log("LIMIT_EXPIRED", `Order LIMIT dryRun ${pending.orderId} kadaluarsa dan dibatalkan (simulasi).`);
          this.backupState();
          return false;
        }
        return false;
      }

      let orderInfo = null;
      if (this.liveAdapter && typeof this.liveAdapter.queryOrder === "function" && pending.orderId) {
        try {
          orderInfo = await this.liveAdapter.queryOrder(pending.symbol, pending.orderId);
        } catch (qErr) {
          this._log("WARN", `Query order LIMIT gagal: ${qErr?.message || String(qErr)}`);
          orderInfo = null;
        }
      }

      const status = String(orderInfo?.status || "").toUpperCase();
      const execQty = this._roundStep(Number(orderInfo?.executedQty ?? pending.executedQty ?? 0), this.config.minQty);
      const avgPx = Number(orderInfo?.avgPrice);
      const fillPx = Number(orderInfo?.fillPrice);
      const bestFillPx =
        Number.isFinite(avgPx) && avgPx > 0
          ? avgPx
          : Number.isFinite(fillPx) && fillPx > 0
          ? fillPx
          : limitPx;

      if (status === "FILLED" || execQty >= Number(pending.qty) || (!orderInfo && priceCrossed)) {
        if (!orderInfo && priceCrossed) {
          this._log("WARN", "Query order LIMIT tidak tersedia, fill disimpulkan dari harga yang menyentuh limit (simulasi, bukan konfirmasi exchange).");
        }
        this._log(
          "LIMIT_FILLED",
          `Order LIMIT ${pending.side} ${pending.qty.toFixed(3)} BTC terkonfirmasi FILL @ ${fmtId(bestFillPx)}.`
        );
        await this._finalizeFilledPosition(pending.positionPayload, pxNum > 0 ? pxNum : bestFillPx, bestFillPx);
        if (!this.state.position && this.state.pendingOrder) {
          this.state.pendingOrder = null;
          this._log("WARN", "Finalize LIMIT gagal karena proteksi, pending dibersihkan agar tidak loop.");
          this.backupState();
        }
        return true;
      }

      if (status === "CANCELED" || status === "EXPIRED" || status === "REJECTED") {
        if (execQty >= this.config.minQty) {
          this._log("LIMIT_PARTIAL_FILL_ON_CLOSE", `Order LIMIT ${pending.orderId} berakhir ${status} tapi sudah terisi ${execQty.toFixed(3)} BTC. Fill sebagian dijadikan posisi.`);
          const partialPayload = { ...pending.positionPayload, qty: execQty, initialQty: execQty };
          this.state.pendingOrder = null;
          await this._finalizeFilledPosition(partialPayload, pxNum > 0 ? pxNum : bestFillPx, bestFillPx);
          return true;
        }
        this.state.pendingOrder = null;
        this._log("LIMIT_CLOSED", `Order LIMIT ${pending.orderId} berakhir dengan status ${status}.`);
        this.backupState();
        return false;
      }

      if (execQty > 0 && execQty !== pending.executedQty) {
        pending.executedQty = execQty;
        this._log("LIMIT_PARTIAL", `Order LIMIT ${pending.orderId} terisi sebagian: ${execQty.toFixed(3)} / ${pending.qty.toFixed(3)} BTC.`);
        this.backupState();
      }

      if (nowMs >= Number(pending.expiresAtMs || 0)) {
        if (execQty >= this.config.minQty) {
          this._log("LIMIT_PARTIAL_FILL_ON_EXPIRE", `Order LIMIT ${pending.orderId} kadaluarsa tapi sudah terisi ${execQty.toFixed(3)} BTC. Sisa dibatalkan, fill sebagian dijadikan posisi.`);
          if (this.liveAdapter && typeof this.liveAdapter.cancelOrder === "function" && pending.orderId) {
            await this.liveAdapter.cancelOrder(pending.symbol, pending.orderId).catch(() => {});
          }
          const partialPayload = { ...pending.positionPayload, qty: execQty, initialQty: execQty };
          this.state.pendingOrder = null;
          await this._finalizeFilledPosition(partialPayload, pxNum > 0 ? pxNum : bestFillPx, bestFillPx);
          return true;
        }
        if (this.liveAdapter && typeof this.liveAdapter.cancelOrder === "function" && pending.orderId) {
          await this.liveAdapter.cancelOrder(pending.symbol, pending.orderId).catch(() => {});
        }
        this.state.pendingOrder = null;
        this._log("LIMIT_EXPIRED", `Order LIMIT ${pending.orderId} kadaluarsa dan dibatalkan.`);
        this.backupState();
        return false;
      }

      return false;
    } catch (err) {
      this._log("WARN", `Polling status LIMIT gagal: ${err?.message || String(err)}`);
      return false;
    } finally {
      this._limitPollInFlight = false;
    }
  }

  async cancelPendingLimitOrder(reason = "Dibatalkan oleh user") {
    const pending = this.state.pendingOrder;
    if (!pending) return this.getSnapshot();
    const execQty = Number(pending.executedQty || 0);
    if (!this.config.dryRun && this.liveAdapter && typeof this.liveAdapter.cancelOrder === "function" && pending.orderId) {
      try {
        await this.liveAdapter.cancelOrder(pending.symbol, pending.orderId);
      } catch (err) {
        this._log("WARN", `Gagal cancel order LIMIT di exchange: ${err?.message || String(err)}`);
      }
    }
    if (execQty >= this.config.minQty) {
      this._log("LIMIT_PARTIAL_FILL_ON_CANCEL", `Order LIMIT ${pending.orderId} dibatalkan tapi sudah terisi ${execQty.toFixed(3)} BTC. Fill sebagian dijadikan posisi.`);
      const partialPayload = { ...pending.positionPayload, qty: execQty, initialQty: execQty };
      this.state.pendingOrder = null;
      await this._finalizeFilledPosition(partialPayload, Number(this.state.price) || Number(pending.limitPrice), Number(pending.limitPrice));
      return this.getSnapshot();
    }
    this.state.pendingOrder = null;
    this._log("LIMIT_CANCELLED", `Order LIMIT ${pending.orderId} dibatalkan (${reason}).`);
    this.backupState();
    return this.getSnapshot();
  }

  async executeAutoSignal() {
    if (!this._checkCommonEntryGuards()) return this.getSnapshot();

    if (this.isSignalExpired(this.liveSignal)) {
      this.state.validationError = "Sinyal AUTO kadaluarsa (> 3 jam). Tunggu sinyal baru.";
      this._log("EXPIRED", "Eksekusi AUTO ditolak: sinyal kadaluarsa (> 3 jam).");
      return this.getSnapshot();
    }

    if (this.liveSignal.side !== "BUY" && this.liveSignal.side !== "SELL") {
      this.state.validationError = "Tidak ada sinyal (NEUTRAL). Eksekusi AUTO diblokir.";
      this._log("NEUTRAL", "Eksekusi AUTO ditolak: status sinyal NEUTRAL.");
      return this.getSnapshot();
    }

    const livePx = Number(this.state.price);
    const refEntry = isValidOrPos(this.liveSignal.entry) ? Number(this.liveSignal.entry) : livePx;
    const refSl = Number(this.liveSignal.sl);

    const s = this.calculateSizing(livePx, refSl, {
      sizingMode: "RISK",
      riskPct: Math.min(1.0, this.config.riskPct),
      leverage: Math.min(5, this.config.leverage),
      balance: this.config.balance,
    });

    const autoCheck = this.validateSaveSetting({
      side: this.liveSignal.side,
      orderType: "MARKET",
      entry: refEntry,
      sl: refSl,
      tp1: this.liveSignal.tp1,
      tp2: this.liveSignal.tp2,
      tp3: this.liveSignal.tp3,
      sizingMode: "RISK",
      riskPct: Math.min(1.0, this.config.riskPct),
      leverage: Math.min(5, this.config.leverage),
      balance: this.config.balance,
    });
    if (!autoCheck.ok) {
      this.state.validationError = autoCheck.error;
      this._log("VALIDASI_GAGAL", `LIVE_AUTO ditolak: ${autoCheck.error}`);
      return this.getSnapshot();
    }

    const execCheck = this.validateExecutionSpec({
      side: this.liveSignal.side,
      entry: livePx,
      sl: refSl,
      qty: s.qty,
      leverage: this.config.leverage,
      balance: this.config.balance,
    });
    if (!execCheck.ok) {
      this.state.validationError = execCheck.error;
      this._log("VALIDASI_GAGAL", `LIVE_AUTO ditolak: ${execCheck.error}`);
      return this.getSnapshot();
    }

    const execPrice = this._applyExecutionPrice(livePx, this.liveSignal.side, true);
    const payload = {
      source: "LIVE_AUTO",
      orderType: "MARKET",
      symbol: this.config.symbol,
      side: this.liveSignal.side,
      qty: execCheck.qty,
      initialQty: execCheck.qty,
      entry: execPrice,
      signalEntry: refEntry,
      savedEntry: refEntry,
      sl: refSl,
      tp1: this.liveSignal.tp1,
      tp2: this.liveSignal.tp2,
      tp3: this.liveSignal.tp3,
      leverage: this.config.leverage,
      balance: this.config.balance,
      ema50Invalidation: this.liveSignal.ema50Invalidation,
      rsiInvalidation: this.liveSignal.rsiInvalidation,
      tpStage: 0,
      positionPnl: 0,
    };

    return await this._commitOpenedPosition(payload, livePx);
  }

  async executeManualPosition() {
    if (!this._checkCommonEntryGuards()) return this.getSnapshot();

    if (!this.manualSaved) {
      this.state.validationError = "Isi Manual Dulu & simpan setting manual.";
      this._log("WARN", "Eksekusi MANUAL ditolak: manualSaved belum ada.");
      return this.getSnapshot();
    }

    if (this.isManualSavedExpired(this.manualSaved)) {
      this.state.validationError = "Setting manual kadaluarsa (> 3 jam). Simpan ulang manual.";
      this._log("EXPIRED", "Eksekusi MANUAL ditolak: setting manual kadaluarsa (> 3 jam).");
      return this.getSnapshot();
    }

    const livePx = Number(this.state.price);
    const isLimit = this.manualSaved.orderType === "LIMIT";

    if (isLimit) {
      const limitPx = Number(this.manualSaved.entry);
      if (this.manualSaved.side === "BUY" && livePx <= limitPx) {
        const errMsg = `Order BUY LIMIT @ ${fmtId(limitPx)} ditolak: harga live (${fmtId(livePx)}) sudah melewati/menyentuh entry.`;
        this.state.validationError = errMsg;
        this._log("VALIDASI_GAGAL", errMsg);
        return this.getSnapshot();
      }
      if (this.manualSaved.side === "SELL" && livePx >= limitPx) {
        const errMsg = `Order SELL LIMIT @ ${fmtId(limitPx)} ditolak: harga live (${fmtId(livePx)}) sudah melewati/menyentuh entry.`;
        this.state.validationError = errMsg;
        this._log("VALIDASI_GAGAL", errMsg);
        return this.getSnapshot();
      }
    }

    const sizingEntryRef = isLimit ? Number(this.manualSaved.entry) : livePx;
    const specEntryRef = isLimit ? Number(this.manualSaved.entry) : Number(this.manualSaved.entry) || livePx;

    const recalcSizing = this.calculateSizing(sizingEntryRef, this.manualSaved.sl, {
      sizingMode: this.manualSaved.sizingMode,
      qty: this.manualSaved.qty,
      riskPct: this.manualSaved.riskPct,
      leverage: this.manualSaved.leverage,
      balance: this.manualSaved.balance,
    });

    const checkSpec = this.validateSaveSetting({
      ...this.manualSaved,
      entry: specEntryRef,
      qty: recalcSizing.qty,
    });
    if (!checkSpec.ok) {
      this.state.validationError = checkSpec.error;
      this._log("VALIDASI_GAGAL", `MANUAL ditolak: ${checkSpec.error}`);
      return this.getSnapshot();
    }

    const execCheck = this.validateExecutionSpec({
      side: this.manualSaved.side,
      entry: sizingEntryRef,
      sl: this.manualSaved.sl,
      qty: recalcSizing.qty,
      leverage: this.manualSaved.leverage,
      balance: this.manualSaved.balance,
    });
    if (!execCheck.ok) {
      this.state.validationError = execCheck.error;
      this._log("VALIDASI_GAGAL", `MANUAL ditolak: ${execCheck.error}`);
      return this.getSnapshot();
    }

    const execPrice = isLimit
      ? Number(sizingEntryRef.toFixed(2))
      : this._applyExecutionPrice(livePx, this.manualSaved.side, true);

    const payload = {
      source: "MANUAL",
      orderType: this.manualSaved.orderType,
      symbol: this.config.symbol,
      side: this.manualSaved.side,
      qty: execCheck.qty,
      initialQty: execCheck.qty,
      entry: execPrice,
      savedEntry: this.manualSaved.entry,
      sl: this.manualSaved.sl,
      tp1: this.manualSaved.tp1,
      tp2: this.manualSaved.tp2,
      tp3: this.manualSaved.tp3,
      leverage: this.manualSaved.leverage,
      balance: this.manualSaved.balance,
      ema50Invalidation: this.manualSaved.ema50Invalidation,
      rsiInvalidation: this.manualSaved.rsiInvalidation,
      tpStage: 0,
      positionPnl: 0,
    };

    return await this._commitOpenedPosition(payload, livePx);
  }

  async openManualPosition() {
    if (this.config.mode === "MANUAL") {
      return await this.executeManualPosition();
    }
    return await this.executeAutoSignal();
  }

  _isRemoteAlreadyClosedError(err) {
    const msg = String(err?.message || err || "").toLowerCase();
    return (
      msg.includes("positionamt") ||
      msg.includes("no position") ||
      msg.includes("reduceonly") ||
      msg.includes("zero") ||
      msg.includes("-2022")
    );
  }

  _recordRealizedCloseStats(pos, qtyClosed, exitPrice, rawExitPrice, reason, removePositionWhenDone, onAfterSuccess) {
    this._lockDailyBalanceIfNeeded(pos.balance);
    const diff = pos.side === "BUY" ? exitPrice - pos.entry : pos.entry - exitPrice;
    const grossPnl = diff * qtyClosed;
    const fee = this._calcFee(exitPrice, qtyClosed);
    const slipCost =
      this.config.dryRun || !Number.isFinite(Number(rawExitPrice))
        ? 0
        : Number((Math.abs(exitPrice - Number(rawExitPrice)) * qtyClosed).toFixed(4));
    const netPnl = Number((grossPnl - fee).toFixed(2));

    pos.positionPnl = Number(((Number(pos.positionPnl) || 0) + netPnl).toFixed(2));
    this.state.totalFeePaid = Number((this.state.totalFeePaid + fee).toFixed(4));
    this.state.totalSlippageCost = Number((this.state.totalSlippageCost + slipCost).toFixed(4));
    this.state.realizedPnl = Number((this.state.realizedPnl + netPnl).toFixed(2));
    this.state.dailyRealizedPnl = Number((this.state.dailyRealizedPnl + netPnl).toFixed(2));
    this.state.validationError = null;

    const remaining = this._roundStep(pos.qty - qtyClosed, this.config.minQty);
    if (removePositionWhenDone || remaining < this.config.minQty) {
      const closedSnapshot = { ...pos };
      if (pos.positionPnl >= 0) this.state.wins += 1;
      else this.state.losses += 1;
      this.state.position = null;
      this._log(
        "LIVE_CLOSE",
        `CLOSE ${qtyClosed.toFixed(3)} BTC @ ${fmtId(exitPrice)} [${reason}] • PnL Posisi: ${pos.positionPnl >= 0 ? "+" : ""}${fmtId(pos.positionPnl)} USDT`
      );
      return closedSnapshot;
    }

    pos.qty = remaining;
    this._log(
      "TP_PARTIAL",
      `PARTIAL CLOSE ${qtyClosed.toFixed(3)} BTC @ ${fmtId(exitPrice)} [${reason}] • Sisa: ${remaining.toFixed(3)} BTC • Slice PnL: ${netPnl >= 0 ? "+" : ""}${fmtId(netPnl)} USDT`
    );
    return null;
  }

  async _executeCloseSlice(closeQty, reason, removePositionWhenDone, onAfterSuccess = null) {
    const pos = this.state.position;
    if (!pos || this.state.isClosing) return false;

    const qtyToClose = this._roundStep(Math.min(pos.qty, closeQty), this.config.minQty);
    if (qtyToClose <= 0) return false;

    const rawExit = Number(this.state.price);
    let exitPrice = this._applyExecutionPrice(rawExit, pos.side, false);
    if (!Number.isFinite(exitPrice) || exitPrice <= 0) {
      exitPrice = Number(pos.entry);
    }

    const closePayload = {
      symbol: this.config.symbol,
      side: pos.side,
      qty: qtyToClose,
      exitPrice,
      reason,
    };

    this.state.isClosing = true;
    try {
      if (this.config.dryRun) {
        this.resetApiError();
      } else {
        if (!this.liveAdapter || typeof this.liveAdapter.onCloseOrder !== "function") {
          throw new Error("liveAdapter.onCloseOrder tidak tersedia");
        }
        if (typeof this.liveAdapter.syncServerTime === "function") {
          await this.liveAdapter.syncServerTime().catch(() => {});
        }
        const closeRes = await this.liveAdapter.onCloseOrder(closePayload);
        const rawAvg = Number(closeRes?.avgPrice);
        const rawFill = Number(closeRes?.fillPrice);
        if (Number.isFinite(rawAvg) && rawAvg > 0) {
          exitPrice = Number(rawAvg.toFixed(2));
        } else if (Number.isFinite(rawFill) && rawFill > 0) {
          exitPrice = Number(rawFill.toFixed(2));
        }
        this.resetApiError();
      }
    } catch (err) {
      this.state.isClosing = false;
      if (this._isRemoteAlreadyClosedError(err)) {
        const closedSnapshot = this._recordRealizedCloseStats(
          pos,
          qtyToClose,
          exitPrice,
          rawExit,
          `${reason}_EXCHANGE_SYNC`,
          true,
          null
        );
        this._log("EXCHANGE_SYNC", `Posisi ${pos.symbol} sudah tertutup di exchange (${reason}); PnL dicatat dari harga live saat sync (estimasi) dan status disinkronkan.`);
        if (closedSnapshot) {
          await this._cancelProtectionOrdersOnExchange(closedSnapshot);
        }
        this._checkDailyLossStop();
        this.backupState();
        return true;
      }
      const errMsg = `Gagal menutup posisi (${reason}): ${err && err.message ? err.message : String(err)}`;
      this.state.validationError = errMsg;
      this.recordApiError("onCloseOrder", err);
      return false;
    }

    const closedSnapshot = this._recordRealizedCloseStats(
      pos,
      qtyToClose,
      exitPrice,
      rawExit,
      reason,
      removePositionWhenDone,
      null
    );

    if (closedSnapshot) {
      await this._cancelProtectionOrdersOnExchange(closedSnapshot);
    } else if (typeof onAfterSuccess === "function" && this.state.position) {
      await onAfterSuccess(this.state.position);
    }

    this.state.isClosing = false;
    this._checkDailyLossStop();
    this.backupState();
    return true;
  }

  async closePosition(reason = "MANUAL_CLOSE") {
    const pos = this.state.position;
    if (!pos) {
      this._log("WARN", "Tidak ada posisi live terbuka.");
      return this.getSnapshot();
    }
    await this._executeCloseSlice(pos.qty, reason, true);
    return this.getSnapshot();
  }

  _rolloverCandlesIfNeeded(px, tfMs, nowMs, candleUpdate = null) {
    let closedCandle = null;

    if (candleUpdate && typeof candleUpdate === "object") {
      const incomingOpenTime = Number(candleUpdate.openTime);
      const lastCandle = this.candles[this.candles.length - 1];
      const detectedNew =
        Boolean(candleUpdate.isNewCandle) ||
        (lastCandle &&
          Number.isFinite(incomingOpenTime) &&
          Number.isFinite(Number(lastCandle.openTime)) &&
          incomingOpenTime > Number(lastCandle.openTime));

      if (detectedNew) {
        if (lastCandle) {
          closedCandle = { ...lastCandle };
          if (Number.isFinite(incomingOpenTime) && Number(lastCandle.openTime) > 0) {
            const elapsed = incomingOpenTime - Number(lastCandle.openTime);
            if (elapsed > tfMs && nowMs - this._lastCandleRolloverNoticeMs > 15000) {
              this._lastCandleRolloverNoticeMs = nowMs;
              this._log("GAP_SYNC", `Terdeteksi gap ${Math.round(elapsed / tfMs)} candle pada ${this.config.timeframe}; fetch ulang klines.`);
            }
          }
        }
        this.candles.push({
          openTime: Number.isFinite(incomingOpenTime) ? incomingOpenTime : nowMs,
          o: Number(candleUpdate.o ?? px),
          h: Number(candleUpdate.h ?? px),
          l: Number(candleUpdate.l ?? px),
          c: Number(candleUpdate.c ?? px),
        });
        this.candles = this.candles.slice(-200);
        return closedCandle;
      }
    }

    if (!this.candles.length) {
      this.candles.push({
        openTime: Math.floor(nowMs / tfMs) * tfMs,
        o: px,
        h: px,
        l: px,
        c: px,
      });
      return null;
    }

    const last = this.candles[this.candles.length - 1];
    const lastOpen = Number(last.openTime);
    if (Number.isFinite(lastOpen) && nowMs - lastOpen >= tfMs) {
      closedCandle = { ...last };
      const missedSteps = Math.floor((nowMs - lastOpen) / tfMs);
      if (missedSteps > 1 && nowMs - this._lastCandleRolloverNoticeMs > 15000) {
        this._lastCandleRolloverNoticeMs = nowMs;
        this._log("GAP_SYNC", `Gap terdeteksi (${missedSteps} interval ${this.config.timeframe} terlewat); fetch ulang klines.`);
      }
      const nextBucket = Math.floor(nowMs / tfMs) * tfMs;
      this.candles.push({
        openTime: nextBucket > lastOpen ? nextBucket : lastOpen + tfMs,
        o: px,
        h: px,
        l: px,
        c: px,
      });
      this.candles = this.candles.slice(-200);
      return closedCandle;
    }

    last.c = px;
    last.h = Number(Math.max(Number(last.h) || px, px).toFixed(2));
    last.l = Number(Math.min(Number(last.l) || px, px).toFixed(2));
    return null;
  }

  async onPriceTick(nextPx, candleUpdate = null, change24hPct = undefined) {
    const px = Number(nextPx);
    if (!Number.isFinite(px) || px <= 0) return this.getSnapshot();

    this._syncDailyPnlDate();
    const roundedPx = Number(px.toFixed(2));
    this.state.price = roundedPx;

    if (this.state.pendingOrder && !this.state.position) {
      await this.pollPendingLimitOrder(roundedPx);
    }

    const tfMs = TF_MS_MAP[this.config.timeframe] || 15 * 60 * 1000;
    const nowMs = Date.now();
    const closedCandle = this._rolloverCandlesIfNeeded(roundedPx, tfMs, nowMs, candleUpdate);

    const swingsForCheck = closedCandle
      ? this._computeSwingFromPriorCandles(this.candles.slice(0, -1), 20)
      : { swingHigh: this.state.swingHigh, swingLow: this.state.swingLow };

    const closedRsi14 = closedCandle
      ? this._calcRsiFromCloses(this.candles.slice(0, -1).map((c) => Number(c.c)), 14)
      : this.state.rsi14;

    this._recalculateIndicatorsAndSignal(change24hPct);

    if (!this.state.invalidated && closedCandle) {
      const activePos = this.state.position;
      const activeSide = activePos
        ? activePos.side
        : this.config.mode === "MANUAL" && this.manualSaved
        ? this.manualSaved.side
        : this.liveSignal.side;
      const invEma50 = activePos
        ? activePos.ema50Invalidation
        : this.config.mode === "MANUAL" && this.manualSaved
        ? this.manualSaved.ema50Invalidation
        : this.liveSignal.ema50Invalidation;
      const invRsi = activePos
        ? activePos.rsiInvalidation
        : this.config.mode === "MANUAL" && this.manualSaved
        ? this.manualSaved.rsiInvalidation
        : this.liveSignal.rsiInvalidation;

      const bodySize = Math.abs(Number(closedCandle.c) - Number(closedCandle.o));
      const fullRange = Math.max(0.01, Number(closedCandle.h) - Number(closedCandle.l));
      const isSolidBody = bodySize / fullRange >= 0.5;
      const rsiRef = Number.isFinite(Number(closedRsi14)) ? Number(closedRsi14) : Number(this.state.rsi14);

      if (activeSide === "SELL") {
        const hitSwingHigh =
          Number.isFinite(Number(swingsForCheck.swingHigh)) &&
          Number(closedCandle.c) > Number(swingsForCheck.swingHigh) &&
          isSolidBody;
        const hitEmaRsi =
          Number.isFinite(Number(invEma50)) &&
          Number(closedCandle.c) > Number(invEma50) &&
          Number.isFinite(rsiRef) &&
          Number.isFinite(Number(invRsi)) &&
          rsiRef > Number(invRsi);

        if (hitSwingHigh || hitEmaRsi) {
          this.state.invalidated = true;
          this.state.invalidationReason = hitSwingHigh
            ? `Candle ${this.config.timeframe} tutup solid di atas swing high (${fmtId(swingsForCheck.swingHigh)})`
            : `Candle ${this.config.timeframe} tutup di atas EMA50 (${invEma50}) & RSI tutup ${rsiRef} > ${invRsi}`;
          this._log("ALERT", `Sinyal SELL Batal: ${this.state.invalidationReason}.`);
        }
      } else if (activeSide === "BUY") {
        const hitSwingLow =
          Number.isFinite(Number(swingsForCheck.swingLow)) &&
          Number(closedCandle.c) < Number(swingsForCheck.swingLow) &&
          isSolidBody;
        const hitEmaRsi =
          Number.isFinite(Number(invEma50)) &&
          Number(closedCandle.c) < Number(invEma50) &&
          Number.isFinite(rsiRef) &&
          Number.isFinite(Number(invRsi)) &&
          rsiRef < Number(invRsi);

        if (hitSwingLow || hitEmaRsi) {
          this.state.invalidated = true;
          this.state.invalidationReason = hitSwingLow
            ? `Candle ${this.config.timeframe} tutup solid di bawah swing low (${fmtId(swingsForCheck.swingLow)})`
            : `Candle ${this.config.timeframe} tutup di bawah EMA50 (${invEma50}) & RSI tutup ${rsiRef} < ${invRsi}`;
          this._log("ALERT", `Sinyal BUY Batal: ${this.state.invalidationReason}.`);
        }
      }
    }

    const pos = this.state.position;
    if (pos && !this.state.isClosing) {
      const isBuy = pos.side === "BUY";
      const hitSl = isBuy ? this.state.price <= pos.sl : this.state.price >= pos.sl;
      const hitTp1 = Number.isFinite(Number(pos.tp1)) && (isBuy ? this.state.price >= pos.tp1 : this.state.price <= pos.tp1);
      const hitTp2 = Number.isFinite(Number(pos.tp2)) && (isBuy ? this.state.price >= pos.tp2 : this.state.price <= pos.tp2);
      const hitTp3 = Number.isFinite(Number(pos.tp3)) && (isBuy ? this.state.price >= pos.tp3 : this.state.price <= pos.tp3);

      const baseQty = Number(pos.initialQty || pos.qty);

      if (hitSl) {
        await this._executeCloseSlice(pos.qty, "AUTO_SL", true);
      } else if (hitTp3 && Number(pos.tpStage || 0) < 3 && this.state.position) {
        await this._executeCloseSlice(this.state.position.qty, "AUTO_TP3_GAP_FULL", true);
      } else {
        if (hitTp1 && Number(pos.tpStage || 0) < 1 && this.state.position) {
          const rawHalf = this._roundStep(baseQty * 0.5, this.config.minQty);
          if (rawHalf >= this.state.position.qty || rawHalf < this.config.minQty) {
            await this._executeCloseSlice(this.state.position.qty, "AUTO_TP1_FULL_MIN_QTY", true);
            return this.getSnapshot();
          }
          const ok1 = await this._executeCloseSlice(rawHalf, "AUTO_TP1_50PCT", false, async (p) => {
            p.tpStage = 1;
            p.sl = p.entry;
            this._log("TP", `TP1 terkonfirmasi • SL digeser ke Breakeven (${fmtId(p.entry)}).`);
            await this._updateStopLossOnExchange(p, p.entry);
          });
          if (!ok1) return this.getSnapshot();
        }

        if (hitTp2 && this.state.position && Number(this.state.position.tpStage || 0) < 2) {
          const rawThird = this._roundStep(baseQty * 0.3, this.config.minQty);
          if (rawThird >= this.state.position.qty || rawThird < this.config.minQty) {
            await this._executeCloseSlice(this.state.position.qty, "AUTO_TP2_FULL_REMAINING", true);
            return this.getSnapshot();
          }
          const ok2 = await this._executeCloseSlice(rawThird, "AUTO_TP2_30PCT", false, (p) => {
            p.tpStage = 2;
          });
          if (!ok2) return this.getSnapshot();
        }
      }
    }

    this._checkDailyLossStop();
    return this.getSnapshot();
  }

  getSnapshot() {
    const isManual = this.config.mode === "MANUAL";
    const manualExpired = this.isManualSavedExpired(this.manualSaved);
    const validManualSaved = isManual && this.manualSaved && !manualExpired ? this.manualSaved : null;

    let sizing;
    // Final: untuk LIMIT, sizing pakai harga limit, bukan harga live, agar validasi modal dan dashboard akurat.
    const sizingEntryPrice =
      isManual && validManualSaved && validManualSaved.orderType === "LIMIT"
        ? Number(validManualSaved.entry)
        : this.state.price;
    if (isManual && !validManualSaved && !this.state.position) {
      const draftLev = Math.max(1, Math.min(5, Math.round(Number(this.manualDraft.leverage) || this.config.leverage)));
      const draftBal = Math.max(1, Number(this.manualDraft.balance) || this.config.balance);
      sizing = {
        sizingMode: this.manualDraft.sizingMode === "QTY" ? "QTY" : "RISK",
        riskAmount: 0,
        riskPct: 0,
        overRisk: false,
        slDistance: 0,
        qty: 0,
        notional: 0,
        requiredMargin: 0,
        leverage: draftLev,
        balance: draftBal,
        valid: false,
      };
    } else {
      const activeSl = isManual ? validManualSaved?.sl ?? this.state.position?.sl ?? null : this.liveSignal.sl;
      const activeOverride = isManual
        ? validManualSaved || {
            sizingMode: this.manualDraft.sizingMode,
            qty: this.manualDraft.qty,
            riskPct: this.manualDraft.riskPct,
            leverage: this.manualDraft.leverage,
            balance: this.manualDraft.balance,
          }
        : {
            sizingMode: "RISK",
            riskPct: Math.min(1.0, this.config.riskPct),
            leverage: Math.min(5, this.config.leverage),
            balance: this.config.balance,
          };
      sizing = this.calculateSizing(sizingEntryPrice, activeSl, activeOverride);
    }

    const signalExpired = this.isSignalExpired(this.liveSignal);
    const signalAgeMs = this.liveSignal.timestampMs ? Math.max(0, Date.now() - Number(this.liveSignal.timestampMs)) : null;

    return {
      config: { ...this.config },
      liveSignal: { ...this.liveSignal },
      signal: { ...this.liveSignal },
      signalExpired,
      signalAgeMs,
      manualExpired,
      manualDraft: { ...this.manualDraft },
      manualSaved: this.manualSaved ? { ...this.manualSaved } : null,
      candles: this.candles.map((c) => ({ ...c })),
      marketReady: Boolean(this.marketReady && Number.isFinite(Number(this.state.price)) && Number(this.state.price) > 0),
      state: {
        ...this.state,
        inCooldown: this.isInApiCooldown(),
        position: this.state.position ? { ...this.state.position } : null,
        pendingOrder: this.state.pendingOrder ? { ...this.state.pendingOrder } : null,
        logs: [...this.state.logs],
      },
      sizing,
      unrealizedPnl: this.unrealizedPnl(),
    };
  }
}

function isValidOrPos(v) {
  return Number.isFinite(Number(v)) && Number(v) > 0;
}

// ==================== CS SUBSYSTEM LIVE ====================
export class LiveChatSubsystemLive {
  constructor(botCore) {
    this.botCore = botCore;
    this.messages = [
      {
        id: "cs_live_1",
        sender: "CS-LIVE",
        time: new Date().toLocaleTimeString("id-ID", { hour12: false }),
        text: "CS Mode LIVE siap. Ketik: status, sinyal, manual, batal, atau posisi.",
      },
    ];
  }

  _now() {
    return new Date().toLocaleTimeString("id-ID", { hour12: false });
  }

  send(raw) {
    const text = String(raw || "").trim();
    if (!text) return [...this.messages];
    this.messages.push({ id: `u_${Date.now()}`, sender: "ANDA", time: this._now(), text });

    const q = text.toLowerCase();
    const { config, liveSignal, signalExpired, manualSaved, manualExpired, state, sizing, unrealizedPnl } =
      this.botCore.getSnapshot();
    let reply = "";

    if (q.includes("manual")) {
      if (!manualSaved) {
        reply = "Belum ada setting manual tersimpan. Isi form manual lalu klik Simpan Setting Manual.";
      } else if (manualExpired) {
        reply = "Setting manual sudah kadaluarsa (> 3 jam). Simpan ulang manual sebelum eksekusi.";
      } else {
        reply = `Manual tersimpan: ${manualSaved.side} [${manualSaved.orderType}] @ ${fmtId(manualSaved.entry)} | SL ${fmtId(manualSaved.sl)} | TP1/2/3 ${fmtId(manualSaved.tp1)}/${fmtId(manualSaved.tp2)}/${fmtId(manualSaved.tp3)} | Qty ${manualSaved.qty} | Margin $${fmtId(manualSaved.margin)}.`;
      }
    } else if (q.includes("batal") || q.includes("invalid")) {
      const invEma =
        config.mode === "MANUAL" && manualSaved && !manualExpired
          ? manualSaved.ema50Invalidation
          : liveSignal.ema50Invalidation;
      const invRsi =
        config.mode === "MANUAL" && manualSaved && !manualExpired
          ? manualSaved.rsiInvalidation
          : liveSignal.rsiInvalidation;
      reply = `Batal jika candle ${config.timeframe} tutup solid melewati swing atau harga melewati EMA50 (${invEma ?? "-"}) & RSI (${invRsi ?? "-"}). Status: ${state.invalidated ? "BATAL" : "VALID"}.`;
    } else if (q.includes("sinyal") || q.includes("tp") || q.includes("sl")) {
      if (liveSignal.status === "LOADING" || liveSignal.entry === null) {
        reply = "Data sinyal live masih LOADING.";
      } else if (liveSignal.status === "NEUTRAL") {
        reply = `Status sinyal NEUTRAL (Tidak Ada Sinyal, Skor ${liveSignal.score ?? 0}, Conf ${liveSignal.confidence ?? "-"}%).`;
      } else {
        reply = `${liveSignal.side} ${config.symbol} ${config.timeframe} • Entry ${fmtId(liveSignal.entry)} | SL ${fmtId(liveSignal.sl)} | TP1 ${fmtId(liveSignal.tp1)} | TP2 ${fmtId(liveSignal.tp2)} | TP3 ${fmtId(liveSignal.tp3)} (Skor ${liveSignal.score}, Conf ${liveSignal.confidence}%${signalExpired ? ", KADALUARSA" : ""}).`;
      }
    } else if (q.includes("posisi") || q.includes("margin") || q.includes("pnl")) {
      reply = state.position
        ? `Posisi LIVE ${state.position.side} ${state.position.qty} @ ${fmtId(state.position.entry)} • uPnL ${unrealizedPnl >= 0 ? "+" : ""}${fmtId(unrealizedPnl)} | rPnL ${state.realizedPnl >= 0 ? "+" : ""}${fmtId(state.realizedPnl)}.`
        : state.pendingOrder
        ? `Order LIMIT PENDING ${state.pendingOrder.side} ${state.pendingOrder.qty} @ ${fmtId(state.pendingOrder.limitPrice)} • rPnL ${state.realizedPnl >= 0 ? "+" : ""}${fmtId(state.realizedPnl)}.`
        : `Tidak ada posisi terbuka • Qty ${sizing.qty} BTC, Margin ${fmtId(sizing.requiredMargin)} USDT • rPnL ${state.realizedPnl >= 0 ? "+" : ""}${fmtId(state.realizedPnl)}.`;
    } else {
      reply = `Mode ${config.mode} • ${config.running ? "RUNNING" : "STOPPED"} • Armed ${config.liveArmed ? "ON" : "OFF"} • Harga ${fmtId(state.price)} • Balance ${fmtId(config.balance)} USDT.`;
    }

    this.messages.push({ id: `c_${Date.now() + 1}`, sender: "CS-LIVE", time: this._now(), text: reply });
    return [...this.messages];
  }
}

// ==================== HELPER BINANCE FUTURES MARKET DATA & ADAPTER ====================
function resolveFapiBaseUrl(testnet = false) {
  return testnet ? "https://testnet.binancefuture.com" : "https://fapi.binance.com";
}

export async function fetchBinanceKlines(symbol = "BTCUSDT", timeframe = "M15", limit = 160, signal = null, testnet = false) {
  const interval = TF_INTERVAL_MAP[timeframe] || "15m";
  const baseUrl = resolveFapiBaseUrl(testnet);
  const url = `${baseUrl}/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`;
  const res = await fetch(url, { cache: "no-store", signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} fapi klines`);
  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.length) throw new Error("Klines futures kosong");
  return rows.map((r) => ({
    openTime: Number(r[0]),
    o: Number(r[1]),
    h: Number(r[2]),
    l: Number(r[3]),
    c: Number(r[4]),
    closeTime: Number(r[6]),
  }));
}

export async function fetchBinanceLivePriceAnd24h(symbol = "BTCUSDT", signal = null, testnet = false) {
  const baseUrl = resolveFapiBaseUrl(testnet);
  const [premRes, t24Res] = await Promise.all([
    fetch(`${baseUrl}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`, { cache: "no-store", signal }),
    fetch(`${baseUrl}/fapi/v1/ticker/24hr?symbol=${encodeURIComponent(symbol)}`, { cache: "no-store", signal }),
  ]);
  if (!premRes.ok) throw new Error(`HTTP ${premRes.status} fapi premiumIndex`);
  const premJson = await premRes.json();
  const markPx = Number(premJson.markPrice ?? premJson.indexPrice);
  if (!Number.isFinite(markPx) || markPx <= 0) throw new Error("Mark price futures tidak valid");

  let change24hPct = null;
  if (t24Res.ok) {
    const t24 = await t24Res.json();
    const chg = Number(t24.priceChangePercent);
    if (Number.isFinite(chg)) change24hPct = chg;
  }
  return { price: markPx, change24hPct };
}

export async function fetchBinanceServerTime(testnet = false) {
  const baseUrl = resolveFapiBaseUrl(testnet);
  const res = await fetch(`${baseUrl}/fapi/v1/time`, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} fapi time`);
  const data = await res.json();
  const serverTime = Number(data?.serverTime);
  if (!Number.isFinite(serverTime) || serverTime <= 0) {
    throw new Error("Server time tidak valid");
  }
  return serverTime;
}

export async function sha256Hex(str) {
  const buf = new TextEncoder().encode(str);
  const hashBuf = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function signBinanceFuturesQuery(queryString, apiSecret) {
  if (!apiSecret) throw new Error("API Secret Binance Futures belum diisi.");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(queryString));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${queryString}&signature=${hex}`;
}

export function createBinanceFuturesAdapter(getCredentials, getTestnet = () => false) {
  let timeOffsetMs = 0;
  let slOrderId = null;
  let tp3OrderId = null;

  const isTestnetActive = () => (typeof getTestnet === "function" ? Boolean(getTestnet()) : false);

  const syncServerTime = async () => {
    const srvTime = await fetchBinanceServerTime(isTestnetActive());
    timeOffsetMs = srvTime - Date.now();
    return timeOffsetMs;
  };

  const sendSignedRequest = async (method, path, paramsObj) => {
    const creds = typeof getCredentials === "function" ? getCredentials() : {};
    const apiKey = String(creds?.apiKey || "").trim();
    const apiSecret = String(creds?.apiSecret || "").trim();
    if (!apiKey || !apiSecret) {
      throw new Error("Kredensial Binance Futures (API Key / Secret) belum dikonfigurasi.");
    }

    const baseUrl = resolveFapiBaseUrl(isTestnetActive());
    const adjustedTimestamp = Date.now() + timeOffsetMs;
    const query = new URLSearchParams({
      ...paramsObj,
      timestamp: String(adjustedTimestamp),
      recvWindow: "5000",
    }).toString();

    const signedQuery = await signBinanceFuturesQuery(query, apiSecret);
    const res = await fetch(`${baseUrl}${path}?${signedQuery}`, {
      method,
      headers: {
        "X-MBX-APIKEY": apiKey,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.msg || `HTTP ${res.status} ${path}`);
    }
    return data;
  };

  return {
    syncServerTime,

    async setMarginType(symbol, marginType = "ISOLATED") {
      const mType = marginType === "CROSSED" ? "CROSSED" : "ISOLATED";
      return await sendSignedRequest("POST", "/fapi/v1/marginType", {
        symbol,
        marginType: mType,
      });
    },

    async setLeverage(symbol, leverage) {
      const safeLev = Math.max(1, Math.min(5, Math.round(Number(leverage) || 5)));
      return await sendSignedRequest("POST", "/fapi/v1/leverage", {
        symbol,
        leverage: String(safeLev),
      });
    },

    async onOpenOrder(payload) {
      slOrderId = null;
      tp3OrderId = null;
      const orderParams = {
        symbol: payload.symbol,
        side: payload.side,
        type: payload.orderType === "LIMIT" ? "LIMIT" : "MARKET",
        quantity: String(payload.qty),
      };
      if (payload.orderType === "LIMIT") {
        orderParams.price = String(Number(payload.entry).toFixed(2));
        orderParams.timeInForce = "GTC";
      }
      return await sendSignedRequest("POST", "/fapi/v1/order", orderParams);
    },

    async queryOrder(symbol, orderId) {
      return await sendSignedRequest("GET", "/fapi/v1/order", {
        symbol,
        orderId: String(orderId),
      });
    },

    async cancelOrder(symbol, orderId) {
      return await sendSignedRequest("DELETE", "/fapi/v1/order", {
        symbol,
        orderId: String(orderId),
      });
    },

    async onPlaceProtectionOrders(payload) {
      const closeSide = payload.side === "BUY" ? "SELL" : "BUY";
      const orders = [];

      if (Number.isFinite(Number(payload.sl)) && Number(payload.sl) > 0) {
        const slRes = await sendSignedRequest("POST", "/fapi/v1/order", {
          symbol: payload.symbol,
          side: closeSide,
          type: "STOP_MARKET",
          stopPrice: String(Number(payload.sl).toFixed(2)),
          closePosition: "true",
          workingType: "MARK_PRICE",
        });
        slOrderId = slRes?.orderId || null;
        orders.push(slRes);
      }

      if (Number.isFinite(Number(payload.tp3)) && Number(payload.tp3) > 0) {
        const tpRes = await sendSignedRequest("POST", "/fapi/v1/order", {
          symbol: payload.symbol,
          side: closeSide,
          type: "TAKE_PROFIT_MARKET",
          stopPrice: String(Number(payload.tp3).toFixed(2)),
          closePosition: "true",
          workingType: "MARK_PRICE",
        });
        tp3OrderId = tpRes?.orderId || null;
        orders.push(tpRes);
      }

      return { slPlaced: Boolean(slOrderId || orders.length > 0), tpPlaced: Boolean(tp3OrderId || orders.length > 0), slOrderId, tp3OrderId, orders };
    },

    async updateStopLossOrder(params) {
      const closeSide = params.side === "BUY" ? "SELL" : "BUY";
      const targetSlId = params.slOrderId || slOrderId;
      if (targetSlId) {
        await sendSignedRequest("DELETE", "/fapi/v1/order", {
          symbol: params.symbol,
          orderId: String(targetSlId),
        }).catch(() => {});
        slOrderId = null;
      }
      const slRes = await sendSignedRequest("POST", "/fapi/v1/order", {
        symbol: params.symbol,
        side: closeSide,
        type: "STOP_MARKET",
        stopPrice: String(Number(params.stopPrice).toFixed(2)),
        closePosition: "true",
        workingType: "MARK_PRICE",
      });
      slOrderId = slRes?.orderId || null;
      return slRes;
    },

    async cancelProtectionOrders(pos) {
      const storedSl = pos?.protectionOrders?.slOrderId;
      const storedTp = pos?.protectionOrders?.tp3OrderId;
      const rawTargets = [slOrderId, storedSl, tp3OrderId, storedTp].filter(Boolean);
      const targets = [...new Set(rawTargets.map((v) => String(v)))];
      for (const oid of targets) {
        await sendSignedRequest("DELETE", "/fapi/v1/order", {
          symbol: pos.symbol,
          orderId: String(oid),
        }).catch(() => {});
      }
      slOrderId = null;
      tp3OrderId = null;
    },

    async onCloseOrder(closePayload) {
      const closeSide = closePayload.side === "BUY" ? "SELL" : "BUY";
      return await sendSignedRequest("POST", "/fapi/v1/order", {
        symbol: closePayload.symbol,
        side: closeSide,
        type: "MARKET",
        quantity: String(closePayload.qty),
        reduceOnly: "true",
      });
    },

    async fetchPositionRisk(symbol) {
      const creds = typeof getCredentials === "function" ? getCredentials() : {};
      if (!creds?.apiKey || !creds?.apiSecret) return null;
      return await sendSignedRequest("GET", "/fapi/v2/positionRisk", { symbol });
    },
  };
}
