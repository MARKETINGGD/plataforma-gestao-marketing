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
const { notifyAcoesSazonais } = require('../utils/acoesSazonaisSync');
const shareLinks = require('../utils/shareLinks');

const router = express.Router();

// Módulo "Feiras" (41ª rodada, pedido da Raquel): cada feira (ex.: FEICON,
// ExpoRevestir) tem uma edição por ano, marca e fluxo — reaproveitando
// exatamente os mesmos fluxos (nome + número) já usados no Budget
// (routes/budget.js) — e uma lista de itens (nome, quantidade, fornecedor,
// valor mês a mês), igual à planilha oficial de cada feira.
//
// Sincronia com o Budget (pedido explícito da Raquel: "tudo que for
// lançado, a partir de agora nas planilhas de feiras, deve automaticamente
// ser criado também em budget"): todo item criado ou editado numa feira
// gera/atualiza lançamentos em `budgetEntries` (routes/budget.js), um por
// mês com valor preenchido, na categoria = fluxo da feira. Os itens
// IMPORTADOS do histórico (2025/2026, seed — ver
// utils/seedFeirasGhelplus2025_2026.js) são a exceção: como a Raquel
// confirmou que 2025 e 2026 já estão lançados no Budget (vindos da
// importação granular da planilha oficial), eles entram com
// `origem: 'import'` e NÃO geram lançamento novo — só os itens
// cadastrados/editados pela tela, dali pra frente.
//
// Mesma permissão do Budget (uma feira só existe dentro de um fluxo do
// orçamento, então quem pode ver/editar o Budget pode ver/editar Feiras).
const { FLUXOS_BY_BRAND, hasBudgetEdit, hasBudgetView } = budgetRouter;

const BRANDS = ['debacco', 'ghelplus'];

