'use strict';
// Biblioteca TOP-SDD: busca, estatísticas, favoritos, pastas inteligentes,
// verificação de integridade e exportação do catálogo. Tudo é calculado a
// partir do índice local: nada aqui reenvia arquivos para o Telegram.
const path = require('path');
const { baseOf, ehInterno, keyOf, norm, PASTA_INTELIGENTE, tagParte } = require('./index-store');
const { categoria } = require('./sync');

const semAcento = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const extensao = (p) => path.posix.extname(String(p || '')).slice(1).toLowerCase() || '(sem extensão)';
const favoritosDe = (index) => {
  if (!index.meta.favoritos || typeof index.meta.favoritos !== 'object') index.meta.favoritos = {};
  return index.meta.favoritos;
};
const ehFavorito = (index, p) => {
  const f = favoritosDe(index)[keyOf(p)];
  return !!(f && f.on);
};

function arquivosPrincipais(index) {
  return [...index.nodes.values()].filter((n) => n.type === 'file' && !ehInterno(n.path));
}

function resumoArquivo(index, n) {
  return {
    path: n.path,
    nome: baseOf(n.path),
    size: n.size || 0,
    mtime: n.mtime || 0,
    ctime: n.ctime || n.mtime || 0,
    categoria: categoria(n.path),
    extensao: extensao(n.path),
    partes: (n.parts || []).length,
    cifrado: (n.parts || []).some((p) => p.cx),
    favorito: ehFavorito(index, n.path),
  };
}

function analisar(index) {
  const arquivos = arquivosPrincipais(index);
  const categorias = new Map();
  const extensoes = new Map();
  const pastas = new Map();
  const porNomeTamanho = new Map();
  const porPartes = new Map();
  let bytes = 0;
  let cifrados = 0;
  let favoritos = 0;

  for (const n of arquivos) {
    const size = n.size || 0;
    bytes += size;
    if ((n.parts || []).some((p) => p.cx)) cifrados++;
    if (ehFavorito(index, n.path)) favoritos++;

    const cat = categoria(n.path);
    const c = categorias.get(cat) || { nome: cat, arquivos: 0, bytes: 0 };
    c.arquivos++; c.bytes += size; categorias.set(cat, c);

    const ext = extensao(n.path);
    const e = extensoes.get(ext) || { nome: ext, arquivos: 0, bytes: 0 };
    e.arquivos++; e.bytes += size; extensoes.set(ext, e);

    const topo = '/' + (n.path.split('/')[1] || '(raiz)');
    const pa = pastas.get(topo) || { nome: topo, arquivos: 0, bytes: 0 };
    pa.arquivos++; pa.bytes += size; pastas.set(topo, pa);

    if (size > 0) {
      const k = `${size}:${semAcento(baseOf(n.path))}`;
      if (!porNomeTamanho.has(k)) porNomeTamanho.set(k, []);
      porNomeTamanho.get(k).push(n);
    }
    if ((n.parts || []).length) {
      const k = n.parts.map(tagParte).join('|');
      if (!porPartes.has(k)) porPartes.set(k, []);
      porPartes.get(k).push(n);
    }
  }

  const ordenarMapa = (m, limite = 20) => [...m.values()]
    .sort((a, b) => b.bytes - a.bytes || b.arquivos - a.arquivos || a.nome.localeCompare(b.nome, 'pt-BR'))
    .slice(0, limite);

  const duplicados = [...porNomeTamanho.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({
      nome: baseOf(g[0].path), size: g[0].size || 0, copias: g.length,
      caminhos: g.map((n) => n.path).sort((a, b) => a.localeCompare(b, 'pt-BR')),
      bytesRepetidos: (g[0].size || 0) * (g.length - 1),
    }))
    .sort((a, b) => b.bytesRepetidos - a.bytesRepetidos)
    .slice(0, 50);

  const compartilhados = [...porPartes.values()].filter((g) => g.length > 1);
  const economiaCompartilhada = compartilhados.reduce((s, g) => s + (g[0].size || 0) * (g.length - 1), 0);

  return {
    arquivos: arquivos.length,
    bytes,
    cifrados,
    favoritos,
    categorias: ordenarMapa(categorias, 50),
    extensoes: ordenarMapa(extensoes, 30),
    pastas: ordenarMapa(pastas, 30),
    maiores: [...arquivos].sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 30).map((n) => resumoArquivo(index, n)),
    recentes: [...arquivos].sort((a, b) => (b.mtime || 0) - (a.mtime || 0)).slice(0, 30).map((n) => resumoArquivo(index, n)),
    duplicados,
    compartilhados: compartilhados.length,
    economiaCompartilhada,
  };
}

