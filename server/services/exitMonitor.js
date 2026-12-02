/**
 * Server-side exit monitor.
 *
 * Runs after every exchange fetch cycle (every 10s), on the server, whether or not a
 * browser tab is open. For each hedged position it works out how much funding the
 * position earns per hour right now. When that turns against you by more than a
 * buffer, and stays that way for a confirmation window, it closes the position with
 * smartClose. Failed closes are retried; a half-closed position is finished off.
 */
import db from '../db.js';
import { getApiKeys, getRates, onCycle, patchState } from './exchange.js';
import { smartClose } from './executor.js';
import { signedHourlyEdge } from './preflight.js';

export const DEFAULT_EXIT_CONFIG = {
    // Close automatically. false = only report what it would do.
    enabled: true,
    // Close when the position PAYS more than this per hour (in %/h, same unit as the
    // dashboard's hourly spread). 0.002%/h ≈ 17.5% APR against you. A buffer stops
    // churning when the spread hovers around zero.
    flipBufferPctPerHour: 0.002,
    // ...and has stayed against you for this long (predicted rates are noisy).
    confirmMinutes: 15,
    // Optional: close on total PnL incl. funding, in % of notional. null = off.
    takeProfitPct: null,
    stopLossPct: null,
    // 'all_hedged' = every symbol held on both exchanges with opposite sides.
    // 'bot_only'   = only symbols with an open position in this bot's database.
    scope: 'all_hedged',
    // Retry a failed close this many times, waiting retryMinutes between tries.
    maxCloseAttempts: 5,
    retryMinutes: 1,
};

const SETTINGS_KEY = 'exit_config';
let config = { ...DEFAULT_EXIT_CONFIG };
let unsubscribe = null;

// Per-symbol tracking: { adverseSince, closing, exiting, attempts, nextRetryAt, lastDecision }
const track = new Map();
const events = [];
const MAX_EVENTS = 50;

// Injected for tests.
let closeFn = smartClose;
let nowFn = () => Date.now();
export function _setCloseFn(fn) { closeFn = fn || smartClose; }
export function _setNow(fn) { nowFn = fn || (() => Date.now()); }
export function _reset() { track.clear(); events.length = 0; config = { ...DEFAULT_EXIT_CONFIG }; }

function record(type, symbol, msg) {
    const e = { time: new Date(nowFn()).toISOString(), type, symbol, msg };
    events.unshift(e);
    if (events.length > MAX_EVENTS) events.pop();
    console.log(`[exit-monitor] ${symbol ? symbol + ': ' : ''}${msg}`);
}

// ── Config ────────────────────────────────────────────────────────────────

export function getExitConfig() { return { ...config }; }

export function sanitizeExitConfig(input = {}) {
    const out = {};
    const numOrNull = (v) => (v === null || v === '' ? null : Number(v));
    if ('enabled' in input) out.enabled = Boolean(input.enabled);
    if ('flipBufferPctPerHour' in input) out.flipBufferPctPerHour = Math.max(0, Number(input.flipBufferPctPerHour) || 0);
    if ('confirmMinutes' in input) out.confirmMinutes = Math.max(0, Number(input.confirmMinutes) || 0);
    if ('takeProfitPct' in input) out.takeProfitPct = numOrNull(input.takeProfitPct);
    if ('stopLossPct' in input) {
        const v = numOrNull(input.stopLossPct);
        out.stopLossPct = v === null ? null : -Math.abs(v); // always a loss threshold
    }
    if ('scope' in input && ['all_hedged', 'bot_only'].includes(input.scope)) out.scope = input.scope;
    if ('maxCloseAttempts' in input) out.maxCloseAttempts = Math.max(1, Math.floor(Number(input.maxCloseAttempts) || 1));
    if ('retryMinutes' in input) out.retryMinutes = Math.max(0, Number(input.retryMinutes) || 0);
    for (const [k, v] of Object.entries(out)) if (typeof v === 'number' && !Number.isFinite(v)) delete out[k];
    return out;
}