function requireFeirasView(req, res, next) {
  if (!hasBudgetView(req)) return res.status(403).json({ error: 'Você não tem acesso a Feiras.' });
  next();
}
function requireFeirasEdit(req, res, next) {
  if (!hasBudgetEdit(req)) return res.status(403).json({ error: 'Você não tem permissão para editar Feiras.' });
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
// 164ª rodada, pedido da Raquel: "vão ter pagamentos dessa feira, que
// serão em 2026 e outros em 2027 [...] preciso poder lançar em mais de
// um ano quando for necessário". Até aqui, o ano orçamentário era só da
// FEIRA inteira (`feira.anoOrcamento`, ver 163ª rodada) -- bom pra feira
// cujo gasto cai inteiro num ano diferente do nome do evento, mas não
// resolve quando a MESMA feira tem itens/parcelas em anos diferentes
// (ex.: sinal já pago em 2026, saldo que só vence em 2027). Por isso cada
// ITEM ganhou um `anoOrcamento` próprio (opcional); quando vazio, herda o
// da feira (ou o `feira.ano`), como sempre.
//
// 165ª rodada, pedido da Raquel: testando a 164ª na prática, ela viu que
// um `anoOrcamento` por ITEM ainda não bastava -- o MESMO item (ex.:
// "Montagem", um único pagamento/parcelamento) tem parcela de dezembro
// já paga em 2026 e parcelas de janeiro/fevereiro que só caem em 2027:
// "não, eu preciso lançar 1 única vez e que as parcelas se adequem
// conforme o ano de pagamento. No budget as parcelas devem ficar cada
// uma em seu respectivo mes e ano e na aba da feira, deve ter tudo que
// foi pago dela, p que eu possa ver o valor total dela." -- ou seja: UM
// item só, com um valor por mês, cada mês podendo cair num ano diferente
// do outro, e o total do item (aba Feiras) continua somando tudo, não
// importa o ano de cada parcela.
//
// Daí o novo campo `valoresAno` (opcional, 12 posições, igual `valores`):
// o ano de CADA mês individualmente, usado quando precisa ser diferente
// do padrão do item. Quando um mês não tem override (`valoresAno[idx]`
// vazio), continua usando `item.anoOrcamento || feira.anoOrcamento ||
// feira.ano`, exatamente como na 164ª rodada -- nada muda pra quem nunca
// precisou disso. `item.anoOrcamento` continua existindo como o "padrão
// do item inteiro" (pra quando TODOS os meses do item caem no mesmo ano,
// diferente do padrão da feira -- "se é pago todo no mesmo ano", como a
// própria Raquel descreveu); `valoresAno` é o ajuste fino mês a mês,
// usado só quando um item de verdade precisa se partir em mais de um
// ano. Ver createBudgetEntriesForItem abaixo, que agora calcula o ano
// mês a mês em vez de um único ano pro item inteiro.
function numOrNullAno(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = parseInt(v, 10);
  return n ? n : null;
}
// 12 posições, Janeiro (índice 0) a Dezembro (índice 11) -- mesmo índice
// de `valores`; cada posição é o ano (ou null = "usa o padrão do item")
// daquele mês especificamente. Ver comentário acima (165ª rodada).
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

// 159ª rodada, pedido da Raquel: "mas ele pede fluxo, quando n envolve
// pagamento, n precisa ter" -- fluxo vazio (nenhum escolhido) agora é um
// valor válido, e significa "essa feira não lança nada no Budget" (ver
// createBudgetEntriesForItem abaixo, que passa a pular a criação de
// lançamento quando feira.fluxo estiver vazio). Só cai no 1º fluxo da
// marca quando vier um valor que não é nem vazio nem um fluxo válido
// (ex.: resquício de uma marca trocada) -- nunca mais força um fluxo em
// quem explicitamente não escolheu nenhum.
function fluxoValido(brand, fluxo) {
  const fluxoTrim = str(fluxo);
  if (!fluxoTrim) return '';
  const lista = FLUXOS_BY_BRAND[brand] || [];
  return lista.includes(fluxoTrim) ? fluxoTrim : (lista[0] || '');
}

// ---------- Sincronia com o Budget (budgetEntries) ----------
// Sempre substitui os lançamentos antigos do item pelos novos (mais simples
// e seguro do que tentar "diferenciar" mês a mês — o item de uma feira
// nunca deveria ter uma quantidade grande de meses, então recriar tudo tem
// custo desprezível).
function removeBudgetEntriesForItem(item) {
  (item.budgetEntryIds || []).forEach((id) => {
    db.get('budgetEntries').remove({ id }).write();
  });
}
// 161ª rodada, pedido da Raquel: "ao atualizar os valores dela [feira],
// seja atualizado o budget ... isso tudo deve ser automatico, tudo
// sincronizado" -- recebe opcionalmente `realizadoPorMes` ({mês: valor}),
// montado por syncItemToBudget logo abaixo a partir dos lançamentos que
// estão prestes a ser apagados. Sem isso, editar um item de Feira (ex.:
// corrigir o fornecedor) apagava e recriava os lançamentos do zero,
// zerando qualquer "Realizado" que já tivesse sido digitado manualmente
// no Budget pra aquele mês -- risco real de perda de dado. Agora também
// percorre os 12 meses (não só os com valor de Planejado) pra nunca
// descartar silenciosamente um mês que já tem Realizado lançado, mesmo
// que o Planejado daquele mês tenha sido zerado/apagado na Feira.
//
// 163ª rodada: o lançamento usa `feira.anoOrcamento` quando preenchido,
// em vez de sempre `feira.ano` -- a maioria das feiras não precisa disso
// (ano do evento = ano do orçamento), mas "ExpoRevestir 2027" (De Bacco)
// é o ano do EVENTO, enquanto o gasto de verdade foi todo pago em 2026
// (ver utils/linkExpoRevestir2027FeiraItemsToBudget163.js, que seta esse
// campo) -- sem isso, editar um item dessa feira pela tela lançava no
// Budget de 2027 (onde a Raquel nunca ia olhar), nunca no de 2026.
//
// 164ª rodada: `item.anoOrcamento` (quando preenchido) tem prioridade
// sobre o da feira -- pra quando a MESMA feira tem itens em anos
// diferentes (ex.: sinal pago em 2026, saldo que só vence em 2027). Sem
// isso dava pra corrigir o ano da feira inteira, mas não item por item.
//
// 165ª rodada: o ano agora é calculado MÊS A MÊS, não mais um único valor
// pro item inteiro -- `item.valoresAno[idx]` (quando preenchido) tem
// prioridade sobre `item.anoOrcamento`, que por sua vez continua caindo
// pra `feira.anoOrcamento || feira.ano` quando nenhum dos dois estiver
// definido. Isso deixa um ÚNICO item lançar parcelas em anos diferentes
// (ex.: Dezembro em 2026, Janeiro/Fevereiro em 2027), cada uma indo pro
// lançamento certo no Budget -- e o total do item (aba Feiras, que soma
// `valores` sem olhar ano nenhum) continua mostrando tudo que já foi
// pago dele, não importa o ano de cada parcela.
function createBudgetEntriesForItem(feira, item, req, realizadoPorMes) {
  // 159ª rodada: feira sem fluxo (agora opcional, pedido da Raquel) não
  // lança nada no Budget -- nunca cria um lançamento com `category`
  // vazia/undefined, que quebraria as telas que ordenam/agrupam por
  // categoria (ver budgetEntries.sort/groupBy no app.js).
  if (!feira.fluxo) return [];
  const now = new Date().toISOString();
  const ids = [];
  const valores = item.valores || [];
  const valoresAno = item.valoresAno || [];
  const anoPadraoItem = item.anoOrcamento || feira.anoOrcamento || feira.ano;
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
      brand: feira.brand,
      category: feira.fluxo,
      year: anoDoMes,
      month,
      planejado: temValor ? valor : null,
      realizado: realizadoExistente,
      notes: `Lançado automaticamente pela feira "${feira.nome} ${feira.ano}".`,
      fornecedor: item.fornecedor || '',
      tituloCompra: item.nome || '',
      quantidade: item.quantidade,
      sourceFeiraId: feira.id,
      sourceFeiraItemId: item.id,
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
function syncItemToBudget(feira, item, req) {
  // 161ª rodada: guarda o "Realizado" de cada lançamento antigo do item
  // por mês (ver comentário em createBudgetEntriesForItem acima) antes de
  // apagá-los, pra poder preservar esse valor nos lançamentos recriados
  // logo abaixo.
  const realizadoPorMes = {};
  (item.budgetEntryIds || []).forEach((id) => {
    const entry = db.get('budgetEntries').find({ id }).value();
    if (entry && entry.realizado !== null && entry.realizado !== undefined) {
      realizadoPorMes[entry.month] = entry.realizado;
    }
  });
  removeBudgetEntriesForItem(item);
  item.budgetEntryIds = createBudgetEntriesForItem(feira, item, req, realizadoPorMes);
}

function serializeFeira(f) {
  return Object.assign({}, f, { updatedBy: resolveUserName(f.updatedById, f.updatedBy) });
}

// 176ª rodada, pedido da Raquel: "ao criar um evento ou uma feira, além de
// ir o valor no budget, deve aparecer em gerenciamento de ações sazonais,
// dentro de evento ou de feira, lá nos relatórios de ações ... E deve ter
// a comunicação de lá e de cá". Até aqui, as 3 chamadas de
// notifyAcoesSazonais('sync-feira', ...) espalhadas abaixo (criar/editar/
// excluir a FEIRA) só mandavam nome/ano/marca -- nunca os itens -- e,
// investigação confirmada nesta rodada, nem isso chegava a algum lugar: o
// dashboard de Ações Sazonais nunca teve uma rota pra receber esse aviso
// (corrigido do lado de lá nesta mesma rodada, ver routes/integrations.js
// de lá). Esta função centraliza o payload completo (itens com valor mês
// a mês, fluxo, datas), chamada tanto nas 3 rotas da FEIRA quanto nas 3
// rotas de ITEM (criar/editar/excluir item também muda o que deveria
// aparecer do outro lado). Sempre manda a lista INTEIRA de itens
// atualizada -- mesma filosofia "substitui tudo" já usada em
// syncItemToBudget, mais simples e seguro do que tentar diferenciar item a
// item dos dois lados.
function notifyAcoesSazonaisFeira(feira) {
  const itens = (feira.itens || []).map((it) => ({
    nome: it.nome,
    fornecedor: it.fornecedor,
    quantidade: it.quantidade,
    valores: it.valores,
    valoresAno: it.valoresAno,
    total: it.total
  }));
  const total = itens.reduce((s, it) => s + (it.total || 0), 0);
  notifyAcoesSazonais('sync-feira', {
    brand: feira.brand,
    nome: feira.nome,
    ano: feira.ano,
    fluxo: feira.fluxo,
    dataInicio: feira.dataInicio,
    dataFim: feira.dataFim,
    sourceId: feira.id,
    itens,
    total
  });
}

// ---------- Arquivos e links da feira (pedido da Raquel, rodada
// "Feiras e Eventos": "nesses sub menus tem que ter a opção de cadastrar
// a feira ou evento, colocar tudo ali, arquivos, orçamentos, informações,
// valores, tudo") -- mesmo padrão já usado em Lançamentos de Produtos
// (ver routes/produtos.js), um arquivo por vez guardado em
// data/uploads/feiras/:id/, com metadados na própria lista `arquivos` da
// feira; `links` é a lista paralela sem upload (só url + rótulo).
const feirasUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'feiras');
const feirasStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(feirasUploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
// Pedido da Raquel (rodada seguinte à que criou Feiras e Eventos): "preciso
// de um local... com documentos" -- a seção Arquivos de cada feira já existe
// (ver POST abaixo), mas até aqui só aceitava imagem/PDF (mesma restrição
// de Lançamentos/Comunicados/Revisão de Catálogo, routes/produtos.js).
// Diferente daqueles três (comprovantes financeiros), aqui o pedido é por
// "documentos" de verdade -- Word, Excel, PowerPoint, texto/CSV e zip
// também entram. Continua bloqueando .html e qualquer outro tipo (risco de
// XSS armazenado se servido depois) -- só essa lista ampliada de
// documento/imagem/PDF, nunca "qualquer arquivo".
//
// 167ª rodada, pedido da Raquel: "estou tentando adicionar os arquivos da
// feira, mas eles n aparecem" -- o filtro checava só `file.mimetype` (o
// Content-Type que o PRÓPRIO NAVEGADOR relata pra aquele arquivo). Em
// alguns Windows, pra certas extensões (.docx, .xlsx, .csv etc.), o
// navegador manda `application/octet-stream` (genérico) em vez do
// mimetype correto -- aí o arquivo era rejeitado mesmo sendo um dos tipos
// já permitidos, sem a Raquel necessariamente notar o aviso de erro.
// Agora, quando o mimetype não bate com a lista mas a EXTENSÃO do nome do
// arquivo bate com um dos tipos de documento já permitidos, aceita assim
// mesmo -- só torna a mesma lista de sempre mais tolerante a esse detalhe
// do navegador, nunca libera um tipo novo que já não estivesse nela.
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
  // 167ª rodada: mesmas extensões da lista de mimetypes acima (nunca .html
  // nem nada fora dela), só como reforço pra quando o navegador manda um
  // mimetype genérico/errado pro mesmo tipo de arquivo.
  const DOCUMENTO_EXTENSOES = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.txt', '.rtf', '.zip'];
  const nomeOriginal = (file.originalname || '').toLowerCase();
  const extensaoOk = DOCUMENTO_EXTENSOES.some((ext) => nomeOriginal.endsWith(ext));
  const tipoOk = (file.mimetype && file.mimetype.startsWith('image/')) || DOCUMENTO_MIMETYPES.includes(file.mimetype) || extensaoOk;
  if (tipoOk) return cb(null, true);
  cb(new Error('Tipo de arquivo não permitido -- envie imagens, PDF, Word, Excel, PowerPoint, texto/CSV ou zip.'));
}
const uploadFeiraArquivo = multer({ storage: feirasStorage, limits: { fileSize: 1024 * 1024 * 1024 }, fileFilter: documentoAmploOuImagemFileFilter }); // 1GB

function validUrl(v) {
  const s = str(v);
  return /^https?:\/\//i.test(s) ? s : '';
}

router.get('/meta', requireAuth, requireFeirasView, (req, res) => {
  const { brand } = req.query;
  res.json({ fluxos: (brand && FLUXOS_BY_BRAND[brand]) || [] });
});

router.get('/', requireAuth, requireFeirasView, (req, res) => {
  const { brand, ano } = req.query;
  let list = db.get('feiras').value();
  if (brand) list = list.filter((f) => f.brand === brand);
  if (ano) list = list.filter((f) => String(f.ano) === String(ano));
  res.json({ feiras: list.map(serializeFeira) });
});

// ---------- link externo (66ª rodada, "Rodada H" da Pendência 51) ----------
// Um link por marca -- só "leitura" por enquanto (ver utils/shareLinks.js).
// Mesmas 3 chaves já usadas na tela ('todos'/'debacco'/'ghelplus').
// **Precisa ficar ANTES de "GET /:id" abaixo** -- senão "/public-link"
// seria capturado por "/:id" (com id="public-link") primeiro, já que o
// Express tenta as rotas na ordem em que foram registradas (mesmo bug
// real encontrado e corrigido em routes/budget.js nesta mesma rodada).
function validFeirasShareKey(k) {
  return ['todos', 'debacco', 'ghelplus'].includes(k) ? k : 'todos';
}
router.get('/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'feiras') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  let list = db.get('feiras').value();
  if (link.scopeKey !== 'todos') list = list.filter((f) => f.brand === link.scopeKey);
  res.json({ scope: link.scopeKey, feiras: list.map(serializeFeira) });
});
router.get('/public-link', requireAuth, requireFeirasEdit, (req, res) => {
  const key = validFeirasShareKey(req.query.key);
  const link = shareLinks.getLink('feiras', key);
  res.json({ publicToken: link ? link.token : null });
});
router.post('/public-link/generate', requireAuth, requireFeirasEdit, (req, res) => {
  const key = validFeirasShareKey((req.body || {}).key);
  const token = shareLinks.generateLink('feiras', key, req);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'feiras:' + key, entityLabel: 'Feiras · ' + key, action: 'generate_public_link' });
  res.json({ publicToken: token });
});
router.delete('/public-link', requireAuth, requireFeirasEdit, (req, res) => {
  const key = validFeirasShareKey(req.query.key);
  shareLinks.revokeLink('feiras', key);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'feiras:' + key, entityLabel: 'Feiras · ' + key, action: 'revoke_public_link' });
  res.json({ ok: true });
});

