const db = require('../db');
const { logAudit } = require('./audit');
const feirasRouter = require('../routes/feiras');

// 163ª rodada, pedido da Raquel depois de conferir a 162ª rodada e me
// mandar a lista definitiva e confirmada da feira "ExpoRevestir 2027"
// (De Bacco) lado a lado com o que estava (errado) no Budget: "isso é
// tudo que deve estar lançado como Feira ExpoRevestir 2027, esses
// valores estão corretos e foram pagos todos em dezembro de 2026 [...]
// isso é o que esta no budget e que vc deve alterar, para ficar
// exatamente igual ao que esta cadastrado nas feiras" + depois, sobre
// Planejado/Realizado: "sim, quero que ajuste p que bate certinho nos
// dois lugares, e que esteja dentro do realizado".
//
// Causa raiz NOVA, achada analisando esse pedido (além da trava de nome
// +fornecedor já corrigida pela 161ª/162ª): `createBudgetEntriesForItem`
// (routes/feiras.js) sempre lançava no Budget usando `feira.ano` como o
// ano do lançamento -- certo pra quase toda feira (ano do evento = ano do
// orçamento), MAS essa feira se chama "ExpoRevestir 2027" com `ano: 2027`
// só porque é a EDIÇÃO do evento que vai acontecer em 2027, enquanto o
// gasto de verdade (sinal, taxas, etc.) foi todo pago em 2026 -- exatamente
// como a importação original (140ª/141ª rodada) já tinha percebido e por
// isso lançou os itens originais com `year: 2026` na mão. Qualquer edição
// feita depois disso pela tela normal (que usa a sincronia automática,
// não aquelas migrações) ia lançar em 2027 -- o Budget de 2026, que é
// onde a Raquel realmente olha, nunca recebia a atualização. Corrigido
// agora de vez: `routes/feiras.js` passou a usar `feira.anoOrcamento`
// (quando preenchido) em vez de `feira.ano` pro ano do lançamento; esta
// migração seta esse campo pra 2026 nessa feira -- dali pra frente,
// QUALQUER edição feita pela tela (Feira ou Budget) lança/aparece sempre
// no ano certo, sem precisar de mais nenhuma correção.
//
// O que esta migração faz (nome diferente de 161ª/162ª, roda mesmo com
// elas já concluídas):
// 1) Seta `feira.anoOrcamento = 2026`.
// 2) Apaga TODOS os lançamentos do Budget que pareçam pertencer a essa
//    feira (mesma marca+categoria+prefixo "ExpoRevestir 2027" no título),
//    de QUALQUER ano e ligados ou não -- limpa de vez qualquer duplicata
//    ou órfão que tenha sobrado de rodadas anteriores (ex.: um item
//    renomeado que a 162ª preferiu não arriscar apagar sozinha).
// 3) Recria do zero um lançamento por item, pro ano certo (2026), com
//    Planejado E Realizado iguais ao valor ATUAL de cada item na Feira
//    (pedido explícito: já foram todos pagos) -- e liga (`origem:
//    'manual'`, `budgetEntryIds`) cada item ao(s) lançamento(s) criado(s),
//    pra sincronizar sozinho dali pra frente, nos dois sentidos.
//
// Segurança: só mexe na feira "ExpoRevestir 2027" (De Bacco) -- mesmo
// critério de identificação das migrações 140ª/141ª/161ª/162ª, nunca
// toca em nenhuma outra feira/lançamento. Como a Raquel confirmou
// explicitamente os valores atuais da Feira como corretos (e pediu pra
// forçar o Budget a bater com eles), este é o único dos 4 scripts dessa
// série que tem permissão pra apagar lançamento sem ter certeza de que é
// "o mesmo item" -- os anteriores (161ª/162ª) são deliberadamente mais
// conservadores.
const MIGRATION_NAME = 'linkExpoRevestir2027FeiraItemsToBudget163';
const ANO_ORCAMENTO_EXPOREVESTIR_2027 = 2026;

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

// Mesmo suporte a typo das migrações anteriores ("ExpoRevestir"/"ExpoRevetir").
const EXPOREVESTIR_MATCH_RE = /^expo\s*reve[s]?tir\s*2027/i;

