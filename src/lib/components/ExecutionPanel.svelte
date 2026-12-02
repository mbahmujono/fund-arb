<script>
  import { selectedPair, direction, tradeInputs, apiKeys, feeConfig, addLog } from '$lib/store.js';
  import { API_BASE } from '$lib/config.js';
  import PreflightPanel from '$lib/components/PreflightPanel.svelte';

  let { onConnectKeys } = $props();

  let pair = $derived($selectedPair);
  let dir = $derived($direction);
  let inputs = $derived($tradeInputs);
  let keys = $derived($apiKeys);
  let executing = $state(false);
  let checking = $state(false);
  let preflightChecks = $state([]);
  let preflightVisible = $state(false);
  let preflightPassed = $state(false);
  let adjustedSize = $state(null);

  let keysSet = $derived(
    keys.bybitKey && keys.bybitSecret && keys.binanceKey && keys.binanceSecret
  );

  let execSize = $derived(adjustedSize || inputs.size);

  // Reset preflight only when the selected COIN changes, not on every 10s rate refresh.
  let pairSymbol = $derived(pair?.symbol ?? null);
  $effect(() => {
    if (pairSymbol) {
      preflightChecks = [];
      preflightVisible = false;
      preflightPassed = false;
      adjustedSize = null;
    }
  });

  function setDirection(d) { direction.set(d); }
  function updateInput(field, value) {
    tradeInputs.update(i => ({ ...i, [field]: parseFloat(value) || 0 }));
  }

  let bybitSide = $derived(dir === 'long' ? 'LONG' : 'SHORT');
  let binanceSide = $derived(dir === 'long' ? 'SHORT' : 'LONG');
  // Signed: what THIS direction earns per hour (negative = you pay).
  let spread = $derived(!pair ? 0
    : bybitSide === 'SHORT' ? pair.bybitHourly - pair.binanceHourly
    : pair.binanceHourly - pair.bybitHourly);

  let feeRates = $derived($feeConfig);
  let bybitFee = $derived(inputs.size * feeRates.bybitTaker);
  let binanceFee = $derived(inputs.size * feeRates.binanceTaker);
  let totalFees = $derived(bybitFee + binanceFee);          // entry only
  let roundTripFees = $derived(totalFees * 2);              // entry + exit, both exchanges
  let fundingPerHour = $derived(inputs.size * spread / 100);
  let profit = $derived(fundingPerHour);                    // funding per hour, before fees
  let profit24h = $derived(fundingPerHour * 24 - roundTripFees);

  let btnLabel = $derived(
    !keysSet ? '🔑 Connect API Keys'
    : !pair ? 'Select a Pair to Execute'
    : checking ? '🔍 Running Checks...'
    : executing ? '⏳ Executing...'
    : preflightChecks.length === 0 ? `🔍 Check ${pair.pair}`
    : preflightPassed ? `⚡ Execute ${pair.pair} ${adjustedSize !== inputs.size ? `($${adjustedSize})` : ''}`
    : `🔍 Re-check ${pair.pair}`
  );

  let btnDisabled = $derived(executing || checking || (!keysSet ? false : !pair));

  let btnClass = $derived(
    !keysSet ? 'bg-amber text-bg'
    : !pair ? 'bg-surface-2 text-text-muted cursor-not-allowed'
    : checking ? 'bg-blue text-bg'
    : executing ? 'bg-amber text-bg'
    : preflightPassed ? 'bg-gradient-to-br from-[#00c853] to-green text-bg shadow-[0_4px_20px_var(--color-green-dim)] hover:shadow-[0_6px_30px_var(--color-green-dim)] hover:-translate-y-0.5'
    : preflightChecks.length > 0 ? 'bg-red-dim text-red border border-red/30'
    : 'bg-blue text-bg'
  );

  async function runChecks() {
    if (!pair) return;
    checking = true;
    preflightVisible = true;
    preflightChecks = [];
    addLog(`Running preflight checks for ${pair.pair}...`, 'info');

    try {
      const res = await fetch(`${API_BASE}/execute/preflight`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: pair.symbol,
          pair: pair.pair,
          price: pair.price,
          bybitHourly: pair.bybitHourly,
          binanceHourly: pair.binanceHourly,
          hourlySpread: pair.hourlySpread,
          bybitSide,
          binanceSide,
          size: inputs.size,
          leverage: inputs.leverage,
          feeConfig: feeRates,
        }),
      });

      const result = await res.json();
      preflightChecks = result.checks;
      preflightPassed = result.pass;
      adjustedSize = result.adjustedSize;

      if (result.pass) {
        addLog(`Preflight PASSED — APR: ${result.annualizedApr.toFixed(1)}% | Break-even: ${result.breakEvenHours}h`, 'success');
        if (result.adjustedSize < inputs.size) {
          addLog(`Size adjusted: $${inputs.size} → $${result.adjustedSize} (liquidity)`, 'warn');
        }
      } else {
        const failed = result.checks.filter(c => !c.pass).map(c => c.name).join(', ');
        addLog(`Preflight FAILED: ${failed}`, 'error');
      }
    } catch (err) {
      addLog(`Preflight error: ${err.message}`, 'error');
      preflightPassed = false;
    } finally {
      checking = false;
    }
  }

  function handleClick() {
    if (!keysSet) { onConnectKeys(); return; }
    if (!pair || executing || checking) return;
    if (!preflightPassed || preflightChecks.length === 0) { runChecks(); return; }
    execute();
  }

  async function execute() {
    executing = true;
    addLog(`═══════════════════════════════════`, 'info');
    addLog(`EXECUTING ${pair.pair} — $${execSize} × ${inputs.leverage}x`, 'warn');
    addLog(`═══════════════════════════════════`, 'info');

    try {
      const res = await fetch(`${API_BASE}/execute/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: pair.symbol,
          pair: pair.pair,
          price: pair.price,
          bybitSide,
          binanceSide,
          size: execSize,
          leverage: inputs.leverage,
          feeConfig: feeRates,
        }),
      });

      const result = await res.json();

      // Replay server logs
      for (const entry of result.logs || []) {
        addLog(entry.msg, entry.type);
      }

      if (result.success) {
        addLog(`═══════════════════════════════════`, 'success');
        addLog(`✓ POSITION ACTIVE — ${pair.pair}`, 'success');
        if (result.hedged) addLog(`  Hedged ${result.hedgeQty} due to fill mismatch`, 'warn');
        addLog(`═══════════════════════════════════`, 'success');
        // Trigger refresh so SSE picks up new position
        fetch(`${API_BASE}/refresh`, { method: 'POST' }).catch(() => {});
      } else {
        addLog(`EXECUTION FAILED: ${result.error || 'check logs above'}`, 'error');
      }
    } catch (err) {
      addLog(`FATAL ERROR: ${err.message}`, 'error');
    } finally {
      executing = false;
      preflightChecks = [];
      preflightVisible = false;
      preflightPassed = false;
      adjustedSize = null;
    }
  }
</script>

<div class="bg-surface border border-border rounded-[14px] p-5">
  <div class="text-sm font-semibold mb-5 flex items-center gap-2">
    <div class="w-5 h-5 bg-amber-dim rounded-[5px] flex items-center justify-center text-[11px]">⚡</div>
    Manual Execution
    {#if keysSet}
      <span class="text-[10px] font-mono text-green bg-green-dim px-1.5 py-0.5 rounded ml-auto">KEYS SET</span>
    {:else}
      <span class="text-[10px] font-mono text-red bg-red-dim px-1.5 py-0.5 rounded ml-auto">NO KEYS</span>
    {/if}
  </div>

  <div class="mb-3.5">
    <label class="text-[11px] uppercase tracking-[1px] text-text-muted font-medium mb-1.5 block">Selected Pair</label>
    <input type="text" class="w-full bg-bg border border-border rounded-lg px-3.5 py-2.5 text-text font-mono text-sm outline-none focus:border-blue transition-colors"
      value={pair ? pair.pair : ''} placeholder="Click a row to select..." readonly>
  </div>

  {#if pair}
    <div class="mb-3.5 p-3 bg-surface-2 rounded-lg border border-border">
      <div class="flex justify-between text-xs font-mono mb-1">
        <span class="text-text-muted">Bybit hourly</span>
        <span class="{pair.bybitHourly >= 0 ? 'text-green' : 'text-red'}">{pair.bybitHourly >= 0 ? '+' : ''}{pair.bybitHourly.toFixed(4)}% / {pair.bybitIntervalH}h</span>
      </div>
      <div class="flex justify-between text-xs font-mono mb-1">
        <span class="text-text-muted">Binance hourly</span>
        <span class="{pair.binanceHourly >= 0 ? 'text-green' : 'text-red'}">{pair.binanceHourly >= 0 ? '+' : ''}{pair.binanceHourly.toFixed(4)}% / {pair.binanceIntervalH}h</span>
      </div>
      <div class="flex justify-between text-xs font-mono border-t border-border pt-1 mt-1">
        <span class="text-text-muted">Hourly spread</span>
        <span class="{spread > 0 ? 'text-green' : 'text-red'} font-medium">{spread.toFixed(4)}%</span>
      </div>
    </div>
  {/if}

  <div class="mb-3.5">
    <label class="text-[11px] uppercase tracking-[1px] text-text-muted font-medium mb-1.5 block">Direction</label>
    <div class="grid grid-cols-2 rounded-lg overflow-hidden border border-border">
      <button class="py-2.5 font-mono text-xs font-medium text-center border-r border-border transition-all cursor-pointer
        {dir === 'long' ? 'bg-green-dim text-green' : 'bg-bg text-text-dim'}"
        onclick={() => setDirection('long')}>LONG Bybit</button>
      <button class="py-2.5 font-mono text-xs font-medium text-center transition-all cursor-pointer
        {dir === 'short' ? 'bg-red-dim text-red' : 'bg-bg text-text-dim'}"
        onclick={() => setDirection('short')}>SHORT Bybit</button>
    </div>
  </div>

  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mb-3.5">
    <div>
      <label class="text-[11px] uppercase tracking-[1px] text-text-muted font-medium mb-1.5 block">Size (USDT)</label>
      <input type="number" class="w-full bg-bg border border-border rounded-lg px-3.5 py-2.5 text-text font-mono text-sm outline-none focus:border-blue transition-colors"
        value={inputs.size} oninput={(e) => updateInput('size', e.target.value)}>
    </div>
    <div>
      <label class="text-[11px] uppercase tracking-[1px] text-text-muted font-medium mb-1.5 block">Leverage</label>
      <input type="number" class="w-full bg-bg border border-border rounded-lg px-3.5 py-2.5 text-text font-mono text-sm outline-none focus:border-blue transition-colors"
        value={inputs.leverage} min="1" max="20" oninput={(e) => updateInput('leverage', e.target.value)}>
    </div>
  </div>

  <button
    class="w-full py-3.5 rounded-[10px] text-sm font-semibold tracking-wide transition-all mt-1.5 cursor-pointer {btnClass}"
    onclick={handleClick}
    disabled={btnDisabled}
  >
    {btnLabel}
  </button>

  <PreflightPanel checks={preflightChecks} visible={preflightVisible} />

  {#if pair}
    <div class="mt-4 pt-4 border-t border-border">
      <div class="text-xs font-semibold mb-3 text-text-dim">Trade Preview</div>
      <div class="space-y-2">
        <div class="flex justify-between items-center text-xs">
          <span class="text-text-dim">Bybit Side</span>
          <span class="font-mono font-medium {bybitSide === 'LONG' ? 'text-green' : 'text-red'}">{bybitSide} {pair.pair}</span>
        </div>
        <div class="flex justify-between items-center text-xs">
          <span class="text-text-dim">Binance Side</span>
          <span class="font-mono font-medium {binanceSide === 'LONG' ? 'text-green' : 'text-red'}">{binanceSide} {pair.pair}</span>
        </div>
        <div class="flex justify-between items-center text-xs border-t border-border pt-2">
          <span class="text-text-dim">Hourly Spread</span>
          <span class="font-mono font-medium {spread > 0 ? 'text-green' : 'text-red'}">{spread.toFixed(4)}%</span>
        </div>
        <div class="flex justify-between items-center text-xs">
          <span class="text-text-dim">Funding / hr</span>
          <span class="font-mono font-medium {profit > 0 ? 'text-green' : 'text-red'}">${profit.toFixed(2)}</span>
        </div>
        <div class="flex justify-between items-center text-xs">
          <span class="text-text-dim">Net after 24h (all fees)</span>
          <span class="font-mono font-medium {profit24h > 0 ? 'text-green' : 'text-red'}">${profit24h.toFixed(2)}</span>
        </div>
        <div class="flex justify-between items-center text-xs border-t border-border pt-2">
          <span class="text-text-dim">Bybit Fee (0.055%)</span>
          <span class="font-mono font-medium text-red">-${bybitFee.toFixed(4)}</span>
        </div>
        <div class="flex justify-between items-center text-xs">
          <span class="text-text-dim">Binance Fee (0.050%)</span>
          <span class="font-mono font-medium text-red">-${binanceFee.toFixed(4)}</span>
        </div>
        <div class="flex justify-between items-center text-xs">
          <span class="text-text-dim">Total Entry Fees</span>
          <span class="font-mono font-medium text-red">-${totalFees.toFixed(4)}</span>
        </div>
        <div class="flex justify-between items-center text-xs">
          <span class="text-text-dim">Exit Fees (est.)</span>
          <span class="font-mono font-medium text-red">-${totalFees.toFixed(4)}</span>
        </div>
        <div class="flex justify-between items-center text-xs border-t border-border pt-2">
          <span class="text-text-dim">Break-even</span>
          <span class="font-mono font-medium text-amber">
            {#if profit > 0}
              {Math.ceil(roundTripFees / profit)}h
            {:else}
              —
            {/if}
          </span>
        </div>
      </div>
    </div>
  {/if}
</div>