export function setExitConfig(input) {
    config = { ...config, ...sanitizeExitConfig(input) };
    try {
        db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SETTINGS_KEY, JSON.stringify(config));
    } catch (err) {
        console.warn('[exit-monitor] could not save config:', err.message);
    }
    publish();
    return getExitConfig();
}

function loadConfig() {
    try {
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY);
        if (row) config = { ...DEFAULT_EXIT_CONFIG, ...sanitizeExitConfig(JSON.parse(row.value)) };
    } catch (err) {
        console.warn('[exit-monitor] could not load config, using defaults:', err.message);
    }
}

// ── Decision (pure) ───────────────────────────────────────────────────────

/**
 * Decide what to do with one position.
 * pos: merged position from the exchange service. rates: getRates(symbol).
 * prev: previous tracking entry for the symbol. Returns
 * { action: 'hold'|'watch'|'close'|'alert', reason, edge, adverseSince }
 */
export function evaluatePosition(pos, rates, prev, cfg, now) {
    const adverseSincePrev = prev?.adverseSince ?? null;

    if (!pos.bybit || !pos.binance) {
        return { action: 'alert', reason: 'one_leg', edge: null, adverseSince: adverseSincePrev };
    }
    if (pos.bybit.side === pos.binance.side) {
        return { action: 'alert', reason: 'same_side', edge: null, adverseSince: null };
    }

    // PnL exits (include funding already received)
    const notional = pos.notional || 1;
    const netPnlPct = ((pos.combinedPnl || 0) + (pos.totalFunding || 0)) / notional * 100;
    if (cfg.takeProfitPct !== null && cfg.takeProfitPct !== undefined && netPnlPct >= cfg.takeProfitPct) {
        return { action: 'close', reason: `take_profit ${netPnlPct.toFixed(3)}%`, edge: null, adverseSince: adverseSincePrev };
    }
    if (cfg.stopLossPct !== null && cfg.stopLossPct !== undefined && netPnlPct <= cfg.stopLossPct) {
        return { action: 'close', reason: `stop_loss ${netPnlPct.toFixed(3)}%`, edge: null, adverseSince: adverseSincePrev };
    }

    if (!rates) return { action: 'hold', reason: 'no_rates', edge: null, adverseSince: adverseSincePrev };

    const edge = signedHourlyEdge({
        bybitSide: pos.bybit.side,
        bybitHourly: rates.bybitHourly,
        binanceHourly: rates.binanceHourly,
    });

    if (edge >= -cfg.flipBufferPctPerHour) {
        // Earning, or only slightly negative inside the buffer: keep it, reset the clock.
        return { action: 'hold', reason: edge >= 0 ? 'earning' : 'inside_buffer', edge, adverseSince: null };
    }

    const adverseSince = adverseSincePrev ?? now;
    const adverseMin = (now - adverseSince) / 60000;
    if (adverseMin >= cfg.confirmMinutes) {
        return { action: 'close', reason: `funding_flip ${edge.toFixed(4)}%/h for ${adverseMin.toFixed(0)}m`, edge, adverseSince };
    }
    return { action: 'watch', reason: `adverse ${edge.toFixed(4)}%/h for ${adverseMin.toFixed(1)}m`, edge, adverseSince };
}

// ── Cycle ─────────────────────────────────────────────────────────────────

function botSymbols() {
    try {
        return new Set(db.prepare("SELECT DISTINCT symbol FROM positions WHERE status = 'open'").all().map(r => r.symbol));
    } catch {
        return new Set();
    }
}