router.get('/:id', requireAuth, requireFeirasView, (req, res) => {
  const feira = db.get('feiras').find({ id: req.params.id }).value();
  if (!feira) return res.status(404).json({ error: 'Feira não encontrada.' });
  res.json({ feira: serializeFeira(feira) });
});

router.post('/', requireAuth, requireFeirasEdit, (req, res) => {
  const { brand, nome, ano, fluxo, informacoes, dataInicio, dataFim } = req.body || {};
  const nomeTrim = str(nome);
  if (!nomeTrim) return res.status(400).json({ error: 'Informe o nome da feira.' });
  const anoNum = parseInt(ano, 10);
  if (!anoNum) return res.status(400).json({ error: 'Informe o ano da feira.' });
  const brandValid = validBrand(brand);
  const now = new Date().toISOString();
  // 160ª rodada (pedido da Raquel: nova Agenda com calendário mensal) --
  // dataInicio/dataFim são opcionais (uma feira sem data exata ainda
  // definida continua existindo normalmente, só não aparece na Agenda até
  // alguém preencher). dataFim vazia com dataInicio preenchida = feira de
  // 1 dia só (a Agenda trata esse caso igual: mesma data nos dois).
  const feira = {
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
  db.get('feiras').push(feira).write();
  logAudit({ user: req.user, entityType: 'feira', entityId: feira.id, entityLabel: `${feira.nome} ${feira.ano}`, action: 'create', details: `Feira criada: "${feira.nome} ${feira.ano}" (${feira.fluxo})` });
  // 41ª rodada: se a feira ainda não existir como Ação ("Nova Feira") no
  // dashboard de Ações Sazonais, cria lá também — dedup por
  // (sourcePlataformaId, sourcePlataformaKind) do lado de lá (ver
  // routes/integrations.js de lá). Best-effort (nunca falha a criação da
  // feira aqui se o outro serviço não responder).
  notifyAcoesSazonaisFeira(feira);
  res.json({ feira: serializeFeira(feira) });
});

router.put('/:id', requireAuth, requireFeirasEdit, (req, res) => {
  const existing = db.get('feiras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Feira não encontrada.' });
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
  db.get('feiras').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'feira', entityId: existing.id, entityLabel: `${updates.nome || existing.nome} ${updates.ano || existing.ano}`, action: 'update', details: 'Feira atualizada' });
  const updatedFeira = db.get('feiras').find({ id: req.params.id }).value();
  // Editar a feira (nome/ano/marca) também precisa atualizar a Ação
  // espelhada em Ações Sazonais -- mesmo "sync-feira" best-effort já usado
  // na criação (ver POST / acima); sem isso a Ação ficava com nome/ano
  // antigos no outro dashboard (corrigido nesta rodada).
  notifyAcoesSazonaisFeira(updatedFeira);
  res.json({ feira: serializeFeira(updatedFeira) });
});

