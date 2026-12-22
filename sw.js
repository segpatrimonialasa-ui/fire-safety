/* Fire Safety 2.0 — service worker: guarda o app no tablet para abrir sem internet.
   Ao publicar uma nova versão do app, aumente o número abaixo. */
const VERSAO = 'fs2-v1.10.0';
const ARQUIVOS = ['./', 'index.html', 'app.js', 'config.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'emblema.webp', 'logo.webp', 'sp.webp'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSAO).then(c => c.addAll(ARQUIVOS)));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSAO && k !== 'fs2-fontes').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('message', e => { if (e.data === 'ativar') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Fontes do Google: guarda na primeira vez e usa a cópia depois
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.open('fs2-fontes').then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok || r.type === 'opaque') c.put(req, r.clone());
      return r;
    }));
    return;
  }

  // Banco (Supabase) e outros sites: sempre direto pela rede
  if (url.origin !== location.origin) return;

  // config.js: tenta a rede primeiro, para valer logo depois de editado
  if (url.pathname.endsWith('/config.js')) {
    e.respondWith(fetch(req).then(r => { const cp = r.clone(); caches.open(VERSAO).then(c => c.put('config.js', cp)); return r; }).catch(() => caches.match('config.js')));
    return;
  }

  // Abrir o app (com ou sem ?le=): usa a página guardada
  if (req.mode === 'navigate') {
    e.respondWith(caches.match('index.html').then(r => r || fetch(req)));
    return;
  }

  e.respondWith(caches.match(req, {ignoreSearch: true}).then(r => r || fetch(req)));
});
