// Câmera (versão 1.24): lê o QR do cartão da parede e, na etiqueta do extintor, a linha com o tipo, a carga e o CII.
// A leitura é feita no próprio aparelho: nenhuma imagem é gravada nem enviada. Este arquivo só lê e mostra; quem sabe o que
// cada leitura significa, e o que fazer com ela, é o app.js.

const espera = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const aqui = p => new URL('leitor/' + p, document.baseURI).href;

/* ---- o leitor, que trabalha fora da tela para os botões não travarem (leitor/leitor.js) ---- */
let W = null, seq = 0, solta = 0;
const pedidos = new Map(), ouve = new Set();
function pede(o) {
  if (!W) {
    W = new Worker(aqui('leitor.js'), {type: 'module'});
    W.onmessage = ({data: m}) => {
      if (m.op === 'progresso') return ouve.forEach(f => f(m));
      const p = pedidos.get(m.id); pedidos.delete(m.id); if (p) m.op === 'pronto' ? p[0](m.r) : p[1](new Error(m.erro));
    };
    W.onerror = e => { if (e.preventDefault) e.preventDefault(); desliga(); };
  }
  return new Promise((ok, no) => { const id = ++seq; pedidos.set(id, [ok, no]); W.postMessage(Object.assign({id}, o)); });
}
function desliga() { // devolve a memória ao aparelho
  if (W) W.terminate(); W = null; pronto = false;
  pedidos.forEach(p => p[1](new Error('leitor desligado'))); pedidos.clear();
}
const pacote = d => ({data: d.data, width: d.width, height: d.height});
const leCodigos = d => pede({op: 'codigos', img: pacote(d)});
const leEtiqueta = d => pede({op: 'etiqueta', img: pacote(d)});
const leValidade = (d, lado) => pede({op: 'validade', img: pacote(d), lado});

// A leitura da etiqueta pesa 10 MB na rede: só é baixada quando a pessoa pede, uma vez, e fica guardada no aparelho.
const PEDE_BAIXAR = 'Para ler a etiqueta do extintor, o app baixa a leitura uma vez só.', SEM_SINAL = 'Sem sinal, só dá para ler o QR do cartão: a leitura da etiqueta ainda não foi baixada neste aparelho.';
const PESADOS = ['motor.wasm', 'modelos.wasm'], LEVES = ['leitor.js', 'numeros.js', 'etiqueta.js', 'zxing/share.js', 'zxing/reader/index.js', 'zxing/reader/zxing_reader.wasm'];
let pronto = false;
const guardados = L => Promise.all(L.map(a => caches.match(aqui(a)))).then(r => r.every(Boolean)).catch(() => false);
async function abreNumeros(aoBaixar) {
  if (pronto) return;
  ouve.add(aoBaixar); try { await pede({op: 'abre', parte: 'numeros'}); pronto = true; } finally { ouve.delete(aoBaixar); }
}
// deixa a leitura do QR pronta para quando faltar sinal (1 MB, uma vez)
export async function adiantar() {
  if (!navigator.onLine || !navigator.serviceWorker || !navigator.serviceWorker.controller || (navigator.connection && navigator.connection.saveData) || await guardados(LEVES)) return;
  for (const a of LEVES) await fetch(aqui(a)).then(r => r.arrayBuffer());
}

