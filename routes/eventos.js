const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { resolveUserName } = require('../utils/names');
const budgetRouter = require('./budget');
const shareLinks = require('../utils/shareLinks');
const { notifyAcoesSazonais } = require('../utils/acoesSazonaisSync');

const router = express.Router();

// Módulo "Eventos" (rodada "Feiras e Eventos", pedido da Raquel: "crtie
// um menu chamado feiras e eventos dentro um sub menus: feiras eventos" --
// confirmado que a estrutura deveria ser "Igual à Feiras"): cada evento
// tem uma edição por ano, marca e fluxo — mesmo formato de routes/feiras.js,
// reaproveitando exatamente os mesmos fluxos (nome + número) já usados no
// Budget (routes/budget.js) — e uma lista de itens (nome, quantidade,
// fornecedor, valor mês a mês). Sem histórico importado (esse módulo nasce
// zerado, diferente de Feiras, que já tinha itens migrados de 2025/2026).
//
// Sincronia com o Budget (mesmo espírito já usado em Feiras): todo item
// criado ou editado num evento gera/atualiza lançamentos em `budgetEntries`
// (routes/budget.js), um por mês com valor preenchido, na categoria = fluxo
// do evento.
//
// Mesma permissão do Budget (um evento só existe dentro de um fluxo do
// orçamento, então quem pode ver/editar o Budget pode ver/editar Eventos).
const { FLUXOS_BY_BRAND, hasBudgetEdit, hasBudgetView } = budgetRouter;

const BRANDS = ['debacco', 'ghelplus'];

function requireEventosView(req, res, next) {
  if (!hasBudgetView(req)) return res.status(403).json({ error: 'Você não tem acesso a Eventos.' });
  next();
}
function requireEventosEdit(req, res, next) {
  if (!hasBudgetEdit(req)) return res.status(403).json({ error: 'Você não tem permissão para editar Eventos.' });
  next();
}

function validBrand(b) {
  return BRANDS.includes(b) ? b : BRANDS[0];
}
function str(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}
// 12 posições, Janeiro (índice 0) a Dezembro (índice 11) — mesmo formato
// usado pra exibir/editar valor mês a mês em outras telas do app.
function sanitizeValores(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const out = [];
  for (let i = 0; i < 12; i++) out.push(numOrNull(arr[i]));
  return out;
}
// 176ª rodada, pedido da Raquel (print "BEL LAR CONECTA 2027", evento
// 2027 com parcela de pagamento em Dezembro que na prática cai num ano
// diferente do ano do evento): "terá eventos pro ano seguinte com
// pagamento no ano anterior ou que vão até o ano seguinte" -- mesmo
// mecanismo já usado em Feiras desde a 164ª/165ª rodada (ver
// routes/feiras.js pro histórico completo): `item.anoOrcamento`
// (opcional) é o ano "padrão" do item inteiro quando ele é todo pago num
// ano diferente do `evento.ano`; `item.valoresAno[idx]` (opcional, 12
// posições, igual `valores`) é o ajuste fino mês a mês, pro caso raro de
// um ÚNICO item ter parcelas em anos diferentes (ex.: Dezembro ainda no
// ano do evento, Janeiro/Fevereiro já no ano seguinte). Quando nenhum dos
// dois é preenchido, continua usando `evento.ano` pra todo mundo --
// comportamento idêntico ao de antes, nada muda pra quem nunca precisou
// disso.
function numOrNullAno(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = parseInt(v, 10);
  return n ? n : null;
}
function sanitizeValoresAno(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const out = [];
  for (let i = 0; i < 12; i++) out.push(numOrNullAno(arr[i]));
  return out;
}
function sanitizeItem(body, existing) {
  const it = existing ? { ...existing } : { id: nanoid(), origem: 'manual', budgetEntryIds: [] };
  if (body.nome !== undefined) it.nome = str(body.nome);
  if (body.quantidade !== undefined) it.quantidade = numOrNull(body.quantidade);
  if (body.fornecedor !== undefined) it.fornecedor = str(body.fornecedor);
  if (body.observacoes !== undefined) it.observacoes = str(body.observacoes);
  if (body.anoOrcamento !== undefined) it.anoOrcamento = numOrNullAno(body.anoOrcamento);
  if (body.valores !== undefined) it.valores = sanitizeValores(body.valores);
  if (!it.valores) it.valores = sanitizeValores([]);
  if (body.valoresAno !== undefined) it.valoresAno = sanitizeValoresAno(body.valoresAno);
  if (!it.valoresAno) it.valoresAno = sanitizeValoresAno([]);
  it.total = it.valores.reduce((s, v) => s + (v || 0), 0);
  return it;
}

