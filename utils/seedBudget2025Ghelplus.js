const db = require('../db');
const { nanoid } = require('./id');
const { ENTRIES_2025_GHELPLUS } = require('./budget2025GhelplusData');

// 172ª rodada -- a Raquel mandou a planilha antiga "2026- BUDGET GHELPLUS.xlsx"
// (usada antes da Papoi) e pediu pra conferir o Budget inteiro -- planejado,
// realizado e feiras -- de 2025 e 2026, e lançar o que não estivesse lançado
// ainda. 2026 (Planejado, Realizado) e as feiras FEICON 2025/2026 já estavam
// 100% batendo com a planilha (nada faltando). 2025, porém, estava
// COMPLETAMENTE vazio no Budget da Papoi (Planejado R$0,00) -- a planilha só
// tinha a aba "BUDGET PLANEJADO 2025" (não existe aba Realizado 2025, então
// todo lançamento daqui nasce só com planejado, sem realizado).
//
// Mesmo padrão de sempre (idempotente, só roda se a coleção ainda não tiver
// nenhum lançamento desse lote, ver seedBudget2026GhelplusGranular.js).
//
// IMPORTANTE -- o que este seed NÃO inclui, de propósito:
// - A seção "FEIRAS E EVENTOS" da aba 2025 (R$ 391.615,53): tinha itens do
//   Feicon (ex.: "Feicon - Espaço", "Feicon - Montagem Estande") e também
//   parcelas pagas em 2025 por conta do Feicon 2026 (ex.: "Feicon 2026 -
//   Espaço", "Feicon 2026 - Aumento de espaço", "Feicon 2026 - Montagem -
//   100m² - 150 mil"). As feiras FEICON 2025 e FEICON 2026 já existem na
//   Papoi (importadas antes) e os itens visíveis nelas não batem exatamente
//   com esses nomes -- pra não arriscar lançar em duplicidade (mesmo gasto
//   contado 2x), ficou de fora até a Raquel confirmar se esses valores já
//   estão cobertos pelas feiras existentes ou se precisam ser lançados à
//   parte.
// - A seção "TRANSPORTE" (R$ 74.000,00 -- plotagem/reforma de veículos): não
//   existe fluxo (Budget) equivalente cadastrado hoje pra GhelPlus. Ficou de
//   fora até a Raquel decidir em qual fluxo isso deve entrar.
const BATCH = 'ghelplus-2025-v1';

function seedBudget2025Ghelplus() {
  const already = db.get('budgetEntries').filter({ brand: 'ghelplus', year: 2025, importBatch: BATCH }).value();
  if (already.length > 0) {
    console.log(`[seedBudget2025Ghelplus] Pulado: já existem ${already.length} lançamento(s) de GhelPlus/2025 (lote ${BATCH}) no banco.`);
    return;
  }

  const now = new Date().toISOString();
  const rows = ENTRIES_2025_GHELPLUS.map((e) => ({
    id: nanoid(),
    brand: 'ghelplus',
    category: e.category,
    year: 2025,
    month: e.month,
    planejado: e.planejado === undefined ? null : e.planejado,
    realizado: null,
    fornecedor: e.fornecedor || '',
    tituloCompra: e.tituloCompra || '',
    quantidade: e.quantidade === undefined ? null : e.quantidade,
    notes: '',
    importBatch: BATCH,
    createdAt: now,
    updatedAt: now,
    updatedBy: 'Importação automática',
    updatedById: null
  }));
  rows.forEach((row) => db.get('budgetEntries').push(row).write());
  console.log(`[seedBudget2025Ghelplus] Importados ${rows.length} lançamentos de Orçamento GhelPlus/2025 (planejado, planilha antiga).`);
}

module.exports = { seedBudget2025Ghelplus };
