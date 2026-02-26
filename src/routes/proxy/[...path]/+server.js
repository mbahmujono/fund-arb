import { env } from '$env/dynamic/private';

const FIXIE_URL = env.FIXIE_URL || 'http://fixie:vWk3Fe5R4qWaL1t@criterium.usefixie.com:80';

// Parse proxy credentials
const proxyUrl = new URL(FIXIE_URL);

const TARGETS = {
    bybit: 'https://api.bybit.com',
    binance: 'https://fapi.binance.com',
};

async function proxyRequest(event) {
    const path = event.params.path;
    const url = new URL(event.request.url);

    // Determine target: /proxy/bybit/v5/... or /proxy/binance/fapi/...
    const [exchange, ...rest] = path.split('/');
    const target = TARGETS[exchange];

    if (!target) {
        return new Response(JSON.stringify({ error: 'Unknown exchange' }), { status: 400 });
    }

    const targetUrl = `${target}/${rest.join('/')}${url.search}`;

    try {
        // Use Fixie proxy via fetch with custom agent
        const response = await fetch(targetUrl, {
            method: event.request.method,
            headers: {
                ...Object.fromEntries(event.request.headers),
                host: new URL(target).host,
            },
            body: event.request.method !== 'GET' ? await event.request.text() : undefined,
            proxy: FIXIE_URL,
        });

        const data = await response.text();

        return new Response(data, {
            status: response.status,
            headers: {
                'Content-Type': response.headers.get('Content-Type') || 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
        });
    } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502 });
    }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;