function fluxoValido(brand, fluxo) {
  const lista = FLUXOS_BY_BRAND[brand] || [];
  return lista.includes(fluxo) ? fluxo : (lista[0] || '');
}

// ---------- Sincronia com o Budget (budgetEntries) ----------
// Sempre substitui os lançamentos antigos do item pelos novos (mais simples
// e seguro do que tentar "diferenciar" mês a mês — o item de um evento
// nunca deveria ter uma quantidade grande de meses, então recriar tudo tem
// custo desprezível).
function removeBudgetEntriesForItem(item) {
  (item.budgetEntryIds || []).forEach((id) => {
    db.get('budgetEntries').remove({ id }).write();
  });
}
// 176ª rodada: ano calculado mês a mês (igual routes/feiras.js) --
// `item.valoresAno[idx]` tem prioridade, senão `item.anoOrcamento`, senão
// `evento.ano` (padrão de sempre). Também passou a preservar o
// "Realizado" já digitado manualmente no Budget ao editar o item (mesma
// correção de perda de dado feita em Feiras na 161ª rodada) -- antes,
// editar um item de evento (ex.: só corrigir o fornecedor) apagava e
// recriava os lançamentos do zero, zerando qualquer Realizado que já
// tivesse sido lançado naquele mês.
function createBudgetEntriesForItem(evento, item, req, realizadoPorMes) {
  const now = new Date().toISOString();
  const ids = [];
  const valores = item.valores || [];
  const valoresAno = item.valoresAno || [];
  const anoPadraoItem = item.anoOrcamento || evento.ano;
  for (let idx = 0; idx < 12; idx++) {
    const month = idx + 1;
    const valor = valores[idx];
    const anoDoMes = valoresAno[idx] || anoPadraoItem;
    const temValor = valor !== null && valor !== undefined && valor !== 0;
    const realizadoExistente = (realizadoPorMes && realizadoPorMes[month] !== undefined) ? realizadoPorMes[month] : null;
    const temRealizado = realizadoExistente !== null && realizadoExistente !== undefined;
    if (!temValor && !temRealizado) continue; // nada pra lançar nesse mês
    const entry = {
      id: nanoid(),
      brand: evento.brand,
      category: evento.fluxo,
      year: anoDoMes,
      month,
      planejado: temValor ? valor : null,
      realizado: realizadoExistente,
      notes: `Lançado automaticamente pelo evento "${evento.nome} ${evento.ano}".`,
      fornecedor: item.fornecedor || '',
      tituloCompra: item.nome || '',
      quantidade: item.quantidade,
      sourceEventoId: evento.id,
      sourceEventoItemId: item.id,
      createdAt: now,
      updatedAt: now,
      updatedBy: req.user.name,
      updatedById: req.user.id
    };
    db.get('budgetEntries').push(entry).write();
    ids.push(entry.id);
  }
  return ids;
}
function syncItemToBudget(evento, item, req) {
  const realizadoPorMes = {};
  (item.budgetEntryIds || []).forEach((id) => {
    const entry = db.get('budgetEntries').find({ id }).value();
    if (entry && entry.realizado !== null && entry.realizado !== undefined) {
      realizadoPorMes[entry.month] = entry.realizado;
    }
  });
  removeBudgetEntriesForItem(item);
  item.budgetEntryIds = createBudgetEntriesForItem(evento, item, req, realizadoPorMes);
}

function serializeEvento(f) {
  return Object.assign({}, f, { updatedBy: resolveUserName(f.updatedById, f.updatedBy) });
}

