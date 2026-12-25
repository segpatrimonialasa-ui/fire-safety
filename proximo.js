// Próximo extintor da ronda. Contas simples sobre o que o app já guarda, sem serviço de fora:
// quem está perto pelo GPS vem sempre primeiro; entre os que o GPS não separa, valem o nome do local e a ordem de costume.

const RAIO = 6371000, G = Math.PI / 180;
// metros entre dois pontos (a usina cabe em poucos quilômetros: conta plana basta)
export function metros(a, b) {
  return RAIO * G * Math.hypot((b.lng - a.lng) * Math.cos((a.lat + b.lat) / 2 * G), b.lat - a.lat);
}

const palavras = s => new Set(String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().match(/[A-Z0-9]+/g) || []);
function parecido(a, b) {
  if (!a.size || !b.size) return 0;
  let c = 0; a.forEach(p => { if (b.has(p)) c++; });
  return c / (a.size + b.size - c);
}

const PAUSA = 3600e3; // mais de uma hora entre dois extintores: outra ronda
// ordem em que cada pessoa costuma passar, mês a mês. naoConta(i): inspeção de extintor fora do lugar
export function costume(insp, naoConta) {
  const porPessoa = new Map(), filas = [], onde = new Map();
  for (const i of insp) {
    if (i.status === 'ag' || naoConta(i)) continue;
    const k = i.inspetor + '|' + i.feito_em.slice(0, 7);
    if (!porPessoa.has(k)) porPessoa.set(k, []);
    porPessoa.get(k).push({le: i.le, t: Date.parse(i.feito_em), quem: i.inspetor});
  }
  porPessoa.forEach(f => {
    f.sort((a, b) => a.t - b.t);
    const n = filas.push(f) - 1;
    f.forEach((x, i) => { if (!onde.has(x.le)) onde.set(x.le, []); onde.get(x.le).push([n, i]); });
  });
  return {onde, filas};
}

// quanto cada extintor costuma vir perto do último: 1 = logo em seguida, para uma pessoa num mês
function vizinhos(c, ultimo, anterior, eu, fora) {
  const s = new Map();
  for (const [n, i] of c.onde.get(ultimo) || []) {
    const f = c.filas[n], meu = f[i].quem === eu ? 1.2 : 1;
    let vai = 1, volta = .5; // a ronda segue para o lado contrário ao de onde a pessoa veio
    for (let j = Math.max(0, i - 6); anterior != null && j < Math.min(f.length, i + 7); j++) {
      if (f[j].le !== anterior) continue;
      if (j < i) volta = .3; else { vai = .3; volta = 1; }
      break;
    }
    for (const [d, peso] of [[1, vai], [-1, volta]]) {
      for (let j = i + d, k = 0; f[j] && k < 5; j += d) {
        if (Math.abs(f[j].t - f[j - d].t) > PAUSA) break;
        const le = f[j].le;
        if (le === ultimo || fora.has(le)) continue;
        s.set(le, (s.get(le) || 0) + meu * peso / ++k);
      }
    }
  }
  return s;
}

const local = l => l.grupo + '|' + l.area + '|' + l.localizacao;
/* Deixa pronto o que não muda durante a ronda.
   les: Map número -> cadastro; pontos: Map número -> {lat, lng, m (margem)}; insp: inspeções guardadas no aparelho */
export function preparar(les, pontos, insp, naoConta) {
  const ativos = [...les.values()].filter(l => l.ativo !== false), doLocal = new Map(), nomes = new Map();
  ativos.forEach(l => {
    nomes.set(l.numero, palavras(l.localizacao));
    const p = pontos.get(l.numero); if (!p) return;
    if (!doLocal.has(local(l))) doLocal.set(local(l), []);
    doLocal.get(local(l)).push(p);
  });
  const meio = (v, k) => v.map(x => x[k]).sort((a, b) => a - b)[v.length >> 1];
  const onde = new Map(); // sem leitura própria, vale o meio dos que têm o mesmo local escrito no cadastro
  ativos.forEach(l => {
    const p = pontos.get(l.numero), v = !p && doLocal.get(local(l));
    if (p) onde.set(l.numero, p); else if (v) onde.set(l.numero, {lat: meio(v, 'lat'), lng: meio(v, 'lng'), m: 50, doNome: true});
  });
  return {les, ativos, nomes, onde, costume: costume(insp, naoConta)};
}

/* Extintores em ordem, do melhor para o pior: [{le, m, jeito, nota}]. m = metros até ele, ou null quando não há leitura própria.
   o: {aqui: {lat, lng, m} ou null, ultimo, anterior, eu, grupo, fora: Set dos que não entram} */
export function proximos(p, o) {
  const u = o.ultimo == null ? null : p.les.get(o.ultimo) || null, saida = [];
  const aqui = o.aqui || (u && p.onde.get(u.numero)) || null;
  const viz = u ? vizinhos(p.costume, u.numero, o.anterior, o.eu, o.fora) : new Map();
  for (const l of p.ativos) {
    if (o.fora.has(l.numero) || l === u || (o.grupo && l.grupo !== o.grupo)) continue;
    let jeito = viz.get(l.numero) || 0;
    if (u && l.area === u.area && l.grupo === u.grupo) {
      jeito += .5 + (l.localizacao === u.localizacao ? .7 : .6 * parecido(p.nomes.get(u.numero), p.nomes.get(l.numero))) + 1 / (1 + Math.abs(l.numero - u.numero) / 3);
    }
    const pt = aqui && p.onde.get(l.numero), m = pt ? metros(aqui, pt) : null;
    if (!jeito && (m == null || m > 300)) continue;
    let nota = Math.min(jeito, 3) / 3;
    if (pt) {
      const perto = 30 + Math.hypot(aqui.m || 30, pt.m || 30); // dentro deste raio o GPS não separa um do outro
      nota -= .4 * Math.min(m / perto, 1) + Math.max(0, m - perto) / 25;
    } else if (aqui) nota -= 1; // sem ponto: depois dos que estão perto
    saida.push({le: l.numero, m: pt && !pt.doNome ? m : null, jeito, nota});
  }
  return saida.sort((a, b) => b.nota - a.nota || a.le - b.le);
}