function buscar(index, opcoes = {}) {
  const texto = semAcento(opcoes.texto || '').trim();
  const termos = texto ? texto.split(/\s+/) : [];
  const cat = opcoes.categoria || '';
  const ext = String(opcoes.extensao || '').replace(/^\./, '').toLowerCase();
  const min = Math.max(0, Number(opcoes.minBytes) || 0);
  const max = Number(opcoes.maxBytes) > 0 ? Number(opcoes.maxBytes) : Infinity;
  const limite = Math.max(1, Math.min(1000, Number(opcoes.limite) || 200));
  const offset = Math.max(0, Number(opcoes.offset) || 0);

  let lista = [...index.nodes.values()].filter((n) => {
    if (n.type !== 'file') return false;
    if (!opcoes.incluirInternos && ehInterno(n.path)) return false;
    if (opcoes.favoritos && !ehFavorito(index, n.path)) return false;
    if (cat && categoria(n.path) !== cat) return false;
    if (ext && extensao(n.path) !== ext) return false;
    const size = n.size || 0;
    if (size < min || size > max) return false;
    if (termos.length) {
      const alvo = semAcento(n.path);
      if (!termos.every((t) => alvo.includes(t))) return false;
    }
    return true;
  });

  const ordem = opcoes.ordenar || 'recente';
  lista.sort((a, b) => {
    if (ordem === 'nome') return a.path.localeCompare(b.path, 'pt-BR');
    if (ordem === 'tamanho') return (b.size || 0) - (a.size || 0) || a.path.localeCompare(b.path, 'pt-BR');
    if (ordem === 'menor') return (a.size || 0) - (b.size || 0) || a.path.localeCompare(b.path, 'pt-BR');
    if (ordem === 'antigo') return (a.mtime || 0) - (b.mtime || 0);
    return (b.mtime || 0) - (a.mtime || 0) || a.path.localeCompare(b.path, 'pt-BR');
  });

  return {
    total: lista.length,
    offset,
    limite,
    itens: lista.slice(offset, offset + limite).map((n) => resumoArquivo(index, n)),
  };
}

function alternarFavorito(index, p) {
  const n = index.get(p);
  if (!n || n.type !== 'file' || ehInterno(n.path)) throw new Error('Arquivo não encontrado para favoritar.');
  const favs = favoritosDe(index);
  const k = keyOf(n.path);
  const ligado = !(favs[k] && favs[k].on);
  favs[k] = { path: n.path, on: ligado, at: Date.now() };
  index.changed();
  return { path: n.path, favorito: ligado };
}

/**
 * Recria /TOP-SDD Inteligente com atalhos do índice (as mesmas mensagens do
 * Telegram, sem ocupar espaço extra): categorias, Favoritos, Recentes e Maiores.
 * Devolve as partes removidas da versão anterior para o chamador limpar órfãs;
 * como os originais continuam usando as mensagens, nada importante é apagado.
 */
