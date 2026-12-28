// Desenhos do extintor (1.26: um de baixa e um de alta pressão) e do hidrante (1.24). Tocar na parte com problema, no desenho ou no nome ao lado, marca a não
// conformidade certa. Cada parte tocável é um grupo com data-p: "ruim" mostra o problema no desenho e "certo", o que foi corrigido.
// Quem manda são as caixas da lista de sempre: aqui só se lê e se vira cada uma, para as regras ficarem num lugar só.

// alta pressão = CO²; baixa pressão = pó (ABC e BC) e água. Cada um tem o seu desenho, só com as partes que existem nele
const EH_CO2 = t => /^co/i.test(String(t).trim());
// partes de cada lado: [chave, nome, altura do nome no desenho, ponto onde a linha encosta]. O lado direito é igual nos dois
const DIR = (sup, lac, val, rot) => [['placa', 'Placa', 30, [149, 30]], ['suporte', 'Suporte', 118, sup], ['lacre', 'Lacre', 206, lac], ['validade', 'Validade', 294, val], ['rotulo', 'Rótulo', 382, rot]];
const PISO_P = ['piso', 'Piso', 410, [38, 418]];
const BAIXA = {w: 240, h: 436, cls: 'ext',
  e: [['manometro', 'Manômetro', 124, [105, 149]], ['mangueira', 'Mangueira ou bico', 222, [48, 222]], PISO_P], d: DIR([161, 89], [177, 164], [150, 224], [161, 312])};
const ALTA = {w: 240, h: 436, cls: 'ext',
  e: [['mangueira', 'Mangueira ou difusor', 222, [33, 222]], PISO_P], d: DIR([161, 89], [177, 164], [149, 230], [158, 316])};
const HID = {w: 260, h: 340, cls: 'hid',
  e: [['mangueira', 'Mangueira', 62, [66, 88]], ['lacre', 'Lacre', 158, [6, 160]], ['vazamento', 'Vazamento', 262, [113, 268]]],
  d: [['caixa', 'Caixa', 26, [232, 30]], ['esguicho', 'Esguicho', 92, [212, 92]], ['storz', 'Chave Storz', 170, [212, 172]], ['tampao', 'Tampão', 274, [203, 275]]]};
export const defHid = () => HID;
export const defExt = tipo => EH_CO2(tipo) ? ALTA : BAIXA;
// o que tem dentro, por extenso: ABC e BC são pó; AP é água pressurizada
export const agente = tipo => { const t = String(tipo).trim(); return EH_CO2(t) ? 'CO²' : /^(ap|h2o|[aá]gua)/i.test(t) ? 'Água' : /^(abc|bc)$/i.test(t) ? 'Pó ' + t.toUpperCase() : t; };
// nome da lista -> parte do desenho. O que não combina com nenhuma vira botão embaixo, inclusive o que o Admin criar depois
const acha = L => t => (L.find(([r]) => r.test(t)) || [, ''])[1];
export const parteExt = acha([[/^extintor vencido/i, 'validade'], [/placa/i, 'placa'], [/suporte/i, 'suporte'], [/pintura/i, 'piso'], [/lacre/i, 'lacre'], [/man[oô]metro/i, 'manometro'], [/mangueira|bico|difusor/i, 'mangueira'], [/r[oó]tulo/i, 'rotulo']]);
export const parteHid = acha([[/lacre/i, 'lacre'], [/vazamento/i, 'vazamento'], [/caixa/i, 'caixa'], [/mangueira/i, 'mangueira'], [/storz/i, 'storz'], [/esguicho/i, 'esguicho'], [/tamp[aã]o/i, 'tampao']]);
// o mesmo lugar com dois problemas possíveis: pergunta qual
const VARIA = [[/suporte.*parede/i, 'De parede'], [/suporte.*ch[aã]o/i, 'De chão'], [/pintura.*apagad/i, 'Apagada'], [/falta.*pintura/i, 'Falta pintar']];
const varia = t => (VARIA.find(([r]) => r.test(t)) || [, ''])[1];

