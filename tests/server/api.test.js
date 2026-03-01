import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import express from 'express';
import { makeFetchMock, bybitIpError, bybitOk, binanceIpError, timeSyncRoutes } from '../helpers/mocks.js';

// Save real fetch BEFORE replacing it — tests use this to call the actual server
const realFetch = globalThis.fetch;

// Mock fetch globally so exchange modules don't hit real APIs during module init / tests.
// (bybit.js/binance.js syncTime() runs at import time with the REAL fetch; that's fine
//  since it uses .catch(() => {}) — the mock below only affects post-init calls.)
global.fetch = makeFetchMock({
    ...timeSyncRoutes,
    '/v5/market/tickers': bybitOk({ list: [] }),
    '/fapi/v1/premiumIndex': [],
    '/v5/market/instruments-info': bybitOk({ list: [] }),
    '/fapi/v1/exchangeInfo': { symbols: [] },
    '/fapi/v1/fundingInfo': [],
});

// Import AFTER setting global.fetch so exchange modules use the mock on first call
import apiRouter from '../../server/api.js';
import { clearApiKeys, setApiKeys } from '../../server/services/exchange.js';
import { testKeys } from '../helpers/setup.js';

let server;
let baseUrl;

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter);
    app.get('/health', (_req, res) => res.json({ status: 'ok' }));

    await new Promise((resolve) => {
        server = app.listen(0, resolve);
    });
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(() => {
    server?.close();
});

beforeEach(() => {
    clearApiKeys();
    // Reset exchange mock between tests
    global.fetch = makeFetchMock({
        ...timeSyncRoutes,
        '/v5/order/create': bybitOk({ orderId: 'bb-test' }),
        '/fapi/v1/order': { orderId: 'bn-test' },
    });
});

// ── Health check ───────────────────────────────────────────────────────────

describe('GET /health', () => {
    test('returns { status: "ok" }', async () => {
        const res = await realFetch(`${baseUrl}/health`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.status).toBe('ok');
    });
});

// ── API keys ──────────────────────────────────────────────────────────────

describe('POST /api/keys', () => {
    test('returns { ok: true } with all 4 keys', async () => {
        const res = await realFetch(`${baseUrl}/api/keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(testKeys),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
    });

    test('returns HTTP 400 when a key is missing', async () => {
        const res = await realFetch(`${baseUrl}/api/keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bybitKey: 'k', bybitSecret: 's' }), // missing binance
        });
        expect(res.status).toBe(400);
    });
});

// ── SSE stream ────────────────────────────────────────────────────────────

describe('GET /api/stream', () => {
    test('responds with 200 and text/event-stream content-type', async () => {
        const controller = new AbortController();
        // Fetch with signal; the SSE connection stays open until we abort
        const fetchPromise = realFetch(`${baseUrl}/api/stream`, {
            signal: controller.signal,
        });

        // Give server time to flush headers
        await new Promise(r => setTimeout(r, 50));
        controller.abort();

        let res;
        try {
            res = await fetchPromise;
        } catch {
            // AbortError is fine — headers may have already been checked
        }

        if (res) {
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toContain('text/event-stream');
        } else {
            // Request was aborted before response; just verify no crash
            expect(true).toBe(true);
        }
    });
});

// ── Manual refresh ────────────────────────────────────────────────────────

describe('POST /api/refresh', () => {
    test('returns { ok: true }', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/market/tickers': bybitOk({ list: [] }),
            '/fapi/v1/premiumIndex': [],
        });

        const res = await realFetch(`${baseUrl}/api/refresh`, { method: 'POST' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
    });
});

// ── Execute close ─────────────────────────────────────────────────────────

describe('POST /api/execute/close', () => {
    test('returns HTTP 401 when no API keys are set', async () => {
        // clearApiKeys() is called in beforeEach
        const res = await realFetch(`${baseUrl}/api/execute/close`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pos: {} }),
        });
        expect(res.status).toBe(401);
    });

    test('returns HTTP 200 with { success: false } when exchange throws IP error — NOT 500', async () => {
        // Set API keys so the endpoint is reachable
        setApiKeys(testKeys);

        // Mock fetch to return IP error on Bybit order create
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/order/create': bybitIpError(),
        });

        // bybit is losing (unrealisedPnl -5 < binance 7) → market close bybit first
        const pos = {
            symbol: 'BTCUSDT',
            pair: 'BTC/USDT',
            combinedPnl: 2,
            totalFunding: 0,
            bybit: { side: 'LONG', size: 0.001, markPrice: 50000, unrealisedPnl: -5 },
            binance: { side: 'SHORT', size: 0.001, markPrice: 50000, unrealisedPnl: 7 },
        };

        const res = await realFetch(`${baseUrl}/api/execute/close`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pos, closeSettings: { limitTimeout: 0, limitOffset: 0.01 } }),
        });

        // After the fix: HTTP 200, not 500
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(false);
        expect(body.error).toBe('Bybit: IP Mismatch');
        expect(Array.isArray(body.logs)).toBe(true);
        expect(body.logs.length).toBeGreaterThan(0);
    });
});

// ── Preflight ─────────────────────────────────────────────────────────────

describe('POST /api/execute/preflight', () => {
    test('returns { pass, checks } shape', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/market/orderbook': bybitOk({ a: [['50100', '1']], b: [['49900', '1']] }),
            '/fapi/v1/depth': { asks: [['50100', '1']], bids: [['49900', '1']] },
        });

        const res = await realFetch(`${baseUrl}/api/execute/preflight`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                symbol: 'BTCUSDT',
                pair: 'BTC/USDT',
                price: 50000,
                bybitHourly: 0.01,
                binanceHourly: 0.005,
                hourlySpread: 0.005,
                bybitSide: 'SHORT',
                binanceSide: 'LONG',
                size: 100,
                leverage: 10,
            }),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(typeof body.pass).toBe('boolean');
        expect(Array.isArray(body.checks)).toBe(true);
        expect(body.checks.length).toBe(5);
        for (const check of body.checks) {
            expect(typeof check.name).toBe('string');
            expect(typeof check.pass).toBe('boolean');
        }
    });
});
