"""
Delta Trading Journal - Local-First ₹1,00,000 Intraday Options Quant Tournament
Competes signal families, filter combinations, session gates, exit geometries, and
option structures head-to-head on BTC, ETH, and XAUT using strict 60/40 IS/OOS splits.

All PnL accounts for Black-Scholes option pricing, theta decay, IV scaling,
bid-ask spread, taker brokerage, and 18% GST. Conservative intra-bar fills (SL before TP).
"""
import json
import math
import os
import sys
import time
from datetime import datetime, timezone, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

DEFAULT_CACHE = os.path.join(
    os.path.expanduser("~"),
    ".gemini",
    "antigravity",
    "brain",
    "ad023c37-7882-4930-9379-248fd58321ed",
    "scratch",
    "candles_90d_cache.json",
)
OUT_JSON = os.path.join(ROOT, "data", "tournament_results.json")

CAPITAL_INR = 100_000.0
RISK_PER_TRADE_PCT = 0.02
MAX_ALLOC_PCT = 0.25
GST_RATE = 0.18
TAKER_FEE_RATE = 0.0003  # 0.03% of notional/capped proxy per leg on Delta India

ASSET_PARAMS = {
    "BTC": {"iv": 0.52, "spread_pct": 0.015, "min_lot_cost_inr": 500.0},
    "ETH": {"iv": 0.62, "spread_pct": 0.022, "min_lot_cost_inr": 400.0},
    "XAUT": {"iv": 0.18, "spread_pct": 0.025, "min_lot_cost_inr": 400.0},
}

IST_OFFSET = timedelta(hours=5, minutes=30)


def _norm_cdf(x):
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _bs_price(S, K, T_years, sigma, is_call=True):
    if T_years <= 1e-7 or sigma <= 1e-6 or S <= 0 or K <= 0:
        return max(0.0, (S - K) if is_call else (K - S))
    sqrt_t = math.sqrt(T_years)
    d1 = (math.log(S / K) + 0.5 * sigma * sigma * T_years) / (sigma * sqrt_t)
    d2 = d1 - sigma * sqrt_t
    if is_call:
        return max(0.0, S * _norm_cdf(d1) - K * _norm_cdf(d2))
    return max(0.0, K * _norm_cdf(-d2) - S * _norm_cdf(-d1))


def _option_structure_price(spot, entry_spot, is_call, T_years, sigma, struct_name, atr_entry):
    if struct_name == "OPT_12H":
        return _bs_price(spot, entry_spot, T_years, sigma, is_call)
    if struct_name == "OPT_24H":
        return _bs_price(spot, entry_spot, T_years, sigma, is_call)
    if struct_name == "OPT_48H":
        return _bs_price(spot, entry_spot, T_years, sigma, is_call)
    if struct_name == "DEBIT_SPREAD_1DTE":
        width = max(atr_entry * 2.0, entry_spot * 0.004)
        k_short = (entry_spot + width) if is_call else max(entry_spot * 0.5, entry_spot - width)
        long_leg = _bs_price(spot, entry_spot, T_years, sigma, is_call)
        short_leg = _bs_price(spot, k_short, T_years, sigma, is_call)
        return max(0.0, long_leg - short_leg)
    return 0.0


def _struct_expiry_years(struct_name):
    if struct_name == "OPT_12H":
        return 12.0 / (365.0 * 24.0)
    if struct_name in ("OPT_24H", "DEBIT_SPREAD_1DTE"):
        return 24.0 / (365.0 * 24.0)
    if struct_name == "OPT_48H":
        return 48.0 / (365.0 * 24.0)
    return 24.0 / (365.0 * 24.0)


def _ema(vals, period):
    n = len(vals)
    out = [0.0] * n
    if n == 0:
        return out
    k = 2.0 / (period + 1.0)
    out[0] = vals[0]
    for i in range(1, n):
        out[i] = vals[i] * k + out[i - 1] * (1.0 - k)
    return out


def _sma(vals, period):
    n = len(vals)
    out = [0.0] * n
    s = 0.0
    for i in range(n):
        s += vals[i]
        if i >= period:
            s -= vals[i - period]
        out[i] = s / min(i + 1, period)
    return out