// 176ª rodada, pedido da Raquel: "ao criar um evento ou uma feira, além de
// ir o valor no budget, deve aparecer em gerenciamento de ações sazonais,
// dentro de evento ou de feira, lá nos relatórios de ações ... E deve ter
// a comunicação de lá e de cá". Até aqui, Eventos nunca tinha chamado
// notifyAcoesSazonais nenhuma vez (decisão registrada na época, por falta
// de confirmação de que o outro lado aceitaria) -- esta rodada criou a
// rota que faltava do lado de lá (ver routes/integrations.js do dashboard
// de Ações Sazonais) pros dois tipos, `sync-feira` e `sync-evento`. Mesmo
// padrão de notifyAcoesSazonaisFeira em routes/feiras.js: manda a lista
// INTEIRA de itens atualizada a cada chamada.
function notifyAcoesSazonaisEvento(evento) {
  const itens = (evento.itens || []).map((it) => ({
    nome: it.nome,
    fornecedor: it.fornecedor,
    quantidade: it.quantidade,
    valores: it.valores,
    valoresAno: it.valoresAno,
    total: it.total
  }));
  const total = itens.reduce((s, it) => s + (it.total || 0), 0);
  notifyAcoesSazonais('sync-evento', {
    brand: evento.brand,
    nome: evento.nome,
    ano: evento.ano,
    fluxo: evento.fluxo,
    dataInicio: evento.dataInicio,
    dataFim: evento.dataFim,
    sourceId: evento.id,
    itens,
    total
  });
}

// ---------- Arquivos e links do evento (pedido da Raquel, rodada
// "Feiras e Eventos": "nesses sub menus tem que ter a opção de cadastrar
// a feira ou evento, colocar tudo ali, arquivos, orçamentos, informações,
// valores, tudo") -- mesmo padrão já usado em Lançamentos de Produtos
// (ver routes/produtos.js), um arquivo por vez guardado em
// data/uploads/eventos/:id/, com metadados na própria lista `arquivos` do
// evento; `links` é a lista paralela sem upload (só url + rótulo).
const eventosUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'eventos');
const eventosStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(eventosUploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
// Pedido da Raquel (rodada seguinte à que criou Feiras e Eventos): "preciso
// de um local... com documentos" -- a seção Arquivos de cada evento já existe
// (ver POST abaixo), mas até aqui só aceitava imagem/PDF (mesma restrição
// de Lançamentos/Comunicados/Revisão de Catálogo, routes/produtos.js).
// Diferente daqueles três (comprovantes financeiros), aqui o pedido é por
// "documentos" de verdade -- Word, Excel, PowerPoint, texto/CSV e zip
// também entram. Continua bloqueando .html e qualquer outro tipo (risco de
// XSS armazenado se servido depois) -- só essa lista ampliada de
// documento/imagem/PDF, nunca "qualquer arquivo".
function documentoAmploOuImagemFileFilter(req, file, cb) {
  const DOCUMENTO_MIMETYPES = [
    'application/pdf',
    'application/msword', // .doc
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
    'application/vnd.ms-excel', // .xls
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
    'application/vnd.ms-powerpoint', // .ppt
    'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
    'text/csv',
    'text/plain',
    'application/rtf',
    'application/zip',
    'application/x-zip-compressed'
  ];
  const tipoOk = (file.mimetype && file.mimetype.startsWith('image/')) || DOCUMENTO_MIMETYPES.includes(file.mimetype);
  if (tipoOk) return cb(null, true);
  cb(new Error('Tipo de arquivo não permitido -- envie imagens, PDF, Word, Excel, PowerPoint, texto/CSV ou zip.'));
}
const uploadEventoArquivo = multer({ storage: eventosStorage, limits: { fileSize: 1024 * 1024 * 1024 }, fileFilter: documentoAmploOuImagemFileFilter }); // 1GB

function validUrl(v) {
  const s = str(v);
  return /^https?:\/\//i.test(s) ? s : '';
}

router.get('/meta', requireAuth, requireEventosView, (req, res) => {
  const { brand } = req.query;
  res.json({ fluxos: (brand && FLUXOS_BY_BRAND[brand]) || [] });
});

router.get('/', requireAuth, requireEventosView, (req, res) => {
  const { brand, ano } = req.query;
  let list = db.get('eventos').value();
  if (brand) list = list.filter((f) => f.brand === brand);
  if (ano) list = list.filter((f) => String(f.ano) === String(ano));
  res.json({ eventos: list.map(serializeEvento) });
});

// ---------- link externo (66ª rodada, "Rodada H" da Pendência 51) ----------
// Um link por marca -- só "leitura" por enquanto (ver utils/shareLinks.js).
// Mesmas 3 chaves já usadas na tela ('todos'/'debacco'/'ghelplus').
// **Precisa ficar ANTES de "GET /:id" abaixo** -- senão "/public-link"
// seria capturado por "/:id" (com id="public-link") primeiro, já que o
// Express tenta as rotas na ordem em que foram registradas (mesmo bug
// real encontrado e corrigido em routes/budget.js nesta mesma rodada).
function validEventosShareKey(k) {
  return ['todos', 'debacco', 'ghelplus'].includes(k) ? k : 'todos';
}
router.get('/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'eventos') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  let list = db.get('eventos').value();
  if (link.scopeKey !== 'todos') list = list.filter((f) => f.brand === link.scopeKey);
  res.json({ scope: link.scopeKey, eventos: list.map(serializeEvento) });
});
router.get('/public-link', requireAuth, requireEventosEdit, (req, res) => {
  const key = validEventosShareKey(req.query.key);
  const link = shareLinks.getLink('eventos', key);
  res.json({ publicToken: link ? link.token : null });
});
router.post('/public-link/generate', requireAuth, requireEventosEdit, (req, res) => {
  const key = validEventosShareKey((req.body || {}).key);
  const token = shareLinks.generateLink('eventos', key, req);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'eventos:' + key, entityLabel: 'Eventos · ' + key, action: 'generate_public_link' });
  res.json({ publicToken: token });
});
router.delete('/public-link', requireAuth, requireEventosEdit, (req, res) => {
  const key = validEventosShareKey(req.query.key);
  shareLinks.revokeLink('eventos', key);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'eventos:' + key, entityLabel: 'Eventos · ' + key, action: 'revoke_public_link' });
  res.json({ ok: true });
});

