const express = require('express');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { resolveUserName } = require('../utils/names');

const router = express.Router();

// Captações (160ª rodada, pedido da Raquel: nova Agenda com calendário
// mensal mostrando eventos/feiras/captações/imersões, cada tipo com cor
// própria e filtro) -- "captação de conteúdo": dias de gravação/sessão de
// fotos/vídeos pra redes sociais, catálogo etc. Diferente de Feiras/
// Eventos (que são registros de orçamento por ano, ver routes/feiras.js),
// Captação não tem fluxo/Budget nenhum -- é só um compromisso com data
// exata, cadastrado direto pela tela da Agenda (não tem menu próprio).
//
// Aberto a qualquer pessoa logada (ler, criar, editar, excluir) -- mesmo
// padrão já usado em Recados (routes/recados.js): é uma ferramenta de
// coordenação do time, não um dado sensível de orçamento, então não fica
// atrás de nenhuma permissão especial como Feiras/Eventos (ligadas ao
// Budget) ou restrito como Lembretes (100% pessoal).

function str(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}
function validBrand(b) {
  return ['ghelplus', 'debacco'].includes(b) ? b : '';
}

function serialize(c) {
  return {
    id: c.id,
    titulo: c.titulo,
    brand: c.brand || '',
    dataInicio: c.dataInicio,
    dataFim: c.dataFim,
    local: c.local || '',
    observacoes: c.observacoes || '',
    createdAt: c.createdAt,
    createdBy: resolveUserName(c.createdById, c.createdBy),
    updatedAt: c.updatedAt || null,
    updatedBy: c.updatedAt ? resolveUserName(c.updatedById, c.updatedBy) : null
  };
}

router.get('/', requireAuth, (req, res) => {
  let list = db.get('captacoes').value();
  if (req.query.brand) list = list.filter((c) => c.brand === req.query.brand);
  list = list.slice().sort((a, b) => String(a.dataInicio || '').localeCompare(String(b.dataInicio || '')));
  res.json({ captacoes: list.map(serialize) });
});

router.get('/:id', requireAuth, (req, res) => {
  const c = db.get('captacoes').find({ id: req.params.id }).value();
  if (!c) return res.status(404).json({ error: 'Captação não encontrada.' });
  res.json({ captacao: serialize(c) });
});

router.post('/', requireAuth, (req, res) => {
  const { titulo, brand, dataInicio, dataFim, local, observacoes } = req.body || {};
  const tituloTrim = str(titulo);
  if (!tituloTrim) return res.status(400).json({ error: 'Informe o título da captação.' });
  const dataInicioTrim = str(dataInicio);
  if (!dataInicioTrim) return res.status(400).json({ error: 'Informe a data da captação.' });
  const now = new Date().toISOString();
  const captacao = {
    id: nanoid(),
    titulo: tituloTrim,
    brand: validBrand(brand),
    dataInicio: dataInicioTrim,
    dataFim: str(dataFim) || dataInicioTrim,
    local: str(local),
    observacoes: str(observacoes),
    createdAt: now,
    createdBy: req.user.name,
    createdById: req.user.id,
    updatedAt: null,
    updatedBy: null,
    updatedById: null
  };
  db.get('captacoes').push(captacao).write();
  logAudit({ user: req.user, entityType: 'captacao', entityId: captacao.id, entityLabel: captacao.titulo, action: 'create', details: `Captação criada: "${captacao.titulo}" (${captacao.dataInicio})` });
  res.json({ captacao: serialize(captacao) });
});

router.put('/:id', requireAuth, (req, res) => {
  const existing = db.get('captacoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Captação não encontrada.' });
  const { titulo, brand, dataInicio, dataFim, local, observacoes } = req.body || {};
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id };
  if (titulo !== undefined) {
    const t = str(titulo);
    if (!t) return res.status(400).json({ error: 'Informe o título da captação.' });
    updates.titulo = t;
  }
  if (brand !== undefined) updates.brand = validBrand(brand);
  if (dataInicio !== undefined) {
    const d = str(dataInicio);
    if (!d) return res.status(400).json({ error: 'Informe a data da captação.' });
    updates.dataInicio = d;
  }
  if (dataFim !== undefined) updates.dataFim = str(dataFim) || updates.dataInicio || existing.dataInicio;
  if (local !== undefined) updates.local = str(local);
  if (observacoes !== undefined) updates.observacoes = str(observacoes);
  db.get('captacoes').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'captacao', entityId: existing.id, entityLabel: updates.titulo || existing.titulo, action: 'update', details: 'Captação atualizada' });
  res.json({ captacao: serialize(db.get('captacoes').find({ id: req.params.id }).value()) });
});

router.delete('/:id', requireAuth, (req, res) => {
  const existing = db.get('captacoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Captação não encontrada.' });
  db.get('captacoes').remove({ id: req.params.id }).write();
  logAudit({ user: req.user, entityType: 'captacao', entityId: existing.id, entityLabel: existing.titulo, action: 'delete' });
  res.json({ ok: true });
});

module.exports = router;
