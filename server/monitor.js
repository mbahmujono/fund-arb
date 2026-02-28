import { createHmac } from 'node:crypto';
import db from './db.js';

const BYBIT_URL = 'https://api.bybit.com';
const BINANCE_URL = 'https://fapi.binance.com';

// ── SSE clients ────────────────────────────────────────────────────────────
export const sseClients = new Set();

function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
        try { res.write(msg); } catch { sseClients.delete(res); }
    }
}

function log(msg, type = 'info') {
    console.log(`[monitor] ${msg}`);
    broadcast('log', { msg, type, time: new Date().toLocaleTimeString('en-GB') });
}

function emitAlert(data) {
    console.log(`[monitor] ALERT: ${data.type} on ${data.pair}`);
    broadcast('alert', { ...data, time: new Date().toLocaleTimeString('en-GB') });
}

// ── State ──────────────────────────────────────────────────────────────────
let monitorInterval = null;

export let config = {
    deltaThreshold: 0.02,
    maxDeltaUSD: 50,
    takeProfitPct: null,
    stopLossPct: null,
    checkIntervalMs: 30000,
};

const binanceFundingIntervals = {};

// ── Signing ────────────────────────────────────────────────────────────────
function sign(secret, payload) {
    return createHmac('sha256', secret).update(payload).digest('hex');
}

// ── Exchange calls (direct — no proxy needed on backend) ───────────────────
async function getBybitPositions(key, secret) {
    const ts = Date.now().toString();
    const rw = '5000';
    const qs = 'category=linear&settleCoin=USDT';
    const sig = sign(secret, ts + key + rw + qs);
    const r = await fetch(`${BYBIT_URL}/v5/position/list?${qs}`, {
        headers: { 'X-BAPI-API-KEY': key, 'X-BAPI-TIMESTAMP': ts, 'X-BAPI-RECV-WINDOW': rw, 'X-BAPI-SIGN': sig },
    }).then(r => r.json());
    if (r.retCode !== 0) throw new Error(`Bybit: ${r.retMsg}`);
    return r.result.list.filter(p => parseFloat(p.size) > 0);
}

async function getBinancePositions(key, secret) {
    const ts = Date.now();
    const qs = `timestamp=${ts}&recvWindow=10000`;
    const sig = sign(secret, qs);
    const r = await fetch(`${BINANCE_URL}/fapi/v2/positionRisk?${qs}&signature=${sig}`, {
        headers: { 'X-MBX-APIKEY': key },
    }).then(r => r.json());
    return r.filter(p => parseFloat(p.positionAmt) !== 0);
}

async function loadBinanceFundingIntervals() {
    try {
        const data = await fetch(`${BINANCE_URL}/fapi/v1/fundingInfo`).then(r => r.json());
        for (const f of data) binanceFundingIntervals[f.symbol] = parseInt(f.fundingIntervalHours || 8);
        console.log(`[monitor] Loaded funding intervals for ${Object.keys(binanceFundingIntervals).length} Binance symbols`);
    } catch (e) {
        console.warn('[monitor] Could not load Binance funding intervals:', e.message);
    }
}

// ── Checks ─────────────────────────────────────────────────────────────────
function checkDelta(pos, bbAll, bnAll) {
    const bb = bbAll.find(p => p.symbol === pos.symbol);
    const bn = bnAll.find(p => p.symbol === pos.symbol);
    if (!bb || !bn) return;

    const bbSize = parseFloat(bb.size);
    const bnSize = Math.abs(parseFloat(bn.positionAmt));
    const diff = Math.abs(bbSize - bnSize);
    const deltaPct = (diff / ((bbSize + bnSize) / 2)) * 100;
    const deltaUSD = diff * parseFloat(bb.markPrice);

    if (deltaPct > config.deltaThreshold * 100 || deltaUSD > config.maxDeltaUSD) {
        log(`⚠ DELTA DRIFT on ${pos.pair}: BB ${bbSize} vs BN ${bnSize} (${deltaPct.toFixed(2)}% / $${deltaUSD.toFixed(2)})`, 'warn');
        emitAlert({ type: 'delta_drift', symbol: pos.symbol, pair: pos.pair, deltaPct, deltaUSD, bybitSize: bbSize, binanceSize: bnSize });
    }
}

function checkPnL(pos, bbAll, bnAll) {
    const bb = bbAll.find(p => p.symbol === pos.symbol && p.side === (pos.bybit_side === 'LONG' ? 'Buy' : 'Sell'));
    const bn = bnAll.find(p => p.symbol === pos.symbol);
    const bbPnl = bb ? parseFloat(bb.unrealisedPnl) : 0;
    const bnPnl = bn ? parseFloat(bn.unRealizedProfit) : 0;
    const fundRow = db.prepare('SELECT SUM(amount) as s FROM funding_history WHERE arb_id = ?').get(pos.arb_id);
    const netPnl = bbPnl + bnPnl + (fundRow?.s || 0);
    const netPnlPct = (netPnl / (pos.notional || 1)) * 100;

    if (config.takeProfitPct !== null && netPnlPct >= config.takeProfitPct) {
        log(`🎯 TAKE PROFIT on ${pos.pair}: ${netPnlPct.toFixed(3)}% (threshold: ${config.takeProfitPct}%)`, 'success');
        emitAlert({ type: 'take_profit', symbol: pos.symbol, pair: pos.pair, netPnl, netPnlPct, action: 'close' });
    }
    if (config.stopLossPct !== null && netPnlPct <= config.stopLossPct) {
        log(`🛑 STOP LOSS on ${pos.pair}: ${netPnlPct.toFixed(3)}% (threshold: ${config.stopLossPct}%)`, 'error');
        emitAlert({ type: 'stop_loss', symbol: pos.symbol, pair: pos.pair, netPnl, netPnlPct, action: 'close' });
    }
}

