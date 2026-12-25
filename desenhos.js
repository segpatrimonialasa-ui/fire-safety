// Desenhos do extintor e do hidrante (versão 1.24). Tocar na parte com problema, no desenho ou no nome ao lado, marca a não
// conformidade certa. Cada parte tocável é um grupo com data-p: "ruim" mostra o problema no desenho e "certo", o que foi corrigido.
// Quem manda são as caixas da lista de sempre: aqui só se lê e se vira cada uma, para as regras ficarem num lugar só.

const EH_CO2 = t => /^co/i.test(String(t).trim());
// partes de cada lado: [chave, nome, altura do nome no desenho, ponto onde a linha encosta]
const EXT = {w: 240, h: 420, cls: 'ext',
  e: [['mangueira', 'Mangueira', 150, [50, 196]], ['validade', 'Validade', 227, [92, 227]], ['rotulo', 'Rótulo', 292, [91, 292]], ['piso', 'Piso', 396, [38, 402]]],
  d: [['placa', 'Placa', 32, [149, 32]], ['suporte', 'Suporte', 90, [176, 97]], ['lacre', 'Lacre', 150, [174, 154]], ['manometro', 'Manômetro', 210, [134, 156]]]};
const HID = {w: 260, h: 340, cls: 'hid',
  e: [['mangueira', 'Mangueira', 62, [66, 88]], ['lacre', 'Lacre', 158, [6, 160]], ['vazamento', 'Vazamento', 262, [113, 268]]],
  d: [['caixa', 'Caixa', 26, [232, 30]], ['esguicho', 'Esguicho', 92, [212, 92]], ['storz', 'Chave Storz', 170, [212, 172]], ['tampao', 'Tampão', 274, [203, 275]]]};
export const defHid = () => HID;
export function defExt(tipo) { // o CO² não tem manômetro, e no lugar do bico tem o difusor
  return EH_CO2(tipo) ? Object.assign({}, EXT, {e: EXT.e.map(x => x[0] === 'mangueira' ? [x[0], 'Difusor', ...x.slice(2)] : x), d: EXT.d.filter(x => x[0] !== 'manometro')}) : EXT;
}
// nome da lista -> parte do desenho. O que não combina com nenhuma vira botão embaixo, inclusive o que o Admin criar depois
const acha = L => t => (L.find(([r]) => r.test(t)) || [, ''])[1];
export const parteExt = acha([[/^extintor vencido/i, 'validade'], [/placa/i, 'placa'], [/suporte/i, 'suporte'], [/pintura/i, 'piso'], [/lacre/i, 'lacre'], [/man[oô]metro/i, 'manometro'], [/mangueira|bico|difusor/i, 'mangueira'], [/r[oó]tulo/i, 'rotulo']]);
export const parteHid = acha([[/lacre/i, 'lacre'], [/vazamento/i, 'vazamento'], [/caixa/i, 'caixa'], [/mangueira/i, 'mangueira'], [/storz/i, 'storz'], [/esguicho/i, 'esguicho'], [/tamp[aã]o/i, 'tampao']]);
// o mesmo lugar com dois problemas possíveis: pergunta qual
const VARIA = [[/suporte.*parede/i, 'De parede'], [/suporte.*ch[aã]o/i, 'De chão'], [/pintura.*apagad/i, 'Apagada'], [/falta.*pintura/i, 'Falta pintar']];
const varia = t => (VARIA.find(([r]) => r.test(t)) || [, ''])[1];

const esc = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

const PICTO = '<path d="M10.6 8.500h2.8v2a2.6 2.6 0 0 1 1.8 2.500v6.600a1.4 1.4 0 0 1-1.4 1.400h-3.600a1.4 1.4 0 0 1-1.4-1.400V13a2.6 2.6 0 0 1 1.8-2.500z"/><path d="M10.4 7.800V6h3.200v1.800M13.6 6.500h3.200l1.2 1.600M10.4 7H8c-1.3.2-2 1.2-2 2.600v2.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>';

