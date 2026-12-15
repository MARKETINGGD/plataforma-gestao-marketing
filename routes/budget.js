const express = require('express');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { resolveUserName } = require('../utils/names');
const { notifyAcoesSazonais } = require('../utils/acoesSazonaisSync');
const shareLinks = require('../utils/shareLinks');

const router = express.Router();

// Aba "Orçamento" — planejado x realizado de marketing, por marca/categoria/mês.
// v1: lançamento manual. Uma próxima rodada pode puxar o "realizado" direto
// das APIs do Tráfego Pago (investimento mensal) e da Ações Sazonais
// (orçamento aprovado x investido), em vez de digitar de novo aqui.

// Fluxos de lançamento fixos (mesma estrutura usada na planilha de orçamento
// anual) — usados como opções da "categoria" de cada lançamento.
// Lista genérica (usada por De Bacco e qualquer marca sem lista própria).
const FLUXOS = [
  'Institucional',
  'Ações Sociais',
  'Relacionamento',
  'Immersiones',
  'Redes Sociais',
  'Cenografia',
  'Brindes',
  'PDV',
  'Feiras/Eventos',
  'Showroom',
  'Expositores Padrão',
  'Expositores Especiais',
  'Equipamentos'
];

// Lista da GhelPlus (23ª rodada) — nome + número do fluxo, exatamente como na
// planilha oficial de orçamento ("2026- BUDGET GHELPLUS.xlsx", abas
// PLANEJADO 2026/REALIZADO 2026). "Immersiones" não existe nessa planilha
// (não é usado pela GhelPlus); "Promoções" é novo (existe na planilha, mas
// sem nenhum lançamento em 2026 ainda).
const FLUXOS_GHELPLUS = [
  'Institucional - 2.5.2.3',
  'Ações Sociais - 2.5.2.4',
  'Relacionamento - 2.5.2.21',
  'Redes Sociais - 2.5.2.5',
  'Cenografia - 2.5.2.6',
  'Brindes - 2.5.2.8',
  'PDV - 2.5.2.12',
  'Feiras e Eventos - 2.5.2.22',
  'Showroom - 2.5.2.13',
  'Expositores Padrão - 2.5.2.14',
  'Expositores Especiais - 2.5.2.20',
  'Equipamentos - 1.2.5.1',
  'Promoções - 2.5.23'
];

// Lista da De Bacco (24ª rodada, +"Showroom" na 25ª) — mesmo esquema nome +
// número do fluxo, vindo da planilha oficial ("2026 - BUDGET DE BACCO",
// abas PLANEJADO 2026/REALIZADO 2026). Diferente da GhelPlus, a De Bacco
// usa "Immersiones" (é a marca que originou esse fluxo) e não tem
// "Promoções". "Showroom" (2.5.3.13) foi adicionado na 25ª rodada — ao
// reimportar a planilha linha a linha, apareceu um fluxo Showroom que a
// importação da 24ª rodada (que só somava totais) não tinha capturado.
const FLUXOS_DEBACCO = [
  'Institucional - 2.5.3.3',
  'Ações Sociais - 2.5.3.4',
  'Relacionamento - 2.5.3.22',
  'Immersiones - 2.5.3.2',
  'Redes Sociais - 2.5.3.5',
  'Cenografia - 2.5.3.6',
  'Brindes - 2.5.3.8',
  'PDV - 2.5.3.12',
  'Feiras/Eventos - 2.5.3.1',
  'Showroom - 2.5.3.13',
  'Expositores Padrão - 2.5.3.14',
  'Expositores Especiais - 2.5.3.21',
  'Equipamentos - 1.2.6.1'
];

const FLUXOS_BY_BRAND = { ghelplus: FLUXOS_GHELPLUS, debacco: FLUXOS_DEBACCO };

function accessOf(req) {
  const user = db.get('users').find({ id: req.user.id }).value();
  return user ? (user.permissions || {}).budget || 'none' : 'none';
}

