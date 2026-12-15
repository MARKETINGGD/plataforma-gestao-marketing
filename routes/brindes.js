const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { resolveUserName } = require('../utils/names');
const shareLinks = require('../utils/shareLinks');
const fornecedoresHelper = require('../utils/fornecedoresHelper');
// 155ª rodada -- reaproveita os mesmos fluxos (nome + número) já usados no
// Budget, mesmo padrão de routes/feiras.js/routes/expositores.js
// (`const { FLUXOS_BY_BRAND } = require('./budget')`), pra nunca duplicar/
// desalinhar a lista de fluxos.
const budgetRouter = require('./budget');
const { FLUXOS_BY_BRAND } = budgetRouter;
const BRINDES_BRANDS = ['debacco', 'ghelplus'];

const router = express.Router();

// Brindes — catálogo/estoque (por marca) e registro de saídas por
// representante. Catálogo inicial semeado a partir da planilha de controle
// de brindes 2026; a partir daqui os dados vivem só no banco da Plataforma.
//
// Acesso: qualquer pessoa logada pode VER (catálogo e registro de saídas);
// só quem tem permissão "brindes" = editor/admin (ou é admin da
// plataforma) pode criar/editar/excluir — permissão configurada na tela
// de Usuários.
function canEdit(req) {
  const user = db.get('users').find({ id: req.user.id }).value();
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  const access = (user.permissions || {}).brindes || 'none';
  return access === 'editor' || access === 'admin';
}
function requireBrindesEdit(req, res, next) {
  if (!canEdit(req)) return res.status(403).json({ error: 'Você não tem permissão para editar Brindes.' });
  next();
}

function sumStock(pr, sp, pe) {
  return (Number(pr) || 0) + (Number(sp) || 0) + (Number(pe) || 0);
}

// 62ª rodada, pedido da Raquel: "no controle geral dos brindes, em
// catálogo, são várias pessoas que fazem a atualização, por isso precisa
// ter como colocar a data da última atualização do estoque e quem
// atualizou, isso para cada região (PR, PE, SP)" -- cada item guarda,
// pra cada uma das 3 praças, quando e quem foi a última pessoa a mudar
// aquele número (ver PUT /catalog/:id abaixo). Resolve o nome ao vivo
// (mesmo padrão de resolveUserName usado em createdByName de Demandas),
// caindo pro nome gravado na hora se a pessoa não existir mais.
// 95ª rodada, pedido da Raquel: "ao exportar em pdf ou excel, não aparece
// a informação de quem cadastrou, preciso que isso seja ajustado, acho
// melhor ter uma coluna com data e nome de quem fez a edição, isso em
// todas as abas do controle de brindes" -- o carimbo por praça (acima,
// da 62ª rodada) já existia, mas só aparece num tooltip ao passar o
// mouse (pra não lotar uma tabela que já tem 10 colunas), e um tooltip
// não sobrevive nem à exportação Excel nem ao PDF (`window.print()`, que
// só imprime o texto visível da tabela). `createdBy`/`createdByName` e um
// `updatedBy`/`updatedByName` GERAL (qualquer campo, não só estoque) são
// novos -- registros já cadastrados antes desta rodada simplesmente não
// tinham essa informação guardada (não é um dado perdido, é um dado que
// nunca existiu) e aparecem em branco até a próxima edição.
function serializeCatalogItem(it) {
  const out = Object.assign({}, it);
  ['PR', 'SP', 'PE'].forEach((region) => {
    const byKey = 'estoque' + region + 'UpdatedBy';
    const nameKey = 'estoque' + region + 'UpdatedByName';
    if (it[byKey]) out[nameKey] = resolveUserName(it[byKey], it[nameKey] || '');
  });
  if (it.createdBy) out.createdByName = resolveUserName(it.createdBy, it.createdByName || '');
  if (it.updatedBy) out.updatedByName = resolveUserName(it.updatedBy, it.updatedByName || '');
  return out;
}

// Desconto automático de estoque no Registro de Saídas de Controle Geral
// (44ª rodada, pedido da Raquel: "ao registrar uma retirada/saída no
// Controle Geral, o item retirado deve descontar do estoque
// automaticamente" — hoje era só um log, sem descontar nada). Retiradas
// Internas (routes/retiradasInternas.js) continua exatamente como estava,
// de propósito — não desconta (decisão da Raquel, mantida sem mudança).
//
// Correção (173ª rodada, pedido da Raquel: "deve descontar somente de onde
// está saindo, por isso deve ser obrigatório perguntar se é do PR, PE ou
// SP"): a 44ª rodada descontava em cascata (primeiro PR, depois SP, depois
// PE) porque o formulário não perguntava de qual praça o item saía -- na
// prática isso descontava da praça ERRADA sempre que a saída de verdade
// era de SP/PE mas o PR ainda tinha saldo (ela via o número de SP/PE
// intacto e, corretamente, concluía que "não descontou"). Agora a praça é
// obrigatória por item (ver PRACAS abaixo) e o desconto é SÓ dessa praça,
// nunca em cascata pras outras -- se a praça escolhida não tiver saldo
// suficiente, a operação inteira é recusada ANTES de descontar qualquer
// coisa (ver validateLogItems). Continuamos guardando exatamente quanto
// foi tirado (`estoqueDeduzido`), mesmo formato de antes ({estoquePR,
// estoqueSP, estoquePE}, agora sempre com só UM dos três diferente de
// zero), pra manter compatível com restoreCatalogStock/restoreLogItemsDeduction
// e com registros antigos (de antes desta rodada, que descontaram em
// cascata e podem ter mais de uma praça diferente de zero).
const PRACAS = ['PR', 'SP', 'PE'];
function decrementCatalogStock(catalogItemId, quantidade, praca) {
  const qty = Math.max(0, Math.round(Number(quantidade) || 0));
  if (!catalogItemId || !qty || !PRACAS.includes(praca)) return null;
  const item = db.get('brindesCatalog').find({ id: catalogItemId }).value();
  if (!item) return null;
  const field = 'estoque' + praca;
  const current = Number(item[field]) || 0;
  // Nunca deixa a praça ficar negativa (mesma cautela de sempre) -- em
  // operação normal isso nunca deveria ser acionado, porque
  // validateLogItems já recusou a saída antes se não tivesse saldo.
  const take = Math.min(qty, current);
  const updates = { [field]: current - take };
  const deduction = { estoquePR: 0, estoqueSP: 0, estoquePE: 0 };
  deduction[field] = take;
  updates.estoqueTotal = sumStock(
    field === 'estoquePR' ? updates.estoquePR : item.estoquePR,
    field === 'estoqueSP' ? updates.estoqueSP : item.estoqueSP,
    field === 'estoquePE' ? updates.estoquePE : item.estoquePE
  );
  updates.updatedAt = new Date().toISOString();
  db.get('brindesCatalog').find({ id: catalogItemId }).assign(updates).write();
  return deduction;
}

function restoreCatalogStock(catalogItemId, deduction) {
  if (!catalogItemId || !deduction) return;
  const item = db.get('brindesCatalog').find({ id: catalogItemId }).value();
  if (!item) return; // item pode ter sido excluído do catálogo nesse meio tempo
  const updates = {
    estoquePR: (Number(item.estoquePR) || 0) + (Number(deduction.estoquePR) || 0),
    estoqueSP: (Number(item.estoqueSP) || 0) + (Number(deduction.estoqueSP) || 0),
    estoquePE: (Number(item.estoquePE) || 0) + (Number(deduction.estoquePE) || 0)
  };
  updates.estoqueTotal = sumStock(updates.estoquePR, updates.estoqueSP, updates.estoquePE);
  updates.updatedAt = new Date().toISOString();
  db.get('brindesCatalog').find({ id: catalogItemId }).assign(updates).write();
}

// Reverso exato de restoreCatalogStock (acima), usado quando uma Compra de
// Brindes desmarca "conferência feita" (ou tem a quantidade reduzida
// depois de já ter somado no estoque) -- 155ª rodada, pedido da Raquel:
// "após lançar essa compra e clicar em conferencia feita a quantidade
// deve atualizar automaticamente em controle geral (mas somente após
// clicar em cofnerencia feita)". Sempre em cima do MESMO objeto `added`
// que foi de fato somado antes (nunca recalculado a partir da quantidade
// ATUAL da compra), pra desfazer certinho mesmo se a quantidade tiver
// mudado nesse meio tempo -- mesmo espírito "reversível" de
// estoqueDeduzido/restoreCatalogStock, acima. Nunca deixa a praça ficar
// negativa.
function reverseCompraStockAdd(catalogItemId, added) {
  if (!catalogItemId || !added) return;
  const item = db.get('brindesCatalog').find({ id: catalogItemId }).value();
  if (!item) return; // item pode ter sido excluído do catálogo nesse meio tempo
  const updates = {
    estoquePR: Math.max(0, (Number(item.estoquePR) || 0) - (Number(added.estoquePR) || 0)),
    estoqueSP: Math.max(0, (Number(item.estoqueSP) || 0) - (Number(added.estoqueSP) || 0)),
    estoquePE: Math.max(0, (Number(item.estoquePE) || 0) - (Number(added.estoquePE) || 0))
  };
  updates.estoqueTotal = sumStock(updates.estoquePR, updates.estoqueSP, updates.estoquePE);
  updates.updatedAt = new Date().toISOString();
  db.get('brindesCatalog').find({ id: catalogItemId }).assign(updates).write();
}

// "Quem autorizou" de uma Compra de Brindes (155ª rodada, pedido explícito
// da Raquel: "onde pede quem autorizou, tem que ser somente coordenador
// ou gerente") -- duplicado de propósito (mesmo padrão já usado em
// canApprove de routes/socialPosts.js/routes/demandas.js), pra não criar
// acoplamento entre arquivos de rota. Em vez de texto livre, agora exige
// escolher uma pessoa de verdade (`quemAutorizouId`) que seja
// coordenador(a), gerente ou admin da Plataforma.
function nomeAutorizadorValido(body) {
  const id = (body || {}).quemAutorizouId;
  if (id === undefined) return { skip: true };
  if (!id) return { id: null, nome: '' };
  const user = db.get('users').find({ id }).value();
  if (!user) return { error: 'Pessoa inválida em "quem autorizou".' };
  const podeAutorizar = user.isSuperAdmin || user.cargo === 'gerente' || user.cargo === 'coordenador';
  if (!podeAutorizar) return { error: '"Quem autorizou" só pode ser coordenador(a) ou gerente.' };
  return { id: user.id, nome: user.name };
}

function catalogItem(brand, group, code, item, multiplo, valor, pr, sp, pe, status, obs, creator) {
  const now = new Date().toISOString();
  // Correcao (auditoria): nunca deixar o estoque nascer negativo (mesmo
  // cuidado aplicado no PUT /catalog/:id e no PUT /public/:token/catalog/:id
  // logo abaixo).
  const prN = Math.max(0, Number(pr) || 0);
  const spN = Math.max(0, Number(sp) || 0);
  const peN = Math.max(0, Number(pe) || 0);
  return {
    id: nanoid(),
    brand,
    group,
    code,
    item,
    multiplo: multiplo || '',
    valor: valor === null || valor === undefined ? null : Number(valor),
    estoquePR: prN,
    estoqueSP: spN,
    estoquePE: peN,
    estoqueTotal: sumStock(prN, spN, peN),
    status: status || '',
    obs: obs || '',
    updatedAt: now,
    createdAt: now,
    // 95ª rodada: item semeado direto da planilha (sem `creator`) fica sem
    // autoria -- correto, ninguém "cadastrou" pela Papoi, foi importado.
    createdBy: (creator && creator.id) || null,
    createdByName: (creator && creator.name) || '',
    updatedBy: (creator && creator.id) || null,
    updatedByName: (creator && creator.name) || ''
  };
}

function seedCatalogIfEmpty() {
  if (db.get('brindesCatalog').size().value() > 0) return;
  const rows = [
    // De Bacco — catálogo/estoque
    catalogItem('debacco', 'Brindes', '99.99.00066', 'Caneta Metálica', 1, 6.0, 0, 160, 50, 'OK', ''),
    catalogItem('debacco', 'Brindes', '99.99.00108', 'Prancheta', 1, 15.98, 1608, 685, 90, '', ''),
    catalogItem('debacco', 'Brindes', '99.99.00149', 'Avental', 5, 24.96, 220, 154, 45, 'comprado', ''),
    catalogItem('debacco', 'Brindes', '99.99.00153', 'Luva de Cozinha', 1, 10.8, 125, 160, 75, 'OK', ''),
    catalogItem('debacco', 'Brindes', '99.99.00174', 'Saca Rolha de Vinho Elétrico - SWA-WG08', 1, 34.77, 0, 0, 7, 'CANCELAR', ''),
    catalogItem('debacco', 'Brindes', '99.99.00189', 'Copo Stanley - AZ2024', 1, 17.0, 50, 160, 15, '', ''),
    catalogItem('debacco', 'Brindes', '99.99.00249', 'Catálogo Completo 2026', 10, 6.7, 1650, 160, 200, '', ''),
    catalogItem('debacco', 'Brindes', '99.99.00272', 'Saca Rolha de Vinho Manual', 1, 8.48, 107, 265, 10, 'comprado', 'Ver para fazer novo pedido'),
    catalogItem('debacco', 'Brindes', '99.99.00370', 'Sacola Kraft', 10, 1.83, 1180, 1105, 690, 'OK', 'Pesquisar novo modelo'),
    catalogItem('debacco', 'Brindes', '99.99.00371', 'Copo Inox Café 150ml - S-SC05-150-T2', 2, 21.59, 355, 68, 57, 'OK', 'Comprar 1.000 unitário'),
    catalogItem('debacco', 'Brindes', '99.99.00447', 'Lápis Preto 2B Normal', 1, 2.0, 680, 60, 360, '', ''),
    catalogItem('debacco', 'Brindes', '99.99.00448', 'Lápis Preto 2B Swarovski', 1, 4.5, 275, 100, 54, '', ''),
    catalogItem('debacco', 'Brindes', '99.99.00199', 'Folder lançamentos', 20, 1.64, 0, 300, 120, '', 'usar cod acesso 30.06.00082'),
    // GhelPlus — brindes e catálogos
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00064', 'Catálogo', 10, 1.95, 200, 1870, 120, 'ok', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00239', 'Folder', 25, 2.21, 0, 0, 0, 'Zerar estoque', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00060', 'Caneta Plástica', 10, 2.15, 25, 86, 100, 'ok', 'comprado — 6 mil'),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00074', 'Abridor Chaveiro', 5, 2.7, 0, 25, 30, 'ok', 'comprado — 2700'),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00091', 'Calendário', 20, 2.9, 0, 0, 0, 'ok', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00094', 'Sacola Papel Kraft', 10, 2.03, 2159, 400, 440, 'ok', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00096', 'Bloquinho Pequeno', 10, 3.0, 500, 600, 260, 'ok', 'Mudar layout / orçar'),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00098', 'Boné', 20, 14.09, 72, 20, 67, 'ok', 'Comprar — menos de 15 mil'),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00126', 'Kit Churrasco', 99, 40.0, 49, 10, 10, 'ok', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00138', 'Caneta Metálica', 5, 6.5, 152, 0, 40, 'ok', 'comprado — 2875'),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00166', 'Régua Grande', 5, 8.5, 110, 10, 35, 'ok', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00197', 'Balas', 100, 22.0, 0, 0, 0, 'ok', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00262', 'Sal Parrilla Cebola/Alecrim/Alho', 6, 6.5, 396, 33, 4, 'Compra efetuada', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00263', 'Sal Parrilla Chimichurri', 6, 6.5, 423, 18, 4, 'Compra efetuada', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00267', 'Luva Térmica', 5, 9.8, 0, 0, 0, 'Não faremos mais', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00271', 'Avental', 5, 17.0, 0, 5, 0, 'Não faremos mais', ''),
    catalogItem('ghelplus', 'Brindes e Catálogos', '99.99.00188', 'Copo Stanley - AZ2024', 1, 17.0, 849, 188, 10, '', 'Comprar 500 — falta orçar'),
    // GhelPlus — materiais de PDV
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00082', 'Adesivo de Válvula 3.1/2', 6, 0.45, 36, 300, 40, '', 'Em análise se vai ser feito'),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00084', 'Tag de Preço', 40, 0.55, 1000, 1035, 1200, 'ok', ''),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00111', 'Balões', 50, 0.28, 450, 1000, 1950, 'ok', ''),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00121', 'Bobina de Foração', 1, 243.0, 2, 7, 2, 'ok', ''),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00134', 'Clip Strip Gôndula', 25, 2.99, 0, 300, 80, '', ''),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00151', 'Adesivo P/ Válvula 4 1/2', 4, 0.54, 0, 0, 0, '', 'Em análise se vai ser feito'),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00161', 'Bandeirinhas', 54, 0.9, 2898, 1200, 3156, 'ok', ''),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00162', 'Tarja de Gôndolas', 20, 0.8, 3140, 1150, 2300, 'ok', ''),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00163', 'Mobile de Teto', 10, 1.98, 1250, 1850, 490, 'ok', ''),
    catalogItem('ghelplus', 'Materiais de PDV', '99.99.00164', 'Cubos 20 x 20 cm', 10, 3.09, 595, 1200, 200, 'ok', '')
  ];
  db.get('brindesCatalog').push(...rows).write();
}
seedCatalogIfEmpty();

// ---------- catálogo/estoque ----------
router.get('/catalog', requireAuth, (req, res) => {
  const { brand } = req.query;
  let rows = db.get('brindesCatalog').value();
  if (brand) rows = rows.filter((r) => r.brand === brand);
  res.json({ items: rows.map(serializeCatalogItem) });
});

// "Brindes com estoque baixo" (20ª rodada, pedido da Raquel pra tela
// Início). Não existe um limite "oficial" de estoque baixo cadastrado no
// sistema — usamos 50 unidades (somando as 3 praças) como valor padrão
// documentado, ajustável aqui se a Raquel definir outro número depois.
// Item marcado como cancelado/descontinuado não entra na lista (não faz
// sentido pedir reposição de algo que não vai ser comprado de novo).
const LOW_STOCK_THRESHOLD = 50;
const DISCONTINUED_STATUSES = ['cancelar', 'não faremos mais'];
router.get('/low-stock', requireAuth, (req, res) => {
  const items = db.get('brindesCatalog').value()
    .filter((it) => it.estoqueTotal <= LOW_STOCK_THRESHOLD)
    .filter((it) => !DISCONTINUED_STATUSES.includes((it.status || '').trim().toLowerCase()))
    .sort((a, b) => a.estoqueTotal - b.estoqueTotal);
  res.json({ items, threshold: LOW_STOCK_THRESHOLD });
});

router.post('/catalog', requireAuth, requireBrindesEdit, (req, res) => {
  const { brand, group, code, item, multiplo, valor, estoquePR, estoqueSP, estoquePE, status, obs } = req.body || {};
  if (!brand || !item) return res.status(400).json({ error: 'Preencha marca e nome do item.' });
  const row = catalogItem(brand, group || '', code || '', item, multiplo, valor, estoquePR, estoqueSP, estoquePE, status, obs, { id: req.user.id, name: req.user.name });
  db.get('brindesCatalog').push(row).write();
  logAudit({ user: req.user, entityType: 'brindeCatalogo', entityId: row.id, entityLabel: row.item, action: 'create' });
  res.json({ item: row });
});