const esc = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

const PICTO = '<path d="M10.6 8.500h2.8v2a2.6 2.6 0 0 1 1.8 2.500v6.600a1.4 1.4 0 0 1-1.4 1.400h-3.600a1.4 1.4 0 0 1-1.4-1.400V13a2.6 2.6 0 0 1 1.8-2.500z"/><path d="M10.4 7.800V6h3.200v1.800M13.6 6.500h3.200l1.2 1.600M10.4 7H8c-1.3.2-2 1.2-2 2.600v2.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>';

// o que não muda de um para o outro: parede, piso, alavancas com o pino e o lacre, e a caixa que obstrui
const PISO = '<g data-p="piso" class="p"><path class="chao" d="M0 400h240"/><path class="tinta" d="M48 406h144l22 26H26z"/><path class="falhas" d="M62 412l20 3-6 6zM104 408l26 5-14 9-16-4zM150 414l30-3 10 11-24 2zM70 426l30-3 18 6z"/><path class="real" d="M48 406h144l22 26H26z"/></g>';
const PLACA = `<g data-p="placa" class="p"><rect class="placa" x="94" y="6" width="52" height="52" rx="4"/><g transform="translate(96 8) scale(2)" class="placa-i">${PICTO}</g><rect class="real" x="92" y="4" width="56" height="56" rx="6"/></g>`;
const SUPORTE = '<g data-p="suporte" class="p"><path class="metal2" d="M111 94h18v34h-18z"/><rect class="metal" x="81" y="80" width="78" height="16" rx="2.5"/><circle class="paraf" cx="91" cy="88" r="2.6"/><circle class="paraf" cx="149" cy="88" r="2.6"/><rect class="real" x="77" y="76" width="86" height="24" rx="6"/><path class="real pe" d="M80 380h80l10 24H70z"/></g>';
const ALAVANCA = '<path class="alca" d="M98 122l76-17.6c6-1 9 7 3 10l-70 20.6c-9 2-17-11-9-13z"/><path class="alca" d="M106 139l64-2.8c6 0 6 10 0 10l-64 7.8z"/>';
const LACRE = '<g data-p="lacre" class="p"><path class="pino" d="M153 108v38"/><circle class="argola" cx="153" cy="154" r="7"/><g class="selo"><path class="fio" d="M153 138c11 0 16 6 16 13"/><rect class="tag" x="161" y="150" width="16" height="21" rx="2.5"/></g><rect class="real" x="142" y="102" width="39" height="73" rx="9"/></g>';
const CAIXOTE = '<g class="caixote"><path d="M8 334h86v78H8z" class="cx1"/><path d="M8 334l10-9h86l-10 9z" class="cx2"/><path d="M94 334l10-9v78l-10 9z" class="cx3"/><path class="cx4" d="M8 360h86M8 386h86M14 340l74 66"/></g>';
const etiqueta = (y, v) => `<g data-p="validade" class="p"><rect class="papel" x="91" y="${y}" width="58" height="33" rx="2"/><text class="v-r" x="120" y="${y + 11}">VALIDADE</text><text class="v-n" x="120" y="${y + 26.5}">${v || 'sem data'}</text><rect class="real" x="88" y="${y - 3}" width="64" height="39" rx="5"/></g>`;
// classes de fogo com a forma de cada uma: A triângulo verde, B quadrado vermelho, C círculo azul
const CLASSES = {A: x => `<path class="cf-a" d="M${x} 0l10.5 18h-21z"/>`, B: x => `<rect class="cf-b" x="${x - 9}" width="18" height="18" rx="1.5"/>`, C: x => `<circle class="cf-c" cx="${x}" cy="9" r="9.5"/>`};
const classes = (L, y) => `<g class="cf" transform="translate(0 ${y})">${[...L].map((c, i) => { const x = 120 + (i - (L.length - 1) / 2) * 24; return CLASSES[c](x) + `<text x="${x}" y="${c === 'A' ? 15.5 : 13}">${c}</text>`; }).join('')}</g>`;

