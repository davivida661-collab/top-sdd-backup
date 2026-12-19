'use strict';
// Testes do TOP-SDD: capacidade, lixeira, versões, biblioteca, pastas
// inteligentes, favoritos, saúde do índice, catálogo e perfis de velocidade.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { IndexStore, PASTA_LIXEIRA, PASTA_VERSOES, PASTA_INTELIGENTE } = require('../src/index-store');
const { DriveServer, CAPACIDADE } = require('../src/webdav');
const biblioteca = require('../src/biblioteca');
const { mesclarIndices } = require('../src/sync');
const { Pastas } = require('../src/pastas');
const { TelegramStorage, CHANNEL_TITLE } = require('../src/telegram');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'top-sdd-test-'));
const pedir = (port, method, p, { body, headers } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: encodeURI(p), headers }, (res) => {
    const ch = [];
    res.on('data', (c) => ch.push(c));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(ch).toString('utf8'), headers: res.headers }));
  });
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});

(async () => {
  // ---- índice: estatísticas, batch, .bak e compatibilidade ----
  const dir = tmp();
  const index = new IndexStore(path.join(dir, 'indice.json'));
  index.mkdirp('/Filmes', true);
  index.putFile('/Filmes/ação 2026.mp4', { size: 100, parts: [{ msgId: 1, size: 100 }] });
  index.putFile('/Filmes/copia.mp4', { size: 100, parts: [{ msgId: 1, size: 100 }] });
  index.putFile('/foto praia.jpg', { size: 50, parts: [{ msgId: 2, size: 50 }] });
  let st = index.stats();
  assert.strictEqual(st.files, 3);
  assert.strictEqual(st.bytes, 250, 'bytes lógicos contam cópias');
  assert.strictEqual(st.totalBytes, 150, 'bytes no Telegram não contam mensagem compartilhada 2x');
  assert.strictEqual(index.toJSON().app, 'top-sdd');
  assert.strictEqual(index.toJSON().compat, 'xerife-teledisco');
  index.saveNow();
  index.putFile('/novo.txt', { size: 3, parts: [{ msgId: 3, size: 3 }] });
  index.saveNow();
  assert.ok(fs.existsSync(path.join(dir, 'indice.json.bak')), 'índice mantém .bak');
  fs.writeFileSync(path.join(dir, 'indice.json'), '{corrompido');
  const recuperado = new IndexStore(path.join(dir, 'indice.json'));
  assert.strictEqual(recuperado.load(), true, 'load recupera do .bak');
  assert.ok(recuperado.get('/foto praia.jpg'));
  console.log('OK: índice TOP-SDD, estatísticas únicas e recuperação pelo .bak');

  // ---- biblioteca: busca, favoritos, análise, saúde, catálogo, inteligentes ----
  const busca = biblioteca.buscar(index, { texto: 'acao filme' });
  assert.strictEqual(busca.total, 1, 'busca ignora acento e aceita vários termos');
  assert.strictEqual(biblioteca.buscar(index, { categoria: 'Fotos' }).total, 1);
  biblioteca.alternarFavorito(index, '/foto praia.jpg');
  assert.strictEqual(biblioteca.buscar(index, { favoritos: true }).total, 1);
  const analise = biblioteca.analisar(index);
  assert.strictEqual(analise.favoritos, 1);
  assert.ok(analise.categorias.some((c) => c.nome === 'Vídeos' && c.arquivos === 2));
  assert.strictEqual(analise.compartilhados, 1);
  assert.strictEqual(analise.economiaCompartilhada, 100);
  assert.strictEqual(biblioteca.verificar(index).ok, true);
  assert.ok(biblioteca.catalogo(index, 'csv').includes('foto praia.jpg'));
  assert.strictEqual(JSON.parse(biblioteca.catalogo(index, 'json')).app, 'top-sdd');
  const inteligente = biblioteca.reconstruirInteligente(index);
  assert.ok(inteligente.arquivos >= 3);
  assert.ok(index.get(`${PASTA_INTELIGENTE}/Fotos/foto praia.jpg`));
  assert.ok(index.get(`${PASTA_INTELIGENTE}/Favoritos/foto praia.jpg`));
  assert.ok(index.get(`${PASTA_INTELIGENTE}/Maiores/Filmes/ação 2026.mp4`));
  st = index.stats();
  assert.strictEqual(st.files, 4, 'pastas inteligentes não inflam a contagem principal');
  assert.ok(st.inteligente.files > 0);
  console.log('OK: biblioteca, favoritos, catálogo, saúde e pastas inteligentes');

  // favoritos mesclam entre computadores
  const local = index.toJSON();
  const remoto = JSON.parse(JSON.stringify(local));
  remoto.meta.favoritos = { '/filmes/copia.mp4': { path: '/Filmes/copia.mp4', on: true, at: Date.now() + 1000 } };
  const mesclado = mesclarIndices(null, local, remoto);
  assert.strictEqual(mesclado.json.app, 'top-sdd');
  assert.ok(mesclado.json.meta.favoritos['/foto praia.jpg'].on);
  assert.ok(mesclado.json.meta.favoritos['/filmes/copia.mp4'].on);
  console.log('OK: favoritos e marca top-sdd na mesclagem entre PCs');

  // pastas internas nunca viram canal
  const pastas = new Pastas({ index, log: () => {}, tg: null });
  assert.strictEqual(pastas.topo(`${PASTA_LIXEIRA}/x.txt`), null);
  assert.strictEqual(pastas.topo(`${PASTA_VERSOES}/x.txt`), null);
  assert.strictEqual(pastas.topo(`${PASTA_INTELIGENTE}/Fotos/x.jpg`), null);
  assert.strictEqual(pastas.topo('/Filmes/x.mp4'), '/Filmes');
  console.log('OK: pastas internas protegidas de virar canal');

  // ---- WebDAV: 1 EB, versões, lixeira e Depth infinity ----
  assert.strictEqual(CAPACIDADE, 1024 ** 6);
  assert.strictEqual(CHANNEL_TITLE, 'TOP-SDD');
  const dir2 = tmp();
  const idx2 = new IndexStore(path.join(dir2, 'indice.json'));
  let proxMsg = 100;
  const apagadas = [];
  const dados = new Map();
  const storage = {
    novoEnvio({ tamanho }) {
      const partes = [];
      return {
        async escrever(buf) { partes.push(Buffer.from(buf)); },
        async concluir() {
          const buf = Buffer.concat(partes);
          const msgId = proxMsg++;
          dados.set(msgId, buf);
          return { msgId, size: buf.length };
        },
        cancelar() {},
      };
    },
    async *readRange(part, start, end) { yield dados.get(part.msgId).subarray(start, end + 1); },
    async deleteMessages(ids) { apagadas.push(...ids); ids.forEach((id) => dados.delete(id)); },
  };
  const server = new DriveServer({ index: idx2, storage, partSize: 4 });
  const port = await server.listen(0);
  try {
    let r = await pedir(port, 'PROPFIND', '/', { headers: { Depth: '0' } });
    assert.strictEqual(r.status, 207);
    assert.ok(r.body.includes('<D:displayname>TOP-SDD</D:displayname>'));
    assert.ok(r.body.includes(`<D:quota-available-bytes>${CAPACIDADE}</D:quota-available-bytes>`), 'capacidade de 1 EB');

    r = await pedir(port, 'PUT', '/doc.txt', { body: 'versao um', headers: { 'Content-Length': '9' } });
    assert.ok([201, 204].includes(r.status), 'PUT inicial: ' + r.status);
    assert.strictEqual(idx2.get('/doc.txt').parts.length, 3, 'parte pequena configurável divide o arquivo');
    r = await pedir(port, 'PUT', '/doc.txt', { body: 'versao dois!', headers: { 'Content-Length': '12' } });
    assert.ok([201, 204].includes(r.status));
    const versoes = idx2.descendentes(PASTA_VERSOES).filter((n) => n.type === 'file');
    assert.strictEqual(versoes.length, 1, 'substituir guarda a versão anterior');
    assert.strictEqual(versoes[0].size, 9);
    assert.deepStrictEqual(apagadas, [], 'versão guardada não apaga mensagens do Telegram');

    r = await pedir(port, 'DELETE', '/doc.txt');
    assert.strictEqual(r.status, 204);
    assert.strictEqual(idx2.get('/doc.txt'), null);
    const lixo = idx2.descendentes(PASTA_LIXEIRA).filter((n) => n.type === 'file');
    assert.strictEqual(lixo.length, 1, 'apagar move para a lixeira');
    assert.deepStrictEqual(apagadas, [], 'lixeira não apaga mensagens do Telegram');

    r = await pedir(port, 'DELETE', lixo[0].path);
    assert.strictEqual(r.status, 204);
    assert.ok(apagadas.length > 0, 'apagar dentro da lixeira é definitivo');

    await pedir(port, 'MKCOL', '/Pasta');
    await pedir(port, 'PUT', '/Pasta/a.txt', { body: 'abc', headers: { 'Content-Length': '3' } });
    r = await pedir(port, 'PROPFIND', '/', { headers: { Depth: 'infinity' } });
    assert.ok(r.body.includes('/Pasta/a.txt'), 'Depth infinity lista descendentes');
  } finally {
    await server.close();
  }
  console.log('OK: WebDAV 1 EB, partes, versões, lixeira e Depth infinity');

  // ---- perfis de velocidade ----
  const tg = new TelegramStorage({ apiId: 12345, apiHash: '0123456789abcdef0123456789abcdef', session: '', velocidade: 'turbo' });
  assert.strictEqual(tg.uploadParalelo, 12);
  assert.strictEqual(tg.downloadParalelo, 8);
  tg.setVelocidade('maximo');
  assert.strictEqual(tg.uploadParalelo, 16);
  tg.setVelocidade('qualquer-coisa');
  assert.strictEqual(tg.velocidade, 'equilibrado');
  await tg.disconnect().catch(() => {});
  console.log('OK: perfis de velocidade');

  console.log('\nTODOS OS TESTES TOP-SDD PASSARAM');
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });
