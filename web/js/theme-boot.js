// Runs before first paint so the saved theme does not flash.
document.documentElement.dataset.theme = localStorage.getItem('vicar-theme') || 'neutral';
