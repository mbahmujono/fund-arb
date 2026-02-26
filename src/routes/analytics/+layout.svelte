<svelte:head>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;600;700&family=Outfit:wght@300;400;500;600;700&display=swap" rel="stylesheet">
</svelte:head>

<script>
  import '../app.css';
  let { children } = $props();
</script>

{@render children()}