export function extintor({tipo = '', validade = ''} = {}) {
  return `<svg class="dz ext-dz" viewBox="0 0 240 436" aria-hidden="true">${PISO}${PLACA}${SUPORTE}<g class="corpo-todo"><ellipse class="sombra" cx="120" cy="411" rx="54" ry="6"/>${EH_CO2(tipo) ? alta(validade) : baixa(tipo, validade)}</g>${CAIXOTE}</svg>`;
}
// baixa pressão: corpo largo e soldado, com saia embaixo, manômetro à vista e mangueira com bico
function baixa(tipo, validade) {
  const t = agente(tipo).toUpperCase(), fogo = t === 'ÁGUA' ? 'A' : /ABC/.test(t) ? 'ABC' : 'BC';
  return `<g data-p="mangueira" class="p"><path class="borr" d="M100 153C68 147 54 162 54 192v82"/><path class="presilha" d="M46 236h26v8H46z"/><path class="latao" d="M48 268h12v10H48z"/><path class="bico" d="M48.5 278h11l3 9-3 33h-11l-3-33z"/><path class="trinca" d="M47 288l12 7-10 7 11 9"/><path class="real grosso" d="M96 152C68 147 54 162 54 192v122"/></g>
    <path class="lata" d="M70 216c0-23 18-33 50-33s50 10 50 33v146c0 9-6 14-14 14H84c-8 0-14-5-14-14z"/>
    <path class="brilho" d="M79 220c0-15 7-22 17-26v182h-9c-5 0-8-3-8-9z"/><path class="escuro" d="M150 187c13 4 20 13 20 29v146c0 9-6 14-14 14h-5c5-2 7-7 7-14V216c0-14-2-23-8-29z"/>
    <path class="solda" d="M70 217q50 9 100 0M70 360q50 9 100 0"/>
    <path class="base" d="M78 372h84v7a6 6 0 0 1-6 6H84a6 6 0 0 1-6-6z"/>
    <g data-p="rotulo" class="p"><path class="papel" d="M80 266q40 7 80 0v84q-40 7-80 0z"/><path class="faixa" d="M80 270q40 7 80 0v24q-40 7-80 0z"/><text class="ag" x="120" y="291">${esc(t || 'PÓ')}</text>${classes(fogo, 304)}<path class="risco" d="M90 332h60M90 341h48"/><path class="rasgo" d="M160.5 265v63l-9-5 1-9-12-3 4-10-14-3 5-10-13-4 4-10-7-9q22-.5 41 0z"/><path class="dobra" d="M119 270l7 9-4 10 13 4-5 10 14 3-4 10 12 3-1 9 9 5"/><rect class="real" x="77" y="263" width="86" height="94" rx="6"/></g>
    ${etiqueta(224, validade)}
    <path class="latao" d="M107 132h26v44h-26z"/><path class="latao-b" d="M107 132h8v44h-8z"/><path class="latao" d="M96 146h12v14H96z"/><path class="latao" d="M101 172h38v13h-38z"/><path class="latao-b" d="M101 172h11v13h-11z"/>
    ${ALAVANCA}${LACRE}
    <g data-p="manometro" class="p"><circle class="mostr" cx="120" cy="158" r="17"/><path class="faixa-v" d="M109.5 150.5a13 13 0 0 1 21 0"/><path class="faixa-r" d="M107.2 160.5a13 13 0 0 1 2.3-10"/><path class="pont" d="M120 158v-11.5"/><circle class="eixo" cx="120" cy="158" r="2.4"/><circle class="real" cx="120" cy="158" r="20.5"/></g>`;
}
// alta pressão: cilindro de aço sem solda, estreito e de ombro redondo, válvula de latão sem manômetro, mangueira com punho e difusor
function alta(validade) {
  return `<g data-p="mangueira" class="p"><path class="borr" d="M96 153.5C60 148 45 163 45 190v16"/><path class="presilha" d="M55 222h32v8H55z"/><path class="punho" d="M37 202h16a4 4 0 0 1 4 4v36H33v-36a4 4 0 0 1 4-4z"/><path class="frisos" d="M36 211h18M36 219h18M36 227h18M36 235h18"/><path class="difusor" d="M36 242h18l18 86H18z"/><path class="difusor-l" d="M40 248h5l-9 76h-11z"/><ellipse class="difusor-b" cx="45" cy="328" rx="27" ry="5.5"/><path class="trinca" d="M43 264l10 11-10 9 12 12-7 10"/><path class="real grosso" d="M92 152.5C60 148 45 163 45 188"/><path class="real" d="M34 199h22a3 3 0 0 1 3 3v39l16 87a6 6 0 0 1-6 7H21a6 6 0 0 1-6-7l16-87v-39a3 3 0 0 1 3-3z"/></g>
    <path class="lata" d="M82 228c0-31 14-45 38-45s38 14 38 45v143c0 9-5 14-13 14H95c-8 0-13-5-13-14z"/>
    <path class="brilho" d="M90 232c0-20 5-31 15-37v190h-7c-5 0-8-3-8-9z"/><path class="escuro" d="M141 189c11 7 17 19 17 39v143c0 9-5 14-13 14h-6c5-2 7-7 7-14V228c0-18-1-30-5-39z"/>
    <g data-p="rotulo" class="p"><path class="papel" d="M82 274q38 7 76 0v82q-38 7-76 0z"/><path class="faixa co" d="M82 279q38 7 76 0v32q-38 7-76 0z"/><text class="ag g" x="120" y="306">CO<tspan class="ag-2" dy="4">2</tspan></text>${classes('BC', 321)}<path class="risco" d="M92 347h56"/><path class="lado-l" d="M82 274q4 .8 8 1.5v82.5q-4-.6-8-1.5zM146 275.8q7-.8 12-1.8v82q-5 1-12 1.8z"/><path class="rasgo" d="M158.5 272v63l-9-5 1-9-12-3 4-10-14-3 5-10-13-4 4-10-7-9q22-.5 41 0z"/><path class="dobra" d="M117 277l7 9-4 10 13 4-5 10 14 3-4 10 12 3-1 9 9 5"/><rect class="real" x="79" y="271" width="82" height="92" rx="6"/></g>
    ${etiqueta(228, validade)}
    <path class="latao" d="M106 170h28v16h-28z"/><path class="latao-b" d="M106 170h9v16h-9z"/><path class="latao" d="M104 132h32v40h-32z"/><path class="latao-b" d="M104 132h10v40h-10z"/><path class="latao" d="M92 145h13v17H92z"/><path class="latao-s" d="M96 145v17M100 145v17"/>
    ${ALAVANCA}<path class="latao-d" d="M120 153l6.5 3.8v7.5L120 168l-6.5-3.7v-7.5z"/><circle class="latao-b" cx="120" cy="160.5" r="2.8"/>${LACRE}`;
}

