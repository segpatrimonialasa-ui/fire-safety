// Leitor do extintor: o QR do cartão da parede e o que está escrito na etiqueta da recarregadora.
// Roda separado da tela, para os botões não travarem enquanto lê.
import { readBarcodes, prepareZXingModule } from './zxing/reader/index.js';
import { prepara, caixas, recorta, texto, daFaixa, validade } from './numeros.js';
import { barras } from './etiqueta.js';

const aqui = p => new URL(p, import.meta.url).href;
let codigos = null, numeros = null;

async function baixa(url, conta) {
  const r = await fetch(url); if (!r.ok) throw new Error('Arquivo do leitor não chegou (' + r.status + ')');
  if (!r.body) { const b = new Uint8Array(await r.arrayBuffer()); conta(b.length); return b; }
  const l = r.body.getReader(), p = []; let n = 0;
  for (;;) { const { done, value } = await l.read(); if (done) break; p.push(value); n += value.length; conta(value.length); }
  const o = new Uint8Array(n); let k = 0; for (const q of p) { o.set(q, k); k += q.length; } return o;
}

// Os dois modelos vêm num arquivo só, cada um numa seção com nome.
function parte(b, nome) {
  let i = 8; const leb = () => { let n = 0, d = 0, x; do { x = b[i++]; n += (x & 127) * 2 ** d; d += 7; } while (x & 128); return n; };
  while (i < b.length) { const id = b[i++], fim = leb() + i, n = leb(), t = String.fromCharCode(...b.subarray(i, i + n)); if (!id && t === nome) return b.slice(i + n, fim); i = fim; }
  throw new Error('Parte ' + nome + ' do leitor não veio');
}

function abreCodigos() {
  return codigos ??= (async () => { const w = await baixa(aqui('zxing/reader/zxing_reader.wasm'), () => {}); await prepareZXingModule({ overrides: { wasmBinary: w.buffer }, fireImmediately: true }); })().catch(e => { codigos = null; throw e; });
}

function abreNumeros() {
  return numeros ??= (async () => {
    const tot = { feito: 0, total: 0 }, tam = await (await fetch(aqui('tamanhos.json'))).json(); tot.total = Object.values(tam).reduce((a, b) => a + b, 0);
    let ult = 0; const conta = n => { tot.feito += n; const t = performance.now(); if (t - ult > 80 || tot.feito >= tot.total) { ult = t; postMessage({ op: 'progresso', parte: Math.min(1, tot.feito / tot.total), total: tot.total }); } };
    const [ort, motor, modelos, letras] = await Promise.all([import('./ort.js'), baixa(aqui('motor.wasm'), conta), baixa(aqui('modelos.wasm'), conta), fetch(aqui('letras.json')).then(r => r.json())]);
    ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false; ort.env.wasm.wasmBinary = motor.buffer; ort.env.logLevel = 'error';
    const op = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    return { ort, det: await ort.InferenceSession.create(parte(modelos, 'det'), op), rec: await ort.InferenceSession.create(parte(modelos, 'rec'), op), letras };
  })().catch(e => { numeros = null; throw e; });
}

async function leCodigos(img) {
  await abreCodigos();
  const r = await readBarcodes(new ImageData(img.data, img.width, img.height), { formats: ['QRCode'], tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 4 });
  return r.filter(z => z.isValid && z.text).map(z => z.text);
}

async function linha(N, img, c, giro, max, larga) {
  const p = recorta(img, c, giro, max, larga), s = await N.rec.run({ [N.rec.inputNames[0]]: new N.ort.Tensor('float32', p.dados, [1, 3, p.A, p.W]) }), o = s[N.rec.outputNames[0]];
  return texto(o.data, o.dims[1], o.dims[2], N.letras);
}
// A linha encostada no código de barras: a etiqueta diz ali o tipo, a carga e o CII. Endireitada e lida de perto, sai inteira.
// O número é lido mais duas vezes, sozinho e em recortes diferentes: só vale quando as duas dizem o mesmo e quando sobra papel depois dele.
// Se a imagem acaba logo depois do número, ele pode continuar fora dela: cortado.
async function leEtiqueta(N, img) {
  const r = { cii: '', tipo: '', carga: '', cortado: false };
  for (const b of barras(img)) {
    const cima = Math.sin(b.t) > 0 ? Math.PI : 0;   // quase sempre a linha se lê de baixo para cima
    for (const giro of [cima, cima + Math.PI]) {
      const t = b.t + giro, tb = b.b + giro, onde = (u, v) => ({ cx: b.cx + u * b.w * Math.cos(t) - v * b.h * Math.sin(tb), cy: b.cy + u * b.w * Math.sin(t) + v * b.h * Math.cos(tb) });
      // de u0 a u1, em comprimentos do código a partir do meio dele; alto e sobe, em alturas das barras
      const le = async (u0, u1, alto, sobe, larga) => {
        const m = await linha(N, img, { ...onde((u0 + u1) / 2, sobe - (1 + alto) / 2), t, b: tb, w: (u1 - u0) * b.w, h: alto * b.h }, 0, 1280, larga);
        return { ...m, ...daFaixa(m.t), em: k => u0 + m.pos[k] * (u1 - u0) };
      };
      const a = await le(-1, .8, 1.25, 0, 1); if (a.onde < 0 && !(a.tipo && a.carga)) continue;
      r.tipo = a.tipo; r.carga = a.carga; if (a.onde < 0) return r;
      const u0 = a.em(a.onde) - .05, u1 = Math.max(u0 + .67, a.em(a.t.length - 1) + .2), x = await le(u0, u1, 1.4, .04, 1), y = x.firme ? await le(u0, u1, 1.2, -.06, 1.3) : x;
      if (!y.firme || x.cii !== y.cii) return r;
      const { cx, cy } = onde(y.em(y.t.length - 1) + .055, -.6); if (cx < 2 || cy < 2 || cx > img.width - 3 || cy > img.height - 3) r.cortado = true; else r.cii = y.cii;
      return r;
    }
  }
  return r;
}
// A validade vem em letra grande no meio da etiqueta: "ABR - 2027". Procura o texto na imagem inteira e lê do maior para o menor.
async function leValidade(N, img, lado) {
  const p = prepara(img, lado), s = await N.det.run({ [N.det.inputNames[0]]: new N.ort.Tensor('float32', p.dados, [1, 3, p.H, p.W]) }), t0 = performance.now();
  const cx = caixas(s[N.det.outputNames[0]].data, p).filter(c => c.w < 14 * c.h).sort((a, b) => b.h - a.h);
  for (const c of cx) {
    const m = await linha(N, img, c), v = validade(m.t); if (v && m.conf > .7) return v;
    if (performance.now() - t0 > 1500) break;
  }
  return '';
}

onmessage = async ({ data: m }) => {
  try {
    let r = null;
    if (m.op === 'abre') await (m.parte === 'numeros' ? abreNumeros() : abreCodigos());
    else if (m.op === 'codigos') r = await leCodigos(m.img);
    else if (m.op === 'etiqueta') r = await leEtiqueta(await abreNumeros(), m.img);
    else if (m.op === 'validade') r = await leValidade(await abreNumeros(), m.img, m.lado);
    postMessage({ op: 'pronto', id: m.id, r });
  } catch (e) { postMessage({ op: 'erro', id: m.id, erro: String(e && e.message || e) }); }
};
