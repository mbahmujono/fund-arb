<script>
  import { onMount } from 'svelte';
  import { sseConnected, sseError } from '$lib/store.js';

  let connected = $derived($sseConnected);

  let hourCountdown = $state('--:--');
  let settlementCountdown = $state('--:--:--');

  function updateCountdown() {
    const now = new Date();

    // Next hour
    const nextHour = new Date(now);
    nextHour.setHours(nextHour.getHours() + 1, 0, 0, 0);
    const hourDiff = nextHour - now;
    const hm = Math.floor(hourDiff / 60000);
    const hs = Math.floor((hourDiff % 60000) / 1000);
    hourCountdown = `${hm.toString().padStart(2, '0')}:${hs.toString().padStart(2, '0')}`;

    // Next 4h settlement
    const utcH = now.getUTCHours();
    const nextSettlement = Math.ceil((utcH + 1) / 4) * 4;
    const nextSettle = new Date(now);
    if (nextSettlement >= 24) {
      nextSettle.setUTCDate(nextSettle.getUTCDate() + 1);
      nextSettle.setUTCHours(0, 0, 0, 0);
    } else {
      nextSettle.setUTCHours(nextSettlement, 0, 0, 0);
    }
    const settleDiff = nextSettle - now;
    const sh = Math.floor(settleDiff / 3600000);
    const sm = Math.floor((settleDiff % 3600000) / 60000);
    const ss = Math.floor((settleDiff % 60000) / 1000);
    settlementCountdown = `${sh.toString().padStart(2, '0')}:${sm.toString().padStart(2, '0')}:${ss.toString().padStart(2, '0')}`;
  }

  onMount(() => {
    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  });
</script>

<header class="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-6 md:mb-8 pb-5 border-b border-border gap-3">
  <div class="flex items-center gap-4">
    <div class="w-10 h-10 bg-gradient-to-br from-green to-blue rounded-[10px] flex items-center justify-center font-bold text-lg text-bg tracking-tighter shrink-0">δ</div>
    <h1 class="text-base md:text-xl font-semibold tracking-tight">
      Funding Arbitrage <span class="text-text-dim font-normal">· Bybit × Binance</span>
    </h1>
  </div>
  <div class="flex flex-wrap items-center gap-2">
    <!-- Analytics link -->
    <a href="/analytics" class="flex items-center gap-2 bg-surface border border-border rounded-lg px-3 py-2 text-xs font-mono text-text-dim hover:border-border-active hover:text-text transition-all">
      📊 Analytics
    </a>

    <!-- Next hour -->
    <div class="flex items-center gap-2 bg-surface border border-border rounded-lg px-3 py-2 text-xs font-mono">
      <span class="text-text-muted">1h</span>
      <span class="text-amber font-semibold">{hourCountdown}</span>
    </div>

    <!-- Next 4h settlement -->
    <div class="flex items-center gap-2 bg-surface border border-border rounded-lg px-3 py-2 text-xs font-mono">
      <span class="text-text-muted">4h</span>
      <span class="text-green font-semibold">{settlementCountdown}</span>
    </div>

    <!-- SSE connection status -->
    <div class="flex items-center gap-2 bg-surface border border-border rounded-lg px-3 py-2 text-xs font-mono {connected ? 'text-green' : 'text-red'}">
      <div class="w-2 h-2 rounded-full {connected ? 'bg-green shadow-[0_0_8px_var(--color-green)] animate-pulse' : 'bg-red'}"></div>
      <span>{connected ? 'Live' : 'Offline'}</span>
    </div>
  </div>
</header>