router.put('/catalog/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCatalog').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Item não encontrado.' });
  const b = req.body || {};
  // 95ª rodada: carimbo GERAL de "quem editou por último" -- diferente dos
  // carimbos por praça logo abaixo (62ª rodada, só mexem quando o número
  // daquela praça muda), este aqui registra QUALQUER edição (código, item,
  // valor, status, obs também), pra alimentar a coluna de autoria pedida
  // nas exportações.
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.id, updatedByName: req.user.name };
  ['brand', 'group', 'code', 'item', 'multiplo', 'status', 'obs'].forEach((k) => {
    if (b[k] !== undefined) updates[k] = b[k];
  });
  if (b.valor !== undefined) updates.valor = b.valor === '' ? null : Number(b.valor);
  // 62ª rodada: carimba data/quem só na(s) praça(s) que realmente mudou de
  // número -- editar outro campo do card (ex.: "obs") não deve sujar o
  // carimbo de uma praça que nem foi tocada nessa edição.
  ['estoquePR', 'estoqueSP', 'estoquePE'].forEach((k) => {
    if (b[k] === undefined) return;
    const novo = Math.max(0, Number(b[k]) || 0);
    updates[k] = novo;
    if (novo !== (Number(existing[k]) || 0)) {
      updates[k + 'UpdatedAt'] = new Date().toISOString();
      updates[k + 'UpdatedBy'] = req.user.id;
      updates[k + 'UpdatedByName'] = req.user.name;
    }
  });
  const pr = updates.estoquePR !== undefined ? updates.estoquePR : existing.estoquePR;
  const sp = updates.estoqueSP !== undefined ? updates.estoqueSP : existing.estoqueSP;
  const pe = updates.estoquePE !== undefined ? updates.estoquePE : existing.estoquePE;
  updates.estoqueTotal = sumStock(pr, sp, pe);
  db.get('brindesCatalog').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'brindeCatalogo', entityId: existing.id, entityLabel: existing.item, action: 'update' });
  res.json({ item: serializeCatalogItem(db.get('brindesCatalog').find({ id: req.params.id }).value()) });
});

router.delete('/catalog/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCatalog').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Item não encontrado.' });
  db.get('brindesCatalog').remove({ id: req.params.id }).write();
  logAudit({ user: req.user, entityType: 'brindeCatalogo', entityId: existing.id, entityLabel: existing.item, action: 'delete' });
  res.json({ ok: true });
});

// ---------- registro de saídas (controle por representante) ----------
//
// 88ª rodada, pedido da Raquel: "em registro de saida coloque a opção de
// adicionar mais itens em um mesmo registro" -- um registro de saída
// passou a guardar uma LISTA de itens (`items: [{catalogItemId, item,
// quantidade, estoqueDeduzido}]`) em vez de um item só, mesmo espírito já
// usado em Retiradas Internas (79ª rodada, ver routes/retiradasInternas.js
// -- `withItemsArray`/`validateItems` são o precedente direto destas duas
// funções abaixo). Diferença importante: aqui o item sempre vem do
// catálogo (o formulário nunca deixou cadastrar item "avulso" como
// Retiradas Internas deixa), então cada item da lista guarda o próprio
// `estoqueDeduzido` (a baixa em cascata PR/SP/PE é por item, não mais uma
// só pro registro inteiro).
//
// Compatibilidade com registros antigos (de antes desta rodada, com
// `catalogItemId`/`item`/`quantidade`/`estoqueDeduzido` direto no
// registro, sem `items`): `withLogItemsArray()` converte na leitura, sem
// precisar migrar nada no arquivo (mesmo padrão "on read" de sempre).
//
// 96ª rodada, pedido da Raquel: "em brindes, registro de saida, deve ter
// a opção de editar e de selecionar mais de uma marca em uma mesma
// retirada, por exe copos - ghelplus, avental- de bacco, tudo na mesma
// retirada, e ai esses itens devem sair do estoque de cada marca, de
// forma organizada" -- a "marca" da saída deixou de ser um campo único
// do registro inteiro e virou um campo DE CADA ITEM (cada item sempre
// veio do catálogo, então sempre tem uma marca própria -- ver
// `validateLogItems` abaixo). `withLogItemsArray` agora também garante
// que todo item tenha `brand` preenchido, mesmo em registros de antes
// desta rodada (tanto os "bem antigos", de antes da 88ª rodada, sem
// `items` nenhum, quanto os "só não tinham marca por item", da 88ª até a
// 95ª rodada): nesses casos resolve a marca pelo item do catálogo (se
// ele ainda existir) ou cai pro `brand` antigo do registro inteiro --
// nenhum dado se perde, só passa a ficar mais detalhado. `brands` é a
// lista (sem repetição) de todas as marcas presentes na saída, pra
// mostrar "GhelPlus + De Bacco" numa retirada mista.
function withLogItemsArray(r) {
  let items = Array.isArray(r.items) ? r.items : [{
    catalogItemId: r.catalogItemId || null,
    item: r.item || '',
    quantidade: r.quantidade || null,
    estoqueDeduzido: r.estoqueDeduzido || null
  }];
  items = items.map((it) => {
    if (it.brand) return it;
    const catalogRow = it.catalogItemId ? db.get('brindesCatalog').find({ id: it.catalogItemId }).value() : null;
    return Object.assign({}, it, { brand: (catalogRow && catalogRow.brand) || r.brand || null });
  });
  const brands = (r.brands && r.brands.length) ? r.brands : Array.from(new Set(items.map((it) => it.brand).filter(Boolean)));
  return Object.assign({}, r, { items, brands, brand: r.brand || brands[0] || null });
}

// Recorta uma saída só pros itens de UMA marca -- usado no link externo
// (sempre escopado a uma marca só), pra uma saída mista não "vazar" pro
// visitante os itens/quantidades de uma marca que não é a dele.
function scopeLogItemsToBrand(row, brand) {
  return Object.assign({}, row, { items: (row.items || []).filter((it) => it.brand === brand) });
}

function toQuantidadeLog(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.round(n);
}

// Valida a lista de itens da saída -- pelo menos 1, cada um vinculado a
// um item de verdade do catálogo (sem opção de "avulso" aqui, diferente
// de Retiradas Internas), com quantidade válida (mínimo 1) e, desde a
// 173ª rodada, com a praça (PR/SP/PE) obrigatória -- ver decrementCatalogStock
// acima pro porquê.
function validateLogItems(rawItems, existingItemsForEdit) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: 'Adicione pelo menos um item na saída.' };
  }
  const items = [];
  const demandByKey = new Map(); // chave "catalogItemId|PRACA" -> quantidade total pedida
  for (const raw of rawItems) {
    const catalogItemId = (raw && raw.catalogItemId) || null;
    const catalogRow = catalogItemId ? db.get('brindesCatalog').find({ id: catalogItemId }).value() : null;
    if (!catalogRow) return { error: 'Escolha o item de cada saída (item do catálogo não encontrado).' };
    const quantidade = toQuantidadeLog(raw && raw.quantidade);
    if (!quantidade) return { error: `Informe a quantidade de "${catalogRow.item}" (mínimo 1).` };
    const praca = (raw && raw.praca) || null;
    if (!PRACAS.includes(praca)) return { error: `Escolha a praça (PR, SP ou PE) de "${catalogRow.item}".` };
    // 96ª rodada: cada item carrega a própria marca (a do item do
    // catálogo escolhido) -- é isso que permite misturar marcas
    // diferentes numa mesma saída.
    items.push({ catalogItemId, item: catalogRow.item, quantidade, brand: catalogRow.brand, praca });
    const key = catalogItemId + '|' + praca;
    demandByKey.set(key, (demandByKey.get(key) || 0) + quantidade);
  }
  // Correção (auditoria): antes de aceitar a saída, confere se o estoque
  // da PRAÇA ESCOLHIDA de cada item é suficiente pra atender a quantidade
  // pedida -- sem checar ANTES, decrementCatalogStock simplesmente parava
  // de descontar quando o estoque daquela praça acabava, aplicando uma
  // baixa PARCIAL silenciosa (pediu 100, só tinha 60, descontava 60 e
  // ninguém percebia que faltaram 40). Agora rejeita a operação INTEIRA
  // antes de descontar qualquer coisa. Soma por catalogItemId+praça (não
  // por linha), pra cobrir o caso do mesmo item na mesma praça aparecer em
  // mais de uma linha da mesma saída.
  const releasedByKey = new Map();
  (existingItemsForEdit || []).forEach((it) => {
    // Usa `estoqueDeduzido` (o que foi REALMENTE tirado de cada praça),
    // não o campo `praca` do item -- isso cobre certinho tanto os itens
    // novos (uma praça só) quanto os registros de antes desta rodada
    // (deduzidos em cascata, às vezes espalhados por mais de uma praça).
    if (!it.catalogItemId || !it.estoqueDeduzido) return;
    PRACAS.forEach((p) => {
      const taken = Number(it.estoqueDeduzido['estoque' + p]) || 0;
      if (!taken) return;
      const key = it.catalogItemId + '|' + p;
      releasedByKey.set(key, (releasedByKey.get(key) || 0) + taken);
    });
  });
  for (const [key, quantidadeTotal] of demandByKey) {
    const sep = key.lastIndexOf('|');
    const catalogItemId = key.slice(0, sep);
    const praca = key.slice(sep + 1);
    const catalogRow = db.get('brindesCatalog').find({ id: catalogItemId }).value();
    // `existingItemsForEdit` (só passado pelo PUT /log/:id) representa a
    // dedução do PRÓPRIO registro sendo editado -- como ela é desfeita e
    // refeita do zero nessa edição, esse valor volta a ficar "disponível"
    // e entra na conta do que tem pra validar a lista nova.
    const disponivel = (Number(catalogRow['estoque' + praca]) || 0) + (releasedByKey.get(key) || 0);
    if (quantidadeTotal > disponivel) {
      return { error: `Estoque insuficiente de "${catalogRow.item}" na praça ${praca}: disponível ${disponivel}, pedido ${quantidadeTotal}.` };
    }
  }
  return { items };
}

// Desconta do estoque, item por item, carimbando a dedução de cada um
// (pra dar pra desfazer certinho depois, mesmo espírito de sempre).
function applyLogItemsDeduction(items) {
  return items.map((it) => Object.assign({}, it, {
    estoqueDeduzido: it.catalogItemId ? decrementCatalogStock(it.catalogItemId, it.quantidade, it.praca) : null
  }));
}

