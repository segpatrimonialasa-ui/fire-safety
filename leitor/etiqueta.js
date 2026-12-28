// A etiqueta da recarregadora traz tudo numa linha só, em pé, encostada no código de barras:
//   Tipo: CO2 - 06 KG | Cil.: 13080
// O código de barras guarda o número da própria etiqueta, não o do extintor. Mas ele se acha fácil, mesmo sem ser lido,
// e mostra onde está a linha e em que ângulo. Este arquivo acha as barras e endireita o que está ao lado delas.

// Endireita um pedaço da imagem: centro (cx, cy), w de comprimento na direção t, h de altura; sai com W pontos de largura.
// Vista de lado, a etiqueta colada no cilindro fica enviesada: b é a direção em que a letra fica em pé, quando não é a perpendicular.
export function pedaco(img, { cx, cy, t, b: tb = t, w, h }, W) {
  const e = w / W, H = Math.max(1, Math.round(h / e)), o = new Uint8ClampedArray(W * H * 4), co = Math.cos(t), se = Math.sin(t), vx = -Math.sin(tb), vy = Math.cos(tb), d = img.data, iw = img.width, ih = img.height, am = Math.max(1, Math.min(3, Math.round(e)));
  for (let y = 0, k = 0; y < H; y++) for (let x = 0; x < W; x++, k += 4) {
    let r = 0, g = 0, b = 0;
    for (let q = 0; q < am * am; q++) {
      const u = (x + ((q % am) + .5) / am) * e - w / 2, v = (y + (((q / am) | 0) + .5) / am) * e - h / 2, X = cx + u * co + v * vx - .5, Y = cy + u * se + v * vy - .5, x0 = Math.floor(X), y0 = Math.floor(Y);
      if (x0 < 0 || y0 < 0 || x0 >= iw - 1 || y0 >= ih - 1) { r += 128; g += 128; b += 128; continue; } // fora da foto: cinza
      const fx = X - x0, fy = Y - y0, i = (y0 * iw + x0) * 4, j = i + iw * 4, a0 = (1 - fx) * (1 - fy), a1 = fx * (1 - fy), a2 = (1 - fx) * fy, a3 = fx * fy;
      r += d[i] * a0 + d[i + 4] * a1 + d[j] * a2 + d[j + 4] * a3; g += d[i + 1] * a0 + d[i + 5] * a1 + d[j + 1] * a2 + d[j + 5] * a3; b += d[i + 2] * a0 + d[i + 6] * a1 + d[j + 2] * a2 + d[j + 6] * a3;
    }
    o[k] = r / am / am; o[k + 1] = g / am / am; o[k + 2] = b / am / am; o[k + 3] = 255;
  }
  return { data: o, width: W, height: H };
}

// Tons de cinza, com o lado maior em `lado` no máximo (média dos pontos vizinhos).
function cinza(img, lado) {
  const e = Math.max(1, Math.max(img.width, img.height) / lado), W = (img.width / e) | 0, H = (img.height / e) | 0, o = new Float32Array(W * H), d = img.data, w = img.width, n = Math.max(1, Math.round(e));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const x0 = Math.min(w - n, (x * e) | 0), y0 = Math.min(img.height - n, (y * e) | 0); let s = 0;
    for (let b = 0; b < n; b++) for (let a = 0, i = ((y0 + b) * w + x0) * 4; a < n; a++, i += 4) s += d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29;
    o[y * W + x] = s / (256 * n * n);
  }
  return { d: o, W, H, e };
}