// Usado por routes/feiras.js (41ª rodada) — só permite acesso a quem já tem
// permissão de "budget", já que uma feira é sempre lançada dentro de um
// fluxo do orçamento. Fica aqui pra não duplicar a checagem de permissão.
//
// 103ª rodada, pedido da Raquel: novo valor 'visualizar' (ver
// sanitizePermissions em routes/auth.js) -- já cai certinho nas 2 funções
// abaixo sem precisar mudar nada aqui: `hasBudgetView` só exige diferente
// de 'none' (então 'visualizar' já contava como acesso de leitura) e
// `hasBudgetEdit` só libera 'editor'/'admin' (então 'visualizar' continua
// sem poder criar/editar/excluir lançamento). O Orçamento já nascia
// privado por padrão desde sempre (`requireBudgetView` abaixo já bloqueava
// quem tinha 'none') -- a novidade é só o admin agora poder liberar
// 'visualizar' pra alguém ver sem dar junto a permissão de editar.
function hasBudgetEdit(req) {
  const access = accessOf(req);
  return access === 'editor' || access === 'admin';
}
function hasBudgetView(req) {
  return accessOf(req) !== 'none';
}

function requireBudgetView(req, res, next) {
  if (accessOf(req) === 'none') return res.status(403).json({ error: 'Você não tem acesso à aba de Orçamento.' });
  next();
}

function requireBudgetEdit(req, res, next) {
  const access = accessOf(req);
  if (access !== 'editor' && access !== 'admin') return res.status(403).json({ error: 'Você não tem permissão para editar o Orçamento.' });
  next();
}

router.get('/meta', requireAuth, requireBudgetView, (req, res) => {
  const { brand } = req.query;
  res.json({ fluxos: (brand && FLUXOS_BY_BRAND[brand]) || FLUXOS });
});

router.get('/', requireAuth, requireBudgetView, (req, res) => {
  const { brand, year } = req.query;
  let entries = db.get('budgetEntries').value();
  if (brand) entries = entries.filter((e) => e.brand === brand);
  if (year) entries = entries.filter((e) => String(e.year) === String(year));
  // Nome resolvido ao vivo (20ª rodada) — ver utils/names.js.
  entries = entries.map((e) => Object.assign({}, e, { updatedBy: resolveUserName(e.updatedById, e.updatedBy) }));
  res.json({ entries });
});

// ---------- link externo (66ª rodada, "Rodada H" da Pendência 51) ----------
// Um link por marca -- só o tipo "leitura" por enquanto (ver comentário
// no topo de utils/shareLinks.js sobre a parte de edição). Rota pública
// SEM requireAuth, igual ao mesmo padrão já usado em Influencers/
// Dashboards. **Precisa ficar ANTES de "PUT/DELETE /:id" abaixo** --
// senão "/public-link" seria capturado por "/:id" (com id="public-link")
// primeiro, já que o Express tenta as rotas na ordem em que foram
// registradas (bug real encontrado testando esta rodada: `DELETE
// /public-link` batia em `DELETE /:id` e devolvia "Lançamento não
// encontrado" em vez de revogar o link).
router.get('/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'budget') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const entries = db.get('budgetEntries').value()
    .filter((e) => e.brand === link.scopeKey)
    .map((e) => Object.assign({}, e, { updatedBy: resolveUserName(e.updatedById, e.updatedBy) }));
  res.json({ brand: link.scopeKey, entries });
});
router.get('/public-link', requireAuth, requireBudgetEdit, (req, res) => {
  const { brand } = req.query;
  const link = shareLinks.getLink('budget', brand);
  res.json({ publicToken: link ? link.token : null });
});
router.post('/public-link/generate', requireAuth, requireBudgetEdit, (req, res) => {
  const { brand } = req.body || {};
  if (!brand) return res.status(400).json({ error: 'Escolha a marca.' });
  const token = shareLinks.generateLink('budget', brand, req);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'budget:' + brand, entityLabel: 'Budget · ' + brand, action: 'generate_public_link' });
  res.json({ publicToken: token });
});
router.delete('/public-link', requireAuth, requireBudgetEdit, (req, res) => {
  const { brand } = req.query;
  shareLinks.revokeLink('budget', brand);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'budget:' + brand, entityLabel: 'Budget · ' + brand, action: 'revoke_public_link' });
  res.json({ ok: true });
});

