'use strict';
// Servidor WebDAV local (127.0.0.1) que expõe o índice + Telegram como sistema de arquivos.
// O rclone (com WinFsp) monta este servidor como letra de unidade no Windows.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, parentOf, baseOf, tagParte: tagMsg, ehInterno, ehTopoInterno, carimbo, PASTA_LIXEIRA, PASTA_VERSOES } = require('./index-store');

const PART_SIZE = 1900 * 1024 * 1024; // abaixo do limite de 2 GB por arquivo do Telegram
const FAKE_TOTAL = 1024 ** 6; // 1 EB (1024x o 1 PB antigo): o Windows mostra a unidade como "infinita"

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const hrefOf = (p, isDir) => {
  const enc = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
};

const MIME = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.json': 'application/json', '.xml': 'application/xml', '.csv': 'text/csv',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/opus',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.rar': 'application/vnd.rar', '.7z': 'application/x-7z-compressed',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.epub': 'application/epub+zip', '.apk': 'application/vnd.android.package-archive', '.iso': 'application/x-iso9660-image',
};

const tagParte = (x) => (x.chat ? `${x.chat.type[0]}${x.chat.id || ''}.${x.msgId}` : x.msgId);

class DriveServer {
  /**
   * @param {object} o
   * @param {import('./index-store').IndexStore} o.index
   * @param {object} o.storage  backend com uploadFile/readRange/deleteMessages
   * @param {string} [o.tmpDir] (não usado: o envio é direto, sem arquivo temporário)
   * @param {string} [o.token]  token Bearer exigido (rclone envia)
   */
  constructor({ index, storage, tmpDir, token, log, onActivity, ganchos, partSize, lixeira, versoes }) {
    this.index = index;
    this.ganchos = ganchos || {}; // canalPara, aoCriarPasta, aoMover, antesDeApagar (pastas = canais)
    this.storage = storage;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.server = null;
    this.port = 0;
    this.carenciaApagar = 2 * 60 * 1000; // versão antiga de um arquivo substituído: apaga depois de 2 min
    this.partSize = Math.max(1, Number(partSize) || PART_SIZE);
    this.lixeira = lixeira !== false;   // apagar vai para /TOP-SDD Lixeira (dá para recuperar)
    this.versoes = versoes !== false;   // substituir guarda a versão anterior em /TOP-SDD Versões
    this.active = new Map(); // id -> {type, name, done, total}
  }

  listen(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
      this.server.requestTimeout = 0;
      this.server.headersTimeout = 60000;
      this.server.keepAliveTimeout = 30000;
      this.server.on('error', reject);
      this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }

  close() { return new Promise((r) => (this.server ? this.server.close(() => r()) : r())); }

