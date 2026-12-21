/* Fire Safety 2.0 — aplicativo da Fase 1 (extintores)
   Tudo é gravado primeiro no aparelho (IndexedDB) e enviado ao Supabase por uma fila. */
'use strict';
(() => {
const VERSAO = '1.2.1';
const CFG = window.FS_CONFIG || {};
const TZ = 'America/Sao_Paulo';
const INATIVIDADE_MS = 30 * 60 * 1000;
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
const nomeMes = ym => { const [y, m] = ym.split('-'); return new Date(+y, +m - 1, 1).toLocaleDateString('pt-BR', {month:'long', year:'numeric'}); };
// validade é tratada por mês: "2027-03-31" vale até o fim de março de 2027
const mesValidade = v => v ? String(v).slice(0, 7) : null;
const fValidade = v => v ? String(v).slice(5, 7) + '/' + String(v).slice(0, 4) : 'Não informada';
const ultimoDia = ym => { const [y, m] = ym.split('-').map(Number); return ym + '-' + pad2(new Date(y, m, 0).getDate()); };
const fCarga = l => l.carga != null ? String(l.carga).replace('.', ',') + ' ' + (l.unidade || '').toLowerCase() : '';
const temConfig = () => CFG.url && CFG.chave && !/COLE_AQUI/.test(CFG.url + CFG.chave);
const ERROS = {
  EMAIL_NAO_CADASTRADO: 'E-mail não cadastrado ou desativado. Peça o cadastro ao seu líder.',
  PIN_INCORRETO: 'PIN incorreto.',
  BLOQUEADO: 'Muitas tentativas. Aguarde 15 minutos ou peça ao líder para redefinir o PIN.',
  PIN_INVALIDO: 'O novo PIN precisa ter 4 números e ser diferente do atual.',
  SESSAO_INVALIDA: 'Sessão expirada. Entre novamente com seu PIN.',
  LE_NAO_EXISTE: 'Este LE não existe no banco.',
};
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
    if (r.status >= 500 || r.status === 0) throw new ErroRede(m);
    throw new ErroServidor(m);
  }
  return txt ? JSON.parse(txt) : null;
}

/* ------------------------------------------------------------------ estado */
const S = {
  online: navigator.onLine, sincronizando: false, ultimoErro: null,
  user: null, token: null,
  les: new Map(), insp: new Map(), fila: [],
  reinc: {}, ncTipos: [], motivos: [], usuarios: null, destinatarios: null,
  ultimaSync: null,
  view: 'les', q: '', area: '', grupo: '', st: '', limite: PAGINA,
  pin: '', loginEmail: '', modoPin: 'entrar', novoPin: null,
  ultimoToque: Date.now(),
  idx: null,
  rem: null, remEm: 0, remErro: null, remFiltro: 'aberto', nr: null,
};

/* Índice do mês atual: status de cada LE, recalculado quando algo muda */
function indice() {
  if (S.idx) return S.idx;
  const mes = mesDe(Date.now());
  const porLe = new Map();
  const dias = new Array(32).fill(0);
  for (const i of S.insp.values()) {
    if (mesDe(i.feito_em) !== mes) continue;
    dias[diaDe(i.feito_em)]++;
    let e = porLe.get(i.le);
    if (!e) { e = {ultima: null, ag: null}; porLe.set(i.le, e); }
    if (i.status === 'ag') { if (!e.ag || i.feito_em > e.ag.feito_em) e.ag = i; }
    else if (!e.ultima || i.feito_em > e.ultima.feito_em) e.ultima = i;
  }
  S.idx = {mes, porLe, dias};
  return S.idx;
}
const invalidar = () => { S.idx = null; };
function status(numero) {
  const e = indice().porLe.get(numero);
  if (e && e.ultima) return 'ok';
  if (e && e.ag) return 'ag';
  return 'pe';
}
const lesAtivos = () => [...S.les.values()].filter(l => l.ativo !== false);
const podeUsuarios = () => S.user && (S.user.perfil === 'Admin' || S.user.perfil === 'Líder');
const isAdmin = () => S.user && S.user.perfil === 'Admin';