router.post('/', requireAuth, requireBudgetEdit, (req, res) => {
  const { brand, category, year, month, planejado, realizado, notes, fornecedor, tituloCompra, quantidade, recorrente, influencerId, feiraId } = req.body || {};
  if (!brand || !category || !year || !month) {
    return res.status(400).json({ error: 'Preencha marca, categoria, ano e mês.' });
  }
  const linkCheck = validateInfluencerLink(influencerId, brand);
  if (linkCheck.error) return res.status(400).json({ error: linkCheck.error });
  const feiraLinkCheck = validateFeiraLink(feiraId, brand);
  if (feiraLinkCheck.error) return res.status(400).json({ error: feiraLinkCheck.error });
  // Proteção simples contra duplo clique / reenvio de rede: se já existe um
  // lançamento IDÊNTICO (mesma marca, categoria, ano, mês, título e valores
  // de planejado/realizado) criado há poucos segundos, rejeita em vez de
  // criar outro igual.
  const novoPlanejadoCheck = planejado === '' || planejado === undefined ? null : Number(planejado);
  const novoRealizadoCheck = realizado === '' || realizado === undefined ? null : Number(realizado);
  const novoTituloCheck = tituloCompra || '';
  const agora = Date.now();
  const possivelDuplicado = db.get('budgetEntries').value().find((e) =>
    e.brand === brand &&
    e.category === category &&
    Number(e.year) === Number(year) &&
    Number(e.month) === Number(month) &&
    (e.tituloCompra || '') === novoTituloCheck &&
    e.planejado === novoPlanejadoCheck &&
    e.realizado === novoRealizadoCheck &&
    e.createdAt &&
    (agora - new Date(e.createdAt).getTime()) < 5000
  );
  if (possivelDuplicado) {
    return res.status(409).json({ error: 'Esse lançamento parece ter sido enviado duas vezes — já existe um idêntico criado agora há pouco.' });
  }
  const entry = {
    id: nanoid(),
    brand,
    category,
    year: Number(year),
    month: Number(month),
    planejado: planejado === '' || planejado === undefined ? null : Number(planejado),
    realizado: realizado === '' || realizado === undefined ? null : Number(realizado),
    notes: notes || '',
    fornecedor: fornecedor || '',
    tituloCompra: tituloCompra || '',
    quantidade: quantidade === '' || quantidade === undefined ? null : Number(quantidade),
    // 112ª rodada, pedido da Raquel: lançamento "recorrente" (compra que se
    // repete todo ano) pode ser puxado automaticamente pro ano seguinte via
    // POST /api/budget/pull-recurring, logo abaixo.
    recorrente: recorrente === true || recorrente === 'true',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    updatedBy: req.user.name,
    updatedById: req.user.id
  };
  db.get('budgetEntries').push(entry).write();
  logAudit({ user: req.user, entityType: 'budgetEntry', entityId: entry.id, entityLabel: `${brand} · ${category} · ${month}/${year}`, action: 'create' });
  // 41ª rodada, pedido da Raquel: "ao criar uma feira, showroom especial
  // dentro do budget, se ele ainda não existir no dash, ele deve ser
  // criado" — só dispara pra lançamento no fluxo de Showroom, com título
  // da compra preenchido (usado como nome do lojista lá). Dedup por
  // sourcePlataformaBudgetEntryId (ver routes/integrations.js do dashboard
  // de Ações Sazonais). Best-effort, nunca falha o lançamento aqui.
  if (entry.category.toLowerCase().startsWith('showroom') && entry.tituloCompra) {
    notifyAcoesSazonais('sync-showroom', { brand: entry.brand, lojista: entry.tituloCompra, sourceBudgetEntryId: entry.id });
  }
  // 174ª rodada: vincular a um influencer, se escolhido no formulário.
  if (linkCheck.influencer) {
    linkBudgetEntryToInfluencer(entry, linkCheck.influencer);
  }
  // 175ª rodada: vincular a uma feira, se escolhida no formulário.
  if (feiraLinkCheck.feira) {
    linkBudgetEntryToFeira(entry, feiraLinkCheck.feira);
  }
  res.json({ entry: db.get('budgetEntries').find({ id: entry.id }).value() });
});

