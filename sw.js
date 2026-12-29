/* Fire Safety 2.0 — service worker: guarda o app no tablet para abrir sem internet.
   Ao publicar uma nova versão do app, aumente o número abaixo. */
const VERSAO = 'fs2-v1.28.1';
// O leitor de QR da câmera (pasta leitor/zxing, de terceiros) pesa 1 MB e quase nunca muda: fica guardado à parte, na primeira
// vez que é usado, e continua no aparelho quando o app muda de versão. Se ele mudar, aumente este número.
// leitor/leitor.js, feito para este app, acompanha a versão, na lista abaixo.
const LEITOR = 'fsleitor-1';
const ARQUIVOS = ['./', 'index.html', 'app.js', 'proximo.js', 'desenhos.js', 'camera.js', 'leitor/leitor.js', 'config.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'emblema.webp', 'logo.webp', 'sp.webp', 'fontes/inter.woff2', 'fontes/archivo.woff2'];

self.addEventListener('install', e => {
  // sempre da internet, sem passar pela cópia do navegador: senão a versão nova poderia nascer com um arquivo antigo
  e.waitUntil(caches.open(VERSAO).then(c => c.addAll(ARQUIVOS.map(a => new Request(a, {cache: 'no-cache'})))));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => (k.startsWith('fs2-') && k !== VERSAO) || (k.startsWith('fsleitor-') && k !== LEITOR)).map(k => caches.delete(k))))
    // a leitura da etiqueta saiu do app em 28/12: devolve ao aparelho os 21 MB que ela ocupava
    .then(() => caches.open(LEITOR)).then(c => c.keys().then(L => Promise.all(L.filter(r => !r.url.includes('/zxing/')).map(r => c.delete(r)))))
    .then(() => self.clients.claim()));
});

self.addEventListener('message', e => { if (e.data === 'ativar') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Banco (Supabase) e outros sites: sempre direto pela rede
  if (url.origin !== location.origin) return;

  // Página das áreas (QR code): é separada do app e vem sempre da internet
  if (url.pathname.includes('/area/')) return;

  // config.js: tenta a rede primeiro, para valer logo depois de editado
  if (url.pathname.endsWith('/config.js')) {
    e.respondWith(fetch(req).then(r => { if (r.ok) { const cp = r.clone(); caches.open(VERSAO).then(c => c.put('config.js', cp)); } return r; }).catch(() => caches.match('config.js')));
    return;
  }

  // Leitor da câmera: do aparelho; na primeira vez, da internet
  if (url.pathname.includes('/leitor/')) {
    e.respondWith((async () => {
      const c = await caches.open(LEITOR), g = await (await caches.open(VERSAO)).match(req) || await c.match(req); if (g) return g;
      const r = await fetch(req); if (r.ok) e.waitUntil(c.put(req, r.clone()).catch(() => {}));
      return r;
    })());
    return;
  }

  // Abrir o app (com ou sem ?le=): usa a página guardada
  if (req.mode === 'navigate') {
    e.respondWith(caches.match('index.html').then(r => r || fetch(req)));
    return;
  }

  e.respondWith(caches.match(req, {ignoreSearch: true}).then(r => r || fetch(req)));
});
