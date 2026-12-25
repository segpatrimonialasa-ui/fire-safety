// Leitor do extintor: código do cartão (QR), código de barras da etiqueta e números escritos.
// Roda separado da tela, para os botões não travarem enquanto lê.
import { readBarcodes, prepareZXingModule } from './zxing/reader/index.js';
import { prepara, caixas, recorta, texto, entende } from './numeros.js';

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

const FORMATOS = ['QRCode', 'Code128', 'Code39', 'ITF', 'Codabar', 'DataMatrix', 'EAN13'];
const OPC = { formats: FORMATOS, tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 4 };

// Gira a foto em tons de cinza. O código da etiqueta é uma faixa baixa e comprida: torto mais de 6 graus,
// nenhuma linha reta passa por todas as barras. Por isso o leitor tenta também alguns ângulos.
function gira(img, graus) {
  const t = graus * Math.PI / 180, co = Math.cos(t), se = Math.sin(t), w = img.width, h = img.height, d = img.data, o = new Uint8ClampedArray(w * h * 4), cx = w / 2, cy = h / 2;
  for (let y = 0, k = 0; y < h; y++) for (let x = 0; x < w; x++, k += 4) {
    const X = (x - cx) * co - (y - cy) * se + cx, Y = (x - cx) * se + (y - cy) * co + cy, x0 = X | 0, y0 = Y | 0; o[k + 3] = 255;
    if (X < 0 || Y < 0 || x0 >= w - 1 || y0 >= h - 1) { o[k] = o[k + 1] = o[k + 2] = 128; continue; }
    const i = (y0 * w + x0) * 4, j = i + w * 4, fx = X - x0, fy = Y - y0, g = q => (d[q] * 77 + d[q + 1] * 150 + d[q + 2] * 29) >> 8;
    o[k] = o[k + 1] = o[k + 2] = (g(i) * (1 - fx) + g(i + 4) * fx) * (1 - fy) + (g(j) * (1 - fx) + g(j + 4) * fx) * fy;
  }
  return { data: o, width: w, height: h };
}
async function leCodigos(img, giros) {
  await abreCodigos();
  for (const g of giros || [0]) {
    const q = g ? gira(img, g) : img, r = await readBarcodes(new ImageData(q.data, q.width, q.height), OPC), l = r.filter(z => z.isValid && z.text);
    if (l.length) return l.map(z => ({ t: z.text, f: String(z.format), p: g ? null : z.position }));
  }
  return [];
}

async function linha(N, img, c, giro) {
  const p = recorta(img, c, giro), s = await N.rec.run({ [N.rec.inputNames[0]]: new N.ort.Tensor('float32', p.dados, [1, 3, p.A, p.W]) }), o = s[N.rec.outputNames[0]];
  return texto(o.data, o.dims[1], o.dims[2], N.letras);
}
async function leNumeros(img, { lado = 736, ate = 2500, tudo = false } = {}) {
  const N = await abreNumeros(), t0 = performance.now(), p = prepara(img, lado), s = await N.det.run({ [N.det.inputNames[0]]: new N.ort.Tensor('float32', p.dados, [1, 3, p.H, p.W]) });
  const cx = caixas(s[N.det.outputNames[0]].data, p), t1 = performance.now(), l = []; let e = entende(l);
  // Frases compridas ficam por último; entre as outras, primeiro as de letra maior e as que estão em pé (a faixa do CII)
  const peso = c => (c.w / c.h > 22 ? 0 : 1) * c.h * (Math.abs(c.t) > .8 ? 1.6 : 1); cx.sort((a, b) => peso(b) - peso(a));
  for (const c of cx) {
    if (!tudo && l.length && ((e.cii && e.validade) || performance.now() - t1 > ate)) break;
    let m = await linha(N, img, c, 0);
    // texto em pé ou de cabeça para baixo: tenta o outro sentido e fica com o melhor
    if (Math.abs(c.t) > .8 ? m.conf < .93 : m.conf < .6) { const v = await linha(N, img, c, Math.PI); if (v.conf * Math.min(v.t.length, 6) > m.conf * Math.min(m.t.length, 6)) m = v; }
    if (m.t && m.conf > .5) { l.push({ ...m, cx: c.cx, cy: c.cy, w: c.w, h: c.h, a: c.t }); e = entende(l); }
  }
  return { linhas: l, ...e, ms: { acha: Math.round(t1 - t0), le: Math.round(performance.now() - t1), caixas: cx.length } };
}

onmessage = async ({ data: m }) => {
  try {
    let r = null;
    if (m.op === 'abre') await (m.parte === 'numeros' ? abreNumeros() : abreCodigos());
    else if (m.op === 'codigos') r = await leCodigos(m.img, m.giros);
    else if (m.op === 'numeros') r = await leNumeros(m.img, m.op2);
    postMessage({ op: 'pronto', id: m.id, r });
  } catch (e) { postMessage({ op: 'erro', id: m.id, erro: String(e && e.message || e) }); }
};