// 112ª rodada, pedido da Raquel: "tem compras que vao se repetir de um ano
// pro outro... tem como marcar algumas pra que elas apareçam novamente na
// planilha do ano seguinte?" -- puxa pro ano de destino (toYear) todo
// lançamento marcado recorrente:true no ano de origem (fromYear), da mesma
// marca, repetindo fluxo/fornecedor/título/mês/quantidade/planejado. O
// Realizado sempre nasce zerado (ainda não foi gasto nada no ano novo).
// Dedup: não duplica se já existir lançamento com o mesmo
// fluxo+fornecedor+título+mês no ano de destino (permite clicar de novo
// sem duplicar linhas já puxadas, ou puxar depois de editar alguma coisa).
router.post('/pull-recurring', requireAuth, requireBudgetEdit, (req, res) => {
  const { brand, fromYear, toYear } = req.body || {};
  if (!brand || !fromYear || !toYear) {
    return res.status(400).json({ error: 'Informe marca, ano de origem e ano de destino.' });
  }
  const fy = Number(fromYear);
  const ty = Number(toYear);
  if (!fy || !ty || fy === ty) {
    return res.status(400).json({ error: 'Ano de origem e ano de destino precisam ser diferentes.' });
  }
  const all = db.get('budgetEntries').value();
  const source = all.filter((e) => e.brand === brand && Number(e.year) === fy && e.recorrente === true);
  const existingInTargetYear = all.filter((e) => e.brand === brand && Number(e.year) === ty);
  function jaExiste(e) {
    return existingInTargetYear.some((x) =>
      x.category === e.category &&
      Number(x.month) === Number(e.month) &&
      (x.fornecedor || '') === (e.fornecedor || '') &&
      (x.tituloCompra || '') === (e.tituloCompra || '')
    );
  }
  const created = [];
  source.forEach((e) => {
    if (jaExiste(e)) return;
    const entry = {
      id: nanoid(),
      brand: e.brand,
      category: e.category,
      year: ty,
      month: Number(e.month),
      planejado: e.planejado === null || e.planejado === undefined ? null : Number(e.planejado),
      realizado: null,
      notes: e.notes || '',
      fornecedor: e.fornecedor || '',
      tituloCompra: e.tituloCompra || '',
      quantidade: e.quantidade === null || e.quantidade === undefined ? null : Number(e.quantidade),
      recorrente: true,
      pulledFromEntryId: e.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedBy: req.user.name,
      updatedById: req.user.id
    };
    db.get('budgetEntries').push(entry).write();
    created.push(entry);
    // Marca este lançamento recém-criado como "já existente" pra checagem de
    // duplicidade da PRÓXIMA iteração deste mesmo loop -- sem isso, duas
    // linhas "iguais" (mesma categoria+mês+fornecedor+título) no `source`
    // passavam as duas pela checagem (calculada uma única vez antes do
    // forEach) e duplicavam o lançamento no ano de destino.
    existingInTargetYear.push(entry);
  });
  logAudit({ user: req.user, entityType: 'budgetEntry', entityId: `${brand}:${fy}->${ty}`, entityLabel: `${brand} · recorrentes ${fy} -> ${ty}`, action: 'pull_recurring' });
  res.json({ created: created.length, skipped: source.length - created.length, entries: created });
});

