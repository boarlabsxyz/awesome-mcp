(() => {
  const note = document.getElementById('cookie-note');
  // Storage can be blocked (private mode, site settings); then the note just shows again.
  try { if (localStorage.getItem('cookie-notice-ok') === '1') return; } catch { /* storage unavailable */ }
  note.hidden = false;
  document.getElementById('cookie-ok').addEventListener('click', () => {
    try { localStorage.setItem('cookie-notice-ok', '1'); } catch { /* storage unavailable */ }
    note.hidden = true;
  });
})();

(() => {
  const header = document.querySelector('.cl-header');
  if (!header) return;
  // Skip while the phone menu is open: anchor jumps from the menu must use the closed height.
  const set = () => { if (header.querySelector('.cl-nav.is-open')) return; document.documentElement.style.setProperty('--header-h', `${header.offsetHeight}px`); };
  set();
  if ('ResizeObserver' in window) new ResizeObserver(set).observe(header); else window.addEventListener('resize', set);
})();

(() => {
  // A tap outside the open phone menu closes it.
  document.addEventListener('click', (e) => {
    const menu = document.querySelector('.cl-menu');
    if (!menu || menu.getAttribute('aria-expanded') !== 'true' || e.target.closest('.cl-header')) return;
    menu.click();
  });
})();