  _fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
    const code = map[e.code] || 500;
    if (code === 500) this.log('Erro:', e.stack || e.message);
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    res.end(String(e.message || e));
  }

  _track(type, name, total) {
    const id = crypto.randomBytes(4).toString('hex');
    const t = { id, type, name, done: 0, total, started: Date.now() };
    this.active.set(id, t);
    this.onActivity();
    return t;
  }
  _untrack(t) { this.active.delete(t.id); this.onActivity(); }

  _pathOf(req) {
    const u = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { p = u.pathname; }
    return norm(p);
  }

  async _handle(req, res) {
    if (this.token) {
      const auth = Buffer.from(req.headers.authorization || '');
      const esperado = Buffer.from(`Bearer ${this.token}`);
      if (auth.length !== esperado.length || !crypto.timingSafeEqual(auth, esperado)) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }); return res.end(); }
    }
    const p = this._pathOf(req);
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');
    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, p);
      case 'PROPPATCH': return this._proppatch(req, res, p);
      case 'GET': case 'HEAD': return this._get(req, res, p);
      case 'PUT': return this._put(req, res, p);
      case 'DELETE': return this._delete(req, res, p);
      case 'MKCOL': return this._mkcol(req, res, p);
      case 'MOVE': case 'COPY': return this._moveCopy(req, res, p);
      case 'LOCK': return this._lock(req, res, p);
      case 'UNLOCK': res.writeHead(204); return res.end();
      default: res.writeHead(405); return res.end();
    }
  }

  _readBody(req, limite = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const ch = []; let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > limite) { reject(Object.assign(new Error('Pedido grande demais'), { code: 'EINVAL' })); req.destroy(); return; }
        ch.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(ch).toString('utf8')));
      req.on('error', reject);
    });
  }

  _propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'TOP-SDD' : baseOf(node.path);
    let props = `<D:displayname>${esc(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const st = this.index.stats();
        const used = st.totalBytes ?? st.bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${Math.max(0, FAKE_TOTAL - used)}</D:quota-available-bytes>`;
      }
    } else {
      const ext = path.extname(node.path).toLowerCase();
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${MIME[ext] || 'application/octet-stream'}</D:getcontenttype><D:getetag>"${(node.parts || []).map(tagParte).join('-')}-${node.size}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${esc(hrefOf(node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : (String(req.headers.depth || '').toLowerCase() === 'infinity' ? Infinity : 1);
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node);
    if (depth > 0 && node.type === 'dir') {
      const filhos = depth === Infinity ? this.index.descendentes(p) : this.index.list(p);
      for (const c of filhos) xml += this._propXml(c);
      if (this.ganchos.aoListar) { try { this.ganchos.aoListar(filhos.filter((c) => c.type === 'file')); } catch {} }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    const body = await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    // Aceita (e ignora) propriedades do Windows, respondendo OK para cada uma
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)].map((m) => m[1]).filter((n) => !['propertyupdate', 'set', 'prop', 'remove'].includes(n));
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async _get(req, res, p) {
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') {
      const items = this.index.list(p).map((c) => `<li><a href="${esc(hrefOf(c.path, c.type === 'dir'))}">${esc(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${esc(node.path)}</h3><ul>${items}</ul>`);
    }
    const size = node.size || 0;
    let start = 0, end = size - 1, status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1] === '') { start = Math.max(size - Number(m[2]), 0); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }
    if ((node.parts || []).some((x) => x.cx) && this.ganchos.podeAbrirCifrado && !this.ganchos.podeAbrirCifrado()) {
      this.log('Arquivo cifrado sem a senha neste PC:', node.path, '(digite a senha em Opções > Criptografia)');
      res.writeHead(403); return res.end('Arquivo cifrado: falta a senha de criptografia neste PC');
    }
    const ext = path.extname(node.path).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime).toUTCString(),
      ETag: `"${(node.parts || []).map(tagParte).join('-')}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    const t = this._track('baixando', baseOf(node.path), end - start + 1);
    let aborted = false;
    res.on('close', () => { aborted = true; });
    try {
      let partStart = 0;
      for (const part of node.parts) {
        const partEnd = partStart + part.size - 1;
        if (partEnd >= start && partStart <= end) {
          const s = Math.max(start, partStart) - partStart;
          const e = Math.min(end, partEnd) - partStart;
          for await (const buf of this.storage.readRange(part, s, e)) {
            if (aborted) break;
            t.done += buf.length;
            if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); }
            if (!res.write(buf)) await new Promise((r) => { const ok = () => { res.off('drain', ok); res.off('close', ok); r(); }; res.on('drain', ok); res.on('close', ok); });
          }
        }
        if (aborted) break;
        partStart += part.size;
      }
      res.end();
    } catch (e) {
      this.log('Falha ao ler', node.path, e.message);
      res.destroy(e);
    } finally { this._untrack(t); }
  }

  async _put(req, res, p) {
    if (p === '/') { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') { await this._readBody(req, Infinity); res.writeHead(409); return res.end('Pasta pai não existe'); }
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { await this._readBody(req, Infinity); res.writeHead(405); return res.end(); }

    // Envio direto: o que chega da unidade vai na hora para o Telegram, sem passar por arquivo no disco.
    // Arquivos acima de 1,9 GB viram várias mensagens (limite de 2 GB por arquivo do Telegram).
    const name = baseOf(p);
    const cl = req.headers['content-length'];
    const total = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : null;
    const nPartes = total !== null ? Math.max(1, Math.ceil(total / this.partSize)) : null;
    const chave = this.ganchos.chaveCifra ? this.ganchos.chaveCifra() : null;
    const parts = [];
    const t = this._track('enviando', name, total || 0);
    let ref = null, envio = null, noEnvio = 0, enviadoAntes = 0;
    try {
      ref = this.ganchos.canalPara ? await this.ganchos.canalPara(p) : null;
      const abrir = () => {
        const i = parts.length;
        const tam = total !== null ? Math.min(this.partSize, total - i * this.partSize) : null;
        const multi = nPartes === null ? null : nPartes > 1;
        const nomeTg = chave ? `${crypto.randomBytes(8).toString('hex')}.sdd` : (multi || (multi === null && i > 0) ? `${name}.parte${String(i + 1).padStart(3, '0')}` : name);
        envio = this.storage.novoEnvio({ nome: nomeTg, tamanho: tam, ref, cifrar: chave, onProgress: (n) => { t.done = enviadoAntes + n; if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); } } });
        noEnvio = 0;
      };
      const fechar = async () => {
        const i = parts.length;
        const caption = chave ? '🔒 TOP-SDD (arquivo cifrado)' : `📁 ${p}${nPartes > 1 || (nPartes === null && i > 0) ? ` (parte ${i + 1}${nPartes ? '/' + nPartes : ''})` : ''}`;
        const r = await envio.concluir(caption);
        enviadoAntes += r.size;
        const x = ref ? { msgId: r.msgId, size: r.size, chat: ref, dono: true } : { msgId: r.msgId, size: r.size };
        if (r.cx) x.cx = r.cx;
        parts.push(x);
        envio = null;
      };
      let fim = false;
      req.on('aborted', () => { fim = true; });
      for await (let chunk of req) {
        while (chunk.length) {
          if (!envio) abrir();
          const take = Math.min(chunk.length, this.partSize - noEnvio);
          await envio.escrever(chunk.subarray(0, take));
          noEnvio += take;
          chunk = chunk.subarray(take);
          if (noEnvio >= this.partSize) await fechar();
        }
      }
      if (fim || req.aborted) throw new Error('Envio cancelado');
      if (envio && noEnvio > 0) await fechar();
      const recebido = parts.reduce((a, x) => a + x.size, 0);
      if (total !== null && recebido !== total) throw new Error(`Envio incompleto (${recebido} de ${total} bytes)`);
    } catch (e) {
      if (envio) envio.cancelar();
      // desfaz o que já subiu
      if (parts.length) this.storage.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      this._untrack(t);
      throw e;
    }
    this._untrack(t);

    // grava no índice; a versão anterior vai para /TOP-SDD Versões (ou é apagada se ninguém mais usa)
    const size = parts.reduce((a, x) => a + x.size, 0);
    if (this.versoes && existing && existing.type === 'file' && (existing.size || 0) > 0 && (existing.parts || []).length && !ehInterno(p)) {
      try {
        const destino = this.index.caminhoLivre(`${PASTA_VERSOES}${p}/${carimbo()} - ${name}`);
        this.index.mkdirp(parentOf(destino), true);
        this.index.putFile(destino, { size: existing.size, parts: JSON.parse(JSON.stringify(existing.parts)), mtime: existing.mtime || Date.now() });
        this.log(`Versão anterior guardada em ${destino}`);
      } catch (e) { this.log('Não consegui guardar a versão anterior:', e.message); }
    }
    const old = this.index.putFile(p, { size, parts });
    const seg = Math.max((Date.now() - t.started) / 1000, 0.1);
    this.log(`Enviado ao Telegram: ${p} (${(size / 1048576).toFixed(1).replace('.', ',')} MB em ${Math.round(seg)} s${chave ? ', cifrado' : ''})`);
    await this._deleteOrphans(old, this.carenciaApagar);
    res.writeHead(existing ? 204 : 201);
    res.end();
  }

  /**
   * Apaga do Telegram as mensagens que nenhum arquivo usa mais. Com 'carencia' (ms), espera antes:
   * se alguém ainda está lendo a versão antiga (ou dois envios do mesmo arquivo se cruzaram), nada quebra.
   */
  async _deleteOrphans(parts, carencia) {
    if (!parts || !parts.length) return;
    if (carencia) { const t = setTimeout(() => this._deleteOrphans(parts).catch(() => {}), carencia); if (t.unref) t.unref(); return; }
    const used = this.index.usedTags();
    // apaga só mensagens dos canais do TOP-SDD (principal e pastas); conversas importadas nunca são apagadas
    const grupos = new Map();
    for (const x of parts) {
      if (x.chat && !x.dono) continue;
      if (used.has(tagMsg(x))) continue;
      const k = x.chat ? JSON.stringify(x.chat) : '';
      if (!grupos.has(k)) grupos.set(k, new Set());
      grupos.get(k).add(x.msgId);
    }
    for (const [k, ids] of grupos) {
      try { await this.storage.deleteMessages([...ids], k ? JSON.parse(k) : null); } catch (e) { this.log('Não consegui apagar mensagens antigas', e.message); }
    }
  }

  async _delete(req, res, p) {
    if (!this.index.get(p)) { res.writeHead(204); return res.end(); } // apagar de novo não é erro
    const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(p) : false;
    // Lixeira: fora das pastas internas e das pastas-canal (que já são preservadas),
    // apagar só move para /TOP-SDD Lixeira. Apagar dentro dela é definitivo.
    if (this.lixeira && !manter && !ehInterno(p) && !ehTopoInterno(p)) {
      const destino = this.index.arquivar(p, PASTA_LIXEIRA);
      this.log(`Movido para a lixeira: ${p} -> ${destino}`);
      res.writeHead(204);
      return res.end();
    }
    const removed = this.index.remove(p);
    if (!manter) await this._deleteOrphans(removed);
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.index.get(p)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(p);
    if (this.ganchos.aoCriarPasta) this.ganchos.aoCriarPasta(p);
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Sem Destination'); }
    let dest;
    try { dest = norm(decodeURIComponent(new URL(destHeader, 'http://x').pathname)); } catch { res.writeHead(400); return res.end(); }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.index.get(dest);
    const removed = req.method === 'MOVE' ? this.index.move(p, dest, overwrite) : this.index.copy(p, dest, overwrite);
    await this._deleteOrphans(removed);
    if (this.ganchos.aoMover) this.ganchos.aoMover(p, dest, req.method === 'COPY');
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.index.get(p)) {
      // Windows cria arquivo vazio com LOCK antes do PUT
      const parent = this.index.get(parentOf(p));
      if (parent && parent.type === 'dir') this.index.putFile(p, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }
}

module.exports = { DriveServer, PART_SIZE, FAKE_TOTAL, CAPACIDADE: FAKE_TOTAL };
