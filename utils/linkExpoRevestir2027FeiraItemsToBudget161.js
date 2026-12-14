const db = require('../db');
const { logAudit } = require('./audit');

// 161ª rodada, pedido da Raquel: "eu acabei de atualizar essa planilha de
// feira, e o budget n foi atualizado automaticamente, preciso que ao
// atualizar os valores dela, seja atualizado o budget e ao atualizar o
// budget qdo tem informações da feira, tbm puxe nessa tabela, isso tudo
// deve ser automatico, tudo sincronizado" (print anexo mostrando a feira
// "ExpoRevestir 2027" da De Bacco com itens marcados "importado").
//
// Causa raiz: os itens de "ExpoRevestir 2027" foram criados pelas
// migrações 140ª/141ª rodada (ver utils/migrateImportExpoRevestirFeiraItems141.js)
// a partir de lançamentos que a Raquel tinha digitado direto no Budget
// (sem passar pela tela de Feiras). Pra nunca duplicar/alterar esses
// lançamentos já existentes, aquelas migrações criaram os itens com
// `origem: 'import'` e `budgetEntryIds: []` -- o MESMO padrão usado nos
// itens históricos de 2025/2026 (ver routes/feiras.js), que a sincronia
// automática (`syncItemToBudget`) propositalmente NUNCA toca. Isso
// resolveu a falta do item na tela na hora, mas deixou esses itens
// "travados": editar um deles dali pra frente não atualiza o Budget,
// porque a tela de Feiras pula a sincronia pra todo item com
// `origem: 'import'` -- exatamente o que a Raquel relatou agora.
//
// Diferente de 2025/2026 (que são histórico fechado, de propósito nunca
// sincroniza), "ExpoRevestir 2027" é uma feira atual/futura que a Raquel
// está editando normalmente pela tela -- não deveria ter ficado travada.
//
// Esta migração roda uma única vez e faz o que 140ª/141ª deveriam ter
// feito: em vez de só COPIAR os valores pro item (deixando os
// lançamentos originais soltos, sem ligação nenhuma), agora LIGA de
// verdade cada item aos lançamentos de onde seus valores vieram
// (`item.budgetEntryIds` + `entry.sourceFeiraId`/`sourceFeiraItemId`,
// usando a mesma correspondência por título/fornecedor que a 141ª usou
// pra agrupar) e muda `origem` de 'import' pra 'manual' -- dali pra
// frente, editar o item na tela de Feiras atualiza o Budget sozinho (e
// vice-versa, ver syncBudgetEntryBackToFeiraItem em routes/budget.js),
// exatamente como qualquer outro item lançado direto pela tela.
//
// Segurança: só liga um item aos lançamentos SE encontrar uma
// correspondência exata (mesmo nome+fornecedor, depois de tirar o
// prefixo "ExpoRevestir 2027 -") e esses lançamentos ainda não
// estiverem vinculados a nenhum outro item -- sem isso, mantém o item
// como estava (origem 'import', sem mexer), nunca força uma ligação
// incerta. Não apaga, recria nem altera nenhum valor de lançamento --
// só adiciona os dois campos de ligação (sourceFeiraId/sourceFeiraItemId)
// nos lançamentos encontrados.
const MIGRATION_NAME = 'linkExpoRevestir2027FeiraItemsToBudget161';

function ensureOneTimeMigrationsCollection() {
  db.defaults({ oneTimeMigrationsCompleted: [] }).write();
}
function hasOneTimeMigrationRun(name) {
  ensureOneTimeMigrationsCollection();
  return !!db.get('oneTimeMigrationsCompleted').find({ name }).value();
}
function markOneTimeMigrationRun(name) {
  ensureOneTimeMigrationsCollection();
  db.get('oneTimeMigrationsCompleted').push({ name, completedAt: new Date().toISOString() }).write();
}

// Mesmo suporte a typo das migrações 140ª/141ª ("ExpoRevestir"/"ExpoRevetir").
const EXPOREVESTIR_PREFIX_RE = /^Expo\s*Reve[s]?tir\s*2027\s*-\s*(.+)$/i;
const EXPOREVESTIR_MATCH_RE = /^expo\s*reve[s]?tir\s*2027/i;

function stripExpoRevestirPrefix(tituloCompra) {
  const t = String(tituloCompra || '').trim();
  const m = t.match(EXPOREVESTIR_PREFIX_RE);
  return m ? m[1].trim() : t;
}

