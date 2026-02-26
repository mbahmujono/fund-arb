import url from 'url';
import axios from 'axios';
import { BYBIT_BASE, BINANCE_BASE } from '$lib/config.js';

// Helper for PUBLIC requests (No API Key needed, but Proxy is supported)
function getPublicConfig() {
    const config = {};

    // If FIXIE_URL exists, add the proxy settings
    if (process.env.FIXIE_URL) {
        const fixieUrl = url.parse(process.env.FIXIE_URL);
        const fixieAuth = fixieUrl.auth ? fixieUrl.auth.split(':') : ['', ''];

        config.proxy = {
            protocol: 'http',
            host: fixieUrl.hostname,
            port: fixieUrl.port,
            auth: { username: fixieAuth[0], password: fixieAuth[1] }
        };
    }
    return config;
}

// Cache instrument precision rules
export const instrumentInfo = {};

// Cache Binance funding intervals
const binanceFundingIntervals = {};

export async function fetchInstrumentInfo() {
    const config = getPublicConfig();

    try {
        // FIX: Pass 'config' inside each axios.get call
        const [bybitRes, binanceRes, binanceFundingInfo] = await Promise.all([
            axios.get(`${BYBIT_BASE}/v5/market/instruments-info`, { params: { category: 'linear' }, ...config }),
            axios.get(`${BINANCE_BASE}/fapi/v1/exchangeInfo`, config),
            axios.get(`${BINANCE_BASE}/fapi/v1/fundingInfo`, config),
        ]);

        for (const i of bybitRes.data.result.list) {
            if (!instrumentInfo[i.symbol]) instrumentInfo[i.symbol] = {};
            instrumentInfo[i.symbol].bybitQtyStep = parseFloat(i.lotSizeFilter.qtyStep);
            instrumentInfo[i.symbol].bybitMinQty = parseFloat(i.lotSizeFilter.minOrderQty);
            instrumentInfo[i.symbol].bybitIntervalMin = parseInt(i.fundingInterval || 480);
        }

        for (const i of binanceRes.data.symbols) {
            if (!instrumentInfo[i.symbol]) instrumentInfo[i.symbol] = {};
            const lotSize = i.filters.find(f => f.filterType === 'LOT_SIZE');
            if (lotSize) {
                instrumentInfo[i.symbol].binanceQtyStep = parseFloat(lotSize.stepSize);
                instrumentInfo[i.symbol].binanceMinQty = parseFloat(lotSize.minQty);
            }
        }

        // Cache Binance funding intervals from fundingInfo endpoint
        for (const f of binanceFundingInfo.data) {
            binanceFundingIntervals[f.symbol] = parseInt(f.fundingIntervalHours || 8);
        }
    } catch (err) {
        console.error('Failed to fetch instrument info:', err);
    }
}

export function getQtyPrecision(symbol) {
    const info = instrumentInfo[symbol];
    if (!info) return { step: 1, min: 1, decimals: 0 };

    const step = Math.max(info.bybitQtyStep || 1, info.binanceQtyStep || 1);
    const min = Math.max(info.bybitMinQty || 1, info.binanceMinQty || 1);
    const decimals = step < 1 ? Math.ceil(-Math.log10(step)) : 0;

    return { step, min, decimals };
}

export function roundQty(qty, symbol) {
    const { step, min, decimals } = getQtyPrecision(symbol);
    const rounded = Math.floor(qty / step) * step;
    const fixed = parseFloat(rounded.toFixed(decimals));
    return Math.max(fixed, min);
}

export async function fetchFundingRates() {
    const config = getPublicConfig();

    try {
        // FIX: Pass 'config' inside each axios.get call
        const [bybitRes, binanceRes] = await Promise.all([
            axios.get(`${BYBIT_BASE}/v5/market/tickers`, { params: { category: 'linear' }, ...config }),
            axios.get(`${BINANCE_BASE}/fapi/v1/premiumIndex`, config),
        ]);

        const bybitMap = {};
        for (const t of bybitRes.data.result.list) {
            if (t.symbol.endsWith('USDT')) {
                const info = instrumentInfo[t.symbol];
                bybitMap[t.symbol] = {
                    rate: parseFloat(t.fundingRate) * 100,
                    price: parseFloat(t.lastPrice),
                    volume: parseFloat(t.turnover24h) / 1e6,
                    intervalMin: info?.bybitIntervalMin || 480,
                };
            }
        }

        const binanceMap = {};
        for (const t of binanceRes.data) {
            if (t.symbol.endsWith('USDT')) {
                // Use cached fundingInfo interval, fallback to 8h
                const intervalH = binanceFundingIntervals[t.symbol] || 8;

                binanceMap[t.symbol] = {
                    rate: parseFloat(t.lastFundingRate) * 100,
                    intervalH,
                };
            }
        }

        const matched = [];
        for (const [symbol, bybit] of Object.entries(bybitMap)) {
            if (binanceMap[symbol]) {
                const pair = symbol.replace('USDT', '/USDT');
                const bybitIntervalH = bybit.intervalMin / 60;
                const binanceIntervalH = binanceMap[symbol].intervalH;
                const bybitHourly = bybit.rate / bybitIntervalH;
                const binanceHourly = binanceMap[symbol].rate / binanceIntervalH;

                matched.push({
                    symbol,
                    pair,
                    sym: symbol.charAt(0),
                    bybitRate: bybit.rate,
                    binanceRate: binanceMap[symbol].rate,
                    bybitIntervalH,
                    binanceIntervalH,
                    bybitHourly,
                    binanceHourly,
                    price: bybit.price,
                    volume: Math.round(bybit.volume),
                });
            }
        }

        return matched;
    } catch (err) {
        console.error('Failed to fetch funding rates:', err);
        return [];
    }
}