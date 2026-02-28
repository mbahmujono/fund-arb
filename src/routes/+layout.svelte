<script>
	import './app.css';
	import favicon from '$lib/assets/favicon.svg';
	import { onMount } from 'svelte';
	import { apiKeys } from '$lib/store.js';

	let { children } = $props();

	onMount(async () => {
		try {
			const res = await fetch('/api/keys');
			if (res.ok) {
				const keys = await res.json();
				if (keys.bybitKey || keys.binanceKey) {
					apiKeys.set(keys);
				}
			}
		} catch {}
	});
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
	<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;600;700&family=Outfit:wght@300;400;500;600;700&display=swap" rel="stylesheet">
</svelte:head>
{@render children()}
