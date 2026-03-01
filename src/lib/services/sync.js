import { API_BASE } from '$lib/config.js';

export async function syncFromExchanges(_keys, onLog) {
    onLog('Starting server-side sync...', 'info');
    try {
        const res = await fetch(`${API_BASE}/sync`, { method: 'POST' });
        const result = await res.json();
        for (const log of result.logs || []) onLog(log.msg, log.type);
        return { positions: result.positions || 0, funding: result.funding || 0, unmatched: result.unmatched || 0 };
    } catch (err) {
        onLog(`Sync failed: ${err.message}`, 'error');
        throw err;
    }
}