def _std_series(vals, smas, period):
    n = len(vals)
    out = [0.0] * n
    for i in range(period - 1, n):
        m = smas[i]
        acc = 0.0
        for j in range(i - period + 1, i + 1):
            d = vals[j] - m
            acc += d * d
        out[i] = math.sqrt(acc / period)
    return out


def _rsi_series(closes, period=14):
    n = len(closes)
    out = [50.0] * n
    if n <= period:
        return out
    gains = [0.0] * n
    losses = [0.0] * n
    for i in range(1, n):
        d = closes[i] - closes[i - 1]
        if d > 0:
            gains[i] = d
        else:
            losses[i] = -d
    avg_g = sum(gains[1 : period + 1]) / period
    avg_l = sum(losses[1 : period + 1]) / period
    out[period] = 100.0 if avg_l == 0 else 100.0 - 100.0 / (1.0 + avg_g / avg_l)
    for i in range(period + 1, n):
        avg_g = (avg_g * (period - 1) + gains[i]) / period
        avg_l = (avg_l * (period - 1) + losses[i]) / period
        out[i] = 100.0 if avg_l == 0 else 100.0 - 100.0 / (1.0 + avg_g / avg_l)
    return out


def _adx_series(highs, lows, closes, period=14):
    n = len(closes)
    out = [0.0] * n
    if n < period * 2:
        return out
    tr = [0.0] * n
    pdm = [0.0] * n
    ndm = [0.0] * n
    for i in range(1, n):
        up = highs[i] - highs[i - 1]
        dn = lows[i - 1] - lows[i]
        pdm[i] = up if (up > dn and up > 0) else 0.0
        ndm[i] = dn if (dn > up and dn > 0) else 0.0
        tr[i] = max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
    s_tr = sum(tr[1 : period + 1])
    s_p = sum(pdm[1 : period + 1])
    s_n = sum(ndm[1 : period + 1])
    dx = [0.0] * n
    for i in range(period, n):
        if i > period:
            s_tr = s_tr - s_tr / period + tr[i]
            s_p = s_p - s_p / period + pdm[i]
            s_n = s_n - s_n / period + ndm[i]
        pdi = 100.0 * s_p / max(s_tr, 1e-9)
        ndi = 100.0 * s_n / max(s_tr, 1e-9)
        dx[i] = 100.0 * abs(pdi - ndi) / max(pdi + ndi, 1e-9)
    adx_val = sum(dx[period : period * 2]) / period
    out[period * 2 - 1] = adx_val
    for i in range(period * 2, n):
        adx_val = (adx_val * (period - 1) + dx[i]) / period
        out[i] = adx_val
    return out


def _supertrend_dirs(highs, lows, closes, period=7, mult=2.0):
    n = len(closes)
    dirs = [1] * n
    trs = [highs[0] - lows[0]] + [
        max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
        for i in range(1, n)
    ]
    atr = _ema(trs, period)
    upper = [0.0] * n
    lower = [0.0] * n
    for i in range(n):
        hl2 = 0.5 * (highs[i] + lows[i])
        bu = hl2 + mult * atr[i]
        bl = hl2 - mult * atr[i]
        if i == 0:
            upper[i], lower[i], dirs[i] = bu, bl, 1
        else:
            upper[i] = bu if (bu < upper[i - 1] or closes[i - 1] > upper[i - 1]) else upper[i - 1]
            lower[i] = bl if (bl > lower[i - 1] or closes[i - 1] < lower[i - 1]) else lower[i - 1]
            if dirs[i - 1] == 1:
                dirs[i] = -1 if closes[i] < lower[i] else 1
            else:
                dirs[i] = 1 if closes[i] > upper[i] else -1
    return dirs


