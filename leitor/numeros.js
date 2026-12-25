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

// Recorta a linha inclinada e a deita com 48 de altura (tensor BGR).
export function recorta(img, c, giro = 0) {
  const t = c.t + giro, co = Math.cos(t), se = Math.sin(t), A = 48, L = Math.max(48, Math.min(640, Math.round(c.w / c.h * A / 8) * 8)), W = Math.max(160, L), n = W * A, o = new Float32Array(3 * n), d = img.data, w = img.width, h = img.height, ex = c.w / L, ey = c.h / A;
  const am = Math.max(1, Math.min(4, Math.round(ey)));  // amostras por ponto, para não perder traço fino quando a letra é grande
  for (let y = 0; y < A; y++) for (let x = 0; x < L; x++) {
    let r = 0, g = 0, b = 0;
    for (let q = 0; q < am * am; q++) {
      const u = (x + ((q % am) + .5) / am) * ex - c.w / 2, v = (y + (((q / am) | 0) + .5) / am) * ey - c.h / 2;
      let X = c.cx + u * co - v * se - .5, Y = c.cy + u * se + v * co - .5;
      X = X < 0 ? 0 : X > w - 1.001 ? w - 1.001 : X; Y = Y < 0 ? 0 : Y > h - 1.001 ? h - 1.001 : Y;
      const x0 = X | 0, y0 = Y | 0, fx = X - x0, fy = Y - y0, i = (y0 * w + x0) * 4, j = i + w * 4, a0 = (1 - fx) * (1 - fy), a1 = fx * (1 - fy), a2 = (1 - fx) * fy, a3 = fx * fy;
      r += d[i] * a0 + d[i + 4] * a1 + d[j] * a2 + d[j + 4] * a3; g += d[i + 1] * a0 + d[i + 5] * a1 + d[j + 1] * a2 + d[j + 5] * a3; b += d[i + 2] * a0 + d[i + 6] * a1 + d[j + 2] * a2 + d[j + 6] * a3;
    }
    const k = y * W + x, f = am * am * 127.5; o[k] = b / f - 1; o[k + n] = g / f - 1; o[k + 2 * n] = r / f - 1;
  }
  return { dados: o, W, A };
}

// Da saída da rede para o texto: melhor letra de cada coluna, sem repetição nem vazio.
export function texto(sai, T, C, letras) {
  let s = '', ant = 0, soma = 0, n = 0, min = 1;
  for (let i = 0; i < T; i++) {
    let m = 0, v = -1; for (let j = 0; j < C; j++) { const q = sai[i * C + j]; if (q > v) { v = q; m = j; } }
    if (m && m !== ant) { s += letras[m]; soma += v; n++; if (v < min) min = v; }
    ant = m;
  }
  return { t: s.trim(), conf: n ? soma / n : 0, min: n ? min : 0 };
}

const MES = 'JAN FEV MAR ABR MAI JUN JUL AGO SET OUT NOV DEZ'.split(' ');
const num = s => s.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');

// Entende as linhas lidas: número do LE, CII, tipo, carga e validade.
export function entende(linhas) {
  const r = { le: null, cii: null, tipo: null, carga: null, validade: null, nivel3: null, soltos: [] };
  const L = linhas.filter(l => l.conf > .55 && l.t).map(l => ({ ...l, u: l.t.toUpperCase().replace(/²/g, '2') }));
  const poe = (k, v, c) => { if (!r[k] || c > r[k].conf) r[k] = { v, conf: c }; };
  for (const l of L) {
    let m;
    if ((m = l.u.match(/C[I1L|!]{2}\s*[:;.\-]*\s*([0-9OISB]{3,6})(?![0-9])/))) poe('cii', String(+num(m[1])), l.min);
    if ((m = l.u.match(/(?:^|[^A-Z])L\s?E\s*[:;.\-]*\s*([0-9OISB]{1,4})(?![0-9A-Z])/)) && !/KG/.test(l.u)) poe('le', String(+num(m[1])), l.min);
    if ((m = l.u.match(/(JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|N[O0]V|DEZ)[A-Z]*\s*[-\/.: ]*\s*(20[2-4]\d)/))) poe('validade', `${String(MES.indexOf(m[1].replace('0', 'O')) + 1).padStart(2, '0')}/${m[2]}`, l.min);
    else if ((m = l.u.match(/(?:^|\D)(0[1-9]|1[0-2])\s*[\/.\-]\s*(20[2-4]\d)(?!\d)/))) poe('validade', `${m[1]}/${m[2]}`, l.min);
    else if ((m = l.u.match(/^\D{0,2}(20[2-4]\d)\D{0,2}$/))) poe('nivel3', m[1], l.min);
    if (/C[O0]\s?2/.test(l.u)) poe('tipo', 'CO²', l.conf); else if ((m = l.u.match(/P[QO0]S?\s*(ABC|BC)/))) poe('tipo', m[1] === 'ABC' ? 'Pó ABC' : 'Pó BC', l.conf); else if (/\bP[QO0]S\b/.test(l.u)) poe('tipo', 'Pó', l.conf); else if (/AGUA|\bAP\b/.test(l.u)) poe('tipo', 'Água', l.conf);
    if ((m = l.u.match(/(?:^|\D)(\d{1,3})\s*(KG|L)(?![A-Z])/))) poe('carga', `${+m[1]} ${m[2] === 'KG' ? 'kg' : 'L'}`, l.conf);
  }
  // rótulo numa caixa e número em outra: o número mais perto, à direita ou logo abaixo
  const nums = L.filter(l => /^[^A-Z]{0,2}\d{1,6}[^A-Z0-9]{0,2}$/.test(l.u) && !/^20[2-4]\d$/.test(l.u.replace(/\D/g, '')));
  for (const [k, re, lim] of [['cii', /^\W*C[I1L|!]{2}\W*$/, [3, 6]], ['le', /^\W*L\s?E\W*$/, [1, 4]]]) if (!r[k]) for (const a of L.filter(l => re.test(l.u))) {
    let m = null, md = 1e9; for (const b of nums) { const dx = b.cx - a.cx, dy = b.cy - a.cy, q = b.u.replace(/\D/g, ''); if (q.length < lim[0] || q.length > lim[1]) continue; const d = Math.hypot(dx, dy); if (d < md && d < 6 * Math.max(a.h, b.h) + a.w) { md = d; m = b; } }
    if (m) poe(k, String(+m.u.replace(/\D/g, '')), m.min);
  }
  r.soltos = nums.map(l => ({ v: String(+l.u.replace(/\D/g, '')), conf: l.min }));
  return r;
}
