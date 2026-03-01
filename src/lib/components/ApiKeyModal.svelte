<script>
    import { apiKeys, addLog } from '$lib/store.js';

    let { show = $bindable(false) } = $props();

    let bybitKey = $state('');
    let bybitSecret = $state('');
    let binanceKey = $state('');
    let binanceSecret = $state('');

    $effect(() => {
        if (show) {
            fetch('/api/keys').then(r => r.json()).then(keys => {
                bybitKey      = keys.bybitKey      || '';
                bybitSecret   = keys.bybitSecret   || '';
                binanceKey    = keys.binanceKey    || '';
                binanceSecret = keys.binanceSecret || '';
            }).catch(() => {});
        }
    });

    let testing = $state(false);
    let bybitStatus = $state(null);
    let binanceStatus = $state(null);

    async function testConnections() {
        if (!bybitKey || !bybitSecret) { bybitStatus = 'missing'; }
        if (!binanceKey || !binanceSecret) { binanceStatus = 'missing'; }
        if (bybitStatus === 'missing' || binanceStatus === 'missing') return;

        testing = true;
        bybitStatus = null;
        binanceStatus = null;
        addLog('Testing API connections...', 'info');

        try {
            const res = await fetch('/api/execute/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ bybitKey, bybitSecret, binanceKey, binanceSecret }),
            });
            const result = await res.json();
            bybitStatus = result.bybitOk ? 'ok' : 'fail';
            binanceStatus = result.binanceOk ? 'ok' : 'fail';

            if (result.bybitOk) addLog('Bybit API connected ✓', 'success');
            else addLog(`Bybit API failed: ${result.bybitError || 'unknown'}`, 'error');

            if (result.binanceOk) addLog('Binance API connected ✓', 'success');
            else addLog(`Binance API failed: ${result.binanceError || 'unknown'}`, 'error');
        } catch (err) {
            addLog(`Test failed: ${err.message}`, 'error');
            bybitStatus = 'fail';
            binanceStatus = 'fail';
        } finally {
            testing = false;
        }
    }

    async function save() {
        await fetch('/api/keys', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bybitKey, bybitSecret, binanceKey, binanceSecret }),
        });
        apiKeys.set({ bybitKey, bybitSecret, binanceKey, binanceSecret });
        addLog('API keys saved', 'success');
        show = false;
    }

    function statusIcon(s) {
        if (s === 'ok') return '✓';
        if (s === 'fail' || s === 'missing') return '✗';
        return '';
    }

    function statusColor(s) {
        if (s === 'ok') return 'text-green';
        if (s === 'fail' || s === 'missing') return 'text-red';
        return '';
    }
</script>

{#if show}
    <!-- Backdrop -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center" onclick={() => show = false} onkeydown={() => {}}>
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="bg-surface border border-border rounded-2xl p-6 w-full max-w-md shadow-2xl" onclick={(e) => e.stopPropagation()} onkeydown={() => {}}>
            <div class="flex items-center justify-between mb-5">
                <h2 class="text-base font-semibold">Connect Exchanges</h2>
                <button class="text-text-muted hover:text-text text-lg cursor-pointer" onclick={() => show = false}>✕</button>
            </div>

            <p class="text-xs text-text-dim mb-5">Keys are stored in the server database and loaded automatically on startup.</p>

            <!-- Bybit -->
            <div class="mb-4">
                <div class="flex items-center justify-between mb-2">
                    <label class="text-[11px] uppercase tracking-[1px] text-amber font-semibold">Bybit</label>
                    {#if bybitStatus}
                        <span class="text-xs font-mono {statusColor(bybitStatus)}">{statusIcon(bybitStatus)} {bybitStatus === 'ok' ? 'Connected' : 'Failed'}</span>
                    {/if}
                </div>
                <input type="text" class="w-full bg-bg border border-border rounded-lg px-3.5 py-2.5 text-text font-mono text-xs outline-none focus:border-blue transition-colors mb-2"
                    placeholder="API Key" bind:value={bybitKey}>
                <input type="password" class="w-full bg-bg border border-border rounded-lg px-3.5 py-2.5 text-text font-mono text-xs outline-none focus:border-blue transition-colors"
                    placeholder="API Secret" bind:value={bybitSecret}>
            </div>

            <!-- Binance -->
            <div class="mb-5">
                <div class="flex items-center justify-between mb-2">
                    <label class="text-[11px] uppercase tracking-[1px] text-[#f0b90b] font-semibold">Binance</label>
                    {#if binanceStatus}
                        <span class="text-xs font-mono {statusColor(binanceStatus)}">{statusIcon(binanceStatus)} {binanceStatus === 'ok' ? 'Connected' : 'Failed'}</span>
                    {/if}
                </div>
                <input type="text" class="w-full bg-bg border border-border rounded-lg px-3.5 py-2.5 text-text font-mono text-xs outline-none focus:border-blue transition-colors mb-2"
                    placeholder="API Key" bind:value={binanceKey}>
                <input type="password" class="w-full bg-bg border border-border rounded-lg px-3.5 py-2.5 text-text font-mono text-xs outline-none focus:border-blue transition-colors"
                    placeholder="API Secret" bind:value={binanceSecret}>
            </div>

            <div class="flex gap-3">
                <button
                    class="flex-1 py-2.5 rounded-lg text-sm font-medium border border-border text-text-dim hover:border-border-active hover:text-text transition-all cursor-pointer bg-surface-2"
                    onclick={testConnections}
                    disabled={testing}
                >
                    {testing ? 'Testing...' : 'Test Connection'}
                </button>
                <button
                    class="flex-1 py-2.5 rounded-lg text-sm font-semibold transition-all cursor-pointer
                        {bybitKey && bybitSecret && binanceKey && binanceSecret ? 'bg-gradient-to-br from-[#00c853] to-green text-bg' : 'bg-surface-2 text-text-muted cursor-not-allowed'}"
                    onclick={save}
                    disabled={!bybitKey || !bybitSecret || !binanceKey || !binanceSecret}
                >
                    Save Keys
                </button>
            </div>
        </div>
    </div>
{/if}
