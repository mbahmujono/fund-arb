import { test, expect, describe, beforeEach } from 'bun:test';
import { makeFetchMock, bybitOk, timeSyncRoutes } from '../../helpers/mocks.js';
import { testKeys } from '../../helpers/setup.js';

import {
    evaluatePosition, runExitCycle, setExitConfig, getExitStatus, sanitizeExitConfig,
    DEFAULT_EXIT_CONFIG, _setCloseFn, _setNow, _reset,
} from '../../../server/services/exitMonitor.js';
import { setApiKeys, clearApiKeys, runFetchCycle } from '../../../server/services/exchange.js';

const MIN = 60000;

// Short Bybit / long Binance: we earn when Bybit's hourly rate is above Binance's.
const pos = (over = {}) => ({
    symbol: 'BTCUSDT', pair: 'BTC/USDT', isDeltaNeutral: true, notional: 1000,
    combinedPnl: 0, totalFunding: 0,
    bybit: { side: 'SHORT', size: 0.02, markPrice: 50000, unrealisedPnl: 0 },
    binance: { side: 'LONG', size: 0.02, markPrice: 50000, unrealisedPnl: 0 },
    ...over,
});
const cfg = { ...DEFAULT_EXIT_CONFIG };

describe('evaluatePosition', () => {
    test('holds while the position earns funding', () => {
        const d = evaluatePosition(pos(), { bybitHourly: 0.01, binanceHourly: 0.001 }, {}, cfg, 0);
        expect(d.action).toBe('hold');
        expect(d.edge).toBeCloseTo(0.009, 6);
    });

    test('holds when slightly negative but inside the buffer (no churn)', () => {
        const d = evaluatePosition(pos(), { bybitHourly: 0.001, binanceHourly: 0.002 }, {}, cfg, 0);
        expect(d.action).toBe('hold');
        expect(d.reason).toBe('inside_buffer');
    });

    test('watches first, then closes after the confirm window', () => {
        const rates = { bybitHourly: -0.01, binanceHourly: 0.002 };
        const first = evaluatePosition(pos(), rates, {}, cfg, 0);
        expect(first.action).toBe('watch');
        const later = evaluatePosition(pos(), rates, { adverseSince: first.adverseSince }, cfg, 15 * MIN);
        expect(later.action).toBe('close');
        expect(later.reason).toContain('funding_flip');
    });

    test('works for the other direction too', () => {
        const p = pos({ bybit: { side: 'LONG', size: 1, markPrice: 1 }, binance: { side: 'SHORT', size: 1, markPrice: 1 } });
        // long Bybit / short Binance earns when Binance is higher; here Bybit is higher → paying
        const d = evaluatePosition(p, { bybitHourly: 0.02, binanceHourly: 0.001 }, { adverseSince: 0 }, cfg, 20 * MIN);
        expect(d.action).toBe('close');
    });

    test('resets the clock when funding recovers', () => {
        const d = evaluatePosition(pos(), { bybitHourly: 0.01, binanceHourly: 0 }, { adverseSince: 0 }, cfg, 10 * MIN);
        expect(d.adverseSince).toBeNull();
    });

    test('take profit / stop loss use PnL plus funding received', () => {
        const c = { ...cfg, takeProfitPct: 0.5, stopLossPct: -1 };
        expect(evaluatePosition(pos({ combinedPnl: 3, totalFunding: 3 }), { bybitHourly: 0.01, binanceHourly: 0 }, {}, c, 0).action).toBe('close');
        expect(evaluatePosition(pos({ combinedPnl: -12 }), { bybitHourly: 0.01, binanceHourly: 0 }, {}, c, 0).reason).toContain('stop_loss');
    });

    test('flags a one-legged position', () => {
        expect(evaluatePosition(pos({ binance: null }), null, {}, cfg, 0).reason).toBe('one_leg');
    });
});

describe('sanitizeExitConfig', () => {
    test('stop loss is always stored as a negative number', () => {
        expect(sanitizeExitConfig({ stopLossPct: 2 }).stopLossPct).toBe(-2);
    });
    test('ignores junk', () => {
        expect(sanitizeExitConfig({ scope: 'everything', confirmMinutes: 'abc' })).toEqual({ confirmMinutes: 0 });
    });
});