function restoreLogItemsDeduction(items) {
  (items || []).forEach((it) => {
    if (it.catalogItemId && it.estoqueDeduzido) restoreCatalogStock(it.catalogItemId, it.estoqueDeduzido);
  });
}

function logItemsLabel(items) {
  return items.length > 2
    ? `${items.slice(0, 2).map((it) => it.item).join(', ')} +${items.length - 2}`
    : items.map((it) => it.item).join(', ');
}

router.get('/log', requireAuth, (req, res) => {
  const { brand } = req.query;
  let rows = db.get('brindesLog').value().map(withLogItemsArray);
  // 96ª rodada: uma saída pode ter itens de mais de uma marca, então o
  // filtro por marca passou a olhar os ITENS (aparece pro filtro de
  // qualquer marca presente na saída), não mais um campo único do
  // registro inteiro.
  if (brand) rows = rows.filter((r) => r.items.some((it) => it.brand === brand));
  rows = rows.slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  // Nome resolvido ao vivo (20ª rodada) — ver utils/names.js. `updatedByName`
  // só existe em registros editados depois da 96ª rodada (acima).
  rows = rows.map((r) => {
    const out = Object.assign({}, r, { createdByName: resolveUserName(r.createdBy, r.createdByName) });
    if (r.updatedBy) out.updatedByName = resolveUserName(r.updatedBy, r.updatedByName || '');
    return out;
  });
  res.json({ items: rows });
});

router.post('/log', requireAuth, requireBrindesEdit, (req, res) => {
  const { date, gerente, representante, estado, cliente, motivo, obs, items } = req.body || {};
  const validated = validateLogItems(items);
  if (validated.error) return res.status(400).json({ error: validated.error });
  const finalItems = applyLogItemsDeduction(validated.items);
  // 96ª rodada: `brand`/`brands` do registro são derivados dos itens (não
  // mais escolhidos à parte) -- `brand` guarda a marca do 1º item (só
  // por compatibilidade com qualquer código antigo que ainda olhe esse
  // campo único), `brands` é a lista completa, sem repetição.
  const brands = Array.from(new Set(finalItems.map((it) => it.brand).filter(Boolean)));
  const row = {
    id: nanoid(),
    brand: brands[0] || null,
    brands,
    date: date || new Date().toISOString().slice(0, 10),
    gerente: gerente || '',
    representante: representante || '',
    estado: estado || '',
    cliente: cliente || '',
    items: finalItems,
    motivo: motivo || '',
    obs: obs || '',
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    createdByName: req.user.name
  };
  db.get('brindesLog').push(row).write();
  logAudit({ user: req.user, entityType: 'brindeSaida', entityId: row.id, entityLabel: logItemsLabel(finalItems), action: 'create' });
  res.json({ item: row });
});

// ---------- link externo do Registro de Saídas (88ª rodada, pedido da
// Raquel: "o registro de saidas deve ter link externo de visualização e
// de ediçao") ----------
// Mesmo padrão do link externo do Catálogo acima (resource diferente,
// 'brindesSaidas', pra não colidir): um link por marca, podendo ser
// 'leitura' (só ver a lista de saídas) ou 'edicao'. No modo 'edicao',
// diferente do Catálogo (que deixa atualizar um número já existente),
// aqui quem abre o link pode REGISTRAR uma saída nova (igual ao
// formulário "Registrar saída" de dentro da Papoi) -- não edita nem
// exclui registros já existentes, pra manter o escopo exposto por esse
// link sem login o mais restrito possível (mesmo cuidado documentado em
// utils/shareLinks.js). Sem login, quem registra precisa informar o
// próprio nome, gravado como "(nome) via link externo" em createdByName.
//
// IMPORTANTE: estas rotas (todas com um segmento fixo depois de "/log/",
// nunca um :id de verdade) precisam vir ANTES de `PUT /log/:id` e
// `DELETE /log/:id` logo abaixo -- senão o Express trataria, por
// exemplo, "/log/public-link" como se ":id" fosse a string literal
// "public-link" (o handler de :id é registrado primeiro e "ganharia" da
// rota mais específica).
router.get('/log/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'brindesSaidas') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const catalogItems = db.get('brindesCatalog').value().filter((r) => r.brand === link.scopeKey).map(serializeCatalogItem);
  // 96ª rodada: uma saída mista (com itens de mais de uma marca) só
  // aparece pro link externo de uma marca se tiver algum item daquela
  // marca -- e, nesse caso, `scopeLogItemsToBrand` esconde os itens das
  // OUTRAS marcas dessa mesma saída, pra um link de uma marca nunca
  // mostrar pro visitante o que saiu de uma marca que não é a dele.
  const rows = db.get('brindesLog').value()
    .map(withLogItemsArray)
    .filter((r) => r.items.some((it) => it.brand === link.scopeKey))
    .map((r) => scopeLogItemsToBrand(r, link.scopeKey))
    .slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  res.json({ brand: link.scopeKey, mode: link.mode || 'leitura', items: rows, catalogItems });
});

router.post('/log/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'brindesSaidas') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  if (link.mode !== 'edicao') return res.status(403).json({ error: 'Este link é só de leitura -- peça um link de edição pra quem administra o Brindes na Papoi.' });
  const { nome, date, representante, estado, cliente, motivo, items } = req.body || {};
  const nomeTrim = (nome || '').trim();
  if (!nomeTrim) return res.status(400).json({ error: 'Informe seu nome antes de salvar -- fica registrado quem lançou essa saída.' });
  const validated = validateLogItems(items);
  if (validated.error) return res.status(400).json({ error: validated.error });
  // Só aceita item do catálogo da MESMA marca do link (mesmo cuidado já
  // tomado no PUT /public/:token/catalog/:id do Catálogo).
  for (const it of validated.items) {
    const catalogRow = db.get('brindesCatalog').find({ id: it.catalogItemId }).value();
    if (!catalogRow || catalogRow.brand !== link.scopeKey) {
      return res.status(400).json({ error: 'Um dos itens não pertence a esta marca.' });
    }
  }
  const finalItems = applyLogItemsDeduction(validated.items);
  const row = {
    id: nanoid(),
    brand: link.scopeKey,
    brands: [link.scopeKey],
    date: date || new Date().toISOString().slice(0, 10),
    gerente: '',
    representante: representante || '',
    estado: estado || '',
    cliente: cliente || '',
    items: finalItems,
    motivo: motivo || '',
    obs: '',
    createdAt: new Date().toISOString(),
    createdBy: null,
    createdByName: `${nomeTrim} (via link externo)`
  };
  db.get('brindesLog').push(row).write();
  logAudit({ user: { id: null, name: `${nomeTrim} (via link externo)` }, entityType: 'brindeSaida', entityId: row.id, entityLabel: logItemsLabel(finalItems), action: 'create', details: 'Saída registrada por visitante via link externo (modo edição)' });
  res.json({ item: row });
});

// 91ª rodada (correção de bug reportado pela Raquel: "o link externo...
// não está funcionando a parte de somente leitura"): leitura e edição
// agora são 2 links INDEPENDENTES por marca (ver utils/shareLinks.js) --
// o GET devolve os dois de uma vez, e gerar/revogar um nunca mexe no
// outro.
router.get('/log/public-link', requireAuth, requireBrindesEdit, (req, res) => {
  const { brand } = req.query;
  const leitura = shareLinks.getLink('brindesSaidas', brand, 'leitura');
  const edicao = shareLinks.getLink('brindesSaidas', brand, 'edicao');
  res.json({
    leitura: { publicToken: leitura ? leitura.token : null },
    edicao: { publicToken: edicao ? edicao.token : null }
  });
});
router.post('/log/public-link/generate', requireAuth, requireBrindesEdit, (req, res) => {
  const { brand, mode } = req.body || {};
  if (!brand) return res.status(400).json({ error: 'Escolha a marca.' });
  const resolvedMode = mode === 'edicao' ? 'edicao' : 'leitura';
  const token = shareLinks.generateLink('brindesSaidas', brand, req, resolvedMode);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'brindesSaidas:' + brand, entityLabel: 'Registro de Saídas · ' + brand, action: 'generate_public_link', details: `Modo: ${resolvedMode === 'edicao' ? 'edição' : 'leitura'}` });
  res.json({ publicToken: token, mode: resolvedMode });
});
router.delete('/log/public-link', requireAuth, requireBrindesEdit, (req, res) => {
  const { brand, mode } = req.query;
  const resolvedMode = mode === 'edicao' ? 'edicao' : 'leitura';
  shareLinks.revokeLink('brindesSaidas', brand, resolvedMode);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'brindesSaidas:' + brand, entityLabel: 'Registro de Saídas · ' + brand, action: 'revoke_public_link', details: `Modo: ${resolvedMode === 'edicao' ? 'edição' : 'leitura'}` });
  res.json({ ok: true });
});

