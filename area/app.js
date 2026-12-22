/* Só roda em celular que ainda tem guardado o app na versão 1.11.1 ou anterior: nela, a tela do app abre no lugar
   da página das áreas e procura um "app.js" nesta pasta. Aqui o celular recebe a versão nova e a página certa abre em seguida.
   Não faz parte da página das áreas nem do app. */
(async () => {
  'use strict';
  const sw = navigator.serviceWorker, vez = +(sessionStorage.getItem('fs-area') || 0) + 1;
  const parar = tx => { document.body.textContent = tx || 'Abra o app Fire Safety, toque em Atualizar e leia o QR code de novo.'; document.body.style.cssText = 'padding:40px 24px;font:18px/1.5 sans-serif'; };
  if (!sw || vez > 3) return parar();
  sessionStorage.setItem('fs-area', vez);
  fetch('../config.js').catch(() => {}); // a versão antiga guardou no lugar dele o "não encontrado" desta pasta; sem isto o app não abriria sem internet
  let foi = false; const abrir = () => { if (!foi) { foi = true; location.reload(); } };
  const reg = await sw.getRegistration(); if (!reg) return abrir();
  // plano B: solta a versão antiga; o app baixa a nova quando for aberto. Os registros guardados no aparelho não mudam.
  // Só com internet: sem ela, soltar deixaria o app sem abrir no campo.
  const soltar = async () => {
    if (foi) return;
    try { await fetch('app.js', {method: 'HEAD', cache: 'no-store'}); }
    catch (_) { sessionStorage.removeItem('fs-area'); return parar('Sem conexão. Leia o QR code de novo quando tiver internet.'); }
    await reg.unregister(); abrir();
  };
  if (vez > 1) return soltar();
  sw.addEventListener('controllerchange', abrir); setTimeout(soltar, 20000);
  const ativar = w => { if (!w) return; const vai = () => { if (w.state === 'installed') w.postMessage('ativar'); }; w.addEventListener('statechange', vai); vai(); };
  reg.addEventListener('updatefound', () => ativar(reg.installing));
  ativar(reg.waiting); ativar(reg.installing);
  reg.update().catch(() => {});
})();
