<script>
    import { onMount } from 'svelte';
    import { positions, positionsLoading, apiKeys, balances, positionOpenTimes, feeConfig, closeSettings, addLog } from '$lib/store.js';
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

    let lastSnapshotTime = $state(null);

    async function refreshPositions() {
      if (!keysSet) return;
      positionsLoading.set(true);
  
      try {
        const { getBybitPositions, getBybitBalance } = await import('$lib/services/bybit.js');
        const { getBinancePositions, getBinanceIncomeHistory, getBinanceBalance } = await import('$lib/services/binance.js');

        // Fetch balances
        try {
          const [bybitBal, binanceBal] = await Promise.all([
            getBybitBalance(keys.bybitKey, keys.bybitSecret),
            getBinanceBalance(keys.binanceKey, keys.binanceSecret),
          ]);

          // Bybit: find USDT equity in unified account
          let bybitBalance = 0;
          if (bybitBal.list && bybitBal.list.length > 0) {
            const usdtCoin = bybitBal.list[0].coin?.find(c => c.coin === 'USDT');
            bybitBalance = parseFloat(usdtCoin?.equity || usdtCoin?.walletBalance || 0);
          }

          // Binance: find USDT balance
          let binanceBalance = 0;
          const usdtAsset = binanceBal.find(b => b.asset === 'USDT');
          if (usdtAsset) {
            binanceBalance = parseFloat(usdtAsset.balance || 0);
          }

          balances.set({
            bybitBalance,
            binanceBalance,
            totalBalance: bybitBalance + binanceBalance,
          });
        } catch (err) {
          console.warn('Balance fetch failed:', err.message);
        }
  
        const [bybitPos, binancePos] = await Promise.all([
          getBybitPositions(keys.bybitKey, keys.bybitSecret),
          getBinancePositions(keys.binanceKey, keys.binanceSecret),
        ]);
  
        // Build maps by symbol
        const bybitMap = {};
        for (const p of bybitPos) {
          bybitMap[p.symbol] = {
            symbol: p.symbol,
            side: p.side === 'Buy' ? 'LONG' : 'SHORT',
            size: parseFloat(p.size),
            entryPrice: parseFloat(p.avgPrice),
            markPrice: parseFloat(p.markPrice),
            unrealisedPnl: parseFloat(p.unrealisedPnl),
            leverage: p.leverage,
            createdTime: parseInt(p.createdTime || 0),
          };
        }
  
        const binanceMap = {};
        for (const p of binancePos) {
          binanceMap[p.symbol] = {
            symbol: p.symbol,
            side: parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT',
            size: Math.abs(parseFloat(p.positionAmt)),
            entryPrice: parseFloat(p.entryPrice),
            markPrice: parseFloat(p.markPrice),
            unrealisedPnl: parseFloat(p.unRealizedProfit),
            leverage: p.leverage,
            notional: Math.abs(parseFloat(p.notional)),
            updateTime: parseInt(p.updateTime || 0),
          };
        }
  
        // Merge: find symbols that exist on both exchanges (delta-neutral pairs)
        const mergedPositions = [];
        const allSymbols = new Set([...Object.keys(bybitMap), ...Object.keys(binanceMap)]);
  
        for (const symbol of allSymbols) {
          const bb = bybitMap[symbol];
          const bn = binanceMap[symbol];
          const pair = symbol.replace('USDT', '/USDT');
  
          // Fetch funding history for matched pairs
          let bybitFunding = 0;
          let binanceFunding = 0;
  
          if (bb && bn) {
            try {
              const { getBybitFundingIncome } = await import('$lib/services/bybit.js');
              const { getBinanceIncomeHistory, getBinanceTradeHistory } = await import('$lib/services/binance.js');
              
              const [bbFundHist, bnFundHist] = await Promise.all([
                getBybitFundingIncome(keys.bybitKey, keys.bybitSecret, symbol),
                getBinanceIncomeHistory(keys.binanceKey, keys.binanceSecret, symbol, 'FUNDING_FEE', 50),
              ]);
              
              // Priority 1: locally tracked open time
              const openTimes = $positionOpenTimes;
              let posOpenTime = openTimes[symbol];
              
              // Priority 2: Bybit createdTime (reliable for current position)
              if (!posOpenTime && bb.createdTime && bb.createdTime > 0) {
                posOpenTime = bb.createdTime;
              }
              
              // Priority 3: Find the most recent REALIZE_PNL on Binance (marks last close)
              // Any funding after that belongs to current position
              if (!posOpenTime) {
                try {
                  const realizedHistory = await getBinanceIncomeHistory(
                    keys.binanceKey, keys.binanceSecret, symbol, 'REALIZED_PNL', 5
                  );
                  if (realizedHistory.length > 0) {
                    // Last close happened at this time — position opened after
                    posOpenTime = parseInt(realizedHistory[0].time) + 1;
                  }
                } catch {}
              }
              
              // Priority 4: fallback to 24h ago (safe minimum)
              if (!posOpenTime) {
                posOpenTime = Date.now() - (24 * 60 * 60 * 1000);
              }
              
              // Filter funding records
              bybitFunding = bbFundHist
                .filter(f => parseInt(f.time) >= posOpenTime)
                .reduce((s, f) => s + f.amount, 0);
              
              binanceFunding = bnFundHist
                .filter(f => parseInt(f.time) >= posOpenTime)
                .reduce((s, f) => s + parseFloat(f.income || 0), 0);
                
            } catch {
              // Funding history might fail, continue with 0
            }
          }
  
          mergedPositions.push({
            symbol,
            pair,
            isDeltaNeutral: !!(bb && bn),
            bybit: bb || null,
            binance: bn || null,
            combinedPnl: (bb?.unrealisedPnl || 0) + (bn?.unrealisedPnl || 0),
            bybitFunding,
            binanceFunding,
            totalFunding: bybitFunding + binanceFunding,
            notional: (bn?.notional || 0) || (bb ? bb.size * bb.markPrice : 0),
          });
        }
  
        positions.set(mergedPositions);
      } catch (err) {
        addLog(`Position fetch failed: ${err.message}`, 'error');
      } finally {
        // Save snapshot every 5 minutes
        const now = Date.now();
        if (!lastSnapshotTime || now - lastSnapshotTime > 300000) {
          try {
            const bal = $balances;
            const deployed = mergedPositions.reduce((s, p) => s + p.notional, 0);
            const pnl = mergedPositions.reduce((s, p) => s + p.combinedPnl, 0);

            await fetch(`${API_BASE}/snapshots`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                bybit_balance: bal.bybitBalance,
                binance_balance: bal.binanceBalance,
                total_balance: bal.totalBalance,
                total_deployed: deployed,
                unrealized_pnl: pnl,
                open_positions: mergedPositions.filter(p => p.isDeltaNeutral).length,
              }),
            });
            lastSnapshotTime = now;
          } catch {}
        }

        positionsLoading.set(false);
      }
    }
  
    async function closePosition(pos) {
    if (closingSymbol) return;
    closingSymbol = pos.symbol;
    addLog(`Closing ${pos.pair} — smart close (limit profit, market loss)`, 'warn');

    try {
      const { closeBybitPosition, placeBybitLimitOrder, cancelBybitOrder, getBybitOrderStatus } = await import('$lib/services/bybit.js');
      const { closeBinancePosition, placeBinanceLimitOrder, cancelBinanceOrder, getBinanceOrderStatus } = await import('$lib/services/binance.js');
      const { roundQty } = await import('$lib/services/funding.js');

      const settings = $closeSettings;

      // Determine which leg is profitable
      const bybitPnl = pos.bybit?.unrealisedPnl || 0;
      const binancePnl = pos.binance?.unrealisedPnl || 0;

      addLog(`Bybit PnL: ${bybitPnl.toFixed(4)} | Binance PnL: ${binancePnl.toFixed(4)}`, 'info');

      // === STEP 1: Market close the losing leg first ===
      const losingExchange = bybitPnl <= binancePnl ? 'bybit' : 'binance';
      const profitExchange = losingExchange === 'bybit' ? 'binance' : 'bybit';

      addLog(`Losing leg: ${losingExchange.toUpperCase()} → market close`, 'info');
      addLog(`Profit leg: ${profitExchange.toUpperCase()} → limit close`, 'info');

      // Close losing leg with market order
      if (losingExchange === 'bybit' && pos.bybit) {
        const closeSide = pos.bybit.side === 'LONG' ? 'Sell' : 'Buy';
        const qty = roundQty(pos.bybit.size, pos.symbol);
        await closeBybitPosition({
          apiKey: keys.bybitKey,
          apiSecret: keys.bybitSecret,
          symbol: pos.symbol,
          side: closeSide,
          qty,
        });
        addLog(`Bybit market closed: ${closeSide} ${qty}`, 'success');
      } else if (losingExchange === 'binance' && pos.binance) {
        const closeSide = pos.binance.side === 'LONG' ? 'SELL' : 'BUY';
        const qty = roundQty(pos.binance.size, pos.symbol);
        await closeBinancePosition({
          apiKey: keys.binanceKey,
          apiSecret: keys.binanceSecret,
          symbol: pos.symbol,
          side: closeSide,
          qty,
        });
        addLog(`Binance market closed: ${closeSide} ${qty}`, 'success');
      }

      // === STEP 2: Limit close the profitable leg ===
      let limitFilled = false;

      if (profitExchange === 'bybit' && pos.bybit) {
        const closeSide = pos.bybit.side === 'LONG' ? 'Sell' : 'Buy';
        const qty = roundQty(pos.bybit.size, pos.symbol);
        // Set limit price slightly better than mark
        const offset = pos.bybit.markPrice * (settings.limitOffset / 100);
        const limitPrice = closeSide === 'Sell'
          ? (pos.bybit.markPrice + offset).toFixed(4)
          : (pos.bybit.markPrice - offset).toFixed(4);

        addLog(`Bybit limit ${closeSide} @ ${limitPrice} (${settings.limitTimeout}s timeout)`, 'info');

        try {
          const limitOrder = await placeBybitLimitOrder({
            apiKey: keys.bybitKey,
            apiSecret: keys.bybitSecret,
            symbol: pos.symbol,
            side: closeSide,
            qty,
            price: limitPrice,
          });

          // Poll for fill
          const orderId = limitOrder.orderId;
          const startTime = Date.now();

          while (Date.now() - startTime < settings.limitTimeout * 1000) {
            await new Promise(r => setTimeout(r, 2000));
            const status = await getBybitOrderStatus({
              apiKey: keys.bybitKey,
              apiSecret: keys.bybitSecret,
              symbol: pos.symbol,
              orderId,
            });

            if (status.orderStatus === 'Filled') {
              limitFilled = true;
              addLog(`Bybit limit filled ✓ (maker fee)`, 'success');
              break;
            }

            const elapsed = Math.round((Date.now() - startTime) / 1000);
            addLog(`Waiting for fill... ${elapsed}s / ${settings.limitTimeout}s`, 'info');
          }

          if (!limitFilled) {
            addLog(`Limit timeout — cancelling and market closing`, 'warn');
            await cancelBybitOrder({
              apiKey: keys.bybitKey,
              apiSecret: keys.bybitSecret,
              symbol: pos.symbol,
              orderId,
            });
            await closeBybitPosition({
              apiKey: keys.bybitKey,
              apiSecret: keys.bybitSecret,
              symbol: pos.symbol,
              side: closeSide,
              qty,
            });
            addLog(`Bybit market fallback closed`, 'success');
          }
        } catch (limitErr) {
          addLog(`Limit failed: ${limitErr.message} — falling back to market`, 'warn');
          const qty = roundQty(pos.bybit.size, pos.symbol);
          await closeBybitPosition({
            apiKey: keys.bybitKey,
            apiSecret: keys.bybitSecret,
            symbol: pos.symbol,
            side: closeSide,
            qty,
          });
          addLog(`Bybit market fallback closed`, 'success');
        }

      } else if (profitExchange === 'binance' && pos.binance) {
        const closeSide = pos.binance.side === 'LONG' ? 'SELL' : 'BUY';
        const qty = roundQty(pos.binance.size, pos.symbol);
        const offset = pos.binance.markPrice * (settings.limitOffset / 100);
        const limitPrice = closeSide === 'SELL'
          ? (pos.binance.markPrice + offset).toFixed(4)
          : (pos.binance.markPrice - offset).toFixed(4);

        addLog(`Binance limit ${closeSide} @ ${limitPrice} (${settings.limitTimeout}s timeout)`, 'info');

        try {
          const limitOrder = await placeBinanceLimitOrder({
            apiKey: keys.binanceKey,
            apiSecret: keys.binanceSecret,
            symbol: pos.symbol,
            side: closeSide,
            qty,
            price: limitPrice,
          });

          const orderId = limitOrder.orderId;
          const startTime = Date.now();

          while (Date.now() - startTime < settings.limitTimeout * 1000) {
            await new Promise(r => setTimeout(r, 2000));
            const status = await getBinanceOrderStatus({
              apiKey: keys.binanceKey,
              apiSecret: keys.binanceSecret,
              symbol: pos.symbol,
              orderId,
            });

            if (status.status === 'FILLED') {
              limitFilled = true;
              addLog(`Binance limit filled ✓ (maker fee)`, 'success');
              break;
            }

            const elapsed = Math.round((Date.now() - startTime) / 1000);
            addLog(`Waiting for fill... ${elapsed}s / ${settings.limitTimeout}s`, 'info');
          }

          if (!limitFilled) {
            addLog(`Limit timeout — cancelling and market closing`, 'warn');
            await cancelBinanceOrder({
              apiKey: keys.binanceKey,
              apiSecret: keys.binanceSecret,
              symbol: pos.symbol,
              orderId,
            });
            await closeBinancePosition({
              apiKey: keys.binanceKey,
              apiSecret: keys.binanceSecret,
              symbol: pos.symbol,
              side: closeSide,
              qty,
            });
            addLog(`Binance market fallback closed`, 'success');
          }
        } catch (limitErr) {
          addLog(`Limit failed: ${limitErr.message} — falling back to market`, 'warn');
          const qty = roundQty(pos.binance.size, pos.symbol);
          await closeBinancePosition({
            apiKey: keys.binanceKey,
            apiSecret: keys.binanceSecret,
            symbol: pos.symbol,
            side: closeSide,
            qty,
          });
          addLog(`Binance market fallback closed`, 'success');
        }
      }

      addLog(`✓ ${pos.pair} fully closed on both exchanges`, 'success');

      // DB recording (same as before)
      try {
        const dbPositions = await fetch(`${API_BASE}/positions?status=open&symbol=${pos.symbol}`).then(r => r.json());
        if (dbPositions.length > 0) {
          const dbPos = dbPositions[0];
          const closePnl = pos.combinedPnl;
          const totalFunding = pos.totalFunding;
          const fr = $feeConfig;
          // Use maker fee for the profitable leg if limit filled
          const profitFeeRate = limitFilled
            ? (profitExchange === 'bybit' ? fr.bybitMaker : fr.binanceMaker)
            : (profitExchange === 'bybit' ? fr.bybitTaker : fr.binanceTaker);
          const lossFeeRate = losingExchange === 'bybit' ? fr.bybitTaker : fr.binanceTaker;

          const profitLeg = profitExchange === 'bybit' ? pos.bybit : pos.binance;
          const losingLeg = losingExchange === 'bybit' ? pos.bybit : pos.binance;

          const closeFeeProfit = (profitLeg?.size || 0) * (profitLeg?.markPrice || 0) * profitFeeRate;
          const closeFeeLoss = (losingLeg?.size || 0) * (losingLeg?.markPrice || 0) * lossFeeRate;
          const totalFees = dbPos.total_fees + closeFeeProfit + closeFeeLoss;
          const netPnl = closePnl + totalFunding - totalFees;

          await fetch(`${API_BASE}/positions/${dbPos.arb_id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              status: 'closed',
              closed_at: new Date().toISOString(),
              close_pnl: closePnl,
              total_funding: totalFunding,
              total_fees: totalFees,
              net_pnl: netPnl,
            }),
          });

          addLog(`DB: net PnL ${netPnl.toFixed(4)} (${limitFilled ? 'maker' : 'taker'} on profit leg)`, 'info');
        }
      } catch (dbErr) {
        addLog(`DB update failed: ${dbErr.message}`, 'warn');
      }

      positionOpenTimes.update(t => {
        const copy = { ...t };
        delete copy[pos.symbol];
        return copy;
      });
      await refreshPositions();
    } catch (err) {
      addLog(`Close failed: ${err.message}`, 'error');
      addLog(`Check for naked legs — manual cleanup may be needed!`, 'error');
    } finally {
      closingSymbol = null;
    }
  }
  
    onMount(() => {
      if (keysSet) refreshPositions();
      const interval = setInterval(() => {
        if (keysSet) refreshPositions();
      }, 10000);
      return () => clearInterval(interval);
    });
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
          onclick={refreshPositions}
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
  
                <!-- Bybit side -->
                <td class="px-4 py-3 font-mono text-xs">
                  {#if pos.bybit}
                    <div class="{pos.bybit.side === 'LONG' ? 'text-green' : 'text-red'} font-medium">{pos.bybit.side}</div>
                    <div class="text-text-muted text-[10px]">@ {pos.bybit.entryPrice.toFixed(4)}</div>
                  {:else}
                    <span class="text-text-muted">—</span>
                  {/if}
                </td>
  
                <!-- Binance side -->
                <td class="px-4 py-3 font-mono text-xs">
                  {#if pos.binance}
                    <div class="{pos.binance.side === 'LONG' ? 'text-green' : 'text-red'} font-medium">{pos.binance.side}</div>
                    <div class="text-text-muted text-[10px]">@ {pos.binance.entryPrice.toFixed(4)}</div>
                  {:else}
                    <span class="text-text-muted">—</span>
                  {/if}
                </td>
  
                <!-- Size -->
                <td class="px-4 py-3 font-mono text-xs text-text">
                  ${pos.notional.toFixed(2)}
                </td>
  
                <!-- Combined Unrealized PnL -->
                <td class="px-4 py-3 font-mono text-xs">
                  <div class="{pos.combinedPnl >= 0 ? 'text-green' : 'text-red'}">
                    {pos.combinedPnl >= 0 ? '+' : ''}{pos.combinedPnl.toFixed(4)}
                  </div>
                  <div class="text-[10px] text-text-muted">
                    BB: {pos.bybit?.unrealisedPnl?.toFixed(4) || '0'} / BN: {pos.binance?.unrealisedPnl?.toFixed(4) || '0'}
                  </div>
                </td>
  
                <!-- Funding -->
                <td class="px-4 py-3 font-mono text-xs">
                  <div class="{pos.totalFunding >= 0 ? 'text-green' : 'text-red'}">
                    {pos.totalFunding >= 0 ? '+' : ''}{pos.totalFunding.toFixed(4)}
                  </div>
                  <div class="text-[10px] text-text-muted">
                    BB: {pos.bybitFunding.toFixed(4)} / BN: {pos.binanceFunding.toFixed(4)}
                  </div>
                </td>
  
                <!-- Net (PnL + Funding) -->
              <td class="px-4 py-3 font-mono text-xs font-medium">
                <span class="{(pos.combinedPnl + pos.totalFunding) >= 0 ? 'text-green' : 'text-red'}">
                  {(pos.combinedPnl + pos.totalFunding) >= 0 ? '+' : ''}{(pos.combinedPnl + pos.totalFunding).toFixed(4)}
                </span>
              </td>
  
                <!-- Close button -->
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