// 161ª rodada, pedido da Raquel: "ao atualizar o budget qdo tem
// informações da feira, tbm puxe nessa tabela ... isso tudo deve ser
// automatico, tudo sincronizado" -- até aqui a sincronia só existia num
// sentido (Feiras -> Budget, ver syncItemToBudget em routes/feiras.js).
// Um lançamento criado a partir de um item de Feira carrega
// `sourceFeiraId`/`sourceFeiraItemId` (ver createBudgetEntriesForItem lá);
// quando ele é editado por aqui (planejado, fornecedor, título da compra
// ou quantidade), este helper escreve direto no item de origem, sem
// chamar syncItemToBudget -- ou seja, nunca apaga/recria o próprio
// lançamento que está sendo editado agora, e nunca entra em loop entre os
// dois módulos. Lançamento sem esses dois campos (criado direto no
// Budget, sem vir de nenhuma feira) passa direto, sem fazer nada.
// 174ª rodada, pedido da Raquel: "ao lançar no gerenciamento de influencer,
// vem pro budget, [então] ao lançar no budget, tem que ir pro gerenciamento
// de influencer" -- até aqui a sincronia Influencer -> Budget (parcela paga
// cria/atualiza lançamento, ver routes/influencers.js) só ia num sentido.
// Agora o formulário de lançamento do Budget ganhou um seletor opcional de
// Influencer: escolher um influencer AQUI cria (ou atualiza, se já tiver
// vínculo) uma parcela de pagamento na ficha daquele influencer, com o
// mesmo valor/mês/ano -- espelhando o mesmo campo sourceInfluencerId/
// sourceInfluencerParcelaId já usado no sentido contrário. Escreve direto
// em `influencers` (sem chamar routes/influencers.js, que inclusive já
// `require`s este arquivo -- chamar de volta criaria dependência circular;
// mesmo padrão já usado com Feiras acima, que também escreve direto na
// coleção da outra tela).
function validateInfluencerLink(influencerId, brand) {
  if (!influencerId) return { influencer: null };
  const inf = db.get('influencers').find({ id: influencerId }).value();
  if (!inf) return { error: 'Influencer não encontrado.' };
  if (inf.brand !== brand) return { error: 'Esse influencer é de outra marca.' };
  if (inf.formaPagamento === 'produto') {
    return { error: `"${inf.name}" usa forma de pagamento "Produto" e não lança parcelas no Budget.` };
  }
  return { influencer: inf };
}
function linkBudgetEntryToInfluencer(entry, inf) {
  const now = new Date().toISOString();
  const y = Number(entry.year);
  const m = Number(entry.month);
  const valor = entry.realizado !== null && entry.realizado !== undefined
    ? Number(entry.realizado)
    : (entry.planejado !== null && entry.planejado !== undefined ? Number(entry.planejado) : 0);
  const parcela = {
    id: nanoid(),
    valor,
    dataPagamento: (y && m) ? `${y}-${String(m).padStart(2, '0')}-01` : null,
    pago: true,
    notaFiscal: null,
    budgetEntryId: entry.id,
    createdAt: now,
    updatedAt: now
  };
  const parcelas = (inf.parcelas || []).concat([parcela]);
  db.get('influencers').find({ id: inf.id }).assign({ parcelas }).write();
  db.get('budgetEntries').find({ id: entry.id }).assign({ sourceInfluencerId: inf.id, sourceInfluencerParcelaId: parcela.id }).write();
}
function unlinkBudgetEntryFromInfluencer(existing) {
  if (!existing.sourceInfluencerId || !existing.sourceInfluencerParcelaId) return;
  const inf = db.get('influencers').find({ id: existing.sourceInfluencerId }).value();
  if (inf) {
    const parcelas = (inf.parcelas || []).map((p) => (
      p.id === existing.sourceInfluencerParcelaId ? Object.assign({}, p, { budgetEntryId: null, updatedAt: new Date().toISOString() }) : p
    ));
    db.get('influencers').find({ id: inf.id }).assign({ parcelas }).write();
  }
  db.get('budgetEntries').find({ id: existing.id }).assign({ sourceInfluencerId: null, sourceInfluencerParcelaId: null }).write();
}
// Edição de um lançamento já vinculado (valor realizado, mês ou ano) escreve
// direto na mesma parcela já ligada -- nunca apaga/recria a parcela (ela
// pode ter nota fiscal anexada), e nunca mexe no lançamento que está sendo
// editado agora (evita loop entre os dois módulos, mesmo espírito de
// syncBudgetEntryBackToFeiraItem acima).
function syncBudgetEntryBackToInfluencerParcela(existing, updates) {
  if (!existing.sourceInfluencerId || !existing.sourceInfluencerParcelaId) return;
  const inf = db.get('influencers').find({ id: existing.sourceInfluencerId }).value();
  if (!inf) return;
  const parcelas = inf.parcelas || [];
  const parcela = parcelas.find((p) => p.id === existing.sourceInfluencerParcelaId);
  if (!parcela) return;
  const patch = {};
  if (updates.realizado !== undefined) patch.valor = updates.realizado;
  if (updates.year !== undefined || updates.month !== undefined) {
    const y = updates.year !== undefined ? updates.year : existing.year;
    const m = updates.month !== undefined ? updates.month : existing.month;
    if (y && m) patch.dataPagamento = `${y}-${String(m).padStart(2, '0')}-01`;
  }
  if (Object.keys(patch).length === 0) return;
  patch.updatedAt = new Date().toISOString();
  const novasParcelas = parcelas.map((p) => (p.id === parcela.id ? Object.assign({}, p, patch) : p));
  db.get('influencers').find({ id: inf.id }).assign({ parcelas: novasParcelas }).write();
}

