<script>
  import { positions, positionsLoading, apiKeys, balances, closeSettings, feeConfig, addLog } from '$lib/store.js';
  import { API_BASE } from '$lib/config.js';

  let merged = $derived($positions);
  let loading = $derived($positionsLoading);
  let keys = $derived($apiKeys);
  let keysSet = $derived(keys.bybitKey && keys.bybitSecret && keys.binanceKey && keys.binanceSecret);

  let closingSymbol = $state(null);

  // Totals
  let totalPnl = $derived(merged.reduce((s, p) => s + p.combinedPnl, 0));
  let totalFunding = $derived(merged.reduce((s, p) => s + p.totalFunding, 0));
  let totalNotional = $derived(merged.reduce((s, p) => s + p.notional, 0));

  async function refresh() {
    positionsLoading.set(true);
    try {
      await fetch(`${API_BASE}/refresh`, { method: 'POST' });
    } finally {
      // SSE will deliver the update; just clear loading after a short delay
      setTimeout(() => positionsLoading.set(false), 3000);
    }
  }

  async function closePosition(pos) {
    if (closingSymbol) return;
    closingSymbol = pos.symbol;
    addLog(`Closing ${pos.pair} — smart close (limit profit, market loss)`, 'warn');

    try {
      const res = await fetch(`${API_BASE}/execute/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pos,
          closeSettings: $closeSettings,
          feeConfig: $feeConfig,
        }),
      });

      const result = await res.json();

      // Replay server logs into the execution log
      for (const entry of result.logs || []) {
        addLog(entry.msg, entry.type);
      }

      if (result.success) {
        addLog(`✓ ${pos.pair} fully closed`, 'success');
      } else {
        addLog(`Close failed: ${result.error || 'unknown error'}`, 'error');
      }
    } catch (err) {
      addLog(`Close request failed: ${err.message}`, 'error');
    } finally {
      closingSymbol = null;
      // Trigger a refresh so SSE picks up updated positions
      fetch(`${API_BASE}/refresh`, { method: 'POST' }).catch(() => {});
    }
  }
</script>

<div class="bg-surface border border-border rounded-[14px] overflow-hidden">
  <div class="flex flex-col md:flex-row items-start md:items-center justify-between px-5 py-4 border-b border-border gap-3">
    <div class="text-sm font-semibold flex items-center gap-2.5">
      Open Positions
      {#if merged.length > 0}
        <span class="bg-green-dim text-green text-[11px] px-2 py-0.5 rounded font-mono font-medium">{merged.length} active</span>
      {/if}
      {#if loading}
        <span class="text-[11px] text-text-muted font-mono animate-pulse">refreshing...</span>
      {/if}
    </div>

    <div class="flex flex-col sm:flex-row items-start sm:items-center gap-3 sm:gap-4 w-full md:w-auto">
      <div class="flex flex-wrap items-center gap-3 text-xs font-mono">
        <div>
          <span class="text-text-muted">PnL: </span>
          <span class="{totalPnl >= 0 ? 'text-green' : 'text-red'}">{totalPnl >= 0 ? '+' : ''}{totalPnl.toFixed(2)} USDT</span>
        </div>
        <div>
          <span class="text-text-muted">Funding: </span>
          <span class="{totalFunding >= 0 ? 'text-green' : 'text-red'}">{totalFunding >= 0 ? '+' : ''}{totalFunding.toFixed(4)} USDT</span>
        </div>
        <div>
          <span class="text-text-muted">Notional: </span>
          <span class="text-text">${totalNotional.toFixed(2)}</span>
        </div>
      </div>

      <button
        class="px-3 py-1.5 rounded-md text-xs font-mono border border-border text-text-dim bg-surface-2 hover:border-border-active hover:text-text transition-all cursor-pointer shrink-0"
        onclick={refresh}
      >
        ↻ Refresh
      </button>
    </div>
  </div>

  {#if !keysSet}
    <div class="px-5 py-10 text-center text-sm text-text-muted">
      Connect API keys to view positions
    </div>
  {:else if merged.length === 0 && !loading}
    <div class="px-5 py-10 text-center text-sm text-text-muted">
      No open positions
    </div>
  {:else}
    <div class="max-h-[350px] overflow-y-auto overflow-x-auto custom-scroll">
      <table class="w-full border-collapse min-w-[800px]">
        <thead>
          <tr class="bg-surface-2 sticky top-0">
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Pair</th>
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Bybit</th>
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Binance</th>
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Size</th>
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Unrealized PnL</th>
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Funding</th>
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Net</th>
            <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border"></th>
          </tr>
        </thead>
        <tbody>
          {#each merged as pos}
            <tr class="border-b border-border hover:bg-surface-2 transition-colors">
              <td class="px-4 py-3 font-mono text-sm">
                <div class="flex items-center gap-2">
                  <div class="w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-bold
                    {pos.isDeltaNeutral ? 'bg-green-dim text-green border border-green/20' : 'bg-amber-dim text-amber border border-amber/20'}">
                    {pos.isDeltaNeutral ? 'δ' : '!'}
                  </div>
                  <div>
                    <div class="font-medium text-text">{pos.pair}</div>
                    <div class="text-[10px] {pos.isDeltaNeutral ? 'text-green' : 'text-amber'}">
                      {pos.isDeltaNeutral ? 'Delta Neutral' : 'Single Leg'}
                    </div>
                  </div>
                </div>
              </td>

              <td class="px-4 py-3 font-mono text-xs">
                {#if pos.bybit}
                  <div class="{pos.bybit.side === 'LONG' ? 'text-green' : 'text-red'} font-medium">{pos.bybit.side}</div>
                  <div class="text-text-muted text-[10px]">@ {pos.bybit.entryPrice.toFixed(4)}</div>
                {:else}
                  <span class="text-text-muted">—</span>
                {/if}
              </td>

              <td class="px-4 py-3 font-mono text-xs">
                {#if pos.binance}
                  <div class="{pos.binance.side === 'LONG' ? 'text-green' : 'text-red'} font-medium">{pos.binance.side}</div>
                  <div class="text-text-muted text-[10px]">@ {pos.binance.entryPrice.toFixed(4)}</div>
                {:else}
                  <span class="text-text-muted">—</span>
                {/if}
              </td>

              <td class="px-4 py-3 font-mono text-xs text-text">
                ${pos.notional.toFixed(2)}
              </td>

              <td class="px-4 py-3 font-mono text-xs">
                <div class="{pos.combinedPnl >= 0 ? 'text-green' : 'text-red'}">
                  {pos.combinedPnl >= 0 ? '+' : ''}{pos.combinedPnl.toFixed(4)}
                </div>
                <div class="text-[10px] text-text-muted">
                  BB: {pos.bybit?.unrealisedPnl?.toFixed(4) || '0'} / BN: {pos.binance?.unrealisedPnl?.toFixed(4) || '0'}
                </div>
              </td>

              <td class="px-4 py-3 font-mono text-xs">
                <div class="{pos.totalFunding >= 0 ? 'text-green' : 'text-red'}">
                  {pos.totalFunding >= 0 ? '+' : ''}{pos.totalFunding.toFixed(4)}
                </div>
                <div class="text-[10px] text-text-muted">
                  BB: {pos.bybitFunding.toFixed(4)} / BN: {pos.binanceFunding.toFixed(4)}
                </div>
              </td>

              <td class="px-4 py-3 font-mono text-xs font-medium">
                <span class="{(pos.combinedPnl + pos.totalFunding) >= 0 ? 'text-green' : 'text-red'}">
                  {(pos.combinedPnl + pos.totalFunding) >= 0 ? '+' : ''}{(pos.combinedPnl + pos.totalFunding).toFixed(4)}
                </span>
              </td>

              <td class="px-4 py-3">
                <button
                  class="px-3 py-1.5 rounded-md text-[11px] font-mono font-medium border transition-all cursor-pointer
                    {closingSymbol === pos.symbol
                      ? 'border-amber text-amber bg-amber-dim'
                      : 'border-red/30 text-red bg-red-dim hover:border-red hover:bg-red/20'}"
                  onclick={() => closePosition(pos)}
                  disabled={closingSymbol === pos.symbol}
                >
                  {closingSymbol === pos.symbol ? 'Closing...' : 'Close Both'}
                </button>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>