/* ------------------------------------------------------------------ interface básica */
function toast(t, ms = 2800) { const e = $('toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => e.classList.remove('on'), ms); }
function mostrar(id) { ['setup', 'login', 'app', 'consulta'].forEach(s => $(s).classList.toggle('hide', s !== id)); }
function sheet(html) { fecharSheet(); const d = document.createElement('div'); d.className = 'sheet'; d.innerHTML = '<div role="dialog" aria-modal="true">' + html + '</div>'; d.addEventListener('click', e => { if (e.target === d) fecharSheet(); }); document.body.appendChild(d); const f = d.querySelector('.x'); if (f) f.focus(); return d; }
function fecharSheet() { document.querySelectorAll('.sheet').forEach(s => s.remove()); }
const sheetAberto = () => !!document.querySelector('.sheet');
const cab = (sub, titulo) => `<div class="sh-h"><div><p class="note" style="margin:0">${esc(sub)}</p><h3>${esc(titulo)}</h3></div><button class="x" type="button" data-act="fechar" aria-label="Fechar">×</button></div>`;
const stTx = {ok: 'Inspecionado', pe: 'Pendente', ag: 'Aguardando inspeção'};
const stH = (s, extra = '') => `<span class="st ${s}" title="${stTx[s]}"><i>${s === 'ok' ? CK : ''}</i><span class="tx">${stTx[s]}</span>${extra}</span>`;
function ocupado(btn, sim, txt) { if (!btn) return; if (sim) { btn.dataset.txt = btn.textContent; btn.textContent = txt || 'Aguarde…'; btn.disabled = true; } else { btn.textContent = btn.dataset.txt || btn.textContent; btn.disabled = false; } }

function pillSync() {
  const el = $('sync'); if (!el) return;
  const n = S.fila.length;
  const comErro = S.fila.filter(f => f.erro).length;
  el.classList.toggle('off', !S.online);
  el.classList.toggle('bad', S.online && comErro > 0);
  el.classList.toggle('run', S.sincronizando);
  $('syncTx').textContent = (S.sincronizando ? 'Sincronizando' : S.online ? 'Online' : 'Sem sinal') + ' · ' + (n ? n + ' na fila' : 'tudo enviado');
}

/* ------------------------------------------------------------------ PIN local (login sem sinal) */
async function hashPin(email, pin) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({name: 'PBKDF2', salt: enc.encode('fs2:' + email), iterations: 120000, hash: 'SHA-256'}, k, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------------------------------------------ login */
async function recentes() { return (await kv.get('recentes')) || []; }
async function addRecente(u) {
  const r = (await recentes()).filter(x => x.email !== u.email);
  r.unshift({email: u.email, nome: u.nome});
  await kv.set('recentes', r.slice(0, 8));
}
async function telaLogin(email) {
  S.pin = ''; S.modoPin = 'entrar'; S.novoPin = null;
  S.loginEmail = email || '';
  $('loginEmail').value = S.loginEmail;
  $('lgTitle').textContent = 'Entrar';
  $('lgEmailBox').classList.remove('hide');
  $('pinLabel').textContent = 'PIN de 4 dígitos';
  $('lgConsulta').classList.remove('hide');
  $('lgErr').textContent = '';
  const r = await recentes();
  $('recentBox').classList.toggle('hide', !r.length);
  $('recent').innerHTML = r.map(u => `<button type="button" class="chip${u.email === S.loginEmail ? ' on' : ''}" data-recent="${esc(u.email)}">${esc(u.nome)}</button>`).join('');
  pontos();
  mostrar('login');
}
function pontos() { [...$('dots').children].forEach((d, i) => d.classList.toggle('on', i < S.pin.length)); }
function montarTeclado() {
  $('pad').innerHTML = ['1','2','3','4','5','6','7','8','9','','0','⌫'].map(k => k ? `<button type="button" data-k="${k}" aria-label="${k === '⌫' ? 'Apagar' : k}">${k}</button>` : '<span></span>').join('');
}
function erroLogin(m) { $('lgErr').textContent = m; $('dots').classList.remove('shake'); void $('dots').offsetWidth; $('dots').classList.add('shake'); S.pin = ''; pontos(); }
async function tecla(k) {
  if (k === '⌫') { S.pin = S.pin.slice(0, -1); pontos(); return; }
  if (S.pin.length >= 4) return;
  S.pin += k; pontos();
  if (S.pin.length === 4) {
    const pin = S.pin;
    if (S.modoPin === 'entrar') await entrar(pin);
    else if (S.modoPin === 'novo1') { S.novoPin = pin; S.modoPin = 'novo2'; S.pin = ''; pontos(); $('pinLabel').textContent = 'Repita o novo PIN'; $('lgErr').textContent = ''; }
    else if (S.modoPin === 'novo2') await confirmarNovoPin(pin);
  }
}
async function entrar(pin) {
  const email = $('loginEmail').value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { erroLogin('Digite o e-mail cadastrado.'); return; }
  $('lgErr').textContent = 'Verificando…';
  try {
    const r = await rpc('login', {p_email: email, p_pin: pin}, 15000);
    S.online = true;
    if (!r.ok) { erroLogin(msgErro(r.erro) + (r.erro === 'PIN_INCORRETO' && r.restantes != null ? ` Restam ${r.restantes} tentativas.` : '')); return; }
    await kv.set('tok:' + email, r.token);
    await kv.set('usr:' + email, r.usuario);
    await kv.set('pin:' + email, await hashPin(email, pin));
    await addRecente(r.usuario);
    S.user = r.usuario; S.token = r.token;
    if (r.trocar_pin) { S.pinAtual = pin; pedirNovoPin(); return; }
    iniciarSessao();
  } catch (e) {
    if (!(e instanceof ErroRede)) { erroLogin(msgErro(e.message)); return; }
    S.online = false;
    const h = await kv.get('pin:' + email);
    if (!h) { erroLogin('Sem sinal. O primeiro acesso de cada usuário neste tablet precisa de internet.'); return; }
    if (h !== await hashPin(email, pin)) { erroLogin('PIN incorreto.'); return; }
    S.user = await kv.get('usr:' + email); S.token = await kv.get('tok:' + email);
    toast('Entrou sem sinal. Os registros serão enviados quando a conexão voltar.');
    iniciarSessao();
  }
}
function pedirNovoPin() {
  S.modoPin = 'novo1'; S.pin = ''; pontos();
  $('lgTitle').textContent = 'Crie seu PIN';
  $('lgEmailBox').classList.add('hide'); $('recentBox').classList.add('hide'); $('lgConsulta').classList.add('hide');
  $('pinLabel').textContent = 'Novo PIN de 4 dígitos (só você deve saber)';
  $('lgErr').textContent = 'Seu PIN atual é provisório. Crie um PIN pessoal para continuar.';
}
async function confirmarNovoPin(pin) {
  if (pin !== S.novoPin) { S.modoPin = 'novo1'; S.novoPin = null; $('pinLabel').textContent = 'Novo PIN de 4 dígitos (só você deve saber)'; erroLogin('Os PINs não conferem. Digite de novo.'); return; }
  $('lgErr').textContent = 'Salvando…';
  try {
    const r = await rpc('alterar_pin', {p_token: S.token, p_atual: S.pinAtual, p_novo: pin});
    if (!r.ok) { S.modoPin = 'novo1'; erroLogin(msgErro(r.erro)); return; }
    await kv.set('pin:' + S.user.email, await hashPin(S.user.email, pin));
    S.pinAtual = null;
    toast('PIN criado.');
    iniciarSessao();
  } catch (e) {
    S.modoPin = 'novo1';
    erroLogin(e instanceof ErroRede ? 'Sem sinal. Criar o PIN precisa de internet.' : msgErro(e.message));
  }
}
async function sair() {
  fecharSheet();
  const email = S.user ? S.user.email : '';
  S.user = null; S.token = null; S.rem = null; S.remEm = 0;
  await telaLogin(email);
}

/* ------------------------------------------------------------------ sessão */
function iniciarSessao() {
  S.ultimoToque = Date.now();
  S.view = 'les'; S.q = ''; S.area = ''; S.grupo = ''; S.st = ''; S.limite = PAGINA;
  mostrar('app');
  render();
  sincronizar();
}
function verificarInatividade() {
  if (S.user && Date.now() - S.ultimoToque > INATIVIDADE_MS) { toast('Bloqueado por 30 minutos sem uso.'); sair(); }
}

/* ------------------------------------------------------------------ fila e sincronização */
async function enfileirar(tipo, dados) {
  const item = {chave: uuid(), tipo, dados, token: S.token, email: S.user.email, criado: new Date().toISOString(), erro: null, tentativas: 0};
  await DB.put('fila', item);
  S.fila.push(item);
  pillSync();
  return item;
}
async function enviarFila() {
  if (!S.fila.length) return;
  // envia agrupado por quem registrou: o servidor grava o inspetor pelo token
  const grupos = new Map();
  for (const it of S.fila) {
    if (it.erro === 'SESSAO_INVALIDA' && it.email !== (S.user && S.user.email)) continue;
    if (it.erro === 'SESSAO_INVALIDA' && S.user && it.email === S.user.email) it.token = S.token;
    if (!grupos.has(it.token)) grupos.set(it.token, []);
    grupos.get(it.token).push(it);
  }
  for (const [token, itens] of grupos) {
    // fotos vão sozinhas (são grandes); o resto em lotes de 40, sempre na ordem de criação
    const lotes = []; let atual = [];
    for (const it of itens) {
      if (it.tipo === 'foto') { if (atual.length) lotes.push(atual); lotes.push([it]); atual = []; }
      else { atual.push(it); if (atual.length >= 40) { lotes.push(atual); atual = []; } }
    }
    if (atual.length) lotes.push(atual);
    for (const lote of lotes) {
      let r;
      try {
        r = await rpc('sincronizar', {p_token: token, p_itens: lote.map(i => ({chave: i.chave, tipo: i.tipo, dados: i.dados}))}, 60000);
      } catch (e) {
        if (e instanceof ErroRede) throw e;
        if (/SESSAO_INVALIDA/.test(e.message)) { for (const i of lote) { i.erro = 'SESSAO_INVALIDA'; await DB.put('fila', i); } break; }
        for (const i of lote) { i.erro = e.message; i.tentativas++; await DB.put('fila', i); }
        continue;
      }
      const okChaves = [];
      for (const res of r.itens || []) {
        const i = lote.find(x => x.chave === res.chave);
        if (!i) continue;
        if (res.ok) okChaves.push(i.chave);
        else { i.erro = res.erro; i.tentativas++; await DB.put('fila', i); }
      }
      if (okChaves.length) {
        await DB.delMany('fila', okChaves);
        S.fila = S.fila.filter(f => !okChaves.includes(f.chave));
        for (const i of lote) if (okChaves.includes(i.chave) && i.tipo === 'insp') {
          const loc = S.insp.get(i.dados.id); if (loc) { delete loc.pendente; await DB.put('insp', loc); }
        }
      }
      pillSync();
    }
  }
}
async function baixar() {
  if (!S.token) return;
  const r = await rpc('dados', {p_token: S.token, p_desde: S.ultimaSync}, 90000);
  if (r.les.length) { r.les.forEach(l => S.les.set(l.numero, l)); await DB.putMany('les', r.les); }
  if (r.inspecoes.length) {
    const pend = new Set(S.fila.filter(f => f.tipo === 'insp').map(f => f.dados.id));
    const novos = r.inspecoes.map(i => pend.has(i.id) ? Object.assign(i, {pendente: true}) : i);
    novos.forEach(i => S.insp.set(i.id, i));
    await DB.putMany('insp', novos);
  }
  S.ncTipos = r.nc_tipos || S.ncTipos; S.motivos = r.motivos || S.motivos;
  if (r.usuarios) S.usuarios = r.usuarios;
  if (r.destinatarios) S.destinatarios = r.destinatarios;
  if (r.usuario) { S.user = Object.assign(S.user || {}, r.usuario); await kv.set('usr:' + r.usuario.email, r.usuario); }
  await kv.set('listas', {ncTipos: S.ncTipos, motivos: S.motivos});
  S.ultimaSync = r.agora; await kv.set('ultimaSync', r.agora);
  // guarda só o mês atual e o anterior
  const lim = new Date(); lim.setDate(1); lim.setMonth(lim.getMonth() - 1); const limYm = mesDe(lim);
  const velhos = [...S.insp.values()].filter(i => !i.pendente && mesDe(i.feito_em) < limYm).map(i => i.id);
  if (velhos.length) { velhos.forEach(id => S.insp.delete(id)); await DB.delMany('insp', velhos); }
  invalidar();
  const ur = await kv.get('reincEm');
  if (!ur || Date.now() - ur.em > REINC_MS || ur.mes !== mesDe(Date.now())) {
    S.reinc = await rpc('reincidencia', {p_token: S.token}, 60000) || {};
    await kv.set('reinc', S.reinc); await kv.set('reincEm', {em: Date.now(), mes: mesDe(Date.now())});
  }
}
async function sincronizar() {
  if (!temConfig() || S.sincronizando) return;
  S.sincronizando = true; pillSync();
  try {
    await enviarFila();
    await baixar();
    S.online = true; S.ultimoErro = null;
  } catch (e) {
    if (e instanceof ErroRede) S.online = false;
    else {
      S.ultimoErro = e.message;
      if (/SESSAO_INVALIDA/.test(e.message) && S.user) { toast(ERROS.SESSAO_INVALIDA); S.sincronizando = false; pillSync(); sair(); return; }
    }
  } finally {
    S.sincronizando = false; pillSync();
  }
  if (S.user && !sheetAberto()) render();
}

/* ------------------------------------------------------------------ navegação */
const IC = {
  les: '<path d="M9 6h6v3a3 3 0 0 1 2 3v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a3 3 0 0 1 2-3z"/><path d="M10 6V3h4v3M14 4h4l2 3"/>',
  painel: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  remessas: '<path d="M2 7h12v10H2zM14 10h4l4 4v3h-8"/><circle cx="6.5" cy="18" r="2"/><circle cx="17.5" cy="18" r="2"/>',
  admin: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
};
const TITULOS = {les: 'Extintores', painel: 'Painel', remessas: 'Remessas', admin: 'Administração'};
function rail() {
  const pend = lesAtivos().filter(l => status(l.numero) !== 'ok').length;
  const it = [['les', 'Extintores', pend], ['painel', 'Painel'], ['remessas', 'Remessas']];
  if (podeUsuarios()) it.push(['admin', 'Admin']);
  $('rail').innerHTML = '<div class="brand">Fire Safety <b>2.0</b></div>' +
    it.map(([k, t, c]) => `<button class="nav${S.view === k ? ' on' : ''}" data-nav="${k}" type="button"${S.view === k ? ' aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${IC[k]}</svg>${t}${c ? `<span class="ct">${c}</span>` : ''}</button>`).join('') +
    `<div class="who"><b>${esc(S.user.nome)}</b>${esc(S.user.perfil)}${S.user.grupo ? ' · ' + esc(S.user.grupo) : ''}</div>`;
}
function render() {
  if (!S.user) return;
  rail(); pillSync();
  $('vTitle').textContent = TITULOS[S.view];
  $('topExtra').innerHTML = S.view === 'les' ? '<button class="ghost" type="button" data-act="novoLe">Novo LE</button>'
    : S.view === 'remessas' ? '<button class="ghost" type="button" data-act="novaRemessa">Nova remessa</button>' : '';
  const v = $('view');
  if (S.view === 'remessas') { v.innerHTML = vRemessas(); return; }
  if (!S.les.size && S.view !== 'admin') {
    v.innerHTML = `<div class="empty">${S.sincronizando ? 'Baixando a base de LEs pela primeira vez…' : S.online ? 'Nenhum LE carregado ainda.' : 'Sem sinal. A base de LEs será baixada quando a conexão voltar.'}</div>`;
    return;
  }
  if (S.view === 'les') v.innerHTML = vLes();
  else if (S.view === 'painel') v.innerHTML = vPainel();
  else if (S.view === 'admin') v.innerHTML = vAdmin();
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
  ['nc', 'Não conformes', l => { const u = ultimaDoMes(l.numero); return !!u && u.status === 'nc'; }],
  ['venc', 'Vencidos', vencido],
];
const filtroSit = k => (SITUACOES.find(x => x[0] === k) || SITUACOES[0])[2];
function filtrar(opts) {
  const o = Object.assign({q: S.q, area: S.area, grupo: S.grupo, st: S.st}, opts);
  const q = (o.q || '').replace(/\D/g, '');
  const f = filtroSit(o.st);
  return lesAtivos().filter(l => (!q || String(l.numero).startsWith(q)) && (!o.area || l.area === o.area) && (!o.grupo || (o.grupo === 'Sem grupo' ? !l.grupo : l.grupo === o.grupo)) && f(l));
}
function linha(l) {
  let s = stH(status(l.numero));
  const u = ultimaDoMes(l.numero);
  if (S.st === 'nc' && u) s = `<span class="st nc" title="Não conforme"><i>!</i><span class="tx">Não conforme</span></span>`;
  const pendFila = S.fila.some(f => f.tipo === 'insp' && f.dados.le === l.numero);
  let sub = esc(l.localizacao || 'Localização não informada') + (l.tipo ? ' · ' + esc(l.tipo) + ' ' + esc(fCarga(l)) : '');
  if (S.st === 'nc' && u && u.tipos && u.tipos.length) sub = `<span class="red">${esc(u.tipos.join(', '))}</span> · ` + sub;
  if (S.st === 'venc' || (vencido(l) && S.st !== '')) sub = `<span class="red">Validade ${fValidade(l.validade)}</span> · ` + sub;
  return `<button type="button" class="row" data-le="${l.numero}"><span class="le">${l.numero}</span><span><span class="t1">${esc(l.area || 'Área não informada')}${l.grupo ? ' · ' + esc(l.grupo) : ''}</span><span class="sub">${sub}</span></span><span class="r">${s}${pendFila ? '<span class="q">na fila</span>' : ''}</span></button>`;
}
function vLes() {
  const L = filtrar().sort((a, b) => a.numero - b.numero);
  // contagens de cada situação respeitam busca, área e grupo; as de grupo respeitam busca, área e situação
  const nSit = SITUACOES.map(([k]) => filtrar({st: k}).length);
  const gs = grupos(); if (lesAtivos().some(l => !l.grupo)) gs.push('Sem grupo');
  const nGr = gs.map(g => filtrar({grupo: g}).length);
  let h = `<div class="bar"><input class="in" id="q" inputmode="numeric" pattern="[0-9]*" placeholder="Nº do LE" value="${esc(S.q)}" aria-label="Buscar pelo número do LE">` +
    `<select class="in" id="fArea" aria-label="Área"><option value="">Todas as áreas</option>${areas().map(a => `<option${S.area === a ? ' selected' : ''}>${esc(a)}</option>`).join('')}</select></div>`;
  h += `<div class="filtros"><div class="seg" role="group" aria-label="Situação">${SITUACOES.map(([k, t], i) => `<button type="button" data-st="${k}" class="${S.st === k ? 'on' : ''}"${S.st === k ? ' aria-pressed="true"' : ''}>${t}<span class="n">${nSit[i]}</span></button>`).join('')}</div>` +
    `<div class="seg" role="group" aria-label="Grupo"><button type="button" data-grp="" class="${!S.grupo ? 'on' : ''}">Todos os grupos</button>${gs.map((g, i) => `<button type="button" data-grp="${esc(g)}" class="${S.grupo === g ? 'on' : ''}">${esc(g)}<span class="n">${nGr[i]}</span></button>`).join('')}</div></div>`;
  h += `<p class="count">${L.length} LE${L.length === 1 ? '' : 's'} · situação de ${nomeMes(indice().mes)}${S.st === 'venc' ? ' · validade contada por mês' : ''}</p>`;
  if (S.st === 'pe' && !S.area) {
    const by = {}; L.forEach(l => { const a = l.area || 'Área não informada'; by[a] = (by[a] || 0) + 1; });
    const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (top.length > 1) h += `<div class="chips atalho" style="margin-bottom:16px" aria-label="Atalho por área">${top.map(([a, n]) => `<button type="button" class="chip" data-parea="${esc(a)}">${esc(a)} · ${n}</button>`).join('')}</div>`;
  }
  if (!L.length) h += `<div class="empty">Nenhum LE com estes filtros.</div>`;
  h += `<div class="list">${L.slice(0, S.limite).map(linha).join('')}</div>`;
  if (L.length > S.limite) h += `<button class="ghost more" type="button" data-act="mais">Mostrar mais ${Math.min(PAGINA, L.length - S.limite)}</button>`;
  return h;
}

/* ------------------------------------------------------------------ ficha do LE e inspeção */
function textoReinc(n) {
  const r = S.reinc[String(n)];
  if (!r || !Object.keys(r).length) return 'Sem ocorrências nos últimos 12 meses';
  return Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)} <b>${v}x</b>`).join(' · ');
}
function abrirLe(n) {
  const l = S.les.get(n); if (!l) return;
  const s = status(n);
  const e = indice().porLe.get(n);
  let sit;
  if (e && e.ultima) sit = `${e.ultima.status === 'nc' ? 'Não conforme' : 'Conforme'} em ${fDataHora(e.ultima.feito_em)}${e.ultima.tipos && e.ultima.tipos.length ? ' · ' + esc(e.ultima.tipos.join(', ')) : ''}`;
  else if (e && e.ag) sit = `Aguardando inspeção desde ${fData(e.ag.feito_em)}${e.ag.motivo ? ' · ' + esc(e.ag.motivo) : ''}`;
  else sit = 'Pendente neste mês';
  const vm = mesValidade(l.validade), hoje = mesDe(Date.now());
  const venc = vm && vm < hoje, vence = vm === hoje;
  sheet(cab('Local de extintor', 'LE ' + l.numero) +
    `<dl class="kv"><dt>Área</dt><dd>${esc(l.area || 'Não informada')}${l.grupo ? ' · ' + esc(l.grupo) : ''}</dd>` +
    `<dt>Localização</dt><dd>${esc(l.localizacao || 'Não informada')}</dd>` +
    `<dt>Extintor</dt><dd>${l.tipo ? esc(l.tipo) + ' ' + esc(fCarga(l)) : 'Não informado'}${l.cii ? ' · CII ' + esc(l.cii) : ''}</dd>` +
    (l.placa || l.lep ? `<dt>Placa</dt><dd>${esc(l.placa || '—')}${l.lep ? ' · ' + esc(l.lep) : ''}</dd>` : '') +
    `<dt>Validade</dt><dd style="${venc ? 'color:var(--red);font-weight:600' : vence ? 'color:var(--warn);font-weight:600' : ''}">${fValidade(l.validade)}${venc ? ' · vencido' : vence ? ' · vence este mês' : ''}</dd>` +
    `<dt>Situação</dt><dd>${stH(s)}<br><span class="note">${sit}</span></dd></dl>` +
    `<div class="rec"><b>Reincidência (12 meses)</b><br>${textoReinc(n)}</div>` +
    `<div class="acts"><button class="sec" type="button" data-act="editarLe" data-n="${n}">Editar dados</button><button class="sec" type="button" data-act="historico" data-n="${n}">Histórico</button></div>` +
    `<h3 style="font-size:18px;margin-bottom:10px">Registrar inspeção</h3>` +
    `<div class="opts" role="radiogroup" aria-label="Resultado">${[['ok', 'Conforme'], ['nc', 'Não conforme'], ['ag', 'Aguardando inspeção']].map(([v, t]) => `<button type="button" class="opt" data-v="${v}" role="radio" aria-checked="false">${t}</button>`).join('')}</div>` +
    `<div id="det"></div><button class="pri" id="salvarInsp" type="button" disabled data-n="${n}">Salvar inspeção</button>` +
    `<p class="note">Data e hora gravadas no tablet no momento do registro. Responsável: ${esc(S.user.nome)}.</p>`);
  S.sel = null; S.foto = null;
}
function detalhe(v) {
  S.sel = v;
  document.querySelectorAll('.opt').forEach(b => { b.classList.toggle('on', b.dataset.v === v); b.setAttribute('aria-checked', b.dataset.v === v); });
  let h = '';
  if (v === 'nc') {
    h += `<span class="lb">Tipos de não conformidade (pode marcar mais de um)</span><div class="checks">${S.ncTipos.map(t => `<label class="ck"><input type="checkbox" value="${esc(t)}">${esc(t)}</label>`).join('')}</div>`;
    h += `<span class="lb">Foto (opcional; vai no resumo de e-mail e depois é apagada)</span><div class="photo"><label class="sec" style="margin:0;display:inline-flex;align-items:center;color:var(--ink)">Tirar ou escolher foto<input id="foto" type="file" accept="image/*" capture="environment" class="hide"></label><span id="fotoPrev"></span></div>`;
  }
  if (v === 'ag') h += `<span class="lb">Motivo</span><div class="checks">${S.motivos.map(t => `<label class="ck"><input type="radio" name="mot" value="${esc(t)}">${esc(t)}</label>`).join('')}</div>`;
  h += `<div class="fld"><label for="obs">Observação (opcional)</label><textarea class="in" id="obs" rows="2" maxlength="500"></textarea></div>`;
  $('det').innerHTML = h;
  $('salvarInsp').disabled = false;
}
async function reduzirFoto(file) {
  const img = await createImageBitmap(file);
  const max = 1280, k = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}
async function salvarInspecao(n, btn) {
  if (!S.sel) return;
  let tipos = [], motivo = null;
  if (S.sel === 'nc') { tipos = [...document.querySelectorAll('#det input[type=checkbox]:checked')].map(i => i.value); if (!tipos.length) { toast('Marque ao menos um tipo de não conformidade.'); return; } }
  if (S.sel === 'ag') { const r = document.querySelector('#det input[name=mot]:checked'); if (!r) { toast('Escolha o motivo.'); return; } motivo = r.value; }
  ocupado(btn, true, 'Salvando…');
  const insp = {id: uuid(), le: n, status: S.sel, tipos, motivo, obs: ($('obs').value || '').trim() || null, inspetor: S.user.email, feito_em: new Date().toISOString(), pendente: true};
  try {
    await DB.put('insp', insp);
    S.insp.set(insp.id, insp); invalidar();
    await enfileirar('insp', {id: insp.id, le: n, status: insp.status, tipos, motivo, obs: insp.obs, feito_em: insp.feito_em});
    if (S.foto && S.sel === 'nc') await enfileirar('foto', {id: insp.id, dados: S.foto});
  } catch (e) {
    ocupado(btn, false); toast('Não foi possível salvar no tablet: ' + e.message); return;
  }
  S.foto = null;
  fecharSheet(); render();
  toast(S.online ? 'Salvo no tablet. Enviando…' : 'Salvo no tablet. Será enviado quando o sinal voltar.');
  sincronizar();
}

/* Edição dos dados do LE (o número nunca muda) */
const TIPOS_EXT = ['CO²', 'BC', 'ABC', 'AP'];
function formLe(l) {
  l = l || {};
  const tipos = [...new Set([...TIPOS_EXT, ...lesAtivos().map(x => x.tipo).filter(Boolean)])];
  const vm = mesValidade(l.validade) || '';
  return `<div class="grid2"><div class="fld"><label for="eGrupo">Grupo</label><select class="in" id="eGrupo"><option value="">Sem grupo</option>${['G1', 'G2', 'G3', 'G4'].map(g => `<option${l.grupo === g ? ' selected' : ''}>${g}</option>`).join('')}</select></div>` +
    `<div class="fld"><label for="ePlaca">Placa</label><input class="in" id="ePlaca" value="${esc(l.placa || '')}"></div></div>` +
    `<div class="fld"><label for="eArea">Área</label><input class="in" id="eArea" list="dlAreas" value="${esc(l.area || '')}"><datalist id="dlAreas">${areas().map(a => `<option value="${esc(a)}">`).join('')}</datalist></div>` +
    `<div class="fld"><label for="eLoc">Localização</label><input class="in" id="eLoc" value="${esc(l.localizacao || '')}"></div>` +
    `<div class="grid2"><div class="fld"><label for="eTipo">Tipo</label><select class="in" id="eTipo"><option value="">Não informado</option>${tipos.map(t => `<option${l.tipo === t ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></div>` +
    `<div class="fld"><label for="eCii">CII</label><input class="in" id="eCii" value="${esc(l.cii || '')}"></div></div>` +
    `<div class="grid2"><div class="fld"><label for="eCarga">Carga</label><input class="in" id="eCarga" inputmode="decimal" value="${l.carga != null ? esc(String(l.carga).replace('.', ',')) : ''}"></div>` +
    `<div class="fld"><label for="eUnid">Unidade</label><select class="in" id="eUnid">${['KG', 'LT'].map(u => `<option${(l.unidade || 'KG') === u ? ' selected' : ''}>${u}</option>`).join('')}</select></div></div>` +
    `<div class="fld"><label for="eVal">Validade da carga (mês e ano)</label><input class="in" id="eVal" type="month" value="${vm}"></div>` +
    (l.numero && podeUsuarios() ? `<label class="ck" style="margin-bottom:16px"><input type="checkbox" id="eAtivo"${l.ativo !== false ? ' checked' : ''}>LE ativo (desmarque se o local deixou de existir)</label>` : '');
}
function lerFormLe() {
  const carga = $('eCarga').value.trim().replace(',', '.');
  if (carga && !/^\d+(\.\d+)?$/.test(carga)) { toast('Carga inválida. Use só números, ex.: 6 ou 2,5.'); return null; }
  return {
    grupo: $('eGrupo').value || '', placa: $('ePlaca').value.trim(), area: $('eArea').value.trim().replace(/\s+/g, ' ').toUpperCase(),
    localizacao: $('eLoc').value.trim().replace(/\s+/g, ' '), tipo: $('eTipo').value, cii: $('eCii').value.trim(),
    carga: carga ? Number(carga) : '', unidade: $('eUnid').value, validade: $('eVal').value ? ultimoDia($('eVal').value) : '',
  };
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
    `<button class="pri" type="button" data-act="salvarLe" data-n="${n}">Salvar alterações</button><p class="note">O número do LE nunca muda. Toda alteração fica registrada com seu nome, a data e o valor anterior.</p>`);
}
async function salvarLe(n, btn) {
  const l = S.les.get(n); const f = lerFormLe(); if (!f) return;
  const mud = {};
  for (const [k, v] of Object.entries(f)) {
    const atual = l[k] == null ? '' : String(l[k]);
    if (atual !== String(v)) mud[k] = v;
  }
  const at = lerAtivo();
  if (at !== undefined && at !== (l.ativo !== false)) {
    if (!at && !confirmarDesativar(n)) return;
    mud.ativo = at;
  }
  if (!Object.keys(mud).length) { fecharSheet(); return; }
  ocupado(btn, true, 'Salvando…');
  const novo = Object.assign({}, l);
  for (const [k, v] of Object.entries(mud)) novo[k] = v === '' ? null : v;
  S.les.set(n, novo); await DB.put('les', novo);
  await enfileirar('le', Object.assign({numero: n}, mud));
  fecharSheet(); render();
  if (novo.ativo !== false) abrirLe(n);
  toast((mud.ativo === false ? 'LE ' + n + ' desativado. ' : mud.ativo === true ? 'LE ' + n + ' reativado. ' : 'Alteração salva. ') + (S.online ? 'Enviando…' : 'Será enviada quando o sinal voltar.'));
  sincronizar();
}
function novoLe() {
  if (!S.online) { toast('Criar LE precisa de sinal, para garantir o número na sequência.'); return; }
  sheet(cab('Cadastro', 'Novo LE') + '<p class="note" style="margin-top:-6px">O número é gerado automaticamente: o maior LE existente + 1.</p>' + formLe({unidade: 'KG'}) +
    `<button class="pri" type="button" data-act="criarLe">Criar LE</button>`);
}
async function criarLe(btn) {
  const f = lerFormLe(); if (!f) return;
  if (!f.area || !f.localizacao) { toast('Preencha área e localização.'); return; }
  ocupado(btn, true, 'Criando…');
  try {
    const r = await rpc('criar_le', {p_token: S.token, p: f});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    S.les.set(r.le.numero, r.le); await DB.put('les', r.le);
    fecharSheet(); render(); abrirLe(r.le.numero);
    toast('LE ' + r.le.numero + ' criado.');
  } catch (e) {
    ocupado(btn, false);
    toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo quando a conexão voltar.' : msgErro(e.message));
  }
}
async function historico(n) {
  if (!S.online) { toast('O histórico completo precisa de sinal.'); return; }
  const d = sheet(cab('Histórico', 'LE ' + n) + '<p class="note">Carregando…</p>');
  try {
    const r = await rpc('historico_le', {p_token: S.token, p_numero: n});
    if (!d.isConnected) return;
    const nomeSt = {ok: 'Conforme', nc: 'Não conforme', ag: 'Aguardando inspeção'};
    d.firstChild.innerHTML = cab('Histórico', 'LE ' + n) +
      `<div class="rec"><b>Reincidência (12 meses)</b><br>${textoReinc(n)}</div>` +
      `<h3 style="font-size:18px;margin-bottom:6px">Inspeções</h3><ul class="tl">${(r.inspecoes || []).map(i => `<li><b>${nomeSt[i.status]}</b>${i.tipos && i.tipos.length ? ' · ' + esc(i.tipos.join(', ')) : ''}${i.motivo ? ' · ' + esc(i.motivo) : ''}${i.obs ? '<br>' + esc(i.obs) : ''}<small>${fDataHora(i.feito_em)} · ${esc(i.inspetor)}</small></li>`).join('') || '<li>Nenhuma inspeção registrada.</li>'}</ul>` +
      `<h3 style="font-size:18px;margin-bottom:6px">Alterações de cadastro</h3><ul class="tl">${(r.alteracoes || []).map(a => `<li><b>${esc(a.campo)}</b>: ${esc(a.antes ?? 'vazio')} → ${esc(a.depois ?? 'vazio')}<small>${fDataHora(a.em)} · ${esc(a.por)}</small></li>`).join('') || '<li>Nenhuma alteração registrada.</li>'}</ul>`;
  } catch (e) {
    if (d.isConnected) d.firstChild.innerHTML = cab('Histórico', 'LE ' + n) + `<p class="err">${e instanceof ErroRede ? 'Sem sinal.' : esc(msgErro(e.message))}</p>`;
  }
}

/* ------------------------------------------------------------------ fila (detalhes) */
function abrirFila() {
  const nomes = {insp: 'Inspeção', foto: 'Foto', le: 'Edição de LE'};
  const L = S.fila;
  sheet(cab('Sincronização', S.online ? 'Online' : 'Sem sinal') +
    `<p>${L.length ? `${L.length} registro${L.length > 1 ? 's' : ''} aguardando envio.` : 'Tudo enviado ao banco.'}</p>` +
    `<p class="note">Última atualização da base: ${S.ultimaSync ? fDataHora(S.ultimaSync) : 'ainda não'} · versão ${VERSAO}</p>` +
    (S.ultimoErro ? `<div class="warnbox">Último erro do servidor: ${esc(S.ultimoErro)}</div>` : '') +
    (L.length ? `<ul class="tl">${L.map(f => `<li><b>${nomes[f.tipo] || f.tipo}</b>${f.dados.le ? ' · LE ' + f.dados.le : f.dados.numero ? ' · LE ' + f.dados.numero : ''}${f.erro ? `<br><span style="color:var(--red)">${esc(f.erro === 'SESSAO_INVALIDA' ? 'Aguardando ' + f.email + ' entrar de novo neste tablet' : msgErro(f.erro))}</span>` : ''}<small>${fDataHora(f.criado)} · ${esc(f.email)}</small>${f.erro && isAdmin() ? `<button class="link" type="button" data-act="descartar" data-chave="${f.chave}">Descartar este registro</button>` : ''}</li>`).join('')}</ul>` : '') +
    `<button class="pri" type="button" data-act="syncAgora"${S.sincronizando ? ' disabled' : ''}>Sincronizar agora</button>`);
}

/* ------------------------------------------------------------------ painel */
function vPainel() {
  const L = lesAtivos(), ix = indice(), hoje = new Date(), mes = ix.mes;
  const tot = L.length;
  let insp = 0, nc = 0, ag = 0;
  const byT = {}, byA = {}, byG = {};
  for (const l of L) {
    const e = ix.porLe.get(l.numero);
    const g = l.grupo || 'Sem grupo';
    byG[g] = byG[g] || [0, 0]; byG[g][1]++;
    if (e && e.ultima) {
      insp++; byG[g][0]++;
      if (e.ultima.status === 'nc') { nc++; (e.ultima.tipos || []).forEach(t => { byT[t] = (byT[t] || 0) + 1; }); }
    } else {
      if (e && e.ag) ag++;
      const a = l.area || 'Área não informada'; byA[a] = (byA[a] || 0) + 1;
    }
  }
  const pe = tot - insp;
  const venc = L.filter(l => mesValidade(l.validade) && mesValidade(l.validade) < mes).length;
  const venceMes = L.filter(l => mesValidade(l.validade) === mes).length;
  const pct = tot ? Math.round(insp / tot * 100) : 0;
  const [yy, mm] = mes.split('-').map(Number);
  const diasMes = new Date(yy, mm, 0).getDate(), restam = diasMes - hoje.getDate();
  const hb = (e, max, r) => e.map(([k, n]) => `<div class="hb${r ? ' r' : ''}"><span title="${esc(k)}">${esc(k)}</span><span class="tr"><i style="width:${max ? n / max * 100 : 0}%"></i></span><b>${n}</b></div>`).join('') || '<p class="note">Nada a mostrar.</p>';
  const tE = Object.entries(byT).sort((a, b) => b[1] - a[1]);
  const aE = Object.entries(byA).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const gE = Object.entries(byG).sort();
  // mapa de calor do mês
  const dM = Math.max(1, ...ix.dias);
  const prim = new Date(yy, mm - 1, 1).getDay();
  let hm = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map(d => `<div class="wd">${d}</div>`).join('') + '<div></div>'.repeat(prim);
  for (let d = 1; d <= diasMes; d++) {
    if (d > hoje.getDate()) { hm += `<div class="fut">${d}</div>`; continue; }
    const k = ix.dias[d] / dM;
    hm += `<div style="background:color-mix(in srgb,var(--red) ${ix.dias[d] ? Math.round(10 + k * 80) : 0}%,var(--pan));color:${k > .55 ? '#fff' : 'var(--ink)'}" title="${ix.dias[d]} registros em ${d}/${mm}">${d}</div>`;
  }
  // vencimentos: vencidos + próximos 6 meses
  const proj = [['Já vencidos', venc]];
  for (let k = 0; k < 6; k++) {
    const m = new Date(yy, mm - 1 + k, 1), ym = mesDe(m);
    proj.push([m.toLocaleDateString('pt-BR', {month: 'short', year: '2-digit'}).replace('.', ''), L.filter(l => mesValidade(l.validade) === ym).length]);
  }
  const pM = Math.max(1, ...proj.map(p => p[1]));
  // maior reincidência
  const reinc = Object.entries(S.reinc).map(([le, c]) => [le, Object.values(c).reduce((a, b) => a + b, 0), c]).filter(r => S.les.has(+r[0])).sort((a, b) => b[1] - a[1]).slice(0, 8);
  return `<p class="lead">${pct}% dos LEs inspecionados em ${nomeMes(mes)}. ${pe ? `Faltam <b>${pe}</b>${restam > 0 ? ` a ${restam} dia${restam > 1 ? 's' : ''} do fim do mês` : ' no último dia do mês'}.` : 'Todos inspecionados.'}</p>` +
    `<div class="kpis"><div class="kpi"><b>${tot}</b><span>LEs cadastrados</span></div><div class="kpi"><b>${insp}</b><span>Inspecionados no mês</span></div><div class="kpi red"><b>${nc}</b><span>Não conformes</span></div><div class="kpi"><b>${ag}</b><span>Aguardando inspeção</span></div><div class="kpi"><b>${pe - ag}</b><span>Sem registro no mês</span></div><div class="kpi red"><b>${venc}</b><span>Extintores vencidos</span></div><div class="kpi"><b>${venceMes}</b><span>Vencem este mês</span></div></div>` +
    `<div class="cards">` +
    `<div class="card"><h3>Andamento por grupo</h3>${gE.map(([g, [f, t]]) => `<div class="hb"><span>${esc(g)}</span><span class="tr"><i style="width:${t ? f / t * 100 : 0}%"></i></span><b>${t ? Math.round(f / t * 100) : 0}%</b></div>`).join('')}<p class="note">${gE.map(([g, [f, t]]) => `${esc(g)}: ${f} de ${t}`).join(' · ')}</p></div>` +
    `<div class="card"><h3>Não conformidade por tipo</h3>${hb(tE, Math.max(1, ...tE.map(e => e[1])), 1)}</div>` +
    `<div class="card"><h3>Registros por dia em ${nomeMes(mes).split(' ')[0]}</h3><div class="heat">${hm}</div><p class="note">Quanto mais escuro, mais registros no dia. Dias claros mostram onde o ritmo caiu.</p></div>` +
    `<div class="card"><h3>Vencimentos</h3>${hb(proj, pM)}<p class="note">Validade contada por mês: vence no fim do mês informado.</p></div>` +
    `<div class="card"><h3>Áreas com mais pendentes</h3>${hb(aE, Math.max(1, ...aE.map(e => e[1])))}</div>` +
    `<div class="card"><h3>Maior reincidência (12 meses)</h3>${reinc.length ? reinc.map(([le, t, c]) => { const it = Object.entries(c).sort((a, b) => b[1] - a[1]); const tx = it.slice(0, 2).map(([k, v]) => `${esc(k)} ${v}x`).join(' · ') + (it.length > 2 ? ` · +${it.length - 2}` : ''); return `<button type="button" class="rc" data-le="${le}" title="${esc(it.map(([k, v]) => k + ' ' + v + 'x').join(' · '))}"><span class="le">${le}</span><span class="sub">${tx}</span><b>${t}</b></button>`; }).join('') + '<p class="note">Total de ocorrências por LE. Toque para abrir a ficha.</p>' : '<p class="note">Será calculada na próxima sincronização.</p>'}</div>` +
    `</div>`;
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
function situacaoRem(r) {
  if (r.cancelada) return ['pe', 'Cancelada'];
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
    if (/SESSAO_INVALIDA/.test(e.message) && S.user) { S.remCarregando = false; toast(ERROS.SESSAO_INVALIDA); sair(); return; }
  } finally { S.remCarregando = false; }
  if (S.user && (S.view === 'remessas' || S.view === 'admin')) render();
}
function guardarRemessa(r) {
  const L = S.rem.remessas, i = L.findIndex(x => x.id === r.id);
  if (i >= 0) L[i] = r; else L.unshift(r);
  kv.set('remessas', S.rem).catch(() => {});
}
function vRemessas() {
  const D = S.rem;
  if (!D) return `<div class="empty">${S.remErro ? esc(S.remErro) + (S.remErro === 'Sem sinal.' ? ' As remessas aparecem quando a conexão voltar.' : '') : 'Carregando remessas…'}</div>`;
  const L = D.remessas || [];
  const f = (REM_FILTROS.find(x => x[0] === S.remFiltro) || REM_FILTROS[0])[2];
  const vis = L.filter(f);
  let h = `<div class="filtros"><div class="seg" role="group" aria-label="Situação da remessa">${REM_FILTROS.map(([k, t, fn]) => `<button type="button" data-rf="${k}" class="${S.remFiltro === k ? 'on' : ''}"${S.remFiltro === k ? ' aria-pressed="true"' : ''}>${t}<span class="n">${L.filter(fn).length}</span></button>`).join('')}</div></div>`;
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
  return `<button type="button" class="row" data-rem="${esc(r.id)}"><span class="le">${r.numero}</span><span><span class="t1">${fDia(r.data)} · ${t.qtd} un · ${fNum(t.peso)} kg</span><span class="sub">${esc(resumo)}${r.nf_aperam ? ' · NF ' + esc(r.nf_aperam) : ''}</span></span><span class="r"><span class="st ${k}" title="${tx}"><i>${k === 'ok' ? CK : ''}</i><span class="tx">${tx}</span></span>${aviso}</span></button>`;
}
function tabelaItens(itens) {
  const t = totRem(itens);
  return `<div class="tbw"><table class="tb"><thead><tr><th>Item</th><th>Descrição</th><th class="n">Qtd</th><th class="n">Peso</th><th class="n">Valor</th></tr></thead><tbody>` +
    itens.map(i => `<tr><td>${esc(i.item ?? '—')}</td><td>${esc(nomeItem(i))}</td><td class="n">${i.qtd}</td><td class="n">${fNum(i.qtd * (+i.peso_unit || 0))} kg</td><td class="n">${fMoeda(i.qtd * (+i.valor_unit || 0))}</td></tr>`).join('') +
    `</tbody><tfoot><tr><td></td><td>Total</td><td class="n">${t.qtd}</td><td class="n">${fNum(t.peso)} kg</td><td class="n">${fMoeda(t.valor)}</td></tr></tfoot></table></div>`;
}
const CAMPOS_REM = [['nf_aperam', 'NF Aperam'], ['nf_retorno', 'NF de retorno'], ['lote', 'Lote'], ['certificado', 'Certificado'], ['protocolo_baixa', 'Protocolo de baixa'], ['medicao', 'Medição'], ['cc', 'Centro de custo']];
function abrirRemessa(id) {
  const r = remPorId(id); if (!r) return;
  const [k, tx] = situacaoRem(r);
  const pedidos = [...new Set(r.itens.map(i => i.pedido).filter(Boolean))];
  const em = emailRem(r);
  const podeCancelar = podeUsuarios();
  const podeReenviar = !r.cancelada && r.email_para && r.email_para.length && r.status_email !== 'PENDENTE';
  sheet(cab('Remessa para recarga', 'Nº ' + r.numero) +
    `<dl class="kv"><dt>Data</dt><dd>${fDia(r.data)}</dd>` +
    `<dt>Conferido por</dt><dd>${esc(r.conferido_nome || r.conferido_por || 'Não informado')}</dd>` +
    `<dt>Situação</dt><dd><span class="st ${k}"><i>${k === 'ok' ? CK : ''}</i><span class="tx">${tx}</span></span></dd>` +
    (em ? `<dt>E-mail</dt><dd${r.status_email === 'ERRO' ? ' class="red"' : ''}>${esc(em)}${r.email_para && r.email_para.length ? `<br><span class="note">${esc(r.email_para.join(', '))}</span>` : ''}${r.status_email === 'ERRO' && r.email_erro ? `<br><span class="note">${esc(r.email_erro)}</span>` : ''}</dd>` : '') +
    (pedidos.length ? `<dt>Pedido</dt><dd>${esc(pedidos.join(', '))}</dd>` : '') +
    (r.qtd_baixa || r.qtd_alta ? `<dt>Extintores</dt><dd>${r.qtd_baixa} de baixa · ${r.qtd_alta} de alta</dd>` : '') + `</dl>` +
    tabelaItens(r.itens) +
    `<h3 class="sh3">Acompanhamento</h3><div class="grid2">` +
    CAMPOS_REM.map(([c, t]) => `<div class="fld"><label for="rf_${c}">${t}</label><input class="in" id="rf_${c}" maxlength="120" value="${esc(r[c] || '')}"${r.cancelada ? ' disabled' : ''}></div>`).join('') + `</div>` +
    `<div class="fld"><label for="rf_obs">Observação</label><textarea class="in" id="rf_obs" rows="2" maxlength="500"${r.cancelada ? ' disabled' : ''}>${esc(r.obs || '')}</textarea></div>` +
    (r.cancelada ? '' : `<button class="pri" type="button" data-act="salvarRem" data-id="${esc(r.id)}">Salvar acompanhamento</button>`) +
    (podeReenviar || podeCancelar ? `<div class="acts" style="margin-top:12px">${podeReenviar ? `<button class="sec" type="button" data-act="reenviarRem" data-id="${esc(r.id)}">Reenviar e-mail</button>` : ''}${podeCancelar ? `<button class="sec" type="button" data-act="cancelarRem" data-id="${esc(r.id)}">${r.cancelada ? 'Desfazer cancelamento' : 'Cancelar remessa'}</button>` : ''}</div>` : '') +
    `<p class="note">${r.atualizado_por ? 'Última alteração: ' + esc(r.atualizado_por) + ' · ' + fDataHora(r.atualizado_em) + '. ' : ''}Os códigos, pesos e valores ficam guardados como estavam no dia da remessa.</p>`);
}
async function atualizarRem(id, p, btn, msg) {
  if (!navigator.onLine) { toast('Precisa de sinal para salvar a remessa.'); return; }
  ocupado(btn, true, 'Salvando…');
  try {
    const r = await rpc('atualizar_remessa', {p_token: S.token, p_id: id, p});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    guardarRemessa(r.remessa); render(); abrirRemessa(id); toast(msg);
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal. Tente de novo.' : msgErro(e.message)); }
}
function salvarRem(id, btn) {
  const r = remPorId(id); if (!r) return;
  const p = {};
  for (const [c] of CAMPOS_REM.concat([['obs']])) {
    const v = $('rf_' + c).value.trim();
    if (v !== (r[c] || '')) p[c] = v;
  }
  if (!Object.keys(p).length) { toast('Nada foi alterado.'); return; }
  return atualizarRem(id, p, btn, 'Acompanhamento salvo.');
}
function cancelarRem(id, btn) {
  const r = remPorId(id); if (!r) return;
  if (!r.cancelada && S.confCancelar !== id) { S.confCancelar = id; toast('Toque de novo em Cancelar remessa para confirmar.', 4000); return; }
  S.confCancelar = null;
  return atualizarRem(id, {cancelada: !r.cancelada}, btn, r.cancelada ? 'Cancelamento desfeito.' : 'Remessa ' + r.numero + ' cancelada.');
}

/* Nova remessa */
async function novaRemessa() {
  if (!navigator.onLine) { toast('Criar remessa precisa de sinal, para garantir o número na sequência.'); return; }
  if (!S.rem) { toast('Aguarde carregar as remessas.'); return; }
  const ultimos = (await kv.get('remEmails').catch(() => null)) || [];
  const disp = S.rem.emails || [];
  let sel = ultimos.filter(e => disp.includes(e));
  if (!sel.length) sel = disp.slice();
  const cats = [...new Set(precosAtivos().map(p => p.cat))].sort((a, b) => { const i = c => { const n = CATS.findIndex(x => x[0] === c); return n < 0 ? 99 : n; }; return i(a) - i(b); });
  S.nr = {id: uuid(), cat: cats[0] || null, qtd: {}, emails: new Set(sel)};
  sheet(cab('Nova remessa', 'Remessa para recarga') +
    `<p class="note" style="margin-top:-6px">CO2, cilindros e mangueiras vão sempre em remessa separada. Pó químico e água podem ir juntos.</p>` +
    `<div class="seg" role="radiogroup" aria-label="Tipo da remessa" id="nrCats" style="margin-bottom:16px">${cats.map(c => `<button type="button" role="radio" data-cat="${esc(c)}">${esc(nomeCat(c))}</button>`).join('')}</div>` +
    `<div id="nrItens"></div>` +
    `<div class="grid2"><div class="fld"><label for="nrData">Data da remessa</label><input class="in" id="nrData" type="date" value="${hojeIso()}"></div></div>` +
    `<div class="fld"><label for="nrObs">Observação (opcional)</label><textarea class="in" id="nrObs" rows="2" maxlength="500"></textarea></div>` +
    `<span class="lb">Enviar e-mail para</span><div class="chips" id="nrEmails"></div>` +
    `<form class="add" data-form="emailRem" onsubmit="return false" style="margin-bottom:20px"><input class="in" type="email" autocapitalize="off" placeholder="Cadastrar outro e-mail" aria-label="Cadastrar outro e-mail para remessa"><button type="submit">Adicionar</button></form>` +
    `<div class="totbar" id="nrTot" aria-live="polite"></div>` +
    `<button class="pri" type="button" data-act="criarRem" id="nrCriar" disabled>Criar remessa e enviar e-mail</button>` +
    `<p class="note">O e-mail sai pela conta da Segurança Patrimonial em até 5 minutos, com código do item, peso e valor de cada linha para a nota fiscal.</p>`);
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
  $('nrEmails').innerHTML = L.length ? L.map(e => `<button type="button" class="chip${n.emails.has(e) ? ' on' : ''}" data-act="togEmailRem" data-email="${esc(e)}" aria-pressed="${n.emails.has(e)}">${esc(e)}</button>`).join('') : '<span class="note">Nenhum e-mail cadastrado. Cadastre abaixo.</span>';
  nrTotais();
}
async function adicionarEmailRem(inp) {
  const v = inp.value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) { toast('E-mail inválido.'); return; }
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
    S.rem.precos.map((p, k) => `<div class="it"><div>${esc(nomeItem(p))}${p.ativo ? '' : ' <span class="tag">inativo</span>'}<small>Item ${esc(p.item ?? '—')} · ${fMoeda(p.valor)} · vazio ${fNum(p.peso_vazio)} kg${p.pedido ? ' · pedido ' + esc(p.pedido) : ''}</small></div><div class="r"><button class="ib" type="button" data-act="editarPreco" data-pk="${k}" aria-label="Editar ${esc(nomeItem(p))}">✎</button></div></div>`).join('') +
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
    `<p class="note">As remessas já criadas guardam o código, o valor e o peso da época.</p>`);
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
function vAdmin() {
  if (!S.online) return '<div class="empty">A administração precisa de sinal.</div>';
  const us = S.usuarios || [];
  let h = '<div class="adm">';
  h += `<section><h3>Usuários</h3><p>${isAdmin() ? 'Admin cadastra qualquer perfil.' : 'Líder cadastra Líderes e Operacionais.'} Novo usuário entra com PIN provisório e cria o seu no primeiro acesso.</p>` +
    us.map(u => `<div class="it"><div>${esc(u.nome)}${u.ativo ? '' : ' <span class="tag">desativado</span>'}<small>${esc(u.email)} · ${esc(u.perfil)}${u.grupo ? ' · ' + esc(u.grupo) : ''}</small></div><div class="r"><button class="ib" type="button" data-act="editarUsuario" data-email="${esc(u.email)}" aria-label="Editar ${esc(u.nome)}">✎</button></div></div>`).join('') +
    `<button class="sec" type="button" data-act="novoUsuario" style="margin-top:12px">Novo usuário</button></section>`;
  const inativos = [...S.les.values()].filter(l => l.ativo === false).sort((a, b) => a.numero - b.numero);
  if (inativos.length) h += `<section><h3>LEs desativados</h3><p>Não aparecem nas listas nem contam no painel. Reative se foi engano.</p>` +
    inativos.map(l => `<div class="it"><div>LE ${l.numero}<small>${esc(l.area || '')} · ${esc(l.localizacao || '')}</small></div><div class="r"><button class="tog" type="button" data-act="reativar" data-n="${l.numero}">Reativar</button></div></div>`).join('') + '</section>';
  if (isAdmin()) {
    h += listaEditavel('nc_tipos', 'Tipos de não conformidade', 'Aparecem na inspeção, na ordem desta lista.', S.ncTipos);
    h += listaEditavel('motivos', 'Motivos de aguardando inspeção', 'Usados quando não é possível inspecionar o LE.', S.motivos);
    const ds = S.destinatarios || [];
    h += `<section><h3>Destinatários de e-mail</h3><p>Diário: resumo das 23h. Mensal: apuração do dia 1º. Remessa: aparece para escolha na nova remessa.</p>` +
      ds.map((d, i) => `<div class="it dest"><div>${esc(d.email)}</div><div class="r">${[['diario', 'Diário'], ['mensal', 'Mensal'], ['remessa', 'Remessa']].map(([c, t]) => `<button class="tog${d[c] ? ' on' : ''}" type="button" data-act="togDest" data-i="${i}" data-campo="${c}" aria-pressed="${!!d[c]}">${t}</button>`).join('')}<button class="ib" type="button" data-act="delDest" data-i="${i}" aria-label="Remover">×</button></div></div>`).join('') +
      `<form class="add" data-form="dest" onsubmit="return false"><input class="in" id="novoDest" type="email" placeholder="email@aperam.com" aria-label="Novo destinatário"><button type="submit">Adicionar</button></form></section>`;
    h += secaoPrecos();
  }
  return h + '</div>';
}
function listaEditavel(chave, titulo, desc, itens) {
  return `<section><h3>${titulo}</h3><p>${desc}</p>` +
    itens.map((t, i) => `<div class="it"><div>${esc(t)}</div><div class="r"><button class="ib" type="button" data-act="subirItem" data-lista="${chave}" data-i="${i}" aria-label="Subir"${i ? '' : ' disabled'}>↑</button><button class="ib" type="button" data-act="delItem" data-lista="${chave}" data-i="${i}" aria-label="Remover">×</button></div></div>`).join('') +
    `<form class="add" data-form="${chave}" onsubmit="return false"><input class="in" placeholder="Novo item" aria-label="Novo item em ${titulo}"><button type="submit">Adicionar</button></form></section>`;
}
async function salvarLista(chave, itens) {
  try {
    const r = await rpc('salvar_lista', {p_token: S.token, p_lista: chave, p_itens: itens});
    if (!r.ok) { toast(r.erro); return false; }
    if (chave === 'nc_tipos') S.ncTipos = itens; else if (chave === 'motivos') S.motivos = itens; else { S.destinatarios = itens; S.remEm = 0; }
    await kv.set('listas', {ncTipos: S.ncTipos, motivos: S.motivos});
    render(); toast('Lista salva.');
    return true;
  } catch (e) { toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); return false; }
}
function formUsuario(u) {
  const novo = !u; u = u || {perfil: 'Operacional', ativo: true};
  const perfis = isAdmin() ? ['Admin', 'Líder', 'Operacional'] : ['Líder', 'Operacional'];
  sheet(cab(novo ? 'Cadastro' : 'Editar usuário', novo ? 'Novo usuário' : u.nome) +
    `<div class="fld"><label for="uNome">Nome</label><input class="in" id="uNome" value="${esc(u.nome || '')}"></div>` +
    `<div class="fld"><label for="uEmail">E-mail</label><input class="in" id="uEmail" type="email" autocapitalize="off" value="${esc(u.email || '')}"${novo ? '' : ' disabled'}></div>` +
    `<div class="grid2"><div class="fld"><label for="uPerfil">Perfil</label><select class="in" id="uPerfil">${perfis.map(p => `<option${u.perfil === p ? ' selected' : ''}>${p}</option>`).join('')}</select></div>` +
    `<div class="fld"><label for="uGrupo">Grupo</label><select class="in" id="uGrupo"><option value="">Sem grupo</option>${['G1', 'G2', 'G3', 'G4'].map(g => `<option${u.grupo === g ? ' selected' : ''}>${g}</option>`).join('')}</select></div></div>` +
    `<div class="fld"><label for="uPin">${novo ? 'PIN provisório (4 números)' : 'Redefinir PIN (deixe vazio para manter)'}</label><input class="in" id="uPin" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off"></div>` +
    (novo ? '' : `<label class="ck" style="margin-bottom:16px"><input type="checkbox" id="uAtivo"${u.ativo ? ' checked' : ''}>Usuário ativo</label>`) +
    `<button class="pri" type="button" data-act="salvarUsuario" data-novo="${novo ? 1 : 0}">${novo ? 'Cadastrar' : 'Salvar'}</button>`);
}
async function salvarUsuario(novo, btn) {
  const p = {nome: $('uNome').value.trim(), email: $('uEmail').value.trim().toLowerCase(), perfil: $('uPerfil').value, grupo: $('uGrupo').value, pin: $('uPin').value.trim()};
  if (!novo) p.ativo = $('uAtivo').checked;
  if (!p.nome) { toast('Preencha o nome.'); return; }
  if (novo && !/^\d{4}$/.test(p.pin)) { toast('O PIN provisório precisa ter 4 números.'); return; }
  if (!novo && p.pin && !/^\d{4}$/.test(p.pin)) { toast('O PIN precisa ter 4 números.'); return; }
  ocupado(btn, true, 'Salvando…');
  try {
    const r = await rpc('salvar_usuario', {p_token: S.token, p});
    if (!r.ok) { ocupado(btn, false); toast(r.erro); return; }
    const d = await rpc('dados', {p_token: S.token, p_desde: new Date().toISOString()});
    if (d.usuarios) S.usuarios = d.usuarios;
    fecharSheet(); render();
    toast(novo ? 'Usuário cadastrado. Informe a ele o PIN provisório.' : 'Usuário atualizado.');
  } catch (e) { ocupado(btn, false); toast(e instanceof ErroRede ? 'Sem sinal.' : msgErro(e.message)); }
}

/* ------------------------------------------------------------------ consulta pública */
async function consultar() {
  const n = parseInt($('cLe').value.replace(/\D/g, ''), 10);
  const box = $('cRes');
  if (!n) { box.innerHTML = '<p class="err">Digite o número do LE.</p>'; return; }
  box.innerHTML = '<p class="note">Consultando…</p>';
  try {
    const r = await rpc('consulta_le', {p_numero: n}, 15000);
    if (!r.existe) { box.innerHTML = `<p class="big pe">LE ${n} não encontrado</p><p class="note">Confira o número na placa do local.</p>`; return; }
    box.innerHTML = `<p class="big ${r.inspecionado ? 'ok' : 'pe'}">LE ${r.numero} · ${r.inspecionado ? 'Inspecionado neste mês' : 'Ainda não inspecionado neste mês'}</p>` +
      `<p>${esc(r.area || '')}${r.localizacao ? ' · ' + esc(r.localizacao) : ''}</p>` +
      `<p class="note">${r.inspecionado ? 'Inspecionado em ' + fData(r.data) + '.' : r.ultima ? 'Última inspeção em ' + fData(r.ultima) + '.' : 'Sem inspeção registrada.'}</p>`;
  } catch (e) {
    box.innerHTML = `<p class="err">${e instanceof ErroRede ? 'Sem conexão com a internet. Tente de novo.' : esc(msgErro(e.message))}</p>`;
  }
}
function abrirConsulta(n) {
  mostrar('consulta');
  $('cRes').innerHTML = '';
  if (n) { $('cLe').value = n; consultar(); } else $('cLe').focus();
}

/* ------------------------------------------------------------------ eventos */
document.addEventListener('click', async e => {
  S.ultimoToque = Date.now();
  const t = e.target.closest('button, [data-le]');
  if (!t) return;
  const d = t.dataset;
  if (d.k) return tecla(d.k);
  if (d.recent) { $('loginEmail').value = d.recent; S.loginEmail = d.recent; S.pin = ''; pontos(); document.querySelectorAll('[data-recent]').forEach(b => b.classList.toggle('on', b === t)); $('lgErr').textContent = ''; return; }
  if (d.nav) { S.view = d.nav; S.limite = PAGINA; render(); window.scrollTo(0, 0); if (d.nav === 'remessas' || (d.nav === 'admin' && isAdmin())) carregarRemessas(); return; }
  if (d.rf !== undefined && t.closest('.seg')) { S.remFiltro = d.rf; S.limite = PAGINA; render(); return; }
  if (d.cat !== undefined && t.closest('#nrCats')) return nrCategoria(d.cat);
  if (d.rem && !d.act) return abrirRemessa(d.rem);
  if (d.st !== undefined && t.closest('.seg')) { S.st = d.st; S.limite = PAGINA; render(); return; }
  if (d.grp !== undefined && t.closest('.seg')) { S.grupo = d.grp; S.limite = PAGINA; render(); return; }
  if (d.parea !== undefined) { S.area = d.parea; S.limite = PAGINA; render(); return; }
  if (d.le && !d.act) { fecharSheet(); return abrirLe(+d.le); }
  if (t.classList.contains('opt')) return detalhe(d.v);
  if (t.id === 'salvarInsp') return salvarInspecao(+d.n, t);
  switch (d.act) {
    case 'fechar': return fecharSheet();
    case 'logout': return sair();
    case 'mais': S.limite += PAGINA; return render();
    case 'fila': return abrirFila();
    case 'syncAgora': fecharSheet(); toast('Sincronizando…'); await sincronizar(); return toast(S.online ? (S.fila.length ? 'Alguns registros não foram aceitos. Veja a fila.' : 'Tudo sincronizado.') : 'Sem sinal.');
    case 'descartar': { const k = d.chave; await DB.del('fila', k); S.fila = S.fila.filter(f => f.chave !== k); pillSync(); return abrirFila(); }
    case 'editarLe': return editarLe(+d.n);
    case 'salvarLe': return salvarLe(+d.n, t);
    case 'historico': return historico(+d.n);
    case 'reativar': { const n = +d.n, l = Object.assign({}, S.les.get(n), {ativo: true}); S.les.set(n, l); await DB.put('les', l); await enfileirar('le', {numero: n, ativo: true}); invalidar(); render(); toast('LE ' + n + ' reativado.'); return sincronizar(); }
    case 'novoLe': return novoLe();
    case 'criarLe': return criarLe(t);
    case 'novoUsuario': return formUsuario(null);
    case 'editarUsuario': return formUsuario((S.usuarios || []).find(u => u.email === d.email));
    case 'salvarUsuario': return salvarUsuario(d.novo === '1', t);
    case 'subirItem': { const L = (d.lista === 'nc_tipos' ? S.ncTipos : S.motivos).slice(); const i = +d.i; [L[i - 1], L[i]] = [L[i], L[i - 1]]; return salvarLista(d.lista, L); }
    case 'delItem': { const L = (d.lista === 'nc_tipos' ? S.ncTipos : S.motivos).slice(); if (L.length <= 1) return toast('A lista precisa ter ao menos um item.'); L.splice(+d.i, 1); return salvarLista(d.lista, L); }
    case 'togDest': { const L = S.destinatarios.map(x => Object.assign({}, x)); L[+d.i][d.campo] = !L[+d.i][d.campo]; return salvarLista('destinatarios', L); }
    case 'delDest': { const L = S.destinatarios.slice(); L.splice(+d.i, 1); return salvarLista('destinatarios', L); }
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
    case 'consulta': return abrirConsulta();
    case 'voltarLogin': return S.user ? (mostrar('app'), render()) : telaLogin(S.loginEmail);
    case 'consultar': return consultar();
    case 'atualizarApp': if (S.swEspera) S.swEspera.postMessage('ativar'); return;
  }
});
document.addEventListener('submit', async e => {
  const f = e.target;
  if (f.id === 'cForm') return consultar();
  const k = f.dataset.form; if (!k) return;
  const inp = f.querySelector('input'); const v = inp.value.trim();
  if (!v) return;
  if (k === 'emailRem') return adicionarEmailRem(inp);
  if (k === 'dest') {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return toast('E-mail inválido.');
    const L = (S.destinatarios || []).concat([{email: v.toLowerCase(), diario: true, mensal: true, remessa: false}]);
    if (await salvarLista('destinatarios', L)) inp.value = '';
    return;
  }
  const L = (k === 'nc_tipos' ? S.ncTipos : S.motivos).concat([v]);
  if (await salvarLista(k, L)) inp.value = '';
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'q') { S.q = t.value; S.limite = PAGINA; const pos = t.selectionStart; render(); const n = $('q'); n.focus(); try { n.setSelectionRange(pos, pos); } catch (_) {} }
  if (t.dataset && t.dataset.qk !== undefined) { const v = t.value.replace(/\D/g, ''); if (v !== t.value) t.value = v; return nrQtd(t.dataset.qk, v); }
  if (t.id === 'loginEmail') { S.loginEmail = t.value.trim().toLowerCase(); document.querySelectorAll('[data-recent]').forEach(b => b.classList.toggle('on', b.dataset.recent === S.loginEmail)); }
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.id === 'fArea') { S.area = t.value; S.limite = PAGINA; render(); }
  if (t.id === 'foto' && t.files && t.files[0]) {
    try { S.foto = await reduzirFoto(t.files[0]); $('fotoPrev').innerHTML = `<img src="${S.foto}" alt="Foto anexada">`; }
    catch (_) { toast('Não foi possível ler a foto.'); }
  }
});
document.addEventListener('keydown', e => {
  S.ultimoToque = Date.now();
  if (e.key === 'Escape' && sheetAberto()) fecharSheet();
  if (!$('login').classList.contains('hide') && document.activeElement !== $('loginEmail')) {
    if (/^\d$/.test(e.key)) tecla(e.key);
    else if (e.key === 'Backspace') tecla('⌫');
  }
});
document.addEventListener('pointerdown', () => { S.ultimoToque = Date.now(); }, {passive: true});
window.addEventListener('online', () => { S.online = true; pillSync(); sincronizar(); });
window.addEventListener('offline', () => { S.online = false; pillSync(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { verificarInatividade(); if (S.user) sincronizar(); } });

/* ------------------------------------------------------------------ atualização do app (service worker) */
function registrarSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then(reg => {
    const avisar = w => { S.swEspera = w; $('upd').classList.remove('hide'); };
    if (reg.waiting && navigator.serviceWorker.controller) avisar(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) avisar(w); });
    });
    setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
  }).catch(() => {});
  let recarregou = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!recarregou) { recarregou = true; location.reload(); } });
}