router.get('/:id', requireAuth, requireEventosView, (req, res) => {
  const evento = db.get('eventos').find({ id: req.params.id }).value();
  if (!evento) return res.status(404).json({ error: 'Evento não encontrado.' });
  res.json({ evento: serializeEvento(evento) });
});

router.post('/', requireAuth, requireEventosEdit, (req, res) => {
  const { brand, nome, ano, fluxo, informacoes, dataInicio, dataFim } = req.body || {};
  const nomeTrim = str(nome);
  if (!nomeTrim) return res.status(400).json({ error: 'Informe o nome do evento.' });
  const anoNum = parseInt(ano, 10);
  if (!anoNum) return res.status(400).json({ error: 'Informe o ano do evento.' });
  const brandValid = validBrand(brand);
  const now = new Date().toISOString();
  // 160ª rodada (pedido da Raquel: nova Agenda com calendário mensal) --
  // mesmo padrão aplicado em Feiras (ver routes/feiras.js): dataInicio/
  // dataFim opcionais, dataFim vazia = evento de 1 dia só.
  const evento = {
    id: nanoid(),
    brand: brandValid,
    nome: nomeTrim,
    ano: anoNum,
    fluxo: fluxoValido(brandValid, fluxo),
    informacoes: str(informacoes),
    dataInicio: str(dataInicio),
    dataFim: str(dataFim) || str(dataInicio),
    arquivos: [],
    links: [],
    itens: [],
    importBatch: null,
    createdAt: now,
    updatedAt: now,
    updatedBy: req.user.name,
    updatedById: req.user.id
  };
  db.get('eventos').push(evento).write();
  logAudit({ user: req.user, entityType: 'evento', entityId: evento.id, entityLabel: `${evento.nome} ${evento.ano}`, action: 'create', details: `Evento criado: "${evento.nome} ${evento.ano}" (${evento.fluxo})` });
  notifyAcoesSazonaisEvento(evento); // 176ª rodada: aviso que faltava, ver comentário acima
  res.json({ evento: serializeEvento(evento) });
});