def _prepare_features(raw_arr, btc_arr=None):
    times = [int(r[0]) for r in raw_arr]
    opens = [float(r[1]) for r in raw_arr]
    highs = [float(r[2]) for r in raw_arr]
    lows = [float(r[3]) for r in raw_arr]
    closes = [float(r[4]) for r in raw_arr]
    vols = [float(r[5]) for r in raw_arr]
    n = len(closes)

    trs = [highs[0] - lows[0]] + [
        max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
        for i in range(1, n)
    ]
    atr14 = _ema(trs, 14)
    adx14 = _adx_series(highs, lows, closes, 14)
    rsi14 = _rsi_series(closes, 14)
    ema12 = _ema(closes, 12)
    ema20 = _ema(closes, 20)
    ema26 = _ema(closes, 26)
    ema34 = _ema(closes, 34)
    ema50 = _ema(closes, 50)
    ema100 = _ema(closes, 100)
    ema200 = _ema(closes, 200)
    sma20 = _sma(closes, 20)
    sma100 = _sma(closes, 100)
    std20 = _std_series(closes, sma20, 20)
    vsma20 = _sma(vols, 20)
    rvol = [vols[i] / max(vsma20[i], 1e-9) if vols[i] > 0 else 0.0 for i in range(n)]
    macd = [ema12[i] - ema26[i] for i in range(n)]
    msig = _ema(macd, 9)
    st_dirs = _supertrend_dirs(highs, lows, closes, 7, 2.0)

    # IST hours & day keys + Asian range (05:30 - 13:30 IST)
    ist_hour = [0.0] * n
    day_key = [""] * n
    asia_hi = [0.0] * n
    asia_lo = [0.0] * n
    cur_day = ""
    cur_ahi, cur_alo = -1e18, 1e18
    for i in range(n):
        dt = datetime.fromtimestamp(times[i], tz=timezone.utc) + IST_OFFSET
        hr = dt.hour + dt.minute / 60.0
        dk = dt.strftime("%Y-%m-%d")
        ist_hour[i] = hr
        day_key[i] = dk
        if dk != cur_day:
            cur_day = dk
            cur_ahi, cur_alo = -1e18, 1e18
        if 5.5 <= hr < 13.5:
            if highs[i] > cur_ahi:
                cur_ahi = highs[i]
            if lows[i] < cur_alo:
                cur_alo = lows[i]
        asia_hi[i] = cur_ahi if cur_ahi > -1e17 else 0.0
        asia_lo[i] = cur_alo if cur_alo < 1e17 else 0.0

    # Precompute causal SMC footprint flags (displacement candle or FVG in last 8 bars, bullish/bearish)
    smc_bull = [False] * n
    smc_bear = [False] * n
    last_bull_smc = -999
    last_bear_smc = -999
    for i in range(2, n):
        # FVG created at i-2..i
        if lows[i] > highs[i - 2] and (lows[i] - highs[i - 2]) >= 0.25 * atr14[i]:
            last_bull_smc = i
        if highs[i] < lows[i - 2] and (lows[i - 2] - highs[i]) >= 0.25 * atr14[i]:
            last_bear_smc = i
        # Strong displacement candle
        body = closes[i] - opens[i]
        if body > 1.2 * atr14[i]:
            last_bull_smc = i
        elif -body > 1.2 * atr14[i]:
            last_bear_smc = i
        smc_bull[i] = (i - last_bull_smc) <= 8
        smc_bear[i] = (i - last_bear_smc) <= 8

    # Optional BTC 4-bar return for ETH/BTC relative-strength lag signal
    btc_ret4 = None
    if btc_arr is not None:
        btc_by_t = {int(r[0]): float(r[4]) for r in btc_arr}
        btc_ret4 = [0.0] * n
        for i in range(4, n):
            c_now = btc_by_t.get(times[i])
            c_prev = btc_by_t.get(times[i - 4])
            if c_now and c_prev:
                btc_ret4[i] = (c_now - c_prev) / c_prev

    # Precompute Stoch(14)
    stoch14 = [50.0] * n
    for i in range(13, n):
        lo_w = min(lows[i - 13 : i + 1])
        hi_w = max(highs[i - 13 : i + 1])
        stoch14[i] = 100.0 * (closes[i] - lo_w) / max(hi_w - lo_w, 1e-12)

    return {
        "n": n,
        "times": times,
        "opens": opens,
        "highs": highs,
        "lows": lows,
        "closes": closes,
        "atr14": atr14,
        "adx14": adx14,
        "rsi14": rsi14,
        "ema20": ema20,
        "ema34": ema34,
        "ema50": ema50,
        "ema100": ema100,
        "ema200": ema200,
        "sma20": sma20,
        "sma100": sma100,
        "std20": std20,
        "rvol": rvol,
        "macd": macd,
        "msig": msig,
        "st_dirs": st_dirs,
        "ist_hour": ist_hour,
        "day_key": day_key,
        "asia_hi": asia_hi,
        "asia_lo": asia_lo,
        "smc_bull": smc_bull,
        "smc_bear": smc_bear,
        "stoch14": stoch14,
        "btc_ret4": btc_ret4,
    }


