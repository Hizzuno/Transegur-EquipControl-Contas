'use strict';
/**
 * EquipControl — Gestão de Contas
 * Servidor Node.js (sem Express) + SQLite.
 * - Login validado no servidor (senhas com hash scrypt, nunca vão para o navegador)
 * - Cada conta é um registro próprio no banco (vários usuários podem trabalhar ao mesmo tempo)
 * - Auditoria (logs) gravada pelo servidor
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'contas.sqlite');
const SEED_PATH = path.join(__dirname, 'seed', 'contas-seed.json');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

/* ───────────────────────── Banco de dados ───────────────────────── */
let db;
try {
  const Database = require('better-sqlite3');
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
} catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND') throw e;
  // Alternativa para ambientes sem better-sqlite3 (Node 22.5+)
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL');
  console.warn('Aviso: better-sqlite3 não encontrado; usando node:sqlite.');
}

db.exec(`
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    login TEXT NOT NULL UNIQUE,
    nome TEXT NOT NULL,
    perfil TEXT NOT NULL,
    ativo INTEGER NOT NULL DEFAULT 1,
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    ultimo_acesso TEXT,
    criado TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS contas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mes TEXT NOT NULL,
    fornecedor TEXT NOT NULL,
    nf TEXT NOT NULL DEFAULT '',
    doc TEXT NOT NULL DEFAULT '',
    parcela TEXT NOT NULL DEFAULT '',
    valor REAL,
    emissao TEXT,
    vencimento TEXT,
    venc_dia INTEGER,
    entrega TEXT NOT NULL DEFAULT '',
    situacao TEXT NOT NULL DEFAULT 'Não entregue',
    obs TEXT NOT NULL DEFAULT '',
    ordem INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT NOT NULL,
    atualizado_por TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_contas_mes ON contas(mes);
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    user TEXT, nome TEXT, perfil TEXT,
    acao TEXT NOT NULL,
    detalhe TEXT,
    ip TEXT
  );
`);

/* Migração: coluna "categoria" (Boleto de compras / Pagamento fixo mensal) */
if (!db.prepare('PRAGMA table_info(contas)').all().some((c) => c.name === 'categoria')) {
  db.exec("ALTER TABLE contas ADD COLUMN categoria TEXT NOT NULL DEFAULT ''");
}

const now = () => new Date().toISOString();
const getMeta = (k) => { const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(k); return r ? r.value : null; };
const setMeta = (k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
/* Meses ocultos: só somem da lista; as contas continuam no banco. */
const getOcultos = () => { try { const a = JSON.parse(getMeta('meses_ocultos') || '[]'); return Array.isArray(a) ? a.filter((x) => reMes.test(x)) : []; } catch (e) { return []; } };
const salvarOcultos = (l) => setMeta('meses_ocultos', JSON.stringify([...new Set(l)].sort()));
const revelarMes = (mes) => { const l = getOcultos(); if (l.includes(mes)) salvarOcultos(l.filter((x) => x !== mes)); };
const bumpRev = () => setMeta('rev', (parseInt(getMeta('rev') || '0', 10) + 1));

/* ───────────────────────── Senhas / sessões ───────────────────────── */
function hashSenha(senha, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(senha), salt, 64).toString('hex') };
}
function confereSenha(senha, salt, hash) {
  const h = crypto.scryptSync(String(senha), salt, 64);
  const b = Buffer.from(hash, 'hex');
  return b.length === h.length && crypto.timingSafeEqual(h, b);
}
const SESSION_MS = 12 * 60 * 60 * 1000;
const sessions = new Map(); // token -> { userId, exp }
const falhas = new Map();   // chave -> { n, ate }

function novaSessao(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { userId, exp: Date.now() + SESSION_MS });
  return token;
}
setInterval(() => { const t = Date.now(); for (const [k, s] of sessions) if (s.exp < t) sessions.delete(k); }, 10 * 60 * 1000).unref();