const rolo = (x, y, r, i) => `<g class="rolo" style="--i:${i}"><circle class="r1" cx="${x}" cy="${y}" r="${r}"/><circle class="r2" cx="${x}" cy="${y}" r="${r * .74}"/><circle class="r2" cx="${x}" cy="${y}" r="${r * .5}"/><circle class="r2" cx="${x}" cy="${y}" r="${r * .26}"/><path class="uniao" d="M${x + r - 5} ${y + r * .28}h11v11h-11z"/><path class="selo-ok" d="M${x - r * .62} ${y + r * .2}h${r * .72}v10h-${r * .72}z"/></g>`;

export function hidrante({mangueiras = 4} = {}) {
  const m = mangueiras > 2 ? [[84, 92, 25], [142, 92, 25], [84, 156, 25], [142, 156, 25]] : [[112, 90, 31], [112, 160, 31]];
  return `<svg class="dz hid-dz" viewBox="0 0 260 340" aria-hidden="true">
  <path class="chao" d="M0 330h260"/>
  <g data-p="vazamento" class="p"><path class="cano" d="M121 226h20v104h-20z"/><path class="flange" d="M112 318h38v12h-38zM114 252h34v9h-34z"/><path class="cano" d="M112 266h64v18h-64z"/><circle class="volante" cx="131" cy="240" r="15"/><path class="volante-r" d="M131 226v28M117 240h28"/><g class="gotas"><path d="M150 290c5 7 7 10 7 13a7 7 0 0 1-14 0c0-3 2-6 7-13z"/><path d="M166 304c3.5 5 5 7.5 5 10a5 5 0 0 1-10 0c0-2.5 1.5-5 5-10z"/></g><rect class="real" x="108" y="221" width="46" height="66" rx="8"/></g>
  <g data-p="tampao" class="p"><path class="tampa" d="M176 260h17a5 5 0 0 1 5 5v20a5 5 0 0 1-5 5h-17z"/><path class="corr" d="M186 290c0 12-16 14-22 2"/><rect class="real" x="171" y="255" width="33" height="41" rx="7"/></g>
  <g data-p="caixa" class="p"><path class="armario" d="M42 14h184a6 6 0 0 1 6 6v196a6 6 0 0 1-6 6H42a6 6 0 0 1-6-6V20a6 6 0 0 1 6-6z"/><text class="ar-t" x="134" y="35">HIDRANTE</text><path class="dentro" d="M46 44h176v168H46z"/><path class="porta" d="M46 44L18 58v168l28-14z"/><path class="porta-v" d="M41 62L24 70v138l17-8z"/><rect class="real" x="33" y="11" width="202" height="214" rx="9"/></g>
  <g data-p="lacre" class="p"><path class="fio" d="M20 142c-6 2-8 6-8 10"/><rect class="tag" x="4" y="150" width="15" height="20" rx="2.5"/><rect class="real" x="0" y="136" width="25" height="39" rx="7"/></g>
  <g data-p="mangueira" class="p">${m.map((c, i) => rolo(...c, i)).join('')}<rect class="real" x="${mangueiras > 2 ? 54 : 76}" y="${mangueiras > 2 ? 62 : 54}" width="${mangueiras > 2 ? 120 : 74}" height="${mangueiras > 2 ? 126 : 142}" rx="10"/></g>
  <g data-p="esguicho" class="p"><path class="bronze" d="M192 62h14l3 14-4 40h-12l-4-40z"/><path class="bronze2" d="M188 112h22v10h-22z"/><rect class="real" x="182" y="56" width="34" height="72" rx="8"/></g>
  <g data-p="storz" class="p"><path class="chave" d="M199 142a11 11 0 1 1-9 17l9-6z"/><path class="chave" d="M196 162h7v40h-7z"/><rect class="real" x="182" y="136" width="34" height="72" rx="8"/></g>
</svg>`;
}