// 96ª rodada, pedido da Raquel: "deve ter a opção de editar" -- antes só
// existia a rota (nenhuma tela usava), agora o Registro de Saídas tem um
// botão "Editar" de verdade. Mesmo espírito de "uma edição sempre apaga
// e recria" as deduções de estoque já usado aqui antes, mais um carimbo
// geral de quem editou por último (mesmo padrão do Catálogo, 95ª
// rodada).
router.put('/log/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existingRaw = db.get('brindesLog').find({ id: req.params.id }).value();
  if (!existingRaw) return res.status(404).json({ error: 'Registro não encontrado.' });
  const existing = withLogItemsArray(existingRaw);
  const b = req.body || {};
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.id, updatedByName: req.user.name };
  ['date', 'gerente', 'representante', 'estado', 'cliente', 'motivo', 'obs'].forEach((k) => {
    if (b[k] !== undefined) updates[k] = b[k];
  });
  // Se a lista de itens mudou, desfaz todas as deduções antigas por
  // inteiro e aplica as novas do zero -- mesmo espírito "uma edição
  // sempre apaga e recria" já usado na sincronia Feiras→Budget (41ª
  // rodada) e no próprio Catálogo de Brindes acima. `brand`/`brands` são
  // recalculados a partir dos itens novos (podem mudar se a edição trocar
  // a marca de algum item, ou misturar/deixar de misturar marcas).
  if (b.items !== undefined) {
    const validated = validateLogItems(b.items, existing.items);
    if (validated.error) return res.status(400).json({ error: validated.error });
    restoreLogItemsDeduction(existing.items);
    const finalItems = applyLogItemsDeduction(validated.items);
    updates.items = finalItems;
    const brands = Array.from(new Set(finalItems.map((it) => it.brand).filter(Boolean)));
    updates.brand = brands[0] || null;
    updates.brands = brands;
  } else {
    // Itens não mudaram nessa edição -- ainda assim garante que o que
    // fica salvo já tem `items`/`brand`/`brands` na forma mais recente
    // (registro bem antigo, da época de antes da marca por item, ou
    // antes de `items` existir), sem precisar editar os itens de novo só
    // pra "destravar" isso.
    updates.items = existing.items;
    updates.brand = existing.brand;
    updates.brands = existing.brands;
  }
  db.get('brindesLog').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'brindeSaida', entityId: existing.id, entityLabel: logItemsLabel(withLogItemsArray(db.get('brindesLog').find({ id: req.params.id }).value()).items), action: 'update' });
  res.json({ item: withLogItemsArray(db.get('brindesLog').find({ id: req.params.id }).value()) });
});

router.delete('/log/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existingRaw = db.get('brindesLog').find({ id: req.params.id }).value();
  if (!existingRaw) return res.status(404).json({ error: 'Registro não encontrado.' });
  restoreLogItemsDeduction(withLogItemsArray(existingRaw).items);
  db.get('brindesLog').remove({ id: req.params.id }).write();
  res.json({ ok: true });
});

// ---------- link externo (66ª rodada, "Rodada H"; edição desde a 68ª
// rodada) ----------
// Um link por marca, só do catálogo (não do Registro de Saídas, que tem
// dado de retirada por representante). Desde a 68ª rodada, pedido
// explícito da Raquel ("deve ter a opção de apenas visualizar ou
// editar... pessoas que não acessam a planilha, precisam fazer esse
// controle"), o link pode ser gerado no modo 'edicao' -- nesse modo,
// quem abre o link (sem login nenhum) pode atualizar o ESTOQUE (PR/SP/
// PE) de cada item, exatamente o "controle" que a Raquel descreveu.
// Nenhum outro campo (nome do item, código, valor, status) é editável
// por esse link -- mesmo cuidado de escopo mínimo já documentado em
// utils/shareLinks.js. Como não existe login nesse fluxo, quem edita
// precisa informar o próprio nome a cada alteração -- fica gravado como
// "(nome) via link externo" nos mesmos carimbos por praça da 62ª rodada,
// pra sempre dar pra saber que essa mudança específica não veio de
// dentro da Papoi.
router.get('/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'brindes') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const items = db.get('brindesCatalog').value().filter((r) => r.brand === link.scopeKey).map(serializeCatalogItem);
  res.json({ brand: link.scopeKey, mode: link.mode || 'leitura', items });
});

// 68ª rodada: atualizar o estoque de 1 item via link externo em modo
// 'edicao' -- sem requireAuth (mesmo motivo de sempre: quem chega aqui é
// um visitante sem conta na Papoi), mas com validações redobradas: o
// token precisa ser de verdade, precisa ser 'edicao' (não só 'leitura'),
// e o item precisa pertencer à MESMA marca do link (nunca deixa editar
// um item de outra marca só porque a pessoa adivinhou o id).
router.put('/public/:token/catalog/:id', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'brindes') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  if (link.mode !== 'edicao') return res.status(403).json({ error: 'Este link é só de leitura -- peça um link de edição pra quem administra o Brindes na Papoi.' });
  const existing = db.get('brindesCatalog').find({ id: req.params.id }).value();
  if (!existing || existing.brand !== link.scopeKey) return res.status(404).json({ error: 'Item não encontrado.' });
  const { nome, estoquePR, estoqueSP, estoquePE } = req.body || {};
  const nomeTrim = (nome || '').trim();
  if (!nomeTrim) return res.status(400).json({ error: 'Informe seu nome antes de salvar -- fica registrado quem atualizou.' });
  // 95ª rodada: carimbo GERAL também pro visitante via link externo (mesmo
  // texto "(nome) via link externo" já usado nos carimbos por praça).
  const updates = { updatedAt: new Date().toISOString(), updatedBy: null, updatedByName: `${nomeTrim} (via link externo)` };
  [['estoquePR', estoquePR], ['estoqueSP', estoqueSP], ['estoquePE', estoquePE]].forEach(([k, v]) => {
    if (v === undefined) return;
    const novo = Math.max(0, Number(v) || 0);
    updates[k] = novo;
    if (novo !== (Number(existing[k]) || 0)) {
      updates[k + 'UpdatedAt'] = new Date().toISOString();
      updates[k + 'UpdatedBy'] = null;
      updates[k + 'UpdatedByName'] = `${nomeTrim} (via link externo)`;
    }
  });
  const pr = updates.estoquePR !== undefined ? updates.estoquePR : existing.estoquePR;
  const sp = updates.estoqueSP !== undefined ? updates.estoqueSP : existing.estoqueSP;
  const pe = updates.estoquePE !== undefined ? updates.estoquePE : existing.estoquePE;
  updates.estoqueTotal = sumStock(pr, sp, pe);
  db.get('brindesCatalog').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: { id: null, name: `${nomeTrim} (via link externo)` }, entityType: 'brindeCatalogo', entityId: existing.id, entityLabel: existing.item, action: 'update', details: 'Estoque atualizado por visitante via link externo (modo edição)' });
  res.json({ item: serializeCatalogItem(db.get('brindesCatalog').find({ id: req.params.id }).value()) });
});

// 91ª rodada (correção de bug reportado pela Raquel: "o link externo...
// não está funcionando a parte de somente leitura"): leitura e edição
// agora são 2 links INDEPENDENTES por marca (ver utils/shareLinks.js) --
// o GET devolve os dois de uma vez, e gerar/revogar um nunca mexe no
// outro.
router.get('/public-link', requireAuth, requireBrindesEdit, (req, res) => {
  const { brand } = req.query;
  const leitura = shareLinks.getLink('brindes', brand, 'leitura');
  const edicao = shareLinks.getLink('brindes', brand, 'edicao');
  res.json({
    leitura: { publicToken: leitura ? leitura.token : null },
    edicao: { publicToken: edicao ? edicao.token : null }
  });
});
router.post('/public-link/generate', requireAuth, requireBrindesEdit, (req, res) => {
  const { brand, mode } = req.body || {};
  if (!brand) return res.status(400).json({ error: 'Escolha a marca.' });
  const resolvedMode = mode === 'edicao' ? 'edicao' : 'leitura';
  const token = shareLinks.generateLink('brindes', brand, req, resolvedMode);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'brindes:' + brand, entityLabel: 'Brindes · ' + brand, action: 'generate_public_link', details: `Modo: ${resolvedMode === 'edicao' ? 'edição' : 'leitura'}` });
  res.json({ publicToken: token, mode: resolvedMode });
});
router.delete('/public-link', requireAuth, requireBrindesEdit, (req, res) => {
  const { brand, mode } = req.query;
  const resolvedMode = mode === 'edicao' ? 'edicao' : 'leitura';
  shareLinks.revokeLink('brindes', brand, resolvedMode);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'brindes:' + brand, entityLabel: 'Brindes · ' + brand, action: 'revoke_public_link', details: `Modo: ${resolvedMode === 'edicao' ? 'edição' : 'leitura'}` });
  res.json({ ok: true });
});

// ---------- Orçamentos + Compras (101ª rodada) ----------
//
// Pedido da Raquel: "em brindes, adicione submenu Compras com campos:
// item comprado, quantidade, valor unitário, valor total, quem pediu,
// quem autorizou, fornecedor, data da compra, forma de pagamento, data
// de entrega, conferência. Adicionar aba Orçamentos (se não existir):
// ao aprovar um orçamento, ele cai automaticamente em Compras como
// pedido efetuado. Atualizar também o cadastro do fornecedor (campo
// 'última compra')."
//
// Fluxo: um Orçamento nasce "pendente". Quando alguém com permissão de
// editar Brindes marca ele como "aprovado", uma Compra é criada
// automaticamente (copiando item/quantidade/valor/fornecedor/quem
// pediu, com quem autorizou = quem aprovou e data da compra = hoje) e
// o cadastro do fornecedor (coleção `fornecedores`, reservada desde a
// 100ª rodada -- ver utils/fornecedoresHelper.js) ganha/atualiza o
// campo "última compra", mesmo ainda sem existir uma tela própria de
// Fornecedores (Pendência seguinte). Reprovar um orçamento nunca gera
// Compra, e nunca duplica a Compra se o mesmo orçamento for aprovado
// de novo depois de já ter gerado uma. Depois de criada, a Compra é um
// registro independente -- editar o orçamento aprovado depois não
// volta a tocar na Compra já gerada (mesmo espírito de "não reabrir o
// que já virou outra coisa" usado em outras partes da base).
//
// Reusa a mesma permissão "brindes" já usada no Catálogo/Registro de
// Saídas/Retiradas -- a Raquel não pediu uma permissão própria pra
// Orçamentos/Compras, então não há motivo pra inventar uma nova.
const ORCAMENTO_STATUSES = ['pendente', 'aprovado', 'reprovado'];

const orcamentoUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'brindes-orcamentos');
const orcamentoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(orcamentoUploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
// Correção (auditoria): nenhum multer config definia fileFilter, aceitando
// qualquer tipo de arquivo (inclusive .html, risco de XSS armazenado se
// servido depois). Anexos de Orçamento/Compra são documentos/comprovantes
// -- aceita imagem ou PDF, rejeita o resto com um erro claro.
function documentoOuImagemFileFilter(req, file, cb) {
  const tipoOk = (file.mimetype && file.mimetype.startsWith('image/')) || file.mimetype === 'application/pdf';
  if (tipoOk) return cb(null, true);
  cb(new Error('Tipo de arquivo não permitido -- envie apenas imagens ou PDF.'));
}
const uploadOrcamentoFile = multer({ storage: orcamentoStorage, limits: { fileSize: 50 * 1024 * 1024 }, fileFilter: documentoOuImagemFileFilter });

const compraUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'brindes-compras');
const compraStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(compraUploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
const uploadCompraFile = multer({ storage: compraStorage, limits: { fileSize: 50 * 1024 * 1024 }, fileFilter: documentoOuImagemFileFilter });

function numOrNullBrinde(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  // Correção (auditoria): além de validar NaN, rejeita valores negativos --
  // quantidade e valor unitário de Compras/Orçamentos não fazem sentido
  // negativos, e aceitar silenciosamente (ex.: "quantidade: -5") deixava
  // valorTotal calculado a partir daí errado sem ninguém notar. Mesmo
  // espírito de `toQuantidadeLog`, mais acima neste arquivo, que já
  // rejeita (retorna null) uma quantidade inválida.
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function serializeOrcamentoBrinde(o) {
  const out = Object.assign({}, o, { arquivos: o.arquivos || [] });
  if (o.createdBy) out.createdByName = resolveUserName(o.createdBy, o.createdByName || '');
  if (o.updatedBy) out.updatedByName = resolveUserName(o.updatedBy, o.updatedByName || '');
  return out;
}

function serializeCompraBrinde(c) {
  const out = Object.assign({}, c, {
    arquivos: c.arquivos || [],
    // 155ª rodada: campos novos (marca, item do catálogo, fluxo,
    // parcelamento) -- normaliza pra null/[] em compra cadastrada antes
    // desta rodada (nunca teve esses campos).
    brand: c.brand || null,
    catalogItemId: c.catalogItemId || null,
    fluxo: c.fluxo || null,
    quemAutorizouId: c.quemAutorizouId || null,
    parcelas: c.parcelas || []
  });
  if (c.createdBy) out.createdByName = resolveUserName(c.createdBy, c.createdByName || '');
  if (c.updatedBy) out.updatedByName = resolveUserName(c.updatedBy, c.updatedByName || '');
  return out;
}

// Cria a Compra (seja a partir de um Orçamento aprovado, seja cadastrada
// direto na aba Compras) e atualiza o cadastro do fornecedor -- função
// única pra nunca ficar lógica duplicada entre os 2 jeitos de nascer.
function criarCompraEAtualizarFornecedor(dados, req, origemOrcamentoId) {
  const now = new Date().toISOString();
  const quantidade = numOrNullBrinde(dados.quantidade);
  const valorUnitario = numOrNullBrinde(dados.valorUnitario);
  const valorTotal = dados.valorTotal !== undefined && dados.valorTotal !== ''
    ? numOrNullBrinde(dados.valorTotal)
    : (quantidade != null && valorUnitario != null ? Math.round(quantidade * valorUnitario * 100) / 100 : null);
  // 155ª rodada: marca + item do catálogo (pedido da Raquel: "em item
  // comprado, deve aparecer a lista de brindes para escolher (por
  // marca)") -- `brand` só é exigido de verdade no POST /compras direto
  // (abaixo); aqui fica opcional pra não quebrar o fluxo de Orçamento
  // aprovado -> Compra automática, que nunca teve marca. `catalogItemId`
  // só é aceito se o item de catálogo existir mesmo.
  const brand = BRINDES_BRANDS.includes(dados.brand) ? dados.brand : null;
  const catalogItemId = dados.catalogItemId && db.get('brindesCatalog').find({ id: dados.catalogItemId }).value() ? dados.catalogItemId : null;
  const fluxo = brand && dados.fluxo && (FLUXOS_BY_BRAND[brand] || []).includes(dados.fluxo) ? dados.fluxo : null;
  const compra = {
    id: nanoid(),
    item: (dados.item || '').trim(),
    brand,
    catalogItemId,
    fluxo,
    quantidade,
    valorUnitario,
    valorTotal,
    quemPediu: (dados.quemPediu || '').trim(),
    quemAutorizou: (dados.quemAutorizou || '').trim(),
    quemAutorizouId: dados.quemAutorizouId || null,
    fornecedor: (dados.fornecedor || '').trim(),
    dataCompra: dados.dataCompra || now.slice(0, 10),
    formaPagamento: dados.formaPagamento || '',
    dataEntrega: dados.dataEntrega || null,
    conferencia: !!dados.conferencia,
    // Guarda exatamente o que foi somado no estoque do Catálogo quando
    // "conferência feita" for marcada (ver PUT /compras/:id abaixo) --
    // nasce sempre null; uma compra nunca nasce já conferida.
    estoqueAdicionado: null,
    observacoes: dados.observacoes || '',
    arquivos: [],
    // Parcelamento + fluxo (155ª rodada, pedido da Raquel: "o valor total
    // deve ter a opção de colocar os parcelamentos e datas de cada
    // pagamento... Após marcar as datas de pagamento e o valor, isso deve
    // puxar automaticamente para o fluxo citado na compra e aparecer lá
    // dentro de budget sempre que o pagamento for efetuado") -- ver rotas
    // POST/PUT/DELETE /compras/:id/parcelas, mais abaixo.
    parcelas: [],
    origemOrcamentoId: origemOrcamentoId || null,
    cancelada: false,
    createdAt: now,
    createdBy: req.user.id,
    createdByName: req.user.name,
    updatedAt: now
  };
  db.get('brindesCompras').push(compra).write();
  if (compra.fornecedor) {
    fornecedoresHelper.upsertUltimaCompra(compra.fornecedor, {
      data: compra.dataCompra,
      valor: compra.valorTotal,
      item: compra.item,
      origem: 'brindesCompras',
      origemId: compra.id
    }, { tipo: 'brindes' });
  }
  logAudit({
    user: req.user,
    entityType: 'brindeCompra',
    entityId: compra.id,
    entityLabel: compra.item,
    action: 'create',
    details: origemOrcamentoId ? 'Criada automaticamente a partir de um orçamento aprovado' : undefined
  });
  return compra;
}

// ---- Orçamentos ----
router.get('/orcamentos', requireAuth, (req, res) => {
  const rows = db.get('brindesOrcamentos').value().slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ canEdit: canEdit(req), items: rows.map(serializeOrcamentoBrinde) });
});

router.post('/orcamentos', requireAuth, requireBrindesEdit, (req, res) => {
  const b = req.body || {};
  if (!(b.item || '').trim()) return res.status(400).json({ error: 'Informe o item orçado.' });
  const now = new Date().toISOString();
  const orc = {
    id: nanoid(),
    item: (b.item || '').trim(),
    quantidade: numOrNullBrinde(b.quantidade),
    valorUnitario: numOrNullBrinde(b.valorUnitario),
    fornecedor: (b.fornecedor || '').trim(),
    quemPediu: (b.quemPediu || '').trim(),
    status: 'pendente',
    quemAutorizou: '',
    dataOrcamento: b.dataOrcamento || now.slice(0, 10),
    dataDecisao: null,
    observacoes: b.observacoes || '',
    arquivos: [],
    compraId: null,
    createdAt: now,
    createdBy: req.user.id,
    createdByName: req.user.name,
    updatedAt: now
  };
  db.get('brindesOrcamentos').push(orc).write();
  logAudit({ user: req.user, entityType: 'brindeOrcamento', entityId: orc.id, entityLabel: orc.item, action: 'create' });
  res.json({ item: serializeOrcamentoBrinde(orc) });
});

router.put('/orcamentos/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesOrcamentos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Orçamento não encontrado.' });
  const b = req.body || {};
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.id, updatedByName: req.user.name };
  ['item', 'fornecedor', 'quemPediu', 'observacoes', 'dataOrcamento'].forEach((k) => {
    if (b[k] !== undefined) updates[k] = typeof b[k] === 'string' ? b[k].trim() : b[k];
  });
  if (b.quantidade !== undefined) updates.quantidade = numOrNullBrinde(b.quantidade);
  if (b.valorUnitario !== undefined) updates.valorUnitario = numOrNullBrinde(b.valorUnitario);

  let compraCriada = null;
  let compraCancelada = null;
  if (b.status !== undefined && ORCAMENTO_STATUSES.includes(b.status) && b.status !== existing.status) {
    updates.status = b.status;
    updates.dataDecisao = new Date().toISOString();
    // Correção (auditoria): `quemAutorizou` só faz sentido quando o
    // orçamento está sendo de fato aprovado -- setar esse campo em
    // QUALQUER mudança de status (inclusive reprovação) deixava parecer
    // que alguém "autorizou" um orçamento reprovado.
    if (b.status === 'aprovado') {
      updates.quemAutorizou = req.user.name;
    }
    // Só cria a Compra automaticamente na TRANSIÇÃO pra "aprovado", e só
    // se esse orçamento ainda não tiver gerado uma Compra antes -- nunca
    // duplica, mesmo que alguém reprove e aprove de novo depois.
    if (b.status === 'aprovado' && !existing.compraId) {
      const dadosParaCompra = Object.assign({}, existing, updates);
      compraCriada = criarCompraEAtualizarFornecedor(dadosParaCompra, req, existing.id);
      updates.compraId = compraCriada.id;
    }
    // Correção (auditoria): reprovar (ou mudar pra qualquer outro status)
    // um orçamento que JÁ estava aprovado e já tinha gerado uma Compra
    // deixava a Compra "ativa" pra sempre, mesmo o orçamento de origem
    // não valendo mais. Não excluímos a Compra (preserva o histórico) --
    // só marcamos como cancelada e registramos o motivo. O campo "última
    // compra" do fornecedor NÃO é revertido retroativamente aqui
    // (arriscado se outras compras aconteceram depois) -- fica só a nota
    // no histórico da Compra avisando que aquele valor pode estar
    // inflado por esta compra agora cancelada.
    if (existing.status === 'aprovado' && existing.compraId && b.status !== 'aprovado') {
      const compraVinculada = db.get('brindesCompras').find({ id: existing.compraId }).value();
      if (compraVinculada && !compraVinculada.cancelada) {
        const motivo = `Compra cancelada automaticamente: o orçamento de origem (#${existing.id} -- "${existing.item}") teve o status alterado de "aprovado" para "${b.status}".`;
        const avisoFornecedor = compraVinculada.fornecedor
          ? ` Atenção: o campo "última compra" do fornecedor "${compraVinculada.fornecedor}" pode estar desatualizado/inflado por esta compra agora cancelada -- não foi revertido retroativamente, pois outras compras podem ter acontecido depois.`
          : '';
        db.get('brindesCompras').find({ id: existing.compraId }).assign({
          cancelada: true,
          canceladaEm: new Date().toISOString(),
          canceladaPor: req.user.id,
          canceladaPorName: req.user.name,
          canceladaMotivo: motivo,
          observacoes: (compraVinculada.observacoes ? compraVinculada.observacoes + '\n\n' : '') + `[AVISO] ${motivo}${avisoFornecedor}`
        }).write();
        compraCancelada = db.get('brindesCompras').find({ id: existing.compraId }).value();
        logAudit({ user: req.user, entityType: 'brindeCompra', entityId: existing.compraId, entityLabel: compraVinculada.item, action: 'update', details: motivo });
      }
    }
  }
  db.get('brindesOrcamentos').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'brindeOrcamento', entityId: existing.id, entityLabel: updates.item || existing.item, action: 'update' });
  res.json({
    item: serializeOrcamentoBrinde(db.get('brindesOrcamentos').find({ id: req.params.id }).value()),
    compraCriada: compraCriada ? serializeCompraBrinde(compraCriada) : null,
    compraCancelada: compraCancelada ? serializeCompraBrinde(compraCancelada) : null
  });
});

