const db = require('../db');
const { logAudit } = require('./audit');
const feirasRouter = require('../routes/feiras');

// 162ª rodada, pedido da Raquel depois de já ter feito o deploy da 161ª
// rodada e conferido de novo a feira "ExpoRevestir 2027" (De Bacco): "eu
// ja fiz o push, e n atualizou, vou atualizar dessa vez de forma manual,
// mas nas proximas tem que funcionar certinho".
//
// Causa raiz: a 161ª rodada (ver utils/linkExpoRevestir2027FeiraItemsToBudget161.js)
// só ligava um item ao lançamento do Budget quando o NOME (sem o prefixo
// "ExpoRevestir 2027 - ") E o FORNECEDOR batiam exatamente. Pelo menos
// alguns itens (ex.: valores/fornecedor corrigidos na tela de Feiras
// depois que o lançamento nasceu no Budget pela importação 140ª/141ª, ou
// item sem fornecedor nenhum lançado) não bateram por causa disso e
// ficaram de fora -- "itensNaoEncontrados" daquela migração. Pior: a
// 161ª se marca como concluída pra sempre assim que roda uma vez, mesmo
// deixando itens de fora, então ela NUNCA tentaria de novo sozinha, nem
// depois de corrigida -- por isso o deploy de hoje "não atualizou" esses
// itens específicos, exatamente como a Raquel relatou.
//
// Esta roda de novo, com nome de migração diferente (pra não ser pulada
// pelo "já rodou uma vez" da 161ª), e com 2 mudanças:
//
// 1) Relaxa o critério de correspondência: só exige o NOME bater (ignora
//    fornecedor) -- cobre os casos em que só o fornecedor divergiu.
//
// 2) Pra item que CONTINUAR sem nenhuma correspondência por nome (ex.:
//    item renomeado na Feira depois do import original, como
//    "Taxas Obrigatórias (seguro)" -> "Taxas Obrigatórias (Plano Prata-
//    seguro)"), em vez de deixar travado de novo, cria um lançamento novo
//    no Budget a partir do valor ATUAL do item na Feira (que a Raquel
//    confirmou ser o correto), usando a mesma função
//    `createBudgetEntriesForItem` que qualquer item "manual" normal já
//    usa (testada) -- e marca o item como `origem: 'manual'`, então
//    qualquer edição dali pra frente sincroniza sozinha, nos dois
//    sentidos, pra sempre.
//
// Segurança: nunca apaga nem desvincula um lançamento do Budget que já
// esteja ligado a outro item. Pra item que tinha lançamento ANTIGO
// batendo por nome (caso 1), apaga só ESSE(S) lançamento(s) específico(s)
// antes de recriar (preservando "Realizado" já digitado manualmente,
// mesmo esquema já usado pela sincronia normal) -- nunca mexe num
// lançamento de nome diferente. Pra item sem nenhuma correspondência
// (caso 2), NUNCA apaga nenhum lançamento antigo "órfão" que possa ter
// sobrado com o nome velho -- só cria o novo, linkado; se sobrar um
// lançamento antigoórfão (de um item renomeado), ele fica visível sem
// estar ligado a nada, registrado no log de auditoria pra revisão manual
// -- nunca decide sozinha se um lançamento "parecido" é ou não o mesmo
// item renomeado.
const MIGRATION_NAME = 'linkExpoRevestir2027FeiraItemsToBudget162';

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

// Mesmo suporte a typo das migrações 140ª/141ª/161ª ("ExpoRevestir"/"ExpoRevetir").
const EXPOREVESTIR_PREFIX_RE = /^Expo\s*Reve[s]?tir\s*2027\s*-\s*(.+)$/i;
const EXPOREVESTIR_MATCH_RE = /^expo\s*reve[s]?tir\s*2027/i;

