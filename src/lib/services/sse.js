import { browser } from '$app/environment';
import { positions, balances, fundingData, sseConnected, sseError } from '$lib/store.js';

let es = null;
let reconnectTimer = null;

export function connectSSE() {
    if (!browser || es) return;

    es = new EventSource('/api/stream');

    es.onopen = () => {
        sseConnected.set(true);
        sseError.set(null);
    };

    es.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (data.balances) balances.set(data.balances);
            if (data.positions) positions.set(data.positions);
            if (data.opportunities) fundingData.set(data.opportunities);
        } catch { /* malformed frame, ignore */ }
    };

    es.onerror = () => {
        sseConnected.set(false);
        sseError.set('Stream disconnected — reconnecting...');
        es.close();
        es = null;
        reconnectTimer = setTimeout(connectSSE, 5000);
    };
}

export function disconnectSSE() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (es) { es.close(); es = null; }
    sseConnected.set(false);
}