/** Run one pass over the current positions. Exported for tests. */
export async function runExitCycle(state) {
    const now = nowFn();
    const positions = state?.positions || [];
    const inScope = config.scope === 'bot_only' ? botSymbols() : null;
    const seen = new Set();

    for (const pos of positions) {
        const sym = pos.symbol;
        const prev = track.get(sym) || {};
        const wasExiting = !!prev.exiting;
        if (inScope && !inScope.has(sym) && !wasExiting) continue;
        seen.add(sym);

        // A close that left one leg open: finish it, whatever the rates say.
        let decision;
        if (wasExiting && (!pos.bybit || !pos.binance)) {
            decision = { action: 'close', reason: 'finish half-closed position', edge: null, adverseSince: prev.adverseSince ?? null };
        } else {
            decision = evaluatePosition(pos, getRates(sym), prev, config, now);
        }

        const entry = { ...prev, adverseSince: decision.adverseSince, lastDecision: decision };
        track.set(sym, entry);

        if (decision.action === 'watch' && prev.lastDecision?.action !== 'watch') {
            record('watch', sym, `funding turned against the position (${decision.reason}); closing after ${config.confirmMinutes}m if it stays`);
        }
        if (decision.action === 'hold' && prev.lastDecision?.action === 'watch') {
            record('recovered', sym, 'funding recovered inside the buffer — keeping the position');
        }
        if (decision.action === 'alert' && prev.lastDecision?.reason !== decision.reason) {
            record('alert', sym, decision.reason === 'one_leg'
                ? 'only one leg is open — position is NOT hedged, check it'
                : 'both legs are on the same side — position is NOT hedged, check it');
        }

        if (decision.action !== 'close') continue;
        if (entry.closing) continue;
        if ((entry.attempts || 0) >= config.maxCloseAttempts) {
            if (!entry.gaveUp) {
                entry.gaveUp = true;
                record('gave_up', sym, `close failed ${entry.attempts} times — MANUAL ACTION NEEDED`);
            }
            continue;
        }
        if (entry.nextRetryAt && now < entry.nextRetryAt) continue;

        if (!config.enabled) {
            if (prev.lastDecision?.action !== 'close') {
                record('would_close', sym, `would close (${decision.reason}) but auto-exit is off`);
            }
            continue;
        }

        const keys = getApiKeys();
        if (!keys) {
            if (prev.lastDecision?.action !== 'close') record('no_keys', sym, 'should close but API keys are not set on the server');
            continue;
        }

        entry.closing = true;
        entry.exiting = true;
        entry.attempts = (entry.attempts || 0) + 1;
        record('closing', sym, `closing (${decision.reason}), attempt ${entry.attempts}/${config.maxCloseAttempts}`);

        // Don't block the fetch cycle while the limit leg waits for a fill.
        Promise.resolve()
            .then(() => closeFn({ keys, pos }))
            .then((res) => {
                const t = track.get(sym) || entry;
                t.closing = false;
                if (res?.success) {
                    record('closed', sym, `closed (${decision.reason})`);
                    track.delete(sym);
                } else {
                    t.nextRetryAt = nowFn() + config.retryMinutes * 60000;
                    record('close_failed', sym, `close failed: ${res?.error || 'unknown'}${res?.nakedLeg ? ` — ${res.nakedLeg} leg still open, will retry` : ''}`);
                }
                publish();
            })
            .catch((err) => {
                const t = track.get(sym) || entry;
                t.closing = false;
                t.nextRetryAt = nowFn() + config.retryMinutes * 60000;
                record('close_failed', sym, `close threw: ${err.message}`);
                publish();
            });
    }

    // Positions that disappeared (closed by hand or by us): forget them.
    for (const sym of [...track.keys()]) {
        if (!seen.has(sym) && !track.get(sym).closing) track.delete(sym);
    }

    publish();
}

export function getExitStatus() {
    return {
        config: getExitConfig(),
        positions: [...track.entries()].map(([symbol, t]) => ({
            symbol,
            action: t.lastDecision?.action,
            reason: t.lastDecision?.reason,
            edgePctPerHour: t.lastDecision?.edge,
            adverseSince: t.adverseSince ? new Date(t.adverseSince).toISOString() : null,
            closing: !!t.closing,
            attempts: t.attempts || 0,
        })),
        events: [...events],
    };
}

function publish() {
    try { patchState({ exitMonitor: getExitStatus() }); } catch { /* not fatal */ }
}

export function startExitMonitor() {
    loadConfig();
    if (unsubscribe) unsubscribe();
    unsubscribe = onCycle(runExitCycle);
    record('started', null, `exit monitor started — auto-close ${config.enabled ? 'ON' : 'OFF'}, buffer ${config.flipBufferPctPerHour}%/h, confirm ${config.confirmMinutes}m`);
    publish();
}

export function stopExitMonitor() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
}