function syncBudgetEntryBackToFeiraItem(existing, updates) {
  if (!existing.sourceFeiraId || !existing.sourceFeiraItemId) return;
  const feira = db.get('feiras').find({ id: existing.sourceFeiraId }).value();
  if (!feira) return;
  const itens = feira.itens || [];
  const item = itens.find((it) => it.id === existing.sourceFeiraItemId);
  if (!item) return;
  let mudou = false;
  if (updates.planejado !== undefined) {
    const idx = Number(existing.month) - 1;
    if (idx >= 0 && idx <= 11) {
      const valores = Array.isArray(item.valores) ? item.valores.slice() : new Array(12).fill(null);
      valores[idx] = updates.planejado;
      item.valores = valores;
      item.total = valores.reduce((s, v) => s + (v || 0), 0);
      mudou = true;
    }
  }
  if (updates.fornecedor !== undefined) { item.fornecedor = updates.fornecedor; mudou = true; }
  if (updates.tituloCompra !== undefined) { item.nome = updates.tituloCompra; mudou = true; }
  if (updates.quantidade !== undefined) { item.quantidade = updates.quantidade; mudou = true; }
  if (!mudou) return;
  const novosItens = itens.map((it) => (it.id === item.id ? item : it));
  db.get('feiras').find({ id: feira.id }).assign({ itens: novosItens, updatedAt: new Date().toISOString() }).write();
}

