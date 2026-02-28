import axios from 'axios';
import { BYBIT_BASE } from '$lib/config.js';

let timeOffset = 0;

async function syncTime() {
    const res = await axios.get(`${BYBIT_BASE}/v5/market/time`);
    const serverTime = parseInt(res.data.result.timeSecond) * 1000;
    timeOffset = serverTime - Date.now();
}

syncTime().catch(() => {});

function now() {
    return (Date.now() + timeOffset).toString();
}

function createSignature(secret, params) {
    const encoder = new TextEncoder();
    return crypto.subtle
        .importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
        .then((key) => crypto.subtle.sign('HMAC', key, encoder.encode(params)))
        .then((sig) => Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join(''));
}

export async function placeBybitOrder({ apiKey, apiSecret, symbol, side, qty, leverage }) {
    const timestamp = now();
    const recvWindow = '5000';

    // Set leverage first
    try {
        const levParams = JSON.stringify({
            category: 'linear',
            symbol: symbol,
            buyLeverage: leverage.toString(),
            sellLeverage: leverage.toString(),
        });
        const levSign = await createSignature(apiSecret, timestamp + apiKey + recvWindow + levParams);
        await axios.post(`${BYBIT_BASE}/v5/position/set-leverage`, levParams, {
            headers: {
                'Content-Type': 'application/json',
                'X-BAPI-API-KEY': apiKey,
                'X-BAPI-TIMESTAMP': timestamp,
                'X-BAPI-RECV-WINDOW': recvWindow,
                'X-BAPI-SIGN': levSign,
            },
        });
    } catch (e) {
        // Leverage might already be set, ignore error 110043
        if (!e.response?.data?.retMsg?.includes('leverage not modified')) {
            console.warn('Bybit leverage warning:', e.response?.data?.retMsg || e.message);
        }
    }

    // Place order
    const orderBody = JSON.stringify({
        category: 'linear',
        symbol: symbol,
        side: side, // 'Buy' or 'Sell'
        orderType: 'Market',
        qty: qty.toString(),
        timeInForce: 'IOC',
        positionIdx: side === 'Buy' ? 1 : 2, // hedge mode: 1=long, 2=short
    });

    const orderTimestamp = now();
    const orderSign = await createSignature(apiSecret, orderTimestamp + apiKey + recvWindow + orderBody);

    const res = await axios.post(`${BYBIT_BASE}/v5/order/create`, orderBody, {
        headers: {
            'Content-Type': 'application/json',
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': orderTimestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': orderSign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    return res.data.result;
}

export async function getBybitBalance(apiKey, apiSecret) {
    const timestamp = now();
    const recvWindow = '5000';
    const queryString = `accountType=UNIFIED`;
    const signPayload = timestamp + apiKey + recvWindow + queryString;
    const sign = await createSignature(apiSecret, signPayload);

    const res = await axios.get(`${BYBIT_BASE}/v5/account/wallet-balance`, {
        params: { accountType: 'UNIFIED' },
        headers: {
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    return res.data.result;
}

export async function getBybitPositions(apiKey, apiSecret) {
    const timestamp = now();
    const recvWindow = '5000';
    const queryString = `category=linear&settleCoin=USDT`;
    const signPayload = timestamp + apiKey + recvWindow + queryString;
    const sign = await createSignature(apiSecret, signPayload);

    const res = await axios.get(`${BYBIT_BASE}/v5/position/list`, {
        params: { category: 'linear', settleCoin: 'USDT' },
        headers: {
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    return res.data.result.list.filter(p => parseFloat(p.size) > 0);
  }

export async function getBybitFundingHistory(apiKey, apiSecret, symbol, limit = 50) {
    const timestamp = now();
    const recvWindow = '5000';
    const queryString = `category=linear&symbol=${symbol}&limit=${limit}`;
    const signPayload = timestamp + apiKey + recvWindow + queryString;
    const sign = await createSignature(apiSecret, signPayload);

    const res = await axios.get(`${BYBIT_BASE}/v5/position/closed-pnl`, {
        params: { category: 'linear', symbol, limit },
        headers: {
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    return res.data.result.list;
}

export async function getBybitFundingIncome(apiKey, apiSecret, symbol) {
    const timestamp = now();
    const recvWindow = '5000';
    const queryString = `category=linear&symbol=${symbol}&execType=Funding&limit=50`;
    const signPayload = timestamp + apiKey + recvWindow + queryString;
    const sign = await createSignature(apiSecret, signPayload);

    const res = await axios.get(`${BYBIT_BASE}/v5/execution/list`, {
        params: { category: 'linear', symbol, execType: 'Funding', limit: 50 },
        headers: {
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    // Calculate signed funding from execution records
    return res.data.result.list.map(f => {
        const fee = parseFloat(f.execFee || 0);
        const feeRate = parseFloat(f.feeRate || 0);
        const side = f.side; // 'Buy' = long position, 'Sell' = short position

        // Positive feeRate: longs pay shorts
        // Negative feeRate: shorts pay longs
        // execFee is always the absolute amount
        let signedFunding;
        if (side === 'Sell') {
            // You're short
            signedFunding = feeRate >= 0 ? -fee : fee;
        } else {
            // You're long
            signedFunding = feeRate >= 0 ? fee : -fee;
        }

        return {
            time: f.execTime,
            symbol: f.symbol,
            side: f.side,
            feeRate,
            amount: signedFunding,
        };
    });
  }

export async function getBybitAllClosedPnl(apiKey, apiSecret, limit = 200) {
    const timestamp = now();
    const recvWindow = '5000';
    const queryString = `category=linear&limit=${limit}`;
    const sign = await createSignature(apiSecret, timestamp + apiKey + recvWindow + queryString);
    const res = await axios.get(`${BYBIT_BASE}/v5/position/closed-pnl`, {
        params: { category: 'linear', limit },
        headers: {
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });
    if (res.data.retCode !== 0) throw new Error(`Bybit: ${res.data.retMsg}`);
    return res.data.result.list;
}

export async function closeBybitPosition({ apiKey, apiSecret, symbol, side, qty }) {
    const timestamp = now();
    const recvWindow = '5000';

    const orderBody = JSON.stringify({
        category: 'linear',
        symbol: symbol,
        side: side, // 'Buy' to close short, 'Sell' to close long
        orderType: 'Market',
        qty: qty.toString(),
        timeInForce: 'IOC',
        positionIdx: side === 'Buy' ? 2 : 1, // closing: Buy closes short (idx 2), Sell closes long (idx 1)
        reduceOnly: true,
    });

    const sign = await createSignature(apiSecret, timestamp + apiKey + recvWindow + orderBody);

    const res = await axios.post(`${BYBIT_BASE}/v5/order/create`, orderBody, {
        headers: {
            'Content-Type': 'application/json',
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    return res.data.result;
  }

export async function placeBybitLimitOrder({ apiKey, apiSecret, symbol, side, qty, price }) {
    const timestamp = now();
    const recvWindow = '5000';

    const orderBody = JSON.stringify({
        category: 'linear',
        symbol: symbol,
        side: side,
        orderType: 'Limit',
        qty: qty.toString(),
        price: price.toString(),
        timeInForce: 'PostOnly',
        positionIdx: side === 'Buy' ? 2 : 1,
        reduceOnly: true,
    });

    const sign = await createSignature(apiSecret, timestamp + apiKey + recvWindow + orderBody);

    const res = await axios.post(`${BYBIT_BASE}/v5/order/create`, orderBody, {
        headers: {
            'Content-Type': 'application/json',
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    return res.data.result;
}

export async function cancelBybitOrder({ apiKey, apiSecret, symbol, orderId }) {
    const timestamp = now();
    const recvWindow = '5000';

    const body = JSON.stringify({
        category: 'linear',
        symbol: symbol,
        orderId: orderId,
    });

    const sign = await createSignature(apiSecret, timestamp + apiKey + recvWindow + body);

    const res = await axios.post(`${BYBIT_BASE}/v5/order/cancel`, body, {
        headers: {
            'Content-Type': 'application/json',
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    return res.data;
}

export async function getBybitOrderStatus({ apiKey, apiSecret, symbol, orderId }) {
    const timestamp = now();
    const recvWindow = '5000';
    const queryString = `category=linear&symbol=${symbol}&orderId=${orderId}`;
    const signPayload = timestamp + apiKey + recvWindow + queryString;
    const sign = await createSignature(apiSecret, signPayload);

    const res = await axios.get(`${BYBIT_BASE}/v5/order/realtime`, {    
        params: { category: 'linear', symbol, orderId },
        headers: {
            'X-BAPI-API-KEY': apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign,
        },
    });

    if (res.data.retCode !== 0) {
        throw new Error(`Bybit: ${res.data.retMsg}`);
    }

    return res.data.result.list[0];
  }