router.delete('/:id', requireAuth, requireFeirasEdit, (req, res) => {
  const existing = db.get('feiras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Feira não encontrada.' });
  (existing.itens || []).forEach((it) => removeBudgetEntriesForItem(it));
  db.get('feiras').remove({ id: req.params.id }).write();
  const feiraUploadDir = path.join(feirasUploadsRoot, existing.id);
  if (fs.existsSync(feiraUploadDir)) fs.rmSync(feiraUploadDir, { recursive: true, force: true });
  logAudit({ user: req.user, entityType: 'feira', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'delete', details: `Feira excluída: "${existing.nome} ${existing.ano}"` });
  // Excluir a feira também precisa avisar Ações Sazonais -- não existe um
  // evento de exclusão separado em utils/acoesSazonaisSync.js, então
  // reaproveita o mesmo "sync-feira" marcando `deleted: true` no payload,
  // pra o outro dashboard saber que a feira de origem sumiu (best-effort,
  // mesmo padrão "nunca trava a resposta" de sempre; corrigido nesta
  // rodada -- antes a Ação ficava apontando pra uma feira inexistente).
  notifyAcoesSazonais('sync-feira', { sourceId: existing.id, deleted: true });
  res.json({ ok: true });
});

// ---------- Arquivos e links da feira ----------
router.post('/:id/files', requireAuth, requireFeirasEdit, uploadFeiraArquivo.single('file'), (req, res) => {
  const existing = db.get('feiras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Feira não encontrada.' });
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo.' });
  const fileMeta = {
    id: nanoid(),
    name: req.file.originalname,
    url: `/uploads/feiras/${req.params.id}/${req.file.filename}`,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  const arquivos = [...(existing.arquivos || []), fileMeta];
  db.get('feiras').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'feira', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'file_upload', details: `Arquivo enviado: ${fileMeta.name}` });
  res.json({ feira: serializeFeira(db.get('feiras').find({ id: req.params.id }).value()) });
});