// 175ª rodada, pedido da Raquel: "por que faz todo sentido o que é
// lançado no budget de feiras, ir em feiras tbm" -- mesma ideia do
// vínculo com Influencer logo acima, agora pra Feiras: um lançamento do
// Budget que NUNCA veio de uma feira (criado direto aqui, sem
// sourceFeiraId/sourceFeiraItemId -- é o caso típico de um gasto da
// feira lançado manualmente antes de existir item cadastrado nela, como
// aconteceu com "Buffet"/"Hotel" da ExpoRevestir 2027) agora pode ser
// vinculado a uma feira já existente: cria um ITEM novo dentro dela (nome
// = título da compra, fornecedor, quantidade, valor no mês certo), e
// aponta esse mesmo lançamento como a origem dele (`budgetEntryIds:
// [entry.id]`) -- NUNCA cria um segundo lançamento no Budget (diferente
// de criar o item direto na tela de Feiras, que dispara
// syncItemToBudget e geraria um lançamento novo, duplicando o valor).
// Dali em diante, esse lançamento passa a contar como "vindo de uma
// feira" pra tudo -- inclusive syncBudgetEntryBackToFeiraItem acima, que
// já sabe refletir edições de planejado/fornecedor/título/quantidade de
// volta pro item, sem precisar de nenhuma mudança nele.
function validateFeiraLink(feiraId, brand) {
  if (!feiraId) return { feira: null };
  const feira = db.get('feiras').find({ id: feiraId }).value();
  if (!feira) return { error: 'Feira não encontrada.' };
  if (feira.brand !== brand) return { error: 'Essa feira é de outra marca.' };
  return { feira };
}
function linkBudgetEntryToFeira(entry, feira) {
  const monthIdx = Number(entry.month) - 1;
  const valores = new Array(12).fill(null);
  const valor = entry.planejado !== null && entry.planejado !== undefined
    ? Number(entry.planejado)
    : (entry.realizado !== null && entry.realizado !== undefined ? Number(entry.realizado) : null);
  if (monthIdx >= 0 && monthIdx <= 11) valores[monthIdx] = valor;
  const valoresAno = new Array(12).fill(null);
  const anoPadrao = feira.anoOrcamento || feira.ano;
  if (monthIdx >= 0 && monthIdx <= 11 && entry.year && Number(entry.year) !== Number(anoPadrao)) {
    valoresAno[monthIdx] = Number(entry.year);
  }
  const item = {
    id: nanoid(),
    origem: 'manual',
    budgetEntryIds: [entry.id],
    nome: entry.tituloCompra || entry.category || '',
    quantidade: entry.quantidade !== null && entry.quantidade !== undefined ? entry.quantidade : null,
    fornecedor: entry.fornecedor || '',
    observacoes: '',
    anoOrcamento: null,
    valores,
    valoresAno,
    total: valores.reduce((s, v) => s + (v || 0), 0)
  };
  const itens = (feira.itens || []).concat([item]);
  db.get('feiras').find({ id: feira.id }).assign({ itens, updatedAt: new Date().toISOString() }).write();
  db.get('budgetEntries').find({ id: entry.id }).assign({ sourceFeiraId: feira.id, sourceFeiraItemId: item.id }).write();
}
function unlinkBudgetEntryFromFeiraItem(existing) {
  if (!existing.sourceFeiraId || !existing.sourceFeiraItemId) return;
  const feira = db.get('feiras').find({ id: existing.sourceFeiraId }).value();
  if (feira) {
    const itens = (feira.itens || []).map((it) => (
      it.id === existing.sourceFeiraItemId ? Object.assign({}, it, { budgetEntryIds: (it.budgetEntryIds || []).filter((id) => id !== existing.id) }) : it
    ));
    db.get('feiras').find({ id: feira.id }).assign({ itens, updatedAt: new Date().toISOString() }).write();
  }
  db.get('budgetEntries').find({ id: existing.id }).assign({ sourceFeiraId: null, sourceFeiraItemId: null }).write();
}

router.put('/:id', requireAuth, requireBudgetEdit, (req, res) => {
  const existing = db.get('budgetEntries').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  const { brand, category, year, month, planejado, realizado, notes, fornecedor, tituloCompra, quantidade, recorrente, influencerId, feiraId } = req.body || {};
  const linkCheck = influencerId !== undefined ? validateInfluencerLink(influencerId, brand !== undefined ? brand : existing.brand) : {};
  if (linkCheck.error) return res.status(400).json({ error: linkCheck.error });
  const feiraLinkCheck = feiraId !== undefined ? validateFeiraLink(feiraId, brand !== undefined ? brand : existing.brand) : {};
  if (feiraLinkCheck.error) return res.status(400).json({ error: feiraLinkCheck.error });
  const updates = {
    updatedAt: new Date().toISOString(),
    updatedBy: req.user.name,
    updatedById: req.user.id
  };
  if (brand !== undefined) updates.brand = brand;
  if (category !== undefined) updates.category = category;
  if (year !== undefined) updates.year = Number(year);
  if (month !== undefined) updates.month = Number(month);
  if (planejado !== undefined) updates.planejado = planejado === '' ? null : Number(planejado);
  if (realizado !== undefined) updates.realizado = realizado === '' ? null : Number(realizado);
  if (notes !== undefined) updates.notes = notes;
  if (fornecedor !== undefined) updates.fornecedor = fornecedor;
  if (tituloCompra !== undefined) updates.tituloCompra = tituloCompra;
  if (quantidade !== undefined) updates.quantidade = quantidade === '' ? null : Number(quantidade);
  if (recorrente !== undefined) updates.recorrente = recorrente === true || recorrente === 'true';
  db.get('budgetEntries').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'budgetEntry', entityId: existing.id, entityLabel: `${existing.brand} · ${existing.category} · ${existing.month}/${existing.year}`, action: 'update' });
  // 161ª rodada: sincronia de volta pro item de Feira de origem, quando
  // houver (ver syncBudgetEntryBackToFeiraItem acima).
  syncBudgetEntryBackToFeiraItem(existing, updates);
  // 174ª rodada: vínculo com Influencer -- trocar/remover o influencer
  // escolhido (campo enviado) cria/realoca/remove o vínculo; se o vínculo
  // não mudou mas o lançamento já estava ligado a um influencer, qualquer
  // alteração de valor/mês/ano é refletida direto na parcela já existente.
  if (influencerId !== undefined) {
    const currentInfluencerId = existing.sourceInfluencerId || null;
    const newInfluencerId = influencerId || null;
    if (newInfluencerId !== currentInfluencerId) {
      if (currentInfluencerId) unlinkBudgetEntryFromInfluencer(existing);
      if (newInfluencerId && linkCheck.influencer) {
        linkBudgetEntryToInfluencer(Object.assign({}, existing, updates), linkCheck.influencer);
      }
    } else if (newInfluencerId) {
      syncBudgetEntryBackToInfluencerParcela(existing, updates);
    }
  } else if (existing.sourceInfluencerId) {
    syncBudgetEntryBackToInfluencerParcela(existing, updates);
  }
  // 175ª rodada: vínculo com Feira -- trocar/remover a feira escolhida cria/
  // realoca/remove o vínculo; se o vínculo não mudou (ou nem foi mexido
  // nesta edição) e o lançamento já tinha vínculo, syncBudgetEntryBackToFeiraItem
  // acima já cuidou de refletir a edição no item.
  if (feiraId !== undefined) {
    const currentFeiraId = existing.sourceFeiraId || null;
    const newFeiraId = feiraId || null;
    if (newFeiraId !== currentFeiraId) {
      if (currentFeiraId) unlinkBudgetEntryFromFeiraItem(existing);
      if (newFeiraId && feiraLinkCheck.feira) {
        linkBudgetEntryToFeira(Object.assign({}, existing, updates), feiraLinkCheck.feira);
      }
    }
  }
  res.json({ entry: db.get('budgetEntries').find({ id: req.params.id }).value() });
});

