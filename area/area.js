/* Página das áreas (QR code, sem login): consultar um LE, relatar problema e pedir troca de extintor.
   Não tem nada do app da brigada. Todo texto entra na tela como texto, nunca como código,
   e quem confere tudo (código do QR, limites, listas) é o servidor. */
(() => {
'use strict';
const CFG = window.FS_CONFIG || {}, RAMAL = '7222', TZ = 'America/Sao_Paulo';
const $ = id => document.getElementById(id), todos = (s, r = document) => [...r.querySelectorAll(s)];
const codigo = location.hash.slice(1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
const PROB = {
  LE: ['Extintor usado', 'Inspeção ou manutenção vencida', 'Manômetro no vermelho', 'Lacre violado ou sem lacre', 'Mangueira ou bico danificado', 'Rótulo danificado ou rasgado', 'Outro'],
  HID: ['Vazamento', 'Caixa aberta ou lacre rompido', 'Falta mangueira', 'Falta ou dano no tampão', 'Falta ou dano no volante', 'Outro'],
};
const SEM_REDE = 'Sem conexão. Nada se perdeu: tente de novo.', FALHA = `Não foi possível agora. Tente de novo ou ligue para o ramal ${RAMAL}.`;
const ERROS = {
  LOCAL: 'Escolha o número na lista.', PROBLEMA: 'Marque o que você viu.', DETALHE: 'Descreva o problema.', SIGLA: 'Escolha a sigla na lista ou deixe em branco.',
  LIMITE: `Muitos envios agora. Tente mais tarde ou ligue para o ramal ${RAMAL}.`, CHEIO: `Este local já tem vários relatos esperando a brigada. Se for urgente, ligue para o ramal ${RAMAL}.`,
};
const PAUSA = {codigo: `Para enviar, leia o QR code da brigada ou ligue para o ramal ${RAMAL}.`, desligado: `O envio por aqui está pausado. Ligue para o ramal ${RAMAL}.`};
const novoId = () => (crypto.randomUUID ? crypto.randomUUID() : 'a-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12));
const el = (tag, cls, tx) => { const e = document.createElement(tag); if (cls) e.className = cls; if (tx != null) e.textContent = tx; return e; };
const fData = d => new Date(d).toLocaleDateString('pt-BR', {timeZone: TZ});
const MES = new Date().toLocaleDateString('pt-BR', {month: 'long', timeZone: TZ});
const nome = s => (s.tipo === 'LE' ? 'LE ' + s.v : 'Hidrante ' + s.v);

class SemRede extends Error {}
async function rpc(fn, args) {
  const h = {'Content-Type': 'application/json', apikey: CFG.chave}, ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
  if (!String(CFG.chave).startsWith('sb_')) h.Authorization = 'Bearer ' + CFG.chave;
  let r;
  try { r = await fetch(String(CFG.url).replace(/\/+$/, '') + '/rest/v1/rpc/' + fn, {method: 'POST', headers: h, body: JSON.stringify(args), signal: ctl.signal, credentials: 'omit'}); }
  catch (_) { throw new SemRede(); } finally { clearTimeout(t); }
  if (!r.ok) { if (r.status >= 500) throw new SemRede(); throw new Error('servidor'); }
  return r.json();
}

/* ---- busca com lista: digita o número e toca no certo. Nada é escolhido sozinho: quem digita 20 pode querer o 200. */
const buscas = {};
function criarBusca(raiz) {
  const k = raiz.dataset.busca, b = {tipo: 'LE', sel: null, vez: 0, raiz};
  const lb = el('label'), cx = el('div', 'lupa'), inp = el('input'), ul = el('ul', 'lista'), esc = el('p', 'esc');
  inp.id = 'b_' + k; lb.htmlFor = inp.id; inp.type = 'search'; inp.maxLength = 20; inp.autocomplete = 'off'; inp.spellcheck = false;
  ul.hidden = true; ul.setAttribute('aria-label', 'Resultados'); esc.setAttribute('aria-live', 'polite');
  const NS = 'http://www.w3.org/2000/svg', icone = d => { const s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path'); s.setAttribute('viewBox', '0 0 20 20'); s.setAttribute('aria-hidden', 'true'); p.setAttribute('d', d); s.append(p); return s; };
  const lp = el('button', 'limpar'); lp.type = 'button'; lp.setAttribute('aria-label', 'Limpar número'); lp.append(icone('M5 5l10 10M15 5 5 15')); lp.addEventListener('click', () => { b.limpar(); inp.focus(); });
  cx.append(icone('M9 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM13.5 13.5 18 18'), inp, lp); raiz.append(lb, cx, ul, esc);
  if (k === 'con') raiz.insertBefore($('res'), ul); // na consulta o resultado vem logo abaixo do campo
  b.mudarTipo = v => {
    b.tipo = v; lb.textContent = v === 'LE' ? 'Número do LE' : 'Número do hidrante';
    inp.placeholder = v === 'LE' ? 'Está na placa do extintor' : 'Ex.: 17 ou 17A'; inp.inputMode = v === 'LE' ? 'numeric' : 'text'; b.limpar();
  };
  b.limpar = () => { b.vez++; clearTimeout(b.t); inp.value = ''; lp.hidden = true; b.sel = null; esc.textContent = ''; ul.hidden = true; ul.replaceChildren(); if (b.aoMudar) b.aoMudar(null); };
  b.escolher = (s, r) => {
    b.sel = s; b.vez++; clearTimeout(b.t); inp.value = s.v; lp.hidden = false; listar([]); esc.className = 'esc';
    esc.textContent = k === 'con' ? '' : [nome(s), s.area, s.local].filter(Boolean).join(' · ');
    if (b.aoMudar) b.aoMudar(s, r);
  };
  const listar = L => {
    ul.replaceChildren(...L.map(x => { const li = el('li'), bt = el('button'); bt.type = 'button'; bt.append(el('b', '', b.tipo === 'LE' ? 'LE ' + x.v : x.v), el('span', '', [x.area, x.local].filter(Boolean).join(' · ')));
      bt.addEventListener('click', () => { if (b.tipo === 'LE') { inp.value = x.v; listar([]); esc.className = 'esc'; esc.textContent = 'Buscando…'; buscar(true); } else b.escolher({tipo: 'HID', v: x.v, area: x.area, local: x.local}); }); li.append(bt); return li; }));
    ul.hidden = !L.length;
  };
  // confirmar = a pessoa tocou no LE da lista ou apertou Enter com o número completo
  async function buscar(confirmar) {
    const vez = ++b.vez, tx = inp.value.trim();
    if (!/\d/.test(tx)) { esc.textContent = ''; listar([]); return; }
    try {
      const r = await rpc('area_buscar', {p_tipo: b.tipo, p_texto: tx, p_codigo: codigo});
      if (vez !== b.vez) return;
      envio(r.envio);
      const le = r.le;
      if (confirmar && le) return b.escolher({tipo: 'LE', v: String(le.numero), area: le.area, local: le.localizacao}, le);
      esc.className = 'esc ruim'; esc.textContent = r.lista.length ? '' : 'Número não encontrado. Confira na placa.'; listar(r.lista);
    } catch (e) { if (vez === b.vez) { esc.className = 'esc ruim'; esc.textContent = e instanceof SemRede ? 'Sem conexão. Tente de novo.' : FALHA; listar([]); } }
  }
  inp.addEventListener('input', () => {
    const v = b.tipo === 'LE' ? inp.value.replace(/\D/g, '').slice(0, 6) : inp.value.toUpperCase(); if (v !== inp.value) inp.value = v; lp.hidden = !v;
    b.vez++; b.sel = null; esc.textContent = ''; if (b.aoMudar) b.aoMudar(null);
    clearTimeout(b.t); b.t = setTimeout(buscar, 220);
  });
  inp.addEventListener('focus', () => { inp.select(); if (ul.children.length && k !== 'con') ul.hidden = false; });
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(b.t); buscar(b.tipo === 'LE'); } else if (e.key === 'Escape' && k !== 'con') ul.hidden = true; });
  document.addEventListener('pointerdown', e => { if (k !== 'con' && !raiz.contains(e.target)) ul.hidden = true; });
  b.foco = () => inp.focus(); b.abrir = n => { inp.value = n; lp.hidden = false; buscar(true); }; b.mudarTipo('LE'); buscas[k] = b;
}

/* ---- menu e telas */
let aba = 'menu', estado = codigo ? 'ok' : 'codigo';
function envio(st) {
  estado = st || estado;
  todos('.aviso').forEach(a => { a.hidden = estado === 'ok'; a.textContent = PAUSA[estado] || ''; });
  ['fRel', 'fTro'].forEach(f => { $(f).hidden = estado !== 'ok'; });
  $('priv').hidden = estado !== 'ok' || !['rel', 'tro'].includes(aba);
}
/* lista de áreas: vem do servidor na primeira vez que um formulário abre. Sem ela o campo não aparece, porque é opcional. */
let areas = 0;
async function listarAreas() {
  if (areas || estado !== 'ok') return;
  areas = 1;
  try {
    const r = await rpc('area_buscar', {p_tipo: 'AREA', p_texto: '', p_codigo: codigo}), L = r.lista;
    envio(r.envio); // código antigo ou página pausada: avisa antes de a pessoa preencher
    if (!L.length) return;
    ['relSig', 'troSig'].forEach(id => { $(id).append(...L.map(([s, n]) => { const o = el('option', '', s + ' · ' + n); o.value = s; return o; })); $(id).parentNode.hidden = false; });
  } catch (_) { areas = 0; }
}
function mostrar(v) {
  aba = v; if (v === 'rel' || v === 'tro') listarAreas();
  ['menu', 'con', 'rel', 'tro', 'fim'].forEach(s => { $(s).hidden = s !== v; });
  $('casa').hidden = v === 'menu' || !codigo; $('voltar').hidden = !!codigo; // sem o código só existe a consulta, aberta pela tela de entrada do app
  envio(); window.scrollTo(0, 0); $(v).querySelector('h1').focus({preventScroll: true});
}
/* O histórico do navegador guarda um passo só: do menu para uma tela. A casinha e o voltar do celular levam ao menu. */
function ir(v, tipo) {
  const dentro = !!(history.state && history.state.t);
  if (v === 'menu') return dentro ? history.back() : mostrar(v);
  history[dentro ? 'replaceState' : 'pushState']({t: v, tipo}, '');
  mostrar(v);
}
/* do menu, cada tela abre limpa. Se ainda houver um envio em andamento nela, abre como estava. */
function abrir(v, tipo) {
  const f = v === 'rel' ? $('fRel') : v === 'tro' ? $('fTro') : null;
  if (!f || !f.querySelector('.pri').disabled) {
    if (f) { f.reset(); f.querySelector('.erro').textContent = ''; }
    if (v === 'rel') onde(tipo || 'LE'); else if (buscas[v]) buscas[v].limpar();
    rotuloDetalhe();
  }
  ir(v, tipo);
}
/* leva o LE consultado para o relato ou para o pedido de troca */
function levar(v) { const s = buscas.con.sel; abrir(v, 'LE'); if (s) buscas[v].escolher(s); }
function onde(v) {
  $('relTit').textContent = v === 'LE' ? 'Irregularidade em extintor' : 'Irregularidade em hidrante';
  buscas.rel.mudarTipo(v);
  $('probs').replaceChildren(...PROB[v].map(p => { const l = el('label', 'ck'), i = el('input'); i.type = 'checkbox'; i.value = p; l.append(i, p); return l; }));
}
const marcados = () => todos('#probs input:checked').map(i => i.value);
function rotuloDetalhe() { $('relDetLb').textContent = marcados().includes('Outro') ? 'Descreva o problema' : 'Detalhe (opcional)'; }

/* ---- envio: o mesmo número de envio é usado até dar certo, para nunca gravar duas vezes */
const pend = {};
async function enviar(k, dados, titulo) {
  const f = k === 'rel' ? $('fRel') : $('fTro'), erro = f.querySelector('.erro'), bt = f.querySelector('.pri'), b = buscas[k], s = b.sel;
  const falta = !s ? 'LOCAL' : k === 'tro' ? '' : !dados.problemas.length ? 'PROBLEMA' : dados.problemas.includes('Outro') && !dados.detalhe ? 'DETALHE' : '';
  if (falta) { erro.textContent = ERROS[falta]; if (falta === 'LOCAL') b.foco(); else if (falta === 'DETALHE') $('relDet').focus(); return; }
  if (bt.disabled) return;
  const p = Object.assign({c: codigo, assunto: k === 'rel' ? 'irreg' : 'troca', tipo: s.tipo, local: s.v}, dados), chave = JSON.stringify(p);
  if (!pend[k] || pend[k].chave !== chave) pend[k] = {chave, id: novoId()};
  p.id = pend[k].id; erro.textContent = ''; bt.disabled = true; const tx = bt.textContent; bt.textContent = 'Enviando…';
  try {
    const r = await rpc('relatar', {p});
    if (!r.ok) { if (PAUSA[String(r.erro).toLowerCase()]) envio(String(r.erro).toLowerCase()); else erro.textContent = ERROS[r.erro] || FALHA; return; }
    delete pend[k]; f.reset(); b.limpar(); rotuloDetalhe();
    $('fimTit').textContent = titulo; $('fimTx').textContent = [nome(s), s.area].filter(Boolean).join(' · ') + '. Já está na lista da brigada.'; ir('fim'); $('fimTit').focus();
  } catch (e) { erro.textContent = e instanceof SemRede ? SEM_REDE : FALHA; }
  finally { bt.disabled = false; bt.textContent = tx; if (erro.textContent && aba !== k) ir(k, s.tipo); } // saiu da tela antes da resposta: volta para mostrar o que houve
}
const v = id => $(id).value.trim();
$('fRel').addEventListener('submit', e => { e.preventDefault(); enviar('rel', {problemas: marcados(), detalhe: v('relDet'), sigla: v('relSig'), contato: v('relCon')}, 'Relato enviado'); });
$('fTro').addEventListener('submit', e => { e.preventDefault(); enviar('tro', {detalhe: v('troDet'), sigla: v('troSig'), contato: v('troCon')}, 'Pedido enviado'); });
$('probs').addEventListener('change', rotuloDetalhe);
['fRel', 'fTro'].forEach(f => $(f).addEventListener('input', () => { $(f).querySelector('.erro').textContent = ''; }));
document.addEventListener('click', e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.id === 'casa') ir('menu');
  else if (t.dataset.ir) abrir(t.dataset.ir, t.dataset.tipo);
  else if (t.dataset.levar) levar(t.dataset.levar);
});