router.delete('/:id/files/:fileId', requireAuth, requireFeirasEdit, (req, res) => {
  const existing = db.get('feiras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Feira não encontrada.' });
  const target = (existing.arquivos || []).find((f) => f.id === req.params.fileId);
  const arquivos = (existing.arquivos || []).filter((f) => f.id !== req.params.fileId);
  db.get('feiras').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  if (target) {
    const filePath = path.join(feirasUploadsRoot, req.params.id, path.basename(target.url));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    logAudit({ user: req.user, entityType: 'feira', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'file_delete', details: `Arquivo removido: ${target.name}` });
  }
  res.json({ feira: serializeFeira(db.get('feiras').find({ id: req.params.id }).value()) });
});

router.post('/:id/links', requireAuth, requireFeirasEdit, (req, res) => {
  const existing = db.get('feiras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Feira não encontrada.' });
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
  db.get('feiras').find({ id: req.params.id }).assign({ links, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'feira', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'link_add', details: `Link adicionado: ${url}` });
  res.json({ feira: serializeFeira(db.get('feiras').find({ id: req.params.id }).value()) });
});

router.delete('/:id/links/:linkId', requireAuth, requireFeirasEdit, (req, res) => {
  const existing = db.get('feiras').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Feira não encontrada.' });
  const target = (existing.links || []).find((l) => l.id === req.params.linkId);
  const links = (existing.links || []).filter((l) => l.id !== req.params.linkId);
  db.get('feiras').find({ id: req.params.id }).assign({ links, updatedAt: new Date().toISOString() }).write();
  if (target) {
    logAudit({ user: req.user, entityType: 'feira', entityId: existing.id, entityLabel: `${existing.nome} ${existing.ano}`, action: 'link_delete', details: `Link removido: ${target.url}` });
  }
  res.json({ feira: serializeFeira(db.get('feiras').find({ id: req.params.id }).value()) });
});