async function checkFunding(pos) {
    const [tkr, prem] = await Promise.all([
        fetch(`${BYBIT_URL}/v5/market/tickers?category=linear&symbol=${pos.symbol}`).then(r => r.json()),
        fetch(`${BINANCE_URL}/fapi/v1/premiumIndex?symbol=${pos.symbol}`).then(r => r.json()),
    ]);
    const bbRate = parseFloat(tkr.result.list[0]?.fundingRate || 0) * 100;
    const bnRate = parseFloat(prem?.lastFundingRate || 0) * 100;
    const bbSide = pos.bybit_side;
    const bnSide = pos.binance_side;

    const bbPaying = (bbSide === 'LONG' && bbRate > 0) || (bbSide === 'SHORT' && bbRate < 0);
    const bnPaying = (bnSide === 'LONG' && bnRate > 0) || (bnSide === 'SHORT' && bnRate < 0);

    if (bbPaying && bnPaying) {
        log(`🔴 FUNDING ADVERSE on ${pos.pair}: paying both sides (BB ${bbRate.toFixed(4)}% / BN ${bnRate.toFixed(4)}%)`, 'error');
        emitAlert({ type: 'funding_adverse', symbol: pos.symbol, pair: pos.pair, bybitRate: bbRate, binanceRate: bnRate, bybitSide: bbSide, binanceSide: bnSide, action: 'review' });
    }

    const bbIntervalH = parseInt(tkr.result.list[0]?.fundingIntervalHour) || 8;
    const bnIntervalH = binanceFundingIntervals[pos.symbol] || 8;
    const bbHourly = bbRate / bbIntervalH;
    const bnHourly = bnRate / bnIntervalH;
    const ourDir = bbSide === 'SHORT' ? 'short_bb' : 'long_bb';
    const optDir = bbHourly > bnHourly ? 'short_bb' : 'long_bb';

    if (ourDir !== optDir && Math.abs(bbHourly - bnHourly) > 0.001) {
        log(`⚠ SPREAD FLIPPED on ${pos.pair}: optimal is now ${optDir === 'short_bb' ? 'Short BB → Long BN' : 'Short BN → Long BB'}`, 'warn');
        emitAlert({ type: 'spread_flip', symbol: pos.symbol, pair: pos.pair, currentSpread: Math.abs(bbHourly - bnHourly), ourDirection: ourDir, optimalDirection: optDir, action: 'review' });
    }
}

// ── Monitor cycle ──────────────────────────────────────────────────────────
async function runCycle() {
    const key    = process.env.VITE_BYBIT_API_KEY;
    const secret = process.env.VITE_BYBIT_API_SECRET;
    const bnKey  = process.env.VITE_BINANCE_API_KEY;
    const bnSec  = process.env.VITE_BINANCE_API_SECRET;
    if (!key || !bnKey) { log('API keys not set in environment', 'warn'); return; }

    const openPos = db.prepare("SELECT * FROM positions WHERE status = 'open'").all();
    if (openPos.length === 0) return;

    const [bbAll, bnAll] = await Promise.all([getBybitPositions(key, secret), getBinancePositions(bnKey, bnSec)]);

    for (const pos of openPos) {
        checkDelta(pos, bbAll, bnAll);
        checkPnL(pos, bbAll, bnAll);
        await checkFunding(pos);
    }
}

// ── Public API ─────────────────────────────────────────────────────────────
export function startMonitor(cfg = {}) {
    Object.assign(config, cfg);
    if (monitorInterval) clearInterval(monitorInterval);
    loadBinanceFundingIntervals();
    log('Monitor started — checking every ' + (config.checkIntervalMs / 1000) + 's', 'info');
    broadcast('status', { active: true, config });
    monitorInterval = setInterval(async () => {
        try { await runCycle(); } catch (e) { log(`Cycle error: ${e.message}`, 'error'); }
    }, config.checkIntervalMs);
    runCycle(); // immediate first run
}

export function stopMonitor() {
    if (monitorInterval) {
        clearInterval(monitorInterval);
        monitorInterval = null;
        log('Monitor stopped', 'info');
        broadcast('status', { active: false, config });
    }
}

export function updateConfig(cfg) {
    const intervalChanged = cfg.checkIntervalMs && cfg.checkIntervalMs !== config.checkIntervalMs;
    Object.assign(config, cfg);
    if (monitorInterval && intervalChanged) {
        clearInterval(monitorInterval);
        monitorInterval = setInterval(async () => {
            try { await runCycle(); } catch (e) { log(`Cycle error: ${e.message}`, 'error'); }
        }, config.checkIntervalMs);
    }
    broadcast('status', { active: !!monitorInterval, config });
}

export function isActive() { return !!monitorInterval; }
