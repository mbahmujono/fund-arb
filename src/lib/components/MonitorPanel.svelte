<script>
    import { onMount, onDestroy } from 'svelte';
    import { monitorActive, monitorAlerts, monitorConfig, addLog, addAlert } from '$lib/store.js';
  
    let active = $derived($monitorActive);
    let alerts = $derived($monitorAlerts);
    let config = $derived($monitorConfig);
    let unreadCount = $derived(alerts.filter(a => !a.read).length);
  
    // Local config inputs
    let deltaThreshold = $state(2);
    let maxDeltaUSD = $state(50);
    let takeProfitPct = $state('');
    let stopLossPct = $state('');
    let showConfig = $state(false);
  
    onMount(() => {
      deltaThreshold = config.deltaThreshold * 100;
      maxDeltaUSD = config.maxDeltaUSD;
      takeProfitPct = config.takeProfitPct !== null ? config.takeProfitPct : '';
      stopLossPct = config.stopLossPct !== null ? config.stopLossPct : '';
    });
  
    async function toggleMonitor() {
      if (active) {
        const { stopMonitor } = await import('$lib/services/monitor.js');
        stopMonitor();
        monitorActive.set(false);
      } else {
        applyConfig();
        const { startMonitor } = await import('$lib/services/monitor.js');
        startMonitor(
          $monitorConfig,
          addLog,
          (alert) => {
            addAlert(alert);
            // Could also trigger sound/notification here
          }
        );
        monitorActive.set(true);
      }
    }
  
    function applyConfig() {
      monitorConfig.set({
        deltaThreshold: deltaThreshold / 100,
        maxDeltaUSD: parseFloat(maxDeltaUSD) || 50,
        takeProfitPct: takeProfitPct !== '' ? parseFloat(takeProfitPct) : null,
        stopLossPct: stopLossPct !== '' ? parseFloat(stopLossPct) * -1 : null,
        checkIntervalMs: 10000,
      });
    }
  
    function clearAlerts() {
      monitorAlerts.set([]);
    }
  
    function markAllRead() {
      monitorAlerts.update(a => a.map(alert => ({ ...alert, read: true })));
    }
  
    const alertIcons = {
      delta_drift: '⚖️',
      take_profit: '🎯',
      stop_loss: '🛑',
      funding_adverse: '🔴',
      spread_flip: '🔄',
    };
  
    const alertColors = {
      delta_drift: 'text-amber',
      take_profit: 'text-green',
      stop_loss: 'text-red',
      funding_adverse: 'text-red',
      spread_flip: 'text-amber',
    };
  
    const alertBg = {
      delta_drift: 'bg-amber-dim',
      take_profit: 'bg-green-dim',
      stop_loss: 'bg-red-dim',
      funding_adverse: 'bg-red-dim',
      spread_flip: 'bg-amber-dim',
    };
  
    onDestroy(async () => {
      if (active) {
        const { stopMonitor } = await import('$lib/services/monitor.js');
        stopMonitor();
      }
    });
  </script>
  
  <div class="bg-surface border border-border rounded-[14px] overflow-hidden">
    <!-- Header -->
    <div class="flex items-center justify-between px-5 py-4 border-b border-border">
      <div class="text-sm font-semibold flex items-center gap-2.5">
        Position Monitor
        {#if active}
          <span class="flex items-center gap-1.5 text-[10px] font-mono text-green bg-green-dim px-1.5 py-0.5 rounded">
            <span class="w-1.5 h-1.5 rounded-full bg-green animate-pulse"></span>
            ACTIVE
          </span>
        {:else}
          <span class="text-[10px] font-mono text-text-muted bg-surface-2 px-1.5 py-0.5 rounded">STOPPED</span>
        {/if}
        {#if unreadCount > 0}
          <span class="text-[10px] font-mono text-red bg-red-dim px-1.5 py-0.5 rounded">{unreadCount} alerts</span>
        {/if}
      </div>
  
      <div class="flex items-center gap-2">
        <button
          class="px-3 py-1.5 rounded-md text-xs font-mono border transition-all cursor-pointer
            {showConfig ? 'border-blue text-blue bg-blue-dim' : 'border-border text-text-dim bg-surface-2 hover:border-border-active hover:text-text'}"
          onclick={() => showConfig = !showConfig}
        >
          ⚙ Config
        </button>
        <button
          class="px-3 py-1.5 rounded-md text-xs font-mono font-medium border transition-all cursor-pointer
            {active
              ? 'border-red/30 text-red bg-red-dim hover:border-red'
              : 'border-green/30 text-green bg-green-dim hover:border-green'}"
          onclick={toggleMonitor}
        >
          {active ? '■ Stop' : '▶ Start'}
        </button>
      </div>
    </div>
  
    <!-- Config Panel -->
    {#if showConfig}
      <div class="px-5 py-4 border-b border-border bg-surface-2">
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <label class="text-[10px] uppercase tracking-[1px] text-text-muted font-medium mb-1 block">Delta Threshold %</label>
            <input type="number" class="w-full bg-bg border border-border rounded-lg px-3 py-2 text-text font-mono text-xs outline-none focus:border-blue transition-colors"
              bind:value={deltaThreshold} step="0.5" min="0.5" max="10">
          </div>
          <div>
            <label class="text-[10px] uppercase tracking-[1px] text-text-muted font-medium mb-1 block">Max Delta $</label>
            <input type="number" class="w-full bg-bg border border-border rounded-lg px-3 py-2 text-text font-mono text-xs outline-none focus:border-blue transition-colors"
              bind:value={maxDeltaUSD} step="10" min="10">
          </div>
          <div>
            <label class="text-[10px] uppercase tracking-[1px] text-text-muted font-medium mb-1 block">Take Profit %</label>
            <input type="number" class="w-full bg-bg border border-border rounded-lg px-3 py-2 text-text font-mono text-xs outline-none focus:border-blue transition-colors placeholder:text-text-muted"
              bind:value={takeProfitPct} step="0.1" min="0" placeholder="off">
          </div>
          <div>
            <label class="text-[10px] uppercase tracking-[1px] text-text-muted font-medium mb-1 block">Stop Loss %</label>
            <input type="number" class="w-full bg-bg border border-border rounded-lg px-3 py-2 text-text font-mono text-xs outline-none focus:border-blue transition-colors placeholder:text-text-muted"
              bind:value={stopLossPct} step="0.1" min="0" placeholder="off">
          </div>
        </div>
        <button
          class="mt-3 px-4 py-1.5 rounded-md text-xs font-mono font-medium bg-blue text-bg cursor-pointer hover:opacity-90 transition-opacity"
          onclick={applyConfig}
        >
          Apply
        </button>
      </div>
    {/if}
  
    <!-- Alerts -->
    <div class="max-h-[250px] overflow-y-auto custom-scroll">
      {#if alerts.length === 0}
        <div class="px-5 py-8 text-center text-xs text-text-muted font-mono">
          {active ? 'Monitoring... no alerts yet' : 'Start monitor to watch positions'}
        </div>
      {:else}
        <div class="flex items-center justify-between px-5 py-2 border-b border-border">
          <span class="text-[10px] text-text-muted font-mono">{alerts.length} alerts</span>
          <div class="flex gap-2">
            <button class="text-[10px] text-text-dim font-mono hover:text-text cursor-pointer" onclick={markAllRead}>Mark read</button>
            <button class="text-[10px] text-text-dim font-mono hover:text-red cursor-pointer" onclick={clearAlerts}>Clear</button>
          </div>
        </div>
  
        {#each alerts as alert}
          <div class="px-5 py-3 border-b border-border flex items-start gap-3 transition-colors
            {alert.read ? 'opacity-60' : ''} hover:bg-surface-2">
            <span class="text-base shrink-0">{alertIcons[alert.type] || '⚠'}</span>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 mb-1">
                <span class="text-xs font-medium {alertColors[alert.type]}">{alert.pair}</span>
                <span class="text-[10px] font-mono px-1.5 py-0.5 rounded {alertBg[alert.type]} {alertColors[alert.type]}">
                  {alert.type.replace('_', ' ').toUpperCase()}
                </span>
                <span class="text-[10px] font-mono text-text-muted ml-auto shrink-0">{alert.time}</span>
              </div>
              <div class="text-[11px] font-mono text-text-dim">
                {#if alert.type === 'delta_drift'}
                  Delta: {alert.deltaPct.toFixed(2)}% (${alert.deltaUSD.toFixed(2)}) — BB: {alert.bybitSize} / BN: {alert.binanceSize}
                {:else if alert.type === 'take_profit'}
                  Net PnL: {alert.netPnlPct.toFixed(3)}% (${alert.netPnl.toFixed(4)}) — consider closing
                {:else if alert.type === 'stop_loss'}
                  Net PnL: {alert.netPnlPct.toFixed(3)}% (${alert.netPnl.toFixed(4)}) — review immediately
                {:else if alert.type === 'funding_adverse'}
                  Paying both sides! BB: {alert.bybitRate.toFixed(4)}% ({alert.bybitSide}) / BN: {alert.binanceRate.toFixed(4)}% ({alert.binanceSide})
                {:else if alert.type === 'spread_flip'}
                  Spread flipped — optimal: {alert.optimalDirection === 'short_bb' ? 'Short BB → Long BN' : 'Short BN → Long BB'}
                {/if}
              </div>
              {#if alert.action === 'close'}
                <span class="inline-block mt-1 text-[10px] font-mono font-medium text-red bg-red-dim px-1.5 py-0.5 rounded">ACTION: CLOSE POSITION</span>
              {:else if alert.action === 'review'}
                <span class="inline-block mt-1 text-[10px] font-mono font-medium text-amber bg-amber-dim px-1.5 py-0.5 rounded">ACTION: REVIEW</span>
              {/if}
            </div>
          </div>
        {/each}
      {/if}
    </div>
  </div>