function stripExpoRevestirPrefix(tituloCompra) {
  const t = String(tituloCompra || '').trim();
  const m = t.match(EXPOREVESTIR_PREFIX_RE);
  return m ? m[1].trim() : t;
}
// Normaliza só espaços/maiúsculas -- nunca tenta "adivinhar" nomes
// parecidos (ex.: não aproxima "(seguro)" de "(Plano Prata- seguro)").
function normalizeNome(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function linkExpoRevestir2027FeiraItemsToBudget162() {
  if (hasOneTimeMigrationRun(MIGRATION_NAME)) return;

  const feira = db.get('feiras').value().find((f) =>
    f.brand === 'debacco' &&
    Number(f.ano) === 2027 &&
    /exporevestir/i.test(f.nome || '')
  );

  if (!feira) {
    console.log('[linkExpoRevestir2027FeiraItemsToBudget162] Feira "ExpoRevestir 2027" (De Bacco) não encontrada ainda -- vai tentar de novo no próximo boot.');
    return;
  }

  const itensImportados = (feira.itens || []).filter((it) => it.origem === 'import' && (!it.budgetEntryIds || it.budgetEntryIds.length === 0));
  if (itensImportados.length === 0) {
    console.log('[linkExpoRevestir2027FeiraItemsToBudget162] Nenhum item "importado" sem ligação encontrado em "ExpoRevestir 2027" -- nada a fazer.');
    markOneTimeMigrationRun(MIGRATION_NAME);
    return;
  }

  // Lançamentos já vinculados a QUALQUER item de QUALQUER feira -- nunca
  // liga/mexe num lançamento duas vezes.
  const jaVinculados = new Set();
  db.get('feiras').value().forEach((f) => {
    (f.itens || []).forEach((it) => {
      (it.budgetEntryIds || []).forEach((id) => jaVinculados.add(id));
    });
  });

  const candidatosBase = db.get('budgetEntries').value().filter((e) =>
    e.brand === feira.brand &&
    e.category === feira.fluxo &&
    EXPOREVESTIR_MATCH_RE.test((e.tituloCompra || '').trim()) &&
    !jaVinculados.has(e.id) &&
    !e.sourceFeiraId
  );

  const now = new Date().toISOString();
  const req = { user: { id: 'system', name: 'Sistema (manutenção 162ª rodada)' } };
  const itensLigadosPorNome = [];
  const itensCriadosNovo = [];
  const itensAmbiguos = [];
  const itensSemValorPraLancar = [];

  const novosItens = (feira.itens || []).map((it) => {
    if (it.origem !== 'import' || (it.budgetEntryIds && it.budgetEntryIds.length > 0)) return it;

    const chave = normalizeNome(it.nome);
    const correspondentes = candidatosBase.filter((e) =>
      !jaVinculados.has(e.id) &&
      normalizeNome(stripExpoRevestirPrefix(e.tituloCompra)) === chave
    );

    // Entre os lançamentos que batem por nome, podem existir vários (um
    // por mês) -- isso é normal e esperado, todos pertencem ao mesmo
    // item. Ambíguo de verdade só seria achar nomes-base DIFERENTES
    // batendo; como filtramos por igualdade exata de nome, isso nunca
    // acontece aqui -- mantido só por segurança/clareza do código.
    if (correspondentes.length > 1) {
      const nomesDistintos = new Set(correspondentes.map((e) => normalizeNome(stripExpoRevestirPrefix(e.tituloCompra))));
      if (nomesDistintos.size > 1) {
        itensAmbiguos.push(it.nome);
        return it;
      }
    }

    // Preserva "Realizado" já lançado manualmente nos lançamentos antigos
    // que vão ser apagados (mesmo cuidado da sincronia normal/161ª).
    const realizadoPorMes = {};
    correspondentes.forEach((e) => {
      if (e.realizado !== null && e.realizado !== undefined) realizadoPorMes[e.month] = e.realizado;
    });

    if (correspondentes.length > 0) {
      // Caso 1: achou lançamento(s) antigo(s) batendo só por nome (sem
      // exigir fornecedor) -- apaga só esses e recria com o valor atual
      // do item na Feira (confirmado correto pela Raquel).
      correspondentes.forEach((e) => db.get('budgetEntries').remove({ id: e.id }).write());
    }

    const novosIds = feirasRouter.createBudgetEntriesForItem(feira, it, req, realizadoPorMes);
    if (novosIds.length === 0) {
      // Item sem nenhum valor lançado em nenhum mês (e sem Realizado
      // preservado) -- createBudgetEntriesForItem não cria nada; mantém
      // o item como 'import' pra não "inventar" um lançamento vazio, e
      // registra pra revisão.
      itensSemValorPraLancar.push(it.nome);
      return it;
    }

    correspondentes.forEach((e) => jaVinculados.add(e.id));
    novosIds.forEach((id) => jaVinculados.add(id));

    if (correspondentes.length > 0) itensLigadosPorNome.push(it.nome);
    else itensCriadosNovo.push(it.nome);

    return Object.assign({}, it, {
      origem: 'manual',
      budgetEntryIds: novosIds
    });
  });

  db.get('feiras').find({ id: feira.id }).assign({
    itens: novosItens,
    updatedAt: now,
    updatedBy: 'Sistema (manutenção 162ª rodada)',
    updatedById: null
  }).write();

  const feiraLabel = String(feira.nome || '').includes(String(feira.ano))
    ? feira.nome
    : `${feira.nome} ${feira.ano}`;

  logAudit({
    user: { id: 'system', name: 'Sistema (manutenção 162ª rodada)' },
    entityType: 'feira',
    entityId: feira.id,
    entityLabel: feiraLabel,
    action: 'update',
    details: `Sincronia Feira <-> Budget (162ª rodada, correspondência só por nome): ` +
      `${itensLigadosPorNome.length} item(ns) religado(s) a lançamento(s) existente(s) (valor atualizado pro valor atual da Feira): ${itensLigadosPorNome.join(', ') || '(nenhum)'}. ` +
      `${itensCriadosNovo.length} item(ns) sem lançamento correspondente -- lançamento novo criado a partir do valor atual da Feira: ${itensCriadosNovo.join(', ') || '(nenhum)'}.` +
      (itensAmbiguos.length ? ` ATENÇÃO -- correspondência ambígua, não mexido, revisar manualmente: ${itensAmbiguos.join(', ')}.` : '') +
      (itensSemValorPraLancar.length ? ` Item(ns) sem nenhum valor lançado em nenhum mês (não criado nada, continua como 'import'): ${itensSemValorPraLancar.join(', ')}.` : '')
  });

  console.log(`[linkExpoRevestir2027FeiraItemsToBudget162] ${itensLigadosPorNome.length} religado(s), ${itensCriadosNovo.length} criado(s) novo(s), ${itensAmbiguos.length} ambíguo(s), ${itensSemValorPraLancar.length} sem valor pra lançar.`);
  markOneTimeMigrationRun(MIGRATION_NAME);
}

module.exports = { linkExpoRevestir2027FeiraItemsToBudget162 };
