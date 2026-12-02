import { writable, derived } from 'svelte/store';

export const sseConnected = writable(false);
export const sseError = writable(null);

// Funding rate data from both exchanges
export const fundingData = writable([]);

// Selected pair, by SYMBOL. An index points at a different coin after the list
// re-sorts (every SSE tick) or when a table filter is on.
export const selectedSymbol = writable(null);

// Trade direction on Bybit side
export const direction = writable('short');

// Trade inputs
export const tradeInputs = writable({
    size: 10000,
    leverage: 1,
    slippage: 0.05,
});

// Execution log entries
export const logs = writable([
    { time: '--:--:--', msg: 'System initialized. Awaiting manual trigger.', type: 'info' }
]);

// API keys (in-memory only)
export const apiKeys = writable({
    bybitKey: import.meta.env.VITE_BYBIT_API_KEY || '',
    bybitSecret: import.meta.env.VITE_BYBIT_API_SECRET || '',
    binanceKey: import.meta.env.VITE_BINANCE_API_KEY || '',
    binanceSecret: import.meta.env.VITE_BINANCE_API_SECRET || '',
});

// Derived: sorted opportunities with computed fields
export const opportunities = derived(fundingData, ($data) => {
    return $data
        .map((item) => ({
            ...item,
            spread: Math.abs(item.bybitRate - item.binanceRate),
            hourlySpread: Math.abs(item.bybitHourly - item.binanceHourly),
            apr: Math.abs(item.bybitHourly - item.binanceHourly) * 24 * 365,
            direction: item.bybitHourly > item.binanceHourly
                ? { bybit: 'SHORT', binance: 'LONG', label: 'Short BB → Long BN' }
                : { bybit: 'LONG', binance: 'SHORT', label: 'Short BN → Long BB' },
        }))
        .sort((a, b) => b.hourlySpread - a.hourlySpread);
});

// Derived: selected opportunity
export const selectedPair = derived(
    [opportunities, selectedSymbol],
    ([$opps, $sym]) => ($sym !== null ? $opps.find(o => o.symbol === $sym) || null : null)
);

// Helper to add log entry
export function addLog(msg, type = 'info') {
    const time = new Date().toTimeString().slice(0, 8);
    logs.update((l) => [{ time, msg, type }, ...l]);
}

// Open positions (merged view)
export const positions = writable([]);

// Position loading state
export const positionsLoading = writable(false);

// Account balances
export const balances = writable({
    bybitBalance: 0,
    binanceBalance: 0,
    totalBalance: 0,
});

// Track when positions were opened (symbol -> timestamp)
// Load from localStorage if available
const savedOpenTimes = typeof window !== 'undefined'
    ? JSON.parse(localStorage.getItem('positionOpenTimes') || '{}')
    : {};

export const positionOpenTimes = writable(savedOpenTimes);

// Auto-save to localStorage
if (typeof window !== 'undefined') {
    positionOpenTimes.subscribe(v => {
        localStorage.setItem('positionOpenTimes', JSON.stringify(v));
    });
}
// Fee rates (taker fees for market orders, non-VIP)
// Update these if you have VIP tiers
export const feeConfig = writable({
    bybitTaker: 0.00055,   // 0.055%
    bybitMaker: 0.00020,   // 0.020%
    binanceTaker: 0.00050, // 0.050%
    binanceMaker: 0.00020, // 0.020%
});

// Close strategy settings
export const closeSettings = writable({
    limitTimeout: 30, // seconds before fallback to market
    limitOffset: 0.01, // % offset from mark price for limit order
});

// Monitor state
export const monitorActive = writable(false);

// Monitor alerts (unread)
export const monitorAlerts = writable([]);

// Monitor config
export const monitorConfig = writable({
    deltaThreshold: 0.02,
    maxDeltaUSD: 50,
    takeProfitPct: null,
    stopLossPct: null,
    checkIntervalMs: 10000,
});

// Helper to add alert
export function addAlert(alert) {
    monitorAlerts.update(a => [{ ...alert, id: Date.now(), time: new Date().toTimeString().slice(0, 8), read: false }, ...a]);
}