/* ------------------------------------------------------------------ início */
async function iniciar() {
  const splashMin = new Promise(r => setTimeout(r, 1500));
  const pularSplash = () => { const s = $('splash'); s.classList.add('out'); setTimeout(() => s.remove(), 450); };
  $('skip').addEventListener('click', pularSplash);
  montarTeclado();
  registrarSW();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const params = new URLSearchParams(location.search);
  if (!temConfig()) { await splashMin; pularSplash(); mostrar('setup'); return; }
  try {
    await DB.abrir();
    const [les, insp, fila, listas, reinc, ultima] = await Promise.all([DB.all('les'), DB.all('insp'), DB.all('fila'), kv.get('listas'), kv.get('reinc'), kv.get('ultimaSync')]);
    les.forEach(l => S.les.set(l.numero, l));
    insp.forEach(i => S.insp.set(i.id, i));
    S.fila = fila.sort((a, b) => a.criado.localeCompare(b.criado));
    if (listas) { S.ncTipos = listas.ncTipos || []; S.motivos = listas.motivos || []; }
    S.reinc = reinc || {};
    S.ultimaSync = ultima || null;
  } catch (e) {
    toast('Este navegador bloqueou o armazenamento local. Use o Chrome atualizado.', 8000);
  }
  await splashMin;
  pularSplash();
  if (location.hash === '#consulta' || params.get('le')) { abrirConsulta(params.get('le')); return; }
  const r = await recentes().catch(() => []);
  await telaLogin(r[0] ? r[0].email : '');
  setInterval(() => {
    verificarInatividade();
    if (S.idx && S.idx.mes !== mesDe(Date.now())) { invalidar(); if (S.user && !sheetAberto()) render(); } // virada do mês
    if (S.user && navigator.onLine) sincronizar();
    if (S.user && S.view === 'remessas' && navigator.onLine && S.rem && S.rem.remessas.some(r => r.status_email === 'PENDENTE' && !r.cancelada)) carregarRemessas(true);
  }, SYNC_MS);
}
iniciar();
})();