// ---------- Itens da feira ----------
router.post('/:id/itens', requireAuth, requireFeirasEdit, (req, res) => {
  const feira = db.get('feiras').find({ id: req.params.id }).value();
  if (!feira) return res.status(404).json({ error: 'Feira não encontrada.' });
  const nome = str((req.body || {}).nome);
  if (!nome) return res.status(400).json({ error: 'Informe o nome do item.' });
  const item = sanitizeItem(req.body, null);
  syncItemToBudget(feira, item, req);
  const itens = [...(feira.itens || []), item];
  db.get('feiras').find({ id: req.params.id }).assign({ itens, updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id }).write();
  logAudit({ user: req.user, entityType: 'feiraItem', entityId: item.id, entityLabel: item.nome, action: 'create', details: `Item lançado em "${feira.nome} ${feira.ano}": "${item.nome}" — criado também no Budget.` });
  const feiraAtualizada = db.get('feiras').find({ id: req.params.id }).value();
  notifyAcoesSazonaisFeira(feiraAtualizada); // 176ª rodada: item novo também precisa aparecer do outro lado
  res.json({ feira: serializeFeira(feiraAtualizada) });
});

router.put('/:id/itens/:itemId', requireAuth, requireFeirasEdit, (req, res) => {
  const feira = db.get('feiras').find({ id: req.params.id }).value();
  if (!feira) return res.status(404).json({ error: 'Feira não encontrada.' });
  const existingItem = (feira.itens || []).find((it) => it.id === req.params.itemId);
  if (!existingItem) return res.status(404).json({ error: 'Item não encontrado.' });
  const item = sanitizeItem(req.body, existingItem);
  // Item importado do histórico continua marcado como "import" (não passa a
  // duplicar em budgetEntries só por ter sido editado) — mesmo que
  // budgetEntryIds esteja vazio: TODO item importado nasce de propósito com
  // budgetEntryIds: [] (o gasto já foi lançado via importação granular
  // separada, ver utils/seedFeirasGhelplus2025_2026.js e
  // utils/seedFeirasExporevestirDebacco2025_2026.js), então nunca deve
  // gerar lançamento novo aqui — a checagem de "segurança extra" antiga
  // disparava pra todo item importado assim que editado, duplicando o
  // lançamento no Budget (corrigido nesta rodada).
  if (item.origem !== 'import') {
    syncItemToBudget(feira, item, req);
  } else {
    // Mantém os lançamentos existentes intactos; só atualiza os campos do
    // item (nome/fornecedor/valores) sem recriar o lançamento do Budget.
  }
  const itens = (feira.itens || []).map((it) => (it.id === item.id ? item : it));
  db.get('feiras').find({ id: req.params.id }).assign({ itens, updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id }).write();
  logAudit({ user: req.user, entityType: 'feiraItem', entityId: item.id, entityLabel: item.nome, action: 'update', details: `Item de "${feira.nome} ${feira.ano}" atualizado.` });
  const feiraAtualizada2 = db.get('feiras').find({ id: req.params.id }).value();
  notifyAcoesSazonaisFeira(feiraAtualizada2);
  res.json({ feira: serializeFeira(feiraAtualizada2) });
});