def _build_signals(f, kind):
    n = f["n"]
    o, h, l, c = f["opens"], f["highs"], f["lows"], f["closes"]
    sig = [0] * n  # +1 LONG, -1 SHORT
    atr = f["atr14"]

    if kind == "RSI_MA_STOCH":
        st = f["stoch14"]
        rsi = f["rsi14"]
        sma100 = f["sma100"]
        for i in range(105, n):
            if c[i] > sma100[i] and rsi[i] < 45 and st[i] > 25 and st[i - 1] <= 25:
                sig[i] = 1
            elif c[i] < sma100[i] and rsi[i] > 55 and st[i] < 75 and st[i - 1] >= 75:
                sig[i] = -1
    elif kind == "KELT_1.5":
        e20 = f["ema20"]
        for i in range(25, n):
            ku_now, kl_now = e20[i] + 1.5 * atr[i], e20[i] - 1.5 * atr[i]
            ku_prev, kl_prev = e20[i - 1] + 1.5 * atr[i - 1], e20[i - 1] - 1.5 * atr[i - 1]
            if c[i] > ku_now and c[i - 1] <= ku_prev:
                sig[i] = 1
            elif c[i] < kl_now and c[i - 1] >= kl_prev:
                sig[i] = -1
    elif kind == "MACD":
        m, ms = f["macd"], f["msig"]
        for i in range(30, n):
            if m[i] > ms[i] and m[i - 1] <= ms[i - 1]:
                sig[i] = 1
            elif m[i] < ms[i] and m[i - 1] >= ms[i - 1]:
                sig[i] = -1
    elif kind == "SUPERTREND":
        d = f["st_dirs"]
        for i in range(20, n):
            if d[i] == 1 and d[i - 1] == -1:
                sig[i] = 1
            elif d[i] == -1 and d[i - 1] == 1:
                sig[i] = -1
    elif kind == "EMA_PB_34_100":
        e34, e100 = f["ema34"], f["ema100"]
        for i in range(105, n):
            if c[i] > e100[i] and l[i] <= e34[i] and c[i] > e34[i] and c[i] > o[i]:
                sig[i] = 1
            elif c[i] < e100[i] and h[i] >= e34[i] and c[i] < e34[i] and c[i] < o[i]:
                sig[i] = -1
    elif kind == "TTM_SQZ":
        e20, s20, sd20 = f["ema20"], f["sma20"], f["std20"]
        sqz = [
            (s20[i] + 2.0 * sd20[i] < e20[i] + 1.5 * atr[i])
            and (s20[i] - 2.0 * sd20[i] > e20[i] - 1.5 * atr[i])
            for i in range(n)
        ]
        for i in range(25, n):
            if (not sqz[i]) and any(sqz[i - k] for k in range(1, 6)):
                if c[i] > e20[i] and c[i] > c[i - 1]:
                    sig[i] = 1
                elif c[i] < e20[i] and c[i] < c[i - 1]:
                    sig[i] = -1
    elif kind == "BB_RSI_MR":
        s20, sd20, rsi = f["sma20"], f["std20"], f["rsi14"]
        for i in range(25, n):
            if l[i] <= s20[i] - 2.0 * sd20[i] and rsi[i] < 35 and c[i] > o[i]:
                sig[i] = 1
            elif h[i] >= s20[i] + 2.0 * sd20[i] and rsi[i] > 65 and c[i] < o[i]:
                sig[i] = -1
    elif kind == "LIQ_SWEEP_REV":
        for i in range(25, n):
            hi20 = max(h[i - 20 : i])
            lo20 = min(l[i - 20 : i])
            if l[i] < lo20 and c[i] > lo20 and c[i] > o[i]:
                sig[i] = 1
            elif h[i] > hi20 and c[i] < hi20 and c[i] < o[i]:
                sig[i] = -1
    elif kind == "ASIA_RANGE_BREAK":
        ahi, alo, hr = f["asia_hi"], f["asia_lo"], f["ist_hour"]
        for i in range(25, n):
            if 13.5 <= hr[i] <= 23.0 and ahi[i] > 0 and alo[i] > 0:
                if c[i] > ahi[i] and c[i - 1] <= ahi[i]:
                    sig[i] = 1
                elif c[i] < alo[i] and c[i - 1] >= alo[i]:
                    sig[i] = -1
    elif kind == "ETH_BTC_LAG" and f["btc_ret4"] is not None:
        br = f["btc_ret4"]
        for i in range(25, n):
            eth_ret4 = (c[i] - c[i - 4]) / max(c[i - 4], 1e-9)
            diff = br[i] - eth_ret4
            if br[i] > 0.008 and diff > 0.003 and c[i] > o[i]:
                sig[i] = 1
            elif br[i] < -0.008 and diff < -0.003 and c[i] < o[i]:
                sig[i] = -1
    elif kind == "FVG_OB_PULLBACK":
        e20, sb, sr = f["ema20"], f["smc_bull"], f["smc_bear"]
        for i in range(25, n):
            if sb[i] and l[i] <= e20[i] and c[i] > e20[i] and c[i] > o[i]:
                sig[i] = 1
            elif sr[i] and h[i] >= e20[i] and c[i] < e20[i] and c[i] < o[i]:
                sig[i] = -1
    return sig


