const express = require('express');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { resolveUserName } = require('../utils/names');
const { createSourceCascade } = require('../utils/scheduleDemandCascade');

const router = express.Router();

// Rodada atual, pedido da Raquel: "Sempre que tiver uma captação agendada
// na agenda, ela deve automaticamente virar uma demanda para pessoa
// envolvida ou as pessoas envolvidas, então precisa apontar na hora do
// cadastro quem esta envolvido e a marca. Isso deve ser sincronizado,
// podendo ser criada esse agendamento de captação tanto pela aba demanda,
// quanto pela aba agenda." -- `envolvidos` (array de ids de usuário) é
// novo; `brand` passou a ser OBRIGATÓRIO na criação (antes era opcional).
// Cada pessoa em `envolvidos` ganha 1 demanda própria (ver
// utils/scheduleDemandCascade.js), todas ligadas de volta pelo campo
// `sourceCaptacaoId` -- mesmo comportamento já usado e testado pros
// Agendamentos de redes sociais, implementado aqui como função PRÓPRIA
// (nunca mexendo em utils/demandCascade.js).
const captacaoCascade = createSourceCascade('sourceCaptacaoId');

function validUserIds(ids) {
  if (!Array.isArray(ids)) return [];
  const users = db.get('users').value();
  return ids.filter((id) => users.some((u) => u.id === id));
}

function captacaoDemandTitleAndDescription(c) {
  const title = `Captação: ${c.titulo}${c.dataInicio ? ' · ' + c.dataInicio : ''}`;
  const description = 'Você foi marcado(a) como envolvido(a) numa captação agendada.'
    + (c.local ? ` Local: ${c.local}.` : '');
  return { title, description };
}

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
    // Rodada atual: pessoas marcadas como envolvidas -- cada uma ganha
    // uma demanda própria (ver captacaoCascade acima).
    envolvidos: Array.isArray(c.envolvidos) ? c.envolvidos : [],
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
  const { titulo, brand, dataInicio, dataFim, local, observacoes, envolvidos } = req.body || {};
  const tituloTrim = str(titulo);
  if (!tituloTrim) return res.status(400).json({ error: 'Informe o título da captação.' });
  const dataInicioTrim = str(dataInicio);
  if (!dataInicioTrim) return res.status(400).json({ error: 'Informe a data da captação.' });
  // Rodada atual, pedido explícito da Raquel: "precisa apontar na hora do
  // cadastro quem esta envolvido e a marca" -- marca passou a ser
  // obrigatória na criação (antes era opcional).
  const brandValida = validBrand(brand);
  if (!brandValida) return res.status(400).json({ error: 'Escolha a marca da captação.' });
  const envolvidosValidos = validUserIds(envolvidos);
  if (envolvidosValidos.length === 0) return res.status(400).json({ error: 'Marque quem está envolvido nesta captação.' });
  const now = new Date().toISOString();
  const captacao = {
    id: nanoid(),
    titulo: tituloTrim,
    brand: brandValida,
    dataInicio: dataInicioTrim,
    dataFim: str(dataFim) || dataInicioTrim,
    local: str(local),
    observacoes: str(observacoes),
    envolvidos: envolvidosValidos,
    createdAt: now,
    createdBy: req.user.name,
    createdById: req.user.id,
    updatedAt: null,
    updatedBy: null,
    updatedById: null
  };
  db.get('captacoes').push(captacao).write();
  logAudit({ user: req.user, entityType: 'captacao', entityId: captacao.id, entityLabel: captacao.titulo, action: 'create', details: `Captação criada: "${captacao.titulo}" (${captacao.dataInicio})` });
  captacaoCascade.createDemandCardsForNew(
    captacao.id,
    captacao.envolvidos,
    captacaoDemandTitleAndDescription(captacao),
    { dueDate: captacao.dataInicio, brand: captacao.brand },
    req
  );
  res.json({ captacao: serialize(captacao) });
});

router.put('/:id', requireAuth, (req, res) => {
  const existing = db.get('captacoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Captação não encontrada.' });
  const { titulo, brand, dataInicio, dataFim, local, observacoes, envolvidos } = req.body || {};
  const previousEnvolvidos = Array.isArray(existing.envolvidos) ? existing.envolvidos : [];
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id };
  if (titulo !== undefined) {
    const t = str(titulo);
    if (!t) return res.status(400).json({ error: 'Informe o título da captação.' });
    updates.titulo = t;
  }
  if (brand !== undefined) {
    const brandValida = validBrand(brand);
    if (!brandValida) return res.status(400).json({ error: 'Escolha a marca da captação.' });
    updates.brand = brandValida;
  }
  if (dataInicio !== undefined) {
    const d = str(dataInicio);
    if (!d) return res.status(400).json({ error: 'Informe a data da captação.' });
    updates.dataInicio = d;
  }
  if (dataFim !== undefined) updates.dataFim = str(dataFim) || updates.dataInicio || existing.dataInicio;
  if (local !== undefined) updates.local = str(local);
  if (observacoes !== undefined) updates.observacoes = str(observacoes);
  if (envolvidos !== undefined) updates.envolvidos = validUserIds(envolvidos);
  db.get('captacoes').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'captacao', entityId: existing.id, entityLabel: updates.titulo || existing.titulo, action: 'update', details: 'Captação atualizada' });
  const fresh = db.get('captacoes').find({ id: req.params.id }).value();

  // Rodada atual: sincronização com as demandas-irmãs já criadas (ver
  // utils/scheduleDemandCascade.js) -- mesmo padrão do Agendamento de
  // redes sociais: pessoa nova em `envolvidos` ganha card novo, pessoa
  // removida tem o card dela arquivado (nunca excluído), e qualquer
  // edição que mude a fórmula de título/data/marca do card já criado
  // propaga pra todas as demandas-irmãs.
  if (updates.envolvidos !== undefined) {
    const newIds = updates.envolvidos.filter((id) => !previousEnvolvidos.includes(id));
    captacaoCascade.createDemandCardsForNew(
      fresh.id, newIds, captacaoDemandTitleAndDescription(fresh),
      { dueDate: fresh.dataInicio, brand: fresh.brand }, req
    );
    const removedIds = previousEnvolvidos.filter((id) => !updates.envolvidos.includes(id));
    captacaoCascade.archiveForRemoved(fresh.id, removedIds, req, 'Arquivada automaticamente: a pessoa foi removida da lista de envolvidos na captação de origem.');
  }
  if (['titulo', 'dataInicio', 'brand', 'local'].some((k) => updates[k] !== undefined)) {
    captacaoCascade.syncLinkedDemandas(fresh.id, {
      title: captacaoDemandTitleAndDescription(fresh).title,
      description: captacaoDemandTitleAndDescription(fresh).description,
      dueDate: fresh.dataInicio || null,
      brand: fresh.brand || null,
      brands: fresh.brand ? [fresh.brand] : []
    }, req, null, 'Atualizada automaticamente: a captação de origem foi editada (título/data/marca/local).');
  }
  res.json({ captacao: serialize(fresh) });
});

router.delete('/:id', requireAuth, (req, res) => {
  const existing = db.get('captacoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Captação não encontrada.' });
  db.get('captacoes').remove({ id: req.params.id }).write();
  logAudit({ user: req.user, entityType: 'captacao', entityId: existing.id, entityLabel: existing.titulo, action: 'delete' });
  captacaoCascade.archiveAll(existing.id, req, 'Arquivada automaticamente: a captação de origem foi excluída.');
  res.json({ ok: true });
});

module.exports = router;