router.delete('/:id/itens/:itemId', requireAuth, requireFeirasEdit, (req, res) => {
  const feira = db.get('feiras').find({ id: req.params.id }).value();
  if (!feira) return res.status(404).json({ error: 'Feira não encontrada.' });
  const existingItem = (feira.itens || []).find((it) => it.id === req.params.itemId);
  if (!existingItem) return res.status(404).json({ error: 'Item não encontrado.' });
  removeBudgetEntriesForItem(existingItem);
  const itens = (feira.itens || []).filter((it) => it.id !== req.params.itemId);
  db.get('feiras').find({ id: req.params.id }).assign({ itens, updatedAt: new Date().toISOString(), updatedBy: req.user.name, updatedById: req.user.id }).write();
  logAudit({ user: req.user, entityType: 'feiraItem', entityId: existingItem.id, entityLabel: existingItem.nome, action: 'delete', details: `Item excluído de "${feira.nome} ${feira.ano}": "${existingItem.nome}"` });
  const feiraAtualizada3 = db.get('feiras').find({ id: req.params.id }).value();
  notifyAcoesSazonaisFeira(feiraAtualizada3);
  res.json({ feira: serializeFeira(feiraAtualizada3) });
});

// 162ª rodada: expõe essas duas funções (já usadas/testadas pela sincronia
// normal Feira -> Budget acima) pra uma migração de correção poder
// reaproveitá-las exatamente como estão, em vez de duplicar a lógica de
// criação/remoção de lançamento (ver utils/linkExpoRevestir2027FeiraItemsToBudget162.js).
// Mesmo padrão já usado por routes/budget.js (router.FLUXOS_BY_BRAND = ...).
router.createBudgetEntriesForItem = createBudgetEntriesForItem;
router.removeBudgetEntriesForItem = removeBudgetEntriesForItem;
// 176ª rodada: idem, pra utils/backfillFeirasEventosAcoesSazonais176.js
// poder reaproveitar o mesmo payload/lógica de sincronia com Ações
// Sazonais usado nas rotas normais, sem duplicar.
router.notifyAcoesSazonaisFeira = notifyAcoesSazonaisFeira;

module.exports = router;
