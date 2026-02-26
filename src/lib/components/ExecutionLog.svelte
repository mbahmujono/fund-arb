<script>
  import { logs } from '$lib/store.js';

  const typeColor = {
    info: 'text-blue',
    success: 'text-green',
    error: 'text-red',
    warn: 'text-amber',
  };
</script>

<div class="bg-surface border border-border rounded-[14px] flex flex-col h-[250px]">
  <div class="flex items-center justify-between px-5 py-3 border-b border-border shrink-0">
    <div class="text-[13px] font-semibold">Execution Log</div>
    <span class="text-[10px] font-mono text-text-muted">{$logs.length} entries</span>
  </div>
  <div class="px-4 py-3 overflow-y-auto font-mono text-[11px] leading-7 text-text-dim flex-1 custom-scroll">
    {#each $logs as entry}
      <div class="flex gap-2.5">
        <span class="text-text-muted shrink-0">{entry.time}</span>
        <span class="{typeColor[entry.type] || 'text-text-dim'}">{entry.msg}</span>
      </div>
    {/each}
  </div>
</div>