router.delete('/orcamentos/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesOrcamentos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Orçamento não encontrado.' });
  db.get('brindesOrcamentos').remove({ id: req.params.id }).write();
  const dir = path.join(orcamentoUploadsRoot, existing.id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  logAudit({ user: req.user, entityType: 'brindeOrcamento', entityId: existing.id, entityLabel: existing.item, action: 'delete' });
  res.json({ ok: true });
});

router.post('/orcamentos/:id/arquivos', requireAuth, requireBrindesEdit, uploadOrcamentoFile.array('files', 10), (req, res) => {
  const existing = db.get('brindesOrcamentos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Orçamento não encontrado.' });
  const files = req.files || [];
  const novos = files.map((f) => ({ id: nanoid(), name: f.originalname, url: `/uploads/brindes-orcamentos/${existing.id}/${f.filename}` }));
  const arquivos = (existing.arquivos || []).concat(novos);
  db.get('brindesOrcamentos').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  res.json({ item: serializeOrcamentoBrinde(db.get('brindesOrcamentos').find({ id: req.params.id }).value()) });
});

router.delete('/orcamentos/:id/arquivos/:fileId', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesOrcamentos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Orçamento não encontrado.' });
  const target = (existing.arquivos || []).find((a) => a.id === req.params.fileId);
  const arquivos = (existing.arquivos || []).filter((a) => a.id !== req.params.fileId);
  db.get('brindesOrcamentos').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  // Correção (auditoria): excluir o anexo só tirava a referência do banco,
  // nunca apagava o arquivo físico do disco (mesmo padrão já certo em
  // routes/produtos.js, DELETE /lancamentos/:id/files/:fileId). try/catch
  // pra não quebrar a exclusão da referência se o arquivo já não existir
  // no disco por algum motivo.
  if (target && target.url) {
    try {
      fs.unlinkSync(path.join(orcamentoUploadsRoot, existing.id, path.basename(target.url)));
    } catch (e) {
      // arquivo já não existia no disco -- a referência já foi removida
      // do banco de qualquer forma.
    }
  }
  res.json({ item: serializeOrcamentoBrinde(db.get('brindesOrcamentos').find({ id: req.params.id }).value()) });
});

// ---- Compras ----
router.get('/compras', requireAuth, (req, res) => {
  const rows = db.get('brindesCompras').value().slice().sort((a, b) => (b.dataCompra || '').localeCompare(a.dataCompra || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ canEdit: canEdit(req), items: rows.map(serializeCompraBrinde) });
});

router.post('/compras', requireAuth, requireBrindesEdit, (req, res) => {
  const b = req.body || {};
  if (!(b.item || '').trim()) return res.status(400).json({ error: 'Informe o item comprado.' });
  // 155ª rodada, pedido da Raquel: "deve ter que selecionar a marca" --
  // só exigido no lançamento direto pela aba Compras (não no automático
  // de Orçamento aprovado, que nunca teve marca -- ver
  // criarCompraEAtualizarFornecedor).
  if (!BRINDES_BRANDS.includes(b.brand)) return res.status(400).json({ error: 'Escolha a marca.' });
  const autorizador = nomeAutorizadorValido(b);
  if (autorizador.error) return res.status(400).json({ error: autorizador.error });
  const dados = autorizador.skip ? b : Object.assign({}, b, { quemAutorizouId: autorizador.id, quemAutorizou: autorizador.nome });
  const compra = criarCompraEAtualizarFornecedor(dados, req, null);
  res.json({ item: serializeCompraBrinde(compra) });
});

router.put('/compras/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCompras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Compra não encontrada.' });
  const b = req.body || {};
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.id, updatedByName: req.user.name };
  ['item', 'quemPediu', 'fornecedor', 'dataCompra', 'formaPagamento', 'dataEntrega', 'observacoes'].forEach((k) => {
    if (b[k] !== undefined) updates[k] = typeof b[k] === 'string' ? b[k].trim() : b[k];
  });
  if (b.quantidade !== undefined) updates.quantidade = numOrNullBrinde(b.quantidade);
  if (b.valorUnitario !== undefined) updates.valorUnitario = numOrNullBrinde(b.valorUnitario);
  if (b.valorTotal !== undefined) updates.valorTotal = numOrNullBrinde(b.valorTotal);
  if (b.conferencia !== undefined) updates.conferencia = !!b.conferencia;

  // 155ª rodada: marca -- a mesma compra nunca troca de item de catálogo
  // enquanto já estiver conferida (ver trava mais abaixo), mas a MARCA em
  // si pode ser corrigida livremente.
  if (b.brand !== undefined) updates.brand = BRINDES_BRANDS.includes(b.brand) ? b.brand : null;
  const brandFinal = updates.brand !== undefined ? updates.brand : existing.brand;
  if (b.fluxo !== undefined) {
    updates.fluxo = brandFinal && (FLUXOS_BY_BRAND[brandFinal] || []).includes(b.fluxo) ? b.fluxo : null;
  }
  // "Quem autorizou" (155ª rodada, pedido da Raquel: "onde pede quem
  // autorizou, tem que ser somente coordenador ou gerente") -- só mexe
  // quando `quemAutorizouId` vem na edição; valida a pessoa antes de
  // gravar qualquer coisa.
  const autorizador = nomeAutorizadorValido(b);
  if (autorizador.error) return res.status(400).json({ error: autorizador.error });
  if (!autorizador.skip) {
    updates.quemAutorizouId = autorizador.id;
    updates.quemAutorizou = autorizador.nome;
  }

  // Troca de item de catálogo (155ª rodada) -- só aceita item que exista
  // de verdade, e nunca enquanto a compra já estiver conferida (evita
  // deixar o estoque somado no item ERRADO sem ninguém notar -- quem
  // precisar trocar, desmarca "conferência feita" primeiro).
  if (b.catalogItemId !== undefined) {
    const conferenciaAtual = updates.conferencia !== undefined ? updates.conferencia : existing.conferencia;
    if (conferenciaAtual && b.catalogItemId !== existing.catalogItemId) {
      return res.status(400).json({ error: 'Desmarque "conferência feita" antes de trocar o item do catálogo desta compra.' });
    }
    updates.catalogItemId = b.catalogItemId && db.get('brindesCatalog').find({ id: b.catalogItemId }).value() ? b.catalogItemId : null;
  }

  // Se o fornecedor mudou nesta edição, ou a conferência acabou de ser
  // marcada agora, atualiza o cadastro do fornecedor de novo -- não
  // fica dependendo só do instante de criação da compra.
  const fornecedorMudou = updates.fornecedor !== undefined && updates.fornecedor !== existing.fornecedor;
  const conferenciaNova = b.conferencia === true && !existing.conferencia;

  // 155ª rodada, pedido da Raquel: "após lançar essa compra e clicar em
  // conferencia feita a quantidade deve atualizar automaticamente em
  // controle geral (mas somente após clicar em cofnerencia feita)" --
  // soma tudo na praça PR (chegada de mercadoria nova), desfaz certinho
  // se desmarcar de novo, e ajusta a diferença se a quantidade mudar
  // enquanto já está conferida. Só faz sentido quando a compra está
  // ligada a um item real do catálogo.
  const catalogItemIdFinal = updates.catalogItemId !== undefined ? updates.catalogItemId : existing.catalogItemId;
  const conferenciaFinal = updates.conferencia !== undefined ? updates.conferencia : existing.conferencia;
  const quantidadeFinal = updates.quantidade !== undefined ? updates.quantidade : existing.quantidade;
  if (catalogItemIdFinal) {
    if (conferenciaFinal && !existing.conferencia) {
      const added = { estoquePR: Math.max(0, Math.round(Number(quantidadeFinal) || 0)), estoqueSP: 0, estoquePE: 0 };
      if (added.estoquePR > 0) {
        restoreCatalogStock(catalogItemIdFinal, added);
        updates.estoqueAdicionado = added;
      }
    } else if (!conferenciaFinal && existing.conferencia && existing.estoqueAdicionado) {
      reverseCompraStockAdd(existing.catalogItemId, existing.estoqueAdicionado);
      updates.estoqueAdicionado = null;
    } else if (conferenciaFinal && existing.conferencia && b.quantidade !== undefined && existing.estoqueAdicionado) {
      const qtdNova = Math.max(0, Math.round(Number(quantidadeFinal) || 0));
      const qtdAntiga = Number(existing.estoqueAdicionado.estoquePR) || 0;
      if (qtdNova !== qtdAntiga) {
        reverseCompraStockAdd(catalogItemIdFinal, existing.estoqueAdicionado);
        const added = { estoquePR: qtdNova, estoqueSP: 0, estoquePE: 0 };
        restoreCatalogStock(catalogItemIdFinal, added);
        updates.estoqueAdicionado = qtdNova > 0 ? added : null;
      }
    }
  }

  db.get('brindesCompras').find({ id: req.params.id }).assign(updates).write();
  const atualizado = db.get('brindesCompras').find({ id: req.params.id }).value();
  if ((fornecedorMudou || conferenciaNova) && atualizado.fornecedor) {
    fornecedoresHelper.upsertUltimaCompra(atualizado.fornecedor, {
      data: atualizado.dataCompra,
      valor: atualizado.valorTotal,
      item: atualizado.item,
      origem: 'brindesCompras',
      origemId: atualizado.id
    }, { tipo: 'brindes' });
  }
  logAudit({ user: req.user, entityType: 'brindeCompra', entityId: existing.id, entityLabel: updates.item || existing.item, action: 'update' });
  res.json({ item: serializeCompraBrinde(atualizado) });
});

