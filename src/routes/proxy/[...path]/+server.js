import { env } from '$env/dynamic/private';
import { json } from '@sveltejs/kit';

const FIXIE_URL = env.FIXIE_URL;
const TARGETS = {
    bybit: 'https://api.bybit.com',
    binance: 'https://fapi.binance.com',
};

// Define headers that browsers are allowed to send/read
const ALLOWED_HEADERS = 'Content-Type, X-MBX-APIKEY, X-BAPI-API-KEY, X-BAPI-TIMESTAMP, X-BAPI-SIGN, X-BAPI-RECV-WINDOW';

async function proxyRequest(event) {
    const path = event.params.path;
    const url = new URL(event.request.url);

    const [exchange, ...rest] = path.split('/');
    const target = TARGETS[exchange];

    if (!target) {
        return json({ error: 'Unknown exchange' }, { status: 400 });
    }

    const targetUrl = `${target}/${rest.join('/')}${url.search}`;

    // Collect headers to forward
    const headers = {};
    for (const [key, value] of event.request.headers) {
        const k = key.toLowerCase();
        // Forward only necessary headers to keep the request clean
        if (k === 'content-type' || k === 'x-bapi-api-key' || k === 'x-bapi-timestamp' ||
            k === 'x-bapi-recv-window' || k === 'x-bapi-sign' || k === 'x-mbx-apikey') {
            headers[key] = value;
        }
    }

    let body = undefined;
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
        body = await event.request.text();
    }

    try {
        const nodeFetch = (await import('node-fetch')).default;

        const fetchOptions = {
            method: event.request.method,
            headers,
            body,
        };

        // Route through Fixie proxy (Critical for Vercel IP Whitelisting)
        if (FIXIE_URL) {
            const { HttpsProxyAgent } = await import('https-proxy-agent');
            fetchOptions.agent = new HttpsProxyAgent(FIXIE_URL);
        }

        const response = await nodeFetch(targetUrl, fetchOptions);
        const data = await response.text();

        // Return response with CORS headers so the browser accepts it
        return new Response(data, {
            status: response.status,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*', // Allow your domain or '*'
                'Access-Control-Allow-Headers': ALLOWED_HEADERS
            },
        });
    } catch (err) {
        console.error(`Proxy error [${exchange}]:`, err.message);
        return json({ error: err.message }, {
            status: 500,
            headers: {
                'Access-Control-Allow-Origin': '*'
            }
        });
    }
}

// Handle the OPTIONS pre-flight request for CORS
export const OPTIONS = async () => {
    return new Response(null, {
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': ALLOWED_HEADERS,
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
        }
    });
};

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;