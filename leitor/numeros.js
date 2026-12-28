// Acha as linhas de texto numa imagem e lê cada uma. Tudo roda no aparelho.
// det.onnx e rec.onnx: PP-OCRv4 (PaddleOCR, licença Apache 2.0), reduzidos a letras e números.

const MED = [0.485, 0.456, 0.406], DP = [0.229, 0.224, 0.225];

// Reduz a imagem (RGBA) para caber em `lado`, com média de área, e devolve o tensor BGR.
export function prepara(img, lado) {
  const e = Math.min(1, lado / Math.max(img.width, img.height));
  const W = Math.max(32, Math.round(img.width * e / 32) * 32), H = Math.max(32, Math.round(img.height * e / 32) * 32);
  const out = new Float32Array(3 * W * H), sx = img.width / W, sy = img.height / H, d = img.data, n = W * H;
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * sx)));
      let r = 0, g = 0, b = 0, c = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0, i = (yy * img.width + x0) * 4; xx < x1; xx++, i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; c++; }
      const o = y * W + x;
      out[o] = (b / c / 255 - MED[0]) / DP[0]; out[o + n] = (g / c / 255 - MED[1]) / DP[1]; out[o + 2 * n] = (r / c / 255 - MED[2]) / DP[2];
    }
  }
  return { dados: out, W, H, sx, sy };
}