export function extintor({tipo = '', validade = ''} = {}) {
  const co2 = EH_CO2(tipo);
  return `<svg class="dz ext-dz" viewBox="0 0 240 420" aria-hidden="true">
  <g data-p="piso" class="p"><path class="chao" d="M0 384h240"/><path class="tinta" d="M48 390h144l22 26H26z"/><path class="falhas" d="M62 396l20 3-6 6zM104 392l26 5-14 9-16-4zM150 398l30-3 10 11-24 2zM70 410l30-3 18 6z"/><path class="real" d="M48 390h144l22 26H26z"/></g>
  <g data-p="placa" class="p"><rect class="placa" x="94" y="6" width="52" height="52" rx="4"/><g transform="translate(96 8) scale(2)" class="placa-i">${PICTO}</g><rect class="real" x="92" y="4" width="56" height="56" rx="6"/></g>
  <g data-p="suporte" class="p"><path class="metal" d="M66 92h108v11H66z"/><circle class="paraf" cx="76" cy="97.5" r="2.4"/><circle class="paraf" cx="164" cy="97.5" r="2.4"/><path class="metal2" d="M112 100h16v22h-16z"/><rect class="real" x="63" y="89" width="114" height="17" rx="5"/><path class="real pe" d="M80 362h80l10 26H70z"/></g>
  <g class="corpo-todo">
    <ellipse class="sombra" cx="120" cy="394" rx="52" ry="6"/>
    <g data-p="mangueira" class="p">${co2
      ? '<path class="borr" d="M106 146C70 138 54 156 54 188v52"/><path class="difusor" d="M45 236h18l11 70H34z"/><path class="difusor-b" d="M34 306h40"/><path class="trinca" d="M46 262l9 9-8 7 10 10"/><path class="real" d="M43 232h22l13 78H30z"/>'
      : '<path class="borr" d="M106 146C70 138 54 156 54 190v88"/><path class="bico" d="M49 276h10l2 12-3 30h-8l-3-30z"/><path class="trinca" d="M47 214l12 8-11 8 12 9"/><path class="real grosso" d="M104 146C70 138 54 156 54 190v118"/>'}</g>
    <path class="lata" d="M78 208c0-28 18-40 42-40s42 12 42 40v136c0 10-6 15-14 15H92c-8 0-14-5-14-15z"/>
    <path class="brilho" d="M88 206c0-16 6-24 14-28v170h-6c-5 0-8-3-8-8z"/><path class="escuro" d="M150 180c8 6 12 15 12 28v136c0 10-6 15-14 15h-4c5-2 6-7 6-14z"/>
    <path class="base" d="M86 354h68v7a5 5 0 0 1-5 5H91a5 5 0 0 1-5-5z"/>
    <g data-p="rotulo" class="p"><path class="papel" d="M92 256h56v70H92z"/><path class="risco" d="M98 264h44M98 270h36M98 300h44M98 306h40M98 312h44M98 318h30"/><path class="abc" d="M98 278h12v14H98zM114 278h12v14h-12zM130 278h12v14h-12z"/><path class="rasgo" d="M150 254v44l-9-6-4 9-10-8-5 7-6-10 8-6-5-9 11-3-3-8 12 1 1-12z"/><rect class="real" x="89" y="253" width="62" height="76" rx="5"/></g>
    <g data-p="validade" class="p"><rect class="papel" x="93" y="212" width="54" height="30" rx="2"/><text class="v-r" x="120" y="222">VALIDADE</text><text class="v-n" x="120" y="236">${validade || 'sem data'}</text><rect class="real" x="90" y="209" width="60" height="36" rx="5"/></g>
    <path class="latao" d="M106 130h28v40h-28z"/><path class="latao-b" d="M106 130h8v40h-8z"/><path class="latao" d="M102 164h36v8h-36z"/>
    <path class="alca" d="M98 120l80-17c5-1 8 6 3 9l-75 20c-9 2-14-10-8-12z"/><path class="alca" d="M104 136l70-3c5 0 5 9 0 9l-70 7z"/>
    <g data-p="lacre" class="p"><path class="pino" d="M150 107v36"/><circle class="argola" cx="150" cy="150" r="6.5"/><g class="selo"><path class="fio" d="M150 134c10 0 14 6 14 12"/><rect class="tag" x="157" y="145" width="15" height="20" rx="2.5"/></g><rect class="real" x="140" y="100" width="36" height="69" rx="9"/></g>
    ${co2 ? '' : '<g data-p="manometro" class="p"><circle class="mostr" cx="120" cy="150" r="15"/><path class="faixa-v" d="M110.5 143.500a11.5 11.5 0 0 1 19 0"/><path class="faixa-r" d="M108.8 152a11.5 11.5 0 0 1 1.7-8.5"/><path class="pont" d="M120 150l0-10"/><circle class="eixo" cx="120" cy="150" r="2"/><circle class="real" cx="120" cy="150" r="18"/></g>'}
  </g>
  <g class="caixote"><path d="M8 318h86v78H8z" class="cx1"/><path d="M8 318l10-9h86l-10 9z" class="cx2"/><path d="M94 318l10-9v78l-10 9z" class="cx3"/><path class="cx4" d="M8 344h86M8 370h86M14 324l74 66"/></g>
</svg>`;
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
   o: {def, svg, itens: [[nome da lista, parte, nome curto]], ler(nome) -> {e: '' | 'ruim' | 'certo', s: texto pequeno}, tocar(nome),
       trava(parte) -> true quando não dá para ver a parte, mais: {parte: {nota, acoes: [[texto, função]], num: [texto, até, função(n)],
       so: true quando o menu da parte tem só isso}}, classe() -> classes do desenho, rolos() -> função(posição) -> 'foi' | 'nova' | ''} */
export function quadro(raiz, o) {
  const {def} = o, de = k => o.itens.filter(i => i[1] === k), lado = (L, c) => `<div class="lado ${c}">${L.filter(([k]) => de(k).length).map(([k, t, y]) => `<button type="button" class="pt" data-parte="${k}" style="top:${(y / def.h * 100).toFixed(2)}%" aria-pressed="false">${t}</button>`).join('')}</div>`;
  const nomes = new Set([...def.e, ...def.d].map(x => x[0])), soltos = o.itens.filter(i => !nomes.has(i[1]));
  raiz.innerHTML = `<div class="toque ${def.cls}">${lado(def.e, 'e')}${o.svg}${lado(def.d, 'd')}<svg class="lin" aria-hidden="true"></svg></div>` +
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
