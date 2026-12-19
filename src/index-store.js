'use strict';
// Índice da unidade: árvore de pastas/arquivos -> mensagens do Telegram.
// Guardado em JSON local e com backup no próprio canal (ver telegram.js).
const fs = require('fs');
const path = require('path');

function norm(p) {
  p = String(p || '/').replace(/\\/g, '/');
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}
const keyOf = (p) => norm(p).toLowerCase(); // Windows: nomes sem diferenciar maiúsculas
const parentOf = (p) => { const n = norm(p); const i = n.lastIndexOf('/'); return i <= 0 ? '/' : n.slice(0, i); };
const baseOf = (p) => { const n = norm(p); return n.slice(n.lastIndexOf('/') + 1); };
/** Identifica a mensagem de uma parte: "tdc:12" (canal principal), "c123:45" (canal), "self:9" (Mensagens Salvas)... */
const tagParte = (pt) => (pt.chat ? (pt.chat.type === 'self' ? 'self' : (pt.chat.type === 'channel' ? 'c' : pt.chat.type === 'chat' ? 'g' : 'u') + pt.chat.id) + ':' + pt.msgId : 'tdc:' + pt.msgId);

// Pastas reservadas do TOP-SDD. Elas vivem no índice, mas nunca viram canal
// privado nem entram nas estatísticas principais como se fossem arquivos novos.
const PASTA_LIXEIRA = '/TOP-SDD Lixeira';
const PASTA_VERSOES = '/TOP-SDD Versões';
const PASTA_INTELIGENTE = '/TOP-SDD Inteligente';
const PASTAS_INTERNAS = [PASTA_LIXEIRA, PASTA_VERSOES, PASTA_INTELIGENTE];
const topoDe = (p) => { const seg = norm(p).split('/')[1]; return seg ? '/' + seg : '/'; };
const ehInterno = (p) => PASTAS_INTERNAS.some((r) => keyOf(topoDe(p)) === keyOf(r));
const ehTopoInterno = (p) => PASTAS_INTERNAS.some((r) => keyOf(p) === keyOf(r));
const carimbo = (t = Date.now()) => {
  const d = new Date(t); const z = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}-${z(d.getMinutes())}-${z(d.getSeconds())}-${z(d.getMilliseconds(), 3)}`;
};

class IndexStore {
  constructor(file) {
    this.file = file;
    this.nodes = new Map();   // key -> node
    this.children = new Map(); // key da pasta -> Set(key filho)
    this.rev = 0;
    this.onChange = null;
    this._saveTimer = null;
    this._batch = 0;
    this._batchDirty = false;
    this._reset();
  }

  _reset() {
    this.nodes.clear(); this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  load() {
    for (const f of [this.file, this.file + '.bak']) {
      try {
        const data = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!data || !Array.isArray(data.nodes)) continue;
        this.fromJSON(data);
        return true;
      } catch {}
    }
    return false;
  }

  fromJSON(data) {
    this._reset();
    this.rev = data.rev || 0;
    this.meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
    const list = (data.nodes || []).filter((n) => n && typeof n.path === 'string' && (n.type === 'file' || n.type === 'dir'))
      .slice().sort((a, b) => a.path.length - b.path.length);
    for (const n of list) {
      if (n.path === '/') continue;
      n.path = norm(n.path);
      if (n.type === 'file') { n.size = Math.max(0, Number(n.size) || 0); n.parts = Array.isArray(n.parts) ? n.parts : []; }
      this._insert(n);
    }
  }

  toJSON() {
    return { app: 'top-sdd', compat: 'xerife-teledisco', version: 1, rev: this.rev, savedAt: Date.now(), nodes: [...this.nodes.values()], meta: this.meta };
  }

  _insert(node) {
    const k = keyOf(node.path);
    const pk = keyOf(parentOf(node.path));
    if (!this.nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this.nodes.set(k, node);
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    if (this._batch > 0) { this._batchDirty = true; return; }
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 500);
    if (this.onChange) this.onChange();
  }

  /** Agrupa muitas mudanças (sincronização/pastas inteligentes) num salvamento só. */
  batch(fn) {
    this._batch++;
    try { return fn(); }
    finally {
      this._batch--;
      if (this._batch === 0 && this._batchDirty) { this._batchDirty = false; this.changed(); }
    }
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.toJSON()));
    // Mantém a versão anterior como .bak: se faltar energia no meio, o load() recupera.
    try { if (fs.existsSync(this.file)) fs.renameSync(this.file, this.file + '.bak'); } catch {}
    fs.renameSync(tmp, this.file);
  }

  get(p) { return this.nodes.get(keyOf(p)) || null; }

  list(p) {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this.nodes.get(k)).filter(Boolean);
  }

  mkdirp(p, silent) {
    const n = norm(p);
    if (n === '/') return this.nodes.get('/');
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('Existe um arquivo com esse nome'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    if (!silent) this.changed(); else this.rev++;
    return node;
  }

  mkdir(p) {
    const n = norm(p);
    if (this.get(n)) throw Object.assign(new Error('Já existe'), { code: 'EEXIST' });
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Pasta pai não existe'), { code: 'ENOENT' });
    const node = this.mkdirp(n, true);
    this.changed();
    return node;
  }

  /** Grava/atualiza arquivo. Retorna as partes antigas (para apagar no Telegram se ficarem órfãs). */
  putFile(p, { size, parts, mtime }) {
    const n = norm(p);
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Pasta pai não existe'), { code: 'ENOENT' });
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('É uma pasta'), { code: 'EISDIR' });
    const now = Date.now();
    const node = { path: old ? old.path : n, type: 'file', size, parts, mtime: mtime || now, ctime: old ? old.ctime : now };
    if (old) this.nodes.set(keyOf(n), node); else this._insert(node);
    this.changed();
    return old ? old.parts || [] : [];
  }

  /** Remove arquivo ou pasta (recursivo). Retorna todas as partes removidas. */
  remove(p) {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('Não pode apagar a raiz'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('Não encontrado'), { code: 'ENOENT' });
    const removed = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
      else removed.push(...(nd.parts || []));
      this.nodes.delete(key);
      this.children.delete(key);
    };
    walk(k);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  /** Move/renomeia. Só mexe no índice: nada é reenviado ao Telegram. */
  move(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Origem não existe'), { code: 'ENOENT' });
    const dst = norm(to);
    if (keyOf(dst) === keyOf(from) && src.path === dst) return [];
    if ((keyOf(dst) + '/').startsWith(keyOf(from) + '/') && keyOf(dst) !== keyOf(from)) {
      throw Object.assign(new Error('Não pode mover para dentro de si mesmo'), { code: 'EINVAL' });
    }
    const parent = this.get(parentOf(dst));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Pasta destino não existe'), { code: 'ENOENT' });
    let removed = [];
    const existing = this.get(dst);
    if (existing && keyOf(dst) !== keyOf(from)) {
      if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    // coleta subárvore
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      items.push(nd);
      if (nd.type === 'dir') for (const c of this.children.get(key) || []) walk(c);
    };
    const srcKey = keyOf(from);
    walk(srcKey);
    const srcPath = src.path;
    // remove da árvore
    for (const nd of items) { this.nodes.delete(keyOf(nd.path)); this.children.delete(keyOf(nd.path)); }
    this.children.get(keyOf(parentOf(srcPath)))?.delete(srcKey);
    // reinsere com novo caminho (pais antes dos filhos)
    for (const nd of items) {
      nd.path = dst + nd.path.slice(srcPath.length);
      this._insert(nd);
    }
    this.changed();
    return removed;
  }

  copy(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Origem não existe'), { code: 'ENOENT' });
    const dst = norm(to);
    let removed = [];
    if (this.get(dst)) {
      if (!overwrite) throw Object.assign(new Error('Destino existe'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const srcPath = src.path;
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      items.push(nd);
      if (nd.type === 'dir') for (const c of this.children.get(key) || []) walk(c);
    };
    walk(keyOf(from));
    for (const nd of items) {
      const copy = JSON.parse(JSON.stringify(nd));
      copy.path = dst + nd.path.slice(srcPath.length);
      this._insert(copy); // cópia compartilha as mesmas mensagens (sem reenviar)
    }
    this.changed();
    return removed;
  }

  /** Mensagens ainda usadas por algum arquivo (cópias compartilham mensagens). Conjunto de tagParte. */
  usedTags() {
    const s = new Set();
    for (const n of this.nodes.values()) if (n.type === 'file') for (const pt of n.parts || []) s.add(tagParte(pt));
    return s;
  }

  /** Caminho livre: "foto.jpg", "foto (2).jpg", ... */
  caminhoLivre(p) {
    const n = norm(p);
    if (!this.get(n)) return n;
    const ext = path.posix.extname(n);
    const base = ext ? n.slice(0, n.length - ext.length) : n;
    for (let i = 2; ; i++) { const c = `${base} (${i})${ext}`; if (!this.get(c)) return c; }
  }

  descendentes(p) {
    const out = [];
    const walk = (k) => {
      for (const ck of this.children.get(k) || []) {
        const nd = this.nodes.get(ck);
        if (!nd) continue;
        out.push(nd);
        if (nd.type === 'dir') walk(ck);
      }
    };
    walk(keyOf(p));
    return out;
  }

  /** Move um arquivo/pasta para a lixeira (ou outra pasta interna), preservando o caminho original. */
  arquivar(p, raiz = PASTA_LIXEIRA, quando = Date.now()) {
    const n = norm(p);
    if (!this.get(n)) throw Object.assign(new Error('Não encontrado'), { code: 'ENOENT' });
    if (ehInterno(n)) throw Object.assign(new Error('Já está numa pasta interna do TOP-SDD'), { code: 'EINVAL' });
    const destino = this.caminhoLivre(`${raiz}/${carimbo(quando)}${n}`);
    this.mkdirp(parentOf(destino), true);
    this.move(n, destino, false);
    return destino;
  }

  stats() {
    let files = 0, dirs = 0, bytes = 0, totalFiles = 0, totalDirs = 0;
    const internas = {
      lixeira: { files: 0, bytes: 0 },
      versoes: { files: 0, bytes: 0 },
      inteligente: { files: 0, bytes: 0 },
    };
    const unicas = new Map(); // tag da mensagem -> tamanho (cópias/versões não contam 2x no Telegram)
    for (const n of this.nodes.values()) {
      if (n.type === 'file') {
        totalFiles++;
        for (const pt of n.parts || []) if (!unicas.has(tagParte(pt))) unicas.set(tagParte(pt), Number(pt.size) || 0);
        const topo = keyOf(topoDe(n.path));
        if (topo === keyOf(PASTA_LIXEIRA)) { internas.lixeira.files++; internas.lixeira.bytes += n.size || 0; }
        else if (topo === keyOf(PASTA_VERSOES)) { internas.versoes.files++; internas.versoes.bytes += n.size || 0; }
        else if (topo === keyOf(PASTA_INTELIGENTE)) { internas.inteligente.files++; internas.inteligente.bytes += n.size || 0; }
        else { files++; bytes += n.size || 0; }
      } else {
        totalDirs++;
        if (!ehInterno(n.path)) dirs++;
      }
    }
    let totalBytes = 0;
    for (const v of unicas.values()) totalBytes += v;
    return {
      files, dirs: Math.max(0, dirs - 1), bytes,
      totalFiles, totalDirs: Math.max(0, totalDirs - 1), totalBytes,
      ...internas,
    };
  }
}

module.exports = { IndexStore, norm, keyOf, parentOf, baseOf, tagParte, topoDe, ehInterno, ehTopoInterno, carimbo, PASTA_LIXEIRA, PASTA_VERSOES, PASTA_INTELIGENTE, PASTAS_INTERNAS };
