import axios from 'axios';
import { BINANCE_BASE } from '$lib/config.js';

let timeOffset = 0;

async function syncTime() {
    const res = await axios.get(`${BINANCE_BASE}/fapi/v1/time`);
    timeOffset = res.data.serverTime - Date.now();
}

syncTime().catch(() => {});

function now() {
    return Date.now() + timeOffset;
}

async function createSignature(secret, params) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(params));
    return Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

export async function placeBinanceOrder({ apiKey, apiSecret, symbol, side, qty, leverage }) {
    // Set leverage first
    try {
        const levParams = `symbol=${symbol}&leverage=${leverage}&timestamp=${now()}`;
        const levSig = await createSignature(apiSecret, levParams);
        await axios.post(`${BINANCE_BASE}/fapi/v1/leverage?${levParams}&signature=${levSig}`, null, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
    } catch (e) {
        console.warn('Binance leverage warning:', e.response?.data?.msg || e.message);
    }

    // Place order
    const timestamp = now();
    const params = `symbol=${symbol}&side=${side}&type=MARKET&quantity=${qty}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.post(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, null, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        const code = e.response?.data?.code || '';
        throw new Error(`Binance [${code}]: ${msg}`);
    }
}

export async function getBinanceBalance(apiKey, apiSecret) {
    const timestamp = now();
    const params = `timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    const res = await axios.get(`${BINANCE_BASE}/fapi/v2/balance?${params}&signature=${signature}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    });

    return res.data;
}

export async function getBinancePositions(apiKey, apiSecret) {
    const timestamp = now();
    const params = `timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.get(`${BINANCE_BASE}/fapi/v2/positionRisk?${params}&signature=${signature}`, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
        return res.data.filter(p => parseFloat(p.positionAmt) !== 0);
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
}

export async function getBinanceIncomeHistory(apiKey, apiSecret, symbol, incomeType = 'FUNDING_FEE', limit = 50) {
    const timestamp = now();
    const params = `symbol=${symbol}&incomeType=${incomeType}&limit=${limit}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.get(`${BINANCE_BASE}/fapi/v1/income?${params}&signature=${signature}`, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
}

export async function getBinanceAllIncome(apiKey, apiSecret, incomeType, limit = 1000) {
    const timestamp = now();
    const params = `incomeType=${incomeType}&limit=${limit}&recvWindow=10000&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);
    const res = await axios.get(`${BINANCE_BASE}/fapi/v1/income?${params}&signature=${signature}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    return res.data;
}

export async function closeBinancePosition({ apiKey, apiSecret, symbol, side, qty }) {
    const timestamp = now();
    const params = `symbol=${symbol}&side=${side}&type=MARKET&quantity=${qty}&reduceOnly=true&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.post(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, null, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        const code = e.response?.data?.code || '';
        throw new Error(`Binance [${code}]: ${msg}`);
    }
}

export async function placeBinanceLimitOrder({ apiKey, apiSecret, symbol, side, qty, price }) {
    const timestamp = now();
    const params = `symbol=${symbol}&side=${side}&type=LIMIT&quantity=${qty}&price=${price}&timeInForce=GTX&reduceOnly=true&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.post(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, null, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        const code = e.response?.data?.code || '';
        throw new Error(`Binance [${code}]: ${msg}`);
    }
}

export async function cancelBinanceOrder({ apiKey, apiSecret, symbol, orderId }) {
    const timestamp = now();
    const params = `symbol=${symbol}&orderId=${orderId}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.delete(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
}

export async function getBinanceOrderStatus({ apiKey, apiSecret, symbol, orderId }) {
    const timestamp = now();
    const params = `symbol=${symbol}&orderId=${orderId}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.get(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, {
            headers: { 'X-MBX-APIKEY': apiKey },
        });
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
}