// Leitor de QR do próprio aparelho, quando ele tem (Android): lê de mais longe e não depende de nada baixado.
let nativo;
async function doAparelho() {
  if (nativo !== undefined) return nativo;
  nativo = null;
  try { if ('BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats()).includes('qr_code')) nativo = new BarcodeDetector({formats: ['qr_code']}); } catch (_) {}
  return nativo;
}

/* ---- recorte da imagem ---- */
const tela = document.createElement('canvas'), pincel = tela.getContext('2d', {willReadFrequently: true});
function recorte(fonte, sx, sy, sw, sh, max) {
  const e = Math.min(1, max / Math.max(sw, sh)); tela.width = Math.round(sw * e); tela.height = Math.round(sh * e); pincel.imageSmoothingQuality = 'high';
  pincel.drawImage(fonte, sx, sy, sw, sh, 0, 0, tela.width, tela.height); return pincel.getImageData(0, 0, tela.width, tela.height);
}

const IX = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>', LUZ = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3L5 14h6l-1 7 8-11h-6z"/></svg>';

/* Abre a câmera. o:
   titulo, pede (o que apontar), etiqueta (true quando só a etiqueta serve), validade (true quando a leitura precisa também da validade)
   ler({codigos, n, ms, foto, numeros}) -> null para seguir procurando | {segue: texto, etiqueta: true quando só a etiqueta resolve} | {abre: função, grande} | cartão com o resultado:
     {tom: 'ok' | 'aviso' | 'erro', sobre, grande, texto, lista: [[título, detalhe, função]], acoes: [[texto, função | 'denovo' | 'numeros' | null, classe]]}
     codigos = o texto de cada QR na imagem; n = o que se leu na etiqueta: {cii, vezes (em quantas imagens), tipo, carga, validade, cortado}
     ms = tempo procurando; foto = é a última chance; numeros = a leitura da etiqueta já está no aparelho
   digitar: função do botão "Digitar o número", aoFechar */
export function abrir(o) {
  const antes = document.activeElement, cam = document.createElement('div'); cam.id = 'cam'; cam.setAttribute('role', 'dialog'); cam.setAttribute('aria-modal', 'true'); cam.setAttribute('aria-label', o.titulo); cam.tabIndex = -1;
  cam.innerHTML = `<div class="vis"></div><div class="cam-s"></div><div class="mira"><i></i></div><div class="cam-t"><b>${esc(o.titulo)}</b><button type="button" data-c="luz" aria-label="Lanterna" aria-pressed="false" hidden>${LUZ}</button><button type="button" data-c="fecha" aria-label="Fechar a câmera">${IX}</button></div><div class="cam-b"></div><input type="file" accept="image/*" capture="environment" hidden>`;
  document.body.append(cam); cam.focus({preventScroll: true});
  const vis = cam.querySelector('.vis'), mira = cam.querySelector('.mira'), base = cam.querySelector('.cam-b'), arq = cam.querySelector('input'), luz = cam.querySelector('[data-c=luz]');
  const nada = () => ({cii: '', vezes: 0, tipo: '', carga: '', validade: '', cortado: false, lidos: new Map()});
  let vez = 0, trilha = null, video = null, vivo = true, foto = false, res = null, N = nada(), numeros = false; // numeros = a leitura da etiqueta já está no aparelho
  let lidos = [], evita = 0; // o que a última leitura achou e até quando não aceitar o mesmo
  clearTimeout(solta);

  const para = () => { if (trilha) trilha.getTracks().forEach(t => t.stop()); trilha = null; video = null; luz.hidden = true; luz.setAttribute('aria-pressed', 'false'); };
  function fechar(depois) {
    if (!vivo) return; vivo = false; vez++; para();
    document.removeEventListener('visibilitychange', olho); cam.classList.add('fecha'); cam.inert = true; setTimeout(() => cam.remove(), 170);
    solta = setTimeout(desliga, 60e3); o.aoFechar();
    if (depois) depois(); else if (antes && antes.isConnected) antes.focus({preventScroll: true});
  }
  // o aparelho foi guardado ou outro app veio para a frente: a câmera não fica ligada sem ninguém olhando
  const olho = () => { if (document.hidden) { if (trilha) { vez++; para(); } } else if (vivo && !video && !foto && !res) viva(); };
  document.addEventListener('visibilitychange', olho);

  const estado = s => { mira.classList.toggle('lendo', s === 'lendo'); mira.classList.toggle('achou', s === 'achou'); };
  const bts = (...L) => { const b = L.filter(Boolean); return b.length ? `<div class="cam-a">${b.map(([c, t], i) => `<button type="button" class="sec${(b.length % 2 ? !i : b[0][0] === 'nums') ? ' full' : ''}" data-c="${c}">${t}</button>`).join('')}</div>` : ''; };
  const DIGITAR = o.digitar && ['digita', 'Digitar o número'], FOTO = ['foto', 'Tirar foto da etiqueta'];
  let comBotoes = null; // o que está embaixo do texto agora: sem isso, cada quadro lido piscaria a tela
  function diz(t, botoes = comBotoes ?? bts(DIGITAR)) {
    const d = base.querySelector('.cam-d'); if (d && comBotoes === botoes) { if (d.textContent !== t) d.textContent = t; return; }
    comBotoes = botoes; base.innerHTML = `<p class="cam-d" role="status">${esc(t)}</p>${botoes}`;
  }
  const baixando = m => {
    if (!vivo) return; if (!base.querySelector('.cam-p')) { comBotoes = null; base.innerHTML = '<p class="cam-d" role="status"></p><div class="cam-p"><i></i></div>'; }
    base.querySelector('.cam-d').textContent = m.parte < 1 ? `Baixando a leitura da etiqueta: ${Math.floor(m.parte * 100)}%` : 'Preparando a leitura…'; base.querySelector('.cam-p i').style.transform = `scaleX(${m.parte})`;
  };

  function junta(e) { // vale o número lido em mais imagens
    N.cortado = e.cortado; if (!e.cii || (performance.now() < evita && lidos.includes(e.cii))) return;
    const a = N.lidos.get(e.cii) || {vezes: 0, tipo: '', carga: ''}; // uma letra pode se perder ("ABC" lido "BC"): fica o tipo mais completo
    N.lidos.set(e.cii, {cii: e.cii, vezes: a.vezes + 1, tipo: a.tipo === 'Pó' || e.tipo.length > a.tipo.length ? e.tipo || a.tipo : a.tipo, carga: e.carga || a.carga});
    Object.assign(N, [...N.lidos.values()].sort((x, y) => y.vezes - x.vezes)[0]);
  }
  // resposta do app: true = parou de procurar
  function trata(r) {
    if (!r) return false;
    if (r.segue) { diz(r.segue); return false; }
    vez++; estado('achou'); try { if (navigator.vibrate) navigator.vibrate(35); } catch (_) {}
    if (r.abre) { comBotoes = null; base.innerHTML = `<p class="cam-d g" role="status">${esc(r.grande)}</p>`; res = r; const v = vez; espera(260).then(() => { if (v === vez) fechar(r.abre); }); return true; }
    mostra(r); return true;
  }
  function mostra(r) {
    res = r; comBotoes = null;
    base.innerHTML = `<div class="achado" role="status"><p class="q ${r.tom}">${esc(r.sobre)}</p><p class="g">${esc(r.grande)}</p>${r.texto ? `<p class="s">${esc(r.texto)}</p>` : ''}${r.lista ? `<div class="list">${r.lista.map(([t, s], i) => `<button type="button" class="row lm" data-l="${i}"><span><span class="t1">${esc(t)}</span><span class="sub">${esc(s)}</span></span><svg class="seta" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg></button>`).join('')}</div>` : ''}` +
      `<div class="cam-a">${r.acoes.map(([t, , c], i, L) => `<button type="button" class="${c}${i === L.length - 1 && L.filter(a => !/full/.test(a[2])).length % 2 ? ' full' : ''}" data-r="${i}">${esc(t)}</button>`).join('')}</div></div>`;
  }

  async function viva() {
    const v = ++vez; foto = false; res = null; N = nada(); para(); estado(''); vis.replaceChildren(); diz('Abrindo a câmera…', bts(DIGITAR));
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('sem câmera ao vivo');
      const s = await navigator.mediaDevices.getUserMedia({audio: false, video: {facingMode: 'environment', width: {ideal: 1920}, height: {ideal: 1080}}});
      if (v !== vez) return s.getTracks().forEach(t => t.stop());
      trilha = s; video = document.createElement('video'); video.playsInline = true; video.muted = true; video.srcObject = s; vis.replaceChildren(video); mira.classList.remove('hide'); await video.play();
      const f = s.getVideoTracks()[0], c = f.getCapabilities ? f.getCapabilities() : {}; luz.hidden = !c.torch;
      if ((c.focusMode || []).includes('continuous')) f.applyConstraints({advanced: [{focusMode: 'continuous'}]}).catch(() => {});
      f.onended = () => { if (v === vez && vivo) { vez++; para(); diz('A câmera foi interrompida.', bts(['liga', 'Abrir de novo'], DIGITAR)); } };
    } catch (e) {
      if (v !== vez) return; para(); foto = true; mira.classList.add('hide');
      diz(e && e.name === 'NotAllowedError' ? 'A câmera está bloqueada para o app. Libere nas permissões do navegador ou tire uma foto: a leitura é a mesma.' : 'A câmera ao vivo não abriu. Tire uma foto: a leitura é a mesma.', bts(FOTO, DIGITAR)); return;
    }
    numeros = pronto || await guardados(PESADOS); if (v === vez) procura(v);
  }

  // ora o que está na mira, em tamanho cheio, ora a imagem toda: de perto, a linha da etiqueta, que fica em pé, ocupa a tela de cima a baixo
  const quadro = tudo => { const w = video.videoWidth, h = video.videoHeight, L = Math.min(w, h * 1.28), A = Math.min(h, L / 1.28); return tudo ? recorte(video, 0, 0, w, h, 1600) : recorte(video, (w - L) / 2, Math.max(0, (h - A) * .42), L, A, 1440); };
  const BAIXA = ['nums', 'Baixar a leitura (10 MB, uma vez)'];
  async function procura(v, aviso) {
    const ini = performance.now(), nat = await doAparelho();
    let k = 0, temLeitor = true, abriu = false, oferta = !!aviso;
    estado('lendo'); diz(aviso || o.pede, bts(aviso && ['nums', 'Tentar de novo'], DIGITAR));
    while (v === vez && vivo && video) {
      if (!video.videoWidth) { await espera(100); continue; }
      const ms = performance.now() - ini, d = quadro(k % 2); let codigos = [];
      if (nat) try { codigos = (await nat.detect(video)).map(b => b.rawValue); } catch (_) {}
      if (!codigos.length && temLeitor) try { codigos = await leCodigos(d); } catch (_) { temLeitor = false; }
      if (v !== vez) return;
      if (performance.now() < evita) codigos = codigos.filter(c => !lidos.includes(c));
      if (!temLeitor && !nat && !numeros) { vez++; estado(''); return diz('A leitura ainda não foi baixada neste aparelho. Abra a câmera uma vez com sinal.', bts(['liga', 'Tentar de novo'], DIGITAR)); }
      const ler = () => o.ler({codigos, n: N, ms, foto: false, numeros}), pronta = r => { if (!trata(r)) return false; lidos = [...codigos, N.cii].filter(Boolean); return true; };
      let r = ler(); if (pronta(r)) return;   // o QR do cartão resolve na hora; sem ele, a etiqueta
      if (numeros) {
        if (!abriu) { try { await abreNumeros(m => { if (m.parte < 1) baixando(m); }); abriu = true; } catch (_) { numeros = false; } if (v !== vez) return; }
        if (abriu) {
          try { junta(await leEtiqueta(d)); if (v === vez && o.validade && N.cii && !N.validade) N.validade = await leValidade(d, k % 2 ? 960 : 736); } catch (_) {} if (v !== vez) return;
          if (pronta(r = ler())) return;
        }
      } else if (!oferta && (o.etiqueta || ms > 3500 || (r && r.etiqueta))) {
        if (navigator.onLine) { oferta = true; diz(r && r.segue || PEDE_BAIXAR, bts(BAIXA, DIGITAR)); } else if (!(r && r.segue)) diz(SEM_SINAL);
      }
      k++; await espera(50);
    }
  }
  async function baixaNumeros() {
    const v = ++vez; estado(''); diz('Baixando a leitura da etiqueta…', ' ');
    try { await abreNumeros(baixando); numeros = true; } catch (_) {
      if (v !== vez) return; const t = 'Não foi possível baixar agora. Tente com um sinal melhor.';
      return video ? procura(v, t) : diz(t, bts(['nums', 'Tentar de novo'], FOTO, DIGITAR));
    }
    if (v !== vez) return; N = nada(); video ? procura(v) : ultima && leFoto(ultima);
  }

  /* sem câmera ao vivo, a foto faz o mesmo papel */
  let ultima = null;
  arq.onchange = () => { const f = arq.files[0]; arq.value = ''; if (f) leFoto(f); };
  async function leFoto(f) {
    const v = ++vez; foto = true; res = null; N = nada(); para(); ultima = f; mira.classList.add('hide'); diz('Lendo a foto…', ' ');
    let b; try { b = await createImageBitmap(f); } catch (_) { return diz('Não consegui abrir esta foto.', bts(FOTO, DIGITAR)); }
    if (v !== vez) return;
    const im = document.createElement('canvas'), e = Math.min(1, 1280 / Math.max(b.width, b.height)); im.width = b.width * e; im.height = b.height * e; im.getContext('2d').drawImage(b, 0, 0, im.width, im.height); vis.replaceChildren(im);
    const nat = await doAparelho(), d = recorte(b, 0, 0, b.width, b.height, 1920); let codigos = [];
    if (nat) try { codigos = (await nat.detect(b)).map(x => x.rawValue); } catch (_) {}
    if (!codigos.length) try { codigos = await leCodigos(d); } catch (_) {}
    if (v !== vez) return;
    numeros = pronto || await guardados(PESADOS);
    // primeiro o QR; depois a etiqueta, até resolver: a foto inteira, mais de perto e em outro tamanho
    const falta = r => !r || r.segue, ler = foto => o.ler({codigos, n: N, ms: foto ? Infinity : 0, foto, numeros}); let r = ler(false);
    if (numeros && falta(r)) try {
      await abreNumeros(m => { if (m.parte < 1) baixando(m); });
      for (const img of [() => d, () => recorte(b, b.width * .12, b.height * .2, b.width * .76, b.height * .6, 1920), () => recorte(b, 0, 0, b.width, b.height, 1500)]) {
        if (v !== vez) return; const q = img(); junta(await leEtiqueta(q)); if (o.validade && N.cii && !N.validade) N.validade = await leValidade(q, 960); if (!falta(r = ler(false))) break;
      }
    } catch (_) {}
    if (v !== vez) return;
    if (falta(r)) r = ler(true);
    if (trata(r)) return;
    diz(r && r.segue || (numeros ? 'Não consegui ler. Chegue mais perto e evite reflexo.' : navigator.onLine ? 'Nenhum QR de cartão nesta foto. ' + PEDE_BAIXAR : SEM_SINAL), bts(!numeros && navigator.onLine && BAIXA, FOTO, DIGITAR));
  }

  cam.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return; const c = b.dataset.c;
    if (b.dataset.l) return fechar(res.lista[+b.dataset.l][2]);
    if (b.dataset.r) { const f = res.acoes[+b.dataset.r][1];
      if (f === 'numeros') return res = null, baixaNumeros();
      if (f === 'denovo') evita = performance.now() + 2500; // dá tempo de apontar para outra etiqueta antes de aceitar a mesma
      return f === 'denovo' ? (foto ? arq.click() : video ? (res = null, N = nada(), procura(++vez)) : viva()) : fechar(f);
    }
    if (c === 'fecha') fechar();
    else if (c === 'digita') fechar(o.digitar);
    else if (c === 'liga') viva();
    else if (c === 'foto') arq.click();
    else if (c === 'nums') baixaNumeros();
    else if (c === 'luz') { const lig = luz.getAttribute('aria-pressed') !== 'true'; try { await trilha.getVideoTracks()[0].applyConstraints({advanced: [{torch: lig}]}); luz.setAttribute('aria-pressed', lig); } catch (_) { luz.hidden = true; } }
  });
  cam.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); return fechar(); }
    if (e.key !== 'Tab') return; // o teclado não sai da câmera
    const L = [...cam.querySelectorAll('button')].filter(b => b.offsetWidth), i = L.indexOf(document.activeElement);
    e.preventDefault(); if (L.length) L[(i + (e.shiftKey ? L.length - 1 : 1) + (i < 0 && e.shiftKey ? 1 : 0)) % L.length].focus();
  });
  viva();
  return {fechar};
}
