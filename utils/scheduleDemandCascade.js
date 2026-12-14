const db = require('../db');
const { nanoid } = require('./id');
const { logAudit } = require('./audit');
const { pararCronometrosRodando } = require('./demandCascade');

// Rodada atual, pedido da Raquel: "Sempre que tiver uma captação agendada
// na agenda, ela deve automaticamente virar uma demanda para pessoa
// envolvida ou as pessoas envolvidas... Isso deve ser sincronizado... O
// mesmo vale para as imerssiones (...) e treinamentos (...) ao cadastrar
// uma imersão/treinamento, ela deve aparecer na aba agenda e vice versa,
// deve ser tudo sincronizado, assim como ter que apontar quem fará e
// gerar a demanda lá na aba demanda."
//
// Fábrica de helpers de "demanda-irmã" pra qualquer registro de agenda que
// precisa gerar demanda automática por pessoa envolvida/responsável --
// mesmo comportamento já proposto e testado em routes/socialPosts.js +
// utils/demandCascade.js pros Agendamentos de redes sociais (dedup na
// criação pra nunca duplicar card da mesma pessoa, quem entra depois num
// grupo já existente herda o estado "editável" do grupo, remover alguém
// ARQUIVA a demanda dela -- nunca exclui, perderia histórico -- e editar
// o registro de origem propaga título/data/marca pras demandas-irmãs já
// criadas).
//
// Implementado como função NOVA e PRÓPRIA (nunca reaproveitando nem
// alterando utils/demandCascade.js, que é propositalmente hard-coded em
// `sourceSocialPostId`) parametrizada pelo nome do campo de origem --
// assim a cascata já testada dos Agendamentos de redes sociais nunca é
// tocada nem arriscada por este recurso novo. `pararCronometrosRodando`
// É reaproveitado direto de lá (é genérico, não depende de nenhum campo
// de origem específico).
//
// Usado com dois campos de origem diferentes, cada um com seu próprio
// grupo de demandas-irmãs, nunca misturados:
//   - 'sourceCaptacaoId'              -> routes/captacoes.js
//   - 'sourceAcoesSazonaisActionId'   -> routes/acoesSazonais.js (só pros
//                                        tipos 'imersoes'/'treinamentos')
function createSourceCascade(sourceField) {
  function getSiblings(sourceId, excludeId) {
    if (!sourceId) return [];
    return db.get('demandas').value().filter((d) =>
      d[sourceField] === sourceId && d.id !== excludeId
    );
  }

  // Estado "editável" que uma pessoa NOVA entrando num grupo que já tem
  // demanda-irmã deve herdar -- mesma lista de campos e mesmo critério
  // (irmã mais recente por updatedAt) usados em sharedStateForNewSibling
  // de utils/demandCascade.js. Retorna null se o grupo ainda não existe
  // (nenhuma demanda-irmã criada ainda).
  function sharedStateForNewSibling(sourceId) {
    const siblings = getSiblings(sourceId, null);
    if (siblings.length === 0) return null;
    const representative = siblings.slice().sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0];
    return {
      status: representative.status,
      visibility: representative.visibility === 'pessoal' ? 'pessoal' : 'geral',
      color: representative.color || null,
      link: representative.link || null,
      checklistTitle: representative.checklistTitle || 'Checklist',
      labelIds: representative.labelIds || [],
      responsibleId: representative.responsibleId || null,
      archived: !!representative.archived,
      checklist: representative.checklist || [],
      files: representative.files || [],
      lastCompletedAt: representative.lastCompletedAt || null,
      lastCompletedDueDate: representative.lastCompletedDueDate !== undefined ? representative.lastCompletedDueDate : null,
      dueDate: representative.dueDate !== undefined ? representative.dueDate : null,
      recurrence: representative.recurrence !== undefined ? representative.recurrence : null,
      recurring: !!representative.recurring
    };
  }

  // Cria 1 demanda pra cada pessoa NOVA em `newIds` (quem já tinha card
  // nesse grupo é ignorado, dedup por sourceField+assigneeIds, mesma
  // proteção contra corrida da 114ª rodada do padrão original).
  // `titleAndDescription` = {title, description} já calculado por quem
  // chamou (routes/captacoes.js ou routes/acoesSazonais.js). `extra` =
  // {dueDate, network, brand} -- valores fixos desse registro de origem,
  // só usados quando o grupo ainda não existe (grupo já existente herda
  // de `shared`, igual ao padrão original).
  function createDemandCardsForNew(sourceId, newIds, titleAndDescription, extra, req) {
    if (!sourceId || !newIds || newIds.length === 0) return;
    const shared = sharedStateForNewSibling(sourceId);
    const ex = extra || {};
    newIds.forEach((userId) => {
      const alreadyExists = db.get('demandas').value().some((d) =>
        d[sourceField] === sourceId && (d.assigneeIds || []).includes(userId)
      );
      if (alreadyExists) return;
      const demanda = {
        id: nanoid(),
        title: titleAndDescription.title,
        description: titleAndDescription.description,
        status: shared ? shared.status : 'a_fazer',
        visibility: shared ? shared.visibility : 'geral',
        archived: shared ? shared.archived : false,
        dueDate: shared ? shared.dueDate : (ex.dueDate || null),
        recurrence: shared ? shared.recurrence : 'none',
        recurring: shared ? !!shared.recurring : false,
        assigneeIds: [userId],
        // Mesma regra de sempre (78ª rodada, pedido da Raquel): toda
        // demanda nasce com um responsável -- sem grupo existente ainda,
        // a própria pessoa vira responsável pelo card dela.
        responsibleId: (shared && shared.responsibleId) ? shared.responsibleId : userId,
        labelIds: shared ? shared.labelIds : [],
        color: shared ? shared.color : null,
        link: shared ? shared.link : null,
        checklistTitle: shared ? shared.checklistTitle : 'Checklist',
        checklist: shared ? shared.checklist : [],
        files: shared ? shared.files : [],
        lastCompletedAt: shared ? shared.lastCompletedAt : null,
        lastCompletedDueDate: shared ? shared.lastCompletedDueDate : null,
        order: -Date.now(),
        [sourceField]: sourceId,
        network: ex.network || null,
        brand: ex.brand || null,
        brands: ex.brand ? [ex.brand] : [],
        createdAt: new Date().toISOString(),
        createdBy: req.user.id,
        createdByName: req.user.name,
        updatedAt: new Date().toISOString()
      };
      db.get('demandas').push(demanda).write();
    });
  }

  // Arquiva (nunca exclui -- preserva histórico) a demanda de cada pessoa
  // removida da lista de envolvidos/responsáveis. Só mexe em quem ainda
  // não estava arquivada.
  function archiveForRemoved(sourceId, removedIds, req, detail) {
    if (!sourceId || !removedIds || removedIds.length === 0) return 0;
    const now = new Date().toISOString();
    let count = 0;
    getSiblings(sourceId, null)
      .filter((d) => !d.archived && (d.assigneeIds || []).some((id) => removedIds.includes(id)))
      .forEach((d) => {
        db.get('demandas').find({ id: d.id }).assign({
          archived: true,
          updatedAt: now,
          timeTracking: pararCronometrosRodando(d.timeTracking)
        }).write();
        count += 1;
        if (req && req.user) {
          logAudit({ user: req.user, entityType: 'demanda', entityId: d.id, entityLabel: d.title, action: 'update', details: detail, meta: { visibility: d.visibility } });
        }
      });
    return count;
  }

  // Propaga campos (título/data/marca/etc.) do registro de origem editado
  // pra TODAS as demandas-irmãs já criadas -- só grava as chaves que
  // vieram definidas e que realmente mudaram, mesma lógica de
  // syncLinkedDemandas do padrão original.
  function syncLinkedDemandas(sourceId, fields, req, excludeId, detail) {
    if (!sourceId) return 0;
    const targets = getSiblings(sourceId, excludeId);
    if (targets.length === 0) return 0;
    const now = new Date().toISOString();
    let changedCount = 0;
    targets.forEach((d) => {
      const updates = {};
      Object.keys(fields).forEach((key) => {
        if (fields[key] !== undefined && fields[key] !== d[key]) updates[key] = fields[key];
      });
      if (Object.keys(updates).length === 0) return;
      updates.updatedAt = now;
      db.get('demandas').find({ id: d.id }).assign(updates).write();
      changedCount += 1;
      if (req && req.user) {
        logAudit({ user: req.user, entityType: 'demanda', entityId: d.id, entityLabel: updates.title || d.title, action: 'update', details: detail, meta: { visibility: d.visibility } });
      }
    });
    return changedCount;
  }

  // Arquiva todas as demandas-irmãs ainda ativas -- usado quando o
  // registro de origem em si é excluído.
  function archiveAll(sourceId, req, detail) {
    if (!sourceId) return 0;
    const now = new Date().toISOString();
    let count = 0;
    getSiblings(sourceId, null).filter((d) => !d.archived).forEach((d) => {
      db.get('demandas').find({ id: d.id }).assign({
        archived: true,
        updatedAt: now,
        timeTracking: pararCronometrosRodando(d.timeTracking)
      }).write();
      count += 1;
      if (req && req.user) {
        logAudit({ user: req.user, entityType: 'demanda', entityId: d.id, entityLabel: d.title, action: 'update', details: detail, meta: { visibility: d.visibility } });
      }
    });
    return count;
  }

  return { getSiblings, sharedStateForNewSibling, createDemandCardsForNew, archiveForRemoved, syncLinkedDemandas, archiveAll };
}

module.exports = { createSourceCascade };
