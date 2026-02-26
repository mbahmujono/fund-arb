<script>
  import { onMount } from 'svelte';
  import Header from '$lib/components/Header.svelte';
  import MetricsBar from '$lib/components/MetricsBar.svelte';
  import FundingTable from '$lib/components/FundingTable.svelte';
  import ExecutionPanel from '$lib/components/ExecutionPanel.svelte';
  import ExecutionLog from '$lib/components/ExecutionLog.svelte';
  import ApiKeyModal from '$lib/components/ApiKeyModal.svelte';
  import PositionsPanel from '$lib/components/PositionsPanel.svelte';
  import MonitorPanel from '$lib/components/MonitorPanel.svelte';
  import { fundingData, addLog } from '$lib/store.js';
  import { fetchFundingRates, fetchInstrumentInfo } from '$lib/services/funding.js';

  let showKeyModal = $state(false);
  let lastUpdate = $state('--:--:--');

  async function loadRates() {
    const data = await fetchFundingRates();
    fundingData.set(data);
    lastUpdate = new Date().toTimeString().slice(0, 8);
    addLog(`Loaded ${data.length} pairs`, 'success');
  }

  onMount(async () => {
    addLog('Loading instrument precision data...', 'info');
    await fetchInstrumentInfo();
    addLog('Instrument data loaded ✓', 'success');

    await loadRates();
    const interval = setInterval(loadRates, 30000);
    return () => clearInterval(interval);
  });
</script>

<div class="max-w-[1400px] mx-auto p-4 md:p-6 relative z-10">
  <Header {lastUpdate} />
  <MetricsBar />

  <div class="mb-4">
    <PositionsPanel />
  </div>

  <div class="mb-4">
    <MonitorPanel />
  </div>

  <div class="grid grid-cols-1 lg:grid-cols-[1fr_380px] gap-4">
    <FundingTable />
    <div class="flex flex-col gap-4">
      <ExecutionPanel onConnectKeys={() => showKeyModal = true} />
      <ExecutionLog />
    </div>
  </div>
</div>

<ApiKeyModal bind:show={showKeyModal} />