/* Quadro com o desenho, os nomes dos lados e os botões do que não tem parte.
   o: {def, svg, leg: [título, texto] no alto à esquerda, itens: [[nome da lista, parte, nome curto]], ler(nome) -> {e: '' | 'ruim' | 'certo', s: texto pequeno}, tocar(nome),
       trava(parte) -> true quando não dá para ver a parte, mais: {parte: {nota, acoes: [[texto, função]], num: [texto, até, função(n)],
       so: true quando o menu da parte tem só isso}}, classe() -> classes do desenho, rolos() -> função(posição) -> 'foi' | 'nova' | ''} */
export function quadro(raiz, o) {
  const {def} = o, de = k => o.itens.filter(i => i[1] === k), lado = (L, c) => `<div class="lado ${c}">${L.filter(([k]) => de(k).length).map(([k, t, y]) => `<button type="button" class="pt" data-parte="${k}" style="top:${(y / def.h * 100).toFixed(2)}%" aria-pressed="false">${t}</button>`).join('')}</div>`;
  const nomes = new Set([...def.e, ...def.d].map(x => x[0])), soltos = o.itens.filter(i => !nomes.has(i[1]));
  raiz.innerHTML = `<div class="toque ${def.cls}">${o.leg ? `<p class="tp"><b>${esc(o.leg[0])}</b>${esc(o.leg[1])}</p>` : ''}${lado(def.e, 'e')}${o.svg}${lado(def.d, 'd')}<svg class="lin" aria-hidden="true"></svg></div>` +
    (soltos.length ? `<div class="outros">${soltos.map(i => `<button type="button" class="chip" data-solto="${esc(i[0])}" aria-pressed="false" title="${esc(i[3] || i[0])}">${esc(i[2])}</button>`).join('')}</div>` : '');
  const box = raiz.firstChild, dz = box.querySelector('.dz'), lin = box.querySelector('.lin');
  const estado = k => { // a parte mostra o pior dos seus itens
    const L = de(k).map(([t]) => Object.assign({t}, o.ler(t))), x = L.find(i => i.e === 'ruim') || L.find(i => i.e === 'certo');
    return x ? {e: x.e, s: [L.length > 1 ? varia(x.t).toLowerCase() : '', x.s].filter(Boolean).join(', '), t: x.t} : {e: '', s: ''};
  };
  const agora = new Map(); // estado de cada parte na última pintura: a tela pode mudar de tamanho com a ficha já saindo
  function linhas() {
    const r = box.getBoundingClientRect(), z = dz.getBoundingClientRect(), f = z.width / def.w; if (!z.width) return;
    let s = '';
    for (const [L, sinal] of [[def.e, 1], [def.d, -1]]) for (const [k, , , [px, py]] of L) {
      const b = box.querySelector(`.pt[data-parte="${k}"]`); if (!b) continue;
      const x = agora.get(k); if (k === 'suporte' && x.e && /ch[aã]o/i.test(x.t)) continue; // o de chão aparece embaixo do extintor
      const q = b.getBoundingClientRect(), x0 = (sinal > 0 ? q.right : q.left) - r.left, y0 = q.top + q.height / 2 - r.top, x1 = z.left - r.left + px * f, y1 = z.top - r.top + py * f;
      s += `<path class="${x.e}" d="M${x0.toFixed(1)} ${y0.toFixed(1)}L${(x0 + (x1 - x0) * .4).toFixed(1)} ${y0.toFixed(1)}L${x1.toFixed(1)} ${y1.toFixed(1)}"/>`;
    }
    lin.innerHTML = s;
  }
  const fechar = () => { const m = box.querySelector('.mn-p'); if (m) m.remove(); };
  function pinta() { // muda só o que mudou, para o desenho se mexer em vez de piscar
    box.querySelectorAll('.pt').forEach(b => {
      const k = b.dataset.parte, x = estado(k), sm = b.querySelector('small'); agora.set(k, x);
      b.className = 'pt ' + x.e; b.disabled = !x.e && !!o.trava && o.trava(k); b.setAttribute('aria-pressed', x.e === 'ruim');
      if (sm) sm.remove(); if (x.s) b.insertAdjacentHTML('beforeend', `<small>${esc(x.s)}</small>`);
      box.querySelectorAll(`.dz [data-p="${k}"]`).forEach(g => { g.classList.toggle('ruim', x.e === 'ruim'); g.classList.toggle('certo', x.e === 'certo'); g.classList.toggle('chao', !!x.e && /ch[aã]o/i.test(x.t) && k === 'suporte'); });
    });
    raiz.querySelectorAll('[data-solto]').forEach(b => { const x = o.ler(b.dataset.solto); b.classList.toggle('ruim', x.e === 'ruim'); b.classList.toggle('certo', x.e === 'certo'); b.setAttribute('aria-pressed', x.e === 'ruim'); });
    if (o.rolos) { const f = o.rolos(); dz.querySelectorAll('.rolo').forEach((g, i) => { const c = f(i); g.classList.toggle('foi', c === 'foi'); g.classList.toggle('nova', c === 'nova'); }); }
    if (o.classe) for (const [c, sim] of Object.entries(o.classe())) dz.classList.toggle(c, sim);
    linhas();
  }
  function perguntar(k, L) { // nasce do próprio nome tocado
    const b = box.querySelector(`.pt[data-parte="${k}"]`), m = (o.mais && o.mais[k]) || {}, d = document.createElement('div'), y = b.offsetTop / box.offsetHeight, aberto = box.querySelector('.mn-p');
    fechar(); if (aberto && aberto.dataset.de === k) return;
    d.className = 'mn-p ' + (b.parentElement.classList.contains('e') ? 'esq' : 'dir') + (m.num ? ' larga' : ''); d.dataset.de = k; d.setAttribute('role', 'menu');
    d.innerHTML = (m.num ? `<div class="mn-n"><span>${esc(m.num[0])}</span>${Array.from({length: m.num[1]}, (_, i) => `<button type="button" role="menuitem" data-n="${i + 1}" aria-label="${esc(m.num[0])} ${i + 1}">${i + 1}</button>`).join('')}</div>` : '') +
      (m.so ? '' : L.map(([t, , c]) => `<button type="button" role="menuitem" data-tipo="${esc(t)}">${esc(varia(t) || c)}</button>`).join('')) + (m.acoes || []).map(([t], i) => `<button type="button" role="menuitem" class="fr" data-ac="${i}">${esc(t)}</button>`).join('') + (m.nota ? `<p>${esc(m.nota)}</p>` : '');
    d.style[y > .5 ? 'bottom' : 'top'] = (y > .5 ? box.offsetHeight - b.offsetTop + 26 : b.offsetTop + 26) + 'px';
    box.append(d); d.querySelector('button').focus({preventScroll: true});
  }
  function toca(k) {
    if (o.trava && o.trava(k) && !estado(k).e) return;
    const L = de(k), on = L.filter(([t]) => o.ler(t).e);
    if (!L.length) return;
    if (on.length) return o.tocar(on[0][0]);
    if (L.length > 1 || (o.mais && o.mais[k])) return perguntar(k, L);
    o.tocar(L[0][0]);
  }
  raiz.onclick = e => {
    const g = e.target.closest('[data-p]'), b = e.target.closest('button');
    if (b && b.dataset.tipo) { fechar(); return o.tocar(b.dataset.tipo); }
    if (b && b.dataset.n) { const k = b.closest('.mn-p').dataset.de; fechar(); return o.mais[k].num[2](+b.dataset.n); }
    if (b && b.dataset.ac) { const k = b.parentElement.dataset.de; fechar(); return o.mais[k].acoes[+b.dataset.ac][1](); }
    if (b && b.dataset.solto) { fechar(); return o.tocar(b.dataset.solto); }
    const k = b && b.dataset.parte ? b.dataset.parte : g && box.contains(g) ? g.dataset.p : '';
    if (k) { if (!box.querySelector('.mn-p') || box.querySelector('.mn-p').dataset.de !== k) fechar(); return toca(k); }
    fechar();
  };
  raiz.onkeydown = e => { if (e.key === 'Escape' && box.querySelector('.mn-p')) { e.stopPropagation(); fechar(); } };
  new ResizeObserver(linhas).observe(box);
  pinta();
  return {pinta};
}