function reconstruirInteligente(index) {
  const arquivos = arquivosPrincipais(index);
  let removidas = [];
  index.batch(() => {
    if (index.get(PASTA_INTELIGENTE)) removidas = index.remove(PASTA_INTELIGENTE);
    index.mkdirp(PASTA_INTELIGENTE, true);

    const copiar = (grupo, n) => {
      const destino = index.caminhoLivre(`${PASTA_INTELIGENTE}/${grupo}${n.path}`);
      index.mkdirp(path.posix.dirname(destino), true);
      index.putFile(destino, {
        size: n.size || 0,
        parts: JSON.parse(JSON.stringify(n.parts || [])),
        mtime: n.mtime || Date.now(),
      });
    };

    for (const n of arquivos) copiar(categoria(n.path), n);
    for (const n of arquivos) if (ehFavorito(index, n.path)) copiar('Favoritos', n);
    for (const n of [...arquivos].sort((a, b) => (b.mtime || 0) - (a.mtime || 0)).slice(0, 500)) copiar('Recentes', n);
    for (const n of [...arquivos].sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, 500)) copiar('Maiores', n);
  });
  return { arquivos: arquivos.length, removidas };
}

function verificar(index) {
  const problemas = [];
  let arquivos = 0;
  let pastas = 0;
  let partes = 0;
  for (const n of index.nodes.values()) {
    if (n.path !== '/') {
      const pai = n.path.slice(0, n.path.lastIndexOf('/')) || '/';
      if (!index.get(pai)) problemas.push({ tipo: 'pai-ausente', path: n.path, detalhe: `Pasta pai ${pai} não está no índice.` });
    }
    if (n.type === 'dir') { pastas++; continue; }
    if (n.type !== 'file') { problemas.push({ tipo: 'tipo-invalido', path: n.path, detalhe: `Tipo desconhecido: ${n.type}` }); continue; }
    arquivos++;
    const ps = n.parts || [];
    partes += ps.length;
    const soma = ps.reduce((s, p) => s + (Number(p.size) || 0), 0);
    if ((n.size || 0) > 0 && !ps.length) problemas.push({ tipo: 'sem-partes', path: n.path, detalhe: 'Arquivo com tamanho, mas sem mensagens no Telegram.' });
    else if (ps.length && soma !== (n.size || 0)) problemas.push({ tipo: 'tamanho-divergente', path: n.path, detalhe: `Índice: ${n.size || 0} bytes; partes: ${soma} bytes.` });
    for (const p of ps) {
      if (!Number.isInteger(p.msgId) || p.msgId <= 0) problemas.push({ tipo: 'parte-invalida', path: n.path, detalhe: 'Uma parte está sem ID de mensagem válido.' });
      if (!(Number(p.size) >= 0)) problemas.push({ tipo: 'parte-invalida', path: n.path, detalhe: 'Uma parte está com tamanho inválido.' });
    }
  }
  for (const [k, f] of Object.entries(favoritosDe(index))) {
    if (f && f.on && !index.nodes.has(k)) problemas.push({ tipo: 'favorito-ausente', path: f.path || k, detalhe: 'Favorito aponta para um arquivo que não existe mais.' });
  }
  return {
    ok: problemas.length === 0,
    arquivos,
    pastas: Math.max(0, pastas - 1),
    partes,
    problemas: problemas.slice(0, 200),
    totalProblemas: problemas.length,
  };
}

const csvCelula = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

function catalogo(index, formato = 'csv') {
  const itens = arquivosPrincipais(index)
    .sort((a, b) => a.path.localeCompare(b.path, 'pt-BR'))
    .map((n) => resumoArquivo(index, n));
  if (String(formato).toLowerCase() === 'json') {
    return JSON.stringify({ app: 'top-sdd', geradoEm: new Date().toISOString(), total: itens.length, arquivos: itens }, null, 2);
  }
  const linhas = ['caminho;nome;tamanho_bytes;categoria;extensao;partes;cifrado;favorito;modificado_em'];
  for (const i of itens) {
    linhas.push([
      i.path, i.nome, i.size, i.categoria, i.extensao, i.partes,
      i.cifrado ? 'sim' : 'nao', i.favorito ? 'sim' : 'nao',
      i.mtime ? new Date(i.mtime).toISOString() : '',
    ].map(csvCelula).join(';'));
  }
  return '\ufeff' + linhas.join('\r\n') + '\r\n';
}

module.exports = {
  analisar, buscar, alternarFavorito, reconstruirInteligente, verificar, catalogo,
  arquivosPrincipais, resumoArquivo, ehFavorito, semAcento,
};