// Retângulo de menor área em volta dos pontos (casco convexo e varredura das arestas).
function menorRetangulo(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const vira = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const meio = l => { const h = []; for (const p of l) { while (h.length > 1 && vira(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
  const c = meio(pts).concat(meio(pts.slice().reverse()));
  if (c.length < 3) return null;
  let m = null;
  for (let i = 0; i < c.length; i++) {
    const a = c[i], b = c[(i + 1) % c.length], t = Math.atan2(b[1] - a[1], b[0] - a[0]), co = Math.cos(t), se = Math.sin(t);
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const p of c) { const x = p[0] * co + p[1] * se, y = -p[0] * se + p[1] * co; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (!m || w * h < m.area) { const mx = (x0 + x1) / 2, my = (y0 + y1) / 2; m = { area: w * h, w, h, t, cx: mx * co - my * se, cy: mx * se + my * co }; }
  }
  // o lado comprido é a linha do texto; ângulo entre -90 e 90 graus
  if (m.h > m.w * 1.15) { [m.w, m.h] = [m.h, m.w]; m.t += Math.PI / 2; }
  while (m.t > Math.PI / 2 + 1e-6) m.t -= Math.PI;
  while (m.t <= -Math.PI / 2 + 1e-6) m.t += Math.PI;
  return m;
}

// Do mapa de probabilidade para as caixas de texto, em pontos da imagem original.
export function caixas(mapa, p, { corte = 0.3, nota = 0.5, folga = 1.7, max = 40 } = {}) {
  const { W, H, sx, sy } = p, visto = new Uint8Array(W * H), fila = new Int32Array(W * H), l = [];
  for (let s = 0; s < W * H; s++) {
    if (visto[s] || mapa[s] < corte) continue;
    let a = 0, b = 0, soma = 0; fila[b++] = s; visto[s] = 1; const borda = [];
    while (a < b) {
      const k = fila[a++], x = k % W, y = (k / W) | 0; soma += mapa[k]; let livre = 0;
      if (x > 0) { const q = k - 1; if (mapa[q] >= corte) { if (!visto[q]) { visto[q] = 1; fila[b++] = q; } } else livre = 1; } else livre = 1;
      if (x < W - 1) { const q = k + 1; if (mapa[q] >= corte) { if (!visto[q]) { visto[q] = 1; fila[b++] = q; } } else livre = 1; } else livre = 1;
      if (y > 0) { const q = k - W; if (mapa[q] >= corte) { if (!visto[q]) { visto[q] = 1; fila[b++] = q; } } else livre = 1; } else livre = 1;
      if (y < H - 1) { const q = k + W; if (mapa[q] >= corte) { if (!visto[q]) { visto[q] = 1; fila[b++] = q; } } else livre = 1; } else livre = 1;
      if (livre) borda.push([x, y]);
    }
    if (b < 12 || soma / b < nota) continue;
    const m = menorRetangulo(borda); if (!m || m.h < 2.5) continue;
    const d = m.w * m.h * folga / (2 * (m.w + m.h));
    l.push({ cx: (m.cx + .5) * sx, cy: (m.cy + .5) * sy, w: (m.w + 2 * d) * sx, h: (m.h + 2 * d) * sy, t: m.t, nota: soma / b });
  }
  return l.sort((a, b) => b.h * b.w - a.h * a.w).slice(0, max);
}

// Recorta a linha inclinada e a deita com 48 de altura (tensor BGR). c.b: a direção da letra em pé, quando a linha está enviesada.
// larga estica na horizontal: com mais espaço entre elas, letras repetidas (88) não viram uma só.
export function recorta(img, c, giro = 0, max = 640, larga = 1) {
  const t = c.t + giro, tb = (c.b ?? c.t) + giro, co = Math.cos(t), se = Math.sin(t), vx = -Math.sin(tb), vy = Math.cos(tb), A = 48, L = Math.max(48, Math.min(max, Math.round(c.w / c.h * A * larga / 8) * 8)), W = Math.max(160, L), n = W * A, o = new Float32Array(3 * n), d = img.data, w = img.width, h = img.height, ex = c.w / L, ey = c.h / A;
  const am = Math.max(1, Math.min(4, Math.round(ey)));  // amostras por ponto, para não perder traço fino quando a letra é grande
  for (let y = 0; y < A; y++) for (let x = 0; x < L; x++) {
    let r = 0, g = 0, b = 0;
    for (let q = 0; q < am * am; q++) {
      const u = (x + ((q % am) + .5) / am) * ex - c.w / 2, v = (y + (((q / am) | 0) + .5) / am) * ey - c.h / 2;
      let X = c.cx + u * co + v * vx - .5, Y = c.cy + u * se + v * vy - .5;
      X = X < 0 ? 0 : X > w - 1.001 ? w - 1.001 : X; Y = Y < 0 ? 0 : Y > h - 1.001 ? h - 1.001 : Y;
      const x0 = X | 0, y0 = Y | 0, fx = X - x0, fy = Y - y0, i = (y0 * w + x0) * 4, j = i + w * 4, a0 = (1 - fx) * (1 - fy), a1 = fx * (1 - fy), a2 = (1 - fx) * fy, a3 = fx * fy;
      r += d[i] * a0 + d[i + 4] * a1 + d[j] * a2 + d[j + 4] * a3; g += d[i + 1] * a0 + d[i + 5] * a1 + d[j + 1] * a2 + d[j + 5] * a3; b += d[i + 2] * a0 + d[i + 6] * a1 + d[j + 2] * a2 + d[j + 6] * a3;
    }
    const k = y * W + x, f = am * am * 127.5; o[k] = b / f - 1; o[k + n] = g / f - 1; o[k + 2 * n] = r / f - 1;
  }
  return { dados: o, W, A };
}

// Da saída da rede para o texto: melhor letra de cada coluna, sem repetição nem vazio. pos = onde cada letra está na linha, de 0 a 1.
export function texto(sai, T, C, letras) {
  let s = '', ant = 0, soma = 0, n = 0, min = 1; const pos = [];
  for (let i = 0; i < T; i++) {
    let m = 0, v = -1; for (let j = 0; j < C; j++) { const q = sai[i * C + j]; if (q > v) { v = q; m = j; } }
    if (m && m !== ant) { s += letras[m]; pos.push((i + .5) / T); soma += v; n++; if (v < min) min = v; }
    ant = m;
  }
  const a = s.length - s.trimStart().length; s = s.trim();
  return { t: s, conf: n ? soma / n : 0, min: n ? min : 0, pos: pos.slice(a, a + s.length) };
}

const MES = 'JAN FEV MAR ABR MAI JUN JUL AGO SET OUT NOV DEZ'.split(' ');
const num = s => s.replace(/[OoQ]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');

// A linha da etiqueta da recarregadora: "Tipo: CO2 - 06 KG | Cil.: 13080". Devolve o que deu para entender dela.
// firme = havia ponto ou dois-pontos entre "Cil" e o número; sem isso não dá para saber se um 1 é do número ou é a letra L.
export function daFaixa(t) {
  const u = t.toUpperCase().replace(/²/g, '2'), c = /C[I1L|!J]{1,2}([\s.:;,\-]*)([0-9OQISB]{1,7})(?![0-9A-Z])\W{0,2}$/.exec(u), a = (c ? u.slice(0, c.index) : u).replace(/^\W*T?[I1L|]?P[O0Q]\s*[:.;]?\s*/, ''); // sem a palavra "Tipo"
  const k = /(\d{1,2}(?:[.,]\d)?)[\s.]*(KG|L(?:TS?|ITROS?)?(?=[\s|I1!\/.,]*$))/.exec(a), kg = k ? parseFloat(k[1].replace(',', '.')) : 0;
  const tipo = /C[O0Q]\s?2/.test(a) ? 'CO²' : /[A4][B8][CG]/.test(a) ? 'ABC' : /[B8][CG]/.test(a) ? 'BC' : /[AÁ]GUA|(?:^|[^A-Z])AP(?![A-Z])/.test(a) ? 'AP' : /PQS|P[OÓ]/.test(a) ? 'Pó' : '';
  return { onde: c ? c.index : -1, cii: c ? String(+num(c[2])) : '', firme: !!c && /[.:;,]/.test(c[1]), tipo, carga: kg ? `${kg} ${k[2] === 'KG' ? 'kg' : 'L'}` : '' };
}

// Mês e ano: "ABR - 2027" ou "04/2027". Devolve 04/2027, ou vazio.
export function validade(t) {
  const u = t.toUpperCase(); let m = /(JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|N[O0]V|DEZ)[A-Z]*\s*[-\/.: ]*\s*(20[2-4]\d)(?!\d)/.exec(u);
  if (m) return `${String(MES.indexOf(m[1].replace('0', 'O')) + 1).padStart(2, '0')}/${m[2]}`;
  m = /(?:^|\D)(0[1-9]|1[0-2])\s*[\/.\-]\s*(20[2-4]\d)(?!\d)/.exec(u); return m ? `${m[1]}/${m[2]}` : '';
}