/* ───────────────────────── Dados iniciais ───────────────────────── */
function inserirConta(c, por) {
  const t = now();
  const r = db.prepare(`INSERT INTO contas
    (mes, fornecedor, categoria, nf, doc, parcela, valor, emissao, vencimento, venc_dia, entrega, situacao, obs, ordem, criado_em, atualizado_em, atualizado_por)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(c.mes, c.fornecedor, c.categoria || '', c.nf, c.doc, c.parcela, c.valor, c.emissao, c.vencimento, c.venc_dia, c.entrega, c.situacao, c.obs, c.ordem || 0, t, t, por || null);
  return Number(r.lastInsertRowid);
}

function iniciar() {
  const nUsers = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (nUsers === 0) {
    const { salt, hash } = hashSenha('Trans@3219');
    db.prepare('INSERT INTO users (login, nome, perfil, ativo, salt, hash, criado) VALUES (?,?,?,?,?,?,?)')
      .run('admin', 'Administrador', 'admin', 1, salt, hash, now());
    console.log('Usuário inicial criado: admin  (troque a senha no primeiro acesso!)');
  }
  if (!getMeta('seeded')) {
    if (db.prepare('SELECT COUNT(*) AS n FROM contas').get().n === 0 && fs.existsSync(SEED_PATH)) {
      const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
      db.exec('BEGIN');
      try { seed.forEach((c) => inserirConta(normalizar(c, true), 'importação da planilha')); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
      db.prepare('INSERT INTO logs (ts, user, nome, perfil, acao, detalhe, ip) VALUES (?,?,?,?,?,?,?)')
        .run(now(), 'sistema', 'Sistema', 'sistema', 'importar', `Importação inicial da planilha: ${seed.length} contas.`, '-');
      console.log(`Planilha importada: ${seed.length} contas.`);
    }
    setMeta('seeded', '1');
    bumpRev();
  }
  // Contas já existentes com "todo mês no dia X" são fixas mensais; as demais ficam sem categoria até serem editadas.
  if (!getMeta('categoria_inicial')) {
    db.prepare("UPDATE contas SET categoria = 'Pagamento fixo mensal' WHERE categoria = '' AND venc_dia IS NOT NULL").run();
    setMeta('categoria_inicial', '1');
    bumpRev();
  }
}

/* ───────────────────────── Validação ───────────────────────── */
const reData = /^\d{4}-\d{2}-\d{2}$/;
const reMes = /^\d{4}-(0[1-9]|1[0-2])$/;
const SITUACOES = ['Entregue', 'Não entregue'];
const CATEGORIAS = ['Boleto de compras', 'Pagamento fixo mensal'];
const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

function normalizar(b, permissivo) {
  const erro = (m) => { const e = new Error(m); e.status = 400; throw e; };
  const c = {
    mes: str(b.mes, 7),
    fornecedor: str(b.fornecedor, 120),
    categoria: CATEGORIAS.includes(b.categoria) ? b.categoria : '',
    nf: str(b.nf, 40),
    doc: str(b.doc, 40),
    parcela: str(b.parcela, 12),
    valor: null,
    emissao: null,
    vencimento: null,
    venc_dia: null,
    entrega: str(b.entrega, 160),
    situacao: SITUACOES.includes(b.situacao) ? b.situacao : 'Não entregue',
    obs: str(b.obs, 300),
    ordem: Number.isFinite(Number(b.ordem)) ? Number(b.ordem) : 0,
  };
  if (!reMes.test(c.mes)) erro('Mês inválido.');
  if (!c.fornecedor) erro('Informe a instituição / fornecedor.');
  if (b.valor !== null && b.valor !== undefined && b.valor !== '') {
    const v = Number(b.valor);
    if (!Number.isFinite(v) || v < 0 || v > 1e9) erro('Valor inválido.');
    c.valor = Math.round(v * 100) / 100;
  }
  for (const k of ['emissao', 'vencimento']) {
    if (b[k]) { if (!reData.test(b[k]) || isNaN(Date.parse(b[k]))) { if (!permissivo) erro(`Data inválida (${k}).`); } else c[k] = b[k]; }
  }
  if (b.venc_dia !== null && b.venc_dia !== undefined && b.venc_dia !== '') {
    const d = parseInt(b.venc_dia, 10);
    if (!(d >= 1 && d <= 31)) erro('Dia de vencimento inválido (1 a 31).');
    c.venc_dia = d;
  }
  if (c.venc_dia && c.vencimento) c.vencimento = null; // ou data fixa, ou dia recorrente
  return c;
}

const CAMPOS = { fornecedor: 'Instituição', categoria: 'Categoria', nf: 'Nº NF', doc: 'Nº DOC', parcela: 'Parcela', valor: 'Valor', emissao: 'Emissão',
  vencimento: 'Vencimento', venc_dia: 'Venc. mensal', entrega: 'Entrega', situacao: 'Situação', obs: 'Obs.', mes: 'Mês' };
function diff(antes, depois) {
  const out = [];
  for (const k of Object.keys(CAMPOS)) {
    const a = antes[k] == null ? '' : String(antes[k]);
    const d = depois[k] == null ? '' : String(depois[k]);
    if (a !== d) out.push(`${CAMPOS[k]}: "${a || '—'}" → "${d || '—'}"`);
  }
  return out.join('; ');
}
const descConta = (c) => `${c.fornecedor}${c.nf ? ' NF ' + c.nf : ''}${c.parcela ? ' (' + c.parcela + ')' : ''} [${c.mes}]`;

/* ───────────────────────── HTTP helpers ───────────────────────── */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function enviar(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', (ch) => { size += ch.length; if (size > 1024 * 1024) { reject(Object.assign(new Error('Corpo muito grande.'), { status: 413 })); req.destroy(); } else parts.push(ch); });
    req.on('end', () => {
      if (!parts.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); }
      catch { reject(Object.assign(new Error('JSON inválido.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const ipDe = (req) => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

function log(user, acao, detalhe, req) {
  db.prepare('INSERT INTO logs (ts, user, nome, perfil, acao, detalhe, ip) VALUES (?,?,?,?,?,?,?)')
    .run(now(), user ? user.login : '?', user ? user.nome : '?', user ? user.perfil : '?', acao, String(detalhe).slice(0, 600), req ? ipDe(req) : '-');
}

function autenticar(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = token && sessions.get(token);
  if (!s || s.exp < Date.now()) return null;
  const u = db.prepare('SELECT id, login, nome, perfil, ativo FROM users WHERE id = ?').get(s.userId);
  if (!u || !u.ativo) { sessions.delete(token); return null; }
  s.exp = Date.now() + SESSION_MS; // renova
  return { ...u, token };
}
const publico = (u) => ({ id: u.id, login: u.login, nome: u.nome, perfil: u.perfil, ativo: !!u.ativo, ultimo_acesso: u.ultimo_acesso || null });
const exige = (u, ...perfis) => { if (!u) throw Object.assign(new Error('Sessão expirada. Entre novamente.'), { status: 401 });
  if (perfis.length && !perfis.includes(u.perfil)) throw Object.assign(new Error('Sem permissão para esta ação.'), { status: 403 }); };

/* ───────────────────────── Rotas da API ───────────────────────── */
async function api(req, res, url) {
  const m = req.method;
  const p = url.pathname;

  if (p === '/api/health' && m === 'GET') return enviar(res, 200, { ok: true, banco: DB_PATH });

  if (p === '/api/login' && m === 'POST') {
    const b = await lerCorpo(req);
    const login = str(b.login, 40).toLowerCase();
    const chave = ipDe(req) + '|' + login;
    const f = falhas.get(chave);
    if (f && f.n >= 8 && f.ate > Date.now()) return enviar(res, 429, { erro: 'Muitas tentativas. Aguarde alguns minutos.' });
    const u = db.prepare('SELECT * FROM users WHERE login = ?').get(login);
    const ok = u && u.ativo && confereSenha(String(b.senha || ''), u.salt, u.hash);
    if (!ok) {
      const n = (f && f.ate > Date.now() ? f.n : 0) + 1;
      falhas.set(chave, { n, ate: Date.now() + 5 * 60 * 1000 });
      log(u || { login, nome: '?', perfil: '?' }, 'login_falha', `Tentativa de login recusada para "${login}"`, req);
      return enviar(res, 401, { erro: 'Usuário ou senha incorretos.' });
    }
    falhas.delete(chave);
    db.prepare('UPDATE users SET ultimo_acesso = ? WHERE id = ?').run(now(), u.id);
    log(u, 'login', 'Login realizado com sucesso', req);
    return enviar(res, 200, { token: novaSessao(u.id), user: publico(u) });
  }

  const user = autenticar(req);
  exige(user);

  if (p === '/api/logout' && m === 'POST') { sessions.delete(user.token); log(user, 'logout', 'Logout', req); return enviar(res, 200, { ok: true }); }
  if (p === '/api/me' && m === 'GET') return enviar(res, 200, { user: publico(user) });
  if (p === '/api/rev' && m === 'GET') return enviar(res, 200, { rev: getMeta('rev') || '0' });

  if (p === '/api/me/senha' && m === 'POST') {
    const b = await lerCorpo(req);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    if (!confereSenha(String(b.atual || ''), u.salt, u.hash)) return enviar(res, 400, { erro: 'Senha atual incorreta.' });
    if (String(b.nova || '').length < 6) return enviar(res, 400, { erro: 'A nova senha precisa de pelo menos 6 caracteres.' });
    const h = hashSenha(b.nova);
    db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(h.salt, h.hash, user.id);
    log(user, 'editar', 'Alterou a própria senha', req);
    return enviar(res, 200, { ok: true });
  }

  /* ── Contas ── */
  if (p === '/api/contas' && m === 'GET') {
    const rows = db.prepare('SELECT * FROM contas ORDER BY mes, ordem, id').all();
    return enviar(res, 200, { rev: getMeta('rev') || '0', contas: rows, ocultos: getOcultos() });
  }
  if (p === '/api/contas' && m === 'POST') {
    exige(user, 'admin', 'operador');
    const b = await lerCorpo(req);
    const c = normalizar(b);
    if (!c.categoria) return enviar(res, 400, { erro: 'Selecione a categoria da conta (Boleto de compras ou Pagamento fixo mensal).' });
    if (c.nf && !b.forcar) {
      const dup = db.prepare('SELECT id FROM contas WHERE mes = ? AND fornecedor = ? AND nf = ? AND parcela = ?').get(c.mes, c.fornecedor, c.nf, c.parcela);
      if (dup) return enviar(res, 409, { erro: 'Já existe uma conta com a mesma instituição, NF e parcela neste mês.', duplicada: true });
    }
    c.ordem = (db.prepare('SELECT COALESCE(MAX(ordem),0) AS o FROM contas').get().o || 0) + 1;
    const id = inserirConta(c, user.nome);
    revelarMes(c.mes); // conta lançada num mês oculto faz o mês voltar à lista
    log(user, 'criar', `Conta cadastrada: ${descConta(c)} — ${c.valor != null ? 'R$ ' + c.valor.toFixed(2) : 'sem valor'}`, req);
    bumpRev();
    return enviar(res, 201, { conta: db.prepare('SELECT * FROM contas WHERE id = ?').get(id) });
  }
  if (p === '/api/contas/bulk' && m === 'POST') {
    exige(user, 'admin', 'operador');
    const b = await lerCorpo(req);
    const itens = Array.isArray(b.items) ? b.items.slice(0, 500) : [];
    if (!itens.length) return enviar(res, 400, { erro: 'Nada para criar.' });
    let ordem = db.prepare('SELECT COALESCE(MAX(ordem),0) AS o FROM contas').get().o || 0;
    const novos = itens.map((i) => normalizar(i));
    db.exec('BEGIN');
    try { novos.forEach((c) => { c.ordem = ++ordem; inserirConta(c, user.nome); }); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    novos.forEach((c) => revelarMes(c.mes));
    log(user, 'criar', `${novos.length} conta(s) recorrente(s) gerada(s) para ${novos[0].mes}`, req);
    bumpRev();
    return enviar(res, 201, { criadas: novos.length });
  }
  const mo = p.match(/^\/api\/meses\/(\d{4}-(?:0[1-9]|1[0-2]))\/(ocultar|mostrar)$/);
  if (mo && m === 'POST') {
    exige(user, 'admin', 'operador');
    const mes = mo[1], ocultar = mo[2] === 'ocultar';
    const lista = getOcultos().filter((x) => x !== mes);
    if (ocultar) lista.push(mes);
    salvarOcultos(lista);
    const n = db.prepare('SELECT COUNT(*) AS n FROM contas WHERE mes = ?').get(mes).n;
    log(user, 'editar', `Mês ${ocultar ? 'ocultado' : 'reexibido'}: ${mes} — ${n} conta(s) mantida(s)`, req);
    bumpRev();
    return enviar(res, 200, { ok: true, ocultos: getOcultos() });
  }
  const mm = p.match(/^\/api\/meses\/(\d{4}-(?:0[1-9]|1[0-2]))$/);
  if (mm && m === 'DELETE') {
    exige(user, 'admin');
    const r = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(valor),0) AS t FROM contas WHERE mes = ?').get(mm[1]);
    db.prepare('DELETE FROM contas WHERE mes = ?').run(mm[1]);
    log(user, 'excluir', `Mês excluído: ${mm[1]} — ${r.n} conta(s), R$ ${Number(r.t).toFixed(2)}`, req);
    bumpRev();
    return enviar(res, 200, { ok: true, removidas: r.n });
  }
  const mc = p.match(/^\/api\/contas\/(\d+)$/);
  if (mc) {
    const id = parseInt(mc[1], 10);
    const atual = db.prepare('SELECT * FROM contas WHERE id = ?').get(id);
    if (!atual) return enviar(res, 404, { erro: 'Conta não encontrada.' });
    if (m === 'PUT') {
      exige(user, 'admin', 'operador');
      const b = await lerCorpo(req);
      const c = normalizar({ ...b, ordem: atual.ordem });
      if (c.nf && !b.forcar) {
        const dup = db.prepare('SELECT id FROM contas WHERE mes = ? AND fornecedor = ? AND nf = ? AND parcela = ? AND id <> ?').get(c.mes, c.fornecedor, c.nf, c.parcela, id);
        if (dup) return enviar(res, 409, { erro: 'Já existe outra conta com a mesma instituição, NF e parcela neste mês.', duplicada: true });
      }
      db.prepare(`UPDATE contas SET mes=?, fornecedor=?, categoria=?, nf=?, doc=?, parcela=?, valor=?, emissao=?, vencimento=?, venc_dia=?, entrega=?, situacao=?, obs=?, atualizado_em=?, atualizado_por=? WHERE id=?`)
        .run(c.mes, c.fornecedor, c.categoria, c.nf, c.doc, c.parcela, c.valor, c.emissao, c.vencimento, c.venc_dia, c.entrega, c.situacao, c.obs, now(), user.nome, id);
      revelarMes(c.mes);
      const d = diff(atual, c);
      if (d) log(user, 'editar', `Conta editada: ${descConta(atual)} — ${d}`, req);
      bumpRev();
      return enviar(res, 200, { conta: db.prepare('SELECT * FROM contas WHERE id = ?').get(id) });
    }
    if (m === 'DELETE') {
      exige(user, 'admin');
      db.prepare('DELETE FROM contas WHERE id = ?').run(id);
      log(user, 'excluir', `Conta excluída: ${descConta(atual)} — ${atual.valor != null ? 'R$ ' + Number(atual.valor).toFixed(2) : 'sem valor'}`, req);
      bumpRev();
      return enviar(res, 200, { ok: true });
    }
  }

  /* ── Logs ── */
  if (p === '/api/logs' && m === 'GET') {
    exige(user, 'admin');
    const limite = Math.min(parseInt(url.searchParams.get('limit') || '1000', 10) || 1000, 5000);
    return enviar(res, 200, { logs: db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT ?').all(limite) });
  }

  /* ── Usuários ── */
  if (p === '/api/users' && m === 'GET') {
    exige(user, 'admin');
    return enviar(res, 200, { users: db.prepare('SELECT id, login, nome, perfil, ativo, ultimo_acesso FROM users ORDER BY id').all().map(publico) });
  }
  if (p === '/api/users' && m === 'POST') {
    exige(user, 'admin');
    const b = await lerCorpo(req);
    const login = str(b.login, 40).toLowerCase();
    const nome = str(b.nome, 80);
    if (!/^[a-z0-9._-]{3,40}$/.test(login)) return enviar(res, 400, { erro: 'Login: 3 a 40 caracteres (letras, números, ponto, hífen ou _).' });
    if (!nome) return enviar(res, 400, { erro: 'Informe o nome.' });
    if (!['admin', 'operador', 'visualizador'].includes(b.perfil)) return enviar(res, 400, { erro: 'Perfil inválido.' });
    if (String(b.senha || '').length < 6) return enviar(res, 400, { erro: 'A senha precisa de pelo menos 6 caracteres.' });
    if (db.prepare('SELECT 1 FROM users WHERE login = ?').get(login)) return enviar(res, 409, { erro: 'Este login já existe.' });
    const h = hashSenha(b.senha);
    db.prepare('INSERT INTO users (login, nome, perfil, ativo, salt, hash, criado) VALUES (?,?,?,?,?,?,?)').run(login, nome, b.perfil, 1, h.salt, h.hash, now());
    log(user, 'criar', `Usuário criado: ${login} (${b.perfil})`, req);
    return enviar(res, 201, { ok: true });
  }
  const mu = p.match(/^\/api\/users\/(\d+)$/);
  if (mu) {
    exige(user, 'admin');
    const id = parseInt(mu[1], 10);
    const alvo = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!alvo) return enviar(res, 404, { erro: 'Usuário não encontrado.' });
    const outrosAdmins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE perfil = 'admin' AND ativo = 1 AND id <> ?").get(id).n;
    if (m === 'PUT') {
      const b = await lerCorpo(req);
      const nome = b.nome !== undefined ? str(b.nome, 80) : alvo.nome;
      const perfil = b.perfil !== undefined ? b.perfil : alvo.perfil;
      const ativo = b.ativo !== undefined ? (b.ativo ? 1 : 0) : alvo.ativo;
      if (!nome) return enviar(res, 400, { erro: 'Informe o nome.' });
      if (!['admin', 'operador', 'visualizador'].includes(perfil)) return enviar(res, 400, { erro: 'Perfil inválido.' });
      if (alvo.perfil === 'admin' && alvo.ativo && (perfil !== 'admin' || !ativo) && outrosAdmins === 0) return enviar(res, 400, { erro: 'Mantenha pelo menos um administrador ativo.' });
      db.prepare('UPDATE users SET nome = ?, perfil = ?, ativo = ? WHERE id = ?').run(nome, perfil, ativo, id);
      let extra = '';
      if (b.senha !== undefined && b.senha !== '') {
        if (String(b.senha).length < 6) return enviar(res, 400, { erro: 'A senha precisa de pelo menos 6 caracteres.' });
        const h = hashSenha(b.senha);
        db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(h.salt, h.hash, id);
        extra = ' (senha redefinida)';
      }
      if (!ativo) for (const [t, s] of sessions) if (s.userId === id) sessions.delete(t);
      log(user, 'editar', `Usuário editado: ${alvo.login} → perfil ${perfil}, ${ativo ? 'ativo' : 'inativo'}${extra}`, req);
      return enviar(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      if (id === user.id) return enviar(res, 400, { erro: 'Você não pode excluir o próprio usuário.' });
      if (alvo.perfil === 'admin' && alvo.ativo && outrosAdmins === 0) return enviar(res, 400, { erro: 'Mantenha pelo menos um administrador ativo.' });
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      for (const [t, s] of sessions) if (s.userId === id) sessions.delete(t);
      log(user, 'excluir', `Usuário excluído: ${alvo.login}`, req);
      return enviar(res, 200, { ok: true });
    }
  }

  return enviar(res, 404, { erro: 'Rota não encontrada.' });
}

/* ───────────────────────── Arquivos estáticos ───────────────────────── */
function estatico(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) { res.writeHead(403); return res.end('Acesso negado'); }
  fs.stat(file, (err, st) => {
    const alvo = (!err && st.isFile()) ? file : path.join(PUBLIC_DIR, 'index.html');
    fs.readFile(alvo, (e2, buf) => {
      if (e2) { res.writeHead(404); return res.end('Arquivo não encontrado'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(alvo).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return estatico(req, res, url);
  } catch (e) {
    if (e.status) return enviar(res, e.status, { erro: e.message });
    console.error(e);
    return enviar(res, 500, { erro: 'Erro interno no servidor.' });
  }
});

iniciar();
server.listen(PORT, HOST, () => {
  console.log(`EquipControl Gestão de Contas rodando em http://localhost:${PORT}`);
  console.log(`Banco SQLite: ${DB_PATH}`);
});