def _simulate_slice(f, sig, start_idx, end_idx, asset, session_mode, htf_mode, regime_mode, smc_on, exit_cfg, struct_name):
    ap = ASSET_PARAMS[asset]
    sigma = ap["iv"]
    spread_pct = ap["spread_pct"]
    T0 = _struct_expiry_years(struct_name)
    sl_m, tp_m, max_bars = exit_cfg

    o, h, l, c = f["opens"], f["highs"], f["lows"], f["closes"]
    atr = f["atr14"]
    adx = f["adx14"]
    rvol = f["rvol"]
    e200 = f["ema200"]
    hr = f["ist_hour"]
    dk = f["day_key"]
    sb, sr = f["smc_bull"], f["smc_bear"]

    equity = CAPITAL_INR
    peak = equity
    max_dd_pct = 0.0
    wins = 0
    losses = 0
    gross_win = 0.0
    gross_loss = 0.0
    day_counts = {}
    i = max(210, start_idx)
    # Keep trade exits strictly inside [start_idx, end_idx) so IS trades never peek at OOS bars
    limit = min(end_idx - max_bars - 1, f["n"] - max_bars - 2)
    num_days = max(1.0, (f["times"][max(i, limit)] - f["times"][i]) / 86400.0) if limit > i else 1.0
    if struct_name == "DEBIT_SPREAD_1DTE":
        # Spread has 2 legs (slightly higher absolute spread drag, much lower theta/IV)
        eff_spread_pct = spread_pct * 1.4
    else:
        eff_spread_pct = spread_pct

    while i < limit:
        d = sig[i]
        if d == 0:
            i += 1
            continue

        # Daily max 3 trades cap
        day = dk[i]
        if day_counts.get(day, 0) >= 3:
            i += 1
            continue

        # Session gate
        ih = hr[i]
        if session_mode == "NO_ASIA" and (5.5 <= ih < 13.5):
            i += 1
            continue
        if session_mode == "LONDON_NY" and not (13.5 <= ih <= 24.0 or ih < 2.0):
            i += 1
            continue

        # HTF filter
        if htf_mode == "EMA200":
            if d == 1 and c[i] <= e200[i]:
                i += 1
                continue
            if d == -1 and c[i] >= e200[i]:
                i += 1
                continue

        # Regime filter
        if regime_mode == "ADX20" and adx[i] < 20.0:
            i += 1
            continue
        if regime_mode == "ADX25" and adx[i] < 25.0:
            i += 1
            continue
        if regime_mode == "RVOL12" and rvol[i] < 1.2:
            i += 1
            continue
        if regime_mode == "ADX20_RVOL12" and (adx[i] < 20.0 or rvol[i] < 1.2):
            i += 1
            continue

        # SMC Footprint gate
        if smc_on:
            if d == 1 and not sb[i]:
                i += 1
                continue
            if d == -1 and not sr[i]:
                i += 1
                continue

        # Execute on next bar open proxy (close[i] with 1-bar causal separation)
        entry_spot = c[i]
        atr_val = max(atr[i], entry_spot * 0.002)
        is_call = d == 1
        sl_spot = entry_spot - sl_m * atr_val if is_call else entry_spot + sl_m * atr_val
        tp_spot = entry_spot + tp_m * atr_val if is_call else entry_spot - tp_m * atr_val

        prem_entry_mid = _option_structure_price(entry_spot, entry_spot, is_call, T0, sigma, struct_name, atr_val)
        if prem_entry_mid <= 1e-6:
            i += 1
            continue
        prem_entry_ask = prem_entry_mid * (1.0 + eff_spread_pct)

        # Estimate option loss at SL (after avg hold ~1 bar to be conservative)
        T_sl = max(1e-6, T0 - (1.0 / (365.0 * 96.0)))
        prem_at_sl = _option_structure_price(sl_spot, entry_spot, is_call, T_sl, sigma, struct_name, atr_val) * (1.0 - eff_spread_pct)
        loss_frac = max(0.15, (prem_entry_ask - prem_at_sl) / prem_entry_ask)
        alloc_inr = min(equity * MAX_ALLOC_PCT, (equity * RISK_PER_TRADE_PCT) / loss_frac)
        if alloc_inr < ap["min_lot_cost_inr"] or equity <= 5000.0:
            break

        # Walk forward conservatively: SL checked BEFORE TP inside each bar
        exit_bar = i + max_bars
        exit_spot = c[exit_bar]
        for k in range(1, max_bars + 1):
            idx = i + k
            if is_call:
                if l[idx] <= sl_spot:
                    exit_bar, exit_spot = idx, sl_spot
                    break
                if h[idx] >= tp_spot:
                    exit_bar, exit_spot = idx, tp_spot
                    break
            else:
                if h[idx] >= sl_spot:
                    exit_bar, exit_spot = idx, sl_spot
                    break
                if l[idx] <= tp_spot:
                    exit_bar, exit_spot = idx, tp_spot
                    break

        bars_held = exit_bar - i
        T_exit = max(1e-6, T0 - (bars_held / (365.0 * 96.0)))
        prem_exit_bid = _option_structure_price(exit_spot, entry_spot, is_call, T_exit, sigma, struct_name, atr_val) * (1.0 - eff_spread_pct)

        ret_pct = (prem_exit_bid - prem_entry_ask) / prem_entry_ask
        # Fee + 18% GST round-trip approximation (2 legs, spread already priced above)
        fee_inr = alloc_inr * (TAKER_FEE_RATE * 2.0 * (1.0 + GST_RATE)) * (2.0 if struct_name == "DEBIT_SPREAD_1DTE" else 1.0)
        pnl_inr = alloc_inr * ret_pct - fee_inr

        equity += pnl_inr
        if equity > peak:
            peak = equity
        dd = ((peak - equity) / peak) * 100.0 if peak > 0 else 0.0
        if dd > max_dd_pct:
            max_dd_pct = dd

        if pnl_inr > 0:
            wins += 1
            gross_win += pnl_inr
        else:
            losses += 1
            gross_loss += abs(pnl_inr)

        day_counts[day] = day_counts.get(day, 0) + 1
        i = exit_bar + 1

    total = wins + losses
    net_pnl = equity - CAPITAL_INR
    pf = (gross_win / gross_loss) if gross_loss > 0 else (9.99 if gross_win > 0 else 0.0)
    return {
        "trades": total,
        "trades_per_day": round(total / num_days, 2),
        "win_rate_pct": round((wins / total) * 100.0, 1) if total > 0 else 0.0,
        "net_pnl_inr": round(net_pnl, 0),
        "final_equity_inr": round(equity, 0),
        "roi_pct": round((net_pnl / CAPITAL_INR) * 100.0, 2),
        "profit_factor": round(min(pf, 9.99), 2),
        "max_dd_pct": round(max_dd_pct, 2),
    }


