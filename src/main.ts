// Apply the saved theme before anything renders (no flash).
try {
  const t = JSON.parse(localStorage.getItem('snapnote.theme') || '"system"');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch { /* ignore */ }

import { isTauri } from './platform';

if (isTauri) {
  // Forward uncaught errors to the native log.
  const send = (level: string, msg: string) =>
    void import('@tauri-apps/api/core').then(c => c.invoke('js_log', { level, msg })).catch(() => {});
  window.addEventListener('error', e => send('error', `${e.message} @ ${e.filename}:${e.lineno}`));
  window.addEventListener('unhandledrejection', e => send('error', `unhandled: ${e.reason?.stack ?? e.reason}`));
}

const overlay = new URLSearchParams(location.search).get('overlay');

if (overlay !== null) {
  // Capture overlay window: keep this path tiny so it opens instantly.
  void import('./overlay').then(m => m.startOverlay(Number(overlay)));
} else {
  void Promise.all([import('./platform'), import('./app')]).then(async ([pl, app]) => {
    const p = await pl.platformPromise;
    await app.startApp(p);
  });
}