router.put('/:id', requireAuth, requireEventosEdit, (req, res) => {
  const existing = db.get('eventos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { brand, nome, ano, fluxo, informacoes, dataInicio, dataFim } = req.body || {};
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id };
  if (brand !== undefined) updates.brand = validBrand(brand);
  if (nome !== undefined) updates.nome = str(nome);
  if (ano !== undefined) { const n = parseInt(ano, 10); if (n) updates.ano = n; }
  const brandFinal = updates.brand || existing.brand;
  if (fluxo !== undefined) updates.fluxo = fluxoValido(brandFinal, fluxo);
  if (informacoes !== undefined) updates.informacoes = str(informacoes);
  if (dataInicio !== undefined) updates.dataInicio = str(dataInicio);
  if (dataFim !== undefined) updates.dataFim = str(dataFim) || updates.dataInicio || existing.dataInicio || '';
  db.get('eventos').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'evento', entityId: existing.id, entityLabel: `${updates.nome || existing.nome} ${updates.ano || existing.ano}`, action: 'update', details: 'Evento atualizado' });
  const updatedEvento = db.get('eventos').find({ id: req.params.id }).value();
  notifyAcoesSazonaisEvento(updatedEvento);
  res.json({ evento: serializeEvento(updatedEvento) });
});

router.delete('/:id', requireAuth, requireEventosEdit, (req, res) => {
  const existing = db.get('eventos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Evento não encontrado.' });
  (existing.itens || []).forEach((it) => removeBudgetEntriesForItem(it));
  db.get('eventos').remove({ id: req.params.id }).write();
  const eventoUploadDir = path.join(eventosUploadsRoot, existing.id);
  if (fs.existsSync(eventoUploadDir)) fs.rmSync(eventoUploadDir, { recursive: true, force: true });
  logAudit({ user: req.user, entityType: 'evento', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'delete', details: `Evento excluído: "${existing.nome} ${existing.ano}"` });
  notifyAcoesSazonais('sync-evento', { sourceId: existing.id, deleted: true });
  res.json({ ok: true });
});

// ---------- Arquivos e links do evento ----------
router.post('/:id/files', requireAuth, requireEventosEdit, uploadEventoArquivo.single('file'), (req, res) => {
  const existing = db.get('eventos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Evento não encontrado.' });
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo.' });
  const fileMeta = {
    id: nanoid(),
    name: req.file.originalname,
    url: `/uploads/eventos/${req.params.id}/${req.file.filename}`,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  const arquivos = [...(existing.arquivos || []), fileMeta];
  db.get('eventos').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'evento', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'file_upload', details: `Arquivo enviado: ${fileMeta.name}` });
  res.json({ evento: serializeEvento(db.get('eventos').find({ id: req.params.id }).value()) });
});

router.delete('/:id/files/:fileId', requireAuth, requireEventosEdit, (req, res) => {
  const existing = db.get('eventos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Evento não encontrado.' });
  const target = (existing.arquivos || []).find((f) => f.id === req.params.fileId);
  const arquivos = (existing.arquivos || []).filter((f) => f.id !== req.params.fileId);
  db.get('eventos').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  if (target) {
    const filePath = path.join(eventosUploadsRoot, req.params.id, path.basename(target.url));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    logAudit({ user: req.user, entityType: 'evento', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'file_delete', details: `Arquivo removido: ${target.name}` });
  }
  res.json({ evento: serializeEvento(db.get('eventos').find({ id: req.params.id }).value()) });
});

router.post('/:id/links', requireAuth, requireEventosEdit, (req, res) => {
  const existing = db.get('eventos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Evento não encontrado.' });
  const url = validUrl((req.body || {}).url);
  if (!url) return res.status(400).json({ error: 'Informe um link válido (começando com http:// ou https://).' });
  const linkMeta = {
    id: nanoid(),
    url,
    label: str((req.body || {}).label),
    addedAt: new Date().toISOString(),
    addedBy: req.user.id,
    addedByName: req.user.name
  };
  const links = [...(existing.links || []), linkMeta];
  db.get('eventos').find({ id: req.params.id }).assign({ links, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'evento', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'link_add', details: `Link adicionado: ${url}` });
  res.json({ evento: serializeEvento(db.get('eventos').find({ id: req.params.id }).value()) });
});

router.delete('/:id/links/:linkId', requireAuth, requireEventosEdit, (req, res) => {
  const existing = db.get('eventos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Evento não encontrado.' });
  const target = (existing.links || []).find((l) => l.id === req.params.linkId);
  const links = (existing.links || []).filter((l) => l.id !== req.params.linkId);
  db.get('eventos').find({ id: req.params.id }).assign({ links, updatedAt: new Date().toISOString() }).write();
  if (target) {
    logAudit({ user: req.user, entityType: 'evento', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'link_delete', details: `Link removido: ${target.url}` });
  }
  res.json({ evento: serializeEvento(db.get('eventos').find({ id: req.params.id }).value()) });
});

