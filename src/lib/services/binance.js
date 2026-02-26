import url from 'url';
import axios from 'axios';
import { BINANCE_BASE } from '$lib/config.js';

// If FIXIE_URL exists in your environment, parse it and add the proxy settings
if (process.env.FIXIE_URL) {
    const fixieUrl = url.parse(process.env.FIXIE_URL);
    const fixieAuth = fixieUrl.auth.split(':');

    axiosConfig.proxy = {
        protocol: 'http',
        host: fixieUrl.hostname,
        port: fixieUrl.port,
        auth: { username: fixieAuth[0], password: fixieAuth[1] }
    };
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
    // 1. Setup the Proxy Config
    // We create a base config object to avoid repeating code.
    // We start with the headers required by Binance.
    const axiosConfig = {
        headers: { 'X-MBX-APIKEY': apiKey }
    };

    // Set leverage first
    try {
        const levParams = `symbol=${symbol}&leverage=${leverage}&timestamp=${Date.now()}`;
        const levSig = await createSignature(apiSecret, levParams);

        // Pass axiosConfig (which contains headers + proxy)
        await axios.post(`${BINANCE_BASE}/fapi/v1/leverage?${levParams}&signature=${levSig}`, null, axiosConfig);
    } catch (e) {
        console.warn('Binance leverage warning:', e.response?.data?.msg || e.message);
    }

    // Place order
    const timestamp = Date.now();
    const params = `symbol=${symbol}&side=${side}&type=MARKET&quantity=${qty}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        // Pass axiosConfig again here
        const res = await axios.post(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, null, axiosConfig);
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        const code = e.response?.data?.code || '';
        throw new Error(`Binance [${code}]: ${msg}`);
    }
}

export async function getBinanceBalance(apiKey, apiSecret) {
    const timestamp = Date.now();
    const params = `timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);
    
    const res = await axios.get(`${BINANCE_BASE}/fapi/v2/balance?${params}&signature=${signature}`, {
        headers: { 'X-MBX-APIKEY': apiKey },
    }, axiosConfig);

    return res.data;
}

export async function getBinancePositions(apiKey, apiSecret) {
    const timestamp = Date.now();
    const params = `timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.get(`${BINANCE_BASE}/fapi/v2/positionRisk?${params}&signature=${signature}`, {
            headers: { 'X-MBX-APIKEY': apiKey },
        }, axiosConfig);
        return res.data.filter(p => parseFloat(p.positionAmt) !== 0);
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
}

export async function getBinanceIncomeHistory(apiKey, apiSecret, symbol, incomeType = 'FUNDING_FEE', limit = 50) {
    const timestamp = Date.now();
    const params = `symbol=${symbol}&incomeType=${incomeType}&limit=${limit}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);
    
    try {
        const res = await axios.get(`${BINANCE_BASE}/fapi/v1/income?${params}&signature=${signature}`, {
            headers: { 'X-MBX-APIKEY': apiKey },
        }, axiosConfig);
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
  }

export async function closeBinancePosition({ apiKey, apiSecret, symbol, side, qty }) {
    const timestamp = Date.now();
    const params = `symbol=${symbol}&side=${side}&type=MARKET&quantity=${qty}&reduceOnly=true&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.post(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, null, axiosConfig);
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        const code = e.response?.data?.code || '';
        throw new Error(`Binance [${code}]: ${msg}`);
    }
  }

export async function placeBinanceLimitOrder({ apiKey, apiSecret, symbol, side, qty, price }) {
    const timestamp = Date.now();
    const params = `symbol=${symbol}&side=${side}&type=LIMIT&quantity=${qty}&price=${price}&timeInForce=GTX&reduceOnly=true&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.post(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, null, axiosConfig);
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        const code = e.response?.data?.code || '';
        throw new Error(`Binance [${code}]: ${msg}`);
    }
}

export async function cancelBinanceOrder({ apiKey, apiSecret, symbol, orderId }) {
    const timestamp = Date.now();
    const params = `symbol=${symbol}&orderId=${orderId}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.delete(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, {
            headers: { 'X-MBX-APIKEY': apiKey },
        }, axiosConfig);
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
}

export async function getBinanceOrderStatus({ apiKey, apiSecret, symbol, orderId }) {
    const timestamp = Date.now();
    const params = `symbol=${symbol}&orderId=${orderId}&timestamp=${timestamp}`;
    const signature = await createSignature(apiSecret, params);

    try {
        const res = await axios.get(`${BINANCE_BASE}/fapi/v1/order?${params}&signature=${signature}`, { 
            headers: { 'X-MBX-APIKEY': apiKey },
        }, axiosConfig );
        return res.data;
    } catch (e) {
        const msg = e.response?.data?.msg || e.message;
        throw new Error(`Binance: ${msg}`);
    }
  }