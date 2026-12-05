(() => {
  const note = document.getElementById('cookie-note');
  try { if (localStorage.getItem('cookie-notice-ok') === '1') return; } catch (e) {}
  note.hidden = false;
  document.getElementById('cookie-ok').addEventListener('click', () => {
    try { localStorage.setItem('cookie-notice-ok', '1'); } catch (e) {}
    note.hidden = true;
  });
})();