todos('[data-busca]').forEach(criarBusca);
buscas.con.aoMudar = (s, r) => {
  $('res').hidden = !r; if (!r) return;
  $('resNum').textContent = nome(s);
  $('resSit').textContent = r.inspecionado ? 'Inspecionado em ' + fData(r.data) : 'Ainda não inspecionado em ' + MES; $('resSit').className = 'sit' + (r.inspecionado ? ' ok' : '');
  $('resLoc').textContent = [s.area, s.local].filter(Boolean).join(' · ');
  $('resUlt').textContent = r.inspecionado ? '' : r.ultima ? 'Última inspeção em ' + fData(r.ultima) : 'Sem inspeção registrada';
};
$('res').querySelector('.acoes').hidden = !codigo;
window.addEventListener('popstate', e => { const t = e.state && e.state.t; if (t && t !== aba && buscas[t]) { if (t === 'rel') onde(e.state.tipo || 'LE'); mostrar(t); } else if (!t) mostrar('menu'); });
const leUrl = (new URLSearchParams(location.search).get('le') || '').replace(/\D/g, '').slice(0, 6), antes = history.state || {};
onde(antes.tipo || 'LE');
if (leUrl || !codigo) mostrar('con'); else if (buscas[antes.t]) mostrar(antes.t); else { history.replaceState(null, ''); mostrar('menu'); }
if (leUrl) buscas.con.abrir(leUrl); // endereço com o LE já escolhido: area/?le=1540
window.addEventListener('hashchange', () => location.reload());
})();