// Onde a imagem varia numa direção só, num trecho comprido, há um código de barras. Devolve os candidatos, do mais forte ao mais fraco:
// centro, direção em que as barras se sucedem (t), comprimento nela (w) e altura das barras (h), em pontos da imagem.
// Procura em dois tamanhos: de perto as barras são largas demais para o tamanho que serve de longe.
export function barras(img, tamanhos = [1200, 600]) {
  const C = 4, L = [];
  for (const lado of tamanhos) {
    const { d, W, H, e } = cinza(img, lado), cw = (W / C) | 0, ch = (H / C) | 0, n = cw * ch, xx = new Float32Array(n), yy = new Float32Array(n), xy = new Float32Array(n);
    for (let y = 1; y < ch * C - 1; y++) for (let x = 1, i = y * W + 1; x < cw * C - 1; x++, i++) {
      const a = (2 * (d[i + 1] - d[i - 1]) + d[i + 1 - W] - d[i - 1 - W] + d[i + 1 + W] - d[i - 1 + W]) / 4, b = (2 * (d[i + W] - d[i - W]) + d[i + W - 1] - d[i - W - 1] + d[i + W + 1] - d[i - W + 1]) / 4, k = ((y / C) | 0) * cw + ((x / C) | 0); xx[k] += a * a; yy[k] += b * b; xy[k] += a * b;
    }
    // cada célula olha também as oito vizinhas; o chiado da imagem, que existe até onde não há nada, é descontado
    const A = new Float32Array(n), B = new Float32Array(n), E = new Float32Array(n), bom = new Uint8Array(n), area = C * C * 9;
    for (let y = 1; y < ch - 1; y++) for (let x = 1; x < cw - 1; x++) {
      let a = 0, b = 0, c = 0; for (let j = -1; j < 2; j++) for (let i = -1; i < 2; i++) { const k = (y + j) * cw + x + i; a += xx[k]; b += yy[k]; c += xy[k]; }
      const k = y * cw + x; A[k] = a - b; B[k] = 2 * c; E[k] = a + b;
    }
    const O = E.slice().sort(), chiado = O[(n * .25) | 0], min = chiado + Math.max(25 * area, .5 * chiado);
    for (let k = 0; k < n; k++) bom[k] = E[k] > min && Math.hypot(A[k], B[k]) > .5 * (E[k] - chiado) ? 1 : 0;
    const fila = new Int32Array(n), R = 2;   // junta células a até dois passos: entre uma letra e outra do código há um vão
    for (let s = 0; s < n; s++) {
      if (bom[s] !== 1) continue;
      let a = 0, b = 0, sa = 0, sb = 0; fila[b++] = s; bom[s] = 2;
      while (a < b) {
        const k = fila[a++]; sa += A[k]; sb += B[k]; const m = Math.hypot(sa, sb), x = k % cw, y = (k / cw) | 0;
        for (let j = Math.max(0, y - R); j <= Math.min(ch - 1, y + R); j++) for (let i = Math.max(0, x - R); i <= Math.min(cw - 1, x + R); i++) { const q = j * cw + i; if (bom[q] === 1 && (A[q] * sa + B[q] * sb) > .85 * m * Math.hypot(A[q], B[q])) { bom[q] = 2; fila[b++] = q; } }
      }
      if (b < 16) continue;
      // tb: a direção em que a imagem varia (de uma barra para a outra); t: a direção em que o código se estende
      let mx = 0, my = 0, qx = 0, qy = 0, qq = 0; for (let i = 0; i < b; i++) { mx += fila[i] % cw; my += (fila[i] / cw) | 0; } mx /= b; my /= b;
      for (let i = 0; i < b; i++) { const x = (fila[i] % cw) - mx, y = ((fila[i] / cw) | 0) - my; qx += x * x; qy += y * y; qq += x * y; }
      let t = Math.atan2(2 * qq, qx - qy) / 2; const tb = Math.atan2(sb, sa) / 2; if (Math.cos(t - tb) < 0) t += Math.PI;
      if (Math.cos(t - tb) < .8) continue;
      const co = Math.cos(t), se = Math.sin(t), vx = -Math.sin(tb), vy = Math.cos(tb), D = co * vy - se * vx, U = new Float32Array(b), V = new Float32Array(b);
      for (let i = 0; i < b; i++) { const x = (fila[i] % cw) - mx, y = ((fila[i] / cw) | 0) - my; U[i] = (x * vy - y * vx) / D; V[i] = (co * y - se * x) / D; }
      U.sort(); V.sort(); const p = (O, f) => O[Math.min(b - 1, (b * f) | 0)], u0 = p(U, .01), u1 = p(U, .99), v0 = p(V, .05), v1 = p(V, .95), w = u1 - u0 + 1, h = v1 - v0 + 1, u = (u0 + u1) / 2, v = (v0 + v1) / 2, cheio = b / (w * h);
      if (w < 2.5 * h || h < 2 || cheio < (w > 6 * h ? .2 : .4)) continue;
      const f = C * e; L.push({ cx: (mx + .5 + u * co + v * vx) * f, cy: (my + .5 + u * se + v * vy) * f, t, b: tb, w: w * f, h: h * f, nota: w * f * Math.min(1, cheio) * Math.min(1, h * f / 30), lado });
    }
  }
  // Só fica o que, endireitado, tem as mesmas barras de cima a baixo. Com pouca luz aparece um trecho do código: dele se chega às pontas.
  const O = []; let vistos = 0;
  for (const c of L.sort((a, b) => b.nota - a.nota)) {
    if (O.length === 3 || vistos === 10) break; if (O.some(q => dentro(q, c))) continue; vistos++;
    let m = confere(img, c); if (m) { const x = estende(img, m); if (x.w > 1.15 * m.w) m = confere(img, x) || m; }
    if (m && m.w > 4 * m.h) O.push(m);
  }
  return O.sort((a, b) => Math.min(12, b.w / b.h) * b.w - Math.min(12, a.w / a.h) * a.w);
}
// c está em cima do código q, já achado
function dentro(q, c) { const x = c.cx - q.cx, y = c.cy - q.cy; return Math.abs(x * Math.cos(q.t) + y * Math.sin(q.t)) < .6 * q.w && Math.abs(-x * Math.sin(q.t) + y * Math.cos(q.t)) < 1.2 * q.h; }
const luz = q => { const n = q.width, H = q.height, o = new Float32Array(n * H); for (let i = 0, k = 0; i < o.length; i++, k += 4) o[i] = (q.data[k] * 77 + q.data[k + 1] * 150 + q.data[k + 2] * 29) / 256; return o; };