function linkExpoRevestir2027FeiraItemsToBudget163() {
  if (hasOneTimeMigrationRun(MIGRATION_NAME)) return;

  const feira = db.get('feiras').value().find((f) =>
    f.brand === 'debacco' &&
    Number(f.ano) === 2027 &&
    /exporevestir/i.test(f.nome || '')
  );

  if (!feira) {
    console.log('[linkExpoRevestir2027FeiraItemsToBudget163] Feira "ExpoRevestir 2027" (De Bacco) não encontrada ainda -- vai tentar de novo no próximo boot.');
    return;
  }

  if (feira.anoOrcamento !== ANO_ORCAMENTO_EXPOREVESTIR_2027) {
    db.get('feiras').find({ id: feira.id }).assign({ anoOrcamento: ANO_ORCAMENTO_EXPOREVESTIR_2027 }).write();
  }
  const feiraAtual = db.get('feiras').find({ id: feira.id }).value();

  if (!feiraAtual.fluxo) {
    console.log('[linkExpoRevestir2027FeiraItemsToBudget163] Feira sem fluxo definido -- não lança nada no Budget, nada a fazer.');
    markOneTimeMigrationRun(MIGRATION_NAME);
    return;
  }

  const entriesAntigas = db.get('budgetEntries').value().filter((e) =>
    e.brand === feiraAtual.brand &&
    e.category === feiraAtual.fluxo &&
    EXPOREVESTIR_MATCH_RE.test((e.tituloCompra || '').trim())
  );
  entriesAntigas.forEach((e) => db.get('budgetEntries').remove({ id: e.id }).write());

  const req = { user: { id: 'system', name: 'Sistema (manutenção 163ª rodada)' } };
  const now = new Date().toISOString();
  const resumoItens = [];

  const novosItens = feiraAtual.itens.map((it) => {
    // Realizado = Planejado = valor atual da Feira em cada mês (pedido
    // explícito da Raquel: esses valores já foram todos pagos em
    // dezembro/2026, então devem "estar dentro do realizado").
    const realizadoPorMes = {};
    (it.valores || []).forEach((v, idx) => {
      if (v !== null && v !== undefined && v !== 0) realizadoPorMes[idx + 1] = v;
    });
    const novosIds = feirasRouter.createBudgetEntriesForItem(feiraAtual, it, req, realizadoPorMes);
    resumoItens.push(`${it.nome} (${novosIds.length} lançamento(s), R$ ${(it.total || 0).toFixed(2)})`);
    return Object.assign({}, it, { origem: 'manual', budgetEntryIds: novosIds });
  });

  db.get('feiras').find({ id: feiraAtual.id }).assign({
    itens: novosItens,
    updatedAt: now,
    updatedBy: 'Sistema (manutenção 163ª rodada)',
    updatedById: null
  }).write();

  const feiraLabel = String(feiraAtual.nome || '').includes(String(feiraAtual.ano))
    ? feiraAtual.nome
    : `${feiraAtual.nome} ${feiraAtual.ano}`;

  logAudit({
    user: { id: 'system', name: 'Sistema (manutenção 163ª rodada)' },
    entityType: 'feira',
    entityId: feiraAtual.id,
    entityLabel: feiraLabel,
    action: 'update',
    details: `Reconciliação total Feira <-> Budget (163ª rodada, confirmada pela Raquel): removido(s) ${entriesAntigas.length} lançamento(s) antigo(s)/órfão(s) de "${feiraLabel}" e recriado(s) ${novosItens.length} item(ns) do zero no Budget de ${ANO_ORCAMENTO_EXPOREVESTIR_2027} (Planejado = Realizado = valor atual da Feira, já pago): ${resumoItens.join(', ')}. ano orçamentário da feira fixado em ${ANO_ORCAMENTO_EXPOREVESTIR_2027} -- edições futuras (Feira ou Budget) continuam lançando nesse ano automaticamente.`
  });

  console.log(`[linkExpoRevestir2027FeiraItemsToBudget163] ${entriesAntigas.length} lançamento(s) antigo(s) removido(s), ${novosItens.length} item(ns) recriado(s) do zero no Budget de ${ANO_ORCAMENTO_EXPOREVESTIR_2027} (Planejado=Realizado=valor atual da Feira).`);
  markOneTimeMigrationRun(MIGRATION_NAME);
}

module.exports = { linkExpoRevestir2027FeiraItemsToBudget163 };