router.delete('/:id', requireAuth, requireBudgetEdit, (req, res) => {
  const existing = db.get('budgetEntries').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  // 174ª rodada: excluir um lançamento vinculado a um influencer não apaga
  // a parcela dele (pode ter nota fiscal anexada) -- só desfaz o vínculo,
  // mesma lógica de unlinkBudgetEntryFromInfluencer, sem reescrever o
  // próprio lançamento (que já vai ser removido a seguir).
  if (existing.sourceInfluencerId && existing.sourceInfluencerParcelaId) {
    const inf = db.get('influencers').find({ id: existing.sourceInfluencerId }).value();
    if (inf) {
      const parcelas = (inf.parcelas || []).map((p) => (
        p.id === existing.sourceInfluencerParcelaId ? Object.assign({}, p, { budgetEntryId: null, updatedAt: new Date().toISOString() }) : p
      ));
      db.get('influencers').find({ id: inf.id }).assign({ parcelas }).write();
    }
  }
  // 175ª rodada: mesma lógica pra Feira -- excluir o lançamento nunca apaga
  // o item dela, só tira a referência a este lançamento (evita também
  // deixar `budgetEntryIds` do item apontando pra um lançamento que já não
  // existe mais).
  if (existing.sourceFeiraId && existing.sourceFeiraItemId) {
    unlinkBudgetEntryFromFeiraItem(existing);
  }
  db.get('budgetEntries').remove({ id: req.params.id }).write();
  logAudit({ user: req.user, entityType: 'budgetEntry', entityId: existing.id, entityLabel: `${existing.brand} · ${existing.category} · ${existing.month}/${existing.year}`, action: 'delete' });
  res.json({ ok: true });
});

// Exportado como propriedade do router (41ª rodada) pra routes/feiras.js
// reaproveitar exatamente os mesmos fluxos e a mesma checagem de permissão
// "budget" sem duplicar a lista (evita as duas listas ficarem
// desatualizadas uma em relação à outra).
router.FLUXOS_BY_BRAND = FLUXOS_BY_BRAND;
router.hasBudgetEdit = hasBudgetEdit;
router.hasBudgetView = hasBudgetView;

module.exports = router;
