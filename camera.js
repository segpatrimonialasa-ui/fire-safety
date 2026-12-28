// Câmera (versão 1.24): lê o QR do cartão de parede, o código de barras e os números da etiqueta do extintor.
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
const leCodigos = (d, giros) => pede({op: 'codigos', img: pacote(d), giros});
const leNumeros = (d, op2) => pede({op: 'numeros', img: pacote(d), op2});

// A leitura de números pesa 20 MB: só é baixada quando a pessoa pede, uma vez, e fica guardada no aparelho.
const PESADOS = ['motor.wasm', 'modelos.wasm'], LEVES = ['leitor.js', 'numeros.js', 'zxing/share.js', 'zxing/reader/index.js', 'zxing/reader/zxing_reader.wasm'];
let pronto = false;
const guardados = L => Promise.all(L.map(a => caches.match(aqui(a)))).then(r => r.every(Boolean)).catch(() => false);
async function abreNumeros(aoBaixar) {
  if (pronto) return;
  ouve.add(aoBaixar); try { await pede({op: 'abre', parte: 'numeros'}); pronto = true; } finally { ouve.delete(aoBaixar); }
}
// deixa a leitura de códigos pronta para quando faltar sinal (1 MB, uma vez)
export async function adiantar() {
  if (!navigator.onLine || !navigator.serviceWorker || !navigator.serviceWorker.controller || (navigator.connection && navigator.connection.saveData) || await guardados(LEVES)) return;
  for (const a of LEVES) await fetch(aqui(a)).then(r => r.arrayBuffer());
}

