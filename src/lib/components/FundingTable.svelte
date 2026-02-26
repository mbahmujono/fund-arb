<script>
    import { opportunities, selectedIndex, direction, addLog } from '$lib/store.js';
  
    let filter = $state('all');
    let opps = $derived($opportunities);
    let selIdx = $derived($selectedIndex);
  
    let filtered = $derived(
      filter === 'high' ? opps.filter(o => o.hourlySpread > 0.005)
      : filter === 'safe' ? opps.filter(o => o.volume > 400)
      : opps
    );
  
    function selectPair(i) {
      selectedIndex.set(i);
      const o = opps[i];
      direction.set(o.bybitHourly > o.binanceHourly ? 'short' : 'long');
      addLog(`Selected ${o.pair} — hourly spread ${o.hourlySpread.toFixed(4)}%`, 'info');
    }
  
    function setFilter(f) {
      filter = f;
    }
</script>

<div class="bg-surface border border-border rounded-[14px] overflow-hidden">
  <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between px-5 py-4 border-b border-border gap-3">
    <div class="text-sm font-semibold flex items-center gap-2.5">
      Funding Rate Opportunities
      <span class="bg-blue-dim text-blue text-[11px] px-2 py-0.5 rounded font-mono font-medium">{filtered.length} pairs</span>
    </div>
    <div class="flex gap-2">
      {#each ['all', 'high', 'safe'] as f}
        <button
          class="px-3 py-1.5 rounded-md text-xs font-mono border transition-all cursor-pointer
            {filter === f ? 'border-blue text-blue bg-blue-dim' : 'border-border text-text-dim bg-surface-2 hover:border-border-active hover:text-text'}"
          onclick={() => setFilter(f)}
        >
          {f === 'all' ? 'All' : f === 'high' ? 'High Spread' : 'Low Risk'}
        </button>
      {/each}
    </div>
  </div>

  <div class="max-h-[460px] overflow-y-auto overflow-x-auto custom-scroll">
    <table class="w-full border-collapse min-w-[700px]">
      <thead>
        <tr class="bg-surface-2 sticky top-0">
          <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Pair</th>
          <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Bybit Rate</th>
          <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Binance Rate</th>
          <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border hidden md:table-cell">Hourly Rate</th>
          <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">Spread /hr</th>
          <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border hidden lg:table-cell">Direction</th>
          <th class="text-left px-4 py-2.5 text-[10px] uppercase tracking-[1.5px] text-text-muted font-medium border-b border-border">APR</th>
        </tr>
      </thead>
      <tbody>
        {#each filtered as o, i}
          <tr
            class="border-b border-border cursor-pointer transition-colors hover:bg-surface-2
              {selIdx === i ? 'bg-blue-dim' : ''}"
            onclick={() => selectPair(i)}
          >
            <td class="px-4 py-3 font-mono text-sm">
              <div class="flex items-center gap-2">
                <div class="w-7 h-7 rounded-full bg-surface-2 border border-border flex items-center justify-center text-[11px] font-bold text-text-dim shrink-0">{o.sym}</div>
                <div>
                  <div class="font-medium text-text">{o.pair}</div>
                  <div class="text-text-muted text-[11px]">{o.volume}M vol</div>
                </div>
              </div>
            </td>
            <td class="px-4 py-3 font-mono text-xs">
              <div class="{o.bybitRate >= 0 ? 'text-green' : 'text-red'}">
                {o.bybitRate >= 0 ? '+' : ''}{o.bybitRate.toFixed(4)}%
              </div>
              <div class="text-text-muted text-[10px]">{o.bybitIntervalH}h</div>
            </td>
            <td class="px-4 py-3 font-mono text-xs">
              <div class="{o.binanceRate >= 0 ? 'text-green' : 'text-red'}">
                {o.binanceRate >= 0 ? '+' : ''}{o.binanceRate.toFixed(4)}%
              </div>
              <div class="text-text-muted text-[10px]">{o.binanceIntervalH}h</div>
            </td>
            <td class="px-4 py-3 font-mono text-xs hidden md:table-cell">
              <div class="flex gap-3">
                <div>
                  <span class="text-text-muted text-[10px]">BB </span>
                  <span class="{o.bybitHourly >= 0 ? 'text-green' : 'text-red'}">{o.bybitHourly >= 0 ? '+' : ''}{o.bybitHourly.toFixed(4)}%</span>
                </div>
                <div>
                  <span class="text-text-muted text-[10px]">BN </span>
                  <span class="{o.binanceHourly >= 0 ? 'text-green' : 'text-red'}">{o.binanceHourly >= 0 ? '+' : ''}{o.binanceHourly.toFixed(4)}%</span>
                </div>
              </div>
            </td>
            <td class="px-4 py-3 font-mono text-sm">
              <div class="flex items-center gap-2">
                <span class="text-green">{o.hourlySpread.toFixed(4)}%</span>
                <div class="w-15 h-1 bg-surface-2 rounded-full overflow-hidden hidden sm:block">
                  <div class="h-full bg-green rounded-full" style="width: {Math.min(o.hourlySpread / 0.02 * 100, 100)}%"></div>
                </div>
              </div>
            </td>
            <td class="px-4 py-3 font-mono text-[11px] text-text-dim hidden lg:table-cell">{o.direction.label}</td>
            <td class="px-4 py-3 font-mono text-sm text-green">{o.apr.toFixed(1)}%</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>