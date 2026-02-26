<script>
    let { checks = [], visible = false } = $props();
  
    const icons = {
      ok: '✓',
      warn: '⚠',
      fail: '✗',
    };
  
    const colors = {
      ok: 'text-green',
      warn: 'text-amber',
      fail: 'text-red',
    };
  
    const bgColors = {
      ok: 'bg-green-dim',
      warn: 'bg-amber-dim',
      fail: 'bg-red-dim',
    };
  </script>
  
  {#if visible && checks.length > 0}
    <div class="mt-4 pt-4 border-t border-border">
      <div class="text-xs font-semibold mb-3 text-text-dim flex items-center gap-2">
        Preflight Checks
        {#if checks.every(c => c.pass)}
          <span class="text-[10px] font-mono text-green bg-green-dim px-1.5 py-0.5 rounded">ALL PASSED</span>
        {:else}
          <span class="text-[10px] font-mono text-red bg-red-dim px-1.5 py-0.5 rounded">
            {checks.filter(c => !c.pass).length} FAILED
          </span>
        {/if}
      </div>
  
      <div class="space-y-2">
        {#each checks as check}
          <div class="flex items-start gap-2 p-2 rounded-lg {bgColors[check.severity]} border border-transparent">
            <span class="font-mono text-sm font-bold {colors[check.severity]} shrink-0 w-5 text-center">
              {icons[check.severity]}
            </span>
            <div class="flex-1 min-w-0">
              <div class="text-xs font-medium {colors[check.severity]}">{check.name}</div>
              <div class="text-[10px] font-mono text-text-dim mt-0.5 break-words">{check.detail}</div>
            </div>
          </div>
        {/each}
      </div>
    </div>
  {/if}