<script>
    import { onMount } from 'svelte';
    import { apiKeys } from '$lib/store.js';

    let overview = $state(null);
    let equityCurve = $state([]);
    let dailyPnl = $state([]);
    let bestPairs = $state([]);
    let trades = $state([]);
    let positions = $state([]);
    let fundingSummary = $state([]);
  
    let loading = $state(true);
    let activeTab = $state('overview');
    let tradeFilter = $state('all'); // all, open, closed
    let days = $state(30);

    // Sync state
    let keys = $derived($apiKeys);
    let keysSet = $derived(!!(keys.bybitKey && keys.bybitSecret && keys.binanceKey && keys.binanceSecret));
    let syncing = $state(false);
    let syncLogs = $state([]);
    let syncResult = $state(null);
    let syncExpanded = $state(false);

    async function runSync() {
        if (syncing || !keysSet) return;
        syncing = true;
        syncLogs = [];
        syncResult = null;
        syncExpanded = true;
        try {
            const { syncFromExchanges } = await import('$lib/services/sync.js');
            syncResult = await syncFromExchanges(
                { bybitKey: keys.bybitKey, bybitSecret: keys.bybitSecret, binanceKey: keys.binanceKey, binanceSecret: keys.binanceSecret },
                (msg, type) => { syncLogs = [...syncLogs, { msg, type, time: new Date().toLocaleTimeString() }]; }
            );
            await loadData();
        } catch (err) {
            syncLogs = [...syncLogs, { msg: `Error: ${err.message}`, type: 'error', time: new Date().toLocaleTimeString() }];
        } finally {
            syncing = false;
        }
    }
  
    async function loadData() {
      loading = true;
      try {
        const [overviewRes, equityRes, pnlRes, pairsRes, tradesRes, positionsRes, fundingRes] = await Promise.all([
          fetch('/api/analytics/overview').then(r => r.json()),
          fetch(`/api/analytics/equity-curve?days=${days}`).then(r => r.json()),
          fetch(`/api/analytics/pnl?days=${days}`).then(r => r.json()),
          fetch('/api/analytics/best-pairs').then(r => r.json()),
          fetch(`/api/trades?limit=200`).then(r => r.json()),
          fetch(`/api/positions?limit=100`).then(r => r.json()),
          fetch(`/api/funding/summary?days=${days}`).then(r => r.json()),
        ]);
  
        overview = overviewRes;
        equityCurve = equityRes;
        dailyPnl = pnlRes;
        bestPairs = pairsRes;
        trades = tradesRes;
        positions = positionsRes;
        fundingSummary = fundingRes;
      } catch (err) {
        console.error('Failed to load analytics:', err);
      } finally {
        loading = false;
      }
    }
  
    let filteredPositions = $derived(
      tradeFilter === 'all' ? positions
      : positions.filter(p => p.status === tradeFilter)
    );
  
    // Computed stats
    let totalNetPnl = $derived(overview?.total_net_pnl || 0);
    let totalFunding = $derived(overview?.total_funding_earned || 0);
    let totalFees = $derived(overview?.total_fees_paid || 0);
    let totalClosePnl = $derived(overview?.total_close_pnl || 0);
    let winRate = $derived(overview?.win_rate || 0);
    let totalPositions = $derived(overview?.total_positions || 0);
    let openPositions = $derived(overview?.open_positions || 0);
    let closedPositions = $derived(overview?.closed_positions || 0);
  
    // Chart dimensions
    let chartWidth = $state(800);
    let chartHeight = 200;
  
    onMount(() => {
      loadData();
      // Responsive chart width
      const updateWidth = () => {
        chartWidth = Math.min(window.innerWidth - 80, 1200);
      };
      updateWidth();
      window.addEventListener('resize', updateWidth);
      return () => window.removeEventListener('resize', updateWidth);
    });
  
    // SVG chart helpers
    function getEquityPath(data, width, height) {
      if (data.length < 2) return '';
      const values = data.map(d => d.total_balance);
      const min = Math.min(...values) * 0.995;
      const max = Math.max(...values) * 1.005;
      const range = max - min || 1;
  
      const points = data.map((d, i) => {
        const x = (i / (data.length - 1)) * width;
        const y = height - ((d.total_balance - min) / range) * height;
        return `${x},${y}`;
      });
  
      return `M${points.join(' L')}`;
    }
  
    function getEquityArea(data, width, height) {
      if (data.length < 2) return '';
      const path = getEquityPath(data, width, height);
      return `${path} L${width},${height} L0,${height} Z`;
    }
  
    function getPnlBars(data, width, height) {
      if (data.length === 0) return [];
      const values = data.map(d => d.net_pnl || 0);
      const maxAbs = Math.max(...values.map(Math.abs), 0.01);
      const barWidth = Math.max((width / data.length) - 2, 4);
      const midY = height / 2;
  
      return data.map((d, i) => {
        const val = d.net_pnl || 0;
        const barHeight = (Math.abs(val) / maxAbs) * midY;
        const x = (i / data.length) * width + 1;
        const y = val >= 0 ? midY - barHeight : midY;
  
        return {
          x,
          y,
          width: barWidth,
          height: barHeight,
          value: val,
          date: d.date,
          positive: val >= 0,
        };
      });
    }
  
    function formatDate(dateStr) {
      if (!dateStr) return '—';
      const d = new Date(dateStr);
      return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
    }
  
    function formatDateTime(dateStr) {
      if (!dateStr) return '—';
      const d = new Date(dateStr);
      return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    }
  </script>
  
  <svelte:head>
    <title>Analytics — Funding Arbitrage</title>
  </svelte:head>
  
  <div class="max-w-[1400px] mx-auto p-4 md:p-6">
    <!-- Header -->
    <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-6 pb-5 border-b border-border gap-3">
      <div class="flex items-center gap-4">
        <a href="/" class="w-10 h-10 bg-gradient-to-br from-green to-blue rounded-[10px] flex items-center justify-center font-bold text-lg text-bg tracking-tighter shrink-0 hover:opacity-80 transition-opacity">δ</a>
        <h1 class="text-base md:text-xl font-semibold tracking-tight">
          Analytics <span class="text-text-dim font-normal">· Performance Dashboard</span>
        </h1>
      </div>
      <div class="flex items-center gap-2">
        <select class="bg-surface border border-border rounded-lg px-3 py-2 text-xs font-mono text-text-dim outline-none cursor-pointer"
          bind:value={days} onchange={loadData}>
          <option value={7}>7 days</option>
          <option value={14}>14 days</option>
          <option value={30}>30 days</option>
          <option value={90}>90 days</option>
          <option value={365}>1 year</option>
        </select>
        <button class="px-3 py-2 rounded-lg text-xs font-mono border border-border text-text-dim bg-surface-2 hover:border-border-active hover:text-text transition-all cursor-pointer"
          onclick={loadData}>
          ↻ Refresh
        </button>
        <button
          class="px-3 py-2 rounded-lg text-xs font-mono border border-border text-text-dim bg-surface-2 hover:border-border-active hover:text-text transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          onclick={runSync}
          disabled={syncing || !keysSet}
          title={!keysSet ? 'Set API keys first' : 'Sync position & funding history from exchanges'}
        >
          {syncing ? 'Syncing...' : '⟳ Sync History'}
        </button>
        <a href="/" class="px-3 py-2 rounded-lg text-xs font-mono border border-border text-text-dim bg-surface-2 hover:border-border-active hover:text-text transition-all">
          ← Dashboard
        </a>
      </div>
    </div>
  
    {#if syncExpanded && syncLogs.length > 0}
    <div class="bg-surface border border-border rounded-xl mb-6 overflow-hidden">
      <div class="flex items-center justify-between px-4 py-2.5 border-b border-border">
        <span class="text-xs font-semibold text-text-muted uppercase tracking-widest">Sync Log</span>
        {#if syncResult}
          <span class="text-xs font-mono text-green">
            {syncResult.positions} positions · {syncResult.funding} funding · {syncResult.unmatched} unmatched
          </span>
        {/if}
      </div>
      <div class="max-h-[150px] overflow-y-auto px-4 py-2 font-mono text-[11px] space-y-0.5">
        {#each syncLogs as log}
          <div class="{log.type === 'error' ? 'text-red' : log.type === 'success' ? 'text-green' : log.type === 'warn' ? 'text-amber' : 'text-text-muted'}">
            <span class="text-text-dim mr-2">{log.time}</span>{log.msg}
          </div>
        {/each}
      </div>
    </div>
    {/if}

    {#if loading}
      <div class="text-center py-20 text-text-muted font-mono text-sm animate-pulse">Loading analytics...</div>
    {:else}
  
    <!-- Overview Cards -->
    <div class="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3 mb-6">
      <div class="bg-surface border border-border rounded-xl p-4">
        <div class="text-[10px] uppercase tracking-widest text-text-muted font-medium mb-1">Net PnL</div>
        <div class="font-mono text-xl font-semibold tracking-tight {totalNetPnl >= 0 ? 'text-green' : 'text-red'}">
          {totalNetPnl >= 0 ? '+' : ''}${totalNetPnl.toFixed(2)}
        </div>
      </div>
      <div class="bg-surface border border-border rounded-xl p-4">
        <div class="text-[10px] uppercase tracking-widest text-text-muted font-medium mb-1">Funding Earned</div>
        <div class="font-mono text-xl font-semibold tracking-tight {totalFunding >= 0 ? 'text-green' : 'text-red'}">
          {totalFunding >= 0 ? '+' : ''}${totalFunding.toFixed(2)}
        </div>
      </div>
      <div class="bg-surface border border-border rounded-xl p-4">
        <div class="text-[10px] uppercase tracking-widest text-text-muted font-medium mb-1">Price PnL</div>
        <div class="font-mono text-xl font-semibold tracking-tight {totalClosePnl >= 0 ? 'text-green' : 'text-red'}">
          {totalClosePnl >= 0 ? '+' : ''}${totalClosePnl.toFixed(2)}
        </div>
      </div>
      <div class="bg-surface border border-border rounded-xl p-4">
        <div class="text-[10px] uppercase tracking-widest text-text-muted font-medium mb-1">Fees Paid</div>
        <div class="font-mono text-xl font-semibold tracking-tight text-red">
          -${totalFees.toFixed(2)}
        </div>
      </div>
      <div class="bg-surface border border-border rounded-xl p-4">
        <div class="text-[10px] uppercase tracking-widest text-text-muted font-medium mb-1">Win Rate</div>
        <div class="font-mono text-xl font-semibold tracking-tight {winRate >= 50 ? 'text-green' : 'text-red'}">
          {winRate}%
        </div>
        <div class="text-[10px] text-text-muted font-mono mt-0.5">{closedPositions} closed</div>
      </div>
      <div class="bg-surface border border-border rounded-xl p-4">
        <div class="text-[10px] uppercase tracking-widest text-text-muted font-medium mb-1">Positions</div>
        <div class="font-mono text-xl font-semibold tracking-tight text-text">
          {totalPositions}
        </div>
        <div class="text-[10px] text-text-muted font-mono mt-0.5">{openPositions} open</div>
      </div>
    </div>
  
    <!-- Charts Row -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
      <!-- Equity Curve -->
      <div class="bg-surface border border-border rounded-[14px] p-5">
        <div class="text-sm font-semibold mb-4">Equity Curve</div>
        {#if equityCurve.length >= 2}
          <svg viewBox="0 0 {chartWidth} {chartHeight}" class="w-full" preserveAspectRatio="none">
            <defs>
              <linearGradient id="equityGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#00e676" stop-opacity="0.3" />
                <stop offset="100%" stop-color="#00e676" stop-opacity="0.02" />
              </linearGradient>
            </defs>
            <path d={getEquityArea(equityCurve, chartWidth, chartHeight)} fill="url(#equityGrad)" />
            <path d={getEquityPath(equityCurve, chartWidth, chartHeight)} fill="none" stroke="#00e676" stroke-width="2" />
          </svg>
          <div class="flex justify-between text-[10px] font-mono text-text-muted mt-2">
            <span>{formatDate(equityCurve[0]?.captured_at)}</span>
            <span>${equityCurve[equityCurve.length - 1]?.total_balance?.toFixed(2) || '0'}</span>
            <span>{formatDate(equityCurve[equityCurve.length - 1]?.captured_at)}</span>
          </div>
        {:else}
          <div class="h-[200px] flex items-center justify-center text-xs text-text-muted font-mono">No snapshot data yet</div>
        {/if}
      </div>
  
      <!-- Daily PnL -->
      <div class="bg-surface border border-border rounded-[14px] p-5">
        <div class="text-sm font-semibold mb-4">Daily PnL</div>
        {#if dailyPnl.length > 0}
          <svg viewBox="0 0 {chartWidth} {chartHeight}" class="w-full" preserveAspectRatio="none">
            <!-- Zero line -->
            <line x1="0" y1={chartHeight / 2} x2={chartWidth} y2={chartHeight / 2} stroke="#1e2230" stroke-width="1" />
            {#each getPnlBars(dailyPnl, chartWidth, chartHeight) as bar}
              <rect
                x={bar.x}
                y={bar.y}
                width={bar.width}
                height={Math.max(bar.height, 1)}
                rx="2"
                fill={bar.positive ? '#00e676' : '#ff5252'}
                opacity="0.8"
              />
            {/each}
          </svg>
          <div class="flex justify-between text-[10px] font-mono text-text-muted mt-2">
            <span>{formatDate(dailyPnl[dailyPnl.length - 1]?.date)}</span>
            <span>{formatDate(dailyPnl[0]?.date)}</span>
          </div>
        {:else}
          <div class="h-[200px] flex items-center justify-center text-xs text-text-muted font-mono">No closed positions yet</div>
        {/if}
      </div>
    </div>
  
    <!-- Best Pairs -->
    <div class="bg-surface border border-border rounded-[14px] overflow-hidden mb-6">
      <div class="px-5 py-4 border-b border-border">
        <div class="text-sm font-semibold">Best Performing Pairs</div>
      </div>
      {#if bestPairs.length > 0}
        <div class="overflow-x-auto custom-scroll">
          <table class="w-full border-collapse min-w-[700px]">
            <thead>
              <tr class="bg-surface-2">
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Pair</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Trades</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Net PnL</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Funding</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Fees</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Avg Hold</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Fund/hr</th>
              </tr>
            </thead>
            <tbody>
              {#each bestPairs as pair}
                <tr class="border-b border-border hover:bg-surface-2 transition-colors">
                  <td class="px-4 py-3 font-mono text-sm font-medium text-text">{pair.pair}</td>
                  <td class="px-4 py-3 font-mono text-xs text-text-dim">
                    {pair.total_trades}
                    <span class="text-text-muted">({pair.open_trades} open)</span>
                  </td>
                  <td class="px-4 py-3 font-mono text-xs font-medium {(pair.total_net_pnl || 0) >= 0 ? 'text-green' : 'text-red'}">
                    {(pair.total_net_pnl || 0) >= 0 ? '+' : ''}{(pair.total_net_pnl || 0).toFixed(4)}
                  </td>
                  <td class="px-4 py-3 font-mono text-xs {(pair.total_funding_earned || 0) >= 0 ? 'text-green' : 'text-red'}">
                    {(pair.total_funding_earned || 0) >= 0 ? '+' : ''}{(pair.total_funding_earned || 0).toFixed(4)}
                  </td>
                  <td class="px-4 py-3 font-mono text-xs text-red">
                    -{(pair.total_fees_paid || 0).toFixed(4)}
                  </td>
                  <td class="px-4 py-3 font-mono text-xs text-text-dim">
                    {pair.avg_hold_hours ? pair.avg_hold_hours.toFixed(1) + 'h' : '—'}
                  </td>
                  <td class="px-4 py-3 font-mono text-xs {(pair.avg_funding_per_hour || 0) >= 0 ? 'text-green' : 'text-red'}">
                    {pair.avg_funding_per_hour ? pair.avg_funding_per_hour.toFixed(6) : '—'}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <div class="px-5 py-10 text-center text-xs text-text-muted font-mono">No position data yet</div>
      {/if}
    </div>
  
    <!-- Position History -->
    <div class="bg-surface border border-border rounded-[14px] overflow-hidden mb-6">
      <div class="flex items-center justify-between px-5 py-4 border-b border-border">
        <div class="text-sm font-semibold flex items-center gap-2.5">
          Position History
          <span class="bg-blue-dim text-blue text-[11px] px-2 py-0.5 rounded font-mono font-medium">{filteredPositions.length}</span>
        </div>
        <div class="flex gap-2">
          {#each ['all', 'open', 'closed'] as f}
            <button
              class="px-3 py-1.5 rounded-md text-xs font-mono border transition-all cursor-pointer
                {tradeFilter === f ? 'border-blue text-blue bg-blue-dim' : 'border-border text-text-dim bg-surface-2 hover:border-border-active hover:text-text'}"
              onclick={() => tradeFilter = f}
            >
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </button>
          {/each}
        </div>
      </div>
      {#if filteredPositions.length > 0}
        <div class="overflow-x-auto custom-scroll max-h-[400px]">
          <table class="w-full border-collapse min-w-[900px]">
            <thead>
              <tr class="bg-surface-2 sticky top-0">
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Pair</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Status</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Direction</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Notional</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Lev</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Close PnL</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Funding</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Fees</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Net PnL</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Opened</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Closed</th>
              </tr>
            </thead>
            <tbody>
              {#each filteredPositions as pos}
                <tr class="border-b border-border hover:bg-surface-2 transition-colors">
                  <td class="px-4 py-3 font-mono text-sm font-medium text-text">{pos.pair}</td>
                  <td class="px-4 py-3">
                    <span class="text-[10px] font-mono font-medium px-1.5 py-0.5 rounded
                      {pos.status === 'open' ? 'text-green bg-green-dim' : 'text-text-dim bg-surface-2'}">
                      {pos.status.toUpperCase()}
                    </span>
                  </td>
                  <td class="px-4 py-3 font-mono text-[11px]">
                    <span class="{pos.bybit_side === 'LONG' ? 'text-green' : 'text-red'}">BB:{pos.bybit_side}</span>
                    <span class="text-text-muted mx-1">/</span>
                    <span class="{pos.binance_side === 'LONG' ? 'text-green' : 'text-red'}">BN:{pos.binance_side}</span>
                  </td>
                  <td class="px-4 py-3 font-mono text-xs text-text">${(pos.notional || 0).toFixed(2)}</td>
                  <td class="px-4 py-3 font-mono text-xs text-text-dim">{pos.leverage}x</td>
                  <td class="px-4 py-3 font-mono text-xs {(pos.close_pnl || 0) >= 0 ? 'text-green' : 'text-red'}">
                    {(pos.close_pnl || 0) >= 0 ? '+' : ''}{(pos.close_pnl || 0).toFixed(4)}
                  </td>
                  <td class="px-4 py-3 font-mono text-xs {(pos.total_funding || 0) >= 0 ? 'text-green' : 'text-red'}">
                    {(pos.total_funding || 0) >= 0 ? '+' : ''}{(pos.total_funding || 0).toFixed(4)}
                  </td>
                  <td class="px-4 py-3 font-mono text-xs text-red">
                    -{(pos.total_fees || 0).toFixed(4)}
                  </td>
                  <td class="px-4 py-3 font-mono text-xs font-medium {(pos.net_pnl || 0) >= 0 ? 'text-green' : 'text-red'}">
                    {(pos.net_pnl || 0) >= 0 ? '+' : ''}{(pos.net_pnl || 0).toFixed(4)}
                  </td>
                  <td class="px-4 py-3 font-mono text-[11px] text-text-dim">{formatDateTime(pos.opened_at)}</td>
                  <td class="px-4 py-3 font-mono text-[11px] text-text-dim">{pos.closed_at ? formatDateTime(pos.closed_at) : '—'}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <div class="px-5 py-10 text-center text-xs text-text-muted font-mono">No positions found</div>
      {/if}
    </div>
  
    <!-- Funding Summary by Symbol -->
    <div class="bg-surface border border-border rounded-[14px] overflow-hidden">
      <div class="px-5 py-4 border-b border-border">
        <div class="text-sm font-semibold">Funding Summary by Day</div>
      </div>
      {#if fundingSummary.length > 0}
        <div class="overflow-x-auto custom-scroll max-h-[300px]">
          <table class="w-full border-collapse">
            <thead>
              <tr class="bg-surface-2 sticky top-0">
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Date</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Symbol</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Total Funding</th>
                <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Payments</th>
              </tr>
            </thead>
            <tbody>
              {#each fundingSummary as row}
                <tr class="border-b border-border hover:bg-surface-2 transition-colors">
                  <td class="px-4 py-2.5 font-mono text-xs text-text-dim">{row.date}</td>
                  <td class="px-4 py-2.5 font-mono text-xs text-text">{row.symbol}</td>
                  <td class="px-4 py-2.5 font-mono text-xs font-medium {(row.total_funding || 0) >= 0 ? 'text-green' : 'text-red'}">
                    {(row.total_funding || 0) >= 0 ? '+' : ''}{(row.total_funding || 0).toFixed(6)}
                  </td>
                  <td class="px-4 py-2.5 font-mono text-xs text-text-dim">{row.payment_count}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <div class="px-5 py-10 text-center text-xs text-text-muted font-mono">No funding data yet</div>
      {/if}
    </div>
  
    {/if}
  </div>