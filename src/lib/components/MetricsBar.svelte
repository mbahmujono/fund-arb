<script>
  import { opportunities, positions, balances } from '$lib/store.js';

  let opps = $derived($opportunities);
  let pos = $derived($positions);
  let bal = $derived($balances);

  let count = $derived(opps.filter(o => o.hourlySpread > 0.001).length);
  let best = $derived(opps[0] || null);
  let bestSpread = $derived(best ? best.hourlySpread.toFixed(4) : '0.0000');
  let bestApr = $derived(best ? best.apr.toFixed(1) : '0.0');
  let bestPair = $derived(best ? best.pair : '—');

  let totalDeployed = $derived(pos.reduce((s, p) => s + p.notional, 0));
  let posCount = $derived(pos.filter(p => p.isDeltaNeutral).length);
  let binanceUnrealizedPnl = $derived(
    pos.reduce((s, p) => s + (p.binance?.unrealisedPnl || 0), 0)
  );
  let binanceEquity = $derived(bal.binanceBalance + binanceUnrealizedPnl);
</script>

<div class="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
  <div class="bg-surface border border-border rounded-xl p-5 hover:border-border-active transition-colors">
    <div class="text-[11px] uppercase tracking-widest text-text-muted font-medium mb-2">Active Opportunities</div>
    <div class="font-mono text-2xl font-semibold text-blue tracking-tight">{count}</div>
    <div class="text-xs text-text-dim mt-1 font-mono">hourly spread &gt; 0.001%</div>
  </div>
  <div class="bg-surface border border-border rounded-xl p-5 hover:border-border-active transition-colors">
    <div class="text-[11px] uppercase tracking-widest text-text-muted font-medium mb-2">Best Spread /hr</div>
    <div class="font-mono text-2xl font-semibold text-green tracking-tight">+{bestSpread}%</div>
    <div class="text-xs text-text-dim mt-1 font-mono">{bestPair}</div>
  </div>
  <div class="bg-surface border border-border rounded-xl p-5 hover:border-border-active transition-colors">
    <div class="text-[11px] uppercase tracking-widest text-text-muted font-medium mb-2">Total Deployed</div>
    <div class="font-mono text-2xl font-semibold text-amber tracking-tight">${totalDeployed.toFixed(2)}</div>
    <div class="text-xs text-text-dim mt-1 font-mono">across {posCount} delta-neutral</div>
  </div>
  <div class="bg-surface border border-border rounded-xl p-5 hover:border-border-active transition-colors">
    <div class="text-[11px] uppercase tracking-widest text-text-muted font-medium mb-2">Margin Balance</div>
    <div class="font-mono text-2xl font-semibold text-text tracking-tight">${bal.totalBalance.toFixed(2)}</div>
    <div class="text-xs text-text-dim mt-1 font-mono">
      <span class="text-amber">BB: ${bal.bybitBalance.toFixed(2)}</span>
      <span class="text-text-muted mx-1">·</span>
      <span class="text-[#f0b90b]">
        BN: ${binanceEquity.toFixed(2)}
        {#if binanceUnrealizedPnl !== 0}
          <span class="{binanceUnrealizedPnl >= 0 ? 'text-green' : 'text-red'} text-[10px]">
            ({binanceUnrealizedPnl >= 0 ? '+' : ''}{binanceUnrealizedPnl.toFixed(2)})
          </span>
        {/if}
      </span>
    </div>
  </div>
</div>