// ---- parcelamento + sincronia com o Budget (155ª rodada) ----
// Pedido da Raquel: "o valor total deve ter a opção de colocar os
// parcelamentos e datas de cada pagamento... Após marcar as datas de
// pagamento e o valor, isso deve puxar automaticamente para o fluxo
// citado na compra e aparecer lá dentro de budget sempre que o pagamento
// for efetuado. No fluxo e marca corretos." -- cada parcela só gera
// lançamento em `budgetEntries` quando `pago` está true (nunca enquanto
// a parcela só está "programada"). Edição/exclusão sempre remove o
// lançamento antigo antes de recriar -- mesmo espírito delete-and-recreate
// de syncItemToBudget em routes/feiras.js.
function removeParcelaBudgetEntry(parcela) {
  if (parcela && parcela.budgetEntryId) db.get('budgetEntries').remove({ id: parcela.budgetEntryId }).write();
}
function createParcelaBudgetEntry(compra, parcela, req) {
  const now = new Date().toISOString();
  const dataPag = parcela.dataPagamento ? new Date(parcela.dataPagamento + 'T00:00:00') : new Date();
  const entry = {
    id: nanoid(),
    brand: compra.brand,
    category: compra.fluxo,
    year: dataPag.getFullYear(),
    month: dataPag.getMonth() + 1,
    planejado: null,
    realizado: numOrNullBrinde(parcela.valor),
    notes: `Parcela paga da compra de brindes "${compra.item}"${compra.fornecedor ? ' -- fornecedor ' + compra.fornecedor : ''}.`,
    fornecedor: compra.fornecedor || '',
    tituloCompra: compra.item,
    quantidade: compra.quantidade,
    sourceBrindeCompraId: compra.id,
    sourceBrindeParcelaId: parcela.id,
    createdAt: now,
    updatedAt: now,
    updatedBy: req.user.name,
    updatedById: req.user.id
  };
  db.get('budgetEntries').push(entry).write();
  return entry.id;
}

router.post('/compras/:id/parcelas', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCompras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Compra não encontrada.' });
  const { valor, dataPagamento } = req.body || {};
  const valorNum = numOrNullBrinde(valor);
  if (valorNum === null) return res.status(400).json({ error: 'Informe o valor da parcela.' });
  if (!existing.brand || !existing.fluxo) return res.status(400).json({ error: 'Escolha a marca e o fluxo desta compra antes de lançar parcelas.' });
  const now = new Date().toISOString();
  const parcela = { id: nanoid(), valor: valorNum, dataPagamento: dataPagamento || null, pago: false, budgetEntryId: null, createdAt: now, updatedAt: now };
  const parcelas = (existing.parcelas || []).concat([parcela]);
  db.get('brindesCompras').find({ id: req.params.id }).assign({ parcelas, updatedAt: now }).write();
  logAudit({ user: req.user, entityType: 'brindeCompra', entityId: existing.id, entityLabel: existing.item, action: 'update', details: 'Parcela adicionada' });
  res.json({ item: serializeCompraBrinde(db.get('brindesCompras').find({ id: req.params.id }).value()) });
});

router.put('/compras/:id/parcelas/:parcelaId', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCompras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Compra não encontrada.' });
  const before = (existing.parcelas || []).find((p) => p.id === req.params.parcelaId);
  if (!before) return res.status(404).json({ error: 'Parcela não encontrada.' });
  const { valor, dataPagamento, pago } = req.body || {};
  if (pago === true && (!existing.brand || !existing.fluxo)) {
    return res.status(400).json({ error: 'Escolha a marca e o fluxo desta compra antes de marcar uma parcela como paga.' });
  }
  const now = new Date().toISOString();
  const patch = { updatedAt: now };
  if (valor !== undefined) patch.valor = numOrNullBrinde(valor);
  if (dataPagamento !== undefined) patch.dataPagamento = dataPagamento || null;
  if (pago !== undefined) patch.pago = !!pago;

  let afterItem = Object.assign({}, before, patch);
  // Qualquer mudança em valor/data/pago refaz o lançamento no Budget do
  // zero (remove o antigo se tinha, cria um novo só se o resultado final
  // ainda está "pago") -- nunca deixa 2 lançamentos da mesma parcela.
  if (valor !== undefined || dataPagamento !== undefined || pago !== undefined) {
    removeParcelaBudgetEntry(before);
    afterItem.budgetEntryId = null;
    if (afterItem.pago && afterItem.valor != null) {
      afterItem.budgetEntryId = createParcelaBudgetEntry(existing, afterItem, req);
    }
  }
  const parcelas = (existing.parcelas || []).map((p) => (p.id === req.params.parcelaId ? afterItem : p));

  db.get('brindesCompras').find({ id: req.params.id }).assign({ parcelas, updatedAt: now }).write();
  logAudit({
    user: req.user,
    entityType: 'brindeCompra',
    entityId: existing.id,
    entityLabel: existing.item,
    action: 'update',
    details: afterItem.pago && !before.pago ? 'Parcela marcada como paga -- lançada no Budget' : (!afterItem.pago && before.pago ? 'Parcela desmarcada como paga -- removida do Budget' : 'Parcela atualizada')
  });
  res.json({ item: serializeCompraBrinde(db.get('brindesCompras').find({ id: req.params.id }).value()) });
});

router.delete('/compras/:id/parcelas/:parcelaId', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCompras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Compra não encontrada.' });
  const target = (existing.parcelas || []).find((p) => p.id === req.params.parcelaId);
  if (!target) return res.status(404).json({ error: 'Parcela não encontrada.' });
  removeParcelaBudgetEntry(target);
  const parcelas = (existing.parcelas || []).filter((p) => p.id !== req.params.parcelaId);
  db.get('brindesCompras').find({ id: req.params.id }).assign({ parcelas, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'brindeCompra', entityId: existing.id, entityLabel: existing.item, action: 'update', details: 'Parcela removida' });
  res.json({ item: serializeCompraBrinde(db.get('brindesCompras').find({ id: req.params.id }).value()) });
});

router.delete('/compras/:id', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCompras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Compra não encontrada.' });
  // 155ª rodada: antes de excluir, desfaz o que essa compra tinha gerado
  // em outros lugares -- nunca pode sobrar lançamento de Budget nem
  // estoque "fantasma" de uma compra que não existe mais.
  if (existing.conferencia && existing.catalogItemId && existing.estoqueAdicionado) {
    reverseCompraStockAdd(existing.catalogItemId, existing.estoqueAdicionado);
  }
  (existing.parcelas || []).forEach((p) => removeParcelaBudgetEntry(p));
  db.get('brindesCompras').remove({ id: req.params.id }).write();
  if (existing.origemOrcamentoId) {
    // Excluir a Compra não ressuscita o orçamento como "pendente" -- só
    // desvincula, pra não deixar um `compraId` fantasma apontando pra
    // um registro que não existe mais.
    db.get('brindesOrcamentos').find({ id: existing.origemOrcamentoId }).assign({ compraId: null }).write();
  }
  const dir = path.join(compraUploadsRoot, existing.id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  logAudit({ user: req.user, entityType: 'brindeCompra', entityId: existing.id, entityLabel: existing.item, action: 'delete' });
  res.json({ ok: true });
});

router.post('/compras/:id/arquivos', requireAuth, requireBrindesEdit, uploadCompraFile.array('files', 10), (req, res) => {
  const existing = db.get('brindesCompras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Compra não encontrada.' });
  const files = req.files || [];
  const novos = files.map((f) => ({ id: nanoid(), name: f.originalname, url: `/uploads/brindes-compras/${existing.id}/${f.filename}` }));
  const arquivos = (existing.arquivos || []).concat(novos);
  db.get('brindesCompras').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  res.json({ item: serializeCompraBrinde(db.get('brindesCompras').find({ id: req.params.id }).value()) });
});

router.delete('/compras/:id/arquivos/:fileId', requireAuth, requireBrindesEdit, (req, res) => {
  const existing = db.get('brindesCompras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Compra não encontrada.' });
  const target = (existing.arquivos || []).find((a) => a.id === req.params.fileId);
  const arquivos = (existing.arquivos || []).filter((a) => a.id !== req.params.fileId);
  db.get('brindesCompras').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  // Correção (auditoria): mesma falta do DELETE de anexos de Orçamentos,
  // acima -- apagar a referência sem apagar o arquivo físico do disco.
  if (target && target.url) {
    try {
      fs.unlinkSync(path.join(compraUploadsRoot, existing.id, path.basename(target.url)));
    } catch (e) {
      // arquivo já não existia no disco -- a referência já foi removida
      // do banco de qualquer forma.
    }
  }
  res.json({ item: serializeCompraBrinde(db.get('brindesCompras').find({ id: req.params.id }).value()) });
});

module.exports = router;
