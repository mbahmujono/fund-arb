import { env } from '$env/dynamic/private';
import { HttpsProxyAgent } from 'https-proxy-agent';
import https from 'https';

const FIXIE_URL = env.FIXIE_URL;
const TARGETS = {
    bybit: 'https://api.bybit.com',
    binance: 'https://fapi.binance.com',
};

let agent = null;
if (FIXIE_URL) {
    agent = new HttpsProxyAgent(FIXIE_URL);
}

function makeRequest(targetUrl, method, headers, body) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);

        const options = {
            hostname: parsed.hostname,
            port: 443,
            path: parsed.pathname + parsed.search,
            method: method,
            headers: {
                ...headers,
                'Host': parsed.hostname,
            },
        };

        if (agent) {
            options.agent = agent;
        }

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
        });

        req.on('error', (err) => reject(err));
        req.setTimeout(15000, () => {
            req.destroy();
            reject(new Error('timeout'));
        });

        if (body) req.write(body);
        req.end();
    });
}

async function proxyRequest(event) {
    const path = event.params.path;
    const url = new URL(event.request.url);

    const [exchange, ...rest] = path.split('/');
    const target = TARGETS[exchange];

    if (!target) {
        return new Response(JSON.stringify({ error: 'Unknown exchange' }), { status: 400 });
    }

    const targetUrl = `${target}/${rest.join('/')}${url.search}`;

    const headers = {};
    for (const [key, value] of event.request.headers) {
        const k = key.toLowerCase();
        if (k === 'content-type' || k === 'x-bapi-api-key' || k === 'x-bapi-timestamp' ||
            k === 'x-bapi-recv-window' || k === 'x-bapi-sign' || k === 'x-mbx-apikey') {
            headers[key] = value;
        }
    }

    let body = null;
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
        body = await event.request.text();
    }

    try {
        const result = await makeRequest(targetUrl, event.request.method, headers, body);
        return new Response(result.body, {
            status: result.statusCode,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (err) {
        // Log the FULL error for debugging
        console.error(`Proxy error [${exchange}]:`, {
            message: err.message,
            code: err.code,
            stack: err.stack?.split('\n')[0],
            targetUrl,
            fixieConfigured: !!FIXIE_URL,
        });
        return new Response(JSON.stringify({
            error: err.message,
            code: err.code,
            fixie: !!FIXIE_URL,
        }), { status: 502 });
    }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;