function linkExpoRevestir2027FeiraItemsToBudget161() {
  if (hasOneTimeMigrationRun(MIGRATION_NAME)) return;

  const feira = db.get('feiras').value().find((f) =>
    f.brand === 'debacco' &&
    Number(f.ano) === 2027 &&
    /exporevestir/i.test(f.nome || '')
  );

  if (!feira) {
    console.log('[linkExpoRevestir2027FeiraItemsToBudget161] Feira "ExpoRevestir 2027" (De Bacco) não encontrada ainda -- vai tentar de novo no próximo boot.');
    return;
  }

  const itensImportados = (feira.itens || []).filter((it) => it.origem === 'import' && (!it.budgetEntryIds || it.budgetEntryIds.length === 0));
  if (itensImportados.length === 0) {
    console.log('[linkExpoRevestir2027FeiraItemsToBudget161] Nenhum item "importado" sem ligação encontrado em "ExpoRevestir 2027" -- nada a fazer.');
    markOneTimeMigrationRun(MIGRATION_NAME);
    return;
  }

  // Lançamentos já vinculados a QUALQUER item de QUALQUER feira -- nunca
  // liga um lançamento duas vezes.
  const jaVinculados = new Set();
  db.get('feiras').value().forEach((f) => {
    (f.itens || []).forEach((it) => {
      (it.budgetEntryIds || []).forEach((id) => jaVinculados.add(id));
    });
  });

  const candidatos = db.get('budgetEntries').value().filter((e) =>
    e.brand === feira.brand &&
    e.category === feira.fluxo &&
    EXPOREVESTIR_MATCH_RE.test((e.tituloCompra || '').trim()) &&
    !jaVinculados.has(e.id) &&
    !e.sourceFeiraId
  );

  const now = new Date().toISOString();
  const itensLigados = [];
  const itensNaoEncontrados = [];

  const novosItens = (feira.itens || []).map((it) => {
    if (it.origem !== 'import' || (it.budgetEntryIds && it.budgetEntryIds.length > 0)) return it;
    const chave = (it.nome || '') + '|' + (it.fornecedor || '');
    const correspondentes = candidatos.filter((e) =>
      !jaVinculados.has(e.id) &&
      (stripExpoRevestirPrefix(e.tituloCompra) + '|' + (e.fornecedor || '')) === chave
    );
    if (correspondentes.length === 0) {
      itensNaoEncontrados.push(it.nome);
      return it;
    }
    correspondentes.forEach((e) => {
      jaVinculados.add(e.id);
      db.get('budgetEntries').find({ id: e.id }).assign({
        sourceFeiraId: feira.id,
        sourceFeiraItemId: it.id,
        updatedAt: now
      }).write();
    });
    itensLigados.push(it.nome);
    return Object.assign({}, it, {
      origem: 'manual',
      budgetEntryIds: correspondentes.map((e) => e.id)
    });
  });

  db.get('feiras').find({ id: feira.id }).assign({
    itens: novosItens,
    updatedAt: now,
    updatedBy: 'Sistema (manutenção 161ª rodada)',
    updatedById: null
  }).write();

  const feiraLabel = String(feira.nome || '').includes(String(feira.ano))
    ? feira.nome
    : `${feira.nome} ${feira.ano}`;

  logAudit({
    user: { id: 'system', name: 'Sistema (manutenção 161ª rodada)' },
    entityType: 'feira',
    entityId: feira.id,
    entityLabel: feiraLabel,
    action: 'update',
    details: `Sincronia Feira <-> Budget ligada (161ª rodada) pra ${itensLigados.length} item(ns): ${itensLigados.join(', ') || '(nenhum)'}.` +
      (itensNaoEncontrados.length ? ` Sem lançamento correspondente encontrado (ficaram como estavam, sem ligar): ${itensNaoEncontrados.join(', ')}.` : '')
  });

  console.log(`[linkExpoRevestir2027FeiraItemsToBudget161] ${itensLigados.length} item(ns) ligado(s) pra "${feiraLabel}"${itensNaoEncontrados.length ? `; ${itensNaoEncontrados.length} sem correspondência encontrada` : ''}.`);
  markOneTimeMigrationRun(MIGRATION_NAME);
}

module.exports = { linkExpoRevestir2027FeiraItemsToBudget161 };