// Leitor de códigos do próprio aparelho, quando ele tem (Android): lê de mais longe e não depende de nada baixado.
let nativo;
async function doAparelho() {
  if (nativo !== undefined) return nativo;
  nativo = null;
  try {
    const F = ['qr_code', 'code_128', 'code_39', 'itf', 'codabar', 'data_matrix', 'ean_13'], t = 'BarcodeDetector' in window ? (await BarcodeDetector.getSupportedFormats()).filter(f => F.includes(f)) : [];
    if (t.includes('qr_code')) nativo = new BarcodeDetector({formats: t});
  } catch (_) {}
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
   titulo, pede (o que apontar), numeros (true quando a leitura precisa dos números escritos),
   ler({codigos: [{t, f}], n, ms, foto, numeros}) -> null para seguir procurando | {segue: texto} (o código lido não resolve: os números escritos entram na busca) | {abre: função, grande} | cartão com o resultado:
     {tom: 'ok' | 'aviso' | 'erro', sobre, grande, texto, lista: [[título, detalhe, função]], acoes: [[texto, função | 'denovo' | 'numeros' | null, classe]]}
     n junta o que já foi lido escrito: {ciis: cada CII lido, na ordem; le, tipo, carga, validade: {v, conf, vezes}}; ms = tempo procurando; foto = é a última chance;
     numeros = os números escritos também estão sendo lidos
   digitar: função do botão "Digitar o número", aoFechar */
export function abrir(o) {
  const antes = document.activeElement, cam = document.createElement('div'); cam.id = 'cam'; cam.setAttribute('role', 'dialog'); cam.setAttribute('aria-modal', 'true'); cam.setAttribute('aria-label', o.titulo); cam.tabIndex = -1;
  cam.innerHTML = `<div class="vis"></div><div class="cam-s"></div><div class="mira"><i></i></div><div class="cam-t"><b>${esc(o.titulo)}</b><button type="button" data-c="luz" aria-label="Lanterna" aria-pressed="false" hidden>${LUZ}</button><button type="button" data-c="fecha" aria-label="Fechar a câmera">${IX}</button></div><div class="cam-b"></div><input type="file" accept="image/*" capture="environment" hidden>`;
  document.body.append(cam); cam.focus({preventScroll: true});
  const vis = cam.querySelector('.vis'), mira = cam.querySelector('.mira'), base = cam.querySelector('.cam-b'), arq = cam.querySelector('input'), luz = cam.querySelector('[data-c=luz]');
  const nada = () => ({ciis: []});
  let vez = 0, trilha = null, video = null, vivo = true, foto = false, res = null, N = nada(), numeros = false; // numeros = os 20 MB já estão no aparelho
  let lidos = [], evita = 0; // códigos da última leitura e até quando não aceitar os mesmos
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
  const mb = x => Math.round(x / 1048576);
  const baixando = m => {
    if (!vivo) return; if (!base.querySelector('.cam-p')) { comBotoes = null; base.innerHTML = '<p class="cam-d" role="status"></p><div class="cam-p"><i></i></div>'; }
    base.querySelector('.cam-d').textContent = m.parte < 1 ? `Baixando a leitura de números: ${mb(m.parte * m.total)} de ${mb(m.total)} MB` : 'Preparando a leitura…'; base.querySelector('.cam-p i').style.transform = `scaleX(${m.parte})`;
  };

  function junta(n) { // o mesmo número lido duas vezes vale mais que uma leitura só
    if (n && n.cii) N.ciis.push(n.cii.v);
    for (const k of ['le', 'tipo', 'carga', 'validade']) if (n && n[k]) { const a = N[k]; if (a && a.v === n[k].v) { a.vezes++; a.conf = Math.max(a.conf, n[k].conf); } else if (!a || a.vezes < 2) N[k] = {v: n[k].v, conf: n[k].conf, vezes: 1}; }
    return N;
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

  const quadro = () => { const w = video.videoWidth, h = video.videoHeight, L = Math.min(w, h * 1.28), A = Math.min(h, L / 1.28); return recorte(video, (w - L) / 2, Math.max(0, (h - A) * .42), L, A, 1440); };
  async function procura(v, aviso) {
    const giros = [[0], [0, 8], [0, -8], [0, 16], [0, -16]], lados = [736, 960, 800], ini = performance.now(), nat = await doAparelho();
    let k = 0, temLeitor = true, abriu = false, oferta = false, inutil = false; // inutil = o código lido não diz qual é o extintor
    estado('lendo'); diz(aviso || o.pede, bts(aviso && ['nums', 'Tentar de novo'], DIGITAR)); if (aviso) oferta = true;
    while (v === vez && vivo && video) {
      if (!video.videoWidth) { await espera(100); continue; }
      const ms = performance.now() - ini; let codigos = [], d = null;
      if (nat) try { codigos = (await nat.detect(video)).map(b => ({t: b.rawValue, f: b.format})); } catch (_) {}
      if (!codigos.length && temLeitor) { d = quadro(); try { codigos = await leCodigos(d, giros[k % giros.length]); } catch (_) { temLeitor = false; } }
      if (v !== vez) return;
      if (performance.now() < evita) codigos = codigos.filter(c => !lidos.includes(c.t));
      if (!temLeitor && !nat && !numeros) { vez++; estado(''); return diz('A leitura ainda não foi baixada neste aparelho. Abra a câmera uma vez com sinal.', bts(['liga', 'Tentar de novo'], DIGITAR)); }
      // com um código que resolve, os números só importam quando a leitura precisa deles; sem ele, os dois se revezam
      let n = null;
      if (numeros && (o.numeros || ((!codigos.length || inutil) && ms > 1800 && k % 3 === 0))) {
        if (!abriu) { try { await abreNumeros(m => { if (m.parte < 1) baixando(m); }); abriu = true; } catch (_) { numeros = false; } if (v !== vez) return; }
        if (abriu) { try { n = await leNumeros(d || quadro(), {lado: lados[k % 3], ate: 1800}); } catch (_) {} if (v !== vez) return; }
      }
      const r = await o.ler({codigos, n: junta(n), ms, foto: false, numeros}); if (trata(r)) { lidos = codigos.map(c => c.t); return; }
      inutil = !!(r && r.segue);
      if (!numeros && !oferta && navigator.onLine && ms > (o.numeros ? 0 : 3500)) { oferta = true; diz(r && r.segue || (o.numeros ? o.pede : 'Ainda sem código legível. O app também lê os números escritos.'), bts(['nums', 'Ler os números (baixa 20 MB, uma vez)'], DIGITAR)); }
      k++; await espera(50);
    }
  }
  async function baixaNumeros() {
    const v = ++vez; estado(''); diz('Baixando a leitura de números…', ' ');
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
    if (nat) try { codigos = (await nat.detect(b)).map(x => ({t: x.rawValue, f: x.format})); } catch (_) {}
    if (!codigos.length) try { codigos = await leCodigos(d, [0, 7, -7, 14, -14, 21, -21]); } catch (_) {}
    if (v !== vez) return;
    numeros = pronto || await guardados(PESADOS);
    // primeiro o código sozinho; depois os números, até resolver: a foto inteira, mais de perto e em outro tamanho (o que sai cortado numa sai inteiro na outra)
    const falta = r => !r || r.segue, ler = foto => o.ler({codigos, n: N, ms: foto ? Infinity : 0, foto, numeros}); let r = await ler(false);
    if (numeros && falta(r)) try {
      await abreNumeros(m => { if (m.parte < 1) baixando(m); });
      for (const [img, lado] of [[() => d, 960], [() => recorte(b, b.width * .12, b.height * .2, b.width * .76, b.height * .6, 1920), 960], [() => d, 800]]) {
        if (v !== vez) return; junta(await leNumeros(img(), {lado, ate: 5000})); if (!falta(r = await ler(false))) break;
      }
    } catch (_) {}
    if (v !== vez) return;
    if (falta(r)) r = await ler(true);
    if (trata(r)) return;
    diz(r && r.segue || (numeros || !navigator.onLine ? 'Não consegui ler. Chegue mais perto e evite reflexo.' : 'Nenhum código legível nesta foto. O app também lê os números escritos.'), bts(!numeros && navigator.onLine && ['nums', 'Ler os números (baixa 20 MB, uma vez)'], FOTO, DIGITAR));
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
