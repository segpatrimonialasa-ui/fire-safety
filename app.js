/* Fire Safety 2.0 — extintores, hidrantes e remessas
   Tudo é gravado primeiro no aparelho (IndexedDB) e enviado ao Supabase por uma fila. */
'use strict';
(() => {
const VERSAO = '1.26.0';
const CFG = window.FS_CONFIG || {};
const TZ = 'America/Sao_Paulo';
const PIN_TAM = 6;
const INATIVIDADE_MS = 60 * 60 * 1000; // 1 hora sem uso encerra a sessão (Samuel, 22/12)
const SYNC_MS = 60 * 1000;
const REINC_MS = 6 * 60 * 60 * 1000;
const PAGINA = 60;

/* ------------------------------------------------------------------ utilidades */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const CK = '<svg viewBox="0 0 16 16"><path d="M3 8.5l3.2 3L13 4.5"/></svg>';
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
const pad2 = n => String(n).padStart(2, '0');
const mesDe = d => { d = new Date(d); return d.getFullYear() + '-' + pad2(d.getMonth() + 1); };
const diaDe = d => new Date(d).getDate();
const fData = d => d ? new Date(d).toLocaleDateString('pt-BR', {day:'2-digit', month:'2-digit', year:'numeric'}) : '';
const fDataHora = d => d ? new Date(d).toLocaleString('pt-BR', {day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : '';
const fHora = d => new Date(d).toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'});
const nomeMes = ym => { const [y, m] = ym.split('-'); return new Date(+y, +m - 1, 1).toLocaleDateString('pt-BR', {month:'long', year:'numeric'}); };
// validade é tratada por mês: "2027-03-31" vale até o fim de março de 2027
const mesValidade = v => v ? String(v).slice(0, 7) : null;
const fValidade = v => v ? String(v).slice(5, 7) + '/' + String(v).slice(0, 4) : 'Não informada';
const ultimoDia = ym => { const [y, m] = ym.split('-').map(Number); return ym + '-' + pad2(new Date(y, m, 0).getDate()); };
const fCarga = l => l.carga != null ? String(l.carga).replace('.', ',') + ' ' + (l.unidade || '').toLowerCase() : '';
const temConfig = () => CFG.url && CFG.chave && !/COLE_AQUI/.test(CFG.url + CFG.chave);
const ERROS = {
  LOGIN_INVALIDO: 'E-mail ou PIN incorretos.',
  BLOQUEADO: 'Muitas tentativas. Aguarde ou peça a um Admin para desbloquear.',
  PIN_INVALIDO: 'PIN recusado. Crie outro, diferente do atual.',
  SESSAO_INVALIDA: 'Sessão expirada. Entre novamente com seu PIN.',
  LE_NAO_EXISTE: 'Este LE não existe no banco.',
};
// foto vinda do banco: só entra na tela se for JPEG em base64 puro, do começo ao fim (nada além disso vira parte da página)
const FOTO_INI = 'data:image/jpeg;base64,';
const fotoValida = f => typeof f === 'string' && f.startsWith(FOTO_INI) && f.length > FOTO_INI.length && !/[^A-Za-z0-9+/=]/.test(f.slice(FOTO_INI.length));
const EMAIL_APERAM = /^[^@\s]+@aperam\.com$/i; // e-mails do sistema só saem para a empresa (decisão do Samuel, 22/12)
// a mesma frase para e-mail inexistente e PIN errado: a tela não revela quem tem conta
ERROS.EMAIL_NAO_CADASTRADO = ERROS.PIN_INCORRETO = ERROS.LOGIN_INVALIDO;
const msgErro = e => ERROS[e] || e || 'Erro inesperado.';

/* ------------------------------------------------------------------ banco local (IndexedDB) */
const DB = {
  db: null,
  abrir() {
    return new Promise((ok, falha) => {
      const r = indexedDB.open('fire-safety-2', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('kv');
        d.createObjectStore('les', {keyPath: 'numero'});
        d.createObjectStore('insp', {keyPath: 'id'});
        d.createObjectStore('fila', {keyPath: 'chave'});
      };
      r.onsuccess = () => { this.db = r.result; ok(); };
      r.onerror = () => falha(r.error);
    });
  },
  tx(store, modo, fn) {
    return new Promise((ok, falha) => {
      const t = this.db.transaction(store, modo);
      const s = t.objectStore(store);
      let res;
      const req = fn(s);
      if (req) req.onsuccess = () => { res = req.result; };
      t.oncomplete = () => ok(res);
      t.onerror = () => falha(t.error);
      t.onabort = () => falha(t.error);
    });
  },
  get(store, key) { return this.tx(store, 'readonly', s => s.get(key)); },
  all(store) { return this.tx(store, 'readonly', s => s.getAll()); },
  put(store, val, key) { return this.tx(store, 'readwrite', s => key === undefined ? s.put(val) : s.put(val, key)); },
  del(store, key) { return this.tx(store, 'readwrite', s => s.delete(key)); },
  putMany(store, arr) { return this.tx(store, 'readwrite', s => { arr.forEach(v => s.put(v)); }); },
  delMany(store, keys) { return this.tx(store, 'readwrite', s => { keys.forEach(k => s.delete(k)); }); },
};
const kv = { get: k => DB.get('kv', k), set: (k, v) => DB.put('kv', v, k), del: k => DB.del('kv', k) };

/* ------------------------------------------------------------------ servidor (Supabase) */
class ErroRede extends Error {}
class ErroServidor extends Error {}
async function rpc(fn, args, tempo = 30000) {
  const h = {'Content-Type': 'application/json', apikey: CFG.chave};
  // chaves novas (sb_publishable_...) não podem ir no Authorization; a anon antiga (JWT) vai nos dois
  if (!CFG.chave.startsWith('sb_')) h.Authorization = 'Bearer ' + CFG.chave;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), tempo);
  let r;
  try {
    r = await fetch(CFG.url.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn, {method: 'POST', headers: h, body: JSON.stringify(args || {}), signal: ctl.signal});
  } catch (e) {
    throw new ErroRede('sem conexão');
  } finally { clearTimeout(t); }
  const txt = await r.text();
  if (!r.ok) {
    let m = txt;
    try { m = JSON.parse(txt).message || txt; } catch (_) {}
    if (r.status >= 500 || [0, 402, 429].includes(r.status)) throw new ErroRede(m); // 402 e 429: o Supabase cortou por limite de uso. Os registros esperam na fila
    throw new ErroServidor(m);
  }
  return txt ? JSON.parse(txt) : null;
}

/* ------------------------------------------------------------------ estado */
const S = {
  online: navigator.onLine, sincronizando: false, ultimoErro: null, manut: null, bManut: false, fora: 0,
  user: null, token: null,
  les: new Map(), insp: new Map(), fila: [],
  reinc: {}, ncTipos: [], motivos: [], usuarios: null, destinatarios: null,
  ultimaSync: null,
  view: 'les', q: '', por: 'le', area: '', grupo: '', st: '', limite: PAGINA, lview: '', trat: '',
  pin: '', pinOcupado: false, loginEmail: '', modoPin: 'entrar', novoPin: null,
  ultimoToque: Date.now(),
  idx: null, ult: null, abertas: null, inc: null, conf: new Map(), inv: null, pronto: '',
  pontos: new Map(), pontosDesde: '', prep: null, b124: false, rd: null, dz: null, filtros: {}, cad: null,
  rem: null, remEm: 0, remErro: null, remFiltro: 'aberto', nr: null,
  hid: new Map(), recolh: new Map(), irreg: new Map(), hidCiclo: null, hidTipos: [], hidLim: null, pview: 'ext', pgAb: new Set(), asec: '', bancoV: '', rview: 'ext', mfar: 'envio', msel: new Set(), hidOk: false, hidSemBanco: false, hidx: null,
  hq: '', hst: '', hgrupo: '', harea: '', hview: '', rc: null, hf: null,
  relatos: new Map(), b112: false, b114: false, relx: null, rqf: '', rsel: null, fotos: new Map(), sujo: false, feito: null, relAdm: null, irrRel: null, tano: null,
  pano: {}, panoCarr: {}, panoErr: {}, panoSem: {}, pmes: null, thCiclos: null, pAno: null, cmp: null, enviouEm: 0, mano: null, rmes: 0, rfr: '', hcobTodas: false, lc: {}, lcOn: null, remTent: 0,
};

/* Partes em arquivo separado: o próximo da ronda (PX) e os desenhos (DZ). Vêm do próprio aparelho, junto com o app.
   Se não abrirem, a ronda fica sem sugestão e a não conformidade segue pela lista de nomes. */
let PX = null, DZ = null;
const arquivo = n => import(`./${n}.js?v=${VERSAO}`);
async function abrirPartes() {
  await Promise.all([arquivo('proximo').then(m => { PX = m; }), arquivo('desenhos').then(m => { DZ = m; })]).catch(() => {});
  if (S.user && !sheetAberto() && !janelaAberta()) render();
}

/* Índice do mês atual: status de cada LE, recalculado quando algo muda */
function indice() {
  if (!S.idx) S.idx = indiceDe(S.insp.values(), mesDe(Date.now()));
  return S.idx;
}
// por LE no mês: último registro, aguardando, nº de registros (reinspeções à parte) e não conformidades do mês
function indiceDe(lista, mes) {
  const porLe = new Map();
  const dias = new Array(32).fill(0);
  for (const i of lista) {
    if (mesDe(i.feito_em) !== mes) continue;
    dias[diaDe(i.feito_em)]++;
    let e = porLe.get(i.le);
    if (!e) { e = {ultima: null, ag: null, n: 0, nc: null, tnc: new Set()}; porLe.set(i.le, e); }
    if (i.status === 'ag') { if (!e.ag || i.feito_em > e.ag.feito_em) e.ag = i; }
    else {
      e.n++;
      if (i.status === 'nc') { if (!e.nc || i.feito_em < e.nc.feito_em) e.nc = i; (i.tipos || []).forEach(t => e.tnc.add(t)); }
      if (!e.ultima || i.feito_em > e.ultima.feito_em) e.ultima = i;
    }
  }
  return {mes, porLe, dias};
}
const invalidar = () => { S.idx = S.ult = S.abertas = S.inc = null; };
function status(numero) {
  const e = indice().porLe.get(numero);
  if (e && e.ultima) return 'ok';
  if (e && e.ag) return 'ag';
  return 'pe';
}
const lesAtivos = () => [...S.les.values()].filter(l => l.ativo !== false);
const ehGestor = () => S.user && (S.user.perfil === 'Admin' || S.user.perfil === 'Líder'); // gestão: Admin e Líder
const isAdmin = () => S.user && S.user.perfil === 'Admin';
const banco17 = () => S.bancoV >= '1.7';
// envio das mangueiras para teste: só Admin e Líder, e só com o banco 1.7
const podeMang = () => banco17() && ehGestor();
// Operacional não altera validade e CII no cadastro nem o acompanhamento da remessa (vale também no banco 1.11)
const podeCarga = () => ehGestor() || S.b117, podeAcompanhar = ehGestor, veHist = ehGestor, vePainel = ehGestor, podeCadastrar = ehGestor; // validade e CII à mão: todos (banco 1.17), com registro na Auditoria; histórico, Painel e cadastro novo: só Líder e Admin

/* ------------------------------------------------------------------ interface básica */
/* relógio do aparelho diferente do servidor: avisa uma vez por sessão (o servidor corrige o horário dos registros) */
function avisarRelogio(desvio) {
  if (!(Math.abs(desvio) > 5 * 60e3) || S.avisoRelogio) return;
  S.avisoRelogio = true;
  const m = Math.round(Math.abs(desvio) / 60e3), q = m >= 2880 ? Math.round(m / 1440) + ' dias' : m >= 120 ? Math.round(m / 60) + ' h' : m + ' min';
  setTimeout(() => toast(`Relógio do aparelho ${q} ${desvio > 0 ? 'atrasado' : 'adiantado'}. Ative data e hora automáticas.`, 6000), 1200);
}
/* registro que chegou ao servidor bem depois de feito (sem internet ou relógio mexido) */
const localInsp = g => !g ? '' : `<small>${g.falha ? (g.falha === 'negada' ? 'Local: sem permissão no aparelho' : 'Local: sem leitura') : (g.dist == null ? (g.prec > 1000 ? 'Local impreciso' : 'Local registrado') : g.longe ? `<b class="red">A ${fDist(g.dist)} do ponto habitual</b>` : `A ${fDist(g.dist)} do ponto habitual`) + `, margem ${fDist(g.prec)}${g.poucas ? ' · poucas\u00a0leituras' : ''}`}</small>${g.falha ? '' : `<a class="ib" href="${mapa(g.lat, g.lng)}" target="_blank" rel="noopener" aria-label="Ver no mapa" title="Ver no mapa">${PINO}</a>`}`;
const atraso = x => x && x.recebido_em && x.inspetor !== 'planilha' && Date.parse(x.recebido_em) - Date.parse(x.feito_em) > 3600e3 ? ' · enviado em ' + fDataHora(x.recebido_em) : '';
function toast(t, ms = 2800) { const e = $('toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => e.classList.remove('on'), ms); }
function mostrar(id) { ['setup', 'login', 'app'].forEach(s => $(s).classList.toggle('hide', s !== id)); }
/* ficha lateral. "troca" = uma ficha no lugar da outra, sem repetir a entrada do fundo */
function sheet(html, fixa) {
  const troca = sheetAberto() || performance.now() - (fecharSheet.em || -1e3) < 80; fecharSheet(true);
  document.querySelectorAll('.sheet.sai').forEach(s => s.remove());
  const d = document.createElement('div'); d.className = 'sheet' + (troca ? ' troca' : ''); d.innerHTML = '<div role="dialog" aria-modal="true">' + html + '</div>';
  d.addEventListener('click', e => { if (e.target === d && !fixa) pedirFechar(); });
  // digitou ou marcou algo: fechar sem salvar pergunta antes
  const sujar = e => { if (!e.target.closest('[data-livre]')) S.sujo = true; };
  d.addEventListener('input', sujar); d.addEventListener('change', sujar);
  document.body.appendChild(d); const f = d.querySelector('.x'); if (f) f.focus({preventScroll: true}); agendarHist(); return d;
}
function fecharSheet(ja) {
  S.sujo = false; S.dz = null; if (ja !== true && S.view !== 'ronda') gpsSolta();
  document.querySelectorAll('.sheet:not(.sai)').forEach(s => {
    if (ja === true || semMovimento()) return s.remove();
    // saída curta: o que está saindo perde os nomes, para não ser confundido com a próxima ficha
    fecharSheet.em = performance.now(); s.classList.add('sai'); s.inert = true;
    s.querySelectorAll('[id],[name],.resol').forEach(e => { e.removeAttribute('id'); e.removeAttribute('name'); e.classList.remove('resol'); });
    setTimeout(() => s.remove(), 190);
  });
  agendarHist();
}
const semMovimento = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function pedirFechar() {
  if (!S.sujo) return fecharSheet();
  janela({titulo: 'Fechar sem salvar?', texto: 'O que você preencheu nesta ficha será perdido.', acoes: [['Continuar preenchendo', null, 'pri'], ['Fechar sem salvar', () => fecharSheet(), 'sec']]});
}
/* janela de pergunta, no centro da tela. acoes: [texto, função, classe]; "fixa" não fecha tocando fora */
function janela({titulo, texto = '', corpo = '', acoes, fixa, tipo = ''}) {
  fecharJanela();
  const d = document.createElement('div'), antes = document.activeElement; d.className = 'janela'; d.dataset.tipo = tipo;
  d.innerHTML = `<div role="alertdialog" aria-modal="true" aria-labelledby="jTit">${tipo === 'versao' ? '<img class="j-logo" src="emblema.webp" alt="">' : ''}<h3 id="jTit">${esc(titulo)}</h3>${texto ? `<p>${esc(texto)}</p>` : ''}${corpo}<div class="jac">${acoes.map(([t, , c], i) => `<button type="button" class="${c}" data-j="${i}">${esc(t)}</button>`).join('')}</div></div>`;
  d.addEventListener('click', e => {
    const b = e.target.closest('[data-j]');
    if (b) { const f = acoes[+b.dataset.j][1]; if (!f || f(b) !== false) d.fechar(); } else if (e.target === d && !fixa) d.fechar();
  });
  d.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !fixa) { e.stopPropagation(); return d.fechar(); }
    if (e.key !== 'Tab') return;
    const f = [...d.querySelectorAll('button,input,textarea')].filter(x => !x.disabled && x.offsetParent), u = f[f.length - 1];
    if (e.shiftKey ? document.activeElement === f[0] : document.activeElement === u) { e.preventDefault(); (e.shiftKey ? u : f[0]).focus(); }
  });
  d.fechar = () => { d.remove(); if (antes && antes.isConnected) antes.focus({preventScroll: true}); agendarHist(); };
  document.body.appendChild(d); (d.querySelector('.pri') || d.querySelector('button')).focus({preventScroll: true});
  return d;
}
function fecharJanela() { const d = document.querySelector('.janela'); if (d) { d.fechar = () => {}; d.remove(); } }
const janelaAberta = () => document.querySelector('.janela');

/* Seta de voltar do aparelho: cada tela aberta por cima vale uma "página" no histórico do navegador.
   Voltar fecha a ficha, depois volta para Inspecionar (o que veio de Mais volta antes para lá) e, no fim, pergunta antes de sair.
   O navegador ignora páginas criadas sem toque da pessoa: por isso só são criadas depois de um toque (H.toque). */
const H = {n: 0, ida: false, toque: false, t: 0, fim: 0};
const nivel = () => (S.user && !$('app').classList.contains('hide') ? 1 + (onde() !== 'les' ? 1 : 0) + (daMais() ? 1 : 0) + (S.view === 'admin' && S.asec && estreito() ? 1 : 0) + (emTrat() && S.trat && estreito() ? 1 : 0) + (naFichaRonda() ? 1 : 0) + (sheetAberto() ? 1 : 0) + (CAM ? 1 : 0) : 0);
const naFichaRonda = () => S.view === 'ronda' && !!S.rd && S.rd.le != null;
function agendarHist() { clearTimeout(H.t); H.t = setTimeout(() => { ajustarHist(); depoisDaFicha(); }, 0); }
function ajustarHist() {
  if (H.ida) return;
  const d = nivel() - H.n;
  if (d < 0) mover(d);
  else if (d > 0 && H.toque) { for (let i = 0; i < d; i++) history.pushState({n: ++H.n}, ''); H.toque = false; }
}
function mover(d) { H.ida = true; history.go(d); H.fim = setTimeout(chegou, 700); }
function chegou() { clearTimeout(H.fim); H.ida = false; H.n = (history.state && history.state.n) || 0; agendarHist(); }
function aoVoltar(e) {
  if (H.ida) return chegou();
  if (!e.state) { guardarLink(H.n + 1); return agendarHist(); } // tocou num aviso do Google Chat com o app aberto
  const n = e.state.n || 0, subiu = n > H.n; H.n = n; H.toque = false;
  if (subiu) { if (janelaAberta() && janelaAberta().dataset.tipo === 'saida') fecharJanela(); return agendarHist(); }
  const j = janelaAberta();
  if (j) { if (!['versao', 'ciencia', 'incons'].includes(j.dataset.tipo)) j.fechar(); return mover(1); }
  if (CAM && nivel() > n) CAM.fechar();
  if (sheetAberto() && nivel() > n) { if (S.sujo) { mover(1); return pedirFechar(); } fecharSheet(); }
  if (S.view === 'admin' && S.asec && estreito() && nivel() > n) { S.asec = ''; render(); }
  if (emTrat() && S.trat && estreito() && nivel() > n) { S.trat = ''; S.limite = PAGINA; render(); window.scrollTo(0, 0); }
  if (naFichaRonda() && nivel() > n) { S.rd.le = null; render(); scrollTo(0, 0); }
  if (daMais() && nivel() > n) irPara('mais');
  if (onde() !== 'les' && nivel() > n) irPara('les');
  if (!n && S.user) janela({titulo: 'Sair do aplicativo?', texto: 'Para sair, toque de novo na seta de voltar. Os registros feitos estão salvos.', acoes: [['Continuar no aplicativo', null, 'pri'], ['Encerrar minha sessão', () => { sair(); }, 'sec']], tipo: 'saida'});
}
const sheetAberto = () => !!document.querySelector('.sheet:not(.sai)');
const cab = (sub, titulo) => `<div class="sh-h"><div><p class="note" style="margin:0">${esc(sub)}</p><h3>${esc(titulo)}</h3></div><button class="x" type="button" data-act="fechar" aria-label="Fechar">×</button></div>`;
// quem registrou: o banco guarda o e-mail; a tela mostra o nome
function nomeDe(v) {
  if (!/@/.test(v || '')) return v || '';
  const u = (S.usuarios || []).concat(S.user || []).find(x => x.email === v);
  return u ? u.nome : v.split('@')[0].replace(/\d+$/, '').split(/[._-]+/).filter(Boolean).map(cap).join(' ');
}
const stTx = {ok: 'Inspecionado', pe: 'Pendente', ag: 'Aguardando inspeção', nc: 'Não conforme'};
const stH = (s, extra = '') => `<span class="st ${s}" title="${stTx[s]}"><i>${s === 'ok' ? CK : s === 'nc' ? '!' : ''}</i><span class="tx">${stTx[s]}</span>${extra}</span>`;
function ocupado(btn, sim, txt) { if (!btn) return; if (sim) { btn.dataset.txt = btn.textContent; btn.textContent = txt || 'Aguarde…'; btn.disabled = true; btn.classList.add('ocup'); } else { btn.textContent = btn.dataset.txt || btn.textContent; btn.disabled = false; btn.classList.remove('ocup'); } }

function pillSync() {
  const el = $('sync'); if (!el) return;
  const n = S.fila.length;
  const comErro = S.fila.filter(f => f.erro).length;
  el.classList.toggle('off', !S.online && !foraDoAr());
  el.classList.toggle('fora', foraDoAr()); // a faixa já explica: no celular fica só o ponto
  el.classList.toggle('bad', S.online && comErro > 0);
  el.classList.toggle('run', S.sincronizando);
  $('syncN').textContent = n || '';
  $('syncTx').textContent = (S.sincronizando && !foraDoAr() ? 'Sincronizando' : S.online ? 'Online' : semTx()) + (n ? ' · ' + n + ' na fila' : '');
  el.setAttribute('aria-label', $('syncTx').textContent);
  faixaManut(); filaNaRonda();
}

/* ------------------------------------------------------------------ manutenção
   Dois casos, com o mesmo cuidado de dizer que nada se perde:
   1. o Admin ligou o aviso (vem do banco);
   2. o banco não responde e o aparelho tem internet, porque o site abre. Aí o aviso do banco não chegaria: o app percebe sozinho. */
async function siteNoAr() { // HEAD passa direto pela internet, sem a cópia guardada no aparelho
  if (!navigator.onLine) return false;
  const c = new AbortController(), t = setTimeout(() => c.abort(), 8000);
  try { return (await fetch('config.js?n=' + Date.now(), {method: 'HEAD', cache: 'no-store', signal: c.signal})).ok; } catch (_) { return false; } finally { clearTimeout(t); }
}
const foraDoAr = () => !S.online && S.fora >= 2; // duas tentativas seguidas: uma só pode ser sinal fraco
const semTx = () => (foraDoAr() ? 'Sistema fora do ar' : 'Sem sinal');
async function conferirFora() {
  S.fora = await siteNoAr() ? S.fora + 1 : 0;
  if (S.fora === 1) setTimeout(() => { if (S.user && S.fora === 1) sincronizar(); }, 12000);
  pillSync(); avisarManut();
}
function receberManut(r) {
  const antes = S.manut; S.bManut = !!r.aviso_manutencao; S.manut = r.manutencao || null;
  if (antes && !S.manut) toast('Manutenção encerrada.');
}
function faixaManut() {
  const e = $('manu'), fora = foraDoAr(), h = !S.user || !(S.manut || fora) ? ''
    : S.manut ? `<span><b>Aplicativo em manutenção</b> desde ${fHora(S.manut)}. Pode continuar: os registros ficam salvos.</span>${isAdmin() && S.online ? '<button type="button" data-act="manutFim">Encerrar</button>' : ''}`
      : '<span><b>Sistema fora do ar.</b> Pode continuar: os registros ficam salvos.</span>';
  if (e.innerHTML !== h) e.innerHTML = h;
  e.classList.toggle('hide', !h);
}
// a janela aparece uma vez por pessoa em cada manutenção; depois fica só a faixa
function avisarManut() {
  const fora = !S.manut && foraDoAr(); if (!S.user || !(S.manut || fora) || $('app').classList.contains('hide') || $('splash') || preenchendo() || janelaAberta()) return;
  const k = (S.manut || 'fora ' + hojeIso()) + ' ' + S.user.email; let L = []; try { L = JSON.parse(localStorage.getItem('fs-manut')) || []; } catch (_) {}
  if (L.includes(k)) return;
  try { localStorage.setItem('fs-manut', JSON.stringify([...L, k].slice(-40))); } catch (_) {}
  janela({titulo: fora ? 'Sistema fora do ar' : 'Aplicativo em manutenção', texto: (fora ? 'O aparelho tem internet, mas o servidor não responde. Pode ser uma manutenção. ' : 'O sistema está sendo atualizado e pode aparecer sem sinal por alguns minutos. ') +
    'Continue as inspeções normalmente: tudo fica salvo neste aparelho e é enviado sozinho depois.', acoes: [['Entendi', null, 'pri']], tipo: 'manut'});
}
async function ligarManut(ligar, btn) {
  ocupado(btn, true);
  try {
    const r = await rpc('avisar_manutencao', {p_token: S.token, p_ligar: ligar}); if (!r.ok) { ocupado(btn, false); return toast(r.erro); }
    S.manut = r.manutencao || null;
    if (S.manut) try { localStorage.setItem('fs-manut', JSON.stringify([...(JSON.parse(localStorage.getItem('fs-manut')) || []), S.manut + ' ' + S.user.email].slice(-40))); } catch (_) {} // quem ligou já sabe
    pillSync(); render(); toast(S.manut ? 'Aviso ligado. A equipe vê em até 1 minuto.' : 'Manutenção encerrada.');
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo.' : msgErro(e.message)); }
}

/* ------------------------------------------------------------------ aparência (tema e modo de cada usuário) */
// A escolha fica salva na conta (vale em qualquer aparelho) e também neste aparelho, para abrir já no tema.
const TEMAS = [['brigada', 'Brigada', 'Grafite, vermelho e branco'], ['aperam', 'Aperam', 'Roxo, laranja e branco'], ['aco', 'Aço', 'Azul-aço e cinza'], ['carvao', 'Carvão', 'Neutros quentes e vermelho'], ['neutro', 'Neutro', 'Preto, cinza e branco']];
const MODOS = [['auto', 'Automático'], ['claro', 'Claro'], ['escuro', 'Escuro']];
const APAR_PADRAO = {tema: 'brigada', modo: 'auto'};
const aparValida = a => (a && TEMAS.some(t => t[0] === a.tema) && MODOS.some(m => m[0] === a.modo) ? {tema: a.tema, modo: a.modo} : null);
const aparAtual = () => ({tema: document.documentElement.dataset.tema, modo: document.documentElement.dataset.modo});
function aplicarAparencia(a, animar) {
  a = aparValida(a) || APAR_PADRAO;
  const h = document.documentElement;
  try { localStorage.setItem('fs-aparencia', JSON.stringify(a)); } catch (_) {}
  if (h.dataset.tema === a.tema && h.dataset.modo === a.modo) return;
  const trocar = () => {
    h.dataset.tema = a.tema; h.dataset.modo = a.modo;
    const m = document.querySelector('meta[name=theme-color]'), t = document.createElement('i');
    t.style.color = 'var(--rail1)'; document.body.appendChild(t);
    if (m) m.content = getComputedStyle(t).color; t.remove();
  };
  if (animar && document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(trocar);
  else trocar();
}
async function aparenciaDaConta() {
  const p = await kv.get('apar:' + S.user.email).catch(() => null);
  aplicarAparencia((p && p.pend ? p.a : aparValida(S.user.aparencia)) || (p && p.a) || APAR_PADRAO);
}
async function escolherAparencia(a) {
  aplicarAparencia(a, true);
  S.user.aparencia = a;
  await kv.set('apar:' + S.user.email, {a, pend: true});
  document.querySelectorAll('[data-tema-op]').forEach(b => b.setAttribute('aria-checked', b.dataset.temaOp === a.tema));
  document.querySelectorAll('[data-modo-op]').forEach(b => { b.classList.toggle('on', b.dataset.modoOp === a.modo); b.setAttribute('aria-checked', b.dataset.modoOp === a.modo); });
  enviarAparencia();
}
async function enviarAparencia() {
  if (!S.user || !S.token) return;
  const k = 'apar:' + S.user.email, p = await kv.get(k);
  if (!p || !p.pend) return;
  try {
    const r = await rpc('salvar_aparencia', {p_token: S.token, p_tema: p.a.tema, p_modo: p.a.modo}, 15000);
    const agora = await kv.get(k);
    if (r && r.ok && agora && agora.a.tema === p.a.tema && agora.a.modo === p.a.modo) await kv.set(k, {a: p.a, pend: false});
  } catch (_) { /* sem sinal ou banco ainda sem a função: tenta de novo na próxima sincronização */ }
}
async function receberAparencia(a) {
  const k = 'apar:' + S.user.email, p = await kv.get(k);
  if (p && p.pend) return; // escolha feita neste aparelho e ainda não enviada vale mais
  a = aparValida(a); if (!a) return;
  await kv.set(k, {a, pend: false});
  aplicarAparencia(a, false);
}
/* Foto de perfil (opcional). Fica na conta e, neste aparelho, na lista de quem já entrou aqui. */
const BONECO = '<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="16" r="6.8"/><path d="M5.5 42c.6-10.6 6.5-16.2 14.5-16.2S33.9 31.4 34.5 42z"/></svg>';
const avatar = email => { const f = S.fotos.get(email); return `<span class="foto">${f && fotoValida(f) ? `<img src="${f}" alt="">` : BONECO}</span>`; };
async function carregarFotos(emails) { for (const e of emails) { const x = await kv.get('foto:' + e).catch(() => null); if (x && x.f) S.fotos.set(e, x.f); else S.fotos.delete(e); } }
async function guardarFoto(email, f, em) {
  if (f) { S.fotos.set(email, f); await kv.set('foto:' + email, {f, em}); } else { S.fotos.delete(email); await kv.del('foto:' + email); }
  if (S.user && S.user.email === email) { desenharEu(); document.querySelectorAll('.sheet:not(.sai) .conta .foto').forEach(e => { e.outerHTML = avatar(email); }); const r = $('ctRem'); if (r) r.classList.toggle('hide', !f); }
}
// a conta diz quando a foto mudou; só então ela é baixada
async function receberFoto(u) {
  if (u.foto_em === undefined) return;
  const x = await kv.get('foto:' + u.email).catch(() => null), tk = S.token;
  if ((x ? x.em : null) === u.foto_em) return;
  if (!u.foto_em) return guardarFoto(u.email, null);
  const f = await rpc('foto_perfil', {p_token: tk}, 20000);
  if (fotoValida(f)) await guardarFoto(u.email, f, u.foto_em);
}
async function fotoQuadrada(file, lado = 224) {
  const img = await createImageBitmap(file), k = Math.min(img.width, img.height), c = document.createElement('canvas'); c.width = c.height = lado;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, lado, lado); g.imageSmoothingQuality = 'high';
  g.drawImage(img, (img.width - k) / 2, (img.height - k) / 2, k, k, 0, 0, lado, lado);
  let q = 0.85, f = c.toDataURL('image/jpeg', q); while (f.length > 40000 && q > 0.4) { q -= 0.1; f = c.toDataURL('image/jpeg', q); }
  return f;
}
async function trocarFoto(file) {
  const u = S.user, b = document.querySelector('.ct-foto'); if (!u || (b && b.classList.contains('ocup'))) return;
  let f = ''; if (file) try { f = await fotoQuadrada(file); } catch (_) { return toast('Não foi possível ler a foto. Escolha outra.'); }
  if (b) b.classList.add('ocup');
  try {
    const r = await rpc('salvar_foto_perfil', {p_token: S.token, p_foto: f}, 20000);
    if (!r.ok) return toast(r.erro);
    await guardarFoto(u.email, f || null, r.em); toast(f ? 'Foto atualizada.' : 'Foto removida.');
  } catch (e) { toast(e instanceof ErroRede ? 'Trocar a foto precisa de sinal.' : msgErro(e.message)); } finally { if (b) b.classList.remove('ocup'); }
}
/* quem está usando o app: nome e foto sempre à vista, no alto */
function desenharEu() {
  const u = S.user; if (!u) return;
  $('eu').innerHTML = `${avatar(u.email)}<span><b>${esc(u.nome)}</b><small>${esc(u.perfil)}${u.grupo ? ' · ' + esc(u.grupo) : ''}</small></span>`;
  $('eu').setAttribute('aria-label', `Conta de ${u.nome}: sair, foto e aparência`);
}
function abrirConta() {
  const a = aparAtual(), u = S.user, tem = S.fotos.has(u.email);
  sheet(`<div class="conta">${S.b114 ? `<label class="ct-foto" title="Trocar foto">${avatar(u.email)}<i><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3.5L9 5.5h6L16.5 8H20v11H4z"/><circle cx="12" cy="13" r="3.4"/></svg></i><input id="ctFoto" type="file" accept="image/*" class="vh" aria-label="Trocar foto de perfil" data-livre></label>` : avatar(u.email)}<div><h3>${esc(u.nome)}</h3><p>${esc(u.perfil)}${u.grupo ? ' · ' + esc(u.grupo) : ''}</p>${S.b114 ? `<button class="link${tem ? '' : ' hide'}" id="ctRem" type="button" data-act="removerFoto">Remover foto</button>` : ''}</div><button class="x" type="button" data-act="fechar" aria-label="Fechar">×</button></div>` +
    `<button class="pri" type="button" data-act="logout">Sair</button><p class="note ct-n">Sai desta conta neste aparelho. O que falta enviar continua salvo e é enviado depois.</p>` +
    `<span class="lb">Tema</span><div class="temas" role="radiogroup" aria-label="Tema">${TEMAS.map(([k, t, d]) => `<button type="button" class="tema-op" data-tema-op="${k}" role="radio" aria-checked="${a.tema === k}"><span class="tema-am" data-tema="${k}" aria-hidden="true"><b></b><i></i><em></em></span><span>${t}<small>${d}</small></span></button>`).join('')}</div>` +
    `<span class="lb">Modo</span><div class="seg" role="radiogroup" aria-label="Modo">${MODOS.map(([k, t]) => `<button type="button" data-modo-op="${k}" role="radio" class="${a.modo === k ? 'on' : ''}" aria-checked="${a.modo === k}">${t}</button>`).join('')}</div>` +
    `<p class="note" style="margin-top:24px">Versão ${VERSAO}</p>`);
}

/* ------------------------------------------------------------------ PIN local (login sem sinal) */
// Fica no aparelho só um pedaço do resultado (8 de 256 bits): confere o PIN sem sinal, mas não serve para descobri-lo,
// porque milhares de PINs dão o mesmo pedaço. Quem confere de verdade é o servidor. O Admin entra só com sinal: dele não fica nada.
async function hashPin(email, pin) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({name: 'PBKDF2', salt: enc.encode('fs2:' + email), iterations: 120000, hash: 'SHA-256'}, k, 256);
  return new Uint8Array(bits)[0].toString(16).padStart(2, '0');
}
async function guardarPin(u, pin) {
  await kv.del('erroPin:' + u.email);
  if (u.perfil === 'Admin') await kv.del('pin:' + u.email); else await kv.set('pin:' + u.email, await hashPin(u.email, pin));
}
// versões até a 1.15 guardavam o resultado inteiro: encurta o que já está no aparelho e apaga o dos Admins
async function encurtarPins() {
  const nomes = (await DB.tx('kv', 'readonly', s => s.getAllKeys(IDBKeyRange.bound('pin:', 'pin:\uffff')))) || [];
  for (const k of nomes) {
    const u = await kv.get('usr:' + k.slice(4)), h = await kv.get(k);
    if (!u || u.perfil === 'Admin') await kv.del(k); else if (h.length > 2) await kv.set(k, h.slice(0, 2));
  }
}

/* ------------------------------------------------------------------ login */
async function recentes() { return (await kv.get('recentes')) || []; }
/* Tablet compartilhado: as contas que já entraram aqui, em ordem alfabética, sempre no mesmo lugar.
   Com a lista cheia, a conta nova entra no lugar de outra. Quem sai continua no sistema: só o nome e o PIN sem sinal saem deste aparelho. */
const MAX_CONTAS = 16;
async function addRecente(u) {
  const r = await recentes(), c = {email: u.email, nome: u.nome, em: Date.now()};
  let i = r.findIndex(x => x.email === u.email);
  if (i < 0 && r.length < MAX_CONTAS) i = r.length;
  if (i < 0) {
    const sai = await pedirTroca(u, r);
    if (!sai) return kv.del('pin:' + u.email); // sem nome na lista, não fica nada para entrar sem sinal
    i = r.findIndex(x => x.email === sai);
    await DB.tx('kv', 'readwrite', s => { for (const k of ['pin:', 'erroPin:', 'usr:', 'tok:', 'foto:']) s.delete(k + sai); }); S.fotos.delete(sai);
  }
  r[i] = c;
  await kv.set('recentes', r);
}
const porNome = r => [...r].sort((a, b) => String(a.nome).localeCompare(String(b.nome), 'pt-BR'));
// nome curto repetido na lista aparece inteiro
const nomesDe = r => { const n = {}; r.forEach(u => { const c = nomeCurto(u.nome); n[c] = (n[c] || 0) + 1; }); return u => (n[nomeCurto(u.nome)] > 1 ? u.nome : nomeCurto(u.nome)); };
function pedirTroca(u, r) {
  return new Promise(res => {
    const L = porNome(r), nome = nomesDe(L), fila = e => S.fila.filter(f => f.email === e).length; let sai = '';
    const d = janela({titulo: 'Lista cheia neste aparelho', texto: `São ${MAX_CONTAS} nomes no máximo. Escolha quem sai para ${nomeCurto(u.nome)} entrar. A conta e o histórico de quem sai continuam no sistema.`,
      corpo: `<div class="trq" role="radiogroup" aria-label="Quem sai da lista">${L.map(x => { const f = fila(x.email); return `<button type="button" role="radio" aria-checked="false" data-sai="${esc(x.email)}">${avatar(x.email)}<span>${esc(nome(x))}<small>${f ? `${f} por enviar` : x.em ? 'Entrou em ' + fDia(new Date(x.em).toLocaleDateString('sv')) : '&nbsp;'}</small></span></button>`; }).join('')}</div>`,
      acoes: [['Substituir', () => res(sai), 'pri'], ['Entrar sem guardar o nome', () => res(''), 'sec']], fixa: true, tipo: 'troca'});
    const b = d.querySelector('.pri'); b.disabled = true;
    d.querySelector('.trq').addEventListener('click', e => {
      const t = e.target.closest('[data-sai]'); if (!t) return;
      sai = t.dataset.sai; b.disabled = false; b.textContent = 'Substituir ' + nomeCurto(L.find(x => x.email === sai).nome);
      d.querySelectorAll('[data-sai]').forEach(x => x.setAttribute('aria-checked', x === t));
    });
  });
}
async function telaLogin(email, volta) {
  S.pin = ''; S.modoPin = 'entrar'; S.novoPin = null; S.pinAtual = null;
  const r = porNome(await recentes()), nome = nomesDe(r), muitos = r.length > 4; await carregarFotos(r.map(u => u.email));
  S.recentes = r;
  $('lgTitle').textContent = 'Entrar';
  $('lgConsulta').classList.remove('hide');
  avisoLogin('');
  $('recentBox').classList.toggle('hide', !r.length);
  $('recent').innerHTML = r.map(u => `<button type="button" class="quem" data-recent="${esc(u.email)}">${avatar(u.email)}<span>${esc(nome(u))}</span></button>`).join('');
  $('recent').style.cssText = `--c4:${Math.min(r.length, 4)};--c8:${Math.min(r.length, 8)}`;
  // muitas contas: os nomes ocupam o painel ao lado e o teclado fica sozinho
  $('login').classList.toggle('muitos', muitos);
  if (muitos) document.querySelector('.lg-art').append($('recentBox')); else $('lgTitle').after($('recentBox'));
  escolherConta(!r.length || (volta && r.some(u => u.email === email)) ? email || '' : r.length === 1 ? r[0].email : null); // com mais de uma conta, ninguém fica escolhido: evita PIN no nome errado
  pontos();
  mostrar('login'); agendarHist();
}
const nomeCurto = n => { const p = String(n || '').trim().split(/\s+/), u = p[p.length - 1]; return p.length > 1 ? p[0] + ' ' + u : p[0]; };
// conta escolhida na lista: só falta o PIN. "Outra conta" ('') abre o campo de e-mail; null = ninguém escolhido ainda
function escolherConta(email, tocou) {
  const u = (S.recentes || []).find(x => x.email === email);
  S.loginEmail = email || ''; S.pin = ''; $('loginEmail').value = email || '';
  S.semConta = email === null; $('lgForm').classList.toggle('espera', S.semConta);
  $('lgEmailBox').classList.toggle('hide', !!u || S.semConta);
  $('pinLabel').textContent = u ? 'PIN de ' + nomeCurto(u.nome) : S.semConta ? 'Toque no seu nome' : 'PIN';
  document.querySelectorAll('[data-recent]').forEach(b => { const on = b.dataset.recent === (u ? email : S.semConta ? null : ''); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  avisoLogin(''); pontos();
  if (tocou && !u) $('loginEmail').focus();
  else if (tocou && innerHeight < $('login').scrollHeight) $('pad').scrollIntoView({block: 'end', behavior: 'smooth'});
}
function pontos() { [...$('dots').children].forEach((x, i) => x.classList.toggle('on', i < S.pin.length)); if (S.modoPin === 'entrar' && S.pin) avisoLogin(''); }
function montarTeclado() {
  $('pad').innerHTML = ['1','2','3','4','5','6','7','8','9','','0','⌫'].map(k => k ? `<button type="button" data-k="${k}" aria-label="${k === '⌫' ? 'Apagar' : k}">${k === '⌫' ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5h11v14H9l-6-7z"/><path d="M12.5 9.5l5 5M17.5 9.5l-5 5"/></svg>' : k}</button>` : '<span></span>').join('');
}
function avisoLogin(t, neutro) { clearInterval(contarLogin.t); const e = $('lgErr'); e.textContent = t; e.classList.toggle('neutro', !!neutro); }
// nada é salvo até repetir o PIN: a tela diz qual vale, para quem fechar o app no meio
const PIN_VALE = 'O PIN atual vale até aparecer “PIN criado”.';
function reiniciarNovoPin(m) { S.modoPin = 'novo1'; S.novoPin = null; $('pinLabel').textContent = 'Digite o PIN novo'; erroLogin(m); }
function erroLogin(m) { avisoLogin(m); $('lgErr').scrollIntoView({block: 'nearest'}); $('dots').classList.remove('shake'); void $('dots').offsetWidth; $('dots').classList.add('shake'); S.pin = ''; pontos(); }
async function tecla(k) {
  if (S.pinOcupado) return;
  if (S.semConta) return avisoLogin('Toque no seu nome antes de digitar o PIN.');
  if (k === '⌫') { S.pin = S.pin.slice(0, -1); pontos(); return; }
  if (S.pin.length >= PIN_TAM) return;
  S.pin += k; pontos();
  if (S.pin.length < PIN_TAM) return;
  const pin = S.pin;
  S.pinOcupado = true;
  try {
    if (S.modoPin === 'entrar') await entrar(pin);
    else if (S.modoPin === 'novo1') novoPinDigitado(pin);
    else if (S.modoPin === 'novo2') await confirmarNovoPin(pin);
  } finally { S.pinOcupado = false; }
}
// PIN fácil de adivinhar: a mesma regra do servidor (alterar_pin). Recusa só 1 ou 2 algarismos diferentes (111111, 121212),
// sequência (123456, 654321), metade repetida (123123), espelho (123321), pares (112233) e os desenhos mais comuns do teclado
const PIN_COMUNS = ['102030', '123654', '147258', '147369', '147852', '159357', '159753', '258369', '321654', '456123', '741852', '789456', '963852'];
const pinFacil = p => new Set(p).size <= 2 || '01234567890'.includes(p) || '09876543210'.includes(p) || p.slice(0, 3) === p.slice(3)
  || p === [...p].reverse().join('') || /^([0-9])\1([0-9])\2([0-9])\3$/.test(p) || PIN_COMUNS.includes(p);
function novoPinDigitado(pin) {
  if (pin === S.pinAtual) { erroLogin('Crie um PIN diferente do atual.'); return; }
  if (pinFacil(pin)) { erroLogin('PIN fácil de adivinhar. Evite sequências e números repetidos.'); return; }
  S.novoPin = pin; S.modoPin = 'novo2'; S.pin = ''; pontos();
  $('pinLabel').textContent = 'Repita para salvar'; avisoLogin(PIN_VALE, true);
}
// Chave aleatória deste aparelho, a mesma para todos que entram nele. Depois da primeira entrada, o servidor conta os erros de PIN
// daqui separados dos de fora: quem erra o PIN de propósito em outro lugar não trava a pessoa neste aparelho
async function chaveAparelho() {
  let k = await kv.get('aparelho');
  if (!k) { k = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join(''); await kv.set('aparelho', k); }
  return k;
}
/* Erros de PIN em etapas: 5 erros, 5 minutos; mais 5, 15 minutos; mais 5, só um Admin libera. Quem conta é o servidor (_pin_espera); sem sinal, o aparelho segue a mesma regra */
const seErrar = (n, saida = 'só um Admin libera') => (n < 10 ? `Mais ${plural(5 - n % 5, 'erro bloqueia', 'erros bloqueiam')} por ${n < 5 ? 5 : 15} minutos.` : `Com mais ${plural(5 - n % 5, 'erro', 'erros')},`.replace(/ /g, '\u00a0') + ` ${saida}.`); // a linha quebra na vírgula
const avisoErros = (n, saida) => (n > 10 || n % 5 > 2 ? ' ' + seErrar(n, saida) : ''); // quando faltam 2 erros ou menos; na última etapa, sempre
// Bloqueio com prazo: o tempo que falta vem em segundos, porque o relógio do aparelho pode estar errado. O leitor de tela ouve uma vez só, em minutos
function contarLogin(seg, texto, resto, depois) {
  const fim = Date.now() + seg * 1000, e = $('lgErr');
  erroLogin('');
  e.innerHTML = `<span aria-hidden="true">${texto} <b></b>${resto}</span><span class="vh">${texto} ${plural(Math.ceil(seg / 60), 'minuto', 'minutos')}${resto}</span>`;
  const passo = () => {
    const s = Math.ceil((fim - Date.now()) / 1000);
    if (s > 0) e.querySelector('b').textContent = Math.floor(s / 60) + ':' + pad2(s % 60); else avisoLogin(depois, true);
  };
  contarLogin.t = setInterval(passo, 500); passo(); e.scrollIntoView({block: 'nearest'});
}
function contaBloqueada(r) { // espera = segundos que faltam; fixo = só um Admin libera
  if (r.espera) contarLogin(r.espera, r.aparelho_novo ? 'Muitas tentativas em aparelhos novos. Entre por um aparelho que você já usa ou tente de novo em' : `${r.erros} erros de PIN. Tente de novo em`, '.', 'Pode tentar de novo. ' + seErrar(r.erros));
  else erroLogin(!r.fixo ? (r.ate ? `Muitas tentativas. Tente de novo depois das ${fHora(r.ate)}.` : ERROS.BLOQUEADO) // banco de antes da 1.25
    : r.aparelho_novo ? 'Conta bloqueada para aparelhos novos. Entre por um aparelho que você já usa ou peça a um Admin para desbloquear.'
    : `${r.erros} erros de PIN. A conta está bloqueada neste aparelho. Peça a um Admin para desbloquear.`);
}
async function entrar(pin) {
  const email = $('loginEmail').value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { erroLogin('Digite o e-mail cadastrado.'); return; }
  avisoLogin('Verificando…', true);
  try {
    const d = {p_email: email, p_pin: pin}, r = await rpc('login', {...d, p_aparelho: await chaveAparelho()}, 15000)
      .catch(e => { if (SEM_FN.test(e.message)) return rpc('login', d, 15000); throw e; }); // banco de antes da 1.23: entra do jeito antigo
    S.online = true;
    if (!r.ok) {
      if (r.erro === 'BLOQUEADO') contaBloqueada(r);
      else erroLogin((r.erros && S.recentes.some(x => x.email === email) ? 'PIN incorreto.' : msgErro(r.erro)) + avisoErros(r.erros)); // erros só vem quando o servidor já conhece o aparelho ou depois do primeiro bloqueio
      return;
    }
    await kv.set('tok:' + email, r.token);
    await kv.set('usr:' + email, r.usuario);
    await guardarPin(r.usuario, pin);
    await addRecente(r.usuario);
    S.user = r.usuario; S.token = r.token;
    await limparChaves().catch(() => {});
    await renovarFila(email, r.token);
    if (r.trocar_pin) { S.pinAtual = pin; pedirNovoPin(); return; }
    iniciarSessao();
  } catch (e) {
    if (!(e instanceof ErroRede)) { erroLogin(msgErro(e.message)); return; }
    S.online = false;
    const fora = await siteNoAr(), sem = fora ? 'Sistema fora do ar ou em manutenção.' : 'Sem sinal.';
    const h = await kv.get('pin:' + email), u = await kv.get('usr:' + email), t = (await kv.get('erroPin:' + email)) || {n: 0, ate: 0};
    if (!h) { erroLogin(u && u.perfil === 'Admin' ? sem + (fora ? ' A conta de administrador só entra quando ele voltar.' : ' A conta de administrador entra só com internet.') : sem + (fora ? ' O primeiro acesso neste aparelho precisa dele. Tente mais tarde.' : ' O primeiro acesso de cada usuário neste tablet precisa de internet.')); return; }
    const volta = fora ? 'quando o sistema voltar' : 'com internet';
    const preso = ({n, ate}) => (n >= 15 ? erroLogin(`15 erros de PIN. Entre ${volta}.`)
      : contarLogin(Math.ceil((ate - Date.now()) / 1000), 'Muitas tentativas. Tente de novo em', ` ou entre ${volta}.`, 'Pode tentar de novo. ' + seErrar(n, 'só ' + volta)));
    if (t.n >= 15 || t.ate > Date.now()) { preso(t); return; }
    if (h !== await hashPin(email, pin)) {
      const n = t.n + 1, e = {n, ate: n % 5 ? 0 : Date.now() + (n < 10 ? 5 : 15) * 6e4};
      await kv.set('erroPin:' + email, e);
      if (n % 5) erroLogin('PIN incorreto.' + avisoErros(n, 'só ' + volta)); else preso(e);
      return;
    }
    await kv.del('erroPin:' + email);
    S.user = u; S.token = (await kv.get('tok:' + email)) || ''; // sem chave guardada: os registros esperam na fila e o PIN é pedido quando o sinal voltar
    if (fora) S.fora = 1;
    toast(fora ? 'O sistema está fora do ar. Os registros ficam salvos e são enviados quando ele voltar.' : 'Entrou sem sinal. Os registros serão enviados quando a conexão voltar.', 4000);
    iniciarSessao();
  }
}
function pedirNovoPin() {
  S.modoPin = 'novo1'; S.pin = ''; pontos();
  $('lgTitle').textContent = `Crie seu PIN de ${PIN_TAM} números`;
  $('login').classList.remove('muitos'); $('lgEmailBox').classList.add('hide'); $('recentBox').classList.add('hide'); $('lgConsulta').classList.add('hide');
  $('pinLabel').textContent = 'Digite o PIN novo';
  avisoLogin(PIN_VALE, true);
}
async function confirmarNovoPin(pin) {
  if (pin !== S.novoPin) { reiniciarNovoPin('Os PINs não conferem. Digite o PIN novo outra vez.'); return; }
  avisoLogin('Salvando…', true);
  try {
    const r = await rpc('alterar_pin', {p_token: S.token, p_atual: S.pinAtual, p_novo: pin});
    // o servidor salvou e a resposta se perdeu (ou a troca foi feita em outro aparelho)
    if (r.erro === 'PIN_INCORRETO') { await sair(true); avisoLogin('O PIN já foi trocado. Entre com o novo.'); return; }
    if (!r.ok) { reiniciarNovoPin(msgErro(r.erro)); return; }
    await guardarPin(S.user, pin);
    S.pinAtual = null;
    toast('PIN criado. Entre sempre com os 6 números.', 5000);
    iniciarSessao();
  } catch (e) {
    reiniciarNovoPin(e instanceof ErroRede ? 'Sem sinal. Digite o PIN novo outra vez quando a internet voltar.' : msgErro(e.message));
  }
}
async function sair(volta) { // volta = a sessão caiu com a pessoa usando: o nome dela já vem escolhido
  const fx = $('faixa'); if (fx) fx.remove();
  if (CAM) CAM.fechar();
  soltarBarra(); fecharSheet();
  const email = S.user ? S.user.email : '', tk = S.token;
  if (tk && navigator.onLine && !S.sincronizando && !S.fila.some(i => i.email === email) && !LOC.cien[email] && !LOC.itens.some(i => i.e === email)) rpc('sair', {p_token: tk}).catch(() => {});
  fecharJanela(); esquecerSessao();
  gpsDesliga(); S.rd = null;
  S.user = null; S.token = null; S.rem = null; S.remEm = 0; S.relAdm = null; S.rsel = null; S.usuarios = null; S.destinatarios = null; S.aud = null;
  await limparChaves().catch(() => {}); await soltarChaves().catch(() => {}); enviarLocais().catch(() => {});
  $('view').textContent = ''; $('eu').textContent = ''; // a tela anterior (contatos, usuários) não fica escondida atrás do PIN
  await telaLogin(email, volta);
}

/* ------------------------------------------------------------------ sessão
   Fechar e abrir o app não pede o PIN de novo, enquanto não passar o limite sem uso. O último uso fica anotado no aparelho. */
const SESSAO = 'fs-sessao';
function marcarUso(ja) {
  S.ultimoToque = Date.now();
  if (!S.user || $('app').classList.contains('hide') || (!ja && S.ultimoToque - (marcarUso.em || 0) < 15000)) return;
  marcarUso.em = S.ultimoToque;
  try { localStorage.setItem(SESSAO, JSON.stringify({e: S.user.email, t: S.ultimoToque})); } catch (_) {}
}
// Só a sessão em uso fica no aparelho: quem saiu ou passou do limite não deixa a chave para trás (computador compartilhado).
// Sem sinal ela fica, para a pessoa entrar de novo com o PIN. O que está na fila de envio leva a própria chave.
async function limparChaves() {
  if (!navigator.onLine) return;
  const u = S.user, tk = S.token;
  await DB.tx('kv', 'readwrite', s => { s.delete(IDBKeyRange.bound('tok:', 'tok:\uffff')); if (u && tk) s.put(tk, 'tok:' + u.email); });
}
// Registro recusado pelo servidor fica na fila até a pessoa entrar de novo, sem a chave dela no aparelho (renovarFila põe a nova).
async function soltarChaves() {
  for (const i of S.fila) if (i.erro && i.token && !(S.user && S.user.email === i.email)) { i.token = ''; await DB.put('fila', i); }
}
function esquecerSessao() { try { localStorage.removeItem(SESSAO); } catch (_) {} }
async function continuarSessao() {
  let x = null; try { x = JSON.parse(localStorage.getItem(SESSAO)); } catch (_) {}
  if (!x || !x.e || !(Date.now() - x.t < INATIVIDADE_MS) || x.t > Date.now() + 60000) { esquecerSessao(); return false; }
  const u = await kv.get('usr:' + x.e), tk = await kv.get('tok:' + x.e);
  if (!u || !tk) return false;
  S.user = u; S.token = tk; iniciarSessao();
  return true;
}
// voltou sem PIN: mostra de quem é a conta, com a troca a um toque (tablet compartilhado)
function faixaConta() {
  const d = document.createElement('div'); d.id = 'faixa'; d.setAttribute('role', 'status');
  d.innerHTML = `${avatar(S.user.email)}<span>Continuando como <b>${esc(nomeCurto(S.user.nome))}</b></span><button type="button" data-act="trocarConta">Trocar</button>`;
  document.body.appendChild(d); carregarFotos([S.user.email]).then(() => { if (S.user && d.isConnected) d.firstElementChild.outerHTML = avatar(S.user.email); });
  setTimeout(() => d.remove(), 7000);
}
function iniciarSessao() {
  S.vAnim = null; S.asec = ''; S.rqf = ''; S.rsel = null; S.filtros = {}; S.rd = S.cad = null;
  carregarFotos([S.user.email]).then(desenharEu); desenharEu();
  aparenciaDaConta().catch(() => {});
  S.view = 'les'; S.q = ''; S.por = 'le'; S.area = ''; S.grupo = ''; S.st = ''; S.limite = PAGINA; S.pview = 'ext'; S.lview = S.trat = '';
  S.hq = ''; S.harea = ''; S.hgrupo = ''; S.hst = ''; S.hview = ''; S.pAno = S.pmes = S.cmp = null; S.rmes = 0; S.rfr = '';
  mostrar('app'); marcarUso(true);
  render();
  sincronizar().then(abrirLink);
  if (temCamera()) setTimeout(() => { if (S.user) arquivo('camera').then(m => m.adiantar()).catch(() => {}); }, 15e3); // lê o QR também sem sinal
}
/* Link do aviso no Google Chat: #le=200 ou #hid=HE-001 abre a ficha depois de entrar e atualizar */
function guardarLink(n = H.n) {
  const m = /^#(le|hid)=(.{1,60})$/.exec(location.hash);
  if (m) try { S.link = [m[1], decodeURIComponent(m[2])]; } catch (_) { S.link = null; }
  H.n = n; history.replaceState({n}, '', m ? location.pathname : undefined);
}
function abrirLink() {
  const k = S.link; if (!k || !S.user) return;
  S.link = null; if (sheetAberto()) return; // não atropela o que a pessoa já abriu
  if (!(k[0] === 'le' ? S.les.has(+k[1]) : S.hid.has(k[1]))) return toast('Item do aviso não encontrado neste aparelho.');
  if (k[0] === 'le') return abrirLe(+k[1]);
  irPara('hid'); abrirHid(k[1]);
}
function verificarInatividade() {
  if (S.user && Date.now() - S.ultimoToque > INATIVIDADE_MS) { toast('Sessão encerrada: 1 hora sem uso.', 5000); sair(); }
}

/* ------------------------------------------------------------------ fila e sincronização */
async function enfileirar(tipo, dados, espera) { // espera: tempo em que ainda dá para desfazer; antes disso não sai do aparelho
  const item = {chave: uuid(), tipo, dados, token: S.token, email: S.user.email, criado: new Date().toISOString(), erro: null, tentativas: 0};
  if (espera) item.seg = Date.now() + espera;
  await DB.put('fila', item);
  S.fila.push(item); S.relx = null;
  pillSync();
  return item;
}
async function tirarDaFila(itens) { S.fila = S.fila.filter(i => !itens.includes(i)); S.relx = null; await DB.delMany('fila', itens.map(i => i.chave)); pillSync(); }
// entrou com sinal: os registros da própria pessoa que ainda estão na fila passam para a sessão nova
// (trocar o PIN encerra as sessões antigas). Os dos outros usuários continuam com a sessão de cada um.
async function renovarFila(email, token) {
  for (const i of [...S.fila]) {
    if (i.email !== email || i.token === token || !S.fila.includes(i)) continue;
    i.token = token; if (i.erro === 'SESSAO_INVALIDA') i.erro = null;
    await DB.put('fila', i);
  }
}
async function enviarFila() {
  if (!S.fila.length) return;
  // envia agrupado por quem registrou: o servidor grava o inspetor pelo token
  const grupos = new Map();
  for (const it of S.fila) {
    if (segurado(it)) continue;
    if (it.erro === 'SESSAO_INVALIDA' && it.email !== (S.user && S.user.email)) continue;
    if (it.erro === 'SESSAO_INVALIDA' && S.user && it.email === S.user.email) it.token = S.token;
    if (!grupos.has(it.token)) grupos.set(it.token, []);
    grupos.get(it.token).push(it);
  }
  for (const [token, itens] of grupos) {
    // fotos vão sozinhas (são grandes); o resto em lotes de 40, sempre na ordem de criação
    const lotes = []; let atual = [];
    for (const it of itens) {
      if (it.tipo === 'foto' || (it.dados && it.dados.foto)) { if (atual.length) lotes.push(atual); lotes.push([it]); atual = []; }
      else { atual.push(it); if (atual.length >= 40) { lotes.push(atual); atual = []; } }
    }
    if (atual.length) lotes.push(atual);
    for (const lote of lotes) {
      let r;
      try {
        const relogio = new Date().toISOString(); // o servidor compara com a hora dele e corrige o horário se o relógio do aparelho estiver errado
        r = await rpc('sincronizar', {p_token: token, p_itens: lote.map(i => ({chave: i.chave, tipo: i.tipo, dados: Object.assign({}, i.dados, {relogio})}))}, 60000);
      } catch (e) {
        if (e instanceof ErroRede) throw e;
        if (/SESSAO_INVALIDA/.test(e.message)) { for (const i of lote) if (i.token === token) { i.erro = 'SESSAO_INVALIDA'; await DB.put('fila', i); } break; }
        for (const i of lote) { i.erro = e.message; i.tentativas++; await DB.put('fila', i); }
        continue;
      }
      const okChaves = [], ressalvas = [];
      for (const res of r.itens || []) {
        const i = lote.find(x => x.chave === res.chave);
        if (!i) continue;
        if (res.ok) okChaves.push(i.chave); else { i.erro = res.erro; i.tentativas++; await DB.put('fila', i); }
        if (res.aviso && S.user && i.email === S.user.email) ressalvas.push((i.dados.numero || i.dados.le ? 'LE ' + (i.dados.numero || i.dados.le) + ': ' : i.dados.codigo ? i.dados.codigo + ': ' : '') + res.aviso);
      }
      if (ressalvas.length && !document.querySelector('.janela')) janela({titulo: 'Confira', texto: ressalvas.slice(0, 3).join(' '), acoes: [['Entendi', null, 'pri']]});
      if (okChaves.length) {
        await DB.delMany('fila', okChaves);
        S.fila = S.fila.filter(f => !okChaves.includes(f.chave));
        let hidMudou = false;
        for (const i of lote) if (okChaves.includes(i.chave)) {
          idsRel(i).forEach(id => S.relatos.delete(id)); // atendido no servidor
          if (i.tipo === 'insp') { const loc = S.insp.get(i.dados.id); if (loc) { delete loc.pendente; await DB.put('insp', loc); } }
          else if (i.tipo === 'troca') { // o servidor diz se a troca valeu como inspeção e com que resultado
            const iid = i.dados.id + '-i', loc = S.insp.get(iid), res = (r.itens.find(x => x.chave === i.chave) || {}).insp;
            if (loc && res) { delete loc.pendente; loc.status = res; await DB.put('insp', loc); } else if (loc) { S.insp.delete(iid); await DB.del('insp', iid); }
            invalidar();
          }
          else if (i.tipo === 'recolh' || i.tipo === 'irreg') { const loc = (i.tipo === 'recolh' ? S.recolh : S.irreg).get(i.dados.id); if (loc) { delete loc.pendente; hidMudou = true; } }
        }
        if (hidMudou) salvarHid();
        S.enviouEm = Date.now(); for (const k in S.pano) if (/^(tro|res|trat)/.test(k)) S.pano[k].em = 0; // o que foi tratado muda a conta: busca de novo
      }
      pillSync();
    }
  }
}
const guardarListas = () => kv.set('listas', {ncTipos: S.ncTipos, motivos: S.motivos, b117: S.b117, b124: S.b124});
async function baixar() {
  if (!S.user) return;
  // hidrantes chegaram na v1.3: quem ainda não tem o cadastro baixa tudo uma vez
  let completoHid = !S.ultimaSync || (!S.hidOk && !S.hidSemBanco);
  let r = await rpc('dados', {p_token: S.token, p_desde: completoHid ? null : S.ultimaSync}, 90000);
  // virada do ciclo (1º de janeiro): baixa os recolhimentos do ciclo de novo. Primeira vez com o banco 1.12: falta a lista de relatos abertos
  if (!completoHid && ((r.hid_ciclo && S.hidCiclo && r.hid_ciclo !== S.hidCiclo) || (Array.isArray(r.relatos) && !S.b112) || (r.nc_antigas && !S.b117))) {
    completoHid = true;
    r = await rpc('dados', {p_token: S.token, p_desde: null}, 90000);
  }
  if (r.les.length) { r.les.forEach(l => S.les.set(l.numero, l)); await DB.putMany('les', r.les); }
  if (r.inspecoes.length) {
    const pend = new Set(S.fila.filter(f => f.tipo === 'insp' || f.tipo === 'troca').map(f => f.tipo === 'troca' ? f.dados.id + '-i' : f.dados.id));
    const novos = r.inspecoes.map(i => pend.has(i.id) ? Object.assign(i, {pendente: true}) : i);
    novos.forEach(i => S.insp.set(i.id, i));
    await DB.putMany('insp', novos);
  }
  receberHid(r, completoHid);
  receberRelatos(r, completoHid); receberManut(r);
  S.ncTipos = r.nc_tipos || S.ncTipos; S.motivos = r.motivos || S.motivos;
  if (r.usuarios) S.usuarios = r.usuarios;
  S.aud = r.auditoria === true ? S.aud || {} : null;
  if (r.destinatarios) S.destinatarios = r.destinatarios;
  if (r.usuario) { if (LOC.cien[r.usuario.email]) r.usuario.ciente_em = LOC.cien[r.usuario.email]; S.user = Object.assign(S.user || {}, r.usuario); await kv.set('usr:' + r.usuario.email, r.usuario); await receberAparencia(r.usuario.aparencia); desenharEu(); receberFoto(r.usuario).catch(() => {}); }
  if (completoHid) S.b117 = !!r.nc_antigas;
  S.b124 = !!r.v124;
  await guardarListas();
  S.ultimaSync = r.agora; await kv.set('ultimaSync', r.agora);
  avisarRelogio(Date.parse(r.agora) - Date.now());
  // guarda só o mês atual e o anterior, e a última não conformidade ainda aberta, de qualquer data
  const lim = new Date(); lim.setDate(1); lim.setMonth(lim.getMonth() - 1); const limYm = mesDe(lim);
  const ult = new Map(); S.insp.forEach(i => { const u = ult.get(i.le); if (i.status !== 'ag' && (!u || i.feito_em > u.feito_em)) ult.set(i.le, i); });
  const velhos = [...S.insp.values()].filter(i => !i.pendente && mesDe(i.feito_em) < limYm && !(i.status === 'nc' && ult.get(i.le) === i)).map(i => i.id);
  if (velhos.length) { velhos.forEach(id => S.insp.delete(id)); await DB.delMany('insp', velhos); }
  invalidar();
  const ur = await kv.get('reincEm');
  if (!ur || Date.now() - ur.em > REINC_MS || ur.mes !== mesDe(Date.now())) {
    S.reinc = await rpc('reincidencia', {p_token: S.token}, 60000) || {};
    await kv.set('reinc', S.reinc); await kv.set('reincEm', {em: Date.now(), mes: mesDe(Date.now())});
  }
  if (r.v124) await baixarPontos().catch(() => {}); // sem eles a ronda segue pelo nome do local e pelo costume
}
const PONTOS_MS = 8 * 36e5;
function receberPontos(r) { S.pontos = new Map((r.pontos || []).map(([n, lat, lng, m]) => [n, {lat, lng, m}])); S.pontosDesde = r.desde || ''; S.prep = null; }
async function baixarPontos() {
  if (Date.now() - (await kv.get('pontosEm') || 0) < PONTOS_MS) return;
  const r = await rpc('pontos_le', {p_token: S.token}, 60000);
  receberPontos(r); await kv.set('pontos', r); await kv.set('pontosEm', Date.now());
}
let outraVez = false; // pedido de envio que chegou no meio de outro
async function sincronizar() {
  if (!temConfig()) return;
  if (S.sincronizando) { outraVez = true; return; }
  S.sincronizando = true; pillSync();
  try {
    await enviarFila(); await soltarChaves();
    await enviarLocais();
    await enviarAparencia();
    await baixar();
    S.online = true; S.ultimoErro = null; S.fora = 0;
  } catch (e) {
    if (e instanceof ErroRede) { S.online = false; conferirFora(); }
    else {
      S.ultimoErro = e.message;
      if (/SESSAO_INVALIDA/.test(e.message) && S.user) {
        if (preenchendo()) return; // com ficha aberta, espera: nada em preenchimento se perde
        toast(ERROS.SESSAO_INVALIDA); S.sincronizando = false; pillSync(); sair(true); return;
      }
    }
  } finally {
    S.sincronizando = false; pillSync();
  }
  if (outraVez) { outraVez = false; if (S.online && S.fila.some(i => !i.erro && !segurado(i))) return sincronizar(); }
  if (S.user) S.pronto = S.user.email; // já tentou buscar o que há de novo: as inconsistências podem ser mostradas
  if (S.user && !sheetAberto() && !janelaAberta()) render(); else S.atrasada = true;
  pedirCiencia(); avisarManut(); avisarIncons();
}

/* ------------------------------------------------------------------ navegação (1.24, aprovada pelo Samuel em 25/12)
   Quatro portas: Inspecionar, Resolver, Envios e Mais, com a câmera no meio. Cada tela tem uma chave só, a mesma no menu, nas abas e no voltar do aparelho. */
const IC = {
  les: '<path d="M9 4h6v3H9zM7 5H5v16h14V5h-2"/><path d="M8.5 13.5l2.5 2.5 4.5-5"/>',
  res: '<path d="M4 13l2.4-7.5h11.2L20 13v5.5H4z"/><path d="M4 13h4.6l1.4 2.4h4L15.4 13H20"/>',
  camera: '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M8 9v6M11 9v6M13.5 9v6M16 9v6"/>',
  remessas: '<path d="M2 7h12v10H2zM14 10h4l4 4v3h-8"/><circle cx="6.5" cy="18" r="2"/><circle cx="17.5" cy="18" r="2"/>',
  mais: '<path d="M4 7h16M4 12h16M4 17h10"/>',
  painel: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  rep: '<path d="M8 21h8M9 21v-8h6v8M7 13h10M9 13V9a3 3 0 0 1 6 0v4M12 6V3M5 16h4M15 16h4"/>',
  aud: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/><path d="M7.6 10.8l2.1 2.1 3.8-4.2"/>',
  admin: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
};
const icone = k => `<svg viewBox="0 0 24 24" aria-hidden="true">${IC[k]}</svg>`;
const TITULOS = {les: 'Inspecionar', res: 'Resolver', remessas: 'Envios', mais: 'Mais', ronda: 'Ronda', painel: 'Painel', rep: 'Reposições', aud: 'Auditoria', admin: 'Administração', checklist: 'Checklist veicular'};
const PORTA = {les: 'les', hid: 'les', ronda: 'les', res: 'res', req: 'res', trat: 'res', htrat: 'res', cad: 'res', remessas: 'remessas'};
const DESTINO = {trat: ['les', 'trat'], htrat: ['hid', 'trat'], rep: ['hid', 'rep']}; // telas que são uma visão de outra
const onde = () => (S.view === 'les' && S.lview ? 'trat' : S.view === 'hid' && S.hview ? (S.hview === 'rep' ? 'rep' : 'htrat') : S.view);
const porta = () => PORTA[onde()] || (estreito() ? 'mais' : onde());
// o que no celular fica dentro de Mais e, na tela larga, no próprio menu. No servidor a permissão é conferida de novo
const outras = () => [['painel', 'Painel', 'Extintores, hidrantes, trocas e tratativas', vePainel()], ['rep', 'Reposições', 'Mangueiras e peças repostas nos hidrantes', S.hid.size > 0],
  ['aud', 'Auditoria', 'Quem fez o quê, quando e onde', isAdmin() && S.aud], ['admin', 'Administração', 'Usuários, listas, e-mails e cópias', isAdmin()]].filter(x => x[3]);
const daMais = () => estreito() && !PORTA[onde()] && S.view !== 'mais'; // tela aberta pela lista de Mais
// cada porta guarda a própria busca e os próprios filtros
const FILTROS = ['q', 'por', 'area', 'grupo', 'st', 'hq', 'harea', 'hgrupo', 'hst'];
function trocarFiltros(de, para) {
  if (de === para) return;
  S.filtros[de] = FILTROS.map(k => S[k]);
  FILTROS.forEach((k, i) => { S[k] = S.filtros[para] ? S.filtros[para][i] : k === 'por' ? 'le' : ''; });
}
function irPara(k) {
  const de = porta(), aba = ondeAba($('view')), [v, sub] = DESTINO[k] || [k, ''];
  if (S.view === 'ronda') gpsSolta();
  S.view = v; S.lview = v === 'les' ? sub : ''; S.hview = v === 'hid' ? sub : '';
  S.asec = S.trat = ''; S.rsel = null; S.limite = PAGINA;
  trocarFiltros(de, porta());
  render(); scrollTo(0, 0);
  if (de === porta()) deslizaAba($('view'), aba);
  if (v === 'remessas' || (v === 'admin' && isAdmin())) carregarRemessas();
  if (v === 'admin' || v === 'req') carregarRelAdm();
}
function rail() {
  const largo = !estreito(), p = porta(), n = S.b112 ? reqGrupos().length : 0;
  const bt = ([k, t, c]) => `<button class="nav${p === k ? ' on' : ''}" data-nav="${k}" type="button"${p === k ? ' aria-current="page"' : ''}>${p === k ? '<i class="nm"></i>' : ''}${icone(k)}<span>${t}</span>${c ? `<span class="ct av" title="${plural(c, 'pedido das áreas', 'pedidos das áreas')} em aberto">${c}</span>` : ''}</button>`;
  // na tela larga a câmera só aparece em aparelho de toque: o tablet usa, o computador não
  const cam = !largo ? `<button class="cam-bt" type="button" data-act="camera" aria-label="Ler com a câmera">${icone('camera')}</button>` : temCamera() ? `<button class="nav" type="button" data-act="camera">${icone('camera')}<span>Ler com a câmera</span></button>` : '';
  const antes = $('rail').querySelector('.nm'), de = antes && antes.getBoundingClientRect(), era = rail.era; rail.era = p;
  $('rail').innerHTML = '<div class="brand"><img src="emblema.webp" alt="" width="40" height="40"><div><b>FIRE SAFETY</b><small>Segurança Patrimonial</small></div></div>' +
    bt(['les', 'Inspecionar']) + bt(['res', 'Resolver', n]) + (largo ? '' : cam) + bt(['remessas', 'Envios']) + (largo ? cam + outras().map(([k, t]) => bt([k, t])).join('') : bt(['mais', 'Mais']));
  if (de && era && era !== p) desliza($('rail').querySelector('.nm'), de);
}
// a marca do item ativo desliza do lugar anterior para o novo
function desliza(el, de) {
  if (!el || !el.animate || semMovimento()) return;
  const p = el.getBoundingClientRect(); if (!p.width || !de.width) return;
  el.animate([{transform: `translate(${de.left - p.left}px,${de.top - p.top}px) scaleX(${de.width / p.width})`}, {transform: 'none'}], {duration: 260, easing: 'cubic-bezier(.2,.7,.2,1)'});
}
// abas: o traço desliza até a escolhida. ops: [chave, nome, quantidade]
const abas = (attr, atual, ops, rot = 'Visão') => `<div class="abas" role="group" aria-label="${rot}">${ops.map(([k, t, n]) => `<button type="button" ${attr}="${k}" class="${k === atual ? 'on' : ''}" aria-pressed="${k === atual}">${k === atual ? '<i class="fil"></i>' : ''}${t}${n ? `<b>${nf(n)}</b>` : ''}</button>`).join('')}</div>`;
const ondeAba = raiz => { const f = raiz.querySelector('.abas .fil'); return f && f.getBoundingClientRect(); };
function deslizaAba(raiz, de) { const f = raiz.querySelector('.abas .fil'); if (f && de) desliza(f, {left: de.left, width: de.width, top: f.getBoundingClientRect().top}); }
const btNovo = (act, txt) => `<button class="ghost novo" type="button" data-act="${act}" aria-label="${txt}"><span>${txt}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>`;
// filtro ou aba escolhida sempre à vista no celular
function centrarFiltro(v) { v.querySelectorAll('.seg > .on, .abas > .on').forEach(b => { const s = b.parentElement; if (s.scrollWidth > s.clientWidth) s.scrollLeft = b.getBoundingClientRect().left - s.getBoundingClientRect().left - (s.clientWidth - b.offsetWidth) / 2; }); }
function render() {
  if (!S.user) return;
  if ((S.view === 'painel' && !vePainel()) || (S.view === 'ronda' && !S.rd)) S.view = 'les'; // o perfil mudou com o app aberto
  const k = onde(), era = S.vAnim, nova = era !== k, aba = nova && !!PORTA[k] && PORTA[k] === PORTA[era], v = $('view'); // entre abas da mesma porta, só o conteúdo entra
  rail(); pillSync();
  $('app').classList.toggle('cheia', k === 'ronda');
  $('vTitle').textContent = TITULOS[k] || TITULOS[PORTA[k]];
  $('topExtra').innerHTML = k === 'les' && podeCadastrar() ? btNovo('novoLe', 'Novo LE')
    : k === 'remessas' && !(podeMang() && S.rview === 'mang') ? btNovo('novaRemessa', 'Nova remessa')
    : k === 'hid' && S.hid.size && podeCadastrar() ? btNovo('novoHid', 'Novo hidrante')
    : k === 'painel' ? '<button class="ghost" type="button" data-act="comparar">Comparar</button>' : '';
  S.vAnim = k; S.sub = '';
  const h = conteudo();
  // na ronda, quem está digitando o número ou com o dedo no botão não perde o toque por causa de uma atualização
  if (k !== 'ronda' || nova || (h !== render.h && !digitando('rdN'))) { v.classList.toggle('entra', nova && !aba); v.classList.toggle('muda', aba); v.innerHTML = render.h = h; centrarFiltro(v); }
  if (k === 'ronda') rondaNaTela();
  $('vSub').textContent = S.sub;
  agendarHist();
}
const digitando = id => { const a = document.activeElement; return !!a && a.id === id; };
// digitando na busca: troca só o que vem depois do campo, para o teclado não piscar nem o acento se perder
function renderBusca(campo) {
  const n = document.createElement('div'), v = $('view'), bar = campo.closest('.bar'); n.innerHTML = conteudo();
  if (campo.parentElement !== bar) campo = campo.parentElement; // o campo do extintor vem junto do seletor LE | CII
  const nova = n.querySelector('.bar'); if (!nova) return render();
  v.classList.remove('entra');
  while (campo.nextSibling) campo.nextSibling.remove();
  while (bar.nextSibling) bar.nextSibling.remove();
  const resto = []; while (nova.nextSibling) { resto.push(nova.nextSibling); nova.nextSibling.remove(); }
  nova.firstElementChild.remove(); bar.append(...nova.childNodes); bar.after(...resto);
  const ix = v.querySelector('.aidx'), nx = n.querySelector('.aidx'); if (ix && nx) ix.replaceWith(nx); // contagem de cada assunto acompanha a busca
  centrarFiltro(v);
}
const REQ_NOME = 'Solicitações via <span class="nq">QR Code - Áreas</span>'; // nome escolhido pelo Samuel (28/12). nq = não quebra no meio
const abasInsp = () => abas('data-nav', onde(), [['les', 'Extintores'], ['hid', 'Hidrantes']]);
const abasRes = () => abas('data-nav', onde(), [['res', 'Tudo'], ...(S.b112 ? [['req', REQ_NOME, reqGrupos().length]] : []), ['trat', 'Extintores', abertasLe().size], ['htrat', 'Hidrantes', hidsAbertos().length], ['cad', 'Cadastro', incons().size]]);
function conteudo() {
  const k = onde(), topo = PORTA[k] === 'res' ? abasRes() : k === 'les' || k === 'hid' ? abasInsp() : '';
  if (k === 'mais') return vMais();
  if (k === 'remessas') return vRemessas();
  if (S.view === 'hid') return topo + vHid();
  if (k === 'checklist') return '<div class="empty">Em definição.</div>';
  if (k === 'req') return topo + vReq();
  if (k === 'aud') return isAdmin() && S.aud ? vAud() : '';
  if (k === 'admin') return isAdmin() ? vAdmin() : '';
  if (!S.les.size) return topo + `<div class="empty">${S.sincronizando ? 'Baixando a base de LEs pela primeira vez…' : S.online ? 'Nenhum LE carregado ainda.' : 'Sem sinal. A base de LEs será baixada quando a conexão voltar.'}</div>`;
  if (k === 'les') return topo + vLes();
  if (k === 'ronda') return vRonda();
  if (k === 'res') return topo + vRes();
  if (k === 'trat') return topo + vTratLe();
  if (k === 'cad') return topo + vCad();
  if (k === 'painel') return vPainel();
  return '';
}

/* ------------------------------------------------------------------ lista de LEs */
const areas = () => [...new Set(lesAtivos().map(l => l.area).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
const grupos = () => [...new Set(lesAtivos().map(l => l.grupo).filter(Boolean))].sort();
const ultimaDoMes = n => { const e = indice().porLe.get(n); return e && e.ultima; };
const vencido = l => { const v = mesValidade(l.validade); return !!v && v < indice().mes; };
// Situações da lista. "Pendentes" inclui os que estão aguardando, como manda a regra do mês.
const SITUACOES = [
  ['', 'Todos', () => true],
  ['pe', 'Pendentes', l => status(l.numero) !== 'ok'],
  ['ag', 'Aguardando', l => status(l.numero) === 'ag'],
  ['ok', 'Inspecionados', l => status(l.numero) === 'ok'],
];
// reincidência de não conformidade (12 meses): a mesma falha conta uma vez por mês (banco 1.10)
const FALHA_NI = new Set(['Não inspecionado', 'Aguardando sem inspeção']);
const reincDe = n => { // meses fechados (banco) mais o mês atual (aparelho)
  const r = Object.assign({}, S.reinc[String(n)]), e = indice().porLe.get(n);
  if (e) e.tnc.forEach(x => { r[x] = (r[x] || 0) + 1; });
  return r;
};
const reincNc = n => Object.entries(reincDe(n)).filter(([k]) => !FALHA_NI.has(k)).sort((a, b) => b[1] - a[1]);
const filtroSit = k => (SITUACOES.find(x => x[0] === k) || SITUACOES[0])[2];
/* Busca da lista (pedido do Samuel, 23/12): só números procura no que estiver marcado ao lado do campo, LE ou CII, sem misturar os dois,
   porque eles usam a mesma faixa de números. Com letras, procura em área e localização. */
// "LB04", "lb-04" e "LB 4" viram a mesma coisa; acento, hífen e zero à esquerda não contam
const normBusca = s => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]+/g, ' ')
  .replace(/[A-Z](?=[0-9])|[0-9](?=[A-Z])/g, '$& ').replace(/\b0+(?=[0-9])/g, '').trim();
const soLetraNum = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const chavesBusca = new WeakMap(); // texto já preparado de cada LE; refaz quando o cadastro muda
function chavesDe(l) {
  const s = [l.area, l.localizacao, l.cii].join('|'); let k = chavesBusca.get(l);
  if (!k || k.s !== s) chavesBusca.set(l, k = {s, t: ` ${normBusca((l.area || '') + ' ' + (l.localizacao || ''))} `, c: soLetraNum(l.cii), n: String(l.cii || '').replace(/[^0-9]/g, '').replace(/^0+/, '')});
  return k;
}
// devolve como o LE foi achado: 0 não achou, 1 número do LE, 2 CII igual, 3 começo do CII, 4 área ou localização
let ultBusca = {q: null, por: null, f: null};
function buscaLe(q, por = S.por) {
  if (ultBusca.q === q && ultBusca.por === por) return ultBusca.f;
  const cru = soLetraNum(q), m = /^(LE|CII)?0*([0-9]+)$/.exec(cru), tipo = m && (m[1] || por.toUpperCase()), num = m && m[2];
  const porCii = (c, x) => c && c === x ? 2 : c && c.startsWith(x) ? 3 : 0;
  const partes = q.split(/\s+/).map(p => normBusca(p).replace(/(^| )0$/, '')).filter(Boolean).map(p => ' ' + p + (/[0-9]$/.test(p) ? ' ' : ''));
  const f = !cru ? () => 1
    : tipo === 'CII' ? l => porCii(chavesDe(l).n, num)
    : num && !m[1] ? l => String(l.numero).startsWith(num) ? 1 : 0
    : l => { const k = chavesDe(l); return tipo && String(l.numero) === num ? 1 : (por === 'cii' && /[0-9]/.test(cru) && porCii(k.c, cru)) || (partes.length && partes.every(p => k.t.includes(p)) ? 4 : 0); };
  ultBusca = {q, por, f};
  return f;
}
function filtrar(opts) {
  const o = Object.assign({q: S.q, por: S.por, area: S.area, grupo: S.grupo, st: S.st}, opts);
  const acha = buscaLe(o.q || '', o.por);
  const f = filtroSit(o.st);
  return lesAtivos().filter(l => (!o.q || acha(l)) && (!o.area || l.area === o.area) && (!o.grupo || (o.grupo === 'Sem grupo' ? !l.grupo : l.grupo === o.grupo)) && f(l));
}
// selo do LE: o não conforme do mês (ou relato da área em aberto) aparece como não conforme; a conta de inspecionados não muda
const stLe = n => { const u = ultimaDoMes(n); return relLe(n).length || (u && u.status === 'nc') ? 'nc' : status(n); };
// a linha recém-salva pisca uma vez, para a pessoa ver onde parou
const feito = k => { const f = S.feito, t = f && f.k === k ? Date.now() - f.t : 9e9; return t < 1400 ? ` data-feito style="--d:-${t}ms"` : ''; };
function linha(l) {
  const s = stH(stLe(l.numero)), rl = relLe(l.numero), pt = relTro(l.numero);
  const pendFila = S.fila.some(f => (f.tipo === 'insp' || f.tipo === 'troca') && f.dados.le === l.numero);
  const av = [], b = S.q ? buscaLe(S.q)(l) : 0, pCii = b === 2 || b === 3 || (S.por === 'cii' && l.cii) ? `<b>CII ${esc(l.cii)}</b> · ` : '';
  if (vencido(l) && S.st !== '') av.push('Validade ' + fValidade(l.validade));
  if (rl.length) av.push('Relato da área: ' + problemasDe(rl).join(', '));
  return `<button type="button" class="row"${feito(l.numero)} data-le="${l.numero}"><span class="le"><small>LE</small>${l.numero}</span><span><span class="t1">${esc(l.localizacao || 'Localização não informada')}</span><span class="sub">${pCii}${[l.area || 'Área não informada', l.grupo, l.tipo && (l.tipo + ' ' + fCarga(l)).replace(/ /g, '\u00a0')].filter(Boolean).map(esc).join(' · ')}</span>${av.length ? `<span class="sub red">${esc(av.join(' · '))}</span>` : ''}</span><span class="r">${s}${pt.length ? '<span class="q">troca pedida</span>' : ''}${pendFila ? '<span class="q">na fila</span>' : ''}</span></button>`;
}
const EX_BUSCA = {le: 'Nº do LE, área ou local', cii: 'Nº do CII, área ou local'};
// busca, grupo e área; conta(g) = quantos LEs do grupo com os demais filtros
function barraLes(conta) {
  const gs = grupos(); if (lesAtivos().some(l => !l.grupo)) gs.push('Sem grupo');
  return `<div class="bar"><div class="busca"><div class="por" role="group" aria-label="Procurar o número em">${[['le', 'LE'], ['cii', 'CII']].map(([k, x]) => `<button type="button" data-por="${k}" aria-pressed="${S.por === k}">${x}</button>`).join('')}</div>` +
    `<input class="in" id="q" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="60" placeholder="${EX_BUSCA[S.por]}" value="${esc(S.q)}" aria-label="Buscar pelo número marcado, área ou localização"></div>` +
    `<select class="in" id="fGrupo" aria-label="Grupo"><option value="">Todos os grupos</option>${gs.map(g => `<option value="${esc(g)}"${S.grupo === g ? ' selected' : ''}>${esc(g)} · ${nf(conta(g))}</option>`).join('')}</select>` +
    `<select class="in" id="fArea" aria-label="Área"><option value="">Todas as áreas</option>${areas().map(a => `<option${S.area === a ? ' selected' : ''}>${esc(a)}</option>`).join('')}</select></div>`;
}
// quem bate igual vem antes de quem só começa com o número
function ordBusca() { const como = buscaLe(S.q), nCii = l => +chavesDe(l).n; return (a, b) => (S.q && (como(a) - como(b) || (como(a) === 3 && nCii(a) - nCii(b)))) || 0; }
// número digitado com o outro marcado: oferece trocar; outros(por) = quantos aparecem com ele
function semLes(outros) {
  const ou = S.por === 'le' ? 'cii' : 'le', n = /[0-9]/.test(S.q) ? outros(ou) : 0;
  return n ? `<div class="empty">Nenhum ${S.por.toUpperCase()} com este número. <button type="button" class="link" data-por="${ou}">Procurar no ${ou.toUpperCase()} (${nf(n)})</button></div>` : '<div class="empty">Nenhum LE com estes filtros.</div>';
}
function vLes() {
  const ob = ordBusca(), L = filtrar().sort((a, b) => ob(a, b) || a.numero - b.numero);
  // contagens de cada situação respeitam busca, área e grupo; as de grupo respeitam busca, área e situação
  const sits = SITUACOES, nSit = sits.map(([k]) => filtrar({st: k}).length);
  let h = heroi() + barraLes(g => filtrar({grupo: g}).length);
  h += `<div class="filtros"><div class="seg" role="group" aria-label="Situação">${sits.map(([k, t], i) => `<button type="button" data-st="${k}" class="${S.st === k ? 'on' : ''}"${S.st === k ? ' aria-pressed="true"' : ''}>${t}<span class="n">${nf(nSit[i])}</span></button>`).join('')}</div></div>`;
  h += `<p class="count">${plural(L.length, 'LE', 'LEs')} · situação de ${nomeMes(indice().mes)}</p>`;
  if (S.st === 'pe' && !S.area) {
    const by = {}; L.forEach(l => { const a = l.area || 'Área não informada'; by[a] = (by[a] || 0) + 1; });
    const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (top.length > 1) h += `<div class="chips atalho" style="margin-bottom:16px" aria-label="Atalho por área">${top.map(([a, n]) => `<button type="button" class="chip" data-parea="${esc(a)}">${esc(a)} · ${n}</button>`).join('')}</div>`;
  }
  if (!L.length) h += semLes(por => filtrar({por}).length);
  h += `<div class="list">${L.slice(0, S.limite).map(linha).join('')}</div>`;
  if (L.length > S.limite) h += `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, L.length - S.limite)}</button>`;
  return h;
}

/* ------------------------------------------------------------------ ficha do LE e inspeção */
function textoReinc(n) {
  const r = reincDe(n);
  if (!Object.keys(r).length) return 'Sem ocorrências nos últimos 12 meses';
  return Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(nomeNc(k, ehAlta(S.les.get(+n))))} <b>${v}x</b>`).join(' · ');
}
// Não conforme só vira conforme com a correção registrada (regra do Samuel, 22/12; vale também no banco 1.10).
// Vencido ou usado: só com a troca do extintor (pedido dele, 23/12). Outros motivos: marcar o que foi corrigido.
const CARGA_NC = t => /^extintor (vencido|usado)$/i.test(String(t).trim());
// último registro conforme/não conforme do LE (a não conformidade aberta vale de qualquer data, como no banco 1.17)
function ultimosRegistros() {
  if (!S.ult) { S.ult = new Map(); for (const i of S.insp.values()) if (i.status !== 'ag') { const u = S.ult.get(i.le); if (!u || i.feito_em > u.feito_em) S.ult.set(i.le, i); } }
  return S.ult;
}
const ultimoRegistro = n => ultimosRegistros().get(n) || null;
const FALTA_LOCAL = t => /^(falta extintor no local|extintor não está no local)/i.test(String(t).trim());
const FORA_LOCAL = t => FALTA_LOCAL(t) || /fora do local/i.test(String(t)); // histórico de movimentação: pede o local encontrado
const EXIGE_TEXTO = t => /^outro/i.test(String(t).trim());
const nomeSit = st => (st === 'nc' ? 'Não conforme' : st === 'ok' ? 'Conforme' : 'Aguardando inspeção');
/* ------------------------------------------------------------------ tratativas (pedido do Samuel, 23/12)
   O que está não conforme e ainda precisa ser resolvido, separado por assunto. Vale o último registro de cada LE, de qualquer mês,
   mais o vencido pelo cadastro: a mesma regra do banco (_pendencias). Pedido das áreas fica em Requisições. */
const emTrat = () => (S.view === 'les' && S.lview === 'trat') || (S.view === 'hid' && S.hview === 'trat');
function abertasLe() {
  if (S.abertas) return S.abertas;
  const M = new Map(), tv = TIPO_VENCIDO() || 'Extintor vencido';
  for (const l of lesAtivos()) {
    const u = ultimoRegistro(l.numero), it = u && u.status === 'nc' ? [...new Set(u.tipos || [])] : [];
    if (vencido(l) && !it.includes(tv)) it.unshift(tv);
    if (it.length) M.set(l.numero, it);
  }
  return (S.abertas = M);
}
// nome curto de cada item da lista de não conformidades; item novo aparece com o próprio nome
const ASSUNTOS = [[/^LE - Local/i, 'LE não existe'], [/^extintor vencido/i, 'Vencidos', 'Vencido'], [/^extintor usado/i, 'Usados', 'Usado'], [/fora do local/i, 'Fora do local'], [/^falta extintor|não está no local/i, 'Não está no local'], [/obstru/i, 'Local obstruído'],
  [/placa/i, 'Falta placa'], [/suporte.*ch[aã]o/i, 'Falta suporte de chão'], [/suporte/i, 'Falta suporte de parede'], [/falta.*pintura/i, 'Falta pintura no piso'], [/pintura/i, 'Pintura do piso apagada'], [/lacre/i, 'Lacre'], [/manômetro/i, 'Manômetro'], [/mangueira|bico/i, 'Mangueira, bico ou difusor', 'Mangueira ou bico'], [/rótulo/i, 'Rótulo']];
const assunto = (x, um) => { const a = ASSUNTOS.find(([r]) => r.test(x)); return a ? (um && a[2]) || a[1] : x; };
const VENC_NC = x => /^extintor vencido/i.test(x);
/* Baixa pressão = pó (ABC e BC) e água; alta pressão = CO² (pedido do Samuel, 28/12). Cada uma tem o seu desenho, a sua lista e o seu
   gráfico, só com os itens que existem naquele extintor. Quem decide é o nome do item, para valer também no que o Admin criar depois. */
const ehAlta = l => /^co/i.test(String((l && l.tipo) || '').trim());
const valeNc = (t, alta) => !(alta ? /man[oô]metro/i : /difusor|\bco[2²]|\bpes(o|agem)\b/i).test(t);
const nomeNc = (t, alta) => alta ? String(t).replace(/\bbico\b/i, 'difusor') : t; // o nome gravado é um só; no CO² a ponta da mangueira é o difusor
const nomesNc = (L, l) => (L || []).map(t => nomeNc(t, ehAlta(l))).join(', ');
const mesmoNc = (x, y) => x === y || assunto(x) === assunto(y);
const reincAb = (n, it) => reincNc(n).filter(([k, v]) => v >= 2 && it.includes(k));
const diasTx = d => d < 1 ? 'hoje' : d === 1 ? 'há 1 dia' : d < 60 ? `há ${d} dias` : d < 730 ? `há ${Math.floor(d / 30.44)} meses` : `há ${Math.floor(d / 365.25)} anos`;
// desde quando: o vencido conta da validade; os demais, da data em que o item apareceu (vem do banco)
function desdeLe() {
  const d = (S.pano.trat && S.pano.trat.d.ext) || {}; if (desdeLe.d === d) return desdeLe.f;
  const M = {}; for (const k in d) M[k] = new Map(d[k]);
  desdeLe.d = d; return (desdeLe.f = (l, x) => VENC_NC(x) && vencido(l) ? mesMais(mesValidade(l.validade), 1) + '-01' : (M[x] && M[x].get(l.numero)) || '');
}
// índice de assuntos à esquerda (no celular vem primeiro e abre a lista): A = [chave, nome, quantidade, vermelho, separa]
const vTrat = (A, at, corpo) => `<div class="adm trat${S.trat ? ' dentro' : ''}"><nav class="aidx" aria-label="Assuntos">${A.map(([k, x, n, r, sep]) => `<button type="button" data-trat="${esc(k)}" class="${sep ? 'sep' : ''}${at === k ? ' on' : ''}"${at === k ? ' aria-current="true"' : ''}><span>${esc(x)}</span><b${r && n ? ' class="red"' : ''}>${nf(n)}</b></button>`).join('')}</nav>` +
  (at ? `<div class="acon"><button class="link volta" type="button" data-trat="" aria-label="Voltar aos assuntos">${esc((A.find(a => a[0] === at) || [])[1] || assunto(at))}</button>${corpo}</div>` : '') + '</div>';
function vTratLe() {
  carregarPainel('trat', 'tratativas', {});
  let at = S.trat || (estreito() ? '' : 'todas');
  const AB = abertasLe(), hoje = mesDe(Date.now()), prox = mesMais(hoje, 1), desde = desdeLe();
  const base = o => filtrar(Object.assign({st: ''}, o)), it = l => AB.get(l.numero) || NADA, aVencer = l => { const v = mesValidade(l.validade); return v === hoje || v === prox; };
  const no = k => k === 'todas' ? l => AB.has(l.numero) : k === 'rc' ? l => AB.has(l.numero) && reincAb(l.numero, it(l)).length > 0 : k === 'av' ? l => aVencer(l) : l => it(l).some(x => mesmoNc(x, k));
  // itens da lista com o mesmo nome curto contam numa linha só: M = nome curto e [item, quantos LEs]
  const B = base(), M = new Map(); B.forEach(l => { const v = new Set(); it(l).forEach(x => { const a = assunto(x); if (!v.has(a)) { v.add(a); M.has(a) ? M.get(a)[1]++ : M.set(a, [x, 1]); } }); });
  if (at && !['todas', 'rc', 'av'].includes(at)) { const a = assunto(at); if (M.has(a)) at = M.get(a)[0]; else M.set(a, [at, 0]); }
  const A = [['todas', 'Todas', B.filter(no('todas')).length], ...[...M].map(([a, [k, v]]) => [k, a, v, VENC_NC(k)]).sort((a, b) => b[3] - a[3] || b[2] - a[2] || a[1].localeCompare(b[1], 'pt-BR')),
    ['rc', 'Reincidentes', B.filter(no('rc')).length, false, true], ['av', 'A vencer', B.filter(no('av')).length]];
  if (!at) return vTrat(A, '', '');
  const ob = ordBusca(), ini = l => at === 'av' ? String(l.validade) : (at === 'todas' || at === 'rc' ? it(l) : it(l).filter(x => mesmoNc(x, at))).map(x => desde(l, x)).filter(Boolean).sort()[0] || '9';
  const L = B.filter(no(at)).map(l => [l, ini(l)]).sort((a, b) => ob(a[0], b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0].numero - b[0].numero));
  const pend = L.reduce((a, [l]) => a + it(l).length, 0);
  const nota = at === 'todas' ? `${plural(L.length, 'LE', 'LEs')} com ${plural(pend, 'pendência', 'pendências')}, do mais antigo ao mais novo` : at === 'rc' ? `${plural(L.length, 'LE', 'LEs')} com a mesma falha em 2 meses ou mais, nos últimos 12 meses`
    : at === 'av' ? `${plural(L.length, 'LE vence', 'LEs vencem')} até ${nomeMes(prox)}` : `${plural(L.length, 'LE', 'LEs')}, do mais antigo ao mais novo`;
  let h = barraLes(g => base({grupo: g}).filter(no(at)).length) + `<p class="count">${nota}</p>`;
  if (!L.length) h += S.q || S.area || S.grupo ? semLes(por => base({por}).filter(no(at)).length) : '<div class="empty">Nada para tratar aqui.</div>';
  h += `<div class="list">${L.slice(0, S.limite).map(([l, d]) => linhaTratLe(l, at, it(l), d)).join('')}</div>`;
  if (L.length > S.limite) h += `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, L.length - S.limite)}</button>`;
  return vTrat(A, at, h);
}
function linhaTratLe(l, at, it, d) {
  const re = reincAb(l.numero, it), vz = x => { const r = re.find(([k]) => k === x); return r ? ` ${r[1]}x` : ''; }, pt = relTro(l.numero).length;
  const fila = S.fila.some(f => (f.tipo === 'insp' || f.tipo === 'troca') && f.dados.le === l.numero), b = S.q ? buscaLe(S.q)(l) : 0, pCii = b === 2 || b === 3 || (S.por === 'cii' && l.cii) ? `<b>CII ${esc(l.cii)}</b> · ` : '';
  const tx = at === 'av' ? '' : [...new Set(it.slice().sort((x, y) => mesmoNc(y, at) - mesmoNc(x, at)).map(x => nomeNc(assunto(x, true), ehAlta(l)) + (at === 'rc' ? vz(x) : '') + (!VENC_NC(x) ? '' : vencido(l) ? ' desde ' + fValidade(mesMais(mesValidade(l.validade), 1)) : l.validade ? ` na inspeção (validade ${fValidade(l.validade)} no cadastro)` : '')))].join(' · ');
  const quando = at === 'av' ? (mesValidade(l.validade) === mesDe(Date.now()) ? 'este mês' : 'mês que vem') : d === '9' || (vencido(l) && at !== 'rc') ? '' : diasTx(difDias(d, hojeIso()));
  return comAcao(`<button type="button" class="row"${feito(l.numero)} data-le="${l.numero}"><span class="le"><small>LE</small>${l.numero}</span><span><span class="t1">${esc(l.localizacao || 'Localização não informada')}</span><span class="sub">${pCii}${[l.area || 'Área não informada', l.grupo, l.tipo && (l.tipo + ' ' + fCarga(l)).replace(/ /g, '\u00a0')].filter(Boolean).map(esc).join(' · ')}</span>${tx ? `<span class="sub red">${esc(tx)}</span>` : ''}</span>` +
    `<span class="r">${quando ? `<span class="ha">${quando}</span>` : ''}${re.length && at !== 'rc' ? '<span class="q">reincidente</span>' : ''}${pt ? '<span class="q">troca pedida</span>' : ''}${fila ? '<span class="q">na fila</span>' : ''}</span></button>`, at === 'av' ? '' : acaoLe(l.numero));
}
// o que vale para o LE na hora de registrar: validade, relato da área, conferência do dia e o que está em aberto
function estadoLe(n) {
  const l = S.les.get(n), ult = ultimoRegistro(n), inc = incons().get(n), vm = mesValidade(l.validade), conf = !!inc && S.conf.get(n) === chaveConf(n), valOk = conf && inc.some(([k]) => k === 'venc');
  return {rel: relLe(n), venc: !!vm && vm < mesDe(Date.now()), valOk, inc: inc && !conf ? inc : null, // inc = inconsistência que ainda falta conferir
    nc: !ult || ult.status !== 'nc' ? null : valOk ? Object.assign({}, ult, {tipos: ult.tipos.filter(t => !VENC_NC(t))}) : ult}; // validade conferida: o apontamento de vencido cai
}
function situar(n) { // deixa pronto para a ficha
  const e = estadoLe(n); S.sel = S.foto = null; S.selRel = e.rel; S.selVenc = e.venc; S.valOk = e.valOk; S.prevNc = e.nc; return e;
}
/* o que impede o Conforme em um toque: [frase, botão, ação]. Nada = pode */
function impede(e) {
  const x = corrigir(e.venc, e.nc);
  return e.inc ? ['O cadastro deste extintor precisa ser conferido antes.', 'Conferir agora', 'conferirLe']
    : x.troca ? [e.venc ? 'Extintor vencido só fica conforme depois da troca.' : 'Extintor usado só fica conforme depois da troca.', 'Registrar a troca', 'trocarLe']
    : e.rel.length ? ['A área relatou um problema neste extintor.', 'Responder o relato', 'registrarOk']
    : x.itens.length ? ['Há problema em aberto. Marque o que já foi corrigido para liberar o Conforme.', DZ ? 'Ver no desenho' : 'Ver o problema', 'registrarNc'] : null;
}
const RISCO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="risca" d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const btConforme = n => `<button type="button" class="bt-ok" data-act="conformeJa" data-n="${n}">${RISCO}<span>Conforme</span></button>`;
function abrirLe(n, v) { // v = resultado já escolhido
  const l = S.les.get(n); if (!l) return;
  const e = indice().porLe.get(n);
  let sit = '';
  if (e && e.ultima) sit = `${fDataHora(e.ultima.feito_em)}${e.ultima.tipos && e.ultima.tipos.length ? ' · ' + esc(nomesNc(e.ultima.tipos, l)) : ''}${e.n > 1 ? ` · ${e.n - 1} reinspeç${e.n > 2 ? 'ões' : 'ão'}` : ''}`;
  else if (e && e.ag) sit = `Desde ${fData(e.ag.feito_em)}${e.ag.motivo ? ' · ' + esc(e.ag.motivo) : ''}`;
  const est = situar(n), ult = ultimoRegistro(n), reinsp = !!(e && e.ultima), um = !reinsp && !impede(est);
  if (ult && !reinsp) sit = (sit ? sit + '<br>' : '') + `Último registro: ${nomeSit(ult.status)} em ${fData(ult.feito_em)}${ult.tipos && ult.tipos.length ? ' · ' + esc(nomesNc(ult.tipos, l)) : ''}`;
  const hoje = mesDe(Date.now()), rl = S.selRel, pt = relTro(n);
  if (rl.length) sit = 'Relato da área, ainda sem atendimento' + (sit ? '<br>' + (reinsp ? nomeSit(e.ultima.status) + ' em ' : '') + sit : '');
  const sel = stLe(n), selTx = sel === 'ok' ? 'Conforme' : sel === 'pe' ? 'Pendente em ' + nomeMes(hoje).split(' ')[0] : stTx[sel];
  const d = sheet(cab((l.area || 'Área não informada') + (l.grupo ? ' · ' + l.grupo : ''), 'LE ' + l.numero) +
    `<p class="onde">${esc(l.localizacao || 'Localização não informada')}</p>` +
    `<div class="sit"><span class="st ${sel}"><i>${sel === 'ok' ? CK : sel === 'nc' ? '!' : ''}</i>${selTx}</span>${sit ? `<span class="note">${sit}</span>` : ''}</div>` +
    `<dl class="kv">` +
    `<dt>Extintor</dt><dd>${l.tipo ? esc(l.tipo) + ' ' + esc(fCarga(l)) : 'Não informado'}${l.cii ? ' · CII ' + esc(l.cii) : ''}</dd>` +
    `<dt>Validade</dt><dd id="leVal">${txValidade(l, S.valOk)}</dd></dl>` +
    caixaRel('rle', n, rl.concat(pt)) +
    (pt.length && S.b112 ? `<button class="sec full" type="button" data-act="trocarLe" data-n="${n}">Registrar a troca pedida</button>` : '') +
    `<h3 class="sh3">${reinsp ? 'Reinspeção' : 'Registrar inspeção'}</h3>` +
    `<div class="reg${um ? ' um' : ''}">${um ? btConforme(n) : ''}<div class="opts" role="radiogroup" aria-label="Resultado">${[['ok', 'Conforme'], ['nc', 'Não conforme'], ['ag', 'Aguardando inspeção']].map(([v, t]) => `<button type="button" class="opt" data-v="${v}" role="radio" aria-checked="false">${t}${ult && ult.status === v ? '<small>último registro</small>' : ''}</button>`).join('')}</div>${um ? '<button type="button" class="link" data-act="registrarOk">Conforme com observação</button>' : ''}</div>` +
    `<div id="det"></div><button class="pri fixo" id="salvarInsp" type="button" disabled data-n="${n}">Salvar inspeção</button>` +
    `<dl class="kv pe"><dt>Reincidência</dt><dd>${textoReinc(n)}</dd></dl>` +
    `<div class="mais">${S.b112 ? `<button class="sec" type="button" data-act="trocarLe" data-n="${n}">Trocar extintor</button>` : ''}${veHist() || temCamera() ? menuBt([...(temCamera() ? [['Conferir a etiqueta', 'conferirEtq']] : []), ['Editar dados', 'editarLe'], ...(veHist() ? [['Histórico', 'historico']] : [])], `data-n="${n}"`) : `<button class="sec" type="button" data-act="editarLe" data-n="${n}">Editar dados</button>`}</div>`);
  mostrarContatos(); gpsLiga();
  if (est.inc) return conferirLe(n, est.inc, () => abrirLe(n, v));
  if (v) { d.firstElementChild.classList.add('foco'); detalhe(v); } // veio da ronda ou do Resolver: direto ao que interessa
}
function txValidade(l, conferida) {
  const v = mesValidade(l.validade), hoje = mesDe(Date.now()), t = fValidade(l.validade);
  return v && v < hoje ? `<b class="red">${t} · vencido</b>` : (v === hoje ? `<b class="warn">${t} · vence este mês</b>` : t) + (conferida ? ' · conferida' : '');
}
const TIPO_VENCIDO = () => S.ncTipos.find(t => t.trim().toLowerCase() === 'extintor vencido');
// o que falta para ficar conforme: a troca (vencido ou usado; pedido do Samuel, 23/12) e os itens corrigidos no local
const corrigir = (venc, nc) => ({troca: venc || !!(nc && nc.tipos.some(CARGA_NC)), itens: nc ? nc.tipos.filter(t => !CARGA_NC(t)) : []});
const exigeCorrecao = () => corrigir(S.selVenc, S.prevNc);
function detalhe(v) {
  S.sel = v;
  document.querySelectorAll('.opt').forEach(b => { b.classList.toggle('on', b.dataset.v === v); b.setAttribute('aria-checked', b.dataset.v === v); });
  const n = $('salvarInsp').dataset.n, l = S.les.get(+n), alta = ehAlta(l), x = v === 'ok' ? exigeCorrecao() : {itens: []}, bt = $('salvarInsp');
  const reg = document.querySelector('.sheet:not(.sai) .reg'); reg.classList.remove('um');
  S.dz = null; bt.textContent = 'Salvar inspeção'; bt.classList.remove('verde');
  $('salvarInsp').classList.toggle('hide', !!x.troca);
  if (x.troca) {
    $('det').innerHTML = `<p class="note">Vencido ou usado, o extintor só fica conforme com a troca.</p><button class="pri" type="button" data-act="trocarLe" data-n="${n}">Registrar a troca</button>` +
      (S.selVenc ? `<button class="sec full" type="button" data-act="corrigirVal" data-n="${n}">Validade errada no cadastro</button>` : '');
    return;
  }
  let h = '', tipos = x.itens;
  if (v === 'ok') {
    if (S.selRel.length) h += `<span class="lb">Relato da área: ${esc(problemasDe(S.selRel).join(', '))}</span><div class="checks dois"><label class="ck"><input type="radio" name="relRes" value="corrigido">Problema corrigido</label><label class="ck"><input type="radio" name="relRes" value="nao_encontrado">Problema não encontrado</label></div>`;
    if (x.itens.length) h += `<span class="lb">O que foi corrigido</span>${abasNc()}<div class="checks nomes">${x.itens.map(t => `<label class="ck"><input type="checkbox" name="corr" value="${esc(t)}">${FORA_LOCAL(t) ? 'Extintor voltou ao local' : esc(nomeNc(t, alta))}</label>`).join('')}</div>`;
  }
  if (v === 'nc') {
    const tv = S.selVenc ? TIPO_VENCIDO() : null, ab = S.prevNc ? S.prevNc.tipos : [];
    const rel = problemasDe(S.selRel).map(p => REL_NC[p] || p), marcados = new Set(ab.concat(rel.filter(t => tv || !VENC_NC(t)))); // com a validade em dia, "vencido" passa pela trava
    tipos = tiposNc(l, ab, rel);
    if (S.selRel.length) h += `<p class="note">Ao salvar, o relato da área fica confirmado.</p>`;
    if (tv) marcados.add(tv);
    h += `<span class="lb">Qual é o problema?</span>${ab.length ? '<p class="note" style="margin:-4px 0 10px">O que está em aberto já vem marcado. Desmarque só o que foi corrigido.</p>' : ''}${abasNc()}<div class="checks nomes">${tipos.map(t => { const a = ab.includes(t); return `<label class="ck"><input type="checkbox" value="${esc(t)}"${marcados.has(t) ? ' checked' : ''}${a || t === tv ? ' data-ab="1"' : ''}><span>${esc(nomeNc(t, alta))}${a ? `<small>Em aberto desde ${fData(S.prevNc.feito_em).slice(0, 5)}</small>` : ''}</span></label>${FORA_LOCAL(t) ? `<div class="loc${marcados.has(t) ? '' : ' hide'}"><label>Local encontrado${a ? ' (opcional)' : ''}<input class="in" data-loc="${a ? '' : '1'}" maxlength="120" autocomplete="off"></label>${FALTA_LOCAL(t) ? '<label class="ck"><input type="checkbox" class="nao">Não foi encontrado</label>' : ''}</div>` : ''}`; }).join('')}</div>`;
    h += `<span class="lb">Foto (opcional)</span><div class="photo"><label class="sec" style="margin:0;display:inline-flex;align-items:center;color:var(--ink)">Tirar ou escolher foto<input id="foto" type="file" accept="image/*" capture="environment" class="hide"></label><span id="fotoPrev"></span></div>`;
  }
  if (v === 'ag') h += `<span class="lb">Motivo</span><div class="checks">${S.motivos.map(t => `<label class="ck"><input type="radio" name="mot" value="${esc(t)}">${esc(t)}</label>`).join('')}</div>`;
  h += `<div class="fld"><label for="obs">Observação (opcional)</label><textarea class="in" id="obs" rows="2" maxlength="500"></textarea></div>`;
  $('det').innerHTML = h;
  bt.disabled = false;
  if (v === 'nc' || x.itens.length) desenhoNc(l, tipos);
  if (reg.offsetHeight) reg.scrollIntoView({block: 'start', behavior: semMovimento() ? 'auto' : 'smooth'}); // o desenho e o botão cabem na mesma tela
}
/* ------------------------------------------------------------------ problema pelo desenho ou pelo nome (pedido do Samuel, 25/12)
   O desenho e a lista mexem nas mesmas caixas: as regras e a gravação são as mesmas de sempre. A escolha entre os dois fica no aparelho. */
const PINTURA = t => /pintura/i.test(t);
// só o que existe neste extintor e neste local. O que já está em aberto ou veio no relato da área aparece sempre
const tiposNc = (l, ab, rel) => [...new Set(S.ncTipos.concat(ab))].filter(t => ab.includes(t) || rel.includes(t) || ((!l.tipo || valeNc(t, ehAlta(l))) && !(PINTURA(t) && l.piso === false)));
const NORMA_PISO = 'A IT 15 dos Bombeiros pede a pintura em garagem, fabricação, depósito, movimentação de mercadorias e grande varejo.';
const ncPorNome = () => { try { return localStorage.getItem('fs-nc') === 'nome'; } catch (_) { return false; } };
const NC_VER = [['', 'No desenho'], ['nome', 'Pelo nome']];
const abasNc = () => DZ ? abas('data-ncver', ncPorNome() ? 'nome' : '', NC_VER, 'Como escolher') + '<div id="dz"></div>' : '';
const caixaNc = t => [...document.querySelectorAll('#det .nomes>.ck>input')].find(i => i.value === t);
function verNc(modo) {
  try { localStorage.setItem('fs-nc', modo); } catch (_) {}
  const de = ondeAba($('det')); document.querySelector('#det .abas').outerHTML = abas('data-ncver', modo, NC_VER, 'Como escolher'); deslizaAba($('det'), de);
  mostrarNc();
}
function mostrarNc() { const nome = ncPorNome(); $('dz').classList.toggle('hide', nome); document.querySelector('#det .nomes').classList.toggle('so', !nome); if (S.dz) S.dz.pinta(); }
function desenhoNc(l, tipos) {
  const bt = $('salvarInsp'), ok = S.sel === 'ok', alta = ehAlta(l), desde = S.prevNc ? 'desde ' + fData(S.prevNc.feito_em).slice(0, 5) : '';
  const marcas = () => tipos.map(caixaNc).filter(i => i && i.checked);
  const rodape = () => { // o botão diz o que vai acontecer
    if (ok) return;
    const n = marcas().length, livre = !n && S.prevNc && !S.selRel.length;
    bt.textContent = livre ? 'Tudo corrigido: registrar conforme' : n ? `Registrar ${plural(n, 'problema', 'problemas')}` : 'Salvar inspeção'; bt.classList.toggle('verde', !!livre);
  };
  if (!DZ) { S.dz = {pinta: rodape}; return rodape(); }
  const fora = () => !ok && tipos.some(t => FALTA_LOCAL(t) && caixaNc(t).checked), noExt = ['mangueira', 'validade', 'rotulo', 'lacre', 'manometro'];
  const semPiso = async () => { await gravarLe(l.numero, {piso: false}); toast(`Anotado: o LE ${l.numero} não exige pintura no piso.`, 4000); sincronizar(); if (S.sel === 'nc' && $('dz')) { const m = marcas().map(i => i.value); detalhe('nc'); document.querySelectorAll('#det .nomes>.ck>input').forEach(c => { if (c.checked !== m.includes(c.value)) c.click(); }); } };
  const Q = DZ.quadro($('dz'), {
    def: DZ.defExt(l.tipo), svg: DZ.extintor({tipo: l.tipo || '', validade: l.validade ? fValidade(l.validade) : ''}), leg: l.tipo ? [alta ? 'Alta pressão' : 'Baixa pressão', `${DZ.agente(l.tipo)} ${fCarga(l)}`.trim()] : null,
    itens: tipos.map(t => [t, DZ.parteExt(t), nomeNc(assunto(t, true), alta)]),
    ler: t => { const c = caixaNc(t), ab = ok || c.dataset.ab; return ok ? (c.checked ? {e: 'certo', s: 'corrigido'} : {e: 'ruim', s: desde}) : c.checked ? {e: 'ruim', s: ab && t !== TIPO_VENCIDO() ? desde : ''} : c.dataset.ab ? {e: 'certo', s: 'corrigido'} : {e: '', s: ''}; },
    tocar: t => { vibrar(12); caixaNc(t).click(); },
    trava: k => fora() && noExt.includes(k),
    mais: ehGestor() && S.b124 && !ok && l.piso == null ? {piso: {nota: NORMA_PISO, acoes: [['Este local não exige', semPiso]]}} : {},
    classe: () => ({sem: fora(), obst: !ok && tipos.some(t => /obstru/i.test(t) && caixaNc(t).checked)}),
  });
  S.dz = {pinta: () => { Q.pinta(); rodape(); const m = $('ncSel'); if (m) m.textContent = ok ? '' : marcas().map(i => nomeNc(i.value, alta)).join('. ') + (marcas().length ? '.' : 'Toque na parte com problema, no desenho ou no nome.'); }};
  if (!ok) $('dz').insertAdjacentHTML('beforeend', '<p class="note" id="ncSel" aria-live="polite"></p>');
  mostrarNc();
}

/* ------------------------------------------------------------------ inconsistências do extintor (pedido do Samuel, 23/12)
   Vistas com o que já está no aparelho: marcado vencido com a validade em dia, registrado conforme com a validade já vencida e
   CII igual ao de outro LE. Avisa ao entrar em Extintores, uma vez por dia por pessoa, e ao abrir a ficha, até alguém resolver. */
const INCONS = [['venc', 'Vencidos'], ['conf', 'Conformes'], ['cii', 'CII igual']];
function incons() { // LE -> [[motivo, texto], …]
  if (S.inc) return S.inc;
  const M = new Map(), porCii = new Map(), L = lesAtivos(), hoje = mesDe(Date.now());
  for (const l of L) { const c = chaveCii(l.cii), g = c && porCii.get(c); if (g) g.push(l.numero); else if (c) porCii.set(c, [l.numero]); }
  for (const l of L) {
    const u = ultimoRegistro(l.numero), v = mesValidade(l.validade) || '', c = chaveCii(l.cii), g = (porCii.get(c) || NADA).filter(x => x !== l.numero), it = [];
    if (u && u.status === 'nc' && (u.tipos || []).some(VENC_NC) && v >= hoje) it.push(['venc', `Marcado como vencido em ${fData(u.feito_em)}, mas a validade é ${fValidade(l.validade)}.`]);
    if (u && u.status === 'ok' && v && v < mesDe(u.feito_em)) it.push(['conf', `Registrado conforme em ${fData(u.feito_em)}, mas a validade venceu em ${fValidade(l.validade)}.`]);
    if (g.length) it.push(['cii', `CII ${c} idêntico ao do${g.length > 1 ? 's' : ''} LE${g.length > 1 ? 's' : ''} ${g.slice(0, 5).join(', ')}${g.length > 5 ? '…' : ''}.`]);
    if (it.length) M.set(l.numero, it);
  }
  return (S.inc = M);
}
const valeMes = v => /^20\d\d-\d\d$/.test(v) && v <= mesMais(mesDe(Date.now()), 120);
const campoVal = v => `<div class="fld"><label for="cfVal">Validade no extintor</label><input class="in" id="cfVal" type="month" value="${v || ''}" max="${mesMais(mesDe(Date.now()), 120)}"></div>`;
// a conferência vale para o LE do jeito que está: mudou a validade, o CII ou o registro, avisa de novo
const chaveConf = n => { const l = S.les.get(n), u = ultimoRegistro(n); return [hojeIso(), S.user.email, l.validade, chaveCii(l.cii), u && u.id].join('|'); };
// ao abrir a ficha: confirma ou corrige antes de inspecionar. Fechar sem confirmar volta para a lista
function conferirLe(n, inc, volta) { // volta = para onde ir depois de confirmar
  const l = S.les.get(n), v = inc.find(([k]) => k !== 'cii'), c = inc.find(([k]) => k === 'cii'), G = c ? lesComCii(l.cii, n) : NADA;
  const d = janela({titulo: 'Confira o LE ' + n, tipo: 'le', corpo: (v ? `<p>${esc(v[1])}</p>${campoVal(mesValidade(l.validade))}` : '') +
    (c ? `<p>${esc(G.length === 1 ? c[1].slice(0, -1) + ', ' + [G[0].area, G[0].localizacao].filter(Boolean).join(', ') + '.' : c[1])} Gentileza conferir.</p><div class="fld"><label for="cfCii">CII no extintor</label><input class="in" id="cfCii" data-cii autocomplete="off" maxlength="60" value="${esc(chaveCii(l.cii))}"></div>` : ''),
    acoes: [['Confirmar e continuar', b => { confirmarLe(n, d, b, volta); return false; }, 'pri']]});
  d.sair = d.fechar; d.fechar = () => { d.sair(); fecharSheet(); };
}
async function confirmarLe(n, d, btn, volta) {
  const l = S.les.get(n), cv = $('cfVal'), cc = $('cfCii'), mud = {};
  if (cv) { if (!valeMes(cv.value)) return toast('Confira a validade.'); if (cv.value !== mesValidade(l.validade)) mud.validade = ultimoDia(cv.value); }
  if (cc) {
    const c = chaveCii(cc.value), rep = c === chaveCii(l.cii) ? NADA : lesComCii(c, n);
    if (!c) return toast('Informe o CII do extintor.');
    if (rep.length) return toast(`O CII ${c} já está no LE ${rep[0].numero}. Confira o número.`, 4000);
    if (c !== chaveCii(l.cii)) mud.cii = c;
  }
  const mudou = Object.keys(mud).length > 0;
  ocupado(btn, true, 'Salvando…');
  try { if (mudou) await gravarLe(n, mud); } catch (e) { ocupado(btn, false); return toast('Não foi possível salvar no aparelho: ' + e.message); }
  S.conf.set(n, chaveConf(n)); d.sair(); volta();
  if (mudou) { toast('Cadastro corrigido. ' + (S.online ? 'Enviando…' : 'Será enviado quando o sinal voltar.')); sincronizar(); }
}
// a validade tem de combinar com o registro: "vencido" só com a data vencida, "conforme" só com a data em dia. cx = a caixa "Extintor vencido"
function corrigirVal(n, cx) {
  const l = S.les.get(n), v = mesValidade(l.validade);
  janela({titulo: cx ? 'A validade está em dia' : 'Corrigir a validade', texto: cx ? `Validade no cadastro: ${fValidade(l.validade)}. Para marcar como vencido, corrija primeiro a validade.` : 'Só para erro de digitação no cadastro. Se o extintor é outro, registre a troca.',
    corpo: campoVal(v), acoes: [['Salvar a validade', b => {
      const d = b.closest('.janela'), x = $('cfVal').value, venc = x < mesDe(Date.now());
      if (!valeMes(x)) { toast('Confira a validade.'); return false; }
      if (x === v) { toast(cx ? 'A validade continua em dia: o item não foi marcado.' : 'A validade não mudou.', 4000); return !!cx; }
      ocupado(b, true, 'Salvando…');
      gravarLe(n, {validade: ultimoDia(x)}).then(() => {
        S.conf.set(n, chaveConf(n)); d.fechar();
        if (!cx) { voltarLe(n); if (!venc && sheetAberto()) detalhe('ok'); }
        else if ($('leVal')) { $('leVal').innerHTML = txValidade(S.les.get(n)); if (venc) { S.selVenc = S.sujo = cx.checked = true; cx.dataset.ab = '1'; if (S.dz) S.dz.pinta(); } }
        toast(venc ? 'Validade corrigida: extintor vencido.' : 'Validade corrigida: extintor em dia.', 4000);
        sincronizar();
      }, e => { ocupado(b, false); toast('Não foi possível salvar no aparelho: ' + e.message); });
      return false;
    }, 'pri'], ['Cancelar', null, 'sec']]});
}
// aviso geral: LEs e motivo. Tocar num LE abre a ficha; ao fechar, a lista volta até a pessoa confirmar
function avisarIncons() {
  if (!S.user || BARRA || S.pronto !== S.user.email || S.view !== 'les' || S.lview || $('app').classList.contains('hide') || $('splash') || preenchendo() || janelaAberta()) return;
  const k = hojeIso() + ' ' + S.user.email; let V = []; try { V = JSON.parse(localStorage.getItem('fs-incons')) || []; } catch (_) {}
  if (V.includes(k) || !incons().size) return;
  if (!S.inv || S.inv.k !== k) S.inv = {k, m: '', area: '', lim: PAGINA, top: 0};
  const I = S.inv, d = janela({titulo: plural(incons().size, 'LE', 'LEs') + ' com inconsistência', texto: `Toque no LE para corrigir${ehGestor() ? ' ou desativar' : ''}.`, corpo: '<div class="inc"></div>', fixa: true, tipo: 'incons',
    acoes: [['Confirmar e continuar', () => { try { localStorage.setItem('fs-incons', JSON.stringify([...V, k].slice(-40))); } catch (_) {} }, 'pri']]});
  const box = d.querySelector('.inc'), pinta = top => { box.innerHTML = listaIncons(I); box.querySelector('.incl').scrollTop = top; };
  pinta(I.top);
  d.addEventListener('change', e => { if (e.target.id === 'incArea') { I.area = e.target.value; I.lim = PAGINA; pinta(0); $('incArea').focus({preventScroll: true}); } });
  d.addEventListener('click', e => {
    const b = e.target.closest('button'), top = box.querySelector('.incl').scrollTop; if (!b || !box.contains(b)) return;
    if (b.dataset.le) { I.top = top; return fecharJanela(); } // a ficha abre pelo mesmo toque
    if (b.dataset.inc) { I.m = b.dataset.inc; I.lim = PAGINA; pinta(0); } else { I.lim += PAGINA; pinta(top); }
  });
}
const linhaInc = (l, motivo) => `<button type="button" class="row" data-le="${l.numero}"><span class="le"><small>LE</small>${l.numero}</span><span><span class="t1">${esc(l.localizacao || 'Localização não informada')}</span><span class="sub">${esc(l.area || 'Área não informada')}</span><span class="sub mot">${esc(motivo)}</span></span></button>`;
function listaIncons(I) {
  const M = incons(), todos = [...M.keys()].map(n => S.les.get(n)), porArea = {}, nome = l => l.area || 'Área não informada', de = (l, k) => M.get(l.numero).find(x => x[0] === k);
  todos.forEach(l => { porArea[nome(l)] = (porArea[nome(l)] || 0) + 1; });
  if (!porArea[I.area]) I.area = '';
  const L = todos.filter(l => !I.area || nome(l) === I.area), G = INCONS.map(([k, t]) => [k, t, L.filter(l => de(l, k))]).filter(([k, , x]) => x.length || k === I.m);
  if (!G.some(([k, , x]) => k === I.m && x.length)) I.m = G.find(([, , x]) => x.length)[0];
  const nCii = l => chaveCii(l.cii).padStart(20, '0'), X = G.find(([k]) => k === I.m)[2];
  X.sort((a, b) => (I.m === 'cii' && (nCii(a) < nCii(b) ? -1 : nCii(a) > nCii(b) ? 1 : 0)) || nome(a).localeCompare(nome(b), 'pt-BR') || a.numero - b.numero);
  return `<div class="incf"><select class="in" id="incArea" data-livre aria-label="Área"><option value="">Todas as áreas</option>${Object.keys(porArea).sort((a, b) => a.localeCompare(b, 'pt-BR')).map(a => `<option value="${esc(a)}"${I.area === a ? ' selected' : ''}>${esc(a)} · ${porArea[a]}</option>`).join('')}</select>` +
    `<div class="seg" role="group" aria-label="Motivo">${G.map(([k, t, x]) => `<button type="button" data-inc="${k}" class="${I.m === k ? 'on' : ''}" aria-pressed="${I.m === k}">${t}<span class="n">${nf(x.length)}</span></button>`).join('')}</div></div>` +
    `<div class="incl">${X.slice(0, I.lim).map(l => linhaInc(l, de(l, I.m)[1])).join('')}` +
    (X.length > I.lim ? `<button class="ghost more" type="button" data-mais>Mostrar mais ${Math.min(PAGINA, X.length - I.lim)}</button>` : '') + '</div>';
}
async function reduzirFoto(file, max = 1280, qual = 0.7) {
  const img = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', qual);
}
/* ------------------------------------------------------------------ registrar com desfazer (pedido do Samuel, 25/12)
   O registro é salvo no aparelho na hora e só segue para o servidor 5 segundos depois: até lá, Desfazer apaga como se não tivesse existido. */
const DESFAZER_MS = 5000, desfeitos = new Set(), segurado = i => i.seg > Date.now() && i.seg - Date.now() <= DESFAZER_MS;
const vibrar = ms => { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (_) {} };
async function gravarInsp(d, foto) {
  const insp = {id: uuid(), le: d.le, status: d.status, tipos: d.tipos || [], motivo: d.motivo || null, obs: d.obs || null, inspetor: S.user.email, feito_em: new Date().toISOString(), pendente: true};
  const env = Object.assign({id: insp.id, le: insp.le, status: insp.status, tipos: insp.tipos, motivo: insp.motivo, obs: insp.obs, feito_em: insp.feito_em}, d.mais);
  await DB.put('insp', insp); S.insp.set(insp.id, insp); invalidar();
  const itens = [await enfileirar('insp', env, DESFAZER_MS)];
  if (foto) itens.push(await enfileirar('foto', {id: insp.id, dados: foto}, DESFAZER_MS));
  S.feito = {k: insp.le, t: Date.now()}; anotarLocal(insp.id);
  const {id, le} = insp;
  return {le, nome: 'LE ' + le, itens, tira: async () => { S.insp.delete(id); invalidar(); desfeitos.add(id); LOC.itens = LOC.itens.filter(i => i.id !== id); salvarLoc(); await DB.del('insp', id); }};
}
async function desfazer(g) { // g: itens da fila e o que tirar do aparelho
  if (!g.itens.every(i => S.fila.includes(i) && segurado(i))) { toast('Este registro já seguiu. Se precisar, registre de novo.', 4000); return false; }
  S.feito = null; await tirarDaFila(g.itens); await g.tira();
  return true;
}
/* a barra fica à mão durante o tempo de desfazer. "volta" = o que mostrar depois de desfeito */
let BARRA = null;
function barra(txt, g, volta) {
  tirarBarra();
  const d = document.createElement('div'); d.id = 'barra'; d.setAttribute('role', 'status');
  d.innerHTML = `<span>${esc(txt)}</span><button type="button">Desfazer</button><i style="--t:${DESFAZER_MS}ms"></i>`;
  d.lastElementChild.previousElementSibling.onclick = async e => { e.stopPropagation(); marcarUso(); tirarBarra(); if (await desfazer(g)) { volta(); toast(`${g.nome}: registro desfeito.`); avisarIncons(); } };
  document.body.appendChild(d);
  BARRA = {d, g, t: setTimeout(() => { tirarBarra(); sincronizar(); }, DESFAZER_MS + 50)};
}
function tirarBarra() { if (!BARRA) return; clearTimeout(BARRA.t); BARRA.d.remove(); BARRA = null; }
// a pessoa saiu ou guardou o aparelho: o registro segue agora, sem esperar
function soltarBarra() {
  const L = S.fila.filter(segurado); if (!BARRA && !L.length) return;
  L.forEach(i => { i.seg = 0; }); tirarBarra();
  if (navigator.onLine) sincronizar();
}
// salvo: fecha a ficha, mostra a barra e, na ronda, passa para o próximo
function registrado(g, txt) {
  const r = S.view === 'ronda' ? S.rd : null; if (r) r.le = null;
  fecharSheet(); render(); if (r) scrollTo(0, 0);
  barra(txt + (S.online ? '' : ', salvo no aparelho'), g, () => { if (r && S.view === 'ronda' && S.rd === r) r.le = g.le; render(); });
}
async function conformeJa(n, btn) {
  if (btn.disabled || btn.classList.contains('foi')) return;
  if (impede(situar(n))) return voltarLe(n); // mudou desde que a tela abriu
  btn.classList.add('foi'); btn.querySelector('span').textContent = 'Registrado'; vibrar(20);
  let g; try { g = await gravarInsp({le: n, status: 'ok', obs: S.valOk ? 'Validade conferida: ' + fValidade(S.les.get(n).validade) : null, mais: S.valOk ? {validade_conferida: true} : {}}); }
  catch (e) { btn.classList.remove('foi'); btn.querySelector('span').textContent = 'Conforme'; return toast('Não foi possível salvar no aparelho: ' + e.message); }
  await new Promise(r => setTimeout(r, semMovimento() ? 60 : 420)); // o tempo de ver o certo ser riscado
  registrado(g, `LE ${n} conforme`);
}

/* ------------------------------------------------------------------ Resolver e Mais (aprovados pelo Samuel em 25/12)
   Resolver junta o que precisa de alguém: pedidos das áreas, tratativas de extintores e hidrantes e o cadastro a conferir.
   Cada linha já traz o próximo passo. Em "Tudo" vêm os mais antigos de cada assunto; a lista inteira fica na aba. */
const RES_N = 5;
const hidsAbertos = () => hidsAtivos().filter(h => hidE(h.codigo).irreg.length);
const comAcao = (linha, ac) => ac ? `<div class="rs">${linha}${ac}</div>` : linha;
const btAcao = (act, txt, dado) => `<button type="button" class="ac" data-act="${act}" ${dado}>${txt}</button>`;
const btSegura = (alvo, txt = 'Resolvido') => `<button type="button" class="ac segura" data-seg="${esc(alvo)}" title="Segure para confirmar"><span>${txt}</span></button>`;
// o próximo passo do extintor. Um só problema, que não pede troca: resolve ali mesmo, segurando o botão
function acaoLe(n) {
  const e = estadoLe(n), x = corrigir(e.venc, e.nc), dado = `data-n="${n}"`;
  if (e.inc) return btAcao('conferirLe', 'Conferir', dado);
  if (x.troca) return S.b112 ? btAcao('trocarLe', 'Trocar', dado) : '';
  if (e.rel.length || !x.itens.length || x.itens.some(LE_SEM_LOCAL)) return '';
  return x.itens.length === 1 && !EXIGE_TEXTO(x.itens[0]) ? btSegura('le:' + n) : btAcao('registrarNc', 'Corrigir', dado);
}
const LE_SEM_LOCAL = t => /^LE - Local/i.test(t); // o local não existe mais: é caso de desativar, não de corrigir
async function resolverJa(alvo) {
  const [q, id] = [alvo.slice(0, alvo.indexOf(':')), alvo.slice(alvo.indexOf(':') + 1)];
  if (q === 'irr') return resolverIrrJa(id);
  const n = +id, e = estadoLe(n), x = corrigir(e.venc, e.nc);
  if (e.inc || x.troca || e.rel.length || x.itens.length !== 1) return abrirLe(n); // mudou desde que a lista apareceu
  const obs = [e.valOk ? 'Validade conferida: ' + fValidade(S.les.get(n).validade) : '', 'Corrigido: ' + nomesNc(x.itens, S.les.get(n))].filter(Boolean).join(' · ');
  let g; try { g = await gravarInsp({le: n, status: 'ok', obs, mais: Object.assign({corrigidos: x.itens, corrige: e.nc.id}, e.valOk ? {validade_conferida: true} : {})}); }
  catch (er) { return toast('Não foi possível salvar no aparelho: ' + er.message); }
  registrado(g, `LE ${n} resolvido e conforme`);
}
async function resolverIrrJa(id) {
  const i = S.irreg.get(id); if (!i) return render();
  S.irreg.delete(id); invalidarHid(); salvarHid();
  const it = await enfileirar('irreg_ok', {id, hidrante: i.hidrante, acoes: i.tipos.slice(), feito_em: new Date().toISOString()}, DESFAZER_MS);
  render();
  barra(`${i.hidrante} resolvido` + (S.online ? '' : ', salvo no aparelho'), {nome: i.hidrante, itens: [it], tira: async () => { S.irreg.set(id, i); invalidarHid(); await salvarHid(); }}, render);
}
// segurar para confirmar: o botão enche em 0,8 segundo; soltou antes, nada acontece
const SEGURA = {t: 0, b: null};
function segurar(b) { soltar(); SEGURA.b = b; b.classList.add('enche'); SEGURA.t = setTimeout(() => { const a = b.dataset.seg; soltar(); SEGURA.fim = Date.now(); vibrar(25); resolverJa(a); }, 800); }
function soltar() { if (SEGURA.b) { clearTimeout(SEGURA.t); SEGURA.b.classList.remove('enche'); SEGURA.b = null; } }
function vRes() {
  carregarPainel('trat', 'tratativas', {}); // desde quando cada item está aberto
  const G = S.b112 ? reqGrupos() : [], AB = abertasLe(), desde = desdeLe(), M = incons(), H = hidsAbertos().map(h => [h, hidE(h.codigo).irreg.map(i => i.feito_em).sort()[0]]).sort((a, b) => (a[1] < b[1] ? -1 : 1));
  const L = [...AB].map(([n, it]) => { const l = S.les.get(n); return [l, it, it.map(x => desde(l, x)).filter(Boolean).sort()[0] || '9']; }).sort((a, b) => (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : a[0].numero - b[0].numero));
  const bloco = (k, t, n, L) => n ? `<section class="rb"><div class="rb-t"><h3>${t}</h3>${n > RES_N ? `<button type="button" class="link" data-nav="${k}">Ver todos, ${nf(n)}</button>` : ''}</div><div class="list">${L.slice(0, RES_N).join('')}</div></section>` : '';
  return bloco('req', REQ_NOME, G.length, G.slice(0, RES_N).map(linhaReq)) + bloco('trat', 'Extintores', L.length, L.slice(0, RES_N).map(([l, it, d]) => linhaTratLe(l, 'todas', it, d))) +
    bloco('htrat', 'Hidrantes', H.length, H.slice(0, RES_N).map(([h, d]) => linhaTratHid(h, 'todas', d))) +
    bloco('cad', 'Cadastro', M.size, [...M].slice(0, RES_N).map(([n, it]) => comAcao(linhaInc(S.les.get(n), it[0][1]), btAcao('conferirLe', 'Conferir', `data-n="${n}"`)))) ||
    '<div class="empty">Nada para resolver.</div>';
}
// cadastro a conferir: a mesma lista do aviso do dia, sem prazo e sem janela
function vCad() {
  if (!incons().size) return '<div class="empty">Nenhum cadastro para conferir.</div>';
  if (!S.cad) S.cad = {m: '', area: '', lim: PAGINA};
  return `<div class="inc pag">${listaIncons(S.cad)}</div>`;
}
const vMais = () => `<div class="list">${[['', 'Minha conta', 'Tema, PIN e sair'], ...outras()].map(([k, t, s]) => `<button type="button" class="row lm" ${k ? `data-nav="${k}"` : 'data-act="conta"'}><span><span class="t1">${t}</span><span class="sub">${s}</span></span>${SETA}</button>`).join('')}</div>`;
const SETA = '<svg class="seta" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
// menu que nasce do botão: itens [texto, ação]. Fecha ao escolher, no toque fora e no Esc
const menuBt = (itens, dado) => `<div class="mn"><button type="button" class="sec" data-act="mn" aria-haspopup="true" aria-expanded="false">Mais ações</button><div class="mn-p" hidden>${itens.map(([t, a]) => `<button type="button" data-act="${a}" ${dado}>${t}</button>`).join('')}</div></div>`;
function menuAbre(b, abre = b.getAttribute('aria-expanded') !== 'true') { b.setAttribute('aria-expanded', abre); b.nextElementSibling.hidden = !abre; }
const fecharMenus = alvo => document.querySelectorAll('.mn>[aria-expanded=true]').forEach(b => { if (b !== alvo) menuAbre(b, false); });

/* ------------------------------------------------------------------ ronda (aprovada pelo Samuel em 25/12)
   Um extintor atrás do outro, sem voltar à lista. S.rd: g = grupo ('' = todos), le = extintor na tela.
   A localização tem sempre preferência na sugestão; o nome do local e o caminho de costume entram junto. Extintor fora do lugar não conta.
   Janeiro é fase de teste: quase sem sugestão, enquanto o app aprende onde fica cada um. */
const nomeGrupo = g => (g ? g.replace(/^G(?=\d+$)/, 'Grupo ') : 'Todos os grupos');
const doGrupo = g => lesAtivos().filter(l => !g || l.grupo === g);
const mesAtual = () => nomeMes(mesDe(Date.now())).split(' ')[0];
const grupoSalvo = g => { let G = {}; try { G = JSON.parse(localStorage.getItem('fs-ronda')) || {}; if (g !== undefined) { G[S.user.email] = g; localStorage.setItem('fs-ronda', JSON.stringify(G)); } } catch (_) {} return G[S.user.email]; };
const grupoRonda = () => (grupos().includes(S.user.grupo) ? S.user.grupo : grupoSalvo()); // nada = ainda não escolheu
const andou = g => { const L = doGrupo(g), n = L.filter(l => status(l.numero) === 'ok').length; return [n, L.length, `<div class="fio-p"><i style="transform:scaleX(${L.length ? n / L.length : 0})"></i></div>`]; };
function heroi() { // no alto da lista: quanto falta no mês e a entrada da ronda
  const g = S.rd ? S.rd.g : grupoRonda() || '', [n, de, fio] = andou(g);
  return `<div class="heroi"><div class="kh"><b>${nf(n)}</b><span>de ${nf(de)} extintores${g ? ' do ' + esc(nomeGrupo(g)) : ''}<br>inspecionados em ${mesAtual()}</span></div>${fio}${n < de ? `<button type="button" class="pri" data-act="ronda">${S.rd ? 'Continuar ronda' : 'Começar ronda'}</button>` : ''}</div>`;
}
function abrirRonda() { if (S.rd) return irPara('ronda'); const g = grupoRonda(); return g === undefined ? pedirGrupo() : comecarRonda(g); }
function pedirGrupo() { janela({titulo: 'Ronda de qual grupo?', acoes: [...grupos(), ''].map(g => [nomeGrupo(g), () => { grupoSalvo(g); comecarRonda(g); }, 'sec'])}); }
function comecarRonda(g) { S.rd = {g, le: null}; irPara('ronda'); }
function irLe(n) { // extintor escolhido pela sugestão, pelo número ou pela câmera
  const l = S.les.get(n); if (!l || l.ativo === false) return toast(`Não há LE ${n} no cadastro.`);
  S.rd.le = n; render(); scrollTo(0, 0);
}
function vRonda() {
  const r = S.rd, [n, de, fio] = andou(r.g), nova = r.tela !== r.le; r.tela = r.le;
  return `<div class="rd-top"><button type="button" class="link" data-act="rdGrupo" aria-label="Trocar o grupo da ronda">${esc(nomeGrupo(r.g))}</button><span class="num">${nf(n)} de ${nf(de)}</span><span id="rdFila"></span><button type="button" class="link" data-nav="les">Sair</button></div>${fio}` +
    `<div class="cartao${nova ? ' vem' : ''}">${r.le != null && S.les.has(r.le) ? cartaoLe(r.le) : cartaoProx()}</div>`;
}
function cartaoLe(n) {
  const l = S.les.get(n), e = estadoLe(n), imp = impede(e), u = ultimaDoMes(n), ult = ultimoRegistro(n), pt = relTro(n).length > 0, feita = u && !e.rel.length;
  const reg = ult && `${nomeSit(ult.status)} em ${fData(ult.feito_em)}${(ult.tipos || []).length ? ': ' + nomesNc(ult.tipos, l) : ''}`, dado = `data-n="${n}"`;
  const itens = [...(feita || imp ? [] : [['Conforme com observação', 'registrarOk']]), ...(temCamera() ? [['Conferir a etiqueta', 'conferirEtq']] : []), ...(S.b112 ? [['Trocar extintor', 'trocarLe']] : []), ['Editar dados', 'editarLe'], ...(veHist() ? [['Histórico', 'historico']] : []), ['Ver a ficha', 'abrirFicha']];
  return `<div class="rd-n"><div><span class="rot">LE</span><span class="gr">${n}</span><p class="on">${esc(l.area || 'Área não informada')}<br>${esc(l.localizacao || 'Localização não informada')}</p></div>${DZ ? DZ.extintor({tipo: l.tipo || '', validade: l.validade ? fValidade(l.validade) : ''}) : ''}</div>` +
    `<dl class="rd-d"><dt>Extintor</dt><dd>${l.tipo ? esc(l.tipo) + ' ' + esc(fCarga(l)) : 'Não informado'}${l.cii ? ' · CII ' + esc(l.cii) : ''}</dd><dt>Validade</dt><dd>${txValidade(l, e.valOk)}</dd>` +
    (reg ? `<dt>Último registro</dt><dd${ult.status === 'nc' ? ' class="red"' : ''}>${esc(reg)}</dd>` : '') + (e.rel.length ? `<dt>Relato da área</dt><dd class="red">${esc(problemasDe(e.rel).join(', '))}</dd>` : '') +
    (S.rd.g && l.grupo !== S.rd.g ? `<dt>Grupo</dt><dd class="warn">${esc(l.grupo ? nomeGrupo(l.grupo) : 'Sem grupo')}, fora desta ronda</dd>` : '') + `</dl><div class="rd-ac">${menuBt(itens, dado)}${feita ? '' : '<button type="button" class="link" data-act="rdProx">Outro extintor</button>'}</div><div class="fim">` +
    (feita ? `<p class="feita"><span class="st ok"><i>${CK}</i></span>Já inspecionado em ${mesAtual()}.</p><button type="button" class="pri" data-act="rdProx">Escolher o próximo</button><button type="button" class="sec" data-act="abrirFicha" ${dado}>Registrar de novo</button>`
      : (pt ? `<p class="note">A área pediu a troca deste extintor.</p>${imp && imp[2] === 'trocarLe' || !S.b112 ? '' : `<button type="button" class="sec" data-act="trocarLe" ${dado}>Registrar a troca pedida</button>`}` : '') +
        (imp ? `<p class="note">${imp[0]}</p><button type="button" class="pri" data-act="${imp[2]}" ${dado}>${imp[1]}</button>${imp[2] === 'trocarLe' && e.venc ? `<button type="button" class="link" data-act="corrigirVal" ${dado}>Validade errada no cadastro</button>` : ''}` : btConforme(n)) +
        `<div class="duo"><button type="button" class="sec" data-act="registrarNc" ${dado}>Não conforme</button><button type="button" class="sec" data-act="registrarAg" ${dado}>Aguardando inspeção</button></div>`) + '</div>';
}
function cartaoProx() {
  const r = S.rd, falta = doGrupo(r.g).filter(l => status(l.numero) !== 'ok');
  if (!falta.length) return `<h3>Ronda terminada</h3><p class="note">Todos os extintores${r.g ? ' do ' + esc(nomeGrupo(r.g)) : ''} foram inspecionados em ${mesAtual()}.</p><div class="fim"><button type="button" class="pri" data-nav="les">Voltar para a lista</button></div>`;
  const la = S.les.get(meusUltimos()[0]), daArea = la ? falta.filter(l => l.area === la.area).sort((a, b) => Math.abs(a.numero - la.numero) - Math.abs(b.numero - la.numero)) : [];
  return `<h3>${la ? 'Qual é o próximo?' : 'Por onde começar?'}</h3><div id="rdP" aria-live="polite"></div>` +
    (daArea.length ? `<details class="ap rd-l"><summary><span>${daArea.length === 1 ? 'Falta 1' : 'Faltam ' + nf(daArea.length)} em ${esc(la.area)}</span></summary><div class="list">${daArea.slice(0, 40).map(linha).join('')}</div></details>` : '') +
    `<div class="fim"><label class="lb" for="rdN">Número do LE</label><div class="rd-num"><input class="in" id="rdN" data-livre inputmode="numeric" autocomplete="off" maxlength="6" enterkeyhint="go"><button type="button" class="sec" data-act="rdAbrir">Abrir</button></div>` +
    `<button type="button" class="pri" data-act="camera">Ler com a câmera</button><button type="button" class="link" data-act="rdLista">${falta.length === 1 ? 'Ver o que falta na lista' : `Ver a lista dos ${nf(falta.length)} que faltam`}</button></div>`;
}
function abrirNumero() {
  const v = $('rdN').value.replace(/\D/g, ''); if (!v) { $('rdN').focus(); return toast('Digite o número do LE.'); }
  $('rdN').blur(); irLe(+v);
}
// onde a pessoa acabou de passar: os dois últimos registros dela, nas últimas 2 horas
function meusUltimos() {
  const de = new Date(Date.now() - 2 * 3600e3).toISOString(), L = [];
  for (const i of S.insp.values()) if (i.inspetor === S.user.email && i.feito_em > de && !(i.tipos || []).some(FORA_LOCAL)) L.push(i);
  return [...new Set(L.sort((a, b) => (a.feito_em < b.feito_em ? 1 : -1)).map(i => i.le))].slice(0, 2);
}
// não entra na sugestão: já inspecionado no mês, aguardando desde hoje ou fora do lugar
function naoSugerir() {
  const s = new Set(), hoje = hojeIso();
  for (const {numero: n} of lesAtivos()) {
    const e = indice().porLe.get(n), u = ultimoRegistro(n);
    if (status(n) === 'ok' || (e && e.ag && diaSP(e.ag.feito_em) === hoje) || (u && u.status === 'nc' && (u.tipos || []).some(FORA_LOCAL))) s.add(n);
  }
  return s;
}
/* A preparação (costume e pontos) é pesada para refazer a cada registro: vale 10 minutos, ou até chegarem pontos novos */
function preparo() {
  const p = S.prep;
  if (p && p.les === S.les && p.pontos === S.pontos && Date.now() - p.em < 600e3) return p.x;
  const x = PX.preparar(S.les, S.pontos, S.insp.values(), i => (i.tipos || []).some(FORA_LOCAL));
  S.prep = {x, les: S.les, pontos: S.pontos, em: Date.now()}; return x;
}
const distTx = m => m == null ? '' : m < 15 ? ' · bem perto' : m < 1000 ? ` · a cerca de ${m < 100 ? Math.round(m / 10) * 10 : Math.round(m / 50) * 50} m` : ` · a cerca de ${(m / 1000).toFixed(1).replace('.', ',')} km`;
/* Fase de teste até a data que o banco guarda, ou enquanto menos da metade do grupo tiver ponto: só uma sugestão, e só quando o costume é claro e o GPS não diz que está longe */
function htmlSugestoes() {
  if (!PX) return '';
  const g = gpsMelhor(20e3), aqui = g && g.prec <= 150 ? {lat: g.lat, lng: g.lng, m: g.prec} : null, [ultimo, anterior] = meusUltimos(), L = doGrupo(S.rd.g), com = L.filter(l => S.pontos.has(l.numero)).length;
  const teste = hojeIso() < (S.pontosDesde || '2027-02-01') || com * 2 < L.length;
  let P = PX.proximos(preparo(), {aqui, ultimo: ultimo ?? null, anterior: anterior ?? null, eu: S.user.email, grupo: S.rd.g, fora: naoSugerir()});
  if (teste) { const J = P.slice().sort((a, b) => b.jeito - a.jeito); P = J.length && J[0].jeito - (J[1] ? J[1].jeito : 0) >= 1 && !(J[0].m > 200) ? [J[0]] : []; } else P = P.slice(0, 3);
  sugeridos.p = aqui;
  const espera = !teste && !P.length && GPS.id !== null && !GPS.lidas.length && !GPS.falhou;
  return P.map(x => { const l = S.les.get(x.le); return `<button type="button" class="prox" data-le="${x.le}"><span class="n">${x.le}</span><span><b>${esc([l.area, l.localizacao].filter(Boolean).join(', ') || 'Local não informado')}</b><small>${esc((l.tipo || '') + ' ' + fCarga(l))}${distTx(x.m)}</small></span>${SETA}</button>`; }).join('') +
    (teste ? `<p class="note">O app está aprendendo onde fica cada extintor: ${nf(com)} de ${nf(L.length)} até agora.</p>` : espera ? '<p class="note">Vendo onde você está para sugerir os mais próximos.</p>' : '');
}
const sugeridos = {t: 0, em: 0, p: null}; // última conta, última mudança na tela e de onde foi feita
function pintarSugestoes() {
  const c = $('rdP'); if (!c) return;
  const h = htmlSugestoes(); sugeridos.t = Date.now();
  if (c.dataset.h === h) return;
  if (c.dataset.h !== undefined) sugeridos.em = performance.now();
  c.dataset.h = h; c.innerHTML = h;
}
// a pessoa andou: refaz a sugestão, no máximo a cada 5 segundos. A primeira leitura, e a falha dela, valem na hora
function aoAndar(falhou) {
  if (S.view !== 'ronda' || !S.rd || S.rd.le != null || sheetAberto()) return;
  if (falhou) { if (!sugeridos.p) pintarSugestoes(); return; }
  if (Date.now() - sugeridos.t < (sugeridos.p ? 5000 : 500)) return;
  const g = gpsMelhor(20e3), a = sugeridos.p; if (g && g.prec <= 150 && PX && (!a || PX.metros(a, g) > 15)) pintarSugestoes();
}
function rondaNaTela() { GPS.aoLer = aoAndar; gpsLiga(); filaNaRonda(); if (S.prep) pintarSugestoes(); else setTimeout(pintarSugestoes, 30); } // a primeira conta espera a tela aparecer
// com sinal, só aparece o que devia ter seguido e não seguiu: o que ainda dá para desfazer ou está a caminho não conta
function filaNaRonda() {
  const f = $('rdFila'); if (!f) return;
  const n = S.sincronizando ? 0 : S.fila.filter(i => !segurado(i)).length;
  f.textContent = !S.online ? 'Sem sinal' : n ? `${n} na fila` : '';
}
// depois de conferir, corrigir ou editar: volta para o cartão da ronda, ou para a ficha
function voltarLe(n, v) { if (S.view === 'ronda' && !v) { fecharSheet(); return render(); } return abrirLe(n, v); }


async function salvarInspecao(n, btn) {
  if (!S.sel) return;
  if (S.sel === 'nc' && S.prevNc && !S.selRel.length && !document.querySelector('#det .nomes>.ck>input:checked')) { // tudo o que estava em aberto foi corrigido
    const obs = $('obs').value; detalhe('ok'); if ($('obs')) $('obs').value = obs; // o que já foi escrito continua
    document.querySelectorAll('#det input[name=corr]').forEach(i => { i.checked = true; }); if (S.dz) S.dz.pinta();
  }
  const conf = S.valOk && S.sel !== 'ag' ? 'Validade conferida: ' + fValidade(S.les.get(n).validade) : '';
  let tipos = [], motivo = null, corrigidos = [], auto = '', relRes = '';
  if (S.sel === 'ok') {
    const x = exigeCorrecao(), rr = document.querySelector('#det input[name=relRes]:checked');
    if (x.troca) return; // só pela troca
    if (S.selRel.length && !rr) { toast('Informe se o problema relatado pela área foi corrigido ou não foi encontrado.'); return; }
    if (S.selRel.length) relRes = rr.value;
    corrigidos = [...document.querySelectorAll('#det input[name=corr]:checked')].map(i => i.value);
    const falta = x.itens.filter(t => !corrigidos.includes(t)), l = S.les.get(n);
    if (falta.length) { toast('Marque cada item corrigido ou registre como não conforme. Falta: ' + nomesNc(falta, l) + '.', 5000); return; }
    auto = [corrigidos.length ? 'Corrigido: ' + nomesNc(corrigidos, l) : '', relRes ? `Relato da área (${problemasDe(S.selRel).join(', ')}): ${relRes === 'corrigido' ? 'corrigido' : 'não encontrado'}` : ''].filter(Boolean).join(' · ');
  }
  if (S.sel === 'nc') {
    tipos = [...document.querySelectorAll('#det input[type=checkbox]:checked:not(.nao)')].map(i => i.value); if (!tipos.length) { toast(S.prevNc ? 'Se tudo foi corrigido, registre como conforme.' : 'Marque ao menos um tipo de não conformidade.', 4000); return; }
    corrigidos = (S.prevNc ? S.prevNc.tipos : []).filter(t => !tipos.includes(t));
    if (corrigidos.length) auto = 'Corrigido: ' + nomesNc(corrigidos, S.les.get(n));
    const locs = []; // por onde o extintor andou
    for (const b of document.querySelectorAll('#det .loc:not(.hide)')) {
      const c = b.querySelector('[data-loc]'), onde = c.value.trim().replace(/\s+/g, ' '), nao = c.disabled;
      if (!onde && !nao && c.dataset.loc) { toast(b.querySelector('.nao') ? 'Informe o local encontrado ou marque que não foi encontrado.' : 'Informe o local encontrado.', 4000); c.focus(); return; }
      if (onde || nao) locs.push(nao ? 'Extintor não encontrado' : 'Encontrado em: ' + onde);
    }
    if (locs.length) auto = [auto, ...new Set(locs)].filter(Boolean).join(' · ');
    if (S.selRel.length) auto = [auto, 'Relato da área: ' + problemasDe(S.selRel).join(', ')].filter(Boolean).join(' · ');
  }
  if (S.sel === 'ag') { const r = document.querySelector('#det input[name=mot]:checked'); if (!r) { toast('Escolha o motivo.'); return; } motivo = r.value; }
  if (EXIGE_TEXTO(motivo || '') && !$('obs').value.trim()) { toast('Escreva o motivo na observação.'); $('obs').focus(); return; }
  ocupado(btn, true, 'Salvando…');
  const obs = [conf, auto, ($('obs').value || '').trim()].filter(Boolean).join(' · ').slice(0, 500) || null;
  const env = {};
  if (conf) env.validade_conferida = true; // o servidor confere a data e fecha o "vencido" sem contar como resolvido
  if (corrigidos.length) env.corrigidos = corrigidos;
  if (S.sel === 'ok' && S.prevNc) env.corrige = S.prevNc.id;
  if (S.selRel.length && S.sel !== 'ag') { env.relatos = S.selRel.map(x => x.id); if (relRes) env.relato_res = relRes; }
  let g; try { g = await gravarInsp({le: n, status: S.sel, tipos, motivo, obs, mais: env}, S.sel === 'nc' ? S.foto : null); }
  catch (e) { ocupado(btn, false); toast('Não foi possível salvar no aparelho: ' + e.message); return; }
  S.foto = null;
  registrado(g, S.sel === 'ok' ? `LE ${n} conforme${corrigidos.length ? ', com a correção' : ''}` : S.sel === 'nc' ? `LE ${n} não conforme, ${plural(tipos.length, 'problema', 'problemas')}` : `LE ${n} aguardando inspeção`);
}

/* Edição dos dados do LE (o número nunca muda) */
/* ------------------------------------------------------------------ câmera (aprovada pelo Samuel em 25/12)
   camera.js lê o QR do cartão de parede, o código de barras e os números da etiqueta; aqui se decide o que cada leitura quer dizer.
   O QR do cartão abre direto. O que vem da etiqueta a pessoa confere antes: ela diz qual é o extintor, não onde ele está. */
let CAM = null;
const temCamera = () => matchMedia('(pointer:coarse)').matches; // celular e tablet
async function abrirCamera(o) {
  if (CAM) return;
  const m = await arquivo('camera').catch(() => null); if (CAM || !S.user) return;
  if (!m) return toast('A câmera ainda não foi baixada neste aparelho. Abra o app uma vez com sinal.', 4000);
  CAM = m.abrir(Object.assign({aoFechar: () => { CAM = null; agendarHist(); }}, o)); agendarHist();
}
const leDoCartao = t => { const m = /\/area\/\?le=(\d{1,5})(?:[&#]|$)/i.exec(t); return m ? +m[1] : 0; }, qrDaArea = t => /\/area\/?(?:[?#]|$)/i.test(t) && !leDoCartao(t);
const leTx = l => [l.area || 'Área não informada', l.localizacao, l.tipo ? l.tipo + ' ' + fCarga(l) : ''].filter(Boolean).join(' · ');
const DE_NOVO = ['Ler de novo', 'denovo', 'sec'];
/* O que há numa etiqueta: o QR colado em cima é o selo do INMETRO e o código de barras é o número da própria etiqueta. Nenhum dos dois diz qual é o extintor.
   Quem diz é a linha escrita ao lado do código de barras: "Tipo: CO2 - 06 KG | Cil.: 13080". */
const seguro = (n, foto) => !!n.cii && (n.vezes > 1 || !!foto); // o mesmo número em duas imagens; na foto, que é uma só, o leitor já leu duas vezes
const lidoTx = n => [n.tipo, n.carga].filter(Boolean).join(' ');
// O tipo e a carga da etiqueta batem com os do cadastro? Só compara o que foi lido e o que o cadastro tem. Entre BC e ABC não decide: a letra A pode se perder na leitura.
const familia = t => (/BC|Pó/.test(t) ? 'Pó' : t), bate = (l, n) => (!n.tipo || !l.tipo || familia(n.tipo) === familia(l.tipo)) && (!n.carga || l.carga == null || parseFloat(n.carga) === +l.carga);
// o que dizer enquanto a etiqueta não foi lida; dica = o que apontar
function semLeitura({codigos, n, ms, foto, numeros}, dica) {
  if (codigos.some(t => /IN\.C-ID\.IO|INMETRO/i.test(t))) return {segue: 'Este é o selo do INMETRO, que não diz qual é o extintor. Aponte para a etiqueta branca, na linha “Cil.”.', etiqueta: true};
  if (codigos.some(qrDaArea)) return {segue: 'Este é o QR da área. ' + dica};
  if (codigos.length) return {segue: 'Este QR não é do cartão do extintor. ' + dica};
  if (n.cortado) return {segue: 'O número está saindo da imagem. Afaste um pouco o celular.'};
  return numeros && !foto && ms > 7000 ? {segue: 'Ainda não li. Deixe a linha “Cil.” da etiqueta inteira na tela, a um palmo de distância.'} : null;
}
// o mesmo CII em vários LEs do cadastro: primeiro os do grupo da ronda e os da área onde a pessoa acabou de passar
function provaveis(L) {
  const g = S.rd ? S.rd.g : grupoRonda(), u = S.les.get(meusUltimos()[0]), longe = l => (g && l.grupo !== g ? 2 : 0) + (u && l.area !== u.area ? 1 : 0);
  return L.sort((a, b) => longe(a) - longe(b) || a.numero - b.numero);
}
function lerExtintor() {
  const naRonda = S.view === 'ronda' && S.rd, ir = n => (naRonda && S.view === 'ronda' ? irLe(n) : abrirLe(n));
  const digitar = () => { if (naRonda) { S.rd.le = null; render(); $('rdN').focus(); } else { S.por = 'le'; irPara('les'); $('q').focus(); } };
  abrirCamera({titulo: 'Ler extintor', pede: 'Aponte para o QR do cartão ou para a etiqueta do extintor.', digitar, ler: x => {
    const {codigos, n, foto} = x, q = codigos.map(leDoCartao).find(Boolean), noCad = v => { const l = S.les.get(v); return l && l.ativo !== false ? l : null; };
    if (q) return noCad(q) ? {abre: () => ir(q), grande: 'LE ' + q} : {tom: 'erro', sobre: 'Lido no cartão', grande: 'LE ' + q, texto: 'Este LE não está ativo no cadastro.', acoes: [['Ler outro', 'denovo', 'pri']]};
    if (!seguro(n, foto)) return semLeitura(x, 'Aponte para o cartão da parede ou para a etiqueta do extintor.');
    // um algarismo trocado pode cair no CII de outro extintor: só aponta um LE quando o tipo e a carga da etiqueta batem com o cadastro
    const T = lesComCii(n.cii, 0), L = T.filter(l => bate(l, n)), de = `CII ${n.cii}${lidoTx(n) ? ', ' + lidoTx(n) : ''}, lido na etiqueta`;
    if (L.length === 1) return {tom: 'ok', sobre: de, grande: 'LE ' + L[0].numero, texto: `${leTx(L[0])}. Confira se você está neste local.`, acoes: [DE_NOVO, ['Abrir a ficha', () => ir(L[0].numero), 'pri']]};
    if (L.length) return {tom: 'aviso', sobre: `${de}. Está em ${L.length} LEs do cadastro`, grande: 'Qual é o local?', lista: provaveis(L).map(l => ['LE ' + l.numero, leTx(l), () => ir(l.numero)]), acoes: [DE_NOVO]};
    if (T.length) return {tom: 'aviso', sobre: 'A etiqueta não bate com o cadastro', grande: 'CII ' + n.cii, texto: `A etiqueta diz ${lidoTx(n)}. No cadastro, este CII é do LE ${T[0].numero}, ${[T[0].tipo, fCarga(T[0])].filter(Boolean).join(' ')}. Confira o número escrito.`, acoes: [DE_NOVO, [`Abrir o LE ${T[0].numero}`, () => ir(T[0].numero), 'pri']]};
    return {tom: 'aviso', sobre: 'Não está no cadastro', grande: 'CII ' + n.cii, texto: 'Este número não é o CII de nenhum LE. Leia o QR do cartão ou digite o número do LE.', acoes: [DE_NOVO, ['Digitar o LE', digitar, 'pri']]};
  }});
}
// O extintor que está no local é o do cadastro?
function conferirEtiqueta(n) {
  const l = S.les.get(n), meu = chaveCii(l.cii), devia = meu ? `Aqui devia estar o CII ${meu}.` : `O LE ${n} está sem CII no cadastro.`;
  abrirCamera({titulo: 'Conferir o LE ' + n, pede: 'Aponte para a etiqueta do extintor que está neste local.', etiqueta: true, ler: r => {
    const q = r.codigos.map(leDoCartao).find(Boolean), cii = r.n.cii;
    if (meu && cii === meu) return {tom: 'ok', sobre: 'Confere', grande: 'CII ' + meu, texto: `É o extintor cadastrado no LE ${n}.`, acoes: [['Continuar', null, 'pri']]};
    if (q && q !== n && S.les.has(q)) return {tom: 'erro', sobre: 'Este cartão é de outro local', grande: 'LE ' + q, texto: leTx(S.les.get(q)), acoes: [DE_NOVO, ['Abrir o LE ' + q, () => (S.view === 'ronda' && S.rd ? (fecharSheet(), irLe(q)) : abrirLe(q)), 'pri']]};
    if (!seguro(r.n, r.foto) || meu.includes(cii)) return q ? {segue: 'Este é o cartão da parede. Aponte para a etiqueta do extintor.'} : semLeitura(r, 'Aponte para a etiqueta do extintor.'); // um pedaço do CII que devia estar ali é leitura cortada, não outro extintor
    const o = lesComCii(cii, n), x = o.length === 1 ? o[0] : null;
    return {tom: 'erro', sobre: meu ? `Este não é o extintor do LE ${n}` : 'Lido na etiqueta', grande: 'CII ' + cii,
      texto: `${o.length ? `No cadastro ele é do LE ${o[0].numero}${o[0].area ? ', ' + o[0].area : ''}. ` : 'Ele não está em nenhum LE do cadastro. '}${devia}`,
      acoes: [DE_NOVO, ['Corrigir o cadastro', () => { editarLe(n); porExtintor('e', cii, x); }, 'sec'], ...(S.b112 ? [['Registrar a troca', () => { trocarLe(n); porExtintor('tr', cii, x); }, 'pri']] : [])]};
  }});
}
// preenche a ficha com o extintor que está ali (x = os dados dele no outro LE); quem confere e salva é a pessoa
function porExtintor(f, cii, x) {
  const por = (id, v) => { const c = $(f + id); if (c && !c.disabled && v != null && v !== '') c.value = v; };
  por('Cii', cii); if (x) { por('Tipo', x.tipo); por('Carga', x.carga == null ? '' : String(x.carga).replace('.', ',')); por('Unid', x.unidade); por('Val', mesValidade(x.validade)); }
  S.sujo = true; toast(x ? `Preenchido com os dados do LE ${x.numero}. Confira antes de salvar.` : 'Confira o tipo, a carga e a validade antes de salvar.', 4500);
}
// etiqueta do extintor que está entrando: preenche a troca, e a pessoa confere antes de registrar
function lerNovo() {
  const hoje = mesDe(Date.now());
  abrirCamera({titulo: 'Etiqueta do extintor novo', pede: 'Aponte para a etiqueta do extintor novo.', etiqueta: true, validade: true, digitar: () => { if ($('trCii')) $('trCii').focus(); }, ler: x => {
    const {n, foto} = x; if (!seguro(n, foto)) return x.codigos.some(leDoCartao) ? {segue: 'Este é o cartão da parede. Aponte para a etiqueta do extintor novo.'} : semLeitura(x, 'Aponte para a etiqueta do extintor novo.');
    const v = n.validade.split('/'), val = v[1] && `${v[1]}-${v[0]}` >= hoje && `${v[1]}-${v[0]}` <= mesMais(hoje, 120) ? `${v[1]}-${v[0]}` : '', tipo = TIPOS_EXT.includes(n.tipo) ? n.tipo : '', c = /^([\d,.]+) (kg|L)$/.exec(n.carga);
    if (!(val && tipo && c) && x.ms < 9000 && !foto) return {segue: `CII ${n.cii}. Lendo o resto da etiqueta…`};
    const lido = [lidoTx(n), val && 'validade ' + fValidade(val)].filter(Boolean).join(', '), falta = [!tipo && 'tipo', !c && 'carga', !val && 'validade'].filter(Boolean);
    return {tom: 'ok', sobre: 'Lido na etiqueta do novo', grande: 'CII ' + n.cii, texto: `${lido ? lido + '. ' : ''}${falta.length ? `Preencha ${falta.join(', ').replace(/, ([^,]*)$/, ' e $1')} na ficha.` : 'Confira antes de registrar.'}`, acoes: [DE_NOVO, ['Usar na troca', () => {
      const por = (id, x) => { if (x && $(id)) $(id).value = x; };
      por('trCii', n.cii); por('trTipo', tipo); por('trVal', val); if (c) { por('trCarga', c[1].replace('.', ',')); por('trUnid', c[2] === 'L' ? 'LT' : 'KG'); } S.sujo = true;
    }, 'pri']]};
  }});
}

const TIPOS_EXT = ['CO²', 'BC', 'ABC', 'AP'];
function formLe(l) {
  l = l || {};
  const tipos = [...new Set([...TIPOS_EXT, ...lesAtivos().map(x => x.tipo).filter(Boolean)])];
  const vm = mesValidade(l.validade) || '';
  const trava = l.numero && !podeCarga() ? ' disabled' : '';
  return `<div class="fld"><label for="eGrupo">Grupo</label><select class="in" id="eGrupo"><option value="">Sem grupo</option>${['G1', 'G2', 'G3', 'G4'].map(g => `<option${l.grupo === g ? ' selected' : ''}>${g}</option>`).join('')}</select></div>` +
    `<div class="fld"><label for="eArea">Área</label><input class="in" id="eArea" list="dlAreas" value="${esc(l.area || '')}"><datalist id="dlAreas">${areas().map(a => `<option value="${esc(a)}">`).join('')}</datalist></div>` +
    `<div class="fld"><label for="eLoc">Localização</label><input class="in" id="eLoc" value="${esc(l.localizacao || '')}"></div>` +
    `<div class="grid2"><div class="fld"><label for="eTipo">Tipo</label><select class="in" id="eTipo"><option value="">Não informado</option>${tipos.map(t => `<option${l.tipo === t ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></div>` +
    `<div class="fld"><label for="eCii">CII</label><input class="in" id="eCii" data-cii autocomplete="off" maxlength="60" value="${esc(l.cii || '')}"${trava}></div></div>` +
    `<div class="grid2"><div class="fld"><label for="eCarga">Carga</label><input class="in" id="eCarga" inputmode="decimal" value="${l.carga != null ? esc(String(l.carga).replace('.', ',')) : ''}"></div>` +
    `<div class="fld"><label for="eUnid">Unidade</label><select class="in" id="eUnid">${['KG', 'LT'].map(u => `<option${(l.unidade || 'KG') === u ? ' selected' : ''}>${u}</option>`).join('')}</select></div></div>` +
    `<div class="fld"><label for="eVal">Validade da carga (mês e ano)</label><input class="in" id="eVal" type="month" value="${vm}"${trava}>${trava ? '<p class="note">Validade e CII mudam ao registrar a troca.</p>' : l.numero ? '<p class="note">Validade e CII: só para corrigir erro de digitação. Se o extintor é outro, registre a troca.</p>' : ''}</div>` +
    (ehGestor() && S.b124 ? `<div class="fld"><label for="ePiso">Pintura no piso</label><select class="in" id="ePiso">${[['', 'Não informado'], ['true', 'Exigida neste local'], ['false', 'Não exigida neste local']].map(([k, x]) => `<option value="${k}"${String(l.piso == null ? '' : l.piso) === k ? ' selected' : ''}>${x}</option>`).join('')}</select><p class="note">${NORMA_PISO}</p></div>` : '') +
    (l.numero && ehGestor() ? `<label class="ck" style="margin-bottom:16px"><input type="checkbox" id="eAtivo"${l.ativo !== false ? ' checked' : ''}>LE ativo (desmarque se o local deixou de existir)</label>` : '');
}
function lerFormLe() {
  const carga = $('eCarga').value.trim().replace(',', '.');
  if (carga && !/^\d+(\.\d+)?$/.test(carga)) { toast('Carga inválida. Use só números, ex.: 6 ou 2,5.'); return null; }
  return Object.assign($('ePiso') ? {piso: {true: true, false: false}[$('ePiso').value] ?? ''} : {}, {
    grupo: $('eGrupo').value || '', area: $('eArea').value.trim().replace(/\s+/g, ' ').toUpperCase(),
    localizacao: $('eLoc').value.trim().replace(/\s+/g, ' '), tipo: $('eTipo').value, cii: chaveCii($('eCii').value),
    carga: carga ? Number(carga) : '', unidade: $('eUnid').value, validade: $('eVal').value ? ultimoDia($('eVal').value) : '',
  });
}
function confirmarDesativar(n) {
  // pede um segundo toque no botão em vez de janela de confirmação do navegador
  if (S.confDesativar === n) { S.confDesativar = null; return true; }
  S.confDesativar = n; toast('Toque em Salvar de novo para confirmar a desativação do LE ' + n + '.', 4000);
  return false;
}
const lerAtivo = () => $('eAtivo') ? $('eAtivo').checked : undefined;
function editarLe(n) {
  const l = S.les.get(n);
  sheet(cab('Editar dados', 'LE ' + n) + formLe(l) +
    `<button class="pri" type="button" data-act="salvarLe" data-n="${n}">Salvar alterações</button>`);
}
// grava no aparelho e põe na fila; campo vazio apaga
async function gravarLe(n, mud) {
  const novo = Object.assign({}, S.les.get(n)); for (const [k, v] of Object.entries(mud)) novo[k] = v === '' ? null : v;
  S.les.set(n, novo); invalidar(); await DB.put('les', novo);
  await enfileirar('le', Object.assign({numero: n}, mud));
  return novo;
}
async function salvarLe(n, btn) {
  const l = S.les.get(n); const f = lerFormLe(); if (!f) return;
  const mud = {};
  if (!podeCarga()) { delete f.validade; delete f.cii; }
  if (f.validade && mesValidade(f.validade) === mesValidade(l.validade)) delete f.validade; // o cadastro guarda mês e ano
  for (const [k, v] of Object.entries(f)) {
    const atual = l[k] == null ? '' : String(l[k]);
    if (atual !== String(v)) mud[k] = v;
  }
  const rep = lesComCii(mud.cii, n); if (rep.length && !await tirarCii(mud.cii, rep, $('eCii'))) return;
  const at = lerAtivo();
  if (at !== undefined && at !== (l.ativo !== false)) {
    if (!at && !confirmarDesativar(n)) return;
    mud.ativo = at;
  }
  if (!Object.keys(mud).length) { fecharSheet(); return; }
  ocupado(btn, true, 'Salvando…');
  const novo = await gravarLe(n, mud);
  if (mud.validade || mud.cii) S.conf.set(n, chaveConf(n)); // acabou de conferir
  fecharSheet(); render();
  if (novo.ativo !== false) voltarLe(n);
  toast((mud.ativo === false ? 'LE ' + n + ' desativado. ' : mud.ativo === true ? 'LE ' + n + ' reativado. ' : 'Alteração salva. ') + (S.online ? 'Enviando…' : 'Será enviada quando o sinal voltar.'));
  sincronizar();
}
function novoLe() {
  if (!S.online) { toast('Criar LE precisa de sinal, para garantir o número na sequência.'); return; }
  sheet(cab('Cadastro', 'Novo LE') + formLe({unidade: 'KG'}) +
    `<button class="pri" type="button" data-act="criarLe">Criar LE</button>`);
}
async function criarLe(btn) {
  const f = lerFormLe(); if (!f) return;
  if (!f.area || !f.localizacao) { toast('Preencha área e localização.'); return; }
  const rep = lesComCii(f.cii, 0); if (rep.length && !await tirarCii(f.cii, rep, $('eCii'))) return;
  ocupado(btn, true, 'Criando…');
  try {
    if (rep.length) await sincronizar(); // o servidor precisa saber antes que o CII saiu do outro LE
    const r = await rpc('criar_le', {p_token: S.token, p: f});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    S.les.set(r.le.numero, r.le); invalidar(); await DB.put('les', r.le);
    fecharSheet(); render(); leCriado(r.le.numero);
  } catch (e) {
    ocupado(btn, false);
    toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo quando a conexão voltar.' : msgErro(e.message));
  }
}
/* cartão de parede do LE novo: o PDF é montado aqui no aparelho, na hora, e não fica guardado em lugar nenhum */
function leCriado(n) {
  sheet(cab('Cadastro', 'LE ' + n + ' criado') + '<p class="note" style="margin-top:-6px">O cartão de parede sai em PDF, folha A4. Imprima em tamanho real (100%).</p>' +
    `<button class="pri" type="button" data-act="cartaoLe" data-n="${n}">Baixar cartão em PDF</button><button class="sec" type="button" data-le="${n}" style="width:100%;margin-top:8px">Abrir ficha</button>`);
}
async function baixarCartao(n, btn) {
  if (!S.online) { toast('Baixar o cartão precisa de sinal.'); return; }
  ocupado(btn, true, 'Gerando…');
  try {
    const [r, m] = await Promise.all([rpc('cartao_le', {p_token: S.token, p_le: n}), import('./cartoes.js?v=' + VERSAO).catch(() => { throw new ErroRede(); })]);
    if (!r.ok) { toast(r.erro); return; }
    const url = new URL('area/', location.href).href + '?le=' + n + '#' + r.codigo;
    const pdf = await m.pdfCartoes([{le: n, url}], {qr: qrMatriz, titulo: 'Cartão do LE ' + n, cabecalho: () => 'LE ' + n + '. Imprimir em tamanho real (100%), sem ajustar à página.'});
    const a = document.createElement('a'); a.href = URL.createObjectURL(pdf); a.download = 'cartao-LE-' + n + '.pdf'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast('Cartão do LE ' + n + ' baixado.');
  } catch (e) { toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo quando a conexão voltar.' : /Could not find the function|schema cache/i.test(e.message) ? 'O banco ainda não tem a atualização dos cartões (1.18).' : msgErro(e.message)); }
  finally { ocupado(btn, false); }
}
const valorAnt = (a, k) => (a.campo === 'piso' ? {true: 'exigida', false: 'não exigida'}[a[k]] || 'não informado' : a[k] ?? 'vazio');
async function historico(n) {
  if (!S.online) { toast('O histórico completo precisa de sinal.'); return; }
  const d = sheet(cab('Histórico', 'LE ' + n) + '<p class="note">Carregando…</p>');
  try {
    const [r, lc] = await Promise.all([rpc('historico_le', {p_token: S.token, p_numero: n}), S.aud ? rpc('locais_le', {p_token: S.token, p_numero: n}).catch(() => null) : null]);
    if (!d.isConnected) return;
    const local = new Map(((lc && lc.itens) || []).map(g => [g.em, g])); // só o Admin recebe
    const nomeSt = {ok: 'Conforme', nc: 'Não conforme', ag: 'Aguardando inspeção'};
    d.firstChild.innerHTML = cab('Histórico', 'LE ' + n) +
      `<div class="rec"><b>Reincidência (12 meses)</b><br>${textoReinc(n)}</div>` +
      `<h3 style="font-size:18px;margin-bottom:6px">Inspeções</h3><ul class="tl">${(r.inspecoes || []).map(i => `<li${local.size ? ' class="gp"' : ''}><b>${nomeSt[i.status]}</b>${i.tipos && i.tipos.length ? ' · ' + esc(nomesNc(i.tipos, S.les.get(+n))) : ''}${i.motivo ? ' · ' + esc(i.motivo) : ''}${i.obs ? '<br>' + esc(i.obs) : ''}<small>${fDataHora(i.feito_em)} · ${esc(nomeDe(i.inspetor))}${atraso(i)}</small>${localInsp(local.get(i.feito_em))}</li>`).join('') || '<li>Nenhuma inspeção registrada.</li>'}</ul>` +
      (r.trocas ? `<h3 style="font-size:18px;margin-bottom:6px">Trocas de extintor</h3><ul class="tl">${r.trocas.map(t => `<li><b>${MOT_TROCA[t.motivo] || 'Troca'}</b>${t.solicitante ? ' · ' + QUEM_TROCA[t.solicitante] + (t.sigla ? ' (' + esc(t.sigla) + ')' : '') : ''}<br>CII ${esc((t.antes && t.antes.cii) || 'não informado')} → ${esc(t.cii)} · ${esc(t.tipo || '')} ${esc(fCarga(t))} · validade ${fValidade(t.validade)}${t.obs ? '<br>' + esc(t.obs) : ''}<small>${fDataHora(t.feito_em)} · ${esc(nomeDe(t.inspetor))}${atraso(t)}</small></li>`).join('') || '<li>Nenhuma troca registrada.</li>'}</ul>` : '') +
      histRelatos(r.relatos) +
      `<h3 style="font-size:18px;margin-bottom:6px">Alterações de cadastro</h3><ul class="tl">${(r.alteracoes || []).map(a => `<li><b>${esc(a.campo === 'piso' ? 'pintura no piso' : a.campo)}</b>: ${esc(valorAnt(a, 'antes'))} → ${esc(valorAnt(a, 'depois'))}<small>${fDataHora(a.em)} · ${esc(nomeDe(a.por))}</small></li>`).join('') || '<li>Nenhuma alteração registrada.</li>'}</ul>`;
  } catch (e) {
    if (d.isConnected) d.firstChild.innerHTML = cab('Histórico', 'LE ' + n) + `<p class="err">${e instanceof ErroRede ? 'Sem sinal.' : esc(msgErro(e.message))}</p>`;
  }
}

/* ------------------------------------------------------------------ fila (detalhes) */
// registro recusado e descartado pelo Admin: a tela volta ao que está no servidor
async function descartarDaFila(k) {
  const f = S.fila.find(x => x.chave === k); if (!f) return abrirFila();
  if (S.sincronizando) { toast('Sincronizando. Descarte assim que terminar.'); return; } // senão o fim desta sincronização desfaz o descarte
  await DB.del('fila', k); S.fila = S.fila.filter(x => x !== f); S.relx = null;
  const iid = f.tipo === 'insp' ? f.dados.id : f.tipo === 'troca' ? f.dados.id + '-i' : null;
  if (iid) { S.insp.delete(iid); await DB.del('insp', iid); }
  if (f.tipo === 'recolh') S.recolh.delete(f.dados.id);
  if (f.tipo === 'irreg') S.irreg.delete(f.dados.id);
  S.ultimaSync = null; await kv.set('ultimaSync', null); // a próxima sincronização baixa tudo de novo
  invalidar(); invalidarHid(); render(); pillSync(); abrirFila(); sincronizar();
}
function abrirFila() {
  const nomes = {insp: 'Inspeção', foto: 'Foto', le: 'Edição de LE', recolh: 'Recolhimento de mangueiras', irreg: 'Irregularidade', irreg_ok: 'Irregularidade resolvida', hid: 'Edição de hidrante', troca: 'Troca de extintor', relato_ok: 'Relato da área'};
  const L = S.fila;
  sheet(cab('Sincronização', S.online ? 'Online' : semTx()) +
    `<p>${L.length ? `${L.length} registro${L.length > 1 ? 's' : ''} aguardando envio.` : 'Tudo enviado ao banco.'}</p>` +
    `<p class="note">Última atualização da base: ${S.ultimaSync ? fDataHora(S.ultimaSync) : 'ainda não'} · versão ${VERSAO}</p>` +
    (S.ultimoErro ? `<div class="warnbox">Último erro do servidor: ${esc(S.ultimoErro)}</div>` : '') +
    (L.length ? `<ul class="tl">${L.map(f => `<li><b>${nomes[f.tipo] || f.tipo}</b>${f.dados.le ? ' · LE ' + f.dados.le : f.dados.numero ? ' · LE ' + f.dados.numero : (f.dados.hidrante || f.dados.codigo) ? ' · ' + esc(f.dados.hidrante || f.dados.codigo) : ''}${f.erro ? `<br><span style="color:var(--red)">${esc(f.erro === 'SESSAO_INVALIDA' ? 'Aguardando ' + f.email + ' entrar de novo neste tablet' : msgErro(f.erro))}</span>` : ''}<small>${fDataHora(f.criado)} · ${esc(f.email)}</small>${f.erro && isAdmin() ? `<button class="link" type="button" data-act="descartar" data-chave="${f.chave}">Descartar este registro</button>` : ''}</li>`).join('')}</ul>` : '') +
    `<button class="pri" type="button" data-act="syncAgora"${S.sincronizando ? ' disabled' : ''}>Sincronizar agora</button>`);
}

/* ------------------------------------------------------------------ painel */
const nf = n => Number(n || 0).toLocaleString('pt-BR');
const cap = t => t.charAt(0).toUpperCase() + t.slice(1);
// percentual que só chega a 100% quando está tudo feito
const pctTxt = (f, t) => (f > 0 && t && f / t < .005 ? '<1' : pctInt(f, t)) + '%';
const pctInt = (f, t) => { if (!t) return 0; const p = Math.round(f / t * 100); return p === 100 && f < t ? 99 : p; };
const kpiH = (v, rot, sub, red) => `<div><b class="kv1${red ? ' red' : ''}">${v}</b><span class="kl">${rot}</span>${sub ? `<span class="ks">${sub}</span>` : ''}</div>`;
function vPainel() {
  const vis = [['ext', 'Extintores'], S.hid.size && ['hid', 'Hidrantes'], S.b112 && ['tro', 'Trocas'], ['res', 'Resolução']].filter(Boolean);
  if (!vis.some(([k]) => k === S.pview)) S.pview = 'ext';
  const seg = vis.length > 1 ? `<div class="seg pseg" role="group" aria-label="Painel">${vis.map(([k, t]) => `<button type="button" data-pview="${k}" class="${S.pview === k ? 'on' : ''}"${S.pview === k ? ' aria-pressed="true"' : ''}>${t}</button>`).join('')}</div>` : '';
  if (!S.rem || Date.now() - S.remEm > 60000) { if (Date.now() - (S.remTent || 0) > 60000) { S.remTent = Date.now(); carregarRemessas(); } }
  if (S.pview === 'hid') return topoPainel(seg) + vPainelHid();
  if (S.pview === 'tro') return topoPainel(seg) + vPainelTro();
  return S.pview === 'res' ? vPainelRes(seg) : vPainelExt(seg);
}
/* Ano do painel: um seletor só para as quatro abas. Aparece quando há mais de um ano com registro */
const anoHoje = () => +hojeIso().slice(0, 4);
const anoPainel = () => (S.pAno && S.pAno < anoHoje() ? S.pAno : anoHoje());
function anosPainel() {
  const at = anoHoje(), s = new Set([at, anoPainel()]);
  (S.thCiclos || []).forEach(c => s.add(c.ano));
  for (const k in S.pano) if (/^(ext|tro|res)\d/.test(k)) (S.pano[k].d.anos || []).forEach(a => s.add(a));
  return [...s].filter(a => a <= at).sort((a, b) => b - a);
}
const selPainel = (id, rot, ops, v, cls) => `<select class="in pmes${cls ? ' ' + cls : ''}" id="${id}" aria-label="${rot}">${ops.map(([a, b]) => `<option value="${a}"${String(a) === String(v) ? ' selected' : ''}>${b}</option>`).join('')}</select>`;
function topoPainel(seg, ...sels) {
  const anos = anosPainel(), L = [anos.length > 1 && selPainel('pAno', 'Ano', anos.map(a => [a, a]), anoPainel(), 'ano'), ...sels].filter(Boolean);
  return `<div class="ptop">${seg}${L.length ? `<div class="psel">${L.join('')}</div>` : ''}</div>`;
}
const semPainel = (k, fn, o) => `<div class="empty">${S.panoSem[fn] ? 'Aparece depois da atualização do banco.' : S.panoErr[k] ? `Não foi possível carregar ${o} agora.` : navigator.onLine ? `Carregando ${o}…` : `Sem sinal. ${cap(o)} aparece quando a conexão voltar.`}</div>`;

// bloco do painel: no computador fica aberto; no celular mostra o título com o número principal e abre ao toque
const estreito = () => matchMedia('(max-width:860px)').matches;
const bloco = (k, tit, res, corpo, extra) => estreito()
  ? `<details class="pg" data-pg="${k}"${S.pgAb.has(k) ? ' open' : ''}><summary><h2 class="pgh">${tit}</h2><span class="pr">${res || ''}</span></summary><div class="pgc">${extra || ''}${corpo}</div></details>`
  : `<div class="pgh-r"><h2 class="pgh">${tit}</h2>${extra || ''}</div>${corpo}`;
document.addEventListener('toggle', e => { const k = e.target.dataset && e.target.dataset.pg; if (k) S.pgAb[e.target.open ? 'add' : 'delete'](k); }, true);

/* ---- peças dos gráficos (sem biblioteca: HTML + SVG, cores do tema) */
const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const diaSP = d => new Date(d).toLocaleDateString('en-CA', {timeZone: TZ});
const umAno = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10); };
const difDias = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5);
const mesMais = (ym, k) => { const [y, m] = ym.split('-').map(Number); return mesDe(new Date(y, m - 1 + k, 1)); };
const plural = (n, s, p) => nf(n) + ' ' + (n === 1 ? s : p);
const txtDias = d => d > 0 ? `faltam ${plural(d, 'dia', 'dias')}` : d === 0 ? 'vence hoje' : `vencido há ${plural(-d, 'dia', 'dias')}`;
const btPng = t => `<button type="button" class="png" data-act="png" title="Baixar em PNG" aria-label="Baixar em PNG: ${t}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7.5 10.8L12 15.3l4.5-4.5M5 19.5h14"/></svg></button>`;
const secao = (tit, corpo, sub, cls = '') => { const g = /class="(vcols|lc|pls|pilha|tt|gbs|cmp)\b/.test(corpo); return `<section class="${cls}${g ? ' gr' : ''}"><h3>${tit}</h3>${g ? btPng(tit) : ''}${sub ? `<p class="psub">${sub}</p>` : ''}${corpo}</section>`; };
const segAnos = (anos, atual, attr) => anos.length > 1 ? `<div class="seg anos" role="group" aria-label="Ano">${anos.map(a => `<button type="button" ${attr}="${a}" class="${a === atual ? 'on' : ''}"${a === atual ? ' aria-pressed="true"' : ''}>${a}</button>`).join('')}</div>` : '';
// colunas verticais: valor em cima, dica ao passar o mouse ou tocar
function gCols(itens, m12) {
  const mx = Math.max(1, ...itens.map(x => x.v || 0));
  return `<div class="vcols${m12 ? ' m12' : ''}">${itens.map(x => `<div class="vc${x.c ? ' ' + x.c : ''}"${x.tip ? ` data-tip="${esc(x.tip)}"` : ''}><b>${x.v ? (x.l || nf(x.v)) : ''}</b><i style="height:${(x.v || 0) / mx * 78}%"></i></div>`).join('')}</div>` +
    `<div class="vax${m12 ? ' m12' : ''}" aria-hidden="true">${itens.map(x => `<span>${x.r}</span>`).join('')}</div>`;
}
// colunas em par por mês: a = ano escolhido (cor do tema), b = ano comparado (cinza)
function gPares(a, b, nA, nB, un) {
  const mx = Math.max(1, ...a, ...b);
  return `<div class="lleg par"><span><i class="s-a"></i>${nA}</span><span><i class="s-b"></i>${nB}</span></div><div class="vcols m12">${MESES.map((r, i) => `<div class="vc par" data-tip="${r}: ${nf(a[i])} em ${nA}, ${nf(b[i])} em ${nB} (${un})"><i class="s-a" style="height:${a[i] / mx * 90}%"></i><i class="s-b" style="height:${b[i] / mx * 90}%"></i></div>`).join('')}</div>` +
    `<div class="vax m12" aria-hidden="true">${MESES.map(r => `<span>${r}</span>`).join('')}</div>`;
}
// lista ordenada com barra fina: [rótulo, valor exibido, largura %, dica]
const gLista = (itens, vazio) => itens.length ? itens.map(([r, v, w, tip]) => `<div class="tt"${tip ? ` title="${esc(tip)}"` : ''}><span>${esc(r)}</span><b>${v}</b><span class="tr">${w > 0 ? `<i style="width:${Math.min(100, w)}%"></i>` : ''}</span></div>`).join('') : `<p class="note">${vazio}</p>`;
// barra empilhada de situação: partes [rótulo, quantidade, classe de cor]; legenda com quantidade e %
function gPilha(partes, rot) {
  const t = partes.reduce((a, p) => a + p[1], 0);
  return `<div class="pilha" role="img" aria-label="${esc(rot)}">${t ? partes.filter(p => p[1]).map(([r, v, c]) => `<i class="${c}" style="flex:${v}" data-tip="${esc(r)}: ${nf(v)} (${pctInt(v, t)}%)"></i>`).join('') : '<i class="s-pe" style="flex:1"></i>'}</div>` +
    `<div class="pleg">${partes.map(([r, v, c]) => `<span><i class="${c}"></i>${esc(r)}</span><b>${nf(v)}</b><small>${pctTxt(v, t)}</small>`).join('')}</div>`;
}
// várias barras empilhadas (uma por linha) com uma legenda só
function gPilhas(linhas, legenda, escala) {
  const mx = Math.max(1, ...linhas.map(l => l[2]));
  return `<div class="pls">${linhas.map(([r, partes, tot]) => `<span title="${esc(r)}">${esc(r)}</span><b>${nf(tot)}</b><div class="pilha sm"${escala ? ` style="width:${(tot / mx * 100).toFixed(1)}%"` : ''}>${tot ? partes.filter(p => p[1]).map(([n, v, c]) => `<i class="${c}" style="flex:${v}" data-tip="${esc(r)} · ${esc(n)}: ${nf(v)}"></i>`).join('') : ''}</div>`).join('')}</div>` +
    `<div class="lleg">${legenda.map(([n, c]) => `<span><i class="${c}"></i>${esc(n)}</span>`).join('')}</div>`;
}
// linhas acumuladas por dia: a = mês atual (cor do tema), b = mês anterior (cinza), meta tracejada.
// O SVG não tem texto (não deforma); rótulos e dica são HTML.
function gLinhas(id, o) {
  const max = Math.max(1, o.meta || 0, ...o.series.map(s => Math.max(0, ...s.v.slice(1, s.ate + 1))));
  const X = d => (d - 1) / Math.max(1, o.n - 1) * 100, Y = v => 100 - v / max * 100;
  S.lc[id] = Object.assign({max}, o);
  const ax = [1, 8, 15, 22, 29].filter(d => d <= o.n && (!o.hoje || Math.abs(d - o.hoje) >= 3)).map(d => `<span style="left:${X(d).toFixed(2)}%">${d}</span>`).join('') + (o.hoje ? `<span style="left:${X(o.hoje).toFixed(2)}%">hoje</span>` : '');
  return `<div class="lleg">${o.series.map(s => `<span><i class="${s.c}"></i>${esc(s.nome)}</span>`).join('')}${o.meta ? '<span><i class="s-meta"></i>Meta</span>' : ''}</div>` +
    `<div class="lc" data-lc="${id}" role="img" aria-label="${esc(o.rot)}"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">` +
    o.series.slice().reverse().map(s => `<path class="${s.c}" d="${s.v.slice(1, s.ate + 1).map((v, k) => `${k ? 'L' : 'M'}${X(k + 1).toFixed(2)} ${Y(v).toFixed(2)}`).join('')}"/>`).join('') + `</svg>` +
    (o.meta ? `<i class="lmeta" style="top:${Y(o.meta).toFixed(2)}%"></i>` : '') +
    `<i class="lx"></i>${o.series.map(s => `<i class="ld ${s.c}"></i>`).join('')}<div class="ltip"></div></div><div class="ax" aria-hidden="true">${ax}</div>`;
}
function lcMover(e) {
  const el = e.target.closest && e.target.closest('.lc');
  if (S.lcOn && S.lcOn !== el) { S.lcOn.classList.remove('on'); S.lcOn = null; }
  const c = el && S.lc[el.dataset.lc];
  if (!c) return;
  const r = el.getBoundingClientRect();
  const d = Math.min(c.n, Math.max(1, Math.round((e.clientX - r.left) / r.width * (c.n - 1)) + 1)), x = (d - 1) / Math.max(1, c.n - 1) * 100;
  el.querySelector('.lx').style.left = x + '%';
  el.querySelectorAll('.ld').forEach((p, k) => { const s = c.series[k]; p.hidden = d > s.ate; p.style.left = x + '%'; p.style.top = (100 - s.v[Math.min(d, s.ate)] / c.max * 100) + '%'; });
  const t = el.querySelector('.ltip');
  t.innerHTML = `<b>Dia ${d}</b>` + c.series.map(s => d <= s.ate ? `<span><i class="${s.c}"></i>${esc(s.nome)}<em>${nf(s.v[d])}</em></span>` : '').join('') + (c.meta ? `<span><i class="s-meta"></i>Meta<em>${nf(c.meta)}</em></span>` : '');
  t.style.left = x + '%'; t.classList.toggle('esq', x > 55);
  el.classList.add('on'); S.lcOn = el;
}
document.addEventListener('pointermove', lcMover);
document.addEventListener('pointerdown', lcMover);

/* ---- dados do banco para o painel (atualização 1.9): evolução no ano e ciclos anteriores do TH.
   Sem a atualização ou sem sinal, o painel usa só o que já está no aparelho. */
const carregarPainelAno = (tipo, ano) => carregarPainel(tipo + (ano || 'c'), tipo === 'ext' ? 'painel_ext_ano' : 'painel_hid_ano', {p_ano: ano || null});
const SEM_FN = /Could not find the function|schema cache|PGRST202|does not exist/i;
async function carregarPainel(k, fn, args) {
  if (S.panoSem[fn] || S.panoCarr[k] || !S.token || Date.now() - (S.panoErr[k] || 0) < 60e3) return;
  if (S.pano[k] && Date.now() - S.pano[k].em < 10 * 60e3) return;
  S.panoCarr[k] = true;
  try {
    if (!S.pano[k]) { const g = await kv.get('pano:' + k).catch(() => null); if (g) S.pano[k] = g; }
    if (!navigator.onLine) { S.panoErr[k] = Date.now(); if (S.pano[k]) render(); return; }
    const p = Object.assign({p_token: S.token}, args), novo = /^(tratativas|painel_resolucao)$/.test(fn) && Date.now() - S.enviouEm < 125e3; // o banco guarda a conta por 2 minutos: quem acabou de enviar pede uma nova
    const d = await rpc(fn, novo ? Object.assign({p_novo: true}, p) : p).catch(e => { if (novo && SEM_FN.test(e.message)) return rpc(fn, p); throw e; });
    S.pano[k] = {em: Date.now(), d};
    kv.set('pano:' + k, S.pano[k]).catch(() => {});
    if (d.ciclos) { S.thCiclos = d.ciclos; kv.set('thCiclos', d.ciclos).catch(() => {}); }
    if (S.user && (S.view === 'painel' || S.view === 'hid')) render();
    else if (S.user && k === 'trat' && (emTrat() || S.view === 'res')) { const q = $('q'); if (q && document.activeElement === q) renderBusca(q); else render(); }
    pintarCmp();
  } catch (e) {
    S.panoErr[k] = Date.now();
    if (SEM_FN.test(e.message)) S.panoSem[fn] = true;
    if (S.user && S.view === 'painel' && !S.pano[k]) { render(); pintarCmp(); } // troca o "Carregando" pelo aviso; tenta de novo depois de 1 minuto
  } finally { S.panoCarr[k] = false; }
}
const panoD = k => S.pano[k] && S.pano[k].d;

/* ---- teste hidrostático: as mangueiras valem 1 ano a partir do teste.
   Datas de um ciclo: ano atual vem do aparelho; anos anteriores, do banco. */
function thCiclo(ano) {
  if (ano === +cicloHid().slice(0, 4)) {
    let ini = null, fim = null;
    for (const x of S.recolh.values()) {
      if (String(x.ciclo || '').slice(0, 4) !== String(ano) || !(x.rec_15 + x.rec_25)) continue;
      if (!ini || x.feito_em < ini) ini = x.feito_em;
      if (!fim || x.feito_em > fim) fim = x.feito_em;
    }
    if (ini) return {ano, inicio: diaSP(ini), fim: diaSP(fim)};
  }
  const c = (S.thCiclos || []).find(x => x.ano === ano);
  return c ? {ano, inicio: diaSP(c.inicio), fim: diaSP(c.fim)} : null;
}
// Vencimento que importa agora: enquanto houver hidrante pendente no ciclo atual, vale o 1º teste
// do ciclo anterior (as mangueiras mais antigas vencem primeiro); depois, o 1º teste do ciclo atual.
function thVenc(ano) {
  const atual = +cicloHid().slice(0, 4);
  let c = thCiclo(ano || atual);
  if (!ano || ano === atual) {
    const ant = (S.thCiclos || []).filter(x => x.ano < atual).pop();
    if (ant && (!c || hidsAtivos().some(h => hidStatus(h) === 'pe'))) c = thCiclo(ant.ano);
  }
  if (!c) return null;
  const venc = umAno(c.inicio);
  return Object.assign({venc, dias: difDias(hojeIso(), venc)}, c);
}

/* ---- painel dos hidrantes (por ciclo do TH) */
const sitRec = x => !x.remessa_id ? 'envio' : (remPorId(x.remessa_id) || {}).situacao || (x.envio && x.envio.sit) || x.sit || 'envio';
function vPainelHid() {
  const atual = +cicloHid().slice(0, 4);
  carregarPainelAno('hid', null);
  const ano = anoPainel(), eAtual = ano === atual, anos = [...new Set([atual, ano, ...(S.thCiclos || []).map(c => c.ano)])].sort((a, b) => b - a);
  if (!eAtual) carregarPainelAno('hid', ano);
  let rows, irregs;
  if (eAtual) {
    rows = [...S.recolh.values()].filter(x => String(x.ciclo || '').slice(0, 4) === String(ano));
    irregs = [...S.irreg.values()].filter(i => !i.resolvida);
  } else {
    const d = panoD('hid' + ano);
    if (!d) return semPainel('hid' + ano, 'painel_hid_ano', 'o ano de ' + ano);
    rows = d.recolh; irregs = d.irreg;
  }
  const hs = hidsAtivos(), comM = hs.filter(x => x.mangueiras > 0);
  const porHid = new Set(rows.map(x => x.hidrante));
  const feito = h => eAtual ? hidStatus(h) === 'ok' : porHid.has(h.codigo);
  const feitos = comM.filter(feito).length, pend = comM.length - feitos;
  const efetivo = comM.reduce((a, h) => a + h.mangueiras, 0);
  const sit = {envio: 0, retorno: 0, baixa: 0, ok: 0}, recM = new Array(12).fill(0), envM = new Array(12).fill(0);
  const efA = {}, envA = {}, repA = {}, repDet = {}, byG = {}, pendA = {}, rems = new Map();
  const mat = Object.fromEntries(MAT_HID.map(([k]) => [k, 0]));
  let repM = 0;
  const area = c => (S.hid.get(c) || {}).area || 'Área não informada';
  comM.forEach(h => {
    const a = h.area || 'Área não informada', g = h.grupo || 'Sem grupo';
    efA[a] = (efA[a] || 0) + h.mangueiras;
    byG[g] = byG[g] || [0, 0]; byG[g][1]++;
    if (feito(h)) byG[g][0]++; else pendA[a] = (pendA[a] || 0) + 1;
  });
  for (const x of rows) {
    const q = x.rec_15 + x.rec_25, a = area(x.hidrante), s = sitRec(x);
    const mi = new Date(x.feito_em).getMonth();
    if (q) { sit[s] = (sit[s] || 0) + q; recM[mi] += q; }
    if (q && x.remessa_id && s !== 'envio') {
      envA[a] = (envA[a] || 0) + q;
      const r = remPorId(x.remessa_id);
      if (r) { const e = rems.get(r.id) || {r, q: 0}; e.q += q; rems.set(r.id, e); }
    }
    const rp = (x.rep_15 || 0) + (x.rep_25 || 0);
    repM += rp;
    let tot = rp;
    MAT_HID.forEach(([k]) => { mat[k] += x[k] || 0; tot += x[k] || 0; });
    if (tot) { repA[a] = (repA[a] || 0) + tot; repDet[a] = repDet[a] || {m: 0}; repDet[a].m += rp; MAT_HID.forEach(([k]) => { repDet[a][k] = (repDet[a][k] || 0) + (x[k] || 0); }); }
  }
  const enviadas = sit.retorno + sit.baixa + sit.ok, retornadas = sit.baixa + sit.ok;
  let reprov = 0;
  for (const {r, q} of rems.values()) {
    if (+String(r.data).slice(0, 4) === ano) envM[+String(r.data).slice(5, 7) - 1] += q;
    if (r.situacao === 'baixa' || r.situacao === 'ok') reprov += r.qtd_reprovadas || 0;
  }
  const th = eAtual ? thVenc() : (c => c && Object.assign({venc: umAno(c.inicio), dias: difDias(hojeIso(), umAno(c.inicio))}, c))(thCiclo(ano));
  S.sub = `TH ${ano} · ` + (eAtual ? (pend ? plural(pend, 'pendente', 'pendentes') : 'todos recolhidos') : plural(feitos, 'hidrante recolhido', 'hidrantes recolhidos'));
  let h = `<section class="kband"><div><div class="kh"><b>${pctInt(feitos, comM.length)}%</b><span>dos hidrantes recolhidos</span></div><div class="prog"><i style="width:${comM.length ? feitos / comM.length * 100 : 0}%"></i></div><span class="note">${nf(feitos)} de ${nf(comM.length)}${pend && eAtual ? ' · ' + plural(pend, 'pendente', 'pendentes') : ''}</span></div>` +
    kpiH(th ? nf(Math.abs(th.dias)) : '–', th ? (th.dias >= 0 ? 'Dias até o vencimento do TH' : 'Dias de TH vencido') : 'Dias até o vencimento do TH', th ? `vence em ${fDia(th.venc)}` : 'sem recolhimento ainda', th && th.dias < 60) +
    kpiH(nf(enviadas), 'Mangueiras enviadas', efetivo ? `${pctInt(enviadas, efetivo)}% do efetivo de ${nf(efetivo)}` : '') +
    kpiH(retornadas && S.rem ? pctInt(reprov, retornadas) + '%' : '–', 'Taxa de reprovação', !S.rem ? 'carregando as remessas' : retornadas ? `${plural(reprov, 'reprovada', 'reprovadas')} de ${nf(retornadas)} retornadas` : 'nenhuma retornada ainda') + `</section>`;
  h += vCicloTh(th, eAtual);
  const gE = Object.entries(byG).sort();
  const sGrupo = secao('Andamento por grupo', `<div class="gbs">${gE.map(([g, [f, t]]) => `<span>${esc(g)}</span><div><span class="tr"><i style="width:${t ? f / t * 100 : 0}%"></i></span><small>${nf(f)} de ${nf(t)}</small></div><b>${pctInt(f, t)}%</b>`).join('')}</div>`);
  const sSit = secao('Situação das mangueiras', gPilha([['Pendente envio', sit.envio, 's-nc'], ['Pendente retorno', sit.retorno, 's-ag'], ['Pendente baixa', sit.baixa, 's-ag2'], ['Fluxo concluído', sit.ok, 's-ok']], 'Situação das mangueiras recolhidas'), `${nf(sit.envio + sit.retorno + sit.baixa + sit.ok)} mangueiras recolhidas em ${ano}`);
  const cols = (arr, un) => gCols(arr.map((q, i) => ({r: MESES[i], v: q, tip: `${MESES[i]}/${ano}: ${plural(q, un[0], un[1])}`})), true);
  const sRec = secao('Mangueiras recolhidas por mês', cols(recM, ['mangueira', 'mangueiras']));
  const sEnv = secao('Mangueiras enviadas por mês', S.rem ? cols(envM, ['mangueira', 'mangueiras']) : '<p class="note">Aparece quando as remessas carregarem.</p>', S.rem ? 'Pela data da NF de saída' : '');
  const cob = Object.keys(efA).map(a => [a, envA[a] || 0, efA[a]]).sort((x, y) => (y[2] - y[1]) - (x[2] - x[1]) || y[2] - x[2]);
  const cobV = S.hcobTodas ? cob : cob.slice(0, 10);
  const sCob = secao('Cobertura por área', gLista(cobV.map(([a, e, t]) => [a, `${nf(e)} de ${nf(t)}`, t ? e / t * 100 : 0, `${a}: ${nf(e)} enviadas de ${nf(t)} no cadastro`]), 'Sem hidrantes com mangueira.') +
    (cob.length > 10 ? `<button type="button" class="link mais-p" data-act="hcob">${S.hcobTodas ? 'Mostrar só as 10 primeiras' : `Mostrar todas as ${cob.length}`}</button>` : ''), 'Mangueiras enviadas de cada área em relação ao cadastro · mais faltando primeiro');
  const rE = Object.entries(repA).sort((a, b) => b[1] - a[1]).slice(0, 8), mR = Math.max(1, ...rE.map(e => e[1]));
  const sRepA = secao('Reposições por área', gLista(rE.map(([a, q]) => [a, nf(q), q / mR * 100, [repDet[a].m ? plural(repDet[a].m, 'mangueira', 'mangueiras') : ''].concat(MAT_HID.map(([k, , s, p]) => repDet[a][k] ? plural(repDet[a][k], s, p) : '')).filter(Boolean).join(' · ')]), 'Nenhuma reposição.'), 'Itens repostos (mangueiras e material)');
  const itens = [['Mangueiras', repM]].concat(MAT_HID.map(([k, t]) => [t, mat[k]])), mI = Math.max(1, ...itens.map(x => x[1]));
  const sMat = secao(`Material reposto em ${ano}`, gLista(itens.map(([t, q]) => [t, nf(q), q / mI * 100]), ''));
  const byT = {}; irregs.forEach(i => (i.tipos || []).forEach(t => { byT[t] = (byT[t] || 0) + 1; }));
  const relH = eAtual ? relAbertos().filter(x => x.hidrante) : [];
  relH.forEach(x => x.problemas.forEach(p => { const t = tipoRelHid(p); byT[t] = (byT[t] || 0) + 1; }));
  const tE = Object.entries(byT).sort((a, b) => b[1] - a[1]), mT = Math.max(1, ...tE.map(e => e[1]));
  const sTipo = secao(eAtual ? 'Irregularidades abertas por tipo' : `Irregularidades registradas em ${ano}`, gLista(tE.map(([k, q]) => [k, nf(q), q / mT * 100, k]), eAtual ? 'Nenhuma aberta.' : 'Nenhuma registrada.'), relH.length ? `Inclui ${plural(relH.length, 'relato das áreas', 'relatos das áreas')}` : '');
  const rp = [...rems.values()].filter(e => e.r.qtd_reprovadas > 0).sort((a, b) => (a.r.data < b.r.data ? 1 : -1));
  const sRep = secao('Reprovadas por remessa', rp.length ? rp.map(({r, q}) => `<button type="button" class="prow" data-rem="${esc(r.id)}"><span>${r.numero ? 'Remessa nº ' + r.numero : 'NF ' + esc(r.nf_aperam || '')} · ${fDia(r.data)}</span><b>${nf(r.qtd_reprovadas)} de ${nf(q)}</b></button>`).join('') : `<p class="note">${S.rem ? 'Nenhuma reprovação registrada.' : 'Aparece quando as remessas carregarem.'}</p>`);
  let sPend = '', cad = '';
  if (eAtual) {
    const aE = Object.entries(pendA).sort((a, b) => b[1] - a[1]).slice(0, 6);
    sPend = secao('Áreas com mais pendentes', aE.length ? aE.map(([a, q]) => `<button type="button" class="prow" data-irharea="${esc(a)}"><span>${esc(a)}</span><b>${nf(q)}</b></button>`).join('') : '<p class="note">Nenhuma pendência.</p>');
    const semGps = hs.filter(x => x.lat == null).length, semFoto = hs.filter(x => !x.tem_foto).length;
    cad = bloco('hcad', 'Cadastro', `${nf(semFoto)} sem foto`, `<div class="pgrid"><section><button type="button" class="prow" data-ircad="1"><span>Sem localização GPS</span><b>${nf(semGps)}</b></button><button type="button" class="prow" data-ircad="1"><span>Sem foto</span><b>${nf(semFoto)}</b></button></section></div>`);
  }
  const nIrr = irregs.length + relH.length;
  return h + bloco('hrec', 'Recolhimento', `${nf(feitos)} de ${nf(comM.length)}`, `<div class="pgrid tres">${vCompararTh(ano, rows, anos)}${sGrupo}${sSit}${sPend}</div>`) +
    bloco('hman', 'Mangueiras', plural(enviadas, 'enviada', 'enviadas'), `<div class="pgrid">${sRec}${sEnv}${sCob}${sRep}</div>`) +
    bloco('hrep', 'Reposições', plural(repM, 'mangueira', 'mangueiras'), `<div class="pgrid">${sRepA}${sMat}</div>`) +
    bloco('hirr', 'Irregularidades', eAtual ? plural(nIrr, 'aberta', 'abertas') : nf(nIrr), `<div class="pgrid">${sTipo}</div>`) + cad;
}
// comparação do ciclo escolhido com o ciclo anterior (ou com o seguinte, se o escolhido for o mais antigo)
function vCompararTh(ano, rows, anos) {
  const outro = anos.find(a => a < ano) || anos.filter(a => a > ano).pop();
  if (!outro) return '';
  const atual = +cicloHid().slice(0, 4), tit = `Comparação ${Math.min(ano, outro)} × ${Math.max(ano, outro)}`;
  let rowsB;
  if (outro === atual) rowsB = [...S.recolh.values()].filter(x => String(x.ciclo || '').slice(0, 4) === String(outro));
  else {
    carregarPainelAno('hid', outro);
    const d = panoD('hid' + outro);
    if (!d) return secao(tit, `<p class="note">${S.panoErr['hid' + outro] ? 'Não foi possível carregar ' + outro + ' agora.' : navigator.onLine ? 'Carregando ' + outro + '…' : 'Sem sinal. Aparece quando a conexão voltar.'}</p>`, '', 'pfull0');
    rowsB = d.recolh;
  }
  const conta = L => {
    const c = {hid: new Set(), rec: 0, env: 0, ret: 0, rep: 0, rems: new Set(), m: new Array(12).fill(0)};
    for (const x of L) {
      const q = x.rec_15 + x.rec_25, st = sitRec(x);
      c.rep += (x.rep_15 || 0) + (x.rep_25 || 0);
      if (!q) continue;
      c.hid.add(x.hidrante); c.rec += q; c.m[+diaSP(x.feito_em).slice(5, 7) - 1] += q;
      if (st !== 'envio') { c.env += q; c.rems.add(x.remessa_id); }
      if (st === 'baixa' || st === 'ok') c.ret += q;
    }
    c.reprov = [...c.rems].map(remPorId).filter(r => r && (r.situacao === 'baixa' || r.situacao === 'ok')).reduce((a, r) => a + (r.qtd_reprovadas || 0), 0);
    return c;
  };
  const A = conta(rows), B = conta(rowsB), tA = thCiclo(ano), tB = thCiclo(outro), dt = (t, k) => t ? fDia(t[k]) : '–', tx = c => c.ret && S.rem ? pctInt(c.reprov, c.ret) + '%' : '–';
  const linhas = [['1º recolhimento', dt(tA, 'inicio'), dt(tB, 'inicio')], ['Último recolhimento', dt(tA, 'fim'), dt(tB, 'fim')], ['Hidrantes recolhidos', nf(A.hid.size), nf(B.hid.size)], ['Mangueiras recolhidas', nf(A.rec), nf(B.rec)],
    ['Mangueiras enviadas', nf(A.env), nf(B.env)], ['Mangueiras retornadas', nf(A.ret), nf(B.ret)], ['Taxa de reprovação', tx(A), tx(B)], ['Mangueiras repostas', nf(A.rep), nf(B.rep)]];
  return secao(tit, `<div class="cmp2"><div><table class="cmp"><thead><tr><th scope="col"><span class="vh">Indicador</span></th><th scope="col">${ano}</th><th scope="col">${outro}</th></tr></thead><tbody>${linhas.map(([r, a, b]) => `<tr><th scope="row">${r}</th><td>${a}</td><td>${b}</td></tr>`).join('')}</tbody></table></div>` +
    `<div><p class="psub">Mangueiras recolhidas por mês</p>${gPares(A.m, B.m, ano, outro, 'mangueiras')}</div></div>`, Math.max(ano, outro) === atual ? `${atual} ainda em andamento` : '', 'pfull0');
}
// linha do tempo do ciclo: 1º teste → vencimento (1 ano), com os alertas de 01/05, 01/06 e 01/07 e o dia de hoje
function vCicloTh(th, eAtual) {
  if (!th) return `<section class="pfull ciclo"><h3>Ciclo do teste hidrostático</h3><p class="note">${eAtual && !S.thCiclos && !S.panoSem.painel_hid_ano ? 'Carregando as datas do último teste…' : 'Sem mangueira recolhida neste ciclo.'}</p></section>`;
  const ini = th.inicio, fim = th.venc, tot = Math.max(1, difDias(ini, fim)), hoje = hojeIso();
  const pos = d => Math.max(0, Math.min(100, difDias(ini, d) / tot * 100)).toFixed(2) + '%';
  const anoV = fim.slice(0, 4);
  const alertas = ['05', '06', '07'].map(m => `${anoV}-${m}-01`).filter(d => d > ini && d < fim);
  const dentro = hoje >= ini && hoje <= fim;
  return `<section class="pfull ciclo gr"><h3>Ciclo do teste hidrostático</h3>${btPng('Ciclo do teste hidrostático')}<p class="psub">TH ${th.ano} · 1º teste em ${fDia(ini)} · último em ${fDia(th.fim)} · ${txtDias(th.dias)}</p>` +
    `<div class="cl" role="img" aria-label="Ciclo de ${fDia(ini)} a ${fDia(fim)}"><div class="cl-t"><i style="width:${hoje >= fim ? 100 : dentro ? pos(hoje) : 0}"${th.dias < 0 ? ' class="v"' : ''}></i></div>` +
    alertas.map(d => `<span class="cl-a" style="left:${pos(d)}" data-tip="Alerta por e-mail em ${fDia(d)}"></span>`).join('') +
    (dentro ? `<span class="cl-h" style="left:${pos(hoje)}"><em>Hoje</em></span>` : '') + `</div>` +
    `<div class="cl-ax"><span>${fDia(ini)}<small>1º teste</small></span><span>${fDia(fim)}<small>vencimento</small></span></div>` +
    (alertas.length ? `<div class="lleg"><span><i class="s-ag"></i>Alertas por e-mail em ${alertas.map(fDia).join(', ')}</span></div>` : '') + `</section>`;
}

/* ---- painel dos extintores: mês escolhido (atual e anterior vêm do aparelho; os outros, do banco 1.10) */
function inspDoMes(mes) {
  if (mes >= mesMais(mesDe(Date.now()), -1)) return [...S.insp.values()].filter(i => mesDe(i.feito_em) === mes);
  const d = panoD('m' + mes);
  if (!d) { carregarPainel('m' + mes, 'painel_ext_mes', {p_mes: mes + '-01'}); return null; }
  return d.insp.map(([le, status, tipos, t]) => ({le, status, tipos: tipos || [], feito_em: new Date(t * 1000).toISOString()}));
}
// 1ª inspeção de cada LE por dia (acumulado) e não conformidades registradas no mês
function ritmo(lista, mes, n, ativos) {
  const P = new Map(), N = [];
  for (const i of lista || []) {
    if (i.status === 'ag' || !ativos.has(i.le) || mesDe(i.feito_em) !== mes) continue;
    const d = diaDe(i.feito_em), o = P.get(i.le);
    if (!o || d < o) P.set(i.le, d);
    if (i.status === 'nc') N.push(d);
  }
  const acum = dias => { const c = new Array(n + 1).fill(0); dias.forEach(d => { if (d <= n) c[d]++; }); for (let d = 1; d <= n; d++) c[d] += c[d - 1]; return c; };
  return {les: acum([...P.values()]), nc: acum(N), tem: P.size > 0};
}
// meses do ano escolhido que têm registro; o atual e o anterior estão no aparelho
function mesesPainel(ano) {
  const at = mesDe(Date.now()), d = panoD('ext' + ano), s = new Set(d ? d.meses.map(m => m.mes) : []);
  [at, mesMais(at, -1)].forEach(m => { if (+m.slice(0, 4) === ano) s.add(m); });
  return [...s].sort().reverse();
}
const mesPainel = () => { const ms = mesesPainel(anoPainel()); return ms.includes(S.pmes) ? S.pmes : ms[0]; };
/* Não conformidade por motivo em dois gráficos, baixa e alta pressão, na mesma escala (pedido do Samuel, 28/12).
   C[0] = baixa, C[1] = alta: LEs inspecionados, LEs não conformes e LEs por motivo. O mesmo LE conta uma vez em cada motivo */
const PRESSAO = [['Não conformidade em baixa pressão', 'Pó e água'], ['Não conformidade em alta pressão', 'CO²']];
const contaPressao = () => PRESSAO.map(() => ({insp: 0, nc: 0, mot: {}}));
function somaPressao(C, l, nc, tipos) {
  const alta = ehAlta(l), c = C[+alta]; c.insp++; if (!nc) return;
  c.nc++; new Set([...tipos].map(t => nomeNc(assunto(t, true), alta))).forEach(k => { c.mot[k] = (c.mot[k] || 0) + 1; });
}
function graficosPressao(C) {
  const mx = Math.max(1, ...C.flatMap(c => Object.values(c.mot)));
  return PRESSAO.map(([tit, ag], i) => {
    const {insp, nc, mot} = C[i], L = Object.entries(mot).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'));
    const zero = [...new Set(S.ncTipos.filter(t => valeNc(t, !!i)).map(t => nomeNc(assunto(t, true), !!i)))].filter(k => !mot[k]);
    return secao(tit, gLista(L.map(([k, n]) => [k, nf(n), n / mx * 100, `${k}: ${plural(n, 'LE', 'LEs')}, ${pctTxt(n, insp)} dos inspecionados`]), 'Nenhuma neste mês.') + (L.length && zero.length ? `<p class="note zero">Sem registro no mês: ${esc(zero.join(', '))}.</p>` : ''),
      `${ag}${insp ? ` · ${plural(nc, 'LE', 'LEs')}, ${pctInt(nc, insp)}% dos inspecionados${nc ? ', inclusive os corrigidos' : ''}` : ''}`);
  }).join('');
}
function vPainelExt(seg) {
  const L = lesAtivos(), hoje = new Date(), atual = mesDe(hoje), tot = L.length, anoAt = +atual.slice(0, 4), ano = anoPainel();
  carregarPainelAno('ext', ano);
  const mes = mesPainel(), eAtual = mes === atual, umAnoSo = anosPainel().length < 2;
  const topo = topoPainel(seg, mes && selPainel('pMes', 'Mês', mesesPainel(ano).map(m => [m, cap(umAnoSo ? nomeMes(m) : nomeMes(m).split(' ')[0])]), mes));
  if (!mes) return topo + (panoD('ext' + ano) ? `<div class="empty">Sem registros em ${ano}.</div>` : semPainel('ext' + ano, 'painel_ext_ano', 'o ano de ' + ano));
  const [yy, mm] = mes.split('-').map(Number);
  const diasMes = new Date(yy, mm, 0).getDate(), dHoje = eAtual ? hoje.getDate() : diasMes, restam = diasMes - hoje.getDate();
  const lista = eAtual ? null : inspDoMes(mes);
  if (!eAtual && !lista) { S.sub = cap(nomeMes(mes)); return topo + semPainel('m' + mes, 'painel_ext_mes', nomeMes(mes)); }
  const ix = eAtual ? indice() : indiceDe(lista, mes);
  const mesAnt = mesMais(mes, -1), diasAnt = new Date(yy, mm - 1, 0).getDate(), listaAnt = inspDoMes(mesAnt);
  // corrigido = conforme no mês que era não conforme no próprio mês ou no anterior
  const ixAnt = listaAnt ? indiceDe(listaAnt, mesAnt).porLe : new Map(), eraNc = le => { const a = ixAnt.get(le); return !!(a && a.ultima && a.ultima.status === 'nc'); };
  let insp = 0, ok = 0, nc = 0, corr = 0, ab = 0, ag = 0, reinsp = 0, relN = 0; // relN = LEs com relato da área em aberto
  const byP = contaPressao(), byA = {}, byG = {}, ncA = {}, val = {}, valA = {};
  const vk = l => { const v = mesValidade(l.validade); return !v ? 'sd' : v < atual ? 'v' : v <= mesMais(atual, 2) ? 'p' : 'ok'; };
  for (const l of L) {
    const e = ix.porLe.get(l.numero), g = l.grupo || 'Sem grupo', a = l.area || 'Área não informada';
    const rl = eAtual ? relLe(l.numero) : []; if (rl.length) relN++;
    byG[g] = byG[g] || [0, 0, 0]; byG[g][1]++;
    if (e && e.ultima) {
      insp++; byG[g][0]++; reinsp += e.n - 1;
      const temNc = !!(e.nc || rl.length); somaPressao(byP, l, temNc, temNc ? motivosLe(e, rl) : NADA);
      if (temNc) { nc++; byG[g][2]++; ncA[a] = (ncA[a] || 0) + 1; }
      if (e.ultima.status === 'nc' || rl.length) ab++; else if (e.nc || eraNc(l.numero)) corr++; else ok++;
    } else {
      if (e && e.ag) ag++;
      byA[a] = (byA[a] || 0) + 1;
    }
    const t = l.tipo || 'Sem tipo', k = vk(l);
    val[t] = val[t] || {v: 0, p: 0, ok: 0, sd: 0}; val[t][k]++;
    if (k === 'v' || k === 'p') { valA[a] = valA[a] || {v: 0, p: 0}; valA[a][k]++; }
  }
  const pe = tot - insp;
  const venc = L.filter(l => vk(l) === 'v').length, venceMes = L.filter(l => mesValidade(l.validade) === atual).length;
  S.sub = !eAtual ? 'Mês fechado' : pe ? (restam > 0 ? `${restam === 1 ? 'Falta' : 'Faltam'} ${plural(restam, 'dia', 'dias')} para fechar o mês` : 'Último dia do mês') : 'Todos inspecionados';
  // ritmo do mês contra o mês anterior
  const ativos = new Set(L.map(l => l.numero)), RA = ritmo(eAtual ? [...S.insp.values()] : lista, mes, diasMes, ativos), RB = ritmo(listaAnt, mesAnt, diasAnt, ativos);
  const temAnt = RB.tem, dComp = Math.min(dHoje, diasAnt);
  const nmA = cap(nomeMes(mes).split(' ')[0]), nmB = cap(nomeMes(mesAnt).split(' ')[0]);
  let h = topo + `<section class="kband"><div><div class="kh"><b>${pctInt(insp, tot)}%</b><span>dos LEs inspecionados</span></div><div class="prog"><i style="width:${tot ? insp / tot * 100 : 0}%"></i></div><span class="note">${nf(insp)} de ${nf(tot)}${reinsp ? ` · ${plural(reinsp, 'reinspeção', 'reinspeções')} à parte` : ''}${temAnt && eAtual ? ` · ${nmB.toLowerCase()} no mesmo dia: ${pctInt(RB.les[dComp], tot)}%` : ''}</span></div>` +
    kpiH(nf(nc), 'Não conformes', insp ? `${pctInt(nc, insp)}% dos inspecionados${relN ? ` · ${nf(relN)} com relato da área em aberto` : ''}` : relN ? `${nf(relN)} com relato da área em aberto` : '', nc + relN > 0) +
    kpiH(nf(venc), eAtual ? 'Extintores vencidos' : 'Extintores vencidos hoje', eAtual ? `${nf(venceMes)} vencem este mês` : 'pelo cadastro atual', venc > 0) +
    kpiH(nf(pe), eAtual ? 'Pendentes' : 'Não inspecionados', `${nf(ag)} aguardando · ${nf(pe - ag)} sem registro`) + `</section>`;
  const ser = (a, b) => [{nome: nmA, c: 's-a', v: a, ate: dHoje}].concat(temAnt ? [{nome: nmB, c: 's-b', v: b, ate: diasAnt}] : []);
  const nLin = Math.max(diasMes, temAnt ? diasAnt : 0);
  const sRit = secao('Ritmo do mês', gLinhas('rit', {n: nLin, series: ser(RA.les, RB.les), meta: tot, hoje: eAtual ? dHoje : null, rot: 'LEs inspecionados por dia, acumulado'}),
    `LEs inspecionados, acumulado · ${eAtual ? 'dia ' + dHoje : 'fim do mês'}: ${nf(RA.les[dHoje])}${temAnt ? ` em ${nmA.toLowerCase()}, ${nf(RB.les[dComp])} em ${nmB.toLowerCase()}` : ''}`, 'pfull0');
  const sSit = secao('Situação do mês', gPilha([['Conforme', ok, 's-ok'], ['Corrigido', corr, 's-ok2'], ['Não conforme', ab, 's-nc'], ['Aguardando inspeção', ag, 's-ag'], ['Sem inspeção', pe - ag, 's-pe']], 'Situação dos LEs no mês'), `${nf(tot)} LEs ativos · corrigido = era não conforme neste mês ou no anterior e voltou a conforme`);
  const gE = Object.entries(byG).sort();
  const sGrupo = secao('Realizado por grupo', `<div class="gbs">${gE.map(([g, [f, t, n]]) => `<span>${esc(g)}</span><div><span class="tr"><i style="width:${t ? f / t * 100 : 0}%"></i></span><small>${nf(f)} de ${nf(t)}${n ? ` · ${plural(n, 'não conforme', 'não conformes')}` : ''}</small></div><b>${pctInt(f, t)}%</b>`).join('')}</div>`);
  const aN = Object.entries(ncA).sort((a, b) => b[1] - a[1]).slice(0, 10), mA = Math.max(1, ...aN.map(e => e[1]));
  const sNcA = secao('Não conformidade por área', gLista(aN.map(([k, n]) => [k, nf(n), n / mA * 100, k]), 'Nenhuma neste mês.'), aN.length ? '10 áreas com mais LEs não conformes' : '');
  const sRitNc = secao('Ritmo das não conformidades', gLinhas('ritnc', {n: nLin, series: ser(RA.nc, RB.nc), hoje: eAtual ? dHoje : null, rot: 'Não conformidades registradas, acumulado'}),
    `Registradas, acumulado · ${eAtual ? 'dia ' + dHoje : 'fim do mês'}: ${nf(RA.nc[dHoje])}${temAnt ? ` em ${nmA.toLowerCase()}, ${nf(RB.nc[dComp])} em ${nmB.toLowerCase()}` : ''}`);
  const aE = Object.entries(byA).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const sArea = secao(eAtual ? 'Áreas com mais pendentes' : 'Áreas com mais não inspecionados', aE.length ? aE.map(([a, n]) => eAtual ? `<button type="button" class="prow" data-irarea="${esc(a)}"><span>${esc(a)}</span><b>${nf(n)}</b></button>` : `<div class="prow"><span>${esc(a)}</span><b>${nf(n)}</b></div>`).join('') : '<p class="note">Nenhuma pendência.</p>');
  const reinc = Object.entries(S.reinc).map(([le, c]) => [le, Object.values(c).reduce((a, b) => a + b, 0), c]).filter(r => S.les.has(+r[0])).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const sReinc = ano !== anoAt ? '' : secao('Maior reincidência · 12 meses', reinc.length ? reinc.map(([le, t, c]) => { const it = Object.entries(c).map(([k, v]) => [nomeNc(k, ehAlta(S.les.get(+le))), v]).sort((a, b) => b[1] - a[1]); const tx = it.slice(0, 2).map(([k, v]) => `${esc(k)} ${v}x`).join(' · ') + (it.length > 2 ? ` · +${it.length - 2}` : ''); return `<button type="button" class="rc" data-le="${le}" title="${esc(it.map(([k, v]) => k + ' ' + v + 'x').join(' · '))}"><span class="le"><small>LE</small>${le}</span><span class="sub">${tx}</span><b>${t}</b></button>`; }).join('') : '<p class="note">Calculada na próxima sincronização.</p>');
  h += bloco('ins', 'Inspeção do mês', `${nf(insp)} de ${nf(tot)}`, `<div class="pgrid tres">${sRit}${sSit}${sGrupo}${sArea}</div>`) +
    bloco('nc', 'Não conformidades', nf(nc), `<div class="pgrid">${graficosPressao(byP)}${sNcA}<div class="pjunto">${sRitNc}${sReinc}</div></div>`);
  // evolução no ano (banco)
  const dAno = panoD('ext' + ano);
  let evo, evoR = '';
  if (!dAno) evo = semPainel('ext' + ano, 'painel_ext_ano', 'a evolução');
  else {
    const pm = {}; dAno.meses.forEach(m => { pm[+m.mes.slice(5, 7) - 1] = m; });
    const fr = dAno.frota || tot, ini = dAno.meses.length ? +dAno.meses[0].mes.slice(5, 7) : 1, nM = dAno.meses.length;
    const mCob = nM ? dAno.meses.reduce((a, m) => a + m.les / fr, 0) / nM * 100 : 0, mNc = nM ? dAno.meses.reduce((a, m) => a + m.nc, 0) / nM : 0;
    const cob = MESES.map((r, i) => { const m = pm[i]; return {r, v: m ? Math.round(m.les / fr * 100) : 0, l: m ? pctInt(m.les, fr) + '%' : '', tip: m ? `${r}/${ano}: ${nf(m.les)} de ${nf(fr)} LEs (${pctInt(m.les, fr)}%) · ${plural(m.reg, 'registro', 'registros')}` : ''}; });
    const ncm = MESES.map((r, i) => { const m = pm[i]; return {r, v: m ? m.nc : 0, tip: m ? `${r}/${ano}: ${plural(m.nc, 'LE não conforme', 'LEs não conformes')} · ${pctInt(m.nc, m.les)}% dos inspecionados${m.corr ? ` · ${plural(m.corr, 'corrigido', 'corrigidos')} no mês` : ''}` : ''}; });
    evoR = nM ? `média ${Math.round(mCob)}%` : '';
    const desde = ini > 1 && ano === 2026 ? `registros desde ${MESES[ini - 1]}/${ano}` : '';
    evo = `<div class="pgrid">${secao('Cobertura por mês', gCols(cob, true), [nM ? `Média de ${Math.round(mCob)}% por mês` : '', desde].filter(Boolean).join(' · '))}${secao('Não conformes por mês', gCols(ncm, true), nM ? `Média de ${nf(Math.round(mNc))} por mês` : '')}</div>`;
  }
  h += bloco('evo', `Evolução em ${ano}`, evoR, evo);
  if (ano === anoAt) { // validade da carga: sempre pelo cadastro de hoje
    const proj = [{r: 'venc', v: venc, c: 'v', tip: `${plural(venc, 'extintor vencido', 'extintores vencidos')}`}];
    for (let k = 0; k < 12; k++) { const ym = mesMais(atual, k), n = L.filter(l => mesValidade(l.validade) === ym).length; proj.push({r: MESES[+ym.slice(5) - 1], v: n, tip: `${cap(nomeMes(ym))}: ${plural(n, 'vence', 'vencem')}`}); }
    const prox = L.filter(l => vk(l) === 'p').length, sd = L.filter(l => vk(l) === 'sd').length;
    const sVenc = secao('Vencimentos nos próximos 12 meses', gCols(proj, true), `<b>${nf(venc)}</b> já vencidos · ${nf(prox)} vencem em até 2 meses`, 'pfull0');
    const tipos = Object.entries(val).sort((a, b) => (b[1].v + b[1].p + b[1].ok + b[1].sd) - (a[1].v + a[1].p + a[1].ok + a[1].sd));
    const leg = [['Vencido', 's-nc'], ['Vence em até 2 meses', 's-ag'], ['Em dia', 's-pe']];
    const sValT = secao('Validade por tipo de agente', gPilhas(tipos.map(([t, c]) => [t, [['Vencido', c.v, 's-nc'], ['Vence em até 2 meses', c.p, 's-ag'], ['Em dia', c.ok, 's-pe']], c.v + c.p + c.ok + c.sd]), leg), sd ? `${plural(sd, 'LE sem validade cadastrada', 'LEs sem validade cadastrada')}` : '');
    const vA = Object.entries(valA).sort((a, b) => (b[1].v * 1e4 + b[1].p) - (a[1].v * 1e4 + a[1].p)).slice(0, 10);
    const sValA = secao('Validade por área', vA.length ? gPilhas(vA.map(([a, c]) => [a, [['Vencido', c.v, 's-nc'], ['Vence em até 2 meses', c.p, 's-ag']], c.v + c.p]), leg.slice(0, 2), true) : '<p class="note">Nenhum vencido ou vencendo.</p>', vA.length ? '10 áreas com mais vencidos' : '');
    h += bloco('val', `Validade da carga${eAtual ? '' : ' hoje'}`, plural(venc, 'vencido', 'vencidos'), `<div class="pgrid">${sVenc}${sValT}${sValA}</div>`);
  }
  // recarga (remessas do ano)
  if (S.rem) {
    const CAT = t => /CILINDRO/i.test(t) ? 'Cilindro' : /CO2/i.test(t) ? 'CO2' : /H2O|AGUA|ÁGUA/i.test(t) ? 'Água' : /PQS|PÓ/i.test(t) ? 'Pó químico' : 'Outros';
    const LET = {'PQS ABC': 'ABC', 'PQS BC': 'BC', CO2: 'CO²', H2O: 'AP'};
    const envM = MESES.map(() => ({t: 0})), porTipo = {};
    for (const r of S.rem.remessas) {
      if (r.cancelada || ehMang(r) || +String(r.data).slice(0, 4) !== ano) continue;
      const mi = +String(r.data).slice(5, 7) - 1;
      r.itens.forEach(i => { if (/^MANGUEIRA/i.test(i.tipo)) return; const c = CAT(i.tipo); envM[mi].t += i.qtd; envM[mi][c] = (envM[mi][c] || 0) + i.qtd; const k = String(i.tipo).toUpperCase(); porTipo[k] = (porTipo[k] || 0) + i.qtd; });
    }
    const totAno = envM.reduce((a, m) => a + m.t, 0);
    const sEnvM = secao('Enviados para recarga por mês', gCols(envM.map((m, i) => ({r: MESES[i], v: m.t, tip: m.t ? `${MESES[i]}/${ano}: ${nf(m.t)} · ` + Object.entries(m).filter(([k]) => k !== 't').map(([k, q]) => `${k} ${nf(q)}`).join(' · ') : ''})), true), `${plural(totAno, 'extintor enviado', 'extintores enviados')} em ${ano} · pela data da remessa`);
    const frota = {}; L.forEach(l => { frota[l.tipo] = (frota[l.tipo] || 0) + 1; });
    const linhas = Object.entries(porTipo).sort((a, b) => b[1] - a[1]).map(([k, q]) => { const f = frota[LET[k]] || 0; return [k, q, f]; });
    const sEnvT = secao(`Enviados em ${ano} × frota ativa`, linhas.length ? `<div class="gbs w">${linhas.map(([k, q, f]) => `<span>${esc(k)}</span><span class="tr" title="${esc(k)}: ${nf(q)}${f ? ' de ' + nf(f) + ' na frota' : ''}"><i style="width:${f ? Math.min(100, q / f * 100) : 0}%"></i></span><b>${f ? pctInt(q, f) + '%' : nf(q)}</b>`).join('')}</div><p class="note" style="margin:12px 0 0">${linhas.map(([k, q, f]) => `${esc(k)} ${nf(q)}${f ? ' de ' + nf(f) : ''}`).join(' · ')}</p>` : '<p class="note">Nenhuma remessa no ano.</p>', 'Quanto da frota de cada tipo já foi para recarga');
    h += bloco('rec', `Recarga em ${ano}`, plural(totAno, 'enviado', 'enviados'), `<div class="pgrid">${sEnvM}${sEnvT}</div>`);
  }
  return h;
}

/* ------------------------------------------------------------------ hidrantes e mangueiras */
// Ciclo do teste hidrostático: ano civil, zera todo 1º de janeiro (regra também no banco).
// Falta de mangueira exige justificativa e entra no resumo de sábado.
const TIPO_HID = {HI: 'Hidrante interno', HE: 'Hidrante externo'};
const TIPOS_FILA_HID = ['recolh', 'irreg', 'irreg_ok', 'hid', 'relato_ok'];
// "HE-004", "he 4" e "HE4" encontram o mesmo hidrante (números completados com zeros à esquerda)
const normCod = s => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '').replace(/\d+/g, n => n.padStart(3, '0'));
const ordCod = (a, b) => a.codigo.localeCompare(b.codigo, 'pt-BR', {numeric: true});
const hidsAtivos = () => [...S.hid.values()].filter(h => h.ativo !== false);
const fCoord = v => Number(v).toFixed(6);
// ciclo = 1º de janeiro do ano corrente; vira sozinho no aparelho mesmo sem sinal
const cicloHid = () => { const l = hojeIso().slice(0, 4) + '-01-01'; return S.hidCiclo && S.hidCiclo > l ? S.hidCiclo : l; };
function salvarHid() {
  kv.set('hid', {ok: S.hidOk, ciclo: S.hidCiclo, tipos: S.hidTipos, lim: S.hidLim, bv: S.bancoV, hidrantes: [...S.hid.values()], recolh: [...S.recolh.values()], irreg: [...S.irreg.values()]}).catch(() => {});
}
function hidIndice() {
  if (S.hidx) return S.hidx;
  const por = new Map();
  const g = c => { let e = por.get(c); if (!e) { e = {rec: 0, rep: 0, visitas: [], irreg: []}; por.set(c, e); } return e; };
  const ano = cicloHid().slice(0, 4);
  for (const x of S.recolh.values()) {
    if (x.ciclo && String(x.ciclo).slice(0, 4) !== ano) continue;
    const e = g(x.hidrante); e.rec += (x.rec_15 || 0) + (x.rec_25 || 0); e.rep += (x.rep_15 || 0) + (x.rep_25 || 0); e.visitas.push(x);
  }
  for (const i of S.irreg.values()) if (!i.resolvida) g(i.hidrante).irreg.push(i);
  const desc = (a, b) => (a.feito_em < b.feito_em ? 1 : -1);
  for (const e of por.values()) { e.visitas.sort(desc); e.irreg.sort(desc); }
  S.hidx = por;
  return por;
}
const invalidarHid = () => { S.hidx = null; };
const VAZIO_HID = {rec: 0, rep: 0, visitas: [], irreg: []};
const hidE = c => hidIndice().get(c) || VAZIO_HID;
// ok = recolhido neste ciclo; pe = pendente; na = sem mangueiras previstas
const hidStatus = h => (hidE(h.codigo).visitas.length ? 'ok' : h.mangueiras > 0 ? 'pe' : 'na');
// regra do Samuel: recolhidas + repostas no ciclo não passam das mangueiras do cadastro (HE 4, HI 2)
const faltaHid = h => { const e = hidE(h.codigo); return e.visitas.length ? Math.max(h.mangueiras - e.rec - e.rep, 0) : 0; };
const HST = {ok: 'Recolhido', pe: 'Pendente', na: 'Sem mangueiras'};
const hStH = s => `<span class="st ${s === 'ok' ? 'ok' : 'pe'}" title="${HST[s]}"><i>${s === 'ok' ? CK : ''}</i><span class="tx">${HST[s]}</span></span>`;
// condição = irregularidade aberta ou relato da área. O teste hidrostático é outra coisa e aparece por escrito
const hidNc = h => hidE(h.codigo).irreg.length > 0 || relHid(h.codigo).length > 0;
const hStC = nc => `<span class="st ${nc ? 'nc' : 'ok'}" title="${nc ? 'Não conforme' : 'Sem irregularidade aberta'}"><i>${nc ? '!' : CK}</i><span class="tx">${nc ? 'Não conforme' : 'Conforme'}</span></span>`;
const HID_SIT = [
  ['', 'Todos', () => true],
  ['irr', 'Não conformes', hidNc],
  ['pe', 'Teste: pendentes', h => hidStatus(h) === 'pe'],
  ['ok', 'Teste: recolhidos', h => hidStatus(h) === 'ok'],
  ['cad', 'Sem GPS ou foto', h => h.lat == null || !h.tem_foto],
];
const areasHid = () => [...new Set(hidsAtivos().map(h => h.area).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
const gruposHid = () => [...new Set(hidsAtivos().map(h => h.grupo).filter(Boolean))].sort();
function filtrarHid(opts) {
  const o = Object.assign({q: S.hq, area: S.harea, grupo: S.hgrupo, st: S.hst}, opts);
  const nq = normCod(o.q), tq = (o.q || '').trim().toUpperCase();
  const f = (HID_SIT.find(x => x[0] === o.st) || HID_SIT[0])[2];
  return hidsAtivos().filter(h => (!nq || normCod(h.codigo).includes(nq) || (tq.length >= 3 && ((h.area || '') + ' ' + (h.localizacao || '')).toUpperCase().includes(tq))) &&
    (!o.area || h.area === o.area) && (!o.grupo || (o.grupo === 'Sem grupo' ? !h.grupo : h.grupo === o.grupo)) && f(h));
}
const naFilaHid = c => S.fila.some(f => TIPOS_FILA_HID.includes(f.tipo) && (f.dados.hidrante || f.dados.codigo) === c);
function linhaHid(h) {
  const e = hidE(h.codigo), s = hidStatus(h), falta = faltaHid(h);
  const rl = relHid(h.codigo), av = [], at = []; // av = não conforme (vermelho); at = o que falta no teste ou no cadastro
  if (S.hst === 'cad') at.push([h.lat == null ? 'Sem GPS' : '', !h.tem_foto ? (h.lat == null ? 'sem foto' : 'Sem foto') : ''].filter(Boolean).join(' e '));
  if (e.irreg.length) av.push('Não conforme' + (e.irreg[0].tipos.length ? ': ' + e.irreg[0].tipos.join(', ') : ''));
  if (rl.length) av.push('Relato da área: ' + problemasDe(rl).join(', '));
  if (falta) at.push(falta === 1 ? 'Falta 1 mangueira no teste' : `Faltam ${falta} mangueiras no teste`);
  return `<button type="button" class="row hrow" data-hid="${esc(h.codigo)}"><span class="le">${esc(h.codigo)}</span><span><span class="t1">${esc(h.localizacao || 'Localização não informada')}</span><span class="sub">${[h.area || 'Área não informada', h.grupo, s === 'na' ? 'sem mangueiras' : 'teste\u00a0' + HST[s].toLowerCase()].filter(Boolean).map(esc).join(' · ')}</span>${av.length ? `<span class="sub red">${esc(av.join(' · '))}</span>` : ''}${at.length ? `<span class="sub warn">${esc(at.join(' · '))}</span>` : ''}</span>` +
    `<span class="r">${hStC(hidNc(h))}${naFilaHid(h.codigo) ? '<span class="q">na fila</span>' : ''}</span></button>`;
}
function vHid() {
  if (!S.hid.size) {
    return `<div class="empty">${S.hidSemBanco ? 'O banco ainda não tem os hidrantes. Falta rodar a atualização no Supabase (schema.sql e 08_hidrantes.sql).'
      : S.sincronizando ? 'Baixando o cadastro de hidrantes…' : S.online ? 'Os hidrantes aparecem na próxima sincronização.' : 'Sem sinal. O cadastro de hidrantes será baixado quando a conexão voltar.'}</div>`;
  }
  const L = filtrarHid().sort(ordCod);
  const nSit = HID_SIT.map(([k]) => filtrarHid({st: k}).length);
  const gs = gruposHid(); if (hidsAtivos().some(h => !h.grupo)) gs.push('Sem grupo');
  const nGr = gs.map(g => filtrarHid({grupo: g}).length);
  const comM = hidsAtivos().filter(h => h.mangueiras > 0), feitos = comM.filter(h => hidStatus(h) === 'ok').length;
  const selGr = `<select class="in" id="hGrupo" aria-label="Grupo"><option value="">Todos os grupos</option>${gs.map((g, i) => `<option value="${esc(g)}"${S.hgrupo === g ? ' selected' : ''}>${esc(g)} · ${nf(nGr[i])}</option>`).join('')}</select>`;
  const selArea = `<select class="in" id="hArea" aria-label="Área"><option value="">Todas as áreas</option>${areasHid().map(a => `<option${S.harea === a ? ' selected' : ''}>${esc(a)}</option>`).join('')}</select>`;
  if (S.hview === 'rep') {
    return `<div class="bar">${selGr}${selArea}</div>` +
      `<p class="count">Reposições do teste hidrostático ${cicloHid().slice(0, 4)}${S.harea ? ' · ' + esc(S.harea) : ''}${S.hgrupo ? ' · ' + esc(S.hgrupo) : ''}</p>` + vReposicoes(filtrarHid({q: '', st: ''}));
  }
  if (S.hview === 'trat') return vTratHid();
  let h = `<div class="bar"><input class="in" id="hq" autocapitalize="characters" autocomplete="off" placeholder="Código ou local" value="${esc(S.hq)}" aria-label="Buscar hidrante pelo código ou local">` +
    selGr + selArea + `</div>`;
  h += `<div class="filtros"><div class="seg" role="group" aria-label="Situação">${HID_SIT.map(([k, t], i) => `<button type="button" data-hst="${k}" class="${S.hst === k ? 'on' : ''}"${S.hst === k ? ' aria-pressed="true"' : ''}>${t}<span class="n${k === 'irr' && nSit[i] ? ' nc' : ''}">${nf(nSit[i])}</span></button>`).join('')}</div></div>`;
  if (!S.thCiclos) carregarPainelAno('hid', null);
  const th = thVenc();
  h += `<p class="count">${L.length} hidrante${L.length === 1 ? '' : 's'} · teste hidrostático ${cicloHid().slice(0, 4)} · ${feitos} de ${comM.length} recolhidos${th ? ` · <span class="${th.dias < 60 ? 'red' : ''}" title="1º teste em ${fDia(th.inicio)} (TH ${th.ano})">TH vence em ${fDia(th.venc)}, ${txtDias(th.dias)}</span>` : ''}</p>`;
  if (S.hst === 'pe' && !S.harea) {
    const by = {}; L.forEach(x => { const a = x.area || 'Área não informada'; by[a] = (by[a] || 0) + 1; });
    const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (top.length > 1) h += `<div class="chips atalho" style="margin-bottom:16px" aria-label="Atalho por área">${top.map(([a, n]) => `<button type="button" class="chip" data-hparea="${esc(a)}">${esc(a)} · ${n}</button>`).join('')}</div>`;
  }
  if (!L.length) h += `<div class="empty">Nenhum hidrante com estes filtros.</div>`;
  h += `<div class="list">${L.slice(0, S.limite).map(linhaHid).join('')}</div>`;
  if (L.length > S.limite) h += `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, L.length - S.limite)}</button>`;
  return h;
}

// tratativas dos hidrantes: as irregularidades abertas, separadas por item
const nomeIrr = x => x.replace(/\s*\(.*\)$/, '');
function linhaTratHid(h, at, d) {
  const ir = hidE(h.codigo).irreg, uma = ir.length === 1 && ir[0].tipos.length === 1 && !EXIGE_TEXTO(ir[0].tipos[0]) && !relHid(h.codigo).length; // um item só: resolve ali mesmo
  return comAcao(`<button type="button" class="row hrow" data-hid="${esc(h.codigo)}"><span class="le">${esc(h.codigo)}</span><span><span class="t1">${esc(h.localizacao || 'Localização não informada')}</span><span class="sub">${[h.area || 'Área não informada', h.grupo].filter(Boolean).map(esc).join(' · ')}</span><span class="sub red">${esc([...new Set(ir.flatMap(i => i.tipos))].sort((a, b) => (b === at) - (a === at)).map(nomeIrr).join(' · '))}</span></span><span class="r"><span class="ha">${diasTx(difDias(diaSP(d), hojeIso()))}</span>${naFilaHid(h.codigo) ? '<span class="q">na fila</span>' : ''}</span></button>`, uma ? btSegura('irr:' + ir[0].id) : '');
}
function vTratHid() {
  const at = S.trat || (estreito() ? '' : 'todas'), B = filtrarHid({q: '', st: ''}), n = {};
  const ab = h => hidE(h.codigo).irreg, tem = k => h => k === 'todas' ? ab(h).length > 0 : ab(h).some(i => i.tipos.includes(k)), nome = nomeIrr;
  B.forEach(h => new Set(ab(h).flatMap(i => i.tipos)).forEach(x => { n[x] = (n[x] || 0) + 1; })); if (at && at !== 'todas' && !n[at]) n[at] = 0;
  const A = [['todas', 'Todas', B.filter(tem('todas')).length], ...Object.entries(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR')).map(([k, v]) => [k, nome(k), v])];
  if (!at) return vTrat(A, '', '');
  const ini = h => ab(h).filter(i => at === 'todas' || i.tipos.includes(at)).map(i => i.feito_em).sort()[0], L = B.filter(tem(at)).map(h => [h, ini(h)]).sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : ordCod(a[0], b[0])));
  const gs = gruposHid(), sel = (id, tit, todos, ops, v) => `<select class="in" id="${id}" aria-label="${tit}"><option value="">${todos}</option>${ops.map(o => `<option${v === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  let h = `<div class="bar">${sel('hGrupo', 'Grupo', 'Todos os grupos', gs, S.hgrupo)}${sel('hArea', 'Área', 'Todas as áreas', areasHid(), S.harea)}</div><p class="count">${plural(L.length, 'hidrante', 'hidrantes')}, do mais antigo ao mais novo</p>`;
  if (!L.length) h += '<div class="empty">Nada para tratar aqui.</div>';
  h += `<div class="list">${L.slice(0, S.limite).map(([x, d]) => linhaTratHid(x, at, d)).join('')}</div>`;
  if (L.length > S.limite) h += `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, L.length - S.limite)}</button>`;
  return vTrat(A, at, h);
}

/* Ficha do hidrante */
const qtdM = n => n + ' mangueira' + (n === 1 ? '' : 's');
function textoVisita(x) {
  const r = [];
  if (x.rec_25) r.push(x.rec_25 + ' de 2½"'); if (x.rec_15) r.push(x.rec_15 + ' de 1½"');
  const p = [];
  if (x.rep_25) p.push(x.rep_25 + ' de 2½"'); if (x.rep_15) p.push(x.rep_15 + ' de 1½"');
  const m = MAT_HID.filter(([k]) => x[k]).map(([k, , u, v]) => x[k] + ' ' + (x[k] === 1 ? u : v));
  return (r.length ? 'Recolhidas: ' + r.join(' e ') : 'Nenhuma recolhida') + (p.length ? ' · Repostas: ' + p.join(' e ') : '') + (m.length ? ' · Material: ' + m.join(', ') : '');
}
function abrirHid(c, rel = []) { // rel: relatos da área que a pessoa vai confirmar
  const h = S.hid.get(c); if (!h) return;
  const e = hidE(c), s = hidStatus(h), falta = faltaHid(h), rl = relHid(c);
  const ncH = hidNc(h), sit = s === 'ok' ? `${e.rec} recolhida${e.rec === 1 ? '' : 's'}${e.rep ? ` e ${e.rep} reposta${e.rep === 1 ? '' : 's'}` : ''} · ${e.rec + e.rep} de ${h.mangueiras} neste ciclo${falta ? ` · <span class="red">faltam ${falta}</span>` : ''}`
    : s === 'pe' ? 'Ainda sem recolhimento neste ciclo' : 'Sem mangueiras previstas no cadastro';
  const gps = h.lat != null ? `${fCoord(h.lat)}, ${fCoord(h.lng)}${h.precisao_m ? ' · ±' + h.precisao_m + ' m' : ''}<br><a class="link" href="https://www.google.com/maps?q=${encodeURIComponent(h.lat + ',' + h.lng)}" target="_blank" rel="noopener">Abrir no mapa</a>`
    : '<span class="red">Não registrado</span>';
  sheet(cab([h.area || 'Área não informada', h.grupo].filter(Boolean).join(' · '), h.codigo) +
    `<p class="onde">${esc(h.localizacao || 'Localização não informada')}</p>` +
    `<div class="sit dupla"><small>Condição</small><span class="st ${ncH ? 'nc' : 'ok'}"><i>${ncH ? '!' : CK}</i>${ncH ? 'Não conforme' : 'Sem irregularidade aberta'}</span>` +
    `<small>Teste hidrostático ${cicloHid().slice(0, 4)}</small><div>${hStH(s)}<span class="note">${sit}</span></div></div>` +
    (rl.length ? caixaRel('rhid', c, rl) + (rel.length ? '' : `<div class="acts" id="relHidActs"><button class="sec" type="button" data-act="irregRel" data-cod="${esc(c)}">Registrar irregularidade</button><button class="sec" type="button" data-act="resolverRel" data-cod="${esc(c)}">Resolver</button></div>`) : '') +
    // com relato da área em aberto, o relato vem primeiro: o teste fica em Mais ações
    `<div class="hid-ac">${rl.length ? '' : `<button class="${s === 'pe' || falta ? 'pri' : 'sec'}" type="button" data-act="recolherHid" data-cod="${esc(c)}">Registrar teste hidrostático</button>`}` +
    menuBt([...(rl.length ? [['Registrar teste hidrostático', 'recolherHid']] : []), ['Foto e GPS', 'fotoGpsHid'], ['Editar cadastro', 'editarHid']].concat(banco17() && veHist() ? [['Histórico', 'historicoHid']] : []), `data-cod="${esc(c)}"`) + '</div>' +
    formHidReg(c, rel) +
    `<h3 class="sh3">Cadastro</h3>` + (h.tem_foto ? `<div class="hfoto" id="hFoto"><p class="note">Carregando foto…</p></div>` : '') +
    `<dl class="kv"><dt>Tipo</dt><dd>${TIPO_HID[h.tipo] || 'Hidrante'}</dd>` +
    `<dt>Mangueiras</dt><dd>${qtdM(h.mangueiras)} no cadastro</dd>` +
    `<dt>GPS</dt><dd>${gps}</dd>` +
    (h.tem_foto ? '' : `<dt>Foto</dt><dd><span class="red">Não registrada</span></dd>`) +
    (h.obs ? `<dt>Observação</dt><dd>${esc(h.obs)}</dd>` : '') + '</dl>' +
    (e.irreg.length ? `<h3 class="sh3">Irregularidades abertas</h3><ul class="tl">${e.irreg.map(i => `<li><b class="red">${esc(i.tipos.join(', ') || 'Sem item informado')}</b>${i.comentario ? '<br>' + esc(i.comentario) : ''}` +
      `<small>${i.inspetor === 'planilha' ? 'Registrada no AppSheet' : fDataHora(i.feito_em) + ' · ' + esc(nomeDe(i.inspetor))}${i.pendente ? ' · na fila' : ''}</small><span id="fi_${esc(i.id)}"></span>` +
      (i.tem_foto && !i.pendente ? `<span class="acts" style="margin:6px 0 0"><button class="tog" type="button" data-act="fotoIrr" data-id="${esc(i.id)}">Ver foto</button></span>` : '') + '</li>').join('')}</ul>` : '') +
    (e.visitas.length ? `<h3 class="sh3">Recolhimentos neste ciclo</h3><ul class="tl">${e.visitas.map(x => `<li><b>${esc(textoVisita(x))}</b>${x.faltantes ? `<br><span class="red">Faltaram ${x.faltantes}</span>${x.justificativa ? ': ' + esc(x.justificativa) : ''}` : ''}${x.conforme === false ? '<br><span class="red">Não conforme na conferência</span>' : ''}${x.obs ? '<br>' + esc(x.obs) : ''}${textoEnvio(x) ? '<br>' + textoEnvio(x) : ''}<small>${fDataHora(x.feito_em)} · ${x.inspetor === 'planilha' ? 'AppSheet' : esc(nomeDe(x.inspetor))}${x.pendente ? ' · na fila' : ''}</small></li>`).join('')}</ul>` : '') +
    '');
  if (h.tem_foto) carregarFotoHid(h);
  mostrarContatos(); desenhoHid(h);
  if (rel.length) $('det').scrollIntoView({block: 'start'});
}
// Faróis do envio das mangueiras para teste (regra do Samuel, 21/12)
const FAROIS = [['envio', 'Pendente envio', 'red'], ['retorno', 'Pendente retorno', 'warn'], ['baixa', 'Pendente baixa', 'warn'], ['ok', 'Fluxo concluído', 'ok']];
const nomeFarol = k => (FAROIS.find(f => f[0] === k) || [k, k])[1];
function textoEnvio(x) {
  if (!banco17() || !(x.rec_15 + x.rec_25)) return '';
  if (!x.envio) return x.pendente ? '' : '<span class="fz red">Pendente envio para teste</span>';
  const e = x.envio;
  return `<span class="fz ${e.sit === 'ok' ? 'ok' : 'warn'}">${nomeFarol(e.sit)}</span> · ${e.nf ? 'NF ' + esc(e.nf) : 'sem NF'}${e.numero ? ' · remessa nº ' + e.numero : ''}`;
}
async function historicoHid(c) {
  if (!S.online) { toast('O histórico completo precisa de sinal.'); return; }
  const d = sheet(cab('Histórico', c) + '<p class="note">Carregando…</p>');
  try {
    const r = await rpc('historico_hidrante', {p_token: S.token, p_codigo: c});
    if (!d.isConnected) return;
    const env = e => e ? `<br><span class="fz ${e.sit === 'ok' ? 'ok' : 'warn'}">${nomeFarol(e.sit)}</span> · NF ${esc(e.nf || '—')}${e.nf_retorno ? ' · retorno ' + esc(e.nf_retorno) : ''}${e.lote ? ' · lote ' + esc(e.lote) : ''}${e.certificado ? ' · certificado ' + esc(e.certificado) : ''}${e.protocolo_baixa ? ' · baixa ' + esc(e.protocolo_baixa) : ''}` : '';
    const ano = x => String(x.ciclo || '').slice(0, 4);
    d.firstChild.innerHTML = cab('Histórico', c) +
      `<h3 class="sh3">Teste hidrostático</h3><ul class="tl">${(r.recolhimentos || []).map(x => `<li><b>${ano(x)} · ${esc(textoVisita(x))}</b>${x.faltantes ? `<br><span class="red">Faltaram ${x.faltantes}</span>${x.justificativa ? ': ' + esc(x.justificativa) : ''}` : ''}${x.conforme === false ? '<br><span class="red">Não conforme na conferência</span>' : ''}${x.obs ? '<br>' + esc(x.obs) : ''}${(x.rec_15 + x.rec_25) && !x.envio ? '<br><span class="fz red">Pendente envio para teste</span>' : env(x.envio)}<small>${fDataHora(x.feito_em)} · ${x.inspetor === 'planilha' ? 'AppSheet' : esc(nomeDe(x.inspetor))}${atraso(x)}</small></li>`).join('') || '<li>Nenhum recolhimento registrado.</li>'}</ul>` +
      `<h3 class="sh3">Irregularidades</h3><ul class="tl">${(r.irregularidades || []).map(i => `<li><b class="${i.resolvida ? '' : 'red'}">${esc((i.tipos || []).join(', '))}</b>${i.comentario ? '<br>' + esc(i.comentario) : ''}<br>${i.resolvida ? `<span class="fz ok">Resolvida</span>${i.resolvida_em ? ' em ' + fDataHora(i.resolvida_em) : ''}${i.resolvida_por ? ' · ' + esc(nomeDe(i.resolvida_por)) : ''}` : '<span class="fz red">Aberta</span>'}<small>${i.inspetor === 'planilha' ? 'Registrada no AppSheet' : fDataHora(i.feito_em) + ' · ' + esc(nomeDe(i.inspetor)) + atraso(i)}</small></li>`).join('') || '<li>Nenhuma irregularidade registrada.</li>'}</ul>` +
      histRelatos(r.relatos) +
      `<h3 class="sh3">Alterações de cadastro</h3><ul class="tl">${(r.alteracoes || []).map(a => `<li><b>${esc(a.campo)}</b>: ${esc(a.antes ?? 'vazio')} → ${esc(a.depois ?? 'vazio')}<small>${fDataHora(a.em)} · ${esc(nomeDe(a.por))}</small></li>`).join('') || '<li>Nenhuma alteração registrada.</li>'}</ul>`;
  } catch (e) {
    if (d.isConnected) d.firstChild.innerHTML = cab('Histórico', c) + `<p class="err">${e instanceof ErroRede ? 'Sem sinal.' : esc(msgErro(e.message))}</p>`;
  }
}
async function carregarFotoHid(h) {
  const box = () => { const b = $('hFoto'); return b && sheetAberto() ? b : null; };
  const chave = 'fh:' + h.codigo;
  let c = await kv.get(chave).catch(() => null);
  if (!c || (h.foto_em && c.em !== h.foto_em)) {
    if (navigator.onLine) {
      try { const f = await rpc('foto_hidrante', {p_token: S.token, p_codigo: h.codigo}); if (f) { c = {em: h.foto_em, foto: f}; kv.set(chave, c).catch(() => {}); } } catch (_) {}
    }
  }
  const b = box(); if (!b) return;
  b.innerHTML = c && fotoValida(c.foto) ? `<img src="${c.foto}" alt="Foto do hidrante ${esc(h.codigo)}">` : `<p class="note">${navigator.onLine ? 'Foto indisponível.' : 'Sem sinal. A foto aparece quando a conexão voltar.'}</p>`;
}
async function fotoIrr(id, btn) {
  const alvo = $('fi_' + id); if (!alvo) return;
  if (!navigator.onLine) { toast('Ver a foto precisa de sinal.'); return; }
  ocupado(btn, true, 'Carregando…');
  try {
    const f = await rpc('foto_irregularidade', {p_token: S.token, p_id: id});
    if (fotoValida(f)) { alvo.innerHTML = `<span class="hfoto" style="display:block;margin-top:8px"><img src="${f}" alt="Foto da irregularidade"></span>`; btn.remove(); }
    else { ocupado(btn, false); toast('Foto indisponível.'); }
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); }
}
/* Teste hidrostático em poucos toques (1.24). As regras são as de sempre, e o banco confere: recolhidas mais repostas não passam do
   cadastro; o que falta pede justificativa; conforme = mangueiras completas e Storz, esguicho, caixa e lacre em ordem. O botão diz
   isso por escrito antes de gravar, e a peça marcada como falta abre irregularidade. */
const CAMPOS_RECOLH = [['rec_25', 'Recolhidas 2½"'], ['rec_15', 'Recolhidas 1½"'], ['rep_25', 'Repostas 2½"'], ['rep_15', 'Repostas 1½"']];
// Material reposto na visita. Regra do Samuel: chave Storz até 4 no HE e 2 no HI; esguicho, tampão e caixa, 2 no HE e 1 no HI (também no banco).
const MAT_HID = [['rep_storz', 'Chave Storz', 'chave Storz', 'chaves Storz'], ['rep_esguicho', 'Esguicho', 'esguicho', 'esguichos'], ['rep_tampao', 'Tampão', 'tampão', 'tampões'], ['rep_caixa', 'Caixa de mangueira', 'caixa de mangueira', 'caixas de mangueira']];
// HE: 2 caixas (4 mangueiras, 4 chaves Storz, 2 esguichos). HI: 1 caixa (2 mangueiras, 2 Storz, 1 esguicho).
const storzHid = h => (h.tipo === 'HE' ? 4 : 2);
const esgHid = h => (h.tipo === 'HE' ? 2 : 1);
// limite de reposição por registro: vale o que o banco informa
const maxMat = (h, k) => { const L = S.hidLim && S.hidLim[h.tipo]; return L && L[k] != null ? +L[k] : k === 'rep_storz' ? storzHid(h) : esgHid(h); };
const tipoLacre = () => S.hidTipos.find(t => /sem lacre$/i.test(t)) || 'Hidrante sem lacre', tipoOutro = () => S.hidTipos.find(EXIGE_TEXTO) || 'Outro (ver comentário)'; // o Admin pode ter mudado o nome
const TIPO_CAIXA = 'Caixa de mangueira aberta ou danificada';
const tipoCaixa = () => (S.hidTipos.includes(TIPO_CAIXA) ? TIPO_CAIXA : 'Falta ou dano na caixa de mangueira');
const tipoHid = (r, t) => S.hidTipos.find(x => r.test(x)) || t;
// as peças do desenho: [parte, nome, material que ela repõe, problema que abre, texto da falta, como fica em ordem]
const PECAS = [
  ['storz', 'Chave Storz', 'rep_storz', () => tipoHid(/storz/i, 'Falta chave Storz'), 'Falta', h => `chaves Storz (${storzHid(h)})`],
  ['esguicho', 'Esguicho', 'rep_esguicho', () => tipoHid(/esguicho/i, 'Falta ou dano no esguicho'), 'Falta ou dano', h => (esgHid(h) > 1 ? `esguichos (${esgHid(h)})` : 'esguicho')],
  ['caixa', 'Caixa', 'rep_caixa', tipoCaixa, 'Aberta ou danificada', h => (h.tipo === 'HE' ? 'caixas (2)' : 'caixa')],
  ['lacre', 'Lacre', '', tipoLacre, 'Sem lacre', () => 'lacre'],
  ['tampao', 'Tampão', 'rep_tampao', () => tipoHid(/tamp[aã]o/i, 'Falta ou dano no tampão'), 'Falta ou dano'],
  ['vazamento', 'Vazamento', '', () => tipoHid(/vazamento/i, 'Vazamento no hidrante'), 'Vazando'],
];
const stepper = (act, attr, k, nome, t = esc(nome)) => `<div class="stp"><button type="button" data-act="${act}Menos" data-${attr}k="${k}" aria-label="Diminuir ${t}">−</button><input class="in" data-${attr}q="${k}" inputmode="numeric" pattern="[0-9]*" maxlength="2" placeholder="0" aria-label="${t}"><button type="button" data-act="${act}Mais" data-${attr}k="${k}" aria-label="Aumentar ${t}">+</button></div>`;
const MED = [['25', '2½"'], ['15', '1½"']];
// a medida que este hidrante usa: a do último recolhimento conhecido dele; sem registro, 2½" (quase nove em cada dez)
const medidaHid = c => { const u = [...S.recolh.values()].filter(x => x.hidrante === c && (x.rec_15 || x.rec_25)).sort((a, b) => (a.feito_em < b.feito_em ? 1 : -1))[0]; return u && u.rec_15 > u.rec_25 ? '15' : '25'; };
function recolherHid(c) {
  const h = S.hid.get(c); if (!h) return;
  const e = hidE(c), antes = e.rec + e.rep;
  S.rc = {cod: c, q: {rec_15: 0, rec_25: 0, rep_15: 0, rep_25: 0}, m: {rep_storz: 0, rep_esguicho: 0, rep_tampao: 0, rep_caixa: 0}, antes, med: medidaHid(c), falta: new Set(), dig: false};
  sheet(cab('Teste hidrostático ' + cicloHid().slice(0, 4), h.codigo) +
    `<p class="onde">${esc(h.localizacao || 'Localização não informada')}</p><p class="note" style="margin:-10px 0 14px">${qtdM(h.mangueiras)} no cadastro${antes ? ` · ${antes} já registrada${antes === 1 ? '' : 's'} neste ciclo` : ''}</p>` +
    `<div id="dz"></div><div id="rcMang"></div>` +
    `<div id="rcDig" class="hide"><div class="qlist">${CAMPOS_RECOLH.map(([k, t]) => `<div class="qi"><div><b>${t}</b></div>${stepper('rc', 'r', k, t)}</div>`).join('')}</div></div>` +
    `<div id="rcFalta" class="hide"><div class="fld"><label for="rcJust" id="rcFaltaTx"></label><textarea class="in" id="rcJust" rows="2" maxlength="500"></textarea></div></div>` +
    `<div class="fld"><label for="rcObs">Observação (opcional)</label><textarea class="in" id="rcObs" rows="2" maxlength="500"></textarea></div>` +
    `<div class="fim-f"><p class="note" id="rcTx" aria-live="polite"></p><button class="pri" type="button" data-act="salvarRecolh" id="rcSalvar">Registrar teste</button></div>`); // o que está sendo registrado fica sempre à vista, junto do botão
  desenhoTeste(h); rcAtualizar();
}
const rcCheio = () => Math.max(S.hid.get(S.rc.cod).mangueiras - S.rc.antes, 0); // quantas ainda cabem neste ciclo
const rcSoma = () => Object.values(S.rc.q).reduce((a, n) => a + n, 0);
function rcTodas() { // um toque: todas recolhidas na medida escolhida
  const r = S.rc; vibrar(12); r.q = {rec_15: 0, rec_25: 0, rep_15: 0, rep_25: 0}; r.q['rec_' + r.med] = rcCheio(); r.dig = false; S.sujo = true; rcAtualizar();
}
function rcMedida(m) { const r = S.rc, n = r.q['rec_' + r.med]; r.med = m; if (!r.dig && n) { r.q = {rec_15: 0, rec_25: 0, rep_15: 0, rep_25: 0}; r.q['rec_' + m] = n; } rcAtualizar(); }
function rcDigitar() { const r = S.rc; r.dig = !r.dig; rcAtualizar(); if (r.dig) $('rcDig').scrollIntoView({block: 'center', behavior: semMovimento() ? 'auto' : 'smooth'}); }
function desenhoTeste(h) {
  if (!DZ) { // sem o desenho, a lista de peças
    $('dz').innerHTML = `<div class="qlist">${MAT_HID.map(([k, t]) => `<div class="qi"><div><b>${t}</b><small>Repostas, máximo ${maxMat(h, k)}</small></div>${stepper('mt', 'm', k, t)}</div>`).join('')}</div>` +
      `<div class="checks" id="rcPecas">${PECAS.map(([k, t, , , f]) => `<label class="ck"><input type="checkbox" value="${k}">${t}: ${f.toLowerCase()}</label>`).join('')}</div>`;
    S.dz = {pinta: () => {}}; return;
  }
  const r = S.rc, peca = k => PECAS.find(p => p[0] === k), por = (k, n) => () => { const p = peca(k); vibrar(12); if (n) r.m[p[2]] = n; else r.falta.add(k); S.sujo = true; rcAtualizar(); };
  const mais = {};
  for (const [k, , mat, , f] of PECAS) if (mat) { const n = maxMat(h, mat); mais[k] = Object.assign({so: true, acoes: n > 1 ? [[f, por(k, 0)]] : [['Repus', por(k, 1)], [f, por(k, 0)]]}, n > 1 ? {num: ['Repus', n, i => por(k, i)()]} : {}); }
  const Q = DZ.quadro($('dz'), {
    def: DZ.defHid(), svg: DZ.hidrante({mangueiras: h.mangueiras}), itens: [['mangueira', 'mangueira', 'Mangueira'], ...PECAS.map(([k, t]) => [k, k, t])], mais,
    ler: k => {
      if (k === 'mangueira') { const n = rcSoma(), falta = rcCheio() - n, rec = r.q.rec_15 + r.q.rec_25; return !n ? {e: '', s: ''} : falta ? {e: 'ruim', s: falta === 1 ? 'falta 1' : 'faltam ' + falta} : {e: 'certo', s: rec ? plural(rec, 'recolhida', 'recolhidas') : plural(n, 'reposta', 'repostas')}; }
      const p = peca(k), n = p[2] ? r.m[p[2]] : 0; return r.falta.has(k) ? {e: 'ruim', s: p[4].toLowerCase()} : n ? {e: 'certo', s: n > 1 ? n + ' repostas' : 'reposta'} : {e: '', s: ''};
    },
    tocar: k => {
      if (k === 'mangueira') return rcSoma() || r.dig ? rcDigitar() : rcTodas();
      const p = peca(k); if (p[2] && r.m[p[2]]) { r.m[p[2]] = 0; return rcAtualizar(); }
      if (r.falta.has(k)) { r.falta.delete(k); return rcAtualizar(); }
      por(k, 0)();
    },
    classe: () => ({teste: true}),
    rolos: () => { const q = r.q, foi = r.antes + q.rec_15 + q.rec_25, nova = q.rep_15 + q.rep_25; return i => (i < foi ? 'foi' : i < foi + nova ? 'nova' : ''); },
  });
  S.dz = Q;
}
function rcQtd(k, v) {
  const r = S.rc; if (!r) return;
  const h = S.hid.get(r.cod);
  const outros = Object.entries(r.q).filter(([c]) => c !== k).reduce((a, [, n]) => a + n, 0);
  const max = Math.max(0, h.mangueiras - r.antes - outros);
  const pedido = Math.max(0, parseInt(v, 10) || 0);
  if (pedido > max) toast(`O ${h.codigo} tem ${qtdM(h.mangueiras)} no cadastro. Recolhidas e repostas somadas não passam disso.`, 4000);
  r.q[k] = Math.min(pedido, max);
  const inp = document.querySelector(`[data-rq="${k}"]`);
  if (inp && inp.value !== (r.q[k] ? String(r.q[k]) : '')) inp.value = r.q[k] || '';
  rcAtualizar();
}
function mtQtd(k, v) {
  const r = S.rc; if (!r) return;
  const h = S.hid.get(r.cod), max = maxMat(h, k), pedido = Math.max(0, parseInt(v, 10) || 0);
  if (pedido > max) toast(`O ${h.codigo} leva no máximo ${max} ${MAT_HID.find(m => m[0] === k)[max === 1 ? 2 : 3]}.`, 4000);
  r.m[k] = Math.min(pedido, max);
  const inp = document.querySelector(`[data-mq="${k}"]`);
  if (inp && inp.value !== (r.m[k] ? String(r.m[k]) : '')) inp.value = r.m[k] || '';
  rcAtualizar();
}
const rcFalta = () => Math.max(rcCheio() - rcSoma(), 0);
const rcProblemas = () => PECAS.filter(([k]) => S.rc.falta.has(k)); // peças marcadas com falta ou dano
function rcAtualizar() {
  const r = S.rc; if (!r || !$('rcMang')) return;
  const h = S.hid.get(r.cod), cabe = rcCheio(), rec = r.q.rec_15 + r.q.rec_25, rep = r.q.rep_15 + r.q.rep_25, falta = rcFalta(), pr = rcProblemas(), bt = $('rcSalvar');
  const mat = MAT_HID.filter(([k]) => r.m[k]).map(([k, , u, v]) => r.m[k] + ' ' + (r.m[k] === 1 ? u : v)), dito = rec + rep > 0 || r.dig || (!cabe && (mat.length > 0 || pr.length > 0));
  const med = MED.filter(([k]) => r.q['rec_' + k] || r.q['rep_' + k]).map(m => m[1]).join(' e ');
  $('rcMang').innerHTML = !cabe ? `<p class="feita"><span class="st ok"><i>${CK}</i></span>${h.mangueiras ? 'Mangueiras deste ciclo já registradas' : 'Sem mangueiras no cadastro'}</p>`
    : (r.dig ? '' : `<div class="rc-m"><div class="seg sg2" role="group" aria-label="Medida da mangueira">${MED.map(([k, t]) => `<button type="button" data-act="rcMed" data-m="${k}" class="${r.med === k ? 'on' : ''}" aria-pressed="${r.med === k}">${t}</button>`).join('')}</div>` +
      (rec === cabe ? `<p class="feita"><span class="st ok"><i>${CK}</i></span>${cabe > 1 ? `As ${cabe} recolhidas` : 'Recolhida'}</p>` : `<button type="button" class="pri" data-act="rcTodas">${cabe > 1 ? `Recolhi as ${cabe}` : 'Recolhi a mangueira'}</button>`) + '</div>') +
      `<button type="button" class="link" data-act="rcDig" aria-expanded="${r.dig}">${r.dig ? 'Fechar as quantidades' : 'Outra quantidade ou reposição'}</button>`;
  $('rcDig').classList.toggle('hide', !r.dig);
  for (const k of Object.keys(r.q)) { const i = document.querySelector(`[data-rq="${k}"]`); if (i && document.activeElement !== i) i.value = r.q[k] || ''; }
  $('rcFalta').classList.toggle('hide', !falta || !(rec + rep || r.cobra));
  if (falta) $('rcFaltaTx').textContent = `${falta === 1 ? 'Falta' : 'Faltam'} ${qtdM(falta)}. Justificativa (obrigatória)`;
  bt.classList.toggle('hide', !dito); bt.parentElement.classList.toggle('fixa', dito); bt.classList.toggle('verde', !falta && !pr.length);
  bt.textContent = falta ? 'Registrar teste incompleto' : pr.length ? `Registrar teste e ${plural(pr.length, 'problema', 'problemas')}` : 'Tudo em ordem: registrar teste';
  $('rcTx').textContent = !dito ? (mat.length || pr.length ? 'Falta dizer as mangueiras recolhidas.' : 'Repôs ou falta alguma peça? Toque nela.') : [rec + rep ? [rec ? plural(rec, 'recolhida', 'recolhidas') : '', rep ? plural(rep, 'reposta', 'repostas') : ''].filter(Boolean).join(' e ') + (med ? ' de ' + med : '') : '', mat.length ? 'Reposto: ' + mat.join(', ') : '',
    pr.length ? 'Abre irregularidade: ' + pr.map(p => p[3]()).join(', ') : 'Em ordem: ' + PECAS.filter(p => p[5]).map(p => p[5](h)).join(', ')].filter(Boolean).join('. ') + '.';
  if (S.dz) S.dz.pinta();
}
async function salvarRecolh(btn) {
  const r = S.rc; if (!r) return;
  const h = S.hid.get(r.cod), falta = rcFalta(), pr = rcProblemas();
  const just = ($('rcJust').value || '').trim(), obs = ($('rcObs').value || '').trim();
  const temMang = Object.values(r.q).some(Boolean), temMat = Object.values(r.m).some(Boolean);
  if (!falta && !temMang && !temMat && !pr.length) { toast('Nada a registrar: mangueiras completas e nenhum material reposto.'); return; }
  if (falta && !just) { r.cobra = true; rcAtualizar(); toast(`${falta === 1 ? 'Falta' : 'Faltam'} ${qtdM(falta)}. Escreva a justificativa.`); $('rcJust').focus(); return; }
  ocupado(btn, true, 'Salvando…');
  const agora = new Date().toISOString(), conforme = !falta && !pr.length, itens = [];
  const x = falta || temMang || temMat ? Object.assign({id: uuid(), hidrante: h.codigo, ciclo: cicloHid()}, r.q, r.m, {conforme, esperado: h.mangueiras, faltantes: falta, justificativa: falta ? just : null, obs: obs || null, inspetor: S.user.email, feito_em: agora, pendente: true}) : null;
  const irr = pr.length ? {id: uuid(), hidrante: h.codigo, tipos: pr.map(p => p[3]()), comentario: 'Conferência do teste hidrostático', feito_em: agora} : null;
  try {
    if (x) itens.push(await enfileirar('recolh', Object.assign({id: x.id, hidrante: x.hidrante}, r.q, r.m, {conforme, justificativa: x.justificativa, obs: x.obs, feito_em: agora}), DESFAZER_MS));
    if (irr) itens.push(await enfileirar('irreg', irr, DESFAZER_MS));
  } catch (e) { await tirarDaFila(itens); ocupado(btn, false); toast('Não foi possível salvar no aparelho: ' + e.message); return; }
  if (x) S.recolh.set(x.id, x);
  if (irr) S.irreg.set(irr.id, Object.assign({}, irr, {tem_foto: false, resolvida: false, inspetor: S.user.email, origem: 'app', pendente: true}));
  invalidarHid(); salvarHid(); S.rc = null;
  registradoHid({nome: h.codigo, itens, tira: async () => { if (x) S.recolh.delete(x.id); if (irr) S.irreg.delete(irr.id); invalidarHid(); await salvarHid(); }}, `${h.codigo}: ${x ? 'teste registrado' : 'problema registrado'}${conforme ? ', conforme' : ''}`);
}

/* Monitor das reposições do ciclo (filtros de área e grupo valem aqui também) */
const MON_COLS = [['mang', 'Mangueiras', x => (x.rep_15 || 0) + (x.rep_25 || 0), 'Mang.']].concat(MAT_HID.map(([k, t]) => [k, t, x => x[k] || 0, t.split(' ')[k === 'rep_storz' ? 1 : 0]]));
function vReposicoes(hs) {
  const cods = new Set(hs.map(h => h.codigo));
  const vis = [];
  for (const [c, e] of hidIndice()) if (cods.has(c)) vis.push(...e.visitas);
  const tot = MON_COLS.map(([, , f]) => vis.reduce((a, x) => a + f(x), 0));
  // conformidade pela última visita com conferência
  let conf = 0, conferidos = 0;
  for (const h of hs) { const u = hidE(h.codigo).visitas.find(x => typeof x.conforme === 'boolean'); if (u) { conferidos++; if (u.conforme) conf++; } }
  const porArea = {};
  vis.forEach(x => { const a = (S.hid.get(x.hidrante) || {}).area || 'Área não informada'; const l = porArea[a] || (porArea[a] = MON_COLS.map(() => 0)); MON_COLS.forEach(([, , f], i) => { l[i] += f(x); }); });
  const areasL = Object.entries(porArea).filter(([, l]) => l.some(Boolean)).sort((a, b) => b[1].reduce((p, q) => p + q, 0) - a[1].reduce((p, q) => p + q, 0));
  const recentes = vis.filter(x => MON_COLS.some(([, , f]) => f(x))).sort((a, b) => (a.feito_em < b.feito_em ? 1 : -1)).slice(0, 12);
  const txRep = x => MON_COLS.map(([k, t, f]) => { const n = f(x); if (!n) return ''; const m = MAT_HID.find(z => z[0] === k); return n + ' ' + (m ? (n === 1 ? m[2] : m[3]) : (n === 1 ? 'mangueira' : 'mangueiras')); }).filter(Boolean).join(' · ');
  let h = `<div class="kpis">${MON_COLS.map(([, t], i) => `<div class="kpi"><b>${tot[i]}</b><span>${t}</span></div>`).join('')}<div class="kpi"><b>${conf}</b><span>Conformes de ${conferidos} conferidos</span></div></div>`;
  h += `<h3 class="sh3">Por área</h3>` + (areasL.length ? `<div class="tbw"><table class="tb"><thead><tr><th>Área</th>${MON_COLS.map(([, t, , c]) => `<th class="n" title="${t}">${c}</th>`).join('')}</tr></thead><tbody>` +
    areasL.map(([a, l]) => `<tr><td>${esc(a)}</td>${l.map(n => `<td class="n">${n || ''}</td>`).join('')}</tr>`).join('') +
    `</tbody><tfoot><tr><td>Total</td>${tot.map(n => `<td class="n">${n}</td>`).join('')}</tr></tfoot></table></div>` : `<div class="empty">Nenhuma reposição neste ciclo.</div>`);
  if (recentes.length) h += `<h3 class="sh3">Últimas reposições</h3><div class="list">${recentes.map(x => `<button type="button" class="row hrow" data-hid="${esc(x.hidrante)}"><span class="le">${esc(x.hidrante)}</span><span><span class="t1">${esc(txRep(x))}</span><span class="sub">${fDataHora(x.feito_em)} · ${x.inspetor === 'planilha' ? 'AppSheet' : esc(nomeDe(x.inspetor))}</span></span><span class="r">${x.pendente ? '<span class="q">na fila</span>' : ''}</span></button>`).join('')}</div>`;
  return h;
}

/* ------------------------------------------------------------------ hidrante pelo desenho ou pelo nome (1.24)
   A ficha já abre no desenho. O que está aberto vem em vermelho, com a data, e um toque marca como corrigido. Como sempre, a
   irregularidade só fecha com todos os itens dela corrigidos (regra do Samuel, 22/12; vale também no banco). */
function itensHid(c, rel) { // [{k: valor da caixa, t: tipo, ab: irregularidades abertas com ele, on: já vem marcado}]
  const L = [], pre = problemasDe(rel).map(tipoRelHid);
  for (const i of hidE(c).irreg) for (const t of i.tipos.length ? i.tipos : ['']) {
    const x = t && !EXIGE_TEXTO(t) && L.find(y => y.t === t);
    if (x) x.ab.push(i); else L.push({k: t + '|' + i.id, t, ab: [i], on: true});
  }
  for (const t of S.hidTipos.length ? S.hidTipos : ['Outro (ver comentário)']) if (pre.includes(t) || EXIGE_TEXTO(t) || !L.some(x => x.t === t)) L.push({k: t, t, ab: [], on: pre.includes(t)});
  return L;
}
const nomeItemHid = x => (x.t && !(x.ab.length && EXIGE_TEXTO(x.t)) ? x.t : (x.ab[0].comentario || x.t || 'Não conforme, sem item informado'));
const desdeHid = x => fData(x.ab.map(i => i.feito_em).sort()[0]).slice(0, 5);
function formHidReg(c, rel) { // rel: relatos da área que este registro confirma (já vem com os itens marcados)
  const com = rel.length ? 'Relato da área: ' + rel.map(x => x.problemas.join(', ') + (x.detalhe ? ' (' + x.detalhe + ')' : '')).join(' · ') : '';
  S.foto = null; S.irrRel = rel.map(x => x.id); S.hi = itensHid(c, rel);
  return `<div id="det"><h3 class="sh3">Problemas</h3>${rel.length ? '<p class="note" style="margin:-4px 0 10px">Ao registrar, o relato da área fica confirmado.</p>' : ''}${abasNc()}` +
    `<div class="checks nomes">${S.hi.map(x => `<label class="ck"><input type="checkbox" value="${esc(x.k)}"${x.on ? ' checked' : ''}${x.ab.length ? ' data-ab="1"' : ''}><span>${esc(nomeItemHid(x))}${x.ab.length ? `<small>Em aberto desde ${desdeHid(x)}</small>` : ''}</span></label>`).join('')}</div>` +
    `<div id="irNovo" class="hide"><div class="fld"><label for="irCom">Comentário (opcional)</label><textarea class="in" id="irCom" rows="2" maxlength="1000">${esc(com.slice(0, 1000))}</textarea></div>` +
    `<span class="lb">Foto (opcional)</span><div class="photo"><label class="sec" style="margin:0;display:inline-flex;align-items:center;color:var(--ink)">Tirar ou escolher foto<input id="foto" type="file" accept="image/*" capture="environment" class="hide"></label><span id="fotoPrev"></span></div></div>` +
    `<button class="pri fixo hide" type="button" data-act="salvarIrreg" id="salvarIrr" data-cod="${esc(c)}">Registrar</button></div>`;
}
function contaHid(c) { // o que mudou na ficha: problemas novos, irregularidades que fecham e as que ficaram pela metade
  const L = S.hi.map(x => Object.assign({}, x, {on: caixaNc(x.k).checked})), certo = x => x.ab.length && !x.on, ab = hidE(c).irreg;
  const itens = i => L.filter(x => x.ab.includes(i)), fecha = ab.filter(i => itens(i).every(certo)), meio = ab.filter(i => !fecha.includes(i) && itens(i).some(certo));
  return {novos: L.filter(x => !x.ab.length && x.on), fecha, meio, falta: meio.flatMap(i => itens(i).filter(x => x.on)), resta: ab.length - fecha.length};
}
function desenhoHid(h) {
  const it = k => S.hi.find(x => x.k === k), soTexto = k => EXIGE_TEXTO(it(k).t) || !it(k).t;
  const Q = DZ && DZ.quadro($('dz'), {
    def: DZ.defHid(), svg: DZ.hidrante({mangueiras: h.mangueiras}), itens: S.hi.map(x => [x.k, soTexto(x.k) ? '' : DZ.parteHid(x.t), soTexto(x.k) ? (x.ab.length ? corta(nomeItemHid(x), 34) : 'Outro problema') : nomeIrr(x.t), nomeItemHid(x)]),
    ler: k => { const x = it(k), on = caixaNc(k).checked; return x.ab.length ? (on ? {e: 'ruim', s: 'desde ' + desdeHid(x)} : {e: 'certo', s: 'corrigido'}) : {e: on ? 'ruim' : '', s: ''}; },
    tocar: k => { vibrar(12); caixaNc(k).click(); },
  });
  S.dz = {pinta: () => {
    if (Q) Q.pinta();
    const {novos, fecha, meio, falta, resta} = contaHid(h.codigo), n = novos.length, bt = $('salvarIrr'), m = $('ncSel');
    $('irNovo').classList.toggle('hide', !n); bt.classList.toggle('hide', !n && !fecha.length && !meio.length); bt.disabled = !!meio.length; bt.classList.toggle('verde', !n && !resta);
    bt.textContent = n ? `Registrar ${plural(n, 'problema', 'problemas')}${fecha.length ? ' e a correção' : ''}` : resta ? 'Registrar correção' : 'Tudo corrigido: registrar';
    if (m) m.textContent = meio.length ? `Falta corrigir: ${falta.map(nomeItemHid).join(', ')}. A irregularidade só fecha com todos os itens dela.` : n ? novos.map(nomeItemHid).join('. ') + '.' : fecha.length ? '' : 'Toque na parte com problema, no desenho ou no nome.' + (S.hi.some(x => x.ab.length) ? ' O vermelho está em aberto: toque se já foi corrigido.' : '');
  }};
  (DZ ? $('dz') : document.querySelector('#det .nomes')).insertAdjacentHTML(DZ ? 'beforeend' : 'afterend', '<p class="note" id="ncSel" aria-live="polite"></p>');
  if (DZ) mostrarNc(); else S.dz.pinta();
}
const corta = (t, n) => (t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t);
// problemas novos viram uma irregularidade; as que tiveram todos os itens corrigidos fecham. Dá para desfazer por 5 segundos
async function salvarIrreg(c, btn) {
  const {novos, fecha, meio} = contaHid(c), tipos = novos.map(x => x.t); if (meio.length || (!novos.length && !fecha.length)) return;
  const com = ($('irCom').value || '').trim();
  if (!com && tipos.some(EXIGE_TEXTO)) { toast('Escreva no comentário o que está irregular.'); $('irCom').focus(); return; }
  ocupado(btn, true, 'Salvando…');
  const agora = new Date().toISOString(), itens = [], nova = tipos.length ? {id: uuid(), hidrante: c, tipos, comentario: com || null, feito_em: agora} : null;
  try {
    for (const i of fecha) itens.push(await enfileirar('irreg_ok', {id: i.id, hidrante: c, acoes: i.tipos.slice(), feito_em: agora}, DESFAZER_MS));
    if (nova) itens.push(await enfileirar('irreg', Object.assign({}, nova, S.foto ? {foto: S.foto} : {}, S.irrRel.length ? {relatos: S.irrRel} : {}), DESFAZER_MS));
  } catch (e) { await tirarDaFila(itens); ocupado(btn, false); toast('Não foi possível salvar no aparelho: ' + e.message); return; }
  fecha.forEach(i => S.irreg.delete(i.id));
  if (nova) S.irreg.set(nova.id, Object.assign({}, nova, {tem_foto: !!S.foto, resolvida: false, inspetor: S.user.email, origem: 'app', pendente: true}));
  S.foto = null; invalidarHid(); salvarHid();
  registradoHid({nome: c, itens, tira: async () => { fecha.forEach(i => S.irreg.set(i.id, i)); if (nova) S.irreg.delete(nova.id); invalidarHid(); await salvarHid(); }},
    c + (nova ? ': ' + plural(tipos.length, 'problema registrado', 'problemas registrados') : ' corrigido'));
}
function registradoHid(g, txt) { vibrar(20); fecharSheet(); render(); barra(txt + (S.online ? '' : ', salvo no aparelho'), g, () => { render(); abrirHid(g.nome); }); }

/* Código do hidrante novo: a pessoa escolhe o tipo e digita só o número (pedido do Samuel, 23/12). HI-024A e HE-146 (REDE VELHA): igual ao criar_hidrante do banco */
const COMP_HID = ['A', 'B', 'REDE NOVA', 'REDE VELHA'];
function codHid() {
  const num = $('hNum').value.replace(/^0+/, ''), comp = $('hComp').value.toUpperCase().replace(/[^A-ZÀ-Ý0-9 ./-]/g, ' ').replace(/\s+/g, ' ').trim();
  const cod = $('hTipo').value + '-' + (num && num.padStart(3, '0')) + (!comp ? '' : /^[A-Z]$/.test(comp) ? comp : ' (' + comp + ')');
  return {num, cod, igual: num && [...S.hid.values()].find(h => normCod(h.codigo) === normCod(cod))};
}
function previaCod() {
  const {cod, igual} = codHid();
  $('hPrev').innerHTML = esc(cod) + (igual ? ` <small class="red">já existe${igual.ativo === false ? ', desativado' : ''}</small>` : '');
}
/* Cadastro do hidrante: dados, GPS e foto */
function formHid(h, novo) {
  const g = S.hf.gps, trava = !novo && !isAdmin() ? ' disabled' : ''; // o tipo define quantas mangueiras faltam no teste: só o Admin muda
  const grupo = `<div class="fld"><label for="hGrupo">Grupo</label><select class="in" id="hGrupo"><option value="">Sem grupo</option>${['G1', 'G2', 'G3', 'G4'].map(x => `<option${h.grupo === x ? ' selected' : ''}>${x}</option>`).join('')}</select></div>`;
  return `<div class="grid2"><div class="fld"><label for="hTipo">Tipo</label><select class="in" id="hTipo"${trava}>${[['HI', 'Interno (HI)'], ['HE', 'Externo (HE)']].map(([v, t]) => `<option value="${v}"${h.tipo === v ? ' selected' : ''}>${t}</option>`).join('')}</select>${trava ? '<p class="note">Só o Admin altera.</p>' : ''}</div>` +
    (!novo ? grupo + '</div>' : `<div class="fld"><label for="hNum">Número</label><input class="in" id="hNum" inputmode="numeric" autocomplete="off" maxlength="4"></div></div>` +
      `<div class="fld"><label for="hComp">Complemento (opcional): letra ou rede</label><input class="in" id="hComp" list="dlComp" autocapitalize="characters" autocomplete="off" maxlength="25"><datalist id="dlComp">${COMP_HID.map(x => `<option value="${x}">`).join('')}</datalist></div>` +
      `<div class="hprev"><span>Código</span><b id="hPrev" aria-live="polite">HI-</b></div>` + grupo) +
    `<div class="fld"><label for="hArea2">Área</label><input class="in" id="hArea2" list="dlHAreas" value="${esc(h.area || '')}"><datalist id="dlHAreas">${areasHid().map(a => `<option value="${esc(a)}">`).join('')}</datalist></div>` +
    `<div class="fld"><label for="hLoc">Localização</label><input class="in" id="hLoc" value="${esc(h.localizacao || '')}"></div>` +
    `<span class="lb">Localização GPS</span><div class="gps"><span id="hGps">${g ? `${fCoord(g.lat)}, ${fCoord(g.lng)} · ±${g.precisao_m} m` : h.lat != null ? `${fCoord(h.lat)}, ${fCoord(h.lng)}${h.precisao_m ? ' · ±' + h.precisao_m + ' m' : ''}` : 'Não registrada'}</span>` +
    `<button class="sec" type="button" data-act="capturarGps">${h.lat != null || g ? 'Capturar de novo' : 'Capturar localização'}</button></div>` +
    `<p class="note" style="margin:-8px 0 14px">Em frente ao hidrante, com o GPS do aparelho ligado.</p>` +
    `<span class="lb">Foto do hidrante</span><div class="photo"><label class="sec" style="margin:0;display:inline-flex;align-items:center;color:var(--ink)">${h.tem_foto ? 'Trocar foto' : 'Tirar ou escolher foto'}<input id="hFotoCad" type="file" accept="image/*" capture="environment" class="hide"></label><span id="hFotoPrev">${S.hf.foto ? `<img src="${S.hf.foto}" alt="Foto nova">` : ''}</span></div>` +
    `<div class="fld"><label for="hObs">Observação (opcional)</label><textarea class="in" id="hObs" rows="2" maxlength="300">${esc(h.obs || '')}</textarea></div>` +
    (!novo && ehGestor() ? `<label class="ck" style="margin-bottom:16px"><input type="checkbox" id="hAtivo"${h.ativo !== false ? ' checked' : ''}>Hidrante ativo (desmarque se o hidrante deixou de existir)</label>` : '');
}
function lerFormHid() {
  return {tipo: $('hTipo').value, grupo: $('hGrupo').value || '', area: $('hArea2').value.trim().replace(/\s+/g, ' ').toUpperCase(), localizacao: $('hLoc').value.trim().replace(/\s+/g, ' '), mangueiras: $('hTipo').value === 'HE' ? 4 : 2, obs: $('hObs').value.trim()};
}
function editarHid(c) {
  const h = S.hid.get(c); if (!h) return;
  S.hf = {cod: c, gps: null, foto: null};
  sheet(cab('Editar cadastro', h.codigo) + formHid(h, false) +
    `<button class="pri" type="button" data-act="salvarHid">Salvar alterações</button>`);
}
function fotoGpsHid(c) {
  const h = S.hid.get(c); if (!h) return;
  S.hf = {cod: c, gps: null, foto: null, so: true};
  const gpsTx = h.lat != null ? `${fCoord(h.lat)}, ${fCoord(h.lng)}${h.precisao_m ? ' · ±' + h.precisao_m + ' m' : ''}` : 'Não registrada';
  sheet(cab('Registro fotográfico', h.codigo) +
    (h.tem_foto ? `<div class="hfoto" id="hFoto"><p class="note">Carregando foto…</p></div>` : '') +
    `<span class="lb">Foto do hidrante</span><div class="photo"><label class="sec" style="margin:0;display:inline-flex;align-items:center;color:var(--ink)">${h.tem_foto ? 'Trocar foto' : 'Tirar ou escolher foto'}<input id="hFotoCad" type="file" accept="image/*" capture="environment" class="hide"></label><span id="hFotoPrev"></span></div>` +
    `<span class="lb">Localização GPS</span><div class="gps"><span id="hGps">${gpsTx}</span><button class="sec" type="button" data-act="capturarGps">${h.lat != null ? 'Capturar de novo' : 'Capturar localização'}</button></div>` +
    `<p class="note" style="margin:-4px 0 18px">Em frente ao hidrante, com o GPS do aparelho ligado.</p>` +
    `<button class="pri" type="button" data-act="salvarFotoGps">Salvar</button>`);
  if (h.tem_foto) carregarFotoHid(h);
}
async function salvarFotoGps(btn) {
  const c = S.hf && S.hf.cod; if (!S.hid.get(c)) return;
  const mud = {};
  if (S.hf.gps) Object.assign(mud, S.hf.gps);
  if (S.hf.foto) mud.foto = S.hf.foto;
  if (!Object.keys(mud).length) { toast('Tire a foto ou capture a localização antes de salvar.'); return; }
  return gravarHid(c, mud, btn);
}
function novoHid() {
  if (!S.online) { toast('Cadastrar hidrante precisa de sinal, para não repetir o código.'); return; }
  S.hf = {cod: null, gps: null, foto: null};
  sheet(cab('Cadastro', 'Novo hidrante') + formHid({tipo: 'HI', mangueiras: 2}, true) + `<button class="pri" type="button" data-act="criarHid">Cadastrar hidrante</button>`);
}
function capturarGps(btn) {
  if (!navigator.geolocation) { toast('Este aparelho não oferece localização.'); return; }
  ocupado(btn, true, 'Localizando…');
  navigator.geolocation.getCurrentPosition(p => {
    ocupado(btn, false);
    if (!S.hf || !$('hGps')) return;
    const g = {lat: +p.coords.latitude.toFixed(7), lng: +p.coords.longitude.toFixed(7), precisao_m: Math.round(p.coords.accuracy)};
    S.hf.gps = g;
    $('hGps').textContent = `${fCoord(g.lat)}, ${fCoord(g.lng)} · ±${g.precisao_m} m`;
    btn.textContent = 'Capturar de novo';
    toast(g.precisao_m > 30 ? `Precisão de ${g.precisao_m} m. Se puder, vá para um lugar aberto e capture de novo.` : 'Localização capturada.', 4000);
  }, err => {
    ocupado(btn, false);
    toast(err.code === 1 ? 'Localização bloqueada. Permita a localização para este app nas configurações do navegador.' : 'Não foi possível obter a localização. Tente em um lugar aberto.', 5000);
  }, {enableHighAccuracy: true, timeout: 20000, maximumAge: 0});
}
async function salvarHidForm(btn) {
  const c = S.hf && S.hf.cod, h = S.hid.get(c); if (!h) return;
  const f = lerFormHid(); if (!f) return;
  if (!f.area || !f.localizacao) { toast('Preencha área e localização.'); return; }
  const mud = {};
  for (const [k, v] of Object.entries(f)) { const atual = h[k] == null ? '' : String(h[k]); if (atual !== String(v)) mud[k] = v; }
  if (S.hf.gps) Object.assign(mud, S.hf.gps);
  const at = $('hAtivo') ? $('hAtivo').checked : undefined;
  if (at !== undefined && at !== (h.ativo !== false)) {
    if (!at && S.confDesativarHid !== c) { S.confDesativarHid = c; toast('Toque em Salvar de novo para confirmar a desativação do ' + c + '.', 4000); return; }
    S.confDesativarHid = null; mud.ativo = at;
  }
  if (S.hf.foto) mud.foto = S.hf.foto;
  if (!Object.keys(mud).length) { fecharSheet(); return; }
  return gravarHid(c, mud, btn);
}
async function gravarHid(c, mud, btn) {
  const h = S.hid.get(c), so = !!(S.hf && S.hf.so);
  ocupado(btn, true, 'Salvando…');
  const novo = Object.assign({}, h);
  for (const [k, v] of Object.entries(mud)) if (k !== 'foto') novo[k] = v === '' ? null : v;
  if (mud.foto) { novo.tem_foto = true; novo.foto_em = new Date().toISOString(); await kv.set('fh:' + c, {em: novo.foto_em, foto: mud.foto}).catch(() => {}); }
  try { await enfileirar('hid', Object.assign({codigo: c}, mud)); }
  catch (e) { ocupado(btn, false); toast('Não foi possível salvar no aparelho: ' + e.message); return; }
  S.hid.set(c, novo); invalidarHid(); salvarHid(); S.hf = null;
  fecharSheet(); render();
  if (novo.ativo !== false) abrirHid(c);
  toast((mud.ativo === false ? c + ' desativado. ' : so ? 'Registro salvo. ' : 'Cadastro salvo. ') + (S.online ? 'Enviando…' : 'Será enviado quando o sinal voltar.'));
  sincronizar();
}
async function criarHid(btn) {
  const f = lerFormHid(); if (!f) return;
  const {num, cod, igual} = codHid();
  if (!num) { toast('Informe o número do hidrante.'); return; }
  if (igual) { toast('Já existe o hidrante ' + igual.codigo + (igual.ativo === false ? ' (desativado)' : '') + '.'); return; }
  if (!f.area || !f.localizacao) { toast('Preencha área e localização.'); return; }
  const p = Object.assign({codigo: cod}, f, S.hf.gps || {});
  if (S.hf.foto) p.foto = S.hf.foto;
  ocupado(btn, true, 'Cadastrando…');
  try {
    const r = await rpc('criar_hidrante', {p_token: S.token, p}, 60000);
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    S.hid.set(r.hidrante.codigo, r.hidrante);
    if (p.foto) await kv.set('fh:' + r.hidrante.codigo, {em: r.hidrante.foto_em, foto: p.foto}).catch(() => {});
    invalidarHid(); salvarHid(); S.hf = null;
    fecharSheet(); render(); abrirHid(r.hidrante.codigo);
    toast(r.hidrante.codigo + ' cadastrado.');
  } catch (e) {
    ocupado(btn, false);
    toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo quando a conexão voltar.' : /Could not find the function|schema cache/i.test(e.message) ? 'O banco ainda não tem a atualização dos hidrantes.' : msgErro(e.message));
  }
}

/* Recebe os hidrantes do servidor (completo na 1ª vez, depois só o que mudou) */
function receberHid(r, completo) {
  if (r.hidrantes === undefined) { S.hidSemBanco = true; return; }
  S.hidSemBanco = false;
  const pendRec = new Set(S.fila.filter(f => f.tipo === 'recolh').map(f => f.dados.id));
  const pendIrr = new Set(S.fila.filter(f => f.tipo === 'irreg').map(f => f.dados.id));
  const resolvendo = new Set(S.fila.filter(f => f.tipo === 'irreg_ok').map(f => f.dados.id));
  if (completo) {
    S.hid = new Map();
    for (const [id, x] of S.recolh) if (!x.pendente) S.recolh.delete(id);
    for (const [id, x] of S.irreg) if (!x.pendente) S.irreg.delete(id);
  }
  if (r.hid_ciclo && r.hid_ciclo !== S.hidCiclo) {
    S.hidCiclo = r.hid_ciclo;
    for (const [id, x] of S.recolh) if (x.ciclo !== S.hidCiclo && !pendRec.has(id)) S.recolh.delete(id);
  }
  r.hidrantes.forEach(h => S.hid.set(h.codigo, h));
  (r.recolhimentos || []).forEach(x => S.recolh.set(x.id, pendRec.has(x.id) ? Object.assign(x, {pendente: true}) : x));
  (r.irregularidades || []).forEach(i => {
    if (i.resolvida || resolvendo.has(i.id)) S.irreg.delete(i.id);
    else S.irreg.set(i.id, pendIrr.has(i.id) ? Object.assign(i, {pendente: true}) : i);
  });
  if (r.hid_tipos) S.hidTipos = r.hid_tipos;
  if (r.hid_limites) S.hidLim = r.hid_limites;
  if (r.versao_banco) S.bancoV = r.versao_banco;
  S.hidOk = true;
  invalidarHid(); salvarHid();
}

/* ------------------------------------------------------------------ remessa para recarga */
// Regra (no banco também): CO2, cilindro e mangueira vão sozinhos; pó químico e água podem ir juntos.
// Peso da nota fiscal = peso vazio × quantidade, item por item.
const CATS = [['BAIXA', 'Pó químico e água'], ['CO2', 'CO2'], ['CILINDRO', 'Cilindros'], ['MANGUEIRA', 'Mangueiras']];
const nomeCat = c => (CATS.find(x => x[0] === c) || [c, c])[1];
const fMoeda = v => Number(v || 0).toLocaleString('pt-BR', {style: 'currency', currency: 'BRL'});
const fNum = v => Number(v || 0).toLocaleString('pt-BR', {maximumFractionDigits: 2});
const fDia = s => s ? String(s).slice(8, 10) + '/' + String(s).slice(5, 7) + '/' + String(s).slice(0, 4) : '';
const hojeIso = () => new Date().toLocaleDateString('en-CA', {timeZone: TZ});
const nomeItem = i => i.tipo + (i.carga ? ' ' + i.carga : '');
const totRem = itens => itens.reduce((a, i) => { a.qtd += i.qtd; a.peso += i.qtd * (+i.peso_unit || 0); a.valor += i.qtd * (+i.valor_unit || 0); return a; }, {qtd: 0, peso: 0, valor: 0});
const remPorId = id => S.rem && S.rem.remessas.find(r => r.id === id);
const precosAtivos = () => (S.rem ? S.rem.precos : []).map((p, k) => Object.assign({k}, p)).filter(p => p.ativo);
const ehMang = r => r.itens.length > 0 && r.itens.every(i => /^MANGUEIRA/i.test(i.tipo));
function situacaoRem(r) {
  if (r.cancelada) return ['pe', 'Cancelada'];
  if (banco17() && ehMang(r) && r.situacao) return [r.situacao === 'ok' ? 'ok' : 'ag', nomeFarol(r.situacao)];
  if (r.nf_retorno) return ['ok', 'Retornou'];
  return ['ag', 'Aguardando retorno'];
}
function emailRem(r) {
  if (r.cancelada) return '';
  if (r.status_email === 'PENDENTE') return 'Na fila de envio (sai em até 5 minutos)';
  if (r.status_email === 'ERRO') return 'Não foi enviado';
  if (r.status_email === 'ENVIADO') return 'Enviado' + (r.email_enviado_em ? ' em ' + fDataHora(r.email_enviado_em) : '');
  return '';
}
const REM_FILTROS = [
  ['aberto', 'Aguardando retorno', r => !r.cancelada && !r.nf_retorno],
  ['ret', 'Retornadas', r => !r.cancelada && !!r.nf_retorno],
  ['todas', 'Todas', () => true],
];
async function carregarRemessas(forcar) {
  if (S.remCarregando || !S.token) return;
  if (!forcar && S.rem && Date.now() - S.remEm < 60000) return;
  if (!S.rem) S.rem = await kv.get('remessas').catch(() => null);
  if (!navigator.onLine) { S.remErro = 'Sem sinal.'; render(); return; }
  S.remCarregando = true;
  try {
    const d = await rpc('remessa_dados', {p_token: S.token});
    S.rem = d; S.remEm = Date.now(); S.remErro = null;
    kv.set('remessas', d).catch(() => {});
  } catch (e) {
    S.remErro = e instanceof ErroRede ? 'Sem sinal.' : /Could not find the function|schema cache/i.test(e.message) ? 'O banco ainda não tem a atualização das remessas (rodar o schema.sql no Supabase).' : msgErro(e.message);
    if (/SESSAO_INVALIDA/.test(e.message) && S.user) { S.remCarregando = false; toast(ERROS.SESSAO_INVALIDA); sair(true); return; }
  } finally { S.remCarregando = false; }
  if (S.user && (S.view === 'remessas' || S.view === 'admin' || S.view === 'painel')) render();
}
function guardarRemessa(r) {
  const L = S.rem.remessas, i = L.findIndex(x => x.id === r.id);
  if (i >= 0) L[i] = r; else L.unshift(r);
  kv.set('remessas', S.rem).catch(() => {});
}
function vRemessas() {
  const D = S.rem;
  if (!D) return `<div class="empty">${S.remErro ? esc(S.remErro) + (S.remErro === 'Sem sinal.' ? ' As remessas aparecem quando a conexão voltar.' : '') : 'Carregando remessas…'}</div>`;
  const seg = podeMang() ? abas('data-rview', S.rview, [['ext', 'Extintores'], ['mang', 'Mangueiras']], 'Remessas') : '';
  if (podeMang() && S.rview === 'mang') return seg + vMangueiras();
  const L = (D.remessas || []).filter(r => !banco17() || !ehMang(r));
  const f = (REM_FILTROS.find(x => x[0] === S.remFiltro) || REM_FILTROS[0])[2];
  const vis = L.filter(f);
  let h = seg + `<div class="filtros"><div class="seg" role="group" aria-label="Situação da remessa">${REM_FILTROS.map(([k, t, fn]) => `<button type="button" data-rf="${k}" class="${S.remFiltro === k ? 'on' : ''}"${S.remFiltro === k ? ' aria-pressed="true"' : ''}>${t}<span class="n">${L.filter(fn).length}</span></button>`).join('')}</div></div>`;
  h += `<p class="count">${vis.length} remessa${vis.length === 1 ? '' : 's'}${S.remErro ? ' · ' + esc(S.remErro) + ' Mostrando a última cópia salva neste aparelho.' : ''}</p>`;
  if (!vis.length) h += '<div class="empty">Nenhuma remessa nesta situação.</div>';
  h += `<div class="list">${vis.slice(0, S.limite).map(linhaRem).join('')}</div>`;
  if (vis.length > S.limite) h += `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, vis.length - S.limite)}</button>`;
  return h;
}
function linhaRem(r) {
  const t = totRem(r.itens), [k, tx] = situacaoRem(r);
  const resumo = r.itens.map(i => i.qtd + '× ' + nomeItem(i)).join(', ');
  const aviso = r.cancelada ? '' : r.status_email === 'ERRO' ? '<span class="q red">e-mail não enviado</span>' : r.status_email === 'PENDENTE' ? '<span class="q">e-mail na fila</span>' : '';
  return `<button type="button" class="row" data-rem="${esc(r.id)}"><span class="le">${r.numero ?? '—'}</span><span><span class="t1">${fDia(r.data)} · ${t.qtd} un · ${fNum(t.peso)} kg</span><span class="sub">${esc(resumo)}${r.nf_aperam ? ' · NF ' + esc(r.nf_aperam) : ''}</span><span class="sub stx ${k}">${tx}</span></span><span class="r"><span class="st ${k}" title="${tx}"><i>${k === 'ok' ? CK : ''}</i><span class="tx">${tx}</span></span>${aviso}</span></button>`;
}
/* Envio das mangueiras para teste (Admin e Líder; feito para o computador) */
const recPendEnvio = () => [...S.recolh.values()].filter(x => !x.pendente && !x.remessa_id && (x.rec_15 + x.rec_25) > 0 && S.hid.has(x.hidrante));
const qtdMangRem = r => r.itens.reduce((a, i) => a + i.qtd, 0);
// ano do TH da remessa = ano do recolhimento mais antigo dela (sem hidrante ligado: data da remessa)
const anoRem = r => { const f = (r.hidrantes || []).reduce((m, x) => (!m || x.feito_em < m ? x.feito_em : m), null); return +(f ? diaSP(f) : String(r.data)).slice(0, 4); };
function vMangueiras() {
  const rems = (S.rem.remessas || []).filter(r => ehMang(r) && !r.cancelada);
  const pend = recPendEnvio();
  for (const id of [...S.msel]) if (!pend.some(x => x.id === id)) S.msel.delete(id);
  const semNf = rems.filter(r => r.situacao === 'envio');
  const cont = {envio: [pend.reduce((a, x) => a + x.rec_15 + x.rec_25, 0), `${(n => nf(n) + (n === 1 ? ' hidrante' : ' hidrantes'))(new Set(pend.map(x => x.hidrante)).size)}${semNf.length ? ' · ' + semNf.length + ' remessa' + (semNf.length > 1 ? 's' : '') + ' sem NF' : ''}`]};
  const okAnos = [...new Set([+cicloHid().slice(0, 4), ...rems.filter(r => r.situacao === 'ok').map(anoRem)])].sort((a, b) => b - a);
  const mano = okAnos.includes(S.mano) ? S.mano : okAnos[0];
  const daVez = (r, k) => r.situacao === k && (k !== 'ok' || anoRem(r) === mano);
  for (const k of ['retorno', 'baixa', 'ok']) { const L = rems.filter(r => daVez(r, k)); cont[k] = [L.reduce((a, r) => a + qtdMangRem(r), 0), `${L.length} remessa${L.length === 1 ? '' : 's'}${k === 'ok' ? ' · TH ' + mano : ''}`]; }
  let h = `<div class="farois" role="group" aria-label="Situação das mangueiras">${FAROIS.map(([k, t, c]) => `<button type="button" class="farol${S.mfar === k ? ' on' : ''}" data-mfar="${k}"${S.mfar === k ? ' aria-pressed="true"' : ''}><span class="fl"><i class="${c}"></i>${t}</span><b>${nf(cont[k][0])}</b><span class="fs">mangueiras · ${cont[k][1]}</span></button>`).join('')}</div>`;
  if (S.mfar !== 'envio') {
    const L = rems.filter(r => daVez(r, S.mfar)).sort((a, b) => (a.data < b.data ? 1 : -1));
    if (S.mfar === 'ok') h += segAnos(okAnos, mano, 'data-mano');
    h += `<p class="count">${L.length} remessa${L.length === 1 ? '' : 's'} em ${nomeFarol(S.mfar).toLowerCase()}${S.mfar === 'ok' ? ' · TH ' + mano : ''}</p>`;
    if (!L.length) h += '<div class="empty">Nenhuma remessa nesta situação.</div>';
    return h + `<div class="list">${L.slice(0, S.limite).map(linhaRemMang).join('')}</div>` + (L.length > S.limite ? `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, L.length - S.limite)}</button>` : '');
  }
  const areas = [...new Set(pend.map(x => S.hid.get(x.hidrante).area || 'Área não informada'))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  if (S.marea && !areas.includes(S.marea)) S.marea = '';
  const vis = pend.filter(x => !S.marea || (S.hid.get(x.hidrante).area || 'Área não informada') === S.marea);
  const porArea = {};
  vis.forEach(x => { const a = S.hid.get(x.hidrante).area || 'Área não informada'; (porArea[a] = porArea[a] || []).push(x); });
  let lista = '';
  for (const a of Object.keys(porArea).sort((x, y) => x.localeCompare(y, 'pt-BR'))) {
    const L = porArea[a].sort((x, y) => x.hidrante.localeCompare(y.hidrante, 'pt-BR', {numeric: true}));
    const todos = L.every(x => S.msel.has(x.id));
    lista += `<div class="mgr"><div class="mgh"><b>${esc(a)}</b><span>${L.reduce((s, x) => s + x.rec_15 + x.rec_25, 0)} mangueiras</span><button type="button" class="link" data-mselarea="${esc(a)}">${todos ? 'Desmarcar área' : 'Marcar área'}</button></div>` +
      L.map(x => { const hd = S.hid.get(x.hidrante); return `<label class="mrow"><input type="checkbox" data-mrec="${esc(x.id)}"${S.msel.has(x.id) ? ' checked' : ''}><b>${esc(x.hidrante)}</b><span class="ml">${esc(hd.localizacao || '')}</span><span class="mq">${[x.rec_25 ? x.rec_25 + ' de 2½"' : '', x.rec_15 ? x.rec_15 + ' de 1½"' : ''].filter(Boolean).join(' · ')}</span><small>${fData(x.feito_em)}</small></label>`; }).join('') + `</div>`;
  }
  const semNfH = semNf.length ? `<h3 class="sh3" style="margin-top:28px">Remessas sem NF de saída</h3><p class="note">Abra e informe a NF ou cancele.</p><div class="list">${semNf.map(linhaRemMang).join('')}</div>` : '';
  return h + `<div class="envio"><div>` +
    `<div class="bar"><select class="in" id="mArea" aria-label="Área"><option value="">Todas as áreas</option>${areas.map(a => `<option${S.marea === a ? ' selected' : ''}>${esc(a)}</option>`).join('')}</select>` +
    (vis.length ? `<button type="button" class="ghost" data-act="mselTodos">${vis.every(x => S.msel.has(x.id)) ? 'Desmarcar todos' : 'Marcar todos'} (${vis.length})</button>` : '') + `</div>` +
    (vis.length ? lista : '<div class="empty">Nenhuma mangueira recolhida aguardando envio.</div>') + semNfH +
    `</div><aside class="mpanel" id="mPanel">${painelEnvio()}</aside></div>`;
}
function painelEnvio() {
  const L = recPendEnvio().filter(x => S.msel.has(x.id));
  const q15 = L.reduce((a, x) => a + x.rec_15, 0), q25 = L.reduce((a, x) => a + x.rec_25, 0);
  const nh = new Set(L.map(x => x.hidrante)).size;
  return `<h3>Nova remessa</h3>` +
    `<div class="mres"><b>${nf(q15 + q25)}</b><span>mangueira${q15 + q25 === 1 ? '' : 's'} de ${nf(nh)} hidrante${nh === 1 ? '' : 's'}</span></div>` +
    `<p class="note" style="margin:0 0 16px">${q25} de 2½" · ${q15} de 1½"</p>` +
    `<label for="mNf">NF Aperam de saída</label><input class="in" id="mNf" inputmode="numeric" maxlength="40" autocomplete="off" value="${esc(S.mnf || '')}">` +
    `<label for="mData" style="margin-top:12px">Data de envio</label><input class="in" id="mData" type="date" value="${esc(S.mdata || hojeIso())}">` +
    `<button class="pri" type="button" data-act="enviarMang" style="margin-top:16px"${L.length ? '' : ' disabled'}>Enviar para teste</button>` +
    `<p class="note" style="margin-top:10px">NF já usada em remessa que ainda não voltou: os hidrantes entram nela.</p>`;
}
const guardarCamposEnvio = () => { if ($('mNf')) S.mnf = $('mNf').value; if ($('mData')) S.mdata = $('mData').value; };
const atualizarPainelEnvio = () => { const p = $('mPanel'); if (p) { const f = document.activeElement && document.activeElement.id; p.innerHTML = painelEnvio(); if (f && $(f)) $(f).focus(); } };
function linhaRemMang(r) {
  const q = qtdMangRem(r), nh = (r.hidrantes || []).length;
  const det = [r.nf_retorno ? 'retorno ' + r.nf_retorno : '', r.lote ? 'lote ' + r.lote : '', r.certificado ? 'certificado ' + r.certificado : '', r.qtd_reprovadas ? r.qtd_reprovadas + ' reprovada' + (r.qtd_reprovadas > 1 ? 's' : '') : ''].filter(Boolean).join(' · ');
  return `<button type="button" class="row mrem" data-rem="${esc(r.id)}"><span class="le">${r.nf_aperam ? '<small>NF</small>' + esc(r.nf_aperam) : 'nº ' + (r.numero ?? '—')}</span><span><span class="t1">${fDia(r.data)} · ${q} mangueira${q === 1 ? '' : 's'}${nh ? ' · ' + nh + ' hidrante' + (nh > 1 ? 's' : '') : ''}${r.numero ? ' · remessa nº ' + r.numero : ''}</span><span class="sub">${esc(det || r.itens.map(i => i.qtd + '× ' + nomeItem(i)).join(', '))}</span></span><span class="r"><span class="fz ${r.situacao === 'ok' ? 'ok' : r.situacao === 'envio' ? 'red' : 'warn'}">${nomeFarol(r.situacao)}</span></span></button>`;
}
async function enviarMang(btn) {
  if (!navigator.onLine) { toast('Enviar para teste precisa de sinal.'); return; }
  const ids = recPendEnvio().filter(x => S.msel.has(x.id)).map(x => x.id);
  const nfv = ($('mNf').value || '').trim(), dt = $('mData').value;
  if (!ids.length) { toast('Marque os hidrantes que vão na remessa.'); return; }
  if (!nfv) { toast('Informe a NF Aperam de saída.'); $('mNf').focus(); return; }
  ocupado(btn, true, 'Enviando…');
  try {
    const r = await rpc('criar_remessa_mangueiras', {p_token: S.token, p: {id: uuid(), recolhimentos: ids, nf_aperam: nfv, data: dt}});
    if (!r.ok) { ocupado(btn, false); toast(r.erro, 5000); return; }
    guardarRemessa(r.remessa);
    const env = {numero: r.remessa.numero, nf: r.remessa.nf_aperam, sit: r.remessa.situacao};
    ids.forEach(id => { const x = S.recolh.get(id); if (x) { x.remessa_id = r.remessa.id; x.envio = env; } });
    invalidarHid(); salvarHid();
    S.msel = new Set(); S.mnf = ''; S.mdata = '';
    render();
    toast((r.juntou ? 'Hidrantes incluídos na remessa da NF ' : 'Remessa criada com a NF ') + r.remessa.nf_aperam + '. Situação: ' + nomeFarol(r.remessa.situacao) + '.', 5000);
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo.' : msgErro(e.message)); }
}
function tabelaItens(itens) {
  const t = totRem(itens);
  return `<div class="tbw"><table class="tb"><thead><tr><th>Item</th><th>Descrição</th><th class="n">Qtd</th><th class="n">Peso</th><th class="n">Valor</th></tr></thead><tbody>` +
    itens.map(i => `<tr><td>${esc(i.item ?? '—')}</td><td>${esc(nomeItem(i))}</td><td class="n">${i.qtd}</td><td class="n">${fNum(i.qtd * (+i.peso_unit || 0))} kg</td><td class="n">${fMoeda(i.qtd * (+i.valor_unit || 0))}</td></tr>`).join('') +
    `</tbody><tfoot><tr><td></td><td>Total</td><td class="n">${t.qtd}</td><td class="n">${fNum(t.peso)} kg</td><td class="n">${fMoeda(t.valor)}</td></tr></tfoot></table></div>`;
}
const CAMPOS_REM = [['nf_aperam', 'NF Aperam'], ['nf_retorno', 'NF de retorno'], ['lote', 'Lote'], ['certificado', 'Certificado'], ['protocolo_baixa', 'Protocolo de baixa'], ['medicao', 'Medição'], ['cc', 'Centro de custo']];
function abrirRemMang(r) {
  const [k, tx] = situacaoRem(r);
  const hs = r.hidrantes || [];
  const ro = r.cancelada ? ' disabled' : '';
  const campo = (c, t, extra) => `<div class="fld"><label for="rf_${c}">${t}</label><input class="in" id="rf_${c}" maxlength="120" value="${esc(r[c] ?? '')}"${ro}${extra || ''}></div>`;
  sheet(cab('Remessa de mangueiras', r.nf_aperam ? 'NF ' + r.nf_aperam : 'Nº ' + (r.numero ?? '—')) +
    `<dl class="kv"><dt>Envio</dt><dd>${fDia(r.data)}${r.numero ? ' · remessa nº ' + r.numero : ''}</dd>` +
    `<dt>Enviado por</dt><dd>${esc(r.conferido_nome || r.conferido_por || (r.atualizado_por === 'planilha' ? 'Planilha de hidrantes' : 'Não informado'))}</dd>` +
    `<dt>Situação</dt><dd>${r.cancelada ? 'Cancelada' : `<span class="fz ${k === 'ok' ? 'ok' : r.situacao === 'envio' ? 'red' : 'warn'}">${tx}</span>`}</dd>` +
    `<dt>Mangueiras</dt><dd>${r.itens.map(i => i.qtd + '× ' + esc(nomeItem(i))).join('<br>')}</dd></dl>` +
    `<h3 class="sh3">Acompanhamento</h3>` +
    `<div class="grid2">${campo('nf_aperam', 'NF Aperam (saída)')}${campo('nf_retorno', 'NF de retorno')}${campo('lote', 'Lote')}${campo('certificado', 'Certificado')}` +
    `${campo('qtd_reprovadas', 'Reprovadas', ' inputmode="numeric" maxlength="3"')}${campo('protocolo_baixa', 'Protocolo de baixa')}</div>` +
    `<div class="fld"><label for="rf_obs">Observação</label><textarea class="in" id="rf_obs" rows="2" maxlength="500"${ro}>${esc(r.obs || '')}</textarea></div>` +
    (r.cancelada ? '' : `<button class="pri" type="button" data-act="salvarRem" data-id="${esc(r.id)}">Salvar acompanhamento</button>`) +
    (hs.length ? `<h3 class="sh3" style="margin-top:28px">Hidrantes (${hs.length})</h3><ul class="tl">${hs.map(x => `<li><b>${esc(x.hidrante)}</b> · ${[x.rec_25 ? x.rec_25 + ' de 2½"' : '', x.rec_15 ? x.rec_15 + ' de 1½"' : ''].filter(Boolean).join(' · ')}<small>${esc(x.area || '')} · recolhido em ${fData(x.feito_em)}</small></li>`).join('')}</ul>` : '') +
    (!r.cancelada && ehGestor() ? `<div class="acts" style="margin-top:12px"><button class="sec" type="button" data-act="cancelarRem" data-id="${esc(r.id)}">Cancelar remessa</button></div><p class="note">Cancelar devolve os hidrantes para Pendente envio.</p>` : '') +
    `<p class="note">${r.atualizado_por ? 'Última alteração: ' + esc(r.atualizado_por) + ' · ' + fDataHora(r.atualizado_em) + '. ' : ''}</p>`);
}
function acompanhamentoLido(r) {
  const L = CAMPOS_REM.concat([['obs', 'Observação']]).filter(([c]) => r[c]);
  return L.length ? `<dl class="kv">${L.map(([c, t]) => `<dt>${t}</dt><dd>${esc(r[c])}</dd>`).join('')}</dl>` : '<p class="note">Admin ou Líder preenche após o envio.</p>';
}
function abrirRemessa(id) {
  const r = remPorId(id); if (!r) return;
  if (banco17() && ehMang(r) && r.situacao) return abrirRemMang(r);
  const [k, tx] = situacaoRem(r);
  const pedidos = [...new Set(r.itens.map(i => i.pedido).filter(Boolean))];
  const em = emailRem(r);
  const podeCancelar = ehGestor();
  const podeReenviar = podeAcompanhar() && !r.cancelada && r.email_para && r.email_para.length && r.status_email !== 'PENDENTE';
  sheet(cab('Remessa para recarga', 'Nº ' + r.numero) +
    `<dl class="kv"><dt>Data</dt><dd>${fDia(r.data)}</dd>` +
    `<dt>Conferido por</dt><dd>${esc(r.conferido_nome || r.conferido_por || 'Não informado')}</dd>` +
    `<dt>Situação</dt><dd><span class="st ${k}"><i>${k === 'ok' ? CK : ''}</i><span class="tx">${tx}</span></span></dd>` +
    (em ? `<dt>E-mail</dt><dd${r.status_email === 'ERRO' ? ' class="red"' : ''}>${esc(em)}${r.email_para && r.email_para.length ? `<br><span class="note">${esc(r.email_para.join(', '))}</span>` : ''}${r.status_email === 'ERRO' && r.email_erro ? `<br><span class="note">${esc(r.email_erro)}</span>` : ''}</dd>` : '') +
    (pedidos.length ? `<dt>Pedido</dt><dd>${esc(pedidos.join(', '))}</dd>` : '') +
    (r.qtd_baixa || r.qtd_alta ? `<dt>Extintores</dt><dd>${r.qtd_baixa} de baixa · ${r.qtd_alta} de alta</dd>` : '') + `</dl>` +
    tabelaItens(r.itens) +
    `<h3 class="sh3">Acompanhamento</h3>` + (!podeAcompanhar() ? acompanhamentoLido(r) : `<div class="grid2">` +
    CAMPOS_REM.map(([c, t]) => `<div class="fld"><label for="rf_${c}">${t}</label><input class="in" id="rf_${c}" maxlength="120" value="${esc(r[c] || '')}"${r.cancelada ? ' disabled' : ''}></div>`).join('') + `</div>` +
    `<div class="fld"><label for="rf_obs">Observação</label><textarea class="in" id="rf_obs" rows="2" maxlength="500"${r.cancelada ? ' disabled' : ''}>${esc(r.obs || '')}</textarea></div>` +
    (r.cancelada ? '' : `<button class="pri" type="button" data-act="salvarRem" data-id="${esc(r.id)}">Salvar acompanhamento</button>`)) +
    (podeReenviar || podeCancelar ? `<div class="acts" style="margin-top:12px">${podeReenviar ? `<button class="sec" type="button" data-act="reenviarRem" data-id="${esc(r.id)}">Reenviar e-mail</button>` : ''}${podeCancelar ? `<button class="sec" type="button" data-act="cancelarRem" data-id="${esc(r.id)}">${r.cancelada ? 'Desfazer cancelamento' : 'Cancelar remessa'}</button>` : ''}</div>` : '') +
    `<p class="note">${r.atualizado_por ? 'Última alteração: ' + esc(r.atualizado_por) + ' · ' + fDataHora(r.atualizado_em) + '. ' : ''}</p>`);
}
async function atualizarRem(id, p, btn, msg) {
  if (!navigator.onLine) { toast('Precisa de sinal para salvar a remessa.'); return; }
  ocupado(btn, true, 'Salvando…');
  try {
    const r = await rpc('atualizar_remessa', {p_token: S.token, p_id: id, p});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    guardarRemessa(r.remessa); render(); abrirRemessa(id); toast(msg);
    if (banco17() && ehMang(r.remessa)) sincronizar(); // hidrantes mostram a situação nova
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo.' : msgErro(e.message)); }
}
function salvarRem(id, btn) {
  const r = remPorId(id); if (!r) return;
  const p = {};
  const campos = banco17() && ehMang(r) && r.situacao ? ['nf_aperam', 'nf_retorno', 'lote', 'certificado', 'qtd_reprovadas', 'protocolo_baixa', 'obs'] : CAMPOS_REM.map(c => c[0]).concat(['obs']);
  for (const c of campos) {
    const v = $('rf_' + c).value.trim();
    if (v !== String(r[c] ?? '')) p[c] = v;
  }
  if (!Object.keys(p).length) { toast('Nada foi alterado.'); return; }
  return atualizarRem(id, p, btn, 'Acompanhamento salvo.');
}
function cancelarRem(id, btn) {
  const r = remPorId(id); if (!r) return;
  if (!r.cancelada && S.confCancelar !== id) { S.confCancelar = id; toast('Toque de novo em Cancelar remessa para confirmar.', 4000); return; }
  S.confCancelar = null;
  return atualizarRem(id, {cancelada: !r.cancelada}, btn, r.cancelada ? 'Cancelamento desfeito.' : 'Remessa ' + (r.numero ?? 'NF ' + r.nf_aperam) + ' cancelada.');
}

/* Nova remessa */
async function novaRemessa() {
  if (!navigator.onLine) { toast('Criar remessa precisa de sinal, para garantir o número na sequência.'); return; }
  if (!S.rem) { toast('Aguarde carregar as remessas.'); return; }
  const ultimos = (await kv.get('remEmails').catch(() => null)) || [];
  const disp = S.rem.emails || [];
  let sel = ultimos.filter(e => disp.includes(e));
  if (!sel.length) sel = disp.slice();
  const cats = [...new Set(precosAtivos().map(p => p.cat))].filter(c => !(banco17() && c === 'MANGUEIRA')).sort((a, b) => { const i = c => { const n = CATS.findIndex(x => x[0] === c); return n < 0 ? 99 : n; }; return i(a) - i(b); });
  S.nr = {id: uuid(), cat: cats[0] || null, qtd: {}, emails: new Set(sel)};
  sheet(cab('Nova remessa', 'Remessa para recarga') +
    `<p class="note" style="margin-top:-6px">CO2, cilindros e mangueiras vão sempre em remessa separada. Pó químico e água podem ir juntos.</p>` +
    `<div class="seg" role="radiogroup" aria-label="Tipo da remessa" id="nrCats" style="margin-bottom:16px">${cats.map(c => `<button type="button" role="radio" data-cat="${esc(c)}">${esc(nomeCat(c))}</button>`).join('')}</div>` +
    `<div id="nrItens"></div>` +
    `<div class="grid2"><div class="fld"><label for="nrData">Data da remessa</label><input class="in" id="nrData" type="date" value="${hojeIso()}"></div></div>` +
    `<div class="fld"><label for="nrObs">Observação (opcional)</label><textarea class="in" id="nrObs" rows="2" maxlength="500"></textarea></div>` +
    `<span class="lb">Enviar e-mail para</span><div class="chips" id="nrEmails"></div>` +
    (isAdmin() ? `<form class="add" data-form="emailRem" style="margin-bottom:20px"><input class="in" type="email" autocapitalize="off" placeholder="nome@aperam.com" aria-label="Cadastrar outro e-mail para remessa"><button type="submit">Adicionar</button></form>` : '<div style="height:20px"></div>') +
    `<div class="totbar" id="nrTot" aria-live="polite"></div>` +
    `<button class="pri" type="button" data-act="criarRem" id="nrCriar" disabled>Criar remessa e enviar e-mail</button>` +
    `<p class="note">O e-mail sai em até 5 minutos.</p>`);
  nrCategoria(S.nr.cat, true);
  nrEmails();
}
function nrCategoria(cat, inicio) {
  const n = S.nr; if (!n) return;
  if (!inicio && Object.values(n.qtd).some(q => q > 0) && cat !== n.cat) toast('Quantidades zeradas ao trocar o tipo da remessa.');
  if (cat !== n.cat) n.qtd = {};
  n.cat = cat;
  document.querySelectorAll('#nrCats button').forEach(b => { const on = b.dataset.cat === cat; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  const P = precosAtivos().filter(p => p.cat === cat);
  $('nrItens').innerHTML = `<div class="qlist">${P.map(p => `<div class="qi"><div><b>${esc(nomeItem(p))}</b><small>Item ${esc(p.item ?? '—')} · vazio ${fNum(p.peso_vazio)} kg · ${fMoeda(p.valor)}</small><small class="ql" id="nrL${p.k}"></small></div>` +
    `<div class="stp"><button type="button" data-act="qMenos" data-pk="${p.k}" aria-label="Diminuir ${esc(nomeItem(p))}">−</button><input class="in" data-qk="${p.k}" inputmode="numeric" pattern="[0-9]*" maxlength="5" placeholder="0" aria-label="Quantidade de ${esc(nomeItem(p))}" value="${n.qtd[p.k] || ''}"><button type="button" data-act="qMais" data-pk="${p.k}" aria-label="Aumentar ${esc(nomeItem(p))}">+</button></div></div>`).join('')}</div>`;
  nrTotais();
}
function nrQtd(k, q) {
  const n = S.nr; if (!n) return;
  q = Math.max(0, Math.min(99999, parseInt(q, 10) || 0));
  if (q) n.qtd[k] = q; else delete n.qtd[k];
  const inp = document.querySelector(`[data-qk="${k}"]`);
  if (inp && inp.value !== (q ? String(q) : '')) inp.value = q || '';
  nrTotais();
}
function nrSelecionados() {
  const n = S.nr; const P = S.rem.precos;
  return Object.entries(n.qtd).filter(([, q]) => q > 0).map(([k, q]) => { const p = P[+k]; return {tipo: p.tipo, carga: p.carga, qtd: q, item: p.item, peso_unit: p.peso_vazio, valor_unit: p.valor, k: +k}; });
}
function nrTotais() {
  const n = S.nr; if (!n || !$('nrTot')) return;
  const it = nrSelecionados();
  precosAtivos().filter(p => p.cat === n.cat).forEach(p => { const e = $('nrL' + p.k); if (!e) return; const q = n.qtd[p.k] || 0; e.textContent = q ? q + ' × = ' + fNum(q * (+p.peso_vazio || 0)) + ' kg · ' + fMoeda(q * (+p.valor || 0)) : ''; });
  const t = totRem(it);
  $('nrTot').innerHTML = it.length ? `<b>${t.qtd}</b> unidade${t.qtd > 1 ? 's' : ''}<span>·</span><b>${fNum(t.peso)} kg</b><span>·</span><b>${fMoeda(t.valor)}</b>` : '<span class="note">Informe a quantidade de ao menos um item.</span>';
  $('nrCriar').disabled = !it.length || !n.emails.size;
}
function nrEmails() {
  const n = S.nr; if (!n || !$('nrEmails')) return;
  const L = S.rem.emails || [];
  $('nrEmails').innerHTML = L.length ? L.map(e => `<button type="button" class="chip${n.emails.has(e) ? ' on' : ''}" data-act="togEmailRem" data-email="${esc(e)}" aria-pressed="${n.emails.has(e)}">${esc(e)}</button>`).join('') : `<span class="note">Nenhum e-mail cadastrado. ${isAdmin() ? 'Cadastre abaixo.' : 'Peça ao Admin para cadastrar.'}</span>`;
  nrTotais();
}
async function adicionarEmailRem(inp) {
  const v = inp.value.trim().toLowerCase();
  if (!EMAIL_APERAM.test(v)) { toast('Use um e-mail @aperam.com.'); return; }
  try {
    const r = await rpc('adicionar_email_remessa', {p_token: S.token, p_email: v});
    if (!r.ok) { toast(r.erro); return; }
    S.rem.emails = r.emails; if (S.nr) S.nr.emails.add(v);
    inp.value = ''; nrEmails(); toast('E-mail cadastrado para as remessas.');
  } catch (e) { toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); }
}
async function criarRem(btn) {
  const n = S.nr; if (!n) return;
  const itens = nrSelecionados();
  if (!itens.length) { toast('Informe a quantidade de ao menos um item.'); return; }
  if (!n.emails.size) { toast('Escolha ao menos um e-mail.'); return; }
  const p = {id: n.id, data: $('nrData').value || hojeIso(), obs: $('nrObs').value.trim(), emails: [...n.emails], itens: itens.map(i => ({tipo: i.tipo, carga: i.carga, qtd: i.qtd}))};
  ocupado(btn, true, 'Criando…');
  try {
    const r = await rpc('criar_remessa', {p_token: S.token, p});
    if (!r.ok) { ocupado(btn, false); toast(r.erro, 5000); return; }
    kv.set('remEmails', p.emails).catch(() => {});
    guardarRemessa(r.remessa); S.nr = null; S.remFiltro = 'aberto';
    fecharSheet(); render(); abrirRemessa(r.remessa.id);
    toast('Remessa nº ' + r.remessa.numero + ' criada. O e-mail sai em até 5 minutos.', 4000);
  } catch (e) {
    // o mesmo identificador é reaproveitado: tentar de novo não duplica a remessa
    ocupado(btn, false);
    toast(e instanceof ErroRede ? 'Sem sinal. Toque de novo quando a conexão voltar; a remessa não será duplicada.' : msgErro(e.message), 5000);
  }
}

/* Tabela de preços e códigos (Admin) */
function secaoPrecos() {
  if (!S.rem) return `<section><h3>Tabela da remessa</h3><p>${S.remErro ? esc(S.remErro) : 'Carregando…'}</p></section>`;
  return `<section><h3>Tabela da remessa</h3><p>Código do item, valor e peso vazio usados na nota fiscal. Mudanças valem para as próximas remessas.</p>` +
    S.rem.precos.map((p, k) => `<div class="it"><div>${esc(nomeItem(p))}${p.ativo ? '' : ' <span class="tag">inativo</span>'}<small>Item ${esc(p.item ?? '—')} · ${fMoeda(p.valor)} · vazio ${fNum(p.peso_vazio)} kg${p.pedido ? ' · pedido ' + esc(p.pedido) : ''}</small></div><div class="r"><button class="ib" type="button" data-act="editarPreco" data-pk="${k}" aria-label="Editar ${esc(nomeItem(p))}">${LAPIS}</button></div></div>`).join('') +
    `<button class="sec" type="button" data-act="editarPreco" data-pk="" style="margin-top:12px">Novo item</button></section>`;
}
function editarPreco(k) {
  const novo = k === '' || k == null; const p = novo ? {ativo: true, pedido: (S.rem.precos[0] || {}).pedido || ''} : S.rem.precos[+k];
  const num = v => v == null ? '' : String(v).replace('.', ',');
  sheet(cab('Tabela da remessa', novo ? 'Novo item' : nomeItem(p)) +
    `<div class="grid2"><div class="fld"><label for="pTipo">Tipo</label><input class="in" id="pTipo" value="${esc(p.tipo || '')}" placeholder="Ex.: PQS ABC"${novo ? '' : ' disabled'}></div>` +
    `<div class="fld"><label for="pCarga">Carga</label><input class="in" id="pCarga" value="${esc(p.carga || '')}" placeholder="Ex.: 6 KG"${novo ? '' : ' disabled'}></div></div>` +
    `<div class="grid2"><div class="fld"><label for="pItem">Código do item</label><input class="in" id="pItem" inputmode="numeric" value="${esc(p.item ?? '')}"></div>` +
    `<div class="fld"><label for="pValor">Valor unitário (R$)</label><input class="in" id="pValor" inputmode="decimal" value="${num(p.valor)}"></div></div>` +
    `<div class="grid2"><div class="fld"><label for="pPeso">Peso vazio (kg)</label><input class="in" id="pPeso" inputmode="decimal" value="${num(p.peso_vazio)}"></div>` +
    `<div class="fld"><label for="pPedido">Pedido</label><input class="in" id="pPedido" inputmode="numeric" value="${esc(p.pedido || '')}"></div></div>` +
    `<label class="ck" style="margin-bottom:8px"><input type="checkbox" id="pTodos">Usar este pedido em todos os itens</label>` +
    `<label class="ck" style="margin-bottom:16px"><input type="checkbox" id="pAtivo"${p.ativo ? ' checked' : ''}>Item ativo (aparece na nova remessa)</label>` +
    (novo ? '<p class="note" style="margin-top:-6px">Tipos que começam com PQS ou H2O podem ir junto com pó químico e água. Qualquer outro tipo novo vai sempre sozinho.</p>' : '') +
    `<button class="pri" type="button" data-act="salvarPreco" data-pk="${novo ? '' : k}">Salvar</button>` +
    `<p class="note">Remessas já criadas não mudam.</p>`);
}
async function salvarPreco(k, btn) {
  const dec = v => { v = v.trim(); if (v.includes(',')) v = v.replace(/\./g, '').replace(',', '.'); return v; };
  const p = {tipo: $('pTipo').value.trim(), carga: $('pCarga').value.trim(), item: $('pItem').value.trim(), valor: dec($('pValor').value), peso_vazio: dec($('pPeso').value), pedido: $('pPedido').value.trim(), ativo: $('pAtivo').checked, pedido_todos: $('pTodos').checked};
  if (!p.tipo) { toast('Informe o tipo.'); return; }
  if (!/^\d{1,6}$/.test(p.item)) { toast('Código do item: só números.'); return; }
  if (!/^\d+(\.\d{1,2})?$/.test(p.valor)) { toast('Valor inválido. Ex.: 150 ou 1.500,00.'); return; }
  if (!/^\d+(\.\d{1,2})?$/.test(p.peso_vazio)) { toast('Peso vazio inválido. Ex.: 6 ou 2,5.'); return; }
  ocupado(btn, true, 'Salvando…');
  try {
    const r = await rpc('salvar_preco_remessa', {p_token: S.token, p});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    fecharSheet(); toast('Tabela da remessa atualizada.');
    await carregarRemessas(true);
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); }
}

/* ------------------------------------------------------------------ administração */
const EMAILS = [
  ['Semanal', 'Não conformidades de extintores da semana', 'Sábado, 7h'],
  ['Mensal', 'Fechamento do mês anterior dos extintores: inspecionados, não conformes e não inspecionados', 'Dia 1º, 7h'],
  ['Remessa', 'Pedido de recarga, quando marcado na nova remessa', 'Ao criar a remessa'],
  ['Hidrante', 'Irregularidades de hidrantes da semana e mangueiras que faltam no teste hidrostático', 'Sábado, 7h'],
  ['TH', 'Aviso para agendar o teste hidrostático das mangueiras', '01/05, 01/06 e 01/07'],
];
const LAPIS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
/* ------------------------------------------------------------------ Auditoria: só o Admin, e o servidor também só responde a ele.
   Um mês por vez, buscado na hora. Nada disso fica guardado no aparelho. */
async function carregarAud(mes) {
  const x = S.aud[mes] = S.aud[mes] || {}, tk = S.token;
  if (x.carr || Date.now() - (x.em || 0) < 120e3 || Date.now() - (x.erro || 0) < 30e3) return;
  x.carr = true;
  try { const d = await rpc('auditoria', {p_token: tk, p_mes: mes + '-01'}); if (!d.ok) throw new Error(d.erro); x.d = d; x.em = Date.now(); x.erro = 0; }
  catch (_) { x.erro = Date.now(); }
  x.carr = false;
  if (S.token === tk && S.view === 'aud' && !sheetAberto() && !janelaAberta()) render();
}
const dur = m => m == null ? '–' : m < 120 ? Math.max(1, m) + ' min' : m < 2880 ? Math.round(m / 60) + ' h' : Math.round(m / 1440) + ' dias';
const abre = k => ` data-pg="${esc(k)}"${S.pgAb.has(k) ? ' open' : ''}`; // continua aberto quando a tela atualiza
const fDist = m => m < 1000 ? nf(m) + ' m' : (m / 1000).toLocaleString('pt-BR', {maximumFractionDigits: 1}) + ' km';
const mapa = (la, ln) => 'https://www.google.com/maps?q=' + encodeURIComponent(la + ',' + ln);
const PINO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>';
function vAud() {
  const atual = mesDe(Date.now()), mes = S.ames || atual, x = S.aud[mes] || {}, d = x.d;
  if (S.online) carregarAud(mes);
  const ms = [...new Set([atual, mes, ...((d || Object.values(S.aud).map(y => y.d).find(Boolean) || {}).meses || [])])].sort().reverse();
  S.sub = cap(nomeMes(mes));
  const topo = `<div class="ptop"><select class="in pmes" id="aMes" aria-label="Mês da auditoria">${ms.map(m => `<option value="${m}"${m === mes ? ' selected' : ''}>${cap(nomeMes(m))}</option>`).join('')}</select></div>`;
  if (!d) return topo + `<div class="empty">${!S.online ? 'A auditoria precisa de sinal.' : x.erro ? 'Não foi possível carregar agora.' : 'Carregando…'}</div>`;
  const so = k => d.areas.reduce((a, r) => a + r[k], 0), n = so('n'), at = so('atend'), de = so('descart'), ab = so('abertas');
  const R = d.rapidas, rn = R.reduce((a, p) => a + p.n, 0), G = d.local, gp = G.pessoas, gn = gp.reduce((a, p) => a + p.n, 0), gk = gp.reduce((a, p) => a + p.ok, 0);
  let h = topo + `<section class="kband"><div><div class="kh"><b>${nf(n)}</b><span>${n === 1 ? 'requisição das áreas' : 'requisições das áreas'}</span></div><p class="note" style="margin:14px 0 0">${n ? `${plural(at, 'atendida', 'atendidas')} · ${plural(de, 'descartada', 'descartadas')} · ${nf(ab)} em aberto` : 'Nenhuma no mês'}</p></div>` +
    kpiH(dur(d.tempo), 'Tempo até atender', at ? 'metade levou menos que isso' : '') +
    kpiH(nf(rn), 'Inspeções em sequência rápida', rn ? plural(R.length, 'pessoa', 'pessoas') : 'nenhuma no mês') +
    kpiH(nf(G.longe_n), 'Longe do ponto habitual', gn ? `${pctTxt(gk, gn)} com leitura confiável` : 'sem leituras no mês', G.longe_n > 0) + '</section>';
  // requisições
  const sArea = secao('Por área', d.areas.length ? `<div class="atab" role="table" aria-label="Requisições por área"><div class="eh" role="row"><span role="columnheader">Área</span><span role="columnheader">Recebidas</span><span role="columnheader">Atendidas</span><span role="columnheader">Descartadas</span><span role="columnheader">Em aberto</span><span role="columnheader">Tempo</span></div>` +
    d.areas.map(r => `<div role="row"><span role="cell"><b>${esc(r.sigla || 'Não informada')}</b>${r.nome ? `<small>${esc(r.nome)}</small>` : ''}</span>${[['Recebidas', r.n], ['Atendidas', r.atend], ['Descartadas', r.descart], ['Em aberto', r.abertas]].map(([t, v]) => `<span role="cell" data-t="${t}"${v ? '' : ' class="z"'}>${nf(v)}</span>`).join('')}<span role="cell" data-t="Tempo"${r.minutos == null ? ' class="z"' : ''}>${dur(r.minutos)}</span></div>`).join('') + '</div>' : '<p class="note">Nenhuma requisição no mês.</p>', '', 'pfull0');
  const mq = Math.max(1, ...d.quem.map(q => q[1] + q[2])), mm = Math.max(1, ...d.motivos.map(q => q[1]));
  const sQuem = secao('Quem encerrou', gLista(d.quem.map(([q, a, b]) => [q, [a && plural(a, 'atendida', 'atendidas'), b && plural(b, 'descartada', 'descartadas')].filter(Boolean).join(' · '), (a + b) / mq * 100]), 'Ninguém ainda.'));
  const sMot = secao('Motivos de descarte', gLista(d.motivos.map(([t, v]) => [t, nf(v), v / mm * 100]), 'Nenhum descarte no mês.'));
  h += bloco('areq', 'Requisições', nf(n), `<div class="pgrid">${sArea}${n ? sQuem + sMot : ''}</div>`);
  // sequências rápidas
  const seq = s => { const g = (new Date(s.fim) - new Date(s.ini)) / 1000 / (s.n - 1); return `<li><b>${fData(s.ini).slice(0, 5)}, ${fHora(s.ini)} a ${fHora(s.fim)}</b> · ${s.n} inspeções, uma a cada ${Math.round(g)} s<small>LE ${s.les.join(', ')}${s.n > s.les.length ? '…' : ''}</small></li>`; };
  h += bloco('arap', 'Sequências rápidas', nf(rn), `<section><p class="psub" style="margin-top:0">5 inspeções ou mais da mesma pessoa, com até 15 segundos entre uma e outra.</p>` +
    (R.length ? R.map(p => `<details class="ap"${abre('ap-' + p.nome)}><summary><span><b>${esc(p.nome)}</b><small>${plural(p.q, 'sequência', 'sequências')} · maior com ${nf(p.seqs[0].n)}</small></span><span class="pr">${nf(p.n)} de ${nf(p.total)}</span></summary><ul class="tl">${p.seqs.map(seq).join('')}</ul>${p.q > p.seqs.length ? `<p class="note">As ${p.seqs.length} maiores de ${nf(p.q)}.</p>` : ''}</details>`).join('') : '<p class="note">Nenhuma no mês.</p>') + '</section>');
  // local
  const c = d.ciencia, tot = c.sim + c.falta.length;
  h += bloco('aloc', 'Local das inspeções', nf(G.longe_n), `<div class="pgrid">` +
    secao('Longe do ponto habitual', G.longe.length ? G.longe.map(l => `<div class="alo"><button type="button" class="lk" data-le="${l.le}"><span><b>LE ${l.le}</b><small>${esc(l.nome)} · ${fData(l.em).slice(0, 5)}, ${fHora(l.em)}</small></span><span class="r"><b class="red">${fDist(l.dist)}</b><small>margem ${fDist(l.prec)}${l.ref < 3 ? ' · poucas\u00a0leituras' : ''}</small></span></button><a class="ib" href="${mapa(l.lat, l.lng)}" target="_blank" rel="noopener" aria-label="Ver no mapa a leitura do LE ${l.le}" title="Ver no mapa">${PINO}</a></div>`).join('') + (G.longe_n > G.longe.length ? `<p class="note">As ${G.longe.length} mais recentes de ${nf(G.longe_n)}.</p>` : '') : '<p class="note">Nenhuma no mês.</p>', 'Mais de 100 m, além da margem do GPS, das outras leituras do mesmo LE. É um indício, não uma prova.') +
    '<div class="acol">' + secao('Leitura por pessoa', gp.length ? gp.map(p => `<div class="prow"><span>${esc(p.nome)}${p.negada ? `<small>${plural(p.negada, 'sem permissão', 'sem permissão')} no aparelho</small>` : ''}</span><b>${pctTxt(p.ok, p.n)}</b></div>`).join('') : '<p class="note">Aparece depois da primeira inspeção com o aviso aceito.</p>', 'Inspeções com leitura confiável, até 100 m de margem') +
    secao('Ciência do aviso', `<p class="psub" style="margin:0 0 12px">${nf(c.sim)} de ${plural(tot, 'pessoa', 'pessoas')}</p>` + (c.falta.length ? `<details class="ap"${abre('ap-ciencia')}><summary><span>Falta dar ciência</span><span class="pr">${nf(c.falta.length)}</span></summary><p class="note">${c.falta.map(esc).join(', ')}</p></details>` : '')) + '</div></div>');
  // validade e CII corrigidos à mão (banco 1.17)
  if (d.cadastro) {
    const C = d.cadastro, val = (c, v) => (v == null || v === '' ? 'vazio' : c === 'validade' ? fValidade(v) : esc(v));
    h += bloco('acad', 'Validade e CII corrigidos', nf(C.n), `<section><p class="psub" style="margin-top:0">Mudanças feitas à mão, fora das trocas.${C.venc ? ` Em ${plural(C.venc, 'caso', 'casos')} a validade estava vencida.` : ''}</p>` +
      (C.itens.length ? C.itens.map(x => `<div class="alo"><button type="button" class="lk" data-le="${x.le}"><span><b>LE ${x.le}</b><small>${esc(x.nome)} · ${fData(x.em).slice(0, 5)}, ${fHora(x.em)}</small></span><span class="r">${val(x.campo, x.antes)} → ${val(x.campo, x.depois)}<small>${x.campo === 'cii' ? 'CII' : x.venc ? '<span class="red">validade estava vencida</span>' : 'Validade'}</small></span></button></div>`).join('') + (C.n > C.itens.length ? `<p class="note">${C.itens.length} de ${nf(C.n)}.</p>` : '') : '<p class="note">Nenhuma no mês.</p>') + '</section>');
  }
  // CII em mais de um LE: sai do cadastro que já está no aparelho
  const porCii = new Map(); lesAtivos().forEach(l => { const k = chaveCii(l.cii); if (k) porCii.has(k) ? porCii.get(k).push(l) : porCii.set(k, [l]); });
  const rep = [...porCii].filter(x => x[1].length > 1).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], 'pt-BR', {numeric: true}));
  const lCii = ([k, L]) => `<details class="ap"${abre('cii-' + k)}><summary><span><b>CII ${esc(k)}</b><small>LE ${L.map(l => l.numero).slice(0, 6).join(', ')}${L.length > 6 ? '…' : ''}</small></span><span class="pr">${nf(L.length)}</span></summary>${L.map(l => `<div class="alo"><button type="button" class="lk" data-le="${l.numero}"><span><b>LE ${l.numero}</b><small>${esc(l.area || '')}${l.localizacao ? ' · ' + esc(l.localizacao) : ''}</small></span><span class="r">${esc(l.tipo || '')} ${esc(fCarga(l))}<small>${fValidade(l.validade)}</small></span></button></div>`).join('')}</details>`;
  h += bloco('acii', 'CII repetido', nf(rep.length), `<section><p class="psub" style="margin-top:0">O mesmo CII em mais de um LE ativo.${rep.length ? ` ${plural(rep.length, 'CII', 'CIIs')} em ${nf(rep.reduce((a, x) => a + x[1].length, 0))} LEs.` : ''}</p>` +
    (rep.length ? rep.slice(0, 10).map(lCii).join('') + (rep.length > 10 ? `<details class="ap"${abre('cii-mais')}><summary><span>Ver os outros</span><span class="pr">${nf(rep.length - 10)}</span></summary>${rep.slice(10).map(lCii).join('')}</details>` : '') : '<p class="note">Nenhum.</p>') + '</section>');
  // erros de PIN (banco 1.16)
  if (d.pin) h += bloco('apin', 'Erros de PIN', nf(d.pin.length), '<section><p class="psub" style="margin-top:0">Contas bloqueadas ou com 5 erros ou mais no mês. Guardado por 90 dias.</p>' +
    (d.pin.length ? d.pin.map(p => `<div class="prow alta"><span>${p.nome ? esc(p.nome) : 'E-mails sem cadastro'}<small>${plural(p.n, 'erro', 'erros')} · último em ${fData(p.em).slice(0, 5)}, ${fHora(p.em)}</small></span>${p.bloq ? `<b class="red">${plural(p.bloq, 'bloqueio', 'bloqueios')}</b>` : ''}</div>`).join('') : '<p class="note">Nenhuma no mês.</p>') + '</section>');
  return h;
}

// conta bloqueada por erros de PIN: até quando, desde quando e em que aparelho
const bloqueio = u => (u.ativo && u.bloq && (u.bloq.fixo || new Date(u.bloq.ate) > Date.now()) ? u.bloq : null);
const bloqueioTx = b => `<small class="red">Conta bloqueada até ${b.fixo ? 'um Admin liberar' : fHora(b.ate)}</small><small>Desde ${fData(b.desde) === fData(Date.now()) ? '' : fData(b.desde).slice(0, 5) + ', '}${fHora(b.desde)}, em ${b.novo && b.usado ? 'aparelho novo e em um que a pessoa já usa' : b.novo ? 'aparelho novo' : 'aparelho que a pessoa já usa'}</small>`;
const btDesbloquear = u => `<button class="tog" type="button" data-act="desbloquear" data-email="${esc(u.email)}">Desbloquear</button>`;
function vAdmin() {
  if (!S.online) return '<div class="empty">A administração precisa de sinal.</div>';
  const us = S.usuarios || [], bloq = us.filter(bloqueio).sort((a, b) => b.bloq.fixo - a.bloq.fixo); // bloqueadas no alto, primeiro as que esperam um Admin
  const P = [];
  let h = `<section><h3>Usuários</h3><p>O app sorteia um PIN provisório, e a pessoa cria o dela na primeira entrada.${bloq.length ? ' Desbloquear mantém o PIN. Para quem esqueceu, toque no lápis e em Redefinir PIN.' : ''}</p>` +
    [...bloq, ...us.filter(u => !bloqueio(u))].map(u => `<div class="it${bloqueio(u) ? ' bloq' : ''}"><div>${esc(u.nome)}${u.ativo ? '' : ' <span class="tag">desativado</span>'}<small>${esc(u.email)} · ${esc(u.perfil)}${u.grupo ? ' · ' + esc(u.grupo) : ''}</small>${bloqueio(u) ? bloqueioTx(u.bloq) : ''}</div><div class="r">${bloqueio(u) ? btDesbloquear(u) : ''}<button class="ib" type="button" data-act="editarUsuario" data-email="${esc(u.email)}" aria-label="Editar ${esc(u.nome)}">${LAPIS}</button></div></div>`).join('') +
    `<button class="sec" type="button" data-act="novoUsuario" style="margin-top:12px">Novo usuário</button></section>`;
  P.push(['usu', 'Usuários', bloq.length ? plural(bloq.length, 'bloqueado', 'bloqueados') : us.length, h, bloq.length > 0]);
  const inativos = [...S.les.values()].filter(l => l.ativo === false).sort((a, b) => a.numero - b.numero);
  if (inativos.length) h = `<section><h3>LEs desativados</h3><p>Fora das listas e do painel.</p>` +
    inativos.map(l => `<div class="it"><div>LE ${l.numero}<small>${esc(l.area || '')} · ${esc(l.localizacao || '')}</small></div><div class="r"><button class="tog" type="button" data-act="reativar" data-n="${l.numero}">Reativar</button></div></div>`).join('') + '</section>', P.push(['des', 'LEs desativados', inativos.length, h]);
  const hInat = [...S.hid.values()].filter(x => x.ativo === false).sort(ordCod);
  if (hInat.length) P.push(['hdes', 'Hidrantes desativados', hInat.length, `<section><h3>Hidrantes desativados</h3><p>Fora das listas e do painel. O histórico continua guardado.</p>` +
    hInat.map(x => `<div class="it"><div>${esc(x.codigo)}<small>${esc(x.area || '')} · ${esc(x.localizacao || '')}</small></div><div class="r"><button class="tog" type="button" data-act="reativarHid" data-cod="${esc(x.codigo)}">Reativar</button></div></div>`).join('') + '</section>']);
  if (S.b112) P.push(['qr', 'QR code das áreas', '', secaoQr()]);
  for (const [k, t, L] of [['nc_tipos', 'Tipos de não conformidade', S.ncTipos], ['motivos', 'Motivos de aguardando inspeção', S.motivos], ['hid_tipos', 'Tipos de irregularidade de hidrante', S.hidTipos]]) P.push([k, t, L.length, listaEditavel(k, t, k === 'nc_tipos' ? 'O nome decide onde o item aparece. Com “manômetro”, só em baixa pressão (pó e água). Com “difusor”, “CO²” ou “peso”, só em alta pressão (CO²). Os outros valem para os dois.' : '', L)]);
  const ds = S.destinatarios || [];
  h = `<section><h3>Destinatários de e-mail</h3><div class="etab" role="table" aria-label="O que cada opção envia"><div role="row" class="eh"><span role="columnheader">Opção</span><span role="columnheader">O que envia</span><span role="columnheader">Quando</span></div>${EMAILS.map(([o, q, w]) => `<div role="row"><b role="cell">${o}</b><span role="cell">${q}</span><span role="cell" class="ew">${w}</span></div>`).join('')}</div><p class="note">O envio de mangueiras para o teste não manda e-mail. Os relatos da página do QR code e os hidrantes não conformes vão para o Google Chat em até 1 minuto. Às 7h sai um lembrete dos relatos abertos. Conta bloqueada por erros de PIN também aparece no Google Chat; com 2 ou mais em até 2 horas, os Admin recebem e-mail.</p>` +
    ds.map((d, i) => `<div class="it dest"><div>${esc(d.email)}</div><div class="r">${[['diario', 'Semanal'], ['mensal', 'Mensal'], ['remessa', 'Remessa'], ['hidrante', 'Hidrante'], ['teste', 'TH']].map(([c, t]) => `<button class="tog${d[c] ? ' on' : ''}" type="button" data-act="togDest" data-i="${i}" data-campo="${c}" aria-pressed="${!!d[c]}">${t}</button>`).join('')}</div><button class="ib" type="button" data-act="delDest" data-i="${i}" aria-label="Remover ${esc(d.email)}">×</button></div>`).join('') +
    `<form class="add" data-form="dest"><input class="in" id="novoDest" type="email" placeholder="email@aperam.com" aria-label="Novo destinatário"><button type="submit">Adicionar</button></form></section>`;
  P.push(['dest', 'Destinatários de e-mail', ds.length, h], ['prec', 'Tabela da remessa', S.rem ? S.rem.precos.length : '', secaoPrecos()]);
  if (S.bManut) P.push(['manut', 'Aviso de manutenção', S.manut ? 'Ligado' : '', `<section><h3>Aviso de manutenção</h3><p>Ligue antes de mexer no sistema. A equipe vê o aviso em até 1 minuto e continua inspecionando.</p>` +
    `<div class="it"><div>Aplicativo em manutenção<small>${S.manut ? 'Ligado às ' + fHora(S.manut) + '. ' : ''}Desliga sozinho depois de 12 horas</small></div><button class="tog${S.manut ? ' on' : ''}" type="button" data-act="manut" aria-pressed="${!!S.manut}">${S.manut ? 'Ligado' : 'Desligado'}</button></div></section>`]);
  const at = P.find(x => x[0] === S.asec) || (estreito() ? null : P[0]);
  return `<div class="adm${at && S.asec ? ' dentro' : ''}"><nav class="aidx" aria-label="Seções">${P.map(([k, t, n, , red]) => `<button type="button" data-asec="${k}"${at && at[0] === k ? ' class="on" aria-current="true"' : ''}><span>${t}</span>${n !== '' ? `<b${red ? ' class="red"' : ''}>${typeof n === 'number' ? nf(n) : n}</b>` : ''}</button>`).join('')}</nav>` +
    (at ? `<div class="acon"><button class="link volta" type="button" data-asec="">Voltar</button>${at[3]}</div>` : '') + '</div>';
}
// "×" das listas do Admin: o primeiro toque pergunta, o segundo apaga; sem resposta em 4 s, volta ao normal
function confirmaX(b) {
  if (b.dataset.conf === '1') return true;
  b.dataset.conf = '1'; b.textContent = 'Remover'; b.classList.add('conf');
  setTimeout(() => { if (b.isConnected && b.textContent === 'Remover') { b.dataset.conf = ''; b.textContent = '×'; b.classList.remove('conf'); } }, 4000);
  return false;
}
const listaDe = k => (k === 'nc_tipos' ? S.ncTipos : k === 'hid_tipos' ? S.hidTipos : S.motivos);
function listaEditavel(chave, titulo, desc, itens) {
  return `<section><h3>${titulo}</h3>${desc ? `<p>${desc}</p>` : ''}` +
    itens.map((t, i) => `<div class="it"><div>${esc(t)}</div><div class="r"><button class="ib" type="button" data-act="subirItem" data-lista="${chave}" data-i="${i}" aria-label="Subir"${i ? '' : ' disabled'}>↑</button><button class="ib" type="button" data-act="delItem" data-lista="${chave}" data-i="${i}" aria-label="Remover">×</button></div></div>`).join('') +
    `<form class="add" data-form="${chave}"><input class="in" placeholder="Novo item" aria-label="Novo item em ${titulo}"><button type="submit">Adicionar</button></form></section>`;
}
async function salvarLista(chave, itens) {
  try {
    const r = await rpc('salvar_lista', {p_token: S.token, p_lista: chave, p_itens: itens});
    if (!r.ok) { toast(r.erro); return false; }
    if (chave === 'nc_tipos') S.ncTipos = itens; else if (chave === 'motivos') S.motivos = itens; else if (chave === 'hid_tipos') { S.hidTipos = itens; salvarHid(); } else { S.destinatarios = itens; S.remEm = 0; }
    await guardarListas();
    render(); toast('Lista salva.');
    return true;
  } catch (e) { toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); return false; }
}
function formUsuario(u) {
  const novo = !u; u = u || {perfil: 'Operacional', ativo: true};
  const perfis = ['Admin', 'Líder', 'Operacional'];
  sheet(cab(novo ? 'Cadastro' : 'Editar usuário', novo ? 'Novo usuário' : u.nome) +
    (bloqueio(u) ? `<div class="it bloq"><div>${bloqueioTx(u.bloq)}</div><div class="r">${btDesbloquear(u)}</div></div>` : '') +
    `<div class="fld"><label for="uNome">Nome</label><input class="in" id="uNome" value="${esc(u.nome || '')}"></div>` +
    `<div class="fld"><label for="uEmail">E-mail</label><input class="in" id="uEmail" type="email" autocapitalize="off" value="${esc(u.email || '')}"${novo ? '' : ' disabled'}></div>` +
    `<div class="grid2"><div class="fld"><label for="uPerfil">Perfil</label><select class="in" id="uPerfil">${perfis.map(p => `<option${u.perfil === p ? ' selected' : ''}>${p}</option>`).join('')}</select></div>` +
    `<div class="fld"><label for="uGrupo">Grupo</label><select class="in" id="uGrupo"><option value="">Sem grupo</option>${['G1', 'G2', 'G3', 'G4'].map(g => `<option${u.grupo === g ? ' selected' : ''}>${g}</option>`).join('')}</select></div></div>` +
    (novo ? '' : `<label class="ck" style="margin-bottom:16px"><input type="checkbox" id="uAtivo"${u.ativo ? ' checked' : ''}>Usuário ativo</label>`) +
    `<button class="pri" type="button" data-act="salvarUsuario" data-novo="${novo ? 1 : 0}">${novo ? 'Cadastrar' : 'Salvar'}</button>` +
    (!novo && u.ativo ? `<button class="sec" type="button" data-act="redefinirPin" data-email="${esc(u.email)}" style="width:100%;margin-top:10px">Redefinir PIN</button>` : ''));
}
/* PIN provisório: sempre sorteado e mostrado uma vez só; um PIN padrão deixaria qualquer um entrar na conta de outro */
function sortearPin() {
  const a = new Uint32Array(1), n = 10 ** PIN_TAM, lim = Math.floor(2 ** 32 / n) * n;
  do crypto.getRandomValues(a); while (a[0] >= lim);
  return String(a[0] % n).padStart(PIN_TAM, '0');
}
function mostrarPin(u, pin, novo) {
  const msg = `Fire Safety: seu acesso\n\n1. Abra ${new URL('./', location.href).href}\n2. E-mail: ${u.email}\n3. PIN provisório: ${pin}\n\nNa primeira entrada, crie o seu PIN de ${PIN_TAM} números (sem sequência, número repetido ou data de nascimento) e espere aparecer “PIN criado”.`;
  const d = sheet(cab(novo ? 'Usuário cadastrado' : 'PIN redefinido', u.nome) +
    `<div class="pinp"><small>PIN provisório</small><b>${pin.slice(0, 3)} ${pin.slice(3)}</b></div>` +
    `<label class="lb" for="pinMsg">Mensagem para enviar</label><textarea class="in" id="pinMsg" rows="9" readonly></textarea>` +
    `<button class="pri" type="button" data-act="copiarPin">Copiar mensagem</button>` +
    `<p class="note" style="margin:12px 0 0">Envie só para ${esc(u.nome)}. Este PIN não aparece de novo.</p>`, true);
  d.querySelector('#pinMsg').value = msg;
}
async function copiarPin(btn) {
  const c = $('pinMsg');
  try { await navigator.clipboard.writeText(c.value); } catch (e) { c.focus(); c.select(); toast('Texto selecionado. Copie pelo menu do aparelho.', 4000); return; }
  btn.textContent = 'Mensagem copiada'; setTimeout(() => { btn.textContent = 'Copiar mensagem'; }, 2500);
}
async function redefinirPin(email, btn) {
  const u = (S.usuarios || []).find(x => x.email === email); if (!u) return;
  if (btn.dataset.conf !== '1') { btn.dataset.conf = '1'; btn.textContent = 'Confirmar: o PIN atual deixa de valer'; return; }
  const pin = sortearPin();
  ocupado(btn, true, 'Redefinindo…');
  try {
    const r = await rpc('salvar_usuario', {p_token: S.token, p: {nome: u.nome, email: u.email, perfil: u.perfil, grupo: u.grupo || '', ativo: true, pin}});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    mostrarPin(u, pin, false);
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal. Redefina outra vez quando a internet voltar.' : msgErro(e.message), 4000); }
}
// libera a conta em todos os aparelhos e zera a contagem; o PIN não muda
async function desbloquear(email, btn) {
  const u = (S.usuarios || []).find(x => x.email === email); if (!u) return;
  ocupado(btn, true, 'Liberando…');
  try {
    const r = await rpc('desbloquear_usuario', {p_token: S.token, p_email: email});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    delete u.bloq;
    fecharSheet(); render(); toast(nomeCurto(u.nome) + ' já pode entrar, com o mesmo PIN.', 4000);
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo quando a internet voltar.' : msgErro(e.message), 4000); }
}
async function salvarUsuario(novo, btn) {
  const p = {nome: $('uNome').value.trim(), email: $('uEmail').value.trim().toLowerCase(), perfil: $('uPerfil').value, grupo: $('uGrupo').value};
  if (!novo) p.ativo = $('uAtivo').checked;
  if (!p.nome) { toast('Preencha o nome.'); return; }
  if (novo) {
    if ((S.usuarios || []).some(u => u.email === p.email)) { toast('Este e-mail já está cadastrado.'); return; }
    p.pin = sortearPin(); p.novo = true; // o servidor recusa e-mail que já existe
  }
  ocupado(btn, true, 'Salvando…');
  try {
    const r = await rpc('salvar_usuario', {p_token: S.token, p});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    // o PIN aparece antes de qualquer outra consulta: se a internet cair agora, ele não se perde
    if (novo) mostrarPin(p, p.pin, true);
    const d = await rpc('dados', {p_token: S.token, p_desde: new Date().toISOString()}).catch(e => { if (novo) return {}; throw e; });
    if (d.usuarios) S.usuarios = d.usuarios;
    if (!novo) fecharSheet();
    render();
    if (!novo) toast('Usuário atualizado.');
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); }
}

/* ------------------------------------------------------------------ relatos das áreas (página do QR code, pasta area/) e troca de extintor
   Relato aberto deixa o LE ou o hidrante não conforme até alguém da brigada atender ou a liderança descartar (Samuel, 22/12).
   O texto vem de fora, sem login: só entra na tela com esc(). Tudo aqui aparece só com o banco 1.12 (S.b112). */
const REL_NC = {'Inspeção ou manutenção vencida': 'Extintor vencido', 'Extintor usado': 'Extintor usado'};
const REL_FIM = {corrigido: 'Problema corrigido', nao_encontrado: 'Problema não encontrado', confirmado: 'Confirmado pela brigada', trocado: 'Extintor trocado'};
const MOT_TROCA = {vencimento: 'Troca operacional', uso: 'Troca por uso'};
const QUEM_TROCA = {area: 'pedida pela área', sp: 'pela Segurança Patrimonial'};
const problemasDe = rel => [...new Set(rel.flatMap(x => x.problemas || []))];
const motivosLe = (e, rl) => [...e.tnc, ...problemasDe(rl).map(p => REL_NC[p] || p)]; // o que se registrou no mês mais o relato da área em aberto
const tipoRelHid = p => { const t = {'Vazamento': 'Vazamento no hidrante', 'Caixa aberta ou lacre rompido': tipoCaixa()}[p] || p; return S.hidTipos.includes(t) ? t : tipoOutro(); };
const idsRel = f => f.dados.relatos || (f.tipo === 'relato_ok' ? f.dados.ids : []);
/* S.relatos = o que está aberto no servidor. O que já foi atendido neste aparelho e ainda está na fila fica escondido;
   se o registro for descartado da fila, o relato volta para a lista. */
function relIndice() {
  if (S.relx) return S.relx;
  const fechando = new Set(S.fila.flatMap(idsRel)), trocando = new Set(S.fila.filter(f => f.tipo === 'troca').map(f => f.dados.le));
  const x = {todos: [], le: new Map(), hid: new Map(), tro: new Map()};
  for (const r of S.relatos.values()) {
    if (fechando.has(r.id) || (r.assunto === 'troca' && trocando.has(r.le))) continue;
    const m = r.assunto === 'troca' ? x.tro : r.hidrante ? x.hid : x.le, k = r.hidrante || r.le;
    x.todos.push(r); if (m.has(k)) m.get(k).push(r); else m.set(k, [r]);
  }
  return (S.relx = x);
}
const NADA = [];
const relAbertos = () => relIndice().todos;
const relLe = n => relIndice().le.get(n) || NADA, relHid = c => relIndice().hid.get(c) || NADA, relTro = n => relIndice().tro.get(n) || NADA;
const salvarRelatos = () => { S.relx = null; kv.set('relatos', {b112: S.b112, b114: S.b114, itens: [...S.relatos.values()]}).catch(() => {}); };
// na primeira vez vem a lista toda; depois, só o que mudou ('fim' = atendido ou descartado)
function receberRelatos(r, completo) {
  const tinha = S.b112, antes = S.relatos, novos = [];
  S.b112 = Array.isArray(r.relatos); S.b114 = !!r.requisicoes; S.relatos = new Map(completo || !S.b112 ? [] : antes);
  for (const x of r.relatos || []) {
    if (x.fim) S.relatos.delete(x.id); else { S.relatos.set(x.id, x); if (tinha && !antes.has(x.id)) novos.push(x.id); }
  }
  salvarRelatos();
  const L = relAbertos().filter(x => novos.includes(x.id));
  if (L.length === 1) toast((L[0].assunto === 'troca' ? 'Troca pedida pela área: ' : 'Relato da área: ') + (L[0].hidrante || 'LE ' + L[0].le), 5000);
  else if (L.length) toast(L.length + ' relatos novos das áreas', 5000);
}
/* nome e ramal de quem enviou: para quem vai atender, buscados na hora e nunca gravados no aparelho */
const veContato = () => S.b114 || ehGestor();
const textoContato = id => { const c = S.relAdm && S.relAdm.contatos && S.relAdm.contatos[id]; return c ? ' · ' + c : ''; };
const contatoRel = x => `<span data-ctt="${esc(x.id)}">${esc(textoContato(x.id))}</span>`;
async function mostrarContatos() {
  if (!veContato() || !document.querySelector('.sheet:not(.sai) [data-ctt]')) return;
  if (!S.relAdm || Date.now() - S.relAdm.em > 60000) await carregarRelAdm();
  document.querySelectorAll('.sheet:not(.sai) [data-ctt]').forEach(e => { e.textContent = textoContato(e.dataset.ctt); });
}
/* quem está atendendo: qualquer pessoa da brigada assume; depois de 12 h, outra pode assumir no lugar (o servidor confere) */
const comQuem = L => L.filter(x => x.assumido).sort((a, b) => (a.assumido_em < b.assumido_em ? 1 : -1))[0];
const podeAssumir = L => S.b114 && L.some(x => !x.assumido || (x.assumido !== S.user.nome && Date.now() - new Date(x.assumido_em) > 12 * 36e5));
const atendendo = q => (q ? `<p class="atd">Em atendimento por ${esc(q.assumido)} desde ${fDataHora(q.assumido_em).replace(/\/\d{4},/, ',')}</p>` : '');
const listaRelatos = rel => rel.length ? `<ul class="tl rel">${rel.map(x => `<li><b${x.assunto === 'troca' ? '' : ' class="red"'}>${x.assunto === 'troca' ? '' : 'Relato da área: '}${textoRelato(x)}</b>${x.detalhe ? '<br>' + esc(x.detalhe) : ''}<small>${fDataHora(x.criado_em)}${contatoRel(x)}</small>${ehGestor() ? `<button class="tog" type="button" data-act="descRel" data-id="${esc(x.id)}">Descartar</button>` : ''}</li>`).join('')}</ul>${atendendo(comQuem(rel))}${podeAssumir(rel) ? '<button class="sec full" type="button" data-act="assumirRel">Assumir o atendimento</button>' : ''}` : '';
const relDaFicha = f => (f.dataset.rhid ? relHid(f.dataset.rhid) : relLe(+f.dataset.rle).concat(relTro(+f.dataset.rle)));
const caixaRel = (k, v, L) => (L.length ? `<div id="relBox" data-${k}="${esc(v)}">${listaRelatos(L)}</div>` : '');
async function assumirRel(btn) {
  const f = $('relBox'); if (!f) return;
  if (!S.online) return toast('Assumir precisa de sinal.');
  const ids = relDaFicha(f).map(x => x.id);
  ocupado(btn, true, 'Aguarde…');
  try {
    const r = await rpc('assumir_relatos', {p_token: S.token, p_ids: ids});
    if (r.ok) { ids.forEach(id => { const x = S.relatos.get(id); if (x) S.relatos.set(id, Object.assign({}, x, {assumido: r.assumido, assumido_em: r.assumido_em})); }); salvarRelatos(); toast('Você assumiu o atendimento.'); }
    else { toast(r.erro, 4000); await sincronizar(); }
    // só a parte dos relatos muda: o que já foi preenchido na ficha continua
    if (f.isConnected) { f.innerHTML = listaRelatos(relDaFicha(f)); mostrarContatos(); } render();
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo.' : msgErro(e.message)); }
}
const fimRelato = x => (x.situacao === 'novo' ? '<span class="fz red">Em aberto</span>' : `<span class="fz ${x.situacao === 'descartado' ? '' : 'ok'}">${x.situacao === 'descartado' ? 'Descartado' : REL_FIM[x.resultado] || 'Atendido'}</span>${x.motivo_descarte ? ': ' + esc(x.motivo_descarte) : ''}${x.encerrado_em ? ' em ' + fDataHora(x.encerrado_em) : ''}${x.encerrado_por ? ' · ' + esc(nomeDe(x.encerrado_por)) : ''}`);
const textoRelato = x => (x.assunto === 'troca' ? 'Troca pedida pela área' : esc((x.problemas || []).join(', '))) + (x.sigla ? ' · ' + esc(x.sigla) : '');
const histRelatos = L => L && L.length ? `<h3 class="sh3">Relatos da área</h3><ul class="tl">${L.map(x => `<li><b>${textoRelato(x)}</b>${x.detalhe ? '<br>' + esc(x.detalhe) : ''}<br>${fimRelato(x)}<small>Enviado em ${fDataHora(x.criado_em)}</small></li>`).join('')}</ul>` : '';
const MOT_DESC = ['Não procede', 'Relato repetido', 'Não cabe neste canal', 'Teste'];
function descartarRelatos(ids) {
  if (!ids.length) return toast('Marque o que quer descartar.');
  if (!S.online) return toast('Descartar precisa de sinal.');
  const d = janela({titulo: ids.length > 1 ? `Descartar ${ids.length} relatos?` : 'Descartar o relato?', texto: 'Volta a valer a situação anterior. O motivo e o seu nome ficam no histórico.',
    corpo: S.b114 ? `<div class="checks" role="radiogroup" aria-label="Motivo">${MOT_DESC.concat('Outro').map(t => `<label class="ck"><input type="radio" name="motDesc" value="${t}">${t}</label>`).join('')}</div><input class="in hide" id="motOutro" maxlength="120" placeholder="Escreva o motivo" aria-label="Motivo">` : '',
    acoes: [['Descartar', b => { enviarDescarte(d, ids, b); return false; }, 'pri'], ['Cancelar', null, 'sec']]});
  d.addEventListener('change', e => { if (e.target.name === 'motDesc') { const o = $('motOutro'), m = e.target.value === 'Outro'; o.classList.toggle('hide', !m); if (m) o.focus(); } });
}
async function enviarDescarte(d, ids, btn) {
  const m = d.querySelector('[name=motDesc]:checked'), p = {p_token: S.token, p_ids: ids};
  if (S.b114) {
    if (!m) return toast('Escolha o motivo.');
    p.p_motivo = m.value === 'Outro' ? $('motOutro').value.trim() : m.value;
    if (p.p_motivo.length < 3) { toast('Escreva o motivo.'); return $('motOutro').focus(); }
  }
  const x = S.relatos.get(ids[0]), ficha = $('relBox');
  ocupado(btn, true, 'Descartando…');
  try {
    const r = await rpc('descartar_relatos', p);
    if (!r.ok) { ocupado(btn, false); return toast(r.erro); }
    ids.forEach(id => S.relatos.delete(id)); salvarRelatos(); S.rsel = null; fecharJanela(); fecharSheet(); render(); if (!ficha) carregarRelAdm();
    if (ficha && x) { if (x.hidrante) abrirHid(x.hidrante); else abrirLe(x.le); }
    toast(ids.length > 1 ? ids.length + ' relatos descartados.' : 'Relato descartado. Vale de novo a situação anterior.');
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); }
}
/* hidrante: atendeu o relato sem abrir irregularidade */
function resolverRel(c, btn) {
  const b = $('relHidActs'); if (!b || document.querySelector('.resol')) return;
  btn.hidden = true;
  b.insertAdjacentHTML('afterend', `<div class="resol rel"><span class="lb">O que foi encontrado</span><div class="checks dois"><label class="ck"><input type="radio" name="relRes" value="corrigido">Problema corrigido</label><label class="ck"><input type="radio" name="relRes" value="nao_encontrado">Problema não encontrado</label></div><button class="pri" type="button" data-act="confRel" data-cod="${esc(c)}">Confirmar</button></div>`);
}
async function confirmarRel(c, btn) {
  const r = document.querySelector('.resol input[name=relRes]:checked'), ids = relHid(c).map(x => x.id);
  if (!r) { toast('Marque se foi corrigido ou não foi encontrado.'); return; }
  ocupado(btn, true, 'Salvando…');
  try { await enfileirar('relato_ok', {ids, hidrante: c, res: r.value, feito_em: new Date().toISOString()}); }
  catch (e) { ocupado(btn, false); toast('Não foi possível salvar no aparelho: ' + e.message); return; }
  fecharSheet(); render(); abrirHid(c);
  toast('Relato atendido. ' + (S.online ? 'Enviando…' : 'Será enviado quando o sinal voltar.'));
  sincronizar();
}

/* Trocar extintor (regra do Samuel, 22/12; o servidor confere de novo):
   LE sem inspeção no mês = vale como a inspeção, conforme; não conforme = reinspeção conforme; já conforme = só muda os dados. */
const NC_DA_TROCA = t => CARGA_NC(t) || FALTA_LOCAL(t); // a própria troca resolve
// Cada extintor tem um CII só. Se o número já está em outro LE, ou foi digitado errado, ou o extintor saiu de lá.
// O zero da frente não conta: 00725 é o 725 (pedido do Samuel, 23/12; vale também no banco 1.23).
const chaveCii = c => String(c || '').trim().toUpperCase().replace(/\s+/g, ' ').replace(/^[0 ]+/, '').slice(0, 60);
const lesComCii = (cii, n) => { const k = chaveCii(cii); return k ? lesAtivos().filter(l => l.numero !== n && chaveCii(l.cii) === k) : []; };
// Em vários LEs, o cadastro antigo é que está errado: ninguém apaga o CII de todos de uma vez. A troca entra e a repetição fica na Auditoria.
function tirarCii(cii, L, campo, troca) {
  return new Promise(fim => {
    const um = L.length === 1, l = L[0], onde = um ? `no LE ${l.numero}${l.area ? ', ' + l.area : ''}${l.localizacao ? ', ' + l.localizacao : ''}` : `nos LEs ${L.map(x => x.numero).slice(0, 6).join(', ')}${L.length > 6 ? '…' : ''}`;
    let ok = false;
    const d = janela({titulo: 'CII já cadastrado', texto: `O CII ${chaveCii(cii)} está ${onde}. Cada extintor tem um CII só.${um ? '' : troca ? ' Confira o número no extintor.' : ' Peça ao Admin para acertar os repetidos.'}`,
      acoes: [['Corrigir o número', null, 'pri'], ...(um || troca ? [[um ? `O extintor saiu de lá: tirar do LE ${l.numero}` : 'O número está certo: registrar a troca', () => { ok = true; }, 'sec']] : [])]});
    const fechar = d.fechar;
    d.fechar = async () => {
      fechar();
      if (!ok) { if (campo.isConnected) { campo.focus(); campo.select(); } return fim(false); }
      try { if (um) await gravarLe(l.numero, {cii: ''}); }
      catch (e) { toast('Não foi possível salvar no aparelho: ' + e.message); return fim(false); }
      fim(campo.isConnected);
    };
  });
}
function trocarLe(n) {
  const l = S.les.get(n); if (!l) return;
  const e = indice().porLe.get(n), ult = ultimoRegistro(n), rl = relLe(n), pt = relTro(n), noMes = !!(e && e.ultima);
  const itens = ult && ult.status === 'nc' ? ult.tipos.filter(t => !NC_DA_TROCA(t)) : [];
  const efeito = !noMes ? 'Vale como a inspeção deste mês, conforme.' : e.ultima.status === 'nc' || rl.length ? 'Vale como reinspeção, conforme.' : 'Mudam só os dados do extintor.';
  const tipos = [...new Set([...TIPOS_EXT, ...lesAtivos().map(x => x.tipo).filter(Boolean)])], hoje = mesDe(Date.now());
  const par = (nome, tit, ops) => `<span class="lb">${tit}</span><div class="checks dois">${ops.map(([v, t]) => `<label class="ck"><input type="radio" name="${nome}" value="${v}">${t}</label>`).join('')}</div>`;
  sheet(cab('LE ' + n, 'Trocar extintor') +
    `<p class="note" style="margin-top:-6px">${efeito}</p>` + (rl.length || pt.length ? `<ul class="tl rel">${rl.concat(pt).map(x => `<li><b>${x.assunto === 'troca' ? '' : 'Relato da área: '}${textoRelato(x)}</b>${x.detalhe ? '<br>' + esc(x.detalhe) : ''}</li>`).join('')}</ul>` : '') +
    par('trSol', 'Quem pediu a troca', [['area', 'Área'], ['sp', 'Segurança Patrimonial']]) +
    par('trMot', 'Tipo de troca', [['vencimento', 'Troca operacional'], ['uso', 'Troca por uso']]) +
    `<h3 class="sh3">Extintor novo</h3>` + (temCamera() ? '<button type="button" class="sec full" data-act="lerNovo">Ler a etiqueta com a câmera</button>' : '') +
    `<div class="grid2"><div class="fld"><label for="trCii">CII</label><input class="in" id="trCii" data-cii autocomplete="off" maxlength="60">${l.cii ? `<p class="note">Atual: ${esc(l.cii)}</p>` : ''}</div>` +
    `<div class="fld"><label for="trVal">Validade</label><input class="in" id="trVal" type="month" min="${hoje}" max="${mesMais(hoje, 120)}">${l.validade ? `<p class="note">Atual: ${fValidade(l.validade)}</p>` : ''}</div></div>` +
    `<div class="grid3"><div class="fld"><label for="trTipo">Tipo</label><select class="in" id="trTipo"><option value="">Escolha</option>${tipos.map(t => `<option${l.tipo === t ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></div>` +
    `<div class="fld"><label for="trCarga">Carga</label><input class="in" id="trCarga" inputmode="decimal" maxlength="7" value="${l.carga != null ? esc(String(l.carga).replace('.', ',')) : ''}"></div>` +
    `<div class="fld"><label for="trUnid">Unidade</label><select class="in" id="trUnid">${['KG', 'LT'].map(u => `<option${(l.unidade || 'KG') === u ? ' selected' : ''}>${u}</option>`).join('')}</select></div></div>` +
    (itens.length ? `<span class="lb">Também foi corrigido no local</span><div class="checks">${itens.map(t => `<label class="ck"><input type="checkbox" name="trCorr" value="${esc(t)}">${esc(nomeNc(t, ehAlta(l)))}</label>`).join('')}</div><p class="note" style="margin-top:-8px">O que não for marcado deixa o LE não conforme.</p>` : '') +
    `<div class="fld"><label for="trObs">Observação (opcional)</label><textarea class="in" id="trObs" rows="2" maxlength="300"></textarea></div>` +
    `<button class="pri" type="button" data-act="salvarTroca" data-n="${n}">Registrar troca</button>`);
}
async function salvarTroca(n, btn) {
  const l = S.les.get(n), marc = k => { const r = document.querySelector(`input[name=${k}]:checked`); return r ? r.value : ''; };
  const solicitante = marc('trSol'), mot = marc('trMot'), cii = chaveCii($('trCii').value), val = $('trVal').value, tipo = $('trTipo').value, carga = $('trCarga').value.trim().replace(',', '.'), unidade = $('trUnid').value;
  const hoje = mesDe(Date.now());
  const falta = !solicitante ? 'Informe quem pediu a troca.' : !mot ? 'Informe se foi troca operacional ou por uso.' : !cii ? 'Informe o CII do extintor novo.'
    : cii === chaveCii(l.cii) ? 'O CII é o mesmo do extintor atual. Informe o do extintor novo.' : !val ? 'Informe a validade do extintor novo.' : val < hoje || val > mesMais(hoje, 120) ? 'Confira a validade do extintor novo.'
    : !tipo ? 'Escolha o tipo.' : !/^\d{1,4}(\.\d{1,2})?$/.test(carga) || !+carga ? 'Carga inválida. Use só números, ex.: 6 ou 2,5.' : '';
  if (falta) { toast(falta, 4000); return; }
  const rep = lesComCii(cii, n); if (rep.length && !await tirarCii(cii, rep, $('trCii'), true)) return;
  const e = indice().porLe.get(n), ult = ultimoRegistro(n), rl = relLe(n), pt = relTro(n);
  const pend = ult && ult.status === 'nc' ? ult.tipos : [], corrigidos = pend.filter(NC_DA_TROCA).concat([...document.querySelectorAll('input[name=trCorr]:checked')].map(i => i.value));
  const resta = pend.filter(t => !corrigidos.includes(t)), gera = !(e && e.ultima && e.ultima.status === 'ok') || rl.length > 0;
  const obs = $('trObs').value.trim() || null, agora = new Date().toISOString(), id = uuid(), validade = ultimoDia(val);
  ocupado(btn, true, 'Salvando…');
  try {
    if (gera) {
      const i = {id: id + '-i', le: n, status: resta.length ? 'nc' : 'ok', tipos: resta, motivo: null, obs, inspetor: S.user.email, feito_em: agora, pendente: true};
      await DB.put('insp', i); S.insp.set(i.id, i);
    }
    const novo = Object.assign({}, l, {cii, tipo, carga: +carga, unidade, validade});
    S.les.set(n, novo); await DB.put('les', novo);
    await enfileirar('troca', {id, le: n, solicitante, motivo: mot, cii, tipo, carga: +carga, unidade, validade, obs, corrigidos, relatos: rl.map(x => x.id), feito_em: agora});
    if (gera) anotarLocal(id + '-i');
  } catch (x) { ocupado(btn, false); toast('Não foi possível salvar no aparelho: ' + x.message); return; }
  invalidar(); if (gera && S.view === 'ronda') S.rd.le = null;
  fecharSheet(); render();
  toast((resta.length ? `Troca registrada. O LE ${n} continua não conforme: ${nomesNc(resta, l)}. ` : 'Troca registrada. ') + (S.online ? 'Enviando…' : 'Será enviada quando o sinal voltar.'), resta.length ? 5000 : 2800);
  sincronizar();
}

/* Painel › Trocas: por mês, área, tipo (operacional ou por uso; no banco, a operacional segue com o nome 'vencimento') e quem pediu. A planilha dos bombeiros de 2026 entra sem motivo. */
function gColsPilha(cols) {
  const mx = Math.max(1, ...cols.map(c => c.p.reduce((a, x) => a + x[0], 0)));
  return `<div class="vcols m12">${cols.map(c => { const t = c.p.reduce((a, x) => a + x[0], 0); return `<div class="vc emp"${t ? ` data-tip="${esc(c.tip)}"` : ''}><b>${t ? nf(t) : ''}</b>${c.p.filter(x => x[0]).map(([v, k]) => `<i class="${k}" style="height:${v / mx * 78}%"></i>`).join('')}</div>`; }).join('')}</div>` +
    `<div class="vax m12" aria-hidden="true">${MESES.map(r => `<span>${r}</span>`).join('')}</div>`;
}
function vPainelTro() {
  const anoAt = anoHoje(), ano = anoPainel(), k = 'tro' + ano;
  carregarPainel(k, 'painel_trocas', {p_ano: ano});
  const d = panoD(k);
  if (!d) return semPainel(k, 'painel_trocas', 'o ano de ' + ano);
  const vazio = () => ({uso: 0, vencimento: 0, sem: 0}), soma = o => o.uso + o.vencimento + o.sem;
  const mes = MESES.map(vazio), area = {}, tipo = {}, quem = {area: vazio(), sp: vazio()}; let app = 0, plan = 0;
  const por = (m, a, t, mot, n) => { mes[m - 1][mot] += n; (area[a] = area[a] || vazio())[mot] += n; tipo[t] = (tipo[t] || 0) + n; };
  d.linhas.forEach(([m, a, sol, mot, t, n]) => { app += n; por(m, a || 'Área não informada', t || 'Sem tipo', mot || 'sem', n); if (quem[sol]) quem[sol][mot || 'sem'] += n; });
  d.hist.forEach(([m, a, t, n]) => { plan += n; por(m, a, t, 'sem', n); });
  const tot = app + plan, uso = mes.reduce((x, m) => x + m.uso, 0), ven = mes.reduce((x, m) => x + m.vencimento, 0), cm = uso + ven, ped = soma(quem.area), sp = soma(quem.sp), mi = +hojeIso().slice(5, 7) - 1;
  S.sub = 'Trocas de extintor em ' + ano;
  const abertos = relAbertos().filter(x => x.assunto === 'troca').sort((a, b) => (a.criado_em < b.criado_em ? -1 : 1));
  const LEG = [['Por uso', 's-a'], ['Operacional', 's-v'], ['Motivo não registrado', 's-pe']].filter((x, i) => [uso, ven, tot - cm][i] || i < 2), leg = `<div class="lleg cheia">${LEG.map(([n, c]) => `<span><i class="${c}"></i>${n}</span>`).join('')}</div>`;
  const partes = o => [['Por uso', o.uso, 's-a'], ['Operacional', o.vencimento, 's-v'], ['Motivo não registrado', o.sem, 's-pe']], dica = o => partes(o).filter(p => p[1]).map(([r, v]) => `${r.toLowerCase()} ${nf(v)}`).join(' · ');
  let h = `<section class="kband"><div><div class="kh"><b>${nf(tot)}</b><span>${tot === 1 ? 'troca' : 'trocas'} em ${ano}</span></div><p class="note" style="margin:14px 0 0">${plan ? `${nf(plan)} da planilha dos bombeiros, sem motivo nem quem pediu · ${nf(app)} pelo app` : `${ano === anoAt ? nf(soma(mes[mi])) + ' em ' + nomeMes(mesDe(Date.now())).split(' ')[0] : 'registradas pelo app'}`}</p></div>` +
    kpiH(cm ? pctInt(uso, cm) + '%' : '–', 'Trocas por uso', cm ? `${nf(uso)} por uso · ${nf(ven)} operacionais` : 'conta as trocas feitas pelo app') +
    kpiH(ped + sp ? pctInt(ped, ped + sp) + '%' : '–', 'Pedidas pela área', ped + sp ? `${nf(ped)} pela área · ${nf(sp)} pela Seg. Patrimonial` : 'conta as trocas feitas pelo app') +
    kpiH(nf(abertos.length), 'Pedidos em aberto', 'das áreas, pelo QR code', abertos.length > 0) + `</section>`;
  const sMes = secao('Trocas por mês', leg + gColsPilha(mes.map((m, i) => ({p: [[m.sem, 's-pe'], [m.vencimento, 's-v'], [m.uso, 's-a']], tip: `${MESES[i]}/${ano}: ${plural(soma(m), 'troca', 'trocas')} · ${dica(m)}`}))), '', 'pfull0');
  const aE = Object.entries(area).sort((a, b) => soma(b[1]) - soma(a[1]) || a[0].localeCompare(b[0], 'pt-BR')).slice(0, 12);
  const sArea = secao('Áreas que mais trocam', aE.length ? gPilhas(aE.map(([a, o]) => [a, partes(o), soma(o)]), LEG, true) : '<p class="note">Nenhuma troca no ano.</p>', aE.length > 11 ? '12 primeiras' : '');
  const sQuem = secao('Quem pediu e por quê', ped + sp ? gPilhas([['Área', partes(quem.area), ped], ['Seg. Patrimonial', partes(quem.sp), sp]], LEG.slice(0, 2), true) : '<p class="note">Aparece a partir da primeira troca registrada no LE.</p>');
  const tE = Object.entries(tipo).sort((a, b) => b[1] - a[1]), mT = Math.max(1, ...tE.map(x => x[1]));
  const sTipo = secao('Tipo de extintor', gLista(tE.map(([t, n]) => [t, `${nf(n)} · ${pctInt(n, tot)}%`, n / mT * 100]), 'Nenhuma troca no ano.'));
  const sAb = abertos.length ? secao('Pedidos em aberto', abertos.slice(0, 8).map(x => `<button type="button" class="prow" data-le="${x.le}"><span>LE ${x.le}${x.sigla ? ' · ' + esc(x.sigla) : ''}</span><b>${fData(x.criado_em).slice(0, 5)}</b></button>`).join('') + (abertos.length > 8 ? `<button type="button" class="link" data-irtro="1">Ver os ${abertos.length}</button>` : '')) : '';
  return h + `<div class="pgrid">${sMes}${sArea}${sAb}${sQuem}${sTipo}</div>`;
}

/* Painel › Resolução (pedido do Samuel, 23/12): o que entrou, o que foi resolvido e o que segue em aberto, por ano, mês e dia.
   Taxa = resolvidas ÷ (resolvidas + em aberto no fim do período). As contas vêm prontas do banco (painel_resolucao). */
const FRENTES = [['ven', 'Extintores vencidos'], ['nc', 'Outras falhas de extintor'], ['hid', 'Hidrantes'], ['sol', 'Pedidos das áreas']];
const taxa = (r, a) => (r + a ? pctInt(r, r + a) + '%' : '–');
// duas colunas por mês ou por dia: b = cinza, a = cor do tema
function gDuo(itens, nB, nA, un, cls) {
  const mx = Math.max(1, ...itens.map(x => Math.max(x.a, x.b)));
  return `<div class="lleg par"><span><i class="s-b"></i>${nB}</span><span><i class="s-a"></i>${nA}</span></div><div class="vcols ${cls}">${itens.map(x => `<div class="vc par"${x.a || x.b ? ` data-tip="${x.t}: ${nf(x.b)} ${un[0]}, ${nf(x.a)} ${un[1]}"` : ''}><i class="s-b" style="height:${x.b / mx * 90}%"></i><i class="s-a" style="height:${x.a / mx * 90}%"></i></div>`).join('')}</div>` +
    `<div class="vax ${cls}" aria-hidden="true">${itens.map(x => `<span>${x.r}</span>`).join('')}</div>`;
}
// tabela de números: linhas = [rótulo, valores, atributo do toque]
const gTab = (cab, linhas, cls) => `<div class="gtab${cls ? ' ' + cls : ''}" role="table" style="--n:${cab.length - 1}"><div role="row" class="gth">${cab.map(c => `<span role="columnheader">${c}</span>`).join('')}</div>${linhas.map(([r, v, at]) => `<${at ? `button type="button" ${at}` : 'div'} role="row"><span role="cell">${r}</span>${v.map(x => `<b role="cell">${x}</b>`).join('')}</${at ? 'button' : 'div'}>`).join('')}</div>`;
function irTrat(k) { // da linha do painel para a lista do que falta tratar
  const [f, x] = [k.slice(0, 3), k.slice(4)];
  S.limite = PAGINA; S.trat = x || 'todas'; S.q = S.area = S.grupo = S.harea = S.hgrupo = '';
  if (f === 'sol') { S.view = 'req'; S.rqf = x; S.trat = ''; S.rsel = null; } else if (f === 'hid') { S.view = 'hid'; S.hview = 'trat'; } else { S.view = 'les'; S.lview = 'trat'; }
  render(); scrollTo(0, 0);
}
function vPainelRes(seg) {
  const hj = hojeIso(), anoAt = +hj.slice(0, 4), mAt = +hj.slice(5, 7), ano = anoPainel(), k = 'res' + ano;
  carregarPainel(k, 'painel_resolucao', {p_ano: ano});
  const d = panoD(k);
  if (!d) return topoPainel(seg) + semPainel(k, 'painel_resolucao', 'o ano de ' + ano);
  const dMes = d.desde && +d.desde.slice(0, 4) === ano ? +d.desde.slice(5, 7) : 1, ate = ano === anoAt ? mAt : 12, meses = []; for (let m = Math.min(dMes, ate); m <= ate; m++) meses.push(m);
  const mes = meses.includes(S.rmes) ? S.rmes : 0, F = S.rfr, fim = mes || ate, noMes = (x, m) => +x.slice(0, 2) === m, daF = x => !F || x[1] === F;
  const soma = (L, i) => L.reduce((a, x) => a + x[i], 0), D = d.dias.filter(daF), noP = x => !mes || noMes(x[0], mes), P = D.filter(noP), SA = d.saldo.filter(daF), ab = m => soma(SA.filter(x => x[0] === m), 3);
  const ent = soma(P, 3), re = soma(P, 4), aberto = ab(fim), tp = (d.tempo.find(x => x[0] === mes && x[1] === F) || [])[2];
  const nMes = m => nomeMes(`${ano}-${String(m).padStart(2, '0')}`).split(' ')[0], per = mes ? nMes(mes) + ' de ' + ano : String(ano), nF = F ? FRENTES.find(x => x[0] === F)[1] : '', hojeP = ano === anoAt && fim === mAt;
  const comp = (i, v) => !mes ? `média de ${nf(Math.round(v / meses.length))} por mês` : meses.includes(mes - 1) ? `${nf(soma(D.filter(x => noMes(x[0], mes - 1)), i))} em ${nMes(mes - 1)}` : '';
  let h = topoPainel(seg, selPainel('rMes', 'Período', [[0, anosPainel().length > 1 ? 'Ano inteiro' : 'Ano de ' + ano], ...meses.slice().reverse().map(m => [m, cap(nMes(m))])], mes), selPainel('rFr', 'O que mostrar', [['', 'Tudo'], ...FRENTES], F));
  h += `<section class="kband"><div><div class="kh"><b>${taxa(re, aberto)}</b><span>de resolução em ${per}</span></div><p class="note" style="margin:14px 0 0">${nF ? esc(nF) + ': ' : ''}${nf(re)} ${re === 1 ? 'resolvida' : 'resolvidas'} e ${nf(aberto)} em aberto${hojeP ? ' hoje' : ' no fim do período'}.${tp != null ? ` Metade das resolvidas levou até ${plural(Math.max(1, Math.round(tp)), 'dia', 'dias')}.` : ''}</p></div>` +
    kpiH(nf(re), 'Resolvidas', comp(4, re)) +
    kpiH(nf(ent), 'Entraram', comp(3, ent)) +
    kpiH(nf(aberto), 'Em aberto', mes && meses.includes(mes - 1) ? `${nf(ab(mes - 1))} no fim de ${nMes(mes - 1)}` : hojeP ? 'hoje' : 'no fim do ano', aberto > 0) + '</section>';
  // evolução: por mês no ano, por dia no mês
  const nDias = mes ? new Date(ano, mes, 0).getDate() : 0, porDia = (L, ia, ib) => { const v = Array.from({length: nDias + 1}, () => [0, 0]); L.forEach(x => { if (noMes(x[0], mes)) { const q = v[+x[0].slice(3)]; q[0] += x[ia]; q[1] += x[ib]; } }); return v; };
  const cols = (L, ia, ib) => mes ? porDia(L, ia, ib).slice(1).map(([a, b], i) => ({a, b, r: i === 0 || (i + 1) % 5 === 0 ? i + 1 : '', t: `${i + 1}/${mes}`})) : MESES.map((r, i) => { const Q = L.filter(x => noMes(x[0], i + 1)); return {a: soma(Q, ia), b: soma(Q, ib), r, t: `${r}/${ano}`}; });
  const cl = mes ? 'm31' : 'm12';
  const sEv = secao(mes ? 'Entraram e resolvidas por dia' : 'Entraram e resolvidas por mês', gDuo(cols(D, 4, 3), 'Entraram', 'Resolvidas', ['entraram', 'resolvidas'], cl), mes ? cap(per) : '', 'pfull0');
  const linhasDia = (L, cs) => { const v = {}; L.forEach(x => { if (noMes(x[0], mes)) { const q = v[x[0]] = v[x[0]] || cs.map(() => 0); cs.forEach((c, i) => { q[i] += x[c]; }); } }); return Object.entries(v).sort().map(([a, q]) => [a.slice(3) + '/' + a.slice(0, 2), q.map(nf)]); };
  const lHist = mes ? linhasDia(D, [3, 4]) : meses.slice().reverse().map(m => { const Q = D.filter(x => noMes(x[0], m)), r = soma(Q, 4), a = ab(m); return [cap(nMes(m)), [nf(soma(Q, 3)), nf(r), nf(a), taxa(r, a)], `data-rmes="${m}"`]; });
  const sHist = secao(mes ? 'Dia a dia' : 'Mês a mês', lHist.length ? gTab(mes ? ['Dia', 'Entraram', 'Resolvidas'] : ['Mês', 'Entraram', 'Resolvidas', 'Em aberto', 'Taxa'], lHist, mes ? 'rola' : '') : '<p class="note">Nenhum movimento no período.</p>');
  // por assunto: as frentes ou, com uma escolhida, os itens dela
  const rep = {}, um = F === 'ven' || F === 'nc' ? x => (rep[assunto(x)] = rep[assunto(x)] || x) : x => x; // itens com o mesmo nome curto numa linha só
  const por = (i, L) => { const g = {}; L.forEach(x => { const k = um(x[i]); (g[k] = g[k] || []).push(x); }); return g; }, sF = SA.filter(x => x[0] === fim), i0 = F ? 2 : 1, gP = por(i0, P), gS = por(i0, sF), chaves = F ? [...new Set([...Object.keys(gP), ...Object.keys(gS)])] : FRENTES.map(x => x[0]).filter(x => x !== 'hid' || S.hid.size);
  const linha = (c, nome, at) => { const r = soma(gP[c] || [], 4), a = soma(gS[c] || [], 3); return [esc(nome), [nf(soma(gP[c] || [], 3)), nf(r), nf(a), taxa(r, a)], at, a]; };
  const lAs = F ? chaves.map(c => linha(c, F === 'ven' || F === 'nc' ? assunto(c) : c.replace(/\s*\(.*\)$/, ''), hojeP ? `data-rtr="${F === 'sol' ? 'sol:' + (/^troca/i.test(c) ? 'tro' : 'irr') : F === 'hid' ? 'hid:' + esc(c) : 'ext:' + esc(c)}"` : '')).sort((a, b) => b[3] - a[3]) : chaves.map(c => linha(c, FRENTES.find(x => x[0] === c)[1], `data-rfr="${c}"`));
  if (!F || F === 'ven' || F === 'nc') { const r = soma(P, 5), a = soma(sF, 4); lAs.push(['Reincidentes<small>já contados acima</small>', ['', nf(r), nf(a), taxa(r, a)], hojeP ? 'data-rtr="ext:rc"' : '']); }
  const desc = (d.descartadas || []).filter(x => !mes || x[0] === mes).reduce((a, x) => a + x[1], 0);
  const sAs = secao(F ? 'Por item' : 'Por assunto', gTab([F ? 'Item' : 'Assunto', 'Entraram', 'Resolvidas', 'Em aberto', 'Taxa'], lAs) + (F ? `<button type="button" class="link" data-rfr="">Ver todas as pendências</button>` : ''));
  const id = d.idade.filter(x => !F || x[0] === F), sId = hojeP ? secao('Há quanto tempo está em aberto', gPilha([['Até 30 dias', soma(id, 1), 't1'], ['31 a 90 dias', soma(id, 2), 't2'], ['91 dias a 1 ano', soma(id, 3), 't3'], ['Mais de 1 ano', soma(id, 4), 't4']], 'Tempo em aberto'), 'Hoje. O vencido conta desde a validade') : '';
  // trocas: as duas portas de entrada juntas
  const T = d.trocas.filter(x => !mes || noMes(x[0], mes)), q = (s, m) => T.filter(x => x[1] === s && x[2] === m).reduce((a, x) => a + x[3], 0), pl = d.trocas_hist.filter(x => !mes || x[0] === mes).reduce((a, x) => a + x[1], 0);
  const lT = [['Segurança Patrimonial', 'sp'], ['Área', 'area']].map(([n, s]) => { const o = q(s, 'vencimento'), u = q(s, 'uso'); return [n, [nf(o), nf(u), nf(o + u)]]; }), nT = soma(T, 3);
  const sTr = !F || F === 'ven' || F === 'sol' ? secao('Extintores trocados', (nT ? gTab(['Quem pediu', 'Operacional', 'Por uso', 'Total'], lT.concat([['<b>Total</b>', [nf(q('sp', 'vencimento') + q('area', 'vencimento')), nf(q('sp', 'uso') + q('area', 'uso')), nf(nT)]]])) : `<p class="note">Nenhuma troca registrada no aplicativo em ${per}.</p>`) + (pl ? `<p class="note">Mais ${nf(pl)} da planilha dos bombeiros, sem quem pediu.</p>` : '')) : '';
  h += `<div class="pgrid duas">${sEv}${sAs}${sHist}${sId}${sTr}</div>`;
  if (F === 'sol' && desc) h += `<p class="note" style="margin-top:24px">${plural(desc, 'pedido descartado não conta', 'pedidos descartados não contam')}.</p>`;
  if (S.hid.size && (!F || F === 'hid')) h += vResTH(d.th, {mes, ano, per, meses, cols, cl, noMes, linhasDia, nMes});
  return h + (d.desde && +d.desde.slice(0, 4) === ano ? `<p class="note" style="margin-top:32px">Contado desde ${fDia(d.desde)}. Cada falha conta uma vez, do registro até a correção.</p>` : '');
}
// teste hidrostático: as mangueiras não entram na taxa, porque o que conta é o envio do ano
function vResTH(th, o) {
  const D = th.dias, P = D.filter(x => !o.mes || o.noMes(x[0], o.mes)), so = (L, i) => L.reduce((a, x) => a + x[i], 0), pv = th.vence[0];
  const L = o.mes ? o.linhasDia(D, [1, 2, 3, 4]) : [...new Set(D.map(x => +x[0].slice(0, 2)))].sort((a, b) => b - a).map(m => { const Q = D.filter(x => o.noMes(x[0], m)); return [cap(o.nMes(m)), [1, 2, 3, 4].map(i => nf(so(Q, i))), `data-rmes="${m}"`]; });
  return `<h2 class="pgh">Teste hidrostático das mangueiras</h2><section class="kband qua"><div>${''}<b class="kv1${th.vencidas ? ' red' : ''}">${nf(th.vencidas)}</b><span class="kl">Com teste vencido</span><span class="ks">${pv ? `próximas: ${nf(pv[1])} em ${nomeMes(pv[0])}` : ''}</span></div>` +
    kpiH(nf(th.sem), 'Sem teste registrado', `em ${plural(th.sem_hid, 'hidrante', 'hidrantes')}, de ${nf(th.total)} mangueiras`, th.sem > 0) + kpiH(nf(so(P, 1)), 'Recolhidas', 'em ' + o.per) + kpiH(nf(so(P, 2)), 'Enviadas para teste', 'em ' + o.per) + '</section>' +
    `<div class="pgrid duas">${secao(o.mes ? 'Recolhidas e enviadas por dia' : 'Recolhidas e enviadas por mês', gDuo(o.cols(D, 2, 1), 'Recolhidas', 'Enviadas', ['recolhidas', 'enviadas'], o.cl), o.mes ? cap(o.per) : '', 'pfull0')}` +
    secao(o.mes ? 'Dia a dia' : 'Mês a mês', (L.length ? gTab([o.mes ? 'Dia' : 'Mês', 'Recolhidas', 'Enviadas', 'Voltaram', 'Baixa'], L, o.mes ? 'rola' : '') : '<p class="note">Nenhum movimento no período.</p>') + (th.sem_data.ret && !o.mes ? `<p class="note">Voltaram antes de o aplicativo guardar a data: ${nf(th.sem_data.ret)}.</p>` : ''), '', 'pfull0') + '</div>';
}

/* Comparar (Painel, as quatro abas): dois meses ou dois anos lado a lado. Usa as consultas que as telas já fazem, guardadas por 10 minutos no aparelho */
const ABAS = {ext: 'Extintores', hid: 'Hidrantes', tro: 'Trocas', res: 'Resolução'};
const perTx = p => (p.length > 4 ? cap(nomeMes(p)) : 'Ano de ' + p), perCurto = p => (p.length > 4 ? MESES[p.slice(5) - 1] + '/' + p.slice(2, 4) : p);
function opsCmp(ano) { // do período mais novo ao mais antigo
  const anos = anosPainel(); if (ano) return anos.map(String);
  const L = [], fim = anos[anos.length - 1] + '-01'; for (let m = mesDe(Date.now()); m >= fim; m = mesMais(m, -1)) L.push(m);
  return L;
}
function abrirComparar() {
  const at = mesDe(Date.now()), ano = anoPainel(), a = (S.pview === 'ext' && mesPainel()) || (ano === +at.slice(0, 4) ? S.pview === 'res' && S.rmes ? `${ano}-${pad2(S.rmes)}` : at : `${ano}-12`);
  S.cmp = {ano: false, a, b: mesMais(a, -1)};
  sheet(cab(ABAS[S.pview], 'Comparar períodos') + '<div id="cmp" data-livre></div>'); pintarCmp(true);
}
function pintarCmp(tudo) {
  const el = $('cmp'); if (!el || !S.cmp) return;
  if (tudo) {
    const ops = opsCmp(S.cmp.ano), sel = (id, rot, v) => `<div class="fld"><label for="${id}">${rot}</label><select class="in" id="${id}">${ops.map(p => `<option value="${p}"${p === v ? ' selected' : ''}>${p.length > 4 ? estreito() ? `${cap(MESES[p.slice(5) - 1])}/${p.slice(0, 4)}` : perTx(p) : p}</option>`).join('')}</select></div>`;
    if (!ops.includes(S.cmp.b)) S.cmp.b = ops[1] || ops[0];
    el.innerHTML = (anosPainel().length > 1 ? `<div class="seg" role="group" aria-label="Comparar">${[['mes', 'Meses', !S.cmp.ano], ['ano', 'Anos', S.cmp.ano]].map(([k, t, on]) => `<button type="button" data-cmpm="${k}" class="${on ? 'on' : ''}" aria-pressed="${on}">${t}</button>`).join('')}</div>` : '') +
      `<div class="grid2">${sel('cmpA', 'Período', S.cmp.a)}${sel('cmpB', 'Comparar com', S.cmp.b)}</div><div id="cmpCorpo"></div>`;
  }
  $('cmpCorpo').innerHTML = corpoCmp();
}
const acumDias = (L, n) => { const v = new Array(n + 1).fill(0); L.forEach(([d, q]) => { v[d] += q; }); for (let d = 1; d <= n; d++) v[d] += v[d - 1]; return v; };
const diasDoMes = p => new Date(+p.slice(0, 4), +p.slice(5), 0).getDate();
/* Medidas de um período (mês "2027-01" ou ano "2027"): linhas da tabela, série do gráfico e listas. Nulo = ainda carregando */
const MEDIDAS = {
  ext(p) {
    const ativos = lesAtivos();
    if (p.length === 4) {
      carregarPainelAno('ext', +p); const d = panoD('ext' + p); if (!d) return null;
      const M = d.meses, n = M.length || 1, so = k => M.reduce((a, m) => a + m[k], 0);
      return {vazio: !M.length, lin: [['Cobertura média por mês', Math.round(so('les') / n / (d.frota || ativos.length || 1) * 100), '%'], ['Não conformes, média por mês', Math.round(so('nc') / n)], ['Corrigidos', so('corr')], ['Inspeções registradas', so('reg')], ['Meses com registro', M.length]],
        serie: MESES.map((_, i) => (M.find(m => +m.mes.slice(5) === i + 1) || {les: 0}).les), tit: 'LEs inspecionados', un: 'LEs', listas: []};
    }
    const I = inspDoMes(p); if (!I) return null;
    const ix = indiceDe(I, p).porLe, hoje = p === mesDe(Date.now()), G = {}, C = contaPressao(); let insp = 0, nc = 0, re = 0;
    for (const l of ativos) {
      const e = ix.get(l.numero), rl = hoje ? relLe(l.numero) : [], g = G[l.grupo || 'Sem grupo'] = G[l.grupo || 'Sem grupo'] || [0, 0]; g[1]++;
      if (!e || !e.ultima) continue;
      insp++; g[0]++; re += e.n - 1;
      const temNc = !!(e.nc || rl.length); if (temNc) nc++; somaPressao(C, l, temNc, temNc ? motivosLe(e, rl) : NADA);
    }
    return {vazio: !ix.size, lin: [['LEs inspecionados', insp], ['Cobertura', pctInt(insp, ativos.length), '%'], ['Não conformes', nc], ['Não conformes entre os inspecionados', pctInt(nc, insp), '%'], ['Reinspeções', re]],
      serie: ritmo(I, p, diasDoMes(p), new Set(ativos.map(l => l.numero))).les, tit: 'LEs inspecionados', listas: [['Realizado por grupo', Object.fromEntries(Object.entries(G).map(([g, [f, t]]) => [g, pctInt(f, t)])), '%'], ...PRESSAO.map(([t], i) => [t, C[i].mot, '', 'pressao'])]};
  },
  hid(p) {
    const a = p.slice(0, 4); carregarPainelAno('hid', +a); carregarPainel('res' + a, 'painel_resolucao', {p_ano: +a});
    const d = panoD('hid' + a), r = panoD('res' + a); if (!d || !r) return null;
    const mes = p.length > 4, em = x => diaSP(x.feito_em), R = d.recolh.filter(x => em(x).startsWith(p)), Q = R.filter(x => x.rec_15 + x.rec_25 > 0), irr = d.irreg.filter(x => em(x).startsWith(p)).length;
    const env = r.th.dias.filter(x => !mes || x[0].slice(0, 2) === p.slice(5)).reduce((s, x) => s + x[2], 0), so = (L, f) => L.reduce((s, x) => s + f(x), 0), rec = x => x.rec_15 + x.rec_25, G = {}, mat = {};
    Q.forEach(x => { const g = (S.hid.get(x.hidrante) || {}).grupo || 'Sem grupo'; G[g] = (G[g] || 0) + rec(x); });
    mat.Mangueiras = so(R, x => (x.rep_15 || 0) + (x.rep_25 || 0)); MAT_HID.forEach(([k, t]) => { mat[t] = so(R, x => x[k] || 0); });
    return {vazio: !R.length && !irr && !env, lin: [['Hidrantes recolhidos', new Set(Q.map(x => x.hidrante)).size], ['Mangueiras recolhidas', so(Q, rec)], ['Mangueiras enviadas para teste', env], ['Itens repostos', Object.values(mat).reduce((s, x) => s + x, 0)], ['Irregularidades registradas', irr]],
      serie: mes ? acumDias(Q.map(x => [+em(x).slice(8), rec(x)]), diasDoMes(p)) : MESES.map((_, i) => so(Q.filter(x => +em(x).slice(5, 7) === i + 1), rec)), tit: 'Mangueiras recolhidas', un: 'mangueiras', listas: [['Mangueiras recolhidas por grupo', G], ['Itens repostos', mat]]};
  },
  tro(p) {
    const a = p.slice(0, 4), mes = +p.slice(5); carregarPainel('tro' + a, 'painel_trocas', {p_ano: +a});
    const d = panoD('tro' + a); if (!d) return null;
    const L = d.linhas.concat(d.hist.map(([m, ar, t, n]) => [m, ar, null, null, t, n])), P = L.filter(x => !mes || x[0] === mes), so = f => P.reduce((s, x) => s + (f(x) ? x[5] : 0), 0), tot = so(() => true), op = so(x => x[3] === 'vencimento'), uso = so(x => x[3] === 'uso'), area = {}, tipo = {};
    P.forEach(([, ar, , , t, n]) => { ar = ar || 'Área não informada'; t = t || 'Sem tipo'; area[ar] = (area[ar] || 0) + n; tipo[t] = (tipo[t] || 0) + n; });
    return {vazio: !tot, lin: [['Trocas', tot], ['Operacionais', op], ['Por uso', uso], ['Motivo não registrado', tot - op - uso], ['Pedidas pela área', so(x => x[2] === 'area')], ['Pedidas pela Segurança Patrimonial', so(x => x[2] === 'sp')]],
      serie: mes ? null : MESES.map((_, i) => L.reduce((s, x) => s + (x[0] === i + 1 ? x[5] : 0), 0)), tit: 'Trocas', un: 'trocas', listas: [['Áreas que mais trocam', area], ['Tipo de extintor', tipo]]};
  },
  res(p) {
    const a = p.slice(0, 4), mes = +p.slice(5); carregarPainel('res' + a, 'painel_resolucao', {p_ano: +a});
    const d = panoD('res' + a); if (!d) return null;
    const so = (L, i) => L.reduce((s, x) => s + x[i], 0), D = d.dias.filter(x => !mes || +x[0].slice(0, 2) === mes), fim = mes || (+a === anoHoje() ? +hojeIso().slice(5, 7) : 12), A = d.saldo.filter(x => x[0] === fim), re = so(D, 4), ab = so(A, 3);
    const porF = (L, i) => Object.fromEntries(FRENTES.map(([k, n]) => [n, so(L.filter(x => x[1] === k), i)])), tp = (d.tempo.find(x => x[0] === mes && x[1] === '') || [])[2];
    return {vazio: !D.length && !A.length, lin: [['Entraram', so(D, 3)], ['Resolvidas', re], ['Em aberto no fim', ab], ['Taxa de resolução', pctInt(re, re + ab), '%'], ['Metade resolvida em até (dias)', tp == null ? null : Math.max(1, Math.round(tp))]],
      serie: mes ? acumDias(D.map(x => [+x[0].slice(3), x[4]]), diasDoMes(p)) : MESES.map((_, i) => so(d.dias.filter(x => +x[0].slice(0, 2) === i + 1), 4)), tit: 'Pendências resolvidas', un: 'resolvidas', listas: [['Resolvidas por assunto', porF(D, 4)], ['Em aberto por assunto', porF(A, 3)]]};
  },
};
// lista com duas barras por linha: a = cor do tema, b = cinza
function gListaDois(A, B, nA, nB, un, teto) { // teto = escala comum com o gráfico irmão, que mostra todos os itens
  const L = [...new Set([...Object.keys(A), ...Object.keys(B)])].map(k => [k, A[k] || 0, B[k] || 0]).filter(x => x[1] || x[2]), pc = un === '%', mx = pc ? 100 : teto || Math.max(1, ...L.map(x => Math.max(x[1], x[2]))), f = v => nf(v) + (pc ? '%' : '');
  L.sort((x, y) => (pc ? x[0].localeCompare(y[0], 'pt-BR') : Math.max(y[1], y[2]) - Math.max(x[1], x[2]))); if (!L.length) return '';
  return `<div class="lleg par"><span><i class="s-a"></i>${nA}</span><span><i class="s-b"></i>${nB}</span></div>` + L.slice(0, teto ? 30 : 10).map(([r, a, b]) => `<div class="tt dois"><span>${esc(r)}</span><b>${f(a)}</b><b>${f(b)}</b>${[[a, 's-a'], [b, 's-b']].map(([v, c]) => `<span class="tr">${v ? `<i class="${c}" style="width:${v / mx * 100}%"></i>` : ''}</span>`).join('')}</div>`).join('');
}
function corpoCmp() {
  const {a, b} = S.cmp, hj = hojeIso();
  if (a === b) return '<p class="note">Escolha dois períodos diferentes.</p>';
  const A = MEDIDAS[S.pview](a), B = MEDIDAS[S.pview](b), nA = perCurto(a), nB = perCurto(b);
  if (!A || !B) return `<p class="note">${Object.values(S.panoSem).some(Boolean) ? 'Aparece depois da atualização do banco.' : !navigator.onLine ? 'Sem sinal. Aparece quando a conexão voltar.' : Object.entries(S.panoErr).some(([k, em]) => !S.pano[k] && Date.now() - em < 60e3) ? 'Não foi possível carregar agora. Tente de novo em um minuto.' : 'Carregando…'}</p>`;
  const vz = [[a, A], [b, B]].filter(x => x[1].vazio).map(x => nomePer(x[0])); if (vz.length) return `<p class="note">Sem registros em ${vz.join(' nem em ')}.</p>`;
  const v = (x, u) => (x == null ? '–' : nf(x) + (u || '')), dif = (x, y, u) => { if (x == null || y == null) return '–'; const d = x - y, t = d ? (d > 0 ? '+' : '−') + nf(Math.abs(d)) : '0', r = y ? Math.round(d / y * 100) : 0; return t + (u ? ' p.p.' : '') + (!u && y && r ? `<small>${r > 0 ? '+' : '−'}${nf(Math.abs(r))}%</small>` : ''); };
  const lin = A.lin.map(([r, x, u], i) => [r, x, B.lin[i][1], u]).filter((l, i) => !i || l[1] || l[2]), andam = [a, b].find(p => hj.startsWith(p)), mes = !S.cmp.ano;
  let h = secao(`${perTx(a)} × ${nomePer(b)}`, `<table class="cmp dif"><thead><tr><th scope="col"><span class="vh">Indicador</span></th><th scope="col">${nA}</th><th scope="col">${nB}</th><th scope="col">Diferença</th></tr></thead><tbody>${lin.map(([r, x, y, u]) => `<tr><th scope="row">${r}</th><td>${v(x, u)}</td><td>${v(y, u)}</td><td>${dif(x, y, u)}</td></tr>`).join('')}</tbody></table>`, andam ? `${perTx(andam)} ainda em andamento` : '');
  if (A.serie) h += mes ? secao(A.tit + ' por dia, acumulado', gLinhas('cmp', {n: Math.max(A.serie.length, B.serie.length) - 1, series: [[a, A, nA, 's-a'], [b, B, nB, 's-b']].map(([p, M, nome, c]) => ({nome, c, v: M.serie, ate: hj.startsWith(p) ? +hj.slice(8) : M.serie.length - 1})), rot: `${A.tit} por dia, acumulado: ${nA} e ${nB}`}))
    : secao(A.tit + ' por mês', gPares(A.serie, B.serie, nA, nB, A.un));
  const teto = k => k && Math.max(1, ...[A, B].flatMap(M => M.listas.filter(z => z[3] === k).flatMap(z => Object.values(z[1]))));
  A.listas.forEach(([t, x, u, k], i) => { const g = gListaDois(x, B.listas[i][1], nA, nB, u, teto(k)); if (g) h += secao(t, g); });
  return `<div class="pgrid">${h}</div>`;
}
const nomePer = p => (p.length > 4 ? nomeMes(p) : p);

/* Gráfico em PNG: o aparelho desenha numa imagem o que está na tela (blocos, textos e linhas) e salva nele mesmo. Não usa internet nem o banco */
const corPng = v => String(v).replace(/^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)$/, (_, r, g, b, a) => `rgba(${[r, g, b].map(x => Math.round(x * 255)).join()},${a || 1})`);
function pintarPng(c, el, ox, oy) {
  if (el.matches('.png,.ltip,.lx,.ld,.vh,.link')) return;
  const s = getComputedStyle(el), r = el.getBoundingClientRect(), x = r.left + ox, y = r.top + oy, w = r.width, h = r.height;
  if (s.display === 'none' || s.visibility === 'hidden' || !+s.opacity) return;
  c.save(); c.globalAlpha *= +s.opacity;
  if (el.tagName === 'path') {
    const v = el.ownerSVGElement.getBoundingClientRect(), p = new Path2D(); p.addPath(new Path2D(el.getAttribute('d')), new DOMMatrix([v.width / 100, 0, 0, v.height / 100, v.left + ox, v.top + oy]));
    c.strokeStyle = corPng(s.stroke); c.lineWidth = parseFloat(s.strokeWidth); c.lineJoin = c.lineCap = 'round'; c.stroke(p); c.restore(); return;
  }
  if (w && h && !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(s.backgroundColor)) {
    const q = Math.min(w, h) / 2, raio = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map(k => { const v = parseFloat(s[`border${k}Radius`]) || 0; return Math.min(/%/.test(s[`border${k}Radius`]) ? q : v, q); });
    c.fillStyle = corPng(s.backgroundColor); c.beginPath(); if (c.roundRect) c.roundRect(x, y, w, h, raio); else c.rect(x, y, w, h); c.fill();
  }
  for (const [k, x1, y1, x2, y2] of [['Top', x, y, x + w, y], ['Bottom', x, y + h, x + w, y + h], ['Left', x, y, x, y + h], ['Right', x + w, y, x + w, y + h]]) {
    const e = parseFloat(s[`border${k}Width`]), t = s[`border${k}Style`]; if (!e || t === 'none') continue;
    const m = k === 'Bottom' ? -e / 2 : e / 2; c.strokeStyle = corPng(s[`border${k}Color`]); c.lineWidth = e; c.setLineDash(t === 'dashed' ? [e * 3, e * 2.5] : []);
    c.beginPath(); c.moveTo(x1, y1 + (y1 === y2 ? m : 0)); c.lineTo(x2, y2 + (y1 === y2 ? m : 0)); c.stroke();
  }
  c.fillStyle = corPng(s.color); c.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`; c.textBaseline = 'alphabetic';
  const corta = s.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth, escreve = (t, q) => { const m = c.measureText(t), a = m.fontBoundingBoxAscent, b = m.fontBoundingBoxDescent; c.textAlign = 'center'; c.fillText(t, q.left + ox + q.width / 2, q.top + oy + (q.height - a - b) / 2 + a); };
  for (const n of el.childNodes) {
    if (n.nodeType === 1) { pintarPng(c, n, ox, oy); continue; }
    if (n.nodeType !== 3 || !n.data.trim()) continue;
    const g = document.createRange(), pega = (i, f) => { g.setStart(n, i); g.setEnd(n, f); return g; };
    if (corta) { // nome comprido: termina em reticências, como na tela
      let t = n.data.trim(); while (t && c.measureText(t + '…').width > w) t = t.slice(0, -1).trimEnd();
      const q = pega(0, n.data.length).getBoundingClientRect(), l = c.measureText(t + '…').width; escreve(t + '…', {left: q.left, top: q.top, width: l, height: q.height}); continue;
    }
    for (const m of n.data.matchAll(/\S+/g)) { // palavra a palavra, no lugar em que a tela pôs; a que quebra no meio vai letra a letra
      const f = m.index + m[0].length;
      if (pega(m.index, f).getClientRects().length < 2) escreve(m[0], g.getBoundingClientRect()); else for (let i = m.index; i < f; i++) escreve(n.data[i], pega(i, i + 1).getBoundingClientRect());
    }
  }
  c.restore();
}
function baixarGrafico(btn) {
  const sec = btn.closest('section'), tit = sec.querySelector('h3').textContent, na = sec.closest('.sheet'), M = 28;
  sec.getAnimations({subtree: true}).forEach(a => a.finish()); // barras ainda crescendo: vai para o tamanho final
  const grade = sec.closest('.pgrid'), cabe = grade && grade.previousElementSibling, h2 = sec.closest('.pg') ? sec.closest('.pg').querySelector('.pgh') : cabe && (cabe.matches('.pgh') ? cabe : cabe.querySelector('.pgh')), bl = h2 ? h2.textContent : '';
  const per = S.pview === 'ext' ? nomeMes(mesPainel()) : S.pview === 'res' && S.rmes ? nomeMes(`${anoPainel()}-${pad2(S.rmes)}`) : String(anoPainel());
  const sobre = (na ? [ABAS[S.pview], perCurto(S.cmp.a) + ' × ' + perCurto(S.cmp.b)] : [ABAS[S.pview], bl, !/\d{4}/.test(bl) && per]).filter(Boolean).join(' · '), pe = 'Fire Safety · ' + fDia(hojeIso());
  const r = sec.getBoundingClientRect(), fim = Math.max(...[...sec.querySelectorAll(':scope > :not(.png), .tt, .pleg, .lleg')].filter(e => !e.closest('.link')).map(e => e.getBoundingClientRect().bottom)), larg = r.width + 2 * M, alt = fim - r.top + 2 * M + 56;
  const cv = document.createElement('canvas'), k = Math.min(3, Math.max(2, 1400 / larg)); cv.width = Math.round(larg * k); cv.height = Math.round(alt * k);
  const c = cv.getContext('2d'), t = getComputedStyle(document.body), fina = `400 12.5px ${t.fontFamily}`, mut = getComputedStyle($('vSub')).color; c.scale(k, k);
  c.fillStyle = corPng(na ? getComputedStyle(na.firstElementChild).backgroundColor : t.backgroundColor); c.fillRect(0, 0, larg, alt);
  c.fillStyle = corPng(mut); c.font = fina; c.fillText(sobre, M, M + 10); c.fillText(pe, M, alt - M + 6);
  pintarPng(c, sec, M - r.left, M + 28 - r.top);
  const b = Uint8Array.from(atob(cv.toDataURL('image/png').split(',')[1]), x => x.charCodeAt(0)), a = document.createElement('a'); // na hora: toBlob espera o navegador ficar ocioso
  a.href = URL.createObjectURL(new Blob([b], {type: 'image/png'})); a.download = `${sobre} ${tit}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 90).replace(/^-|-$/g, '') + '.png'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  toast('Imagem salva no aparelho.');
}


/* contatos, encerrados e QR code: buscados na hora, nunca gravados no aparelho */
async function carregarRelAdm() {
  if (!S.b112 || !veContato() || !S.online) return;
  const tk = S.token;
  try { const r = await rpc('relatos_dados', {p_token: tk}); if (r.ok && S.token === tk) { S.relAdm = Object.assign(r, {em: Date.now()}); if ((S.view === 'admin' || S.view === 'req') && !sheetAberto() && !janelaAberta()) render(); } } catch (_) {}
}
/* Requisições: o que as áreas pediram pela página do QR. Cada linha é um extintor ou hidrante; o mais antigo vem primeiro */
const RQF = [['', 'Abertas'], ['tro', 'Trocas'], ['irr', 'Irregularidades'], ['fim', 'Encerradas']];
const reqDe = k => g => !k || (k === 'tro') === (g.tipo === 'tro');
function reqGrupos() {
  const x = relIndice(); if (x.grupos) return x.grupos;
  const G = [];
  for (const tipo of ['le', 'hid', 'tro']) x[tipo].forEach((L, k) => G.push({id: tipo + ':' + k, tipo, k, L, desde: L.map(r => r.criado_em).sort()[0]}));
  return (x.grupos = G.sort((a, b) => (a.desde < b.desde ? -1 : 1)));
}
function haQuanto(d) {
  const m = Math.max(0, Math.round((Date.now() - new Date(d)) / 6e4));
  return m < 60 ? `há ${Math.max(1, m)} min` : m < 1440 ? `há ${Math.floor(m / 60)} h` : m < 2880 ? 'há 1 dia' : `há ${Math.floor(m / 1440)} dias`;
}
const ondeFica = x => { const o = x.hidrante ? S.hid.get(x.hidrante) : S.les.get(+x.le); return o ? [o.localizacao, o.area].filter(Boolean).join(' · ') : ''; };
function linhaReq(g) {
  const r = g.L[0], q = comQuem(g.L), sel = S.rsel && S.rsel.has(g.id), sg = [...new Set(g.L.map(x => x.sigla).filter(Boolean))].join(', ');
  const alvo = S.rsel ? `data-rq-sel="${esc(g.id)}" aria-pressed="${!!sel}"` : g.tipo === 'hid' ? `data-hid="${esc(g.k)}"` : `data-le="${g.k}"`;
  return `<button type="button" class="row rq${S.rsel ? ' sel' : ''}${sel ? ' on' : ''}" ${alvo}>${S.rsel ? `<i class="cx">${CK}</i>` : ''}<span class="le${g.tipo === 'hid' ? ' hc' : ''}">${g.tipo === 'hid' ? esc(g.k) : '<small>LE</small>' + g.k}</span>` +
    `<span><span class="t1">${g.tipo === 'tro' ? 'Troca de extintor' : esc(problemasDe(g.L).join(', '))}</span><span class="sub">${esc(ondeFica(r) || 'Local não informado')}</span>` +
    `<span class="sub atd${q ? '' : ' red'}">${q ? 'Em atendimento por ' + esc(q.assumido) : 'Aguardando atendimento'}</span></span>` +
    `<span class="r"><span class="ha">${haQuanto(g.desde)}</span>${sg ? `<b class="sg" title="Quem pediu">${esc(sg)}</b>` : ''}${g.L.length > 1 ? `<span class="q">${g.L.length} avisos</span>` : ''}</span></button>`;
}
function linhaFim(x) {
  const ok = x.situacao !== 'descartado';
  return `<button type="button" class="row rq" ${x.hidrante ? `data-hid="${esc(x.hidrante)}"` : `data-le="${+x.le}"`}><span class="le${x.hidrante ? ' hc' : ''}">${x.hidrante ? esc(x.hidrante) : '<small>LE</small>' + (+x.le)}</span>` +
    `<span><span class="t1">${x.assunto === 'troca' ? 'Troca de extintor' : esc((x.problemas || []).join(', '))}</span><span class="sub">${esc(ondeFica(x))}</span>` +
    `<span class="sub"><span class="fz ${ok ? 'ok' : ''}">${ok ? REL_FIM[x.resultado] || 'Atendido' : 'Descartado'}</span>${x.motivo_descarte ? ': ' + esc(x.motivo_descarte) : ''}${x.encerrado_por ? ' · ' + esc(nomeDe(x.encerrado_por)) : ''}</span></span>` +
    `<span class="r"><span class="ha">${fData(x.encerrado_em).slice(0, 5)}</span>${x.sigla ? `<b class="sg" title="Quem pediu">${esc(x.sigla)}</b>` : ''}</span></button>`;
}
function vReq() {
  const G = reqGrupos(), n = k => G.filter(reqDe(k)).length, fim = S.rqf === 'fim';
  const L = fim ? (S.relAdm && S.relAdm.encerrados) || [] : G.filter(reqDe(S.rqf));
  let h = `<div class="filtros"><div class="seg" role="group" aria-label="Requisições">${RQF.filter(([k]) => k !== 'fim' || veContato()).map(([k, t]) => `<button type="button" data-rqf="${k}" class="${S.rqf === k ? 'on' : ''}" aria-pressed="${S.rqf === k}">${t}${k === 'fim' ? '' : `<span class="n">${n(k)}</span>`}</button>`).join('')}</div></div>`;
  if (S.relAdm && S.relAdm.cheio && ehGestor()) h += '<div class="warnbox">O limite de relatos foi atingido. Descarte os falsos para voltar a receber.</div>';
  if (fim) h += L.length ? `<div class="list">${L.map(linhaFim).join('')}</div><p class="note" style="margin-top:12px">Os 50 encerrados mais recentes.</p>` : `<div class="empty">${S.relAdm ? 'Nenhuma encerrada ainda.' : S.online ? 'Carregando…' : 'As encerradas precisam de sinal.'}</div>`;
  else {
    if (ehGestor() && L.length > 1) h += `<div class="rqb">${S.rsel ? `<button class="link" type="button" data-act="reqTodas">${L.every(g => S.rsel.has(g.id)) ? 'Desmarcar todas' : 'Marcar todas'}</button><button class="link" type="button" data-act="reqSel">Cancelar</button><button class="sec" type="button" data-act="descSel"${S.rsel.size ? '' : ' disabled'}>Descartar${S.rsel.size ? ' ' + S.rsel.size : ''}</button>` : '<button class="link" type="button" data-act="reqSel">Selecionar para descartar</button>'}</div>`;
    h += L.length ? `<div class="list">${L.slice(0, S.limite).map(linhaReq).join('')}</div>` : `<div class="empty">${S.rqf ? 'Nada em aberto aqui.' : 'As áreas não têm nada em aberto.'}</div>`;
    if (L.length > S.limite) h += `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, L.length - S.limite)}</button>`;
  }
  return h;
}
const idsMarcados = () => reqGrupos().filter(g => S.rsel && S.rsel.has(g.id)).flatMap(g => g.L.map(x => x.id));
const reqVisiveis = () => reqGrupos().filter(reqDe(S.rqf));
const endQr = () => new URL('area/', location.href).href + '#' + S.relAdm.codigo;
function secaoQr() {
  if (!S.b112) return '';
  const c = S.relAdm;
  if (!c || !c.codigo) return '<section><h3>QR code das áreas</h3><p>Carregando…</p></section>';
  return `<section><h3>QR code das áreas</h3><p>Um só para toda a usina: consulta, relato de problema e pedido de troca, sem PIN.</p>` +
    `<div class="qrbox">${qrSvg(endQr())}</div><div class="acts"><button class="sec" type="button" data-act="qrImprimir">Imprimir cartaz</button><button class="sec" type="button" data-act="qrBaixar">Baixar imagem</button><button class="sec" type="button" data-act="qrCopiar">Copiar endereço</button></div>` +
    `<div class="it"><div>Receber relatos e pedidos<small>${c.ligado ? 'Se pausar, a página continua só com a consulta' : 'A página está só com a consulta'}</small></div><button class="tog${c.ligado ? ' on' : ''}" type="button" data-act="qrLigar" aria-pressed="${!!c.ligado}">${c.ligado ? 'Ligado' : 'Pausado'}</button></div>` +
    `<div class="it"><div>Código do QR<small>Troque se houver abuso e reimprima o cartaz.</small></div><button class="tog" type="button" data-act="qrTrocar">Trocar</button></div>` +
    (c.anterior ? `<div class="it"><div>Código anterior<small>Ainda aceito, para dar tempo de trocar os cartazes</small></div><button class="tog" type="button" data-act="qrAnterior">Desativar</button></div>` : '') + '</section>';
}
async function configurarQr(p, btn) {
  ocupado(btn, true, 'Aguarde…');
  try {
    const r = await rpc('relatos_config', {p_token: S.token, p});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    S.relAdm = Object.assign({}, S.relAdm, {ligado: r.ligado, codigo: r.codigo, anterior: r.anterior}); render();
    toast(p.novo_codigo ? 'Código novo. Imprima o cartaz de novo.' : p.desativar_anterior ? 'Os cartazes antigos só fazem consulta agora.' : r.ligado ? 'A página voltou a receber relatos.' : 'Recebimento pausado. A consulta continua.', 4000);
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); }
}
function mudarCodigoQr(p, btn) {
  if (btn.dataset.conf !== '1') { btn.dataset.conf = '1'; btn.textContent = 'Confirmar'; return; }
  return configurarQr(p, btn);
}
/* QR code sem biblioteca: versão 5, correção M (até 84 letras, o endereço tem cerca de 70) */
function qrMatriz(texto) {
  const b = new TextEncoder().encode(texto), N = 37; if (b.length > 84) throw new Error('Endereço longo demais para o QR code');
  const bits = []; const por = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push(v >> i & 1); };
  por(4, 4); por(b.length, 8); b.forEach(x => por(x, 8)); por(0, 4); while (bits.length % 8) bits.push(0);
  const dados = []; for (let i = 0; i < bits.length; i += 8) dados.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let p = 0xEC; dados.length < 86; p ^= 0xEC ^ 0x11) dados.push(p);
  // correção de erros (Reed-Solomon): 2 blocos de 43 + 24
  const EX = [], LG = []; for (let i = 0, x = 1; i < 255; i++) { EX[i] = x; LG[x] = i; x <<= 1; if (x & 256) x ^= 0x11D; }
  const mul = (x, y) => (x && y ? EX[(LG[x] + LG[y]) % 255] : 0);
  let g = [1]; for (let i = 0; i < 24; i++) { const n = new Array(g.length + 1).fill(0); g.forEach((c, j) => { n[j] ^= c; n[j + 1] ^= mul(c, EX[i]); }); g = n; }
  const blocos = [dados.slice(0, 43), dados.slice(43)], ec = blocos.map(d => { const r = d.concat(new Array(24).fill(0)); for (let i = 0; i < 43; i++) { const f = r[i]; if (f) g.forEach((c, j) => { r[i + j] ^= mul(c, f); }); } return r.slice(43); });
  const cod = []; for (let i = 0; i < 43; i++) blocos.forEach(d => cod.push(d[i])); for (let i = 0; i < 24; i++) ec.forEach(d => cod.push(d[i]));
  // desenho fixo
  const m = Array.from({length: N}, () => new Array(N).fill(null)), quad = (y, x, r, f) => { for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) if (y + i >= 0 && x + j >= 0 && y + i < N && x + j < N) m[y + i][x + j] = f(Math.max(Math.abs(i), Math.abs(j))) ? 1 : 0; };
  [[3, 3], [3, N - 4], [N - 4, 3]].forEach(([y, x]) => quad(y, x, 4, d => d !== 2 && d !== 4)); quad(30, 30, 2, d => d !== 1);
  for (let i = 8; i < N - 8; i++) m[6][i] = m[i][6] = i % 2 ? 0 : 1;
  const formato = k => { // correção M = 00
    let r = k << 10; for (let i = 14; i >= 10; i--) if (r >> i & 1) r ^= 0x537 << (i - 10);
    const f = (k << 10 | r) ^ 0x5412, bit = i => f >> i & 1;
    for (let i = 0; i < 15; i++) { m[i < 6 ? i : i < 8 ? i + 1 : N - 15 + i][8] = bit(i); m[8][i < 8 ? N - 1 - i : i < 9 ? 7 : 14 - i] = bit(i); }
    m[N - 8][8] = 1;
  };
  formato(0);
  const livre = []; for (let x = N - 1, sobe = true; x > 0; x -= 2, sobe = !sobe) { if (x === 6) x--; for (let i = 0; i < N; i++) for (const c of [x, x - 1]) { const y = sobe ? N - 1 - i : i; if (m[y][c] === null) livre.push([y, c]); } }
  livre.forEach(([y, x], i) => { m[y][x] = i < cod.length * 8 ? cod[i >> 3] >> (7 - i % 8) & 1 : 0; });
  // máscara com menos manchas (sequências longas e blocos iguais)
  const MASC = [(y, x) => (y + x) % 2, y => y % 2, (y, x) => x % 3, (y, x) => (y + x) % 3, (y, x) => ((y >> 1) + Math.floor(x / 3)) % 2, (y, x) => y * x % 2 + y * x % 3, (y, x) => (y * x % 2 + y * x % 3) % 2, (y, x) => ((y + x) % 2 + y * x % 3) % 2];
  const aplicar = k => livre.forEach(([y, x]) => { if (!MASC[k](y, x)) m[y][x] ^= 1; });
  const nota = () => { let s = 0; for (const t of [(y, x) => m[y][x], (y, x) => m[x][y]]) for (let y = 0; y < N; y++) for (let x = 1, n = 1; x < N; x++) { n = t(y, x) === t(y, x - 1) ? n + 1 : 1; s += n === 5 ? 3 : n > 5 ? 1 : 0; } for (let y = 1; y < N; y++) for (let x = 1; x < N; x++) if (m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) s += 3; return s; };
  let mel = 0, menor = Infinity; for (let k = 0; k < 8; k++) { formato(k); aplicar(k); const n = nota(); if (n < menor) { menor = n; mel = k; } aplicar(k); }
  formato(mel); aplicar(mel);
  return m;
}
const qrSvg = t => { const m = qrMatriz(t), n = m.length + 8; return `<svg viewBox="0 0 ${n} ${n}" role="img" aria-label="QR code das áreas" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${n}v${n}H0z"/><path fill="#000" d="${m.map((l, y) => l.map((c, x) => (c ? `M${x + 4} ${y + 4}h1v1h-1z` : '')).join('')).join('')}"/></svg>`; };
function baixarQr() {
  const m = qrMatriz(endQr()), k = 24, c = document.createElement('canvas'); c.width = c.height = (m.length + 8) * k;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#000';
  m.forEach((l, y) => l.forEach((v, x) => { if (v) g.fillRect((x + 4) * k, (y + 4) * k, k, k); }));
  c.toBlob(b => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'qr-code-extintores-hidrantes.png'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); }, 'image/png');
}
async function copiarEndereco(btn) {
  try { await navigator.clipboard.writeText(endQr()); btn.textContent = 'Copiado'; setTimeout(() => { btn.textContent = 'Copiar endereço'; }, 2500); }
  catch (_) { toast(endQr(), 10000); }
}
async function imprimirCartaz() {
  const v = $('cartaz'); if (v) v.remove();
  const c = document.createElement('div'); c.id = 'cartaz';
  c.innerHTML = `<div class="cz-h"><img src="logo.webp" alt=""><img src="sp.webp" alt=""></div><div class="cz-m"><h1>Extintor ou hidrante<br>com problema?</h1><p>Aponte a câmera do celular.</p>${qrSvg(endQr())}</div><p class="cz-f">Troca de extintor ou dúvida: <b>ramal 7222</b></p>`;
  document.body.appendChild(c);
  await Promise.all([...c.querySelectorAll('img')].map(i => i.decode().catch(() => {})));
  window.addEventListener('afterprint', () => c.remove(), {once: true});
  window.print();
}

/* ------------------------------------------------------------------ eventos */
document.addEventListener('click', () => { H.toque = true; agendarHist(); }, true);
document.addEventListener('click', async e => {
  marcarUso();
  const t = e.target.closest('button, [data-le], #lgConsulta');
  fecharMenus(t);
  if (!t) return;
  if (t.id === 'lgConsulta') { if (!navigator.onLine) { e.preventDefault(); avisoLogin('Sem sinal. A consulta precisa de internet.'); } return; } // link para a página das áreas
  const d = t.dataset;
  if (d.k) return tecla(d.k);
  if (d.recent !== undefined) { t.blur(); return escolherConta(d.recent, true); }
  if (d.nav) return irPara(d.nav);
  if (d.seg) { if (Date.now() - (SEGURA.fim || 0) > 600) toast('Segure o botão até encher para confirmar.'); return; }
  if (t.closest('.inc.pag') && (d.inc || d.mais !== undefined)) { if (d.inc) { S.cad.m = d.inc; S.cad.lim = PAGINA; } else S.cad.lim += PAGINA; return render(); }
  if (d.rqf !== undefined) { S.rqf = d.rqf; S.rsel = null; S.limite = PAGINA; render(); if (d.rqf === 'fim') carregarRelAdm(); return; }
  if (d.rqSel) { if (S.rsel.has(d.rqSel)) S.rsel.delete(d.rqSel); else S.rsel.add(d.rqSel); return render(); }
  if (d.rf !== undefined && t.closest('.seg')) { S.remFiltro = d.rf; S.limite = PAGINA; render(); return; }
  if (d.cat !== undefined && t.closest('#nrCats')) return nrCategoria(d.cat);
  if (d.rem && !d.act) return abrirRemessa(d.rem);
  if (d.rview) { const de = ondeAba($('view')); S.rview = d.rview; S.limite = PAGINA; render(); deslizaAba($('view'), de); return; }
  if (d.mfar) { S.mfar = d.mfar; S.limite = PAGINA; render(); return; }
  if (d.mselarea !== undefined) { const L = recPendEnvio().filter(x => (S.hid.get(x.hidrante).area || 'Área não informada') === d.mselarea); const todos = L.every(x => S.msel.has(x.id)); L.forEach(x => (todos ? S.msel.delete(x.id) : S.msel.add(x.id))); guardarCamposEnvio(); render(); return; }
  if (d.asec !== undefined) { S.asec = d.asec; render(); scrollTo(0, 0); return; }
  if (d.st !== undefined && t.closest('.seg')) { S.st = d.st; S.limite = PAGINA; render(); return; }
  if (d.trat !== undefined) { S.trat = d.trat; S.limite = PAGINA; render(); if (estreito()) scrollTo(0, 0); return; }
  if (d.rtr) return irTrat(d.rtr);
  if (d.rmes !== undefined) { S.rmes = +d.rmes; render(); scrollTo(0, 0); return; }
  if (d.rfr !== undefined) { S.rfr = d.rfr; render(); scrollTo(0, 0); return; }
  if (d.cmpm) { const an = d.cmpm === 'ano', [x, y] = anosPainel(), [m] = opsCmp(false); S.cmp = an ? {ano: true, a: String(x), b: String(y)} : {ano: false, a: m, b: mesMais(m, -1)}; return pintarCmp(true); }
  if (d.parea !== undefined) { S.area = d.parea; S.limite = PAGINA; render(); return; }
  if (d.por) { // troca LE | CII sem recriar o campo: o texto e o cursor ficam
    const q = $('q'); S.por = d.por; S.limite = PAGINA; q.placeholder = EX_BUSCA[S.por];
    document.querySelectorAll('.por [data-por]').forEach(x => x.setAttribute('aria-pressed', x.dataset.por === S.por));
    renderBusca(q); if (!q.value) q.focus(); return;
  }
  if (d.irarea !== undefined) { S.view = 'les'; S.lview = ''; S.st = 'pe'; S.area = d.irarea; S.q = ''; S.grupo = ''; S.limite = PAGINA; render(); window.scrollTo(0, 0); return; }
  if (d.pview && t.closest('.seg')) { S.pview = d.pview; S.vAnim = null; render(); return; }
  if (d.irtro !== undefined) { S.view = 'req'; S.rqf = 'tro'; S.rsel = null; S.limite = PAGINA; render(); window.scrollTo(0, 0); return; }
  if (d.mano && t.closest('.seg')) { S.mano = +d.mano; S.limite = PAGINA; render(); return; }
  if (d.irharea !== undefined) { S.view = 'hid'; S.hview = ''; S.hst = 'pe'; S.harea = d.irharea; S.hq = ''; S.hgrupo = ''; S.limite = PAGINA; render(); window.scrollTo(0, 0); return; }
  if (d.ircad) { S.view = 'hid'; S.hview = ''; S.hst = 'cad'; S.harea = ''; S.hq = ''; S.hgrupo = ''; S.limite = PAGINA; render(); window.scrollTo(0, 0); return; }
  if (d.temaOp) return escolherAparencia({tema: d.temaOp, modo: aparAtual().modo});
  if (d.modoOp) return escolherAparencia({tema: aparAtual().tema, modo: d.modoOp});
  if (d.le && !d.act && S.view === 'ronda' && !t.closest('.sheet')) { if (t.className !== 'prox' || performance.now() - sugeridos.em > 350) irLe(+d.le); return; } // sugestão que acabou de mudar embaixo do dedo não conta
  if (d.le && !d.act) { fecharSheet(); return abrirLe(+d.le); }
  if (d.hid && !d.act) { fecharSheet(); return abrirHid(d.hid); }
  if (d.hst !== undefined && t.closest('.seg')) { S.hst = d.hst; S.limite = PAGINA; render(); return; }
  if (d.hparea !== undefined) { S.harea = d.hparea; S.limite = PAGINA; render(); return; }
  if (t.classList.contains('opt')) return detalhe(d.v);
  if (t.id === 'salvarInsp') return salvarInspecao(+d.n, t);
  if (d.ncver !== undefined) return verNc(d.ncver);
  if (/^(qM|rcM|mtM|togEmailRem|capturarGps)/.test(d.act || '')) S.sujo = true; // botões que mudam a ficha sem passar por um campo
  switch (d.act) {
    case 'fechar': return pedirFechar();
    case 'conta': case 'aparencia': return abrirConta();
    case 'comparar': return abrirComparar();
    case 'png': return baixarGrafico(t);
    case 'historicoHid': return historicoHid(d.cod);
    case 'enviarMang': return enviarMang(t);
    case 'mselTodos': { const vis = recPendEnvio().filter(x => !S.marea || (S.hid.get(x.hidrante).area || 'Área não informada') === S.marea); const todos = vis.every(x => S.msel.has(x.id)); vis.forEach(x => (todos ? S.msel.delete(x.id) : S.msel.add(x.id))); guardarCamposEnvio(); return render(); }
    case 'fotoGpsHid': return fotoGpsHid(d.cod);
    case 'salvarFotoGps': return salvarFotoGps(t);
    case 'logout': return sair();
    case 'removerFoto': return trocarFoto(null);
    case 'assumirRel': return assumirRel(t);
    case 'reqSel': S.rsel = S.rsel ? null : new Set(); return render();
    case 'reqTodas': { const L = reqVisiveis(), m = L.some(g => !S.rsel.has(g.id)); S.rsel = new Set(m ? L.map(g => g.id) : []); return render(); }
    case 'mais': S.limite += PAGINA; return render();
    case 'hcob': S.hcobTodas = !S.hcobTodas; return render();
    case 'fila': return abrirFila();
    case 'syncAgora': fecharSheet(); toast('Sincronizando…'); await sincronizar(); return toast(S.online ? (S.fila.length ? 'Alguns registros não foram aceitos. Veja a fila.' : 'Tudo sincronizado.') : 'Sem sinal.');
    case 'descartar': return descartarDaFila(d.chave);
    case 'editarLe': return editarLe(+d.n);
    case 'salvarLe': return salvarLe(+d.n, t);
    case 'historico': return historico(+d.n);
    case 'reativar': { const n = +d.n; await gravarLe(n, {ativo: true}); render(); toast('LE ' + n + ' reativado.'); return sincronizar(); }
    case 'novoLe': return podeCadastrar() && novoLe();
    case 'criarLe': return criarLe(t);
    case 'cartaoLe': return baixarCartao(+d.n, t);
    case 'novoUsuario': return formUsuario(null);
    case 'editarUsuario': return formUsuario((S.usuarios || []).find(u => u.email === d.email));
    case 'redefinirPin': return redefinirPin(d.email, t);
    case 'desbloquear': return desbloquear(d.email, t);
    case 'copiarPin': return copiarPin(t);
    case 'salvarUsuario': return salvarUsuario(d.novo === '1', t);
    case 'subirItem': { const L = listaDe(d.lista).slice(); const i = +d.i; [L[i - 1], L[i]] = [L[i], L[i - 1]]; return salvarLista(d.lista, L); }
    case 'delItem': if (!confirmaX(t)) return; { const L = listaDe(d.lista).slice(); if (L.length <= 1) return toast('A lista precisa ter ao menos um item.'); L.splice(+d.i, 1); return salvarLista(d.lista, L); }
    case 'togDest': { const L = S.destinatarios.map(x => Object.assign({}, x)); L[+d.i][d.campo] = !L[+d.i][d.campo]; return salvarLista('destinatarios', L); }
    case 'delDest': if (!confirmaX(t)) return; { const L = S.destinatarios.slice(); L.splice(+d.i, 1); return salvarLista('destinatarios', L); }
    case 'novaRemessa': return novaRemessa();
    case 'qMenos': return nrQtd(d.pk, (S.nr.qtd[d.pk] || 0) - 1);
    case 'qMais': return nrQtd(d.pk, (S.nr.qtd[d.pk] || 0) + 1);
    case 'togEmailRem': { const n = S.nr; if (n.emails.has(d.email)) n.emails.delete(d.email); else n.emails.add(d.email); return nrEmails(); }
    case 'criarRem': return criarRem(t);
    case 'salvarRem': return salvarRem(d.id, t);
    case 'reenviarRem': return atualizarRem(d.id, {reenviar: true}, t, 'E-mail colocado na fila de novo.');
    case 'cancelarRem': return cancelarRem(d.id, t);
    case 'editarPreco': return editarPreco(d.pk);
    case 'salvarPreco': return salvarPreco(d.pk, t);
    case 'novoHid': return podeCadastrar() && novoHid();
    case 'criarHid': return criarHid(t);
    case 'editarHid': return editarHid(d.cod);
    case 'salvarHid': return salvarHidForm(t);
    case 'capturarGps': return capturarGps(t);
    case 'recolherHid': return recolherHid(d.cod);
    case 'rcMenos': return rcQtd(d.rk, (S.rc.q[d.rk] || 0) - 1);
    case 'rcMais': return rcQtd(d.rk, (S.rc.q[d.rk] || 0) + 1);
    case 'mtMenos': return mtQtd(d.mk, (S.rc.m[d.mk] || 0) - 1);
    case 'mtMais': return mtQtd(d.mk, (S.rc.m[d.mk] || 0) + 1);
    case 'salvarRecolh': return salvarRecolh(t);
    case 'rcTodas': return rcTodas();
    case 'rcMed': return rcMedida(d.m);
    case 'rcDig': return rcDigitar();
    case 'salvarIrreg': return salvarIrreg(d.cod, t);
    case 'fotoIrr': return fotoIrr(d.id, t);
    case 'trocarLe': return trocarLe(+d.n);
    case 'salvarTroca': return salvarTroca(+d.n, t);
    case 'corrigirVal': return corrigirVal(+d.n);
    case 'conformeJa': return conformeJa(+d.n, t);
    case 'conferirLe': { const inc = estadoLe(+d.n).inc; return inc ? conferirLe(+d.n, inc, render) : render(); }
    case 'abrirFicha': return abrirLe(+d.n);
    case 'mn': return menuAbre(t);
    case 'ronda': return abrirRonda();
    case 'rdGrupo': return pedirGrupo();
    case 'rdProx': S.rd.le = null; render(); return scrollTo(0, 0);
    case 'rdAbrir': return abrirNumero();
    case 'camera': return lerExtintor();
    case 'conferirEtq': return conferirEtiqueta(+d.n);
    case 'lerNovo': return lerNovo();
    case 'rdLista': { const g = S.rd.g; irPara('les'); S.st = 'pe'; S.grupo = g; S.q = S.area = ''; return render(); }
    case 'registrarOk': case 'registrarNc': case 'registrarAg': { const v = d.act.slice(9).toLowerCase(); return sheetAberto() ? detalhe(v) : abrirLe(+d.n, v); }
    case 'descRel': return descartarRelatos([d.id]);
    case 'descSel': return descartarRelatos(idsMarcados());
    case 'irregRel': return abrirHid(d.cod, relHid(d.cod));
    case 'resolverRel': return resolverRel(d.cod, t);
    case 'confRel': return confirmarRel(d.cod, t);
    case 'qrLigar': return configurarQr({ligado: !(S.relAdm && S.relAdm.ligado)}, t);
    case 'qrTrocar': return mudarCodigoQr({novo_codigo: true}, t);
    case 'manut': return ligarManut(!S.manut, t);
    case 'manutFim': return ligarManut(false, t);
    case 'reativarHid': { const c = d.cod, h = Object.assign({}, S.hid.get(c), {ativo: true}); S.hid.set(c, h); salvarHid(); await enfileirar('hid', {codigo: c, ativo: true}); invalidarHid(); render(); toast(c + ' reativado.'); return sincronizar(); }
    case 'qrAnterior': return mudarCodigoQr({desativar_anterior: true}, t);
    case 'qrImprimir': return imprimirCartaz();
    case 'qrBaixar': return baixarQr();
    case 'qrCopiar': return copiarEndereco(t);
    case 'trocarConta': return sair();
  }
});
document.addEventListener('submit', async e => {
  e.preventDefault(); // nenhum formulário sai da página
  const f = e.target;
  if (f.id === 'lgForm') { $('loginEmail').blur(); return; } // Enter no e-mail: o teclado passa a digitar o PIN
  const k = f.dataset.form; if (!k) return;
  const inp = f.querySelector('input'); const v = inp.value.trim();
  if (!v) return;
  if (k === 'emailRem') return adicionarEmailRem(inp);
  if (k === 'dest') {
    if (!EMAIL_APERAM.test(v)) return toast('Use um e-mail @aperam.com.');
    const L = (S.destinatarios || []).concat([{email: v.toLowerCase(), diario: true, mensal: true, remessa: false, hidrante: false, teste: false}]);
    if (await salvarLista('destinatarios', L)) inp.value = '';
    return;
  }
  const L = listaDe(k).concat([v]);
  if (await salvarLista(k, L)) inp.value = '';
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'q') { if (/^0+\d*$/.test(t.value)) t.value = t.value.replace(/^0+/, ''); S.q = t.value; S.limite = PAGINA; renderBusca(t); return; } // LE e CII não começam com zero
  if (t.dataset.cii !== undefined && /^[\s0]/.test(t.value)) { t.value = t.value.replace(/^[\s0]+/, ''); toast('O CII não leva zero na frente.'); return; }
  if (t.id === 'hq') { S.hq = t.value; S.limite = PAGINA; const pos = t.selectionStart; render(); const n = $('hq'); n.focus(); try { n.setSelectionRange(pos, pos); } catch (_) {} return; }
  if (t.dataset && t.dataset.rq !== undefined) { const v = t.value.replace(/\D/g, ''); if (v !== t.value) t.value = v; return rcQtd(t.dataset.rq, v); }
  if (t.dataset && t.dataset.mq !== undefined) { const v = t.value.replace(/\D/g, ''); if (v !== t.value) t.value = v; return mtQtd(t.dataset.mq, v); }
  if (t.dataset && t.dataset.qk !== undefined) { const v = t.value.replace(/\D/g, ''); if (v !== t.value) t.value = v; return nrQtd(t.dataset.qk, v); }
  if (t.id === 'hNum') { const v = t.value.replace(/\D/g, ''); if (v !== t.value) t.value = v; }
  if (t.id === 'hNum' || t.id === 'hComp') return previaCod();
  if (t.id === 'loginEmail') S.loginEmail = t.value.trim().toLowerCase();
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.id === 'incArea' && t.closest('.pag')) { S.cad.area = t.value; S.cad.lim = PAGINA; return render(); }
  if (t.id === 'fGrupo') { S.grupo = t.value; S.limite = PAGINA; render(); }
  if (t.id === 'fArea') { S.area = t.value; S.limite = PAGINA; render(); }
  if (t.id === 'hTipo' && $('hPrev')) previaCod();
  if (t.id === 'hGrupo') { S.hgrupo = t.value; S.limite = PAGINA; render(); }
  if (t.id === 'hArea') { S.harea = t.value; S.limite = PAGINA; render(); }
  if (t.id === 'mArea') { guardarCamposEnvio(); S.marea = t.value; render(); }
  if (t.id === 'aMes') { S.ames = t.value === mesDe(Date.now()) ? null : t.value; render(); }
  if (t.id === 'rMes') { S.rmes = +t.value; render(); }
  if (t.id === 'rFr') { S.rfr = t.value; render(); }
  if (t.id === 'pMes') { S.pmes = t.value === mesDe(Date.now()) ? null : t.value; render(); }
  if (t.id === 'pAno') { S.pAno = +t.value; S.pmes = null; S.rmes = 0; S.hcobTodas = false; render(); }
  if (t.id === 'cmpA' || t.id === 'cmpB') { S.cmp[t.id === 'cmpA' ? 'a' : 'b'] = t.value; pintarCmp(); }
  if (t.dataset && t.dataset.mrec) { if (t.checked) S.msel.add(t.dataset.mrec); else S.msel.delete(t.dataset.mrec); guardarCamposEnvio(); atualizarPainelEnvio(); }
  if (t.closest && t.closest('#rcPecas')) { S.rc.falta[t.checked ? 'add' : 'delete'](t.value); rcAtualizar(); }
  if (t.classList.contains('nao')) { const c = t.closest('.loc').querySelector('[data-loc]'); c.disabled = t.checked; if (t.checked) c.value = ''; }
  const lb = t.type === 'checkbox' && t.parentNode.nextElementSibling;
  if (lb && lb.classList.contains('loc')) { lb.classList.toggle('hide', !t.checked); const c = lb.querySelector('[data-loc]'); if (t.checked && c.dataset.loc) c.focus(); }
  if (t.checked && !S.selVenc && VENC_NC(t.value) && t.closest('#det')) { t.checked = false; return corrigirVal(+$('salvarInsp').dataset.n, t); } // validade em dia: corrige antes
  if (t.dataset && t.dataset.ab) { // item que já estava em aberto
    if (!t.checked && CARGA_NC(t.value)) { t.checked = true; toast('Para tirar este item, registre a troca do extintor.', 4000); return; }
    const sm = t.parentNode.querySelector('small'); if (sm) { if (!t.dataset.tx) t.dataset.tx = sm.textContent; sm.textContent = t.checked ? t.dataset.tx : 'Corrigido'; }
  }
  if (S.dz && t.closest && t.closest('.nomes')) S.dz.pinta();
  if (t.id === 'ctFoto' && t.files && t.files[0]) { const f = t.files[0]; t.value = ''; return trocarFoto(f); }
  if (t.id === 'hFotoCad' && t.files && t.files[0] && S.hf) {
    try { S.hf.foto = await reduzirFoto(t.files[0], 1024, 0.6); $('hFotoPrev').innerHTML = `<img src="${S.hf.foto}" alt="Foto nova do hidrante">`; }
    catch (_) { toast('Não foi possível ler a foto.'); }
  }
  if (t.id === 'foto' && t.files && t.files[0]) {
    try { S.foto = await reduzirFoto(t.files[0]); $('fotoPrev').innerHTML = `<img src="${S.foto}" alt="Foto anexada">`; }
    catch (_) { toast('Não foi possível ler a foto.'); }
  }
});
document.addEventListener('keydown', e => {
  marcarUso();
  const foco = document.activeElement;
  if (e.key === 'Escape' && CAM && !janelaAberta()) return CAM.fechar();
  if (e.key === 'Escape' && document.querySelector('.mn>[aria-expanded=true]')) return fecharMenus();
  if (e.key === 'Escape' && sheetAberto() && !janelaAberta()) pedirFechar();
  if (e.key === 'Enter' && foco.id === 'rdN') return abrirNumero();
  if ((e.key === 'Enter' || e.key === ' ') && !e.repeat && foco.classList.contains('segura')) segurar(foco);
  if (!$('login').classList.contains('hide') && document.activeElement !== $('loginEmail')) {
    if (/^\d$/.test(e.key)) tecla(e.key);
    else if (e.key === 'Backspace') tecla('⌫');
    else if (e.key === 'Enter' && document.activeElement.dataset.k) e.preventDefault(); // não repete o número clicado com o mouse
  }
});
document.addEventListener('pointerdown', () => marcarUso(), {passive: true});
// segurar para confirmar, com o dedo, o mouse ou o teclado. Se a tela rolar ou a pessoa soltar antes, nada acontece
document.addEventListener('pointerdown', e => { const b = e.target.closest('.segura'); if (b && !e.button) segurar(b); });
for (const x of ['pointerup', 'pointercancel', 'keyup']) document.addEventListener(x, soltar);
addEventListener('blur', soltar);
document.addEventListener('contextmenu', e => { if (e.target.closest('.segura')) e.preventDefault(); });
matchMedia('(max-width:860px)').addEventListener('change', () => { if (S.user) { rail(); agendarHist(); } }); // tablet que girou: barra embaixo ou menu ao lado
window.addEventListener('popstate', aoVoltar);
window.addEventListener('online', () => { S.online = true; pillSync(); sincronizar(); procurarVersao(); });
window.addEventListener('offline', () => { S.online = false; S.fora = 0; pillSync(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { soltarBarra(); gpsDesliga(); } else { verificarInatividade(); if (S.user) sincronizar(); if (S.view === 'ronda' || sheetAberto()) gpsLiga(); procurarVersao(); } });

/* ------------------------------------------------------------------ aviso de registro e local da inspeção (banco 1.15)
   Um aviso por pessoa, no primeiro acesso. Sem a ciência, a localização do aparelho nem é consultada.
   O local segue à parte, depois da inspeção salva: nunca atrasa, impede nem segura um registro. */
const AVISO_REGISTRO = 'Este aplicativo registra data, hora e local das inspeções.';
const LOC = {cien: {}, itens: [], tk: {}}; // o que falta enviar, de todas as contas do aparelho; tk: a chave de cada uma, só enquanto há o que enviar
const salvarLoc = () => kv.set('locais', LOC).catch(() => {});
function pedirCiencia() {
  if (!S.user || !('ciente_em' in S.user) || S.user.ciente_em || $('app').classList.contains('hide') || preenchendo() || janelaAberta()) return;
  janela({titulo: 'Aviso', texto: AVISO_REGISTRO, acoes: [['Estou ciente', darCiencia, 'pri']], fixa: true, tipo: 'ciencia'});
}
function darCiencia() {
  const u = S.user, em = new Date().toISOString();
  u.ciente_em = LOC.cien[u.email] = em; if (S.token) LOC.tk[u.email] = S.token;
  salvarLoc();
  kv.set('usr:' + u.email, u).catch(() => {});
  lerLocal(); // o aparelho pede a permissão agora, e não no meio da primeira inspeção. Esta leitura não é guardada
  enviarLocais().catch(() => {});
}
function lerLocal() {
  const ini = Date.now(), g = navigator.geolocation;
  const pedir = o => new Promise((ok, no) => g.getCurrentPosition(ok, no, o));
  if (!g) return Promise.resolve({falha: 'sem_sinal'});
  return pedir({enableHighAccuracy: true, timeout: 20000, maximumAge: 15000})
    .catch(e => { if (e.code === 1) throw e; return pedir({enableHighAccuracy: false, timeout: 8000, maximumAge: 15000}); })
    .then(p => Date.now() - ini > 60000 ? {falha: 'sem_sinal'} // demorou: a pessoa já pode estar em outro lugar
      : {lat: +p.coords.latitude.toFixed(6), lng: +p.coords.longitude.toFixed(6), prec: Math.ceil(p.coords.accuracy)})
    .catch(e => ({falha: e.code === 1 ? 'negada' : 'sem_sinal'}));
}
/* Melhor leitura: o GPS liga quando a ficha ou a ronda abre e fica mais preciso enquanto a pessoa confere o extintor.
   Ao salvar vale a melhor leitura recente, e não a de depois, com a pessoa já andando. Desliga sozinho quando a tela fecha ou fica parada. */
const GPS = {id: null, lidas: [], t: 0, aoLer: null, falhou: false}, GPS_LIGADO = 3 * 60e3;
function gpsLiga(tempo = GPS_LIGADO) {
  const g = navigator.geolocation; if (!g || !S.user || !S.user.ciente_em || document.hidden) return;
  clearTimeout(GPS.t); GPS.t = setTimeout(gpsDesliga, tempo);
  if (GPS.id !== null) return;
  GPS.falhou = false;
  GPS.id = g.watchPosition(p => {
    GPS.falhou = false; GPS.lidas.push({lat: +p.coords.latitude.toFixed(6), lng: +p.coords.longitude.toFixed(6), prec: Math.ceil(p.coords.accuracy), em: Date.now()});
    if (GPS.lidas.length > 30) GPS.lidas.shift();
    if (GPS.aoLer) GPS.aoLer();
  }, e => { if (e.code === 1) gpsDesliga(); GPS.falhou = true; if (GPS.aoLer) GPS.aoLer(true); }, {enableHighAccuracy: true, maximumAge: 3000, timeout: 30000});
}
function gpsDesliga() { clearTimeout(GPS.t); if (GPS.id !== null) navigator.geolocation.clearWatch(GPS.id); GPS.id = null; GPS.lidas = []; }
const gpsSolta = () => { if (GPS.id !== null) gpsLiga(20e3); }; // fechou a ficha: a próxima costuma vir logo
// a melhor entre as recentes: conta a margem de erro e o quanto a pessoa pode ter andado desde então
function gpsMelhor(idade = 40e3) {
  const t = Date.now(), nota = x => x.prec + (t - x.em) / 1000 * .6;
  return GPS.lidas.filter(x => t - x.em <= idade).sort((a, b) => nota(a) - nota(b))[0] || null;
}
function anotarLocal(id) {
  if (!S.user || !S.user.ciente_em) return;
  const e = S.user.email, tk = S.token, m = gpsMelhor(), ponto = m && {lat: m.lat, lng: m.lng, prec: m.prec};
  (ponto && ponto.prec <= 35 ? Promise.resolve(ponto) : lerLocal().then(x => (ponto && (x.falha || x.prec >= ponto.prec) ? ponto : x)))
    .then(x => { if (desfeitos.has(id)) return; LOC.itens.push(Object.assign({e, id, em: Date.now()}, x)); if (tk) LOC.tk[e] = tk; return salvarLoc(); }).then(enviarLocais).catch(() => {});
}
async function enviarLocais() {
  if (!navigator.onLine) return;
  if (enviarLocais.em) { enviarLocais.outra = true; return; } // chamado no meio de um envio: repete no fim
  enviarLocais.em = true; let rede = true;
  try {
    for (const e of new Set(Object.keys(LOC.cien).concat(LOC.itens.map(i => i.e)))) {
      const tk = (S.user && S.user.email === e && S.token) || LOC.tk[e]; if (!tk) continue;
      try {
        if (LOC.cien[e]) { await rpc('registrar_ciencia', {p_token: tk, p_em: LOC.cien[e]}); delete LOC.cien[e]; }
        const naFila = new Set(S.fila.map(f => (f.tipo === 'troca' ? f.dados.id + '-i' : f.dados.id)));
        const L = LOC.itens.filter(i => i.e === e && !naFila.has(i.id)).slice(0, 200); // só depois que a inspeção chegou
        if (L.length) {
          const r = await rpc('registrar_locais', {p_token: tk, p_itens: L.map(({e: _, em: __, ...x}) => x)}), feitos = new Set(r.feitos || []);
          LOC.itens = LOC.itens.filter(i => !(L.includes(i) && (feitos.has(i.id) || Date.now() - i.em > 7 * 864e5))); // a inspeção que ainda não chegou fica para a próxima
        }
      } catch (x) { if (x instanceof ErroRede) { rede = false; break; } if (/SESSAO_INVALIDA/.test(x.message)) delete LOC.tk[e]; } // sessão encerrada: segue quando a pessoa entrar de novo
    }
    // com sinal, a chave de quem saiu só fica enquanto a inspeção dela ainda está na fila; o resto segue quando a pessoa entrar de novo
    const saiu = e => rede && !(S.user && S.user.email === e) && !S.fila.some(i => i.email === e && i.token && !i.erro);
    for (const e in LOC.tk) if (saiu(e) || (!LOC.cien[e] && !LOC.itens.some(i => i.e === e))) delete LOC.tk[e];
    await salvarLoc();
  } finally { enviarLocais.em = false; }
  if (enviarLocais.outra) { enviarLocais.outra = false; return enviarLocais(); }
}

/* ------------------------------------------------------------------ versão nova (service worker)
   Procura ao abrir, ao voltar para o app, quando o sinal volta e a cada 5 minutos. Na tela de entrada atualiza sozinho;
   com alguém dentro, uma janela pede para atualizar, mas só depois de fechar a ficha: nada em preenchimento se perde. A fila fica no aparelho. */
const SW = {reg: null, espera: null, indo: false, recarregar: false, adiada: 0, em: 0};
function procurarVersao() {
  if (!SW.reg || !navigator.onLine || document.hidden || Date.now() - SW.em < 60000) return;
  SW.em = Date.now(); SW.reg.update().catch(() => {});
}
function registrarSW() {
  if (!('serviceWorker' in navigator)) return;
  // voltou de uma atualização: avisa que deu certo; se não deu, espera meia hora para pedir de novo
  let de = null; try { de = localStorage.getItem('fs-versao'); localStorage.removeItem('fs-versao'); } catch (_) {}
  if (de && de !== VERSAO) S.atualizou = true; else if (de) SW.adiada = Date.now() + 30 * 60000;
  const sw = navigator.serviceWorker;
  sw.register('sw.js', {updateViaCache: 'none'}).then(reg => {
    SW.reg = reg;
    const pronta = w => { SW.espera = w; depoisDaFicha(); };
    if (reg.waiting && sw.controller) pronta(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w.addEventListener('statechange', () => { if (w.state === 'installed' && sw.controller) pronta(w); });
    });
    procurarVersao(); setInterval(procurarVersao, 5 * 60000);
  }).catch(() => {});
  // recarrega só ao trocar de versão (na primeira instalação não há o que recarregar)
  let nova = !!sw.controller;
  sw.addEventListener('controllerchange', () => { if (nova) { nova = false; SW.recarregar = true; depoisDaFicha(); } });
}
const preenchendo = () => sheetAberto() || (S.msel && S.msel.size > 0) || (janelaAberta() && janelaAberta().dataset.tipo !== 'versao');
function depoisDaFicha() {
  if (S.atrasada && S.user && !sheetAberto() && !janelaAberta()) { S.atrasada = false; render(); } // chegou dado novo com a ficha aberta
  if (SW.recarregar) { if (SW.indo || !S.user || !preenchendo()) { SW.recarregar = false; location.reload(); } return; }
  if (!$('splash')) pedirCiencia();
  avisarManut();
  if (!SW.espera || SW.indo || Date.now() < SW.adiada || $('splash') || janelaAberta() || preenchendo()) return avisarIncons();
  if (!S.user) { if (S.modoPin === 'entrar' && !S.pin && document.activeElement !== $('loginEmail') && !$('login').classList.contains('hide')) atualizar(); return; }
  janela({titulo: 'Atualização disponível', texto: 'Há uma versão nova do aplicativo. Leva poucos segundos e os registros feitos continuam salvos.', acoes: [['Atualizar agora', b => { atualizar(b); return false; }, 'pri']], fixa: true, tipo: 'versao'});
}
function atualizar(b) {
  SW.indo = true; if (b) ocupado(b, true, 'Atualizando…');
  try { localStorage.setItem('fs-versao', VERSAO); } catch (_) {}
  SW.espera.postMessage('ativar');
  setTimeout(() => location.reload(), 8000); // se a troca não responder, abre de novo assim mesmo
}

/* ------------------------------------------------------------------ início */
async function iniciar() {
  try { aplicarAparencia(JSON.parse(localStorage.getItem('fs-aparencia'))); } catch (_) {}
  const pularSplash = () => { const s = $('splash'); if (!s) return; s.classList.add('out'); setTimeout(() => { s.remove(); depoisDaFicha(); }, 350); };
  // abertura: 5 s na primeira vez do dia, 1,5 s nas demais; toque pula (pedido do Samuel, 22/12)
  const hojeLocal = new Date().toLocaleDateString('sv');
  let primeira = true; try { primeira = localStorage.getItem('fs-abertura') !== hojeLocal; } catch (_) {}
  const durSplash = primeira ? 5000 : 1500;
  $('splash').style.setProperty('--spd', (durSplash - 700) + 'ms');
  const intro = new Promise(r => { setTimeout(r, durSplash); $('splash').addEventListener('click', r, {once: true}); })
    .then(() => { try { localStorage.setItem('fs-abertura', hojeLocal); } catch (_) {} });
  montarTeclado(); abrirPartes();
  registrarSW();
  guardarLink(); window.addEventListener('hashchange', () => { guardarLink(); if (S.link && S.user) sincronizar().then(abrirLink); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const leUrl = (new URLSearchParams(location.search).get('le') || '').replace(/\D/g, '').slice(0, 6);
  if (leUrl || location.hash === '#consulta') { location.replace('area/' + (leUrl ? '?le=' + leUrl : '')); return; } // endereço antigo da consulta
  if (!temConfig()) { await intro; pularSplash(); mostrar('setup'); return; }
  try {
    await DB.abrir(); await encurtarPins();
    const [les, insp, fila, listas, reinc, ultima, hid] = await Promise.all([DB.all('les'), DB.all('insp'), DB.all('fila'), kv.get('listas'), kv.get('reinc'), kv.get('ultimaSync'), kv.get('hid')]);
    les.forEach(l => S.les.set(l.numero, l));
    insp.forEach(i => S.insp.set(i.id, i));
    S.fila = fila.sort((a, b) => a.criado.localeCompare(b.criado)); S.fila.forEach(i => { i.seg = 0; }); // reaberto, não há mais o que desfazer: segue no primeiro envio
    if (listas) { S.ncTipos = listas.ncTipos || []; S.motivos = listas.motivos || []; S.b117 = !!listas.b117; S.b124 = !!listas.b124; }
    S.reinc = reinc || {};
    const pts = await kv.get('pontos').catch(() => null); if (pts) receberPontos(pts);
    S.ultimaSync = ultima || null;
    if (hid) {
      S.hidOk = !!hid.ok; S.hidCiclo = hid.ciclo || null; S.hidTipos = hid.tipos || []; S.hidLim = hid.lim || null; S.bancoV = hid.bv || '';
      (hid.hidrantes || []).forEach(h => S.hid.set(h.codigo, h));
      (hid.recolh || []).forEach(x => S.recolh.set(x.id, x));
      (hid.irreg || []).forEach(i => S.irreg.set(i.id, i));
    }
    const rel = await kv.get('relatos').catch(() => null);
    if (rel) { S.b112 = !!rel.b112; S.b114 = !!rel.b114; (rel.itens || []).forEach(x => S.relatos.set(x.id, x)); }
    S.thCiclos = await kv.get('thCiclos').catch(() => null) || null;
    const loc = await kv.get('locais').catch(() => null); if (loc) Object.assign(LOC, loc);
  } catch (e) {
    toast('Este navegador bloqueou o armazenamento local. Use o Chrome atualizado.', 8000);
  }
  await intro;
  pularSplash();
  const segue = await continuarSessao().catch(() => false); await limparChaves().catch(() => {});
  if (segue) faixaConta();
  else { await telaLogin(''); }
  if (S.atualizou) toast('Aplicativo atualizado para a versão ' + VERSAO + '.', 4000);
  depoisDaFicha();
  setInterval(() => {
    verificarInatividade();
    if (S.idx && S.idx.mes !== mesDe(Date.now())) { invalidar(); if (S.user && !sheetAberto()) render(); } // virada do mês
    if (S.user && navigator.onLine) sincronizar();
    if (S.user && S.view === 'remessas' && navigator.onLine && S.rem && S.rem.remessas.some(r => r.status_email === 'PENDENTE' && !r.cancelada)) carregarRemessas(true);
  }, SYNC_MS);
}
iniciar();
})();
