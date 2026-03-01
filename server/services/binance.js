import crypto from 'crypto';

const BINANCE_BASE = 'https://fapi.binance.com';

let timeOffset = 0;

async function syncTime() {
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/time`);
    const data = await res.json();
    timeOffset = data.serverTime - Date.now();
}

syncTime().catch(() => {});

function now() {
    return Date.now() + timeOffset;
}

function sign(secret, params) {
    return crypto.createHmac('sha256', secret).update(params).digest('hex');
}

function signedParams(apiSecret, params) {
    const signature = sign(apiSecret, params);
    return `${params}&signature=${signature}`;
}

export async function placeBinanceOrder({ apiKey, apiSecret, symbol, side, qty, leverage }) {
    // Set leverage first
    try {
        const levP = `symbol=${symbol}&leverage=${leverage}&timestamp=${now()}&recvWindow=10000`;
        await fetch(`${BINANCE_BASE}/fapi/v1/leverage?${signedParams(apiSecret, levP)}`, {
            method: 'POST',
            headers: { 'X-MBX-APIKEY': apiKey },
        });
    } catch { /* already set is fine */ }

    const params = `symbol=${symbol}&side=${side}&type=MARKET&quantity=${qty}&timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/order?${signedParams(apiSecret, params)}`, {
        method: 'POST',
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance [${data.code}]: ${data.msg}`);
    return data;
}

export async function getBinanceBalance(apiKey, apiSecret) {
    const params = `timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v2/balance?${signedParams(apiSecret, params)}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance: ${data.msg}`);
    return data;
}

export async function getBinancePositions(apiKey, apiSecret) {
    const params = `timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v2/positionRisk?${signedParams(apiSecret, params)}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance: ${data.msg}`);
    return data.filter(p => parseFloat(p.positionAmt) !== 0);
}

export async function getBinanceIncomeHistory(apiKey, apiSecret, symbol, incomeType = 'FUNDING_FEE', limit = 50) {
    const params = `symbol=${symbol}&incomeType=${incomeType}&limit=${limit}&timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/income?${signedParams(apiSecret, params)}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance: ${data.msg}`);
    return data;
}

export async function getBinanceAllIncome(apiKey, apiSecret, incomeType, limit = 1000) {
    const params = `incomeType=${incomeType}&limit=${limit}&timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/income?${signedParams(apiSecret, params)}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance: ${data.msg}`);
    return data;
}

export async function closeBinancePosition({ apiKey, apiSecret, symbol, side, qty }) {
    const params = `symbol=${symbol}&side=${side}&type=MARKET&quantity=${qty}&reduceOnly=true&timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/order?${signedParams(apiSecret, params)}`, {
        method: 'POST',
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance [${data.code}]: ${data.msg}`);
    return data;
}

export async function placeBinanceLimitOrder({ apiKey, apiSecret, symbol, side, qty, price }) {
    const params = `symbol=${symbol}&side=${side}&type=LIMIT&quantity=${qty}&price=${price}&timeInForce=GTX&reduceOnly=true&timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/order?${signedParams(apiSecret, params)}`, {
        method: 'POST',
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance [${data.code}]: ${data.msg}`);
    return data;
}

export async function cancelBinanceOrder({ apiKey, apiSecret, symbol, orderId }) {
    const params = `symbol=${symbol}&orderId=${orderId}&timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/order?${signedParams(apiSecret, params)}`, {
        method: 'DELETE',
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance: ${data.msg}`);
    return data;
}

export async function getBinanceOrderStatus({ apiKey, apiSecret, symbol, orderId }) {
    const params = `symbol=${symbol}&orderId=${orderId}&timestamp=${now()}&recvWindow=10000`;
    const res = await fetch(`${BINANCE_BASE}/fapi/v1/order?${signedParams(apiSecret, params)}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    });
    const data = await res.json();
    if (data.code && data.code < 0) throw new Error(`Binance: ${data.msg}`);
    return data;
}
