import { env } from '$env/dynamic/private';

const FIXIE_URL = env.FIXIE_URL;
const TARGETS = {
    bybit: 'https://api.bybit.com',
    binance: 'https://fapi.binance.com',
};

// Only proxy Binance (needs IP whitelist), Bybit goes direct
const PROXY_EXCHANGES = ['binance'];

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
        let result;

        if (FIXIE_URL && PROXY_EXCHANGES.includes(exchange)) {
            // Use Fixie for Binance
            result = await fetchViaFixie(targetUrl, event.request.method, headers, body);
        } else {
            // Direct fetch for Bybit and public endpoints
            const resp = await fetch(targetUrl, { method: event.request.method, headers, body });
            result = { statusCode: resp.status, body: await resp.text() };
        }

        return new Response(result.body, {
            status: result.statusCode,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (err) {
        console.error(`Proxy error [${exchange}]:`, err.message);
        return new Response(JSON.stringify({ error: err.message }), { status: 500 });
    }
}

async function fetchViaFixie(targetUrl, method, headers, body) {
    const proxy = new URL(FIXIE_URL);

    // Manually do HTTP CONNECT tunnel
    const net = await import('net');
    const tls = await import('tls');

    return new Promise((resolve, reject) => {
        const proxySocket = net.default.connect(parseInt(proxy.port), proxy.hostname, () => {
            const targetParsed = new URL(targetUrl);
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');

            // Send CONNECT request
            proxySocket.write(
                `CONNECT ${targetParsed.hostname}:443 HTTP/1.1\r\n` +
                `Host: ${targetParsed.hostname}:443\r\n` +
                `Proxy-Authorization: Basic ${auth}\r\n` +
                `\r\n`
            );

            let connectResponse = '';
            const onData = (chunk) => {
                connectResponse += chunk.toString();

                if (connectResponse.includes('\r\n\r\n')) {
                    proxySocket.removeListener('data', onData);

                    const statusLine = connectResponse.split('\r\n')[0];
                    const statusCode = parseInt(statusLine.split(' ')[1]);

                    if (statusCode !== 200) {
                        proxySocket.destroy();
                        reject(new Error(`Proxy CONNECT failed: ${statusCode}`));
                        return;
                    }

                    // Upgrade to TLS
                    const tlsSocket = tls.default.connect({
                        host: targetParsed.hostname,
                        socket: proxySocket,
                        servername: targetParsed.hostname,
                    }, () => {
                        // Send the actual HTTPS request
                        const reqHeaders = { ...headers, Host: targetParsed.hostname };
                        let reqStr = `${method} ${targetParsed.pathname}${targetParsed.search} HTTP/1.1\r\n`;
                        for (const [k, v] of Object.entries(reqHeaders)) {
                            reqStr += `${k}: ${v}\r\n`;
                        }
                        if (body) {
                            reqStr += `Content-Length: ${Buffer.byteLength(body)}\r\n`;
                        }
                        reqStr += `Connection: close\r\n\r\n`;
                        if (body) reqStr += body;

                        tlsSocket.write(reqStr);

                        let responseData = '';
                        tlsSocket.on('data', (chunk) => {
                            responseData += chunk.toString();
                        });

                        tlsSocket.on('end', () => {
                            // Parse HTTP response
                            const headerEnd = responseData.indexOf('\r\n\r\n');
                            if (headerEnd === -1) {
                                reject(new Error('Invalid response'));
                                return;
                            }

                            const headerSection = responseData.substring(0, headerEnd);
                            const respBody = responseData.substring(headerEnd + 4);
                            const respStatusCode = parseInt(headerSection.split('\r\n')[0].split(' ')[1]);

                            // Handle chunked transfer encoding
                            let finalBody = respBody;
                            if (headerSection.toLowerCase().includes('transfer-encoding: chunked')) {
                                finalBody = decodeChunked(respBody);
                            }

                            resolve({ statusCode: respStatusCode, body: finalBody });
                        });

                        tlsSocket.on('error', reject);
                    });

                    tlsSocket.on('error', reject);
                }
            };

            proxySocket.on('data', onData);
        });

        proxySocket.on('error', reject);
        proxySocket.setTimeout(15000, () => {
            proxySocket.destroy();
            reject(new Error('Proxy timeout'));
        });
    });
}

function decodeChunked(data) {
    let result = '';
    let remaining = data;

    while (remaining.length > 0) {
        const lineEnd = remaining.indexOf('\r\n');
        if (lineEnd === -1) break;

        const chunkSize = parseInt(remaining.substring(0, lineEnd), 16);
        if (chunkSize === 0 || isNaN(chunkSize)) break;

        const chunkStart = lineEnd + 2;
        result += remaining.substring(chunkStart, chunkStart + chunkSize);
        remaining = remaining.substring(chunkStart + chunkSize + 2);
    }

    return result;
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;