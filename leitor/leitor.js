// Leitor do QR do cartão da parede. Roda separado da tela, para os botões não travarem enquanto lê.
import { readBarcodes, prepareZXingModule } from './zxing/reader/index.js';

let pronto = null;
function abre() {
  return pronto ??= (async () => {
    const r = await fetch(new URL('zxing/reader/zxing_reader.wasm', import.meta.url).href); if (!r.ok) throw new Error('Arquivo do leitor não chegou (' + r.status + ')');
    await prepareZXingModule({ overrides: { wasmBinary: await r.arrayBuffer() }, fireImmediately: true });
  })().catch(e => { pronto = null; throw e; });
}

onmessage = async ({ data: { id, img } }) => {
  try {
    await abre();
    const r = await readBarcodes(new ImageData(img.data, img.width, img.height), { formats: ['QRCode'], tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 4 });
    postMessage({ id, r: r.filter(z => z.isValid && z.text).map(z => z.text) });
  } catch (e) { postMessage({ id, erro: String(e && e.message || e) }); }
};