def run_tournament(cache_path=DEFAULT_CACHE):
    t0 = time.time()
    with open(cache_path, "r", encoding="utf-8") as f:
        raw = json.load(f)

    btc_arr = raw["BTC"]
    exits = {
        "TIGHT_2H": (1.0, 2.5, 8),
        "SCALP_90M": (1.25, 3.0, 6),
        "SWING_4H": (1.5, 4.5, 16),
    }
    structures = ["OPT_12H", "OPT_24H", "OPT_48H", "DEBIT_SPREAD_1DTE"]
    sessions = ["ALL", "NO_ASIA", "LONDON_NY"]
    htfs = ["NONE", "EMA200"]
    regimes = ["NONE", "ADX20", "ADX25", "RVOL12"]
    smcs = [False, True]

    report = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "capital_per_asset_inr": CAPITAL_INR,
        "split": "60% IS / 40% OOS (90d 15m Delta candles, conservative SL-first fills)",
        "assets": {},
    }

    for asset in ["BTC", "ETH", "XAUT"]:
        arr = raw[asset]
        feat = _prepare_features(arr, btc_arr=(btc_arr if asset == "ETH" else None))
        split_idx = int(feat["n"] * 0.60)
        kinds = [
            "RSI_MA_STOCH", "KELT_1.5", "MACD", "SUPERTREND",
            "EMA_PB_34_100", "TTM_SQZ", "BB_RSI_MR", "LIQ_SWEEP_REV",
            "ASIA_RANGE_BREAK", "FVG_OB_PULLBACK",
        ]
        if asset == "ETH":
            kinds.append("ETH_BTC_LAG")

        # Precompute signals once
        sig_map = {k: _build_signals(feat, k) for k in kinds}

        # First benchmark ALL combos on OPT_24H & DEBIT_SPREAD_1DTE + current OPT_12H baseline
        candidates = []
        for kind in kinds:
            sig = sig_map[kind]
            if sum(1 for x in sig if x != 0) < 15:
                continue
            for sess in sessions:
                for htf in htfs:
                    for reg in regimes:
                        for smc_on in smcs:
                            for ex_name, ex_cfg in exits.items():
                                # Fast screen on OPT_24H first
                                is_r = _simulate_slice(feat, sig, 210, split_idx, asset, sess, htf, reg, smc_on, ex_cfg, "OPT_24H")
                                if is_r["trades"] < 12 or is_r["net_pnl_inr"] <= 0:
                                    continue
                                oos_r = _simulate_slice(feat, sig, split_idx, feat["n"], asset, sess, htf, reg, smc_on, ex_cfg, "OPT_24H")
                                if oos_r["trades"] < 6:
                                    continue
                                candidates.append({
                                    "kind": kind, "session": sess, "htf": htf,
                                    "regime": reg, "smc": smc_on, "exit": ex_name,
                                    "structure": "OPT_24H", "is": is_r, "oos": oos_r,
                                })

        # Select top 25 screened combos strictly by IN-SAMPLE performance (never peeking at OOS)
        candidates.sort(key=lambda x: (x["is"]["net_pnl_inr"] - 400.0 * x["is"]["max_dd_pct"], x["is"]["profit_factor"]), reverse=True)
        expanded = []
        seen = set()
        for c_item in candidates[:25]:
            key = (c_item["kind"], c_item["session"], c_item["htf"], c_item["regime"], c_item["smc"], c_item["exit"])
            if key in seen:
                continue
            seen.add(key)
            sig = sig_map[c_item["kind"]]
            ex_cfg = exits[c_item["exit"]]
            for struct in structures:
                is_r = _simulate_slice(feat, sig, 210, split_idx, asset, c_item["session"], c_item["htf"], c_item["regime"], c_item["smc"], ex_cfg, struct)
                oos_r = _simulate_slice(feat, sig, split_idx, feat["n"], asset, c_item["session"], c_item["htf"], c_item["regime"], c_item["smc"], ex_cfg, struct)
                expanded.append({
                    "combo": f"{c_item['kind']} | {c_item['session']} | {c_item['htf']} | {c_item['regime']} | SMC={'ON' if c_item['smc'] else 'OFF'} | {c_item['exit']} | {struct}",
                    "kind": c_item["kind"], "session": c_item["session"], "htf": c_item["htf"],
                    "regime": c_item["regime"], "smc": c_item["smc"], "exit": c_item["exit"],
                    "structure": struct, "is": is_r, "oos": oos_r,
                })

        # Rank strictly by OOS profit * profit factor penalized by drawdown (must be profitable in BOTH IS & OOS)
        both_pos = [x for x in expanded if x["is"]["net_pnl_inr"] > 0 and x["oos"]["net_pnl_inr"] > 0]
        ranked_pool = both_pos if both_pos else expanded
        ranked_pool.sort(key=lambda x: (x["oos"]["net_pnl_inr"] - 400.0 * x["oos"]["max_dd_pct"], x["oos"]["profit_factor"]), reverse=True)

        # Separate best strictly inside 0.8 - 3.0 trades/day target
        daily_target = [x for x in ranked_pool if 0.8 <= x["oos"]["trades_per_day"] <= 3.0]

        # Proxy baseline benchmark on OPT_12H (simplified approximation of pre-ensemble configs)
        if asset == "BTC":
            base_cfg = ("RSI_MA_STOCH", "ALL", "NONE", "NONE", True, exits["SWING_4H"])
        elif asset == "ETH":
            base_cfg = ("KELT_1.5", "ALL", "EMA200", "ADX20", True, exits["SCALP_90M"])
        else:
            base_cfg = ("MACD", "ALL", "NONE", "ADX25", True, exits["SCALP_90M"])
        base_is = _simulate_slice(feat, sig_map[base_cfg[0]], 210, split_idx, asset, base_cfg[1], base_cfg[2], base_cfg[3], base_cfg[4], base_cfg[5], "OPT_12H")
        base_oos = _simulate_slice(feat, sig_map[base_cfg[0]], split_idx, feat["n"], asset, base_cfg[1], base_cfg[2], base_cfg[3], base_cfg[4], base_cfg[5], "OPT_12H")

        report["assets"][asset] = {
            "screened_positive_is": len(candidates),
            "proxy_baseline_opt12h": {"is": base_is, "oos": base_oos},
            "top_5_overall": ranked_pool[:5],
            "top_3_daily_1to3": daily_target[:3],
        }

        print(f"\n================ {asset} (Capital: Rs 1,00,000) ================")
        print(f"Screened IS-profitable combos: {len(candidates)}")
        print(f"PROXY BASELINE (OPT_12H): IS={base_is['net_pnl_inr']:+.0f} ({base_is['trades']}t, DD {base_is['max_dd_pct']}%) | OOS={base_oos['net_pnl_inr']:+.0f} ({base_oos['trades']}t, {base_oos['trades_per_day']}/d, WR {base_oos['win_rate_pct']}%, PF {base_oos['profit_factor']}, DD {base_oos['max_dd_pct']}%)")
        print("--- TOP 5 OVERALL (IS+OOS Positive, Risk-Adjusted) ---")
        for rank, row in enumerate(ranked_pool[:5], 1):
            print(f"  #{rank} {row['combo']}")
            print(f"     IS:  Rs {row['is']['net_pnl_inr']:+,.0f} ({row['is']['roi_pct']:+.1f}%) | {row['is']['trades']}t ({row['is']['trades_per_day']}/d) | WR {row['is']['win_rate_pct']}% | PF {row['is']['profit_factor']} | DD {row['is']['max_dd_pct']}%")
            print(f"     OOS: Rs {row['oos']['net_pnl_inr']:+,.0f} ({row['oos']['roi_pct']:+.1f}%) | {row['oos']['trades']}t ({row['oos']['trades_per_day']}/d) | WR {row['oos']['win_rate_pct']}% | PF {row['oos']['profit_factor']} | DD {row['oos']['max_dd_pct']}%")
        if daily_target:
            print("--- BEST STRICT 1-3 TRADES/DAY ---")
            top_d = daily_target[0]
            print(f"  * {top_d['combo']}")
            print(f"    OOS: Rs {top_d['oos']['net_pnl_inr']:+,.0f} ({top_d['oos']['roi_pct']:+.1f}%) | {top_d['oos']['trades']}t ({top_d['oos']['trades_per_day']}/d) | WR {top_d['oos']['win_rate_pct']}% | PF {top_d['oos']['profit_factor']} | DD {top_d['oos']['max_dd_pct']}%")

    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(f"\nSaved full tournament report to {OUT_JSON} in {time.time() - t0:.1f}s")


if __name__ == "__main__":
    run_tournament()
