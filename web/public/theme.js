// Runs before first paint so the page never flashes the wrong theme.
{
  const kept = localStorage.getItem('theme');
  document.documentElement.dataset.theme = ['light', 'dark', 'plum'].includes(kept) ? kept : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}