// ── Full cycle with rates coming from the exchange service ────────────────

async function loadRates(bybitRate, binanceRate) {
    clearApiKeys();
    global.fetch = makeFetchMock({
        ...timeSyncRoutes,
        '/v5/market/tickers': bybitOk({ list: [{ symbol: 'BTCUSDT', fundingRate: String(bybitRate), lastPrice: '50000', turnover24h: '1', fundingIntervalHour: '8' }] }),
        '/fapi/v1/premiumIndex': [{ symbol: 'BTCUSDT', lastFundingRate: String(binanceRate) }],
        '/fapi/v1/fundingInfo': [{ symbol: 'BTCUSDT', fundingIntervalHours: 8 }],
        '/v5/market/instruments-info': bybitOk({ list: [] }),
        '/fapi/v1/exchangeInfo': { symbols: [] },
    });
    await runFetchCycle();
}

describe('runExitCycle', () => {
    let now;
    let closes;

    beforeEach(() => {
        _reset();
        now = 0;
        closes = [];
        _setNow(() => now);
        _setCloseFn(async ({ pos: p }) => { closes.push(p.symbol); return { success: true }; });
        setApiKeys(testKeys);
    });

    const flush = () => new Promise(r => setTimeout(r, 0));

    test('closes a flipped position after the confirm window, once', async () => {
        await loadRates(-0.0008, 0.0001); // Bybit -0.01%/h vs Binance +0.00125%/h → short BB pays
        setApiKeys(testKeys);
        const state = { positions: [pos()] };

        await runExitCycle(state); await flush();
        expect(closes).toEqual([]);
        expect(getExitStatus().positions[0].action).toBe('watch');

        now = 16 * MIN;
        await runExitCycle(state); await flush();
        expect(closes).toEqual(['BTCUSDT']);
        expect(getExitStatus().events.some(e => e.type === 'closed')).toBe(true);
    });

    test('does nothing when auto-close is off, but says what it would do', async () => {
        await loadRates(-0.0008, 0.0001);
        setApiKeys(testKeys);
        setExitConfig({ enabled: false, confirmMinutes: 0 });
        await runExitCycle({ positions: [pos()] }); await flush();
        expect(closes).toEqual([]);
        expect(getExitStatus().events.some(e => e.type === 'would_close')).toBe(true);
    });

    test('retries a failed close after retryMinutes, then gives up', async () => {
        await loadRates(-0.0008, 0.0001);
        setApiKeys(testKeys);
        setExitConfig({ enabled: true, confirmMinutes: 0, retryMinutes: 1, maxCloseAttempts: 2 });
        _setCloseFn(async () => { closes.push('try'); return { success: false, error: 'timeout' }; });

        await runExitCycle({ positions: [pos()] }); await flush();
        await runExitCycle({ positions: [pos()] }); await flush(); // too soon to retry
        expect(closes.length).toBe(1);

        now = 2 * MIN;
        await runExitCycle({ positions: [pos()] }); await flush();
        expect(closes.length).toBe(2);

        now = 4 * MIN;
        await runExitCycle({ positions: [pos()] }); await flush();
        expect(closes.length).toBe(2);
        expect(getExitStatus().events.some(e => e.type === 'gave_up')).toBe(true);
    });

    test('finishes a half-closed position even if rates recovered', async () => {
        await loadRates(-0.0008, 0.0001);
        setApiKeys(testKeys);
        setExitConfig({ enabled: true, confirmMinutes: 0, retryMinutes: 0 });
        _setCloseFn(async ({ pos: p }) => { closes.push(p.binance ? 'both' : 'bybit-only'); return closes.length === 1 ? { success: false, nakedLeg: 'bybit' } : { success: true }; });

        await runExitCycle({ positions: [pos()] }); await flush();
        await loadRates(0.001, 0); // rates recover
        setApiKeys(testKeys);
        await runExitCycle({ positions: [pos({ binance: null, isDeltaNeutral: false })] }); await flush();
        expect(closes).toEqual(['both', 'bybit-only']);
    });

    test('never closes a position that is earning', async () => {
        await loadRates(0.001, 0.0001);
        setApiKeys(testKeys);
        now = 60 * MIN;
        await runExitCycle({ positions: [pos()] }); await flush();
        expect(closes).toEqual([]);
    });
});