// Segue a faixa para os dois lados enquanto a metade de cima das barras for igual à de baixo.
function estende(img, r) {
  const P = 10, e = Math.max(1, r.h / 14), w = Math.min(9 * r.w, 26 * r.h) + r.w, W = Math.min(1400, Math.round(w / e)), p = pedaco(img, { ...r, w, h: .8 * r.h }, W), H = p.height, L = luz(p), n = (W / P) | 0, m = H >> 1, bom = [];
  if (m < 2) return r;
  const cima = new Float32Array(W), baixo = new Float32Array(W); for (let x = 0; x < W; x++) { for (let y = 0; y < m; y++) { cima[x] += L[y * W + x] / m; baixo[x] += L[(H - 1 - y) * W + x] / m; } }
  const mede = (a, b) => { let ma = 0, mb = 0; for (let x = a; x < b; x++) { ma += cima[x]; mb += baixo[x]; } ma /= b - a; mb /= b - a; let aa = 0, bb = 0, ab = 0; for (let x = a; x < b; x++) { const u = cima[x] - ma, v = baixo[x] - mb; aa += u * u; bb += v * v; ab += u * v; } return { igual: ab / Math.sqrt(aa * bb + 1), forca: Math.sqrt(Math.max(0, ab) / (b - a)) }; };
  const c0 = Math.max(0, Math.round((W - r.w / e) / 2)), c1 = Math.min(W, Math.round((W + r.w / e) / 2)), base = mede(c0, c1).forca;
  for (let k = 0; k < n; k++) { const q = mede(Math.max(0, k * P - 6), Math.min(W, (k + 1) * P + 6)); bom.push(q.igual > .55 && q.forca > .3 * base); }
  let a = (c0 / P) | 0, b = Math.min(n - 1, (c1 / P) | 0); const anda = (k, d) => { let u = k, falta = 0; for (let j = k + d; j >= 0 && j < n && falta < 3; j += d) if (bom[j]) { u = j; falta = 0; } else falta++; return u; };
  a = anda(a, -1); b = anda(b, 1); const u0 = Math.min(c0, a * P), u1 = Math.max(c1, (b + 1) * P), u = ((u0 + u1) / 2 - W / 2) * e;
  return { ...r, cx: r.cx + u * Math.cos(r.t), cy: r.cy + u * Math.sin(r.t), w: (u1 - u0) * e };
}

// Endireita o candidato e compara cada linha de pontos com o desenho médio das barras: num código, todas são iguais.
// Acerta também onde ele começa e termina na altura, e a inclinação.
function confere(img, c) {
  const W = 360;
  let r = { ...c };
  for (let vez = 0; vez < 2; vez++) {
    const h = Math.max(3.4 * r.h, 24 * r.w / W), p = pedaco(img, { ...r, h }, W), H = p.height, L = luz(p), T = 3, lados = [];
    for (let s = 0; s < T; s++) {
      const a = Math.round(W * s / T), b = Math.round(W * (s + 1) / T), n = b - a, meio = Math.max(1, Math.round(H * r.h / h * .22)), m = new Float32Array(n);
      for (let y = Math.max(0, (H >> 1) - meio); y <= Math.min(H - 1, (H >> 1) + meio); y++) for (let x = 0; x < n; x++) m[x] += L[y * W + a + x];
      const igual = new Float32Array(H); let mm = 0; for (const v of m) mm += v / n; let sm = 0; for (const v of m) sm += (v - mm) ** 2;
      for (let y = 0; y < H; y++) { let q = 0, sq = 0, x1 = 0; for (let x = 0; x < n; x++) q += L[y * W + a + x] / n; for (let x = 0; x < n; x++) { const v = L[y * W + a + x] - q; sq += v * v; x1 += v * (m[x] - mm); } igual[y] = x1 / Math.sqrt(sq * sm + 1); }
      let y0 = H >> 1, y1 = H >> 1; while (y0 > 0 && igual[y0 - 1] > .6) y0--; while (y1 < H - 1 && igual[y1 + 1] > .6) y1++;
      let soma = 0; for (let y = y0; y <= y1; y++) soma += igual[y]; lados.push({ y0, y1, nota: soma / (y1 - y0 + 1), alto: y1 - y0 + 1 });
    }
    const e = r.w / W, med = f => lados.map(f).sort((a, b) => a - b)[T >> 1], nota = med(l => l.nota), y0 = med(l => l.y0), y1 = med(l => l.y1 + 1), dy = ((lados[2].y0 + lados[2].y1) - (lados[0].y0 + lados[0].y1)) / 2 * e;
    if (nota < .75 || (y1 - y0) * e < 5) return null;
    const v = ((y0 + y1) / 2 - H / 2) * e, g = Math.abs(dy) < .8 * r.h ? Math.atan2(dy, r.w * (T - 1) / T) : 0;
    r = { ...r, cx: r.cx - v * Math.sin(r.b), cy: r.cy + v * Math.cos(r.b), t: r.t + g, h: (y1 - y0) * e, igual: nota };
  }
  return r;
}