// ---------- Itens do evento ----------
router.post('/:id/itens', requireAuth, requireEventosEdit, (req, res) => {
  const evento = db.get('eventos').find({ id: req.params.id }).value();
  if (!evento) return res.status(404).json({ error: 'Evento não encontrado.' });
  const nome = str((req.body || {}).nome);
  if (!nome) return res.status(400).json({ error: 'Informe o nome do item.' });
  const item = sanitizeItem(req.body, null);
  syncItemToBudget(evento, item, req);
  const itens = [...(evento.itens || []), item];
  db.get('eventos').find({ id: req.params.id }).assign({ itens, updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id }).write();
  logAudit({ user: req.user, entityType: 'eventoItem', entityId: item.id, entityLabel: item.nome, action: 'create', details: `Item lançado em "${evento.nome} ${evento.ano}": "${item.nome}" — criado também no Budget.` });
  const eventoAtualizado = db.get('eventos').find({ id: req.params.id }).value();
  notifyAcoesSazonaisEvento(eventoAtualizado);
  res.json({ evento: serializeEvento(eventoAtualizado) });
});

router.put('/:id/itens/:itemId', requireAuth, requireEventosEdit, (req, res) => {
  const evento = db.get('eventos').find({ id: req.params.id }).value();
  if (!evento) return res.status(404).json({ error: 'Evento não encontrado.' });
  const existingItem = (evento.itens || []).find((it) => it.id === req.params.itemId);
  if (!existingItem) return res.status(404).json({ error: 'Item não encontrado.' });
  const item = sanitizeItem(req.body, existingItem);
  // Mesma checagem de "origem: import" que existe em Feiras (routes/feiras.js)
  // -- Eventos nasce sem nenhum histórico importado, então todo item aqui é
  // 'manual' na prática, mas mantém a mesma trava por segurança/paridade,
  // caso algum dia um lote de eventos antigos seja importado do mesmo jeito.
  if (item.origem !== 'import') {
    syncItemToBudget(evento, item, req);
  } else {
    // Mantém os lançamentos existentes intactos; só atualiza os campos do
    // item (nome/fornecedor/valores) sem recriar o lançamento do Budget.
  }
  const itens = (evento.itens || []).map((it) => (it.id === item.id ? item : it));
  db.get('eventos').find({ id: req.params.id }).assign({ itens, updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id }).write();
  logAudit({ user: req.user, entityType: 'eventoItem', entityId: item.id, entityLabel: item.nome, action: 'update', details: `Item de "${evento.nome} ${evento.ano}" atualizado.` });
  const eventoAtualizado2 = db.get('eventos').find({ id: req.params.id }).value();
  notifyAcoesSazonaisEvento(eventoAtualizado2);
  res.json({ evento: serializeEvento(eventoAtualizado2) });
});

router.delete('/:id/itens/:itemId', requireAuth, requireEventosEdit, (req, res) => {
  const evento = db.get('eventos').find({ id: req.params.id }).value();
  if (!evento) return res.status(404).json({ error: 'Evento não encontrado.' });
  const existingItem = (evento.itens || []).find((it) => it.id === req.params.itemId);
  if (!existingItem) return res.status(404).json({ error: 'Item não encontrado.' });
  removeBudgetEntriesForItem(existingItem);
  const itens = (evento.itens || []).filter((it) => it.id !== req.params.itemId);
  db.get('eventos').find({ id: req.params.id }).assign({ itens, updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id }).write();
  logAudit({ user: req.user, entityType: 'eventoItem', entityId: existingItem.id, entityLabel: existingItem.nome, action: 'delete', details: `Item excluído de "${evento.nome} ${evento.ano}": "${existingItem.nome}"` });
  const eventoAtualizado3 = db.get('eventos').find({ id: req.params.id }).value();
  notifyAcoesSazonaisEvento(eventoAtualizado3);
  res.json({ evento: serializeEvento(eventoAtualizado3) });
});

// 176ª rodada: idem (ver router.notifyAcoesSazonaisFeira em
// routes/feiras.js), pra utils/backfillFeirasEventosAcoesSazonais176.js.
router.notifyAcoesSazonaisEvento = notifyAcoesSazonaisEvento;

module.exports = router;
