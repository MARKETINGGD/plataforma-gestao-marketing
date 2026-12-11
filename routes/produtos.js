const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const shareLinks = require('../utils/shareLinks');
const { makeCatalogFileRouter } = require('../utils/catalogFileStore');

const router = express.Router();

// Produtos (33ª rodada, pedido da Raquel: "no botão produtos deve ter um sub
// menu com: análise de concorrência, lançamentos de produtos"). Duas listas
// independentes, cada uma dividida por marca (De Bacco / GhelPlus), mesmo
// padrão de acesso já usado em Brindes/Expositores: qualquer pessoa logada
// pode VER, só quem tem permissão "produtos" = editor/admin (ou é admin da
// plataforma) pode criar/editar/excluir — permissão configurada na tela de
// Usuários (a chave 'produtos' já existia em PERMISSION_KEYS antes desta
// rodada, só não tinha nenhuma tela usando ela ainda).
//
// 39ª rodada, pedido da Raquel: as duas telas ganharam campos novos.
//
// Análise de Concorrência agora compara lado a lado o produto do
// concorrente COM o produto equivalente da nossa marca: além dos campos
// que já existiam do lado do concorrente (concorrente, produto, preço,
// observações, link), ganhou "diferenciais"; e ganhou um segundo grupo de
// campos inteiro, espelhado, pro nosso produto equivalente (produto,
// preço, diferenciais, observações, link) — prefixo `nosso*`/`nossa*` pra
// diferenciar dos campos do concorrente sem precisar de objeto aninhado.
//
// 42ª rodada, pedido da Raquel: "deve ter tbm a opção de colocar varias
// marcas na analise, e não apenas 1 versus a outra" — o lado do
// concorrente virou uma LISTA (`concorrentes[]`, 1 ou mais), cada um com
// os mesmos campos de antes (nome, produto, preço, diferenciais,
// observações, link). Os campos soltos antigos (concorrente/produto/
// preco/diferenciais/observacoes/link) continuam sendo gravados também,
// sempre espelhando o 1º concorrente da lista, só por compatibilidade com
// qualquer coisa antiga que ainda leia esses campos direto — ver
// utils/migrateConcorrenciaMultiMarca.js pra quem já existia antes disso.
//
// Lançamentos de Produtos ganhou "produto" (categoria/tipo, junto do nome
// específico que já existia), "código", "diferenciais" e "arquivos"
// (upload, mesmo padrão de Demandas: um arquivo por vez, guardado em
// `data/uploads/lancamentos/:id/`). O status trocou de
// planejado/em_andamento/lançado pra um fluxo mais realista de lançamento
// de produto físico: certificação → compra → fiscal → liberado (pedido
// explícito da Raquel). Lançamento cadastrado ANTES desta rodada, com um
// status do conjunto antigo, mantém esse valor salvo (não é migrado
// automaticamente) — só não vai bater com nenhuma das 4 opções novas do
// formulário até alguém abrir e salvar de novo escolhendo um status atual.

const BRANDS = ['debacco', 'ghelplus'];
const BRAND_LABEL_PT = { debacco: 'De Bacco', ghelplus: 'GhelPlus' };
// 78ª rodada, pedido explícito da Raquel: "adicione também o status -
// Lançado. E adicione depois de certificação - Engenharia" -- fluxo passa
// de 4 pra 6 etapas: Certificação → Engenharia → Compra → Fiscal →
// Liberado → Lançado (a etapa final, de verdade, separada de "Liberado").
// 158ª rodada, pedido da Raquel: "coloque o que esta no print, isso é o
// status do lançamento. e antes do status certificação, coloque
// Elaboração de Embalagem e Manual" -- fluxo novo, substitui o de cima
// por completo. Mesmo cuidado de sempre (78ª rodada acima, comentário
// de LANCAMENTO_STATUS_LABEL em app.js): lançamento já cadastrado com um
// status do conjunto ANTERIOR (certificacao/engenharia/compra/fiscal/
// liberado/lancado) NÃO é migrado automaticamente -- continua com o
// valor salvo até alguém abrir e salvar de novo escolhendo um status
// atual, exatamente como já acontecia nas trocas de status anteriores.
const LANCAMENTO_STATUSES = [
  'elaboracao_embalagem_manual',
  'imp_certificacao',
  'imp_compra_importados',
  'prod_compra_produzidos',
  'marketing',
  'comercial',
  'projeto_reprovado',
  'projeto_em_stand_by',
  'projeto_finalizado'
];
// Link externo AGREGADO da aba "todas as marcas" de Lançamentos (158ª
// rodada, pedido da Raquel: "deve ter a opção de compartilhar a aba de
// todas as marcas por um link externo") -- só 1 link fixo (sem seletor
// de marca, ela só pediu "todas as marcas"), mesmo mecanismo genérico
// de sempre (utils/shareLinks.js), `scopeKey` fixo 'geral' igual ao já
// usado em Ausências (108ª rodada).
// Chaves válidas do link externo AGREGADO de Concorrência (68ª rodada,
// pedido da Raquel: "compartilhar... ou todas as análises") -- mesmo
// padrão "todos/debacco/ghelplus" já usado em Feiras/Influencers.
const CONCORRENCIA_SHARE_KEYS = ['todos', 'debacco', 'ghelplus'];

function canEdit(req) {
  const user = db.get('users').find({ id: req.user.id }).value();
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  const access = (user.permissions || {}).produtos || 'none';
  return access === 'editor' || access === 'admin';
}
function requireProdutosEdit(req, res, next) {
  if (!canEdit(req)) return res.status(403).json({ error: 'Você não tem permissão para editar Produtos.' });
  next();
}
function validBrand(b) {
  return BRANDS.includes(b) ? b : BRANDS[0];
}
function str(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}
function priceOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  // Correção (auditoria): faltava validar Number.isFinite (mesmo padrão já
  // certo de `numOrNullBrinde`, em routes/brindes.js) -- um preço não
  // numérico (ex. "R$ 25") virava NaN silencioso, em vez de null.
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
// 42ª rodada: normaliza a lista de concorrentes de uma análise — aceita
// qualquer array vindo do front, sanitiza cada linha com os mesmos
// helpers de sempre (str/priceOrNull) e descarta linha sem nome de
// concorrente (linha "em branco" que sobrou no formulário, por ex.).
function sanitizeConcorrentes(arr, existingList) {
  if (!Array.isArray(arr)) return [];
  // 127ª rodada, pedido explícito da Raquel: "tudo que esta cadastrado
  // deve permanecer, não podemos perder nenhuma informação" -- a foto
  // de cada concorrente NUNCA vem deste PUT/POST de texto (só é alterada
  // pelas rotas dedicadas de upload/remoção, mais abaixo); preserva pelo
  // id quem já tinha foto, pra uma edição de texto nunca apagar a foto
  // sem querer.
  const existingById = new Map((existingList || []).map((c) => [c.id, c]));
  return arr
    .map((c) => {
      const id = (c && str(c.id)) || nanoid();
      const existing = existingById.get(id);
      return {
        id,
        nome: str(c && c.nome),
        produto: str(c && c.produto),
        preco: priceOrNull(c && c.preco),
        diferenciais: str(c && c.diferenciais),
        observacoes: str(c && c.observacoes),
        // 78ª rodada, pedido explícito da Raquel: "link de pagina de venda,
        // deve ter em todas as marcas concorrentes, menos na nossa. Link de
        // referencia, deve ter em todas as marcas, inclusive na nossa" --
        // antes só existia 1 campo `link` genérico por concorrente. Agora
        // são 2 campos -- `link` continua gravado, igual à `linkReferencia`,
        // só por compatibilidade com quem ainda lê esse campo direto (ex.:
        // exportação em Excel, análise criada antes desta rodada).
        linkReferencia: str(c && (c.linkReferencia !== undefined ? c.linkReferencia : c.link)) || null,
        linkPaginaVenda: str(c && c.linkPaginaVenda) || null,
        link: str(c && (c.linkReferencia !== undefined ? c.linkReferencia : c.link)) || null,
        foto: existing ? (existing.foto || null) : null
      };
    })
    .filter((c) => c.nome);
}

// 134ª rodada — bug real reportado pela Raquel: "tem dados que foram
// cadastrados e estão sumindo" em Análise de Concorrência. Causa
// confirmada: o formulário de edição manda a lista `concorrentes[]`
// INTEIRA que ele tinha na tela no momento em que foi aberto -- se a
// Raquel (ou outra pessoa da equipe) tiver esse formulário aberto
// enquanto ALGUÉM adiciona um concorrente novo na MESMA análise (noutra
// aba, noutro computador, ou só porque a tela ficou aberta tempo demais),
// salvar o formulário antigo SUBSTITUÍA a lista inteira pela versão
// desatualizada que ele tinha na tela, apagando silenciosamente o
// concorrente que a outra pessoa tinha acabado de cadastrar.
//
// Corrigido com uma junção (merge) por `id`, nunca mais uma substituição
// cega da lista inteira: qualquer concorrente que já existia no banco e
// não foi explicitamente removido (ver `removedConcorrenteIds` abaixo)
// SOBREVIVE, mesmo que o formulário que está salvando não soubesse que
// ele existia. Remover um concorrente de verdade continua funcionando --
// só que agora precisa vir marcado explicitamente em
// `removedConcorrenteIds` (o botão "Remover" do formulário, do lado do
// front, passou a registrar isso), nunca só por "não aparecer na lista
// enviada".
function mergeConcorrentes(submittedArr, existingList, removedIds) {
  const existing = Array.isArray(existingList) ? existingList : [];
  const removed = new Set((Array.isArray(removedIds) ? removedIds : []).map((v) => str(v)).filter(Boolean));
  const sanitizedSubmitted = sanitizeConcorrentes(submittedArr, existing);
  const submittedIds = new Set(sanitizedSubmitted.map((c) => c.id));
  // Concorrente que já existia, não veio na lista enviada por este
  // salvamento E não foi marcado pra remoção -- preserva como estava,
  // sem precisar que o formulário desatualizado soubesse dele.
  const preservedFromExisting = existing.filter((c) => !submittedIds.has(c.id) && !removed.has(c.id));
  return sanitizedSubmitted.concat(preservedFromExisting);
}

// ---------- Análise de concorrência ----------
router.get('/concorrencia', requireAuth, (req, res) => {
  res.json({ items: db.get('concorrencia').value() });
});

// ---------- link externo (68ª rodada, pedido da Raquel: "deve ter a
// opção de compartilhar cada análise em link externo, ou todas as
// análises") -- 2 tipos de link, os dois só LEITURA:
// (a) agregado, 1 por "escopo" (todos/debacco/ghelplus, mesmo padrão de
//     Feiras/Influencers) -- mostra a lista inteira filtrada;
// (b) por análise -- mostra só 1 card. Ficam ANTES de PUT/DELETE
// /concorrencia/:id (mesmo cuidado da 66ª rodada -- rota literal
// registrada depois de "/:id" seria capturada por ela).
router.get('/concorrencia/public-link', requireAuth, requireProdutosEdit, (req, res) => {
  const { scope } = req.query;
  const link = shareLinks.getLink('concorrencia', scope);
  res.json({ publicToken: link ? link.token : null });
});
router.post('/concorrencia/public-link/generate', requireAuth, requireProdutosEdit, (req, res) => {
  const { scope } = req.body || {};
  if (!CONCORRENCIA_SHARE_KEYS.includes(scope)) return res.status(400).json({ error: 'Escolha o escopo do link (todas as marcas, De Bacco ou GhelPlus).' });
  const token = shareLinks.generateLink('concorrencia', scope, req);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'concorrencia:' + scope, entityLabel: 'Análise de Concorrência · ' + scope, action: 'generate_public_link' });
  res.json({ publicToken: token });
});
router.delete('/concorrencia/public-link', requireAuth, requireProdutosEdit, (req, res) => {
  const { scope } = req.query;
  shareLinks.revokeLink('concorrencia', scope);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'concorrencia:' + scope, entityLabel: 'Análise de Concorrência · ' + scope, action: 'revoke_public_link' });
  res.json({ ok: true });
});
router.get('/concorrencia/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'concorrencia') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const items = db.get('concorrencia').value().filter((it) => link.scopeKey === 'todos' || it.brand === link.scopeKey);
  res.json({ scope: link.scopeKey, items });
});

// Link por análise única -- caminho próprio ("concorrencia-item"), nunca
// colide com "/concorrencia/:id" (tem 1 segmento a mais), então não
// precisa se preocupar com a ordem das rotas pra este par.
router.get('/concorrencia/:id/public-link', requireAuth, requireProdutosEdit, (req, res) => {
  const link = shareLinks.getLink('concorrenciaItem', req.params.id);
  res.json({ publicToken: link ? link.token : null });
});
router.post('/concorrencia/:id/public-link/generate', requireAuth, requireProdutosEdit, (req, res) => {
  const item = db.get('concorrencia').find({ id: req.params.id }).value();
  if (!item) return res.status(404).json({ error: 'Análise não encontrada.' });
  const token = shareLinks.generateLink('concorrenciaItem', req.params.id, req);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'concorrenciaItem:' + req.params.id, entityLabel: 'Análise · ' + (item.titulo || item.id), action: 'generate_public_link' });
  res.json({ publicToken: token });
});
router.delete('/concorrencia/:id/public-link', requireAuth, requireProdutosEdit, (req, res) => {
  shareLinks.revokeLink('concorrenciaItem', req.params.id);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'concorrenciaItem:' + req.params.id, entityLabel: 'Análise de concorrência', action: 'revoke_public_link' });
  res.json({ ok: true });
});
router.get('/concorrencia-item/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'concorrenciaItem') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const item = db.get('concorrencia').find({ id: link.scopeKey }).value();
  if (!item) return res.status(404).json({ error: 'Essa análise foi excluída.' });
  res.json({ item });
});

router.post('/concorrencia', requireAuth, requireProdutosEdit, (req, res) => {
  const {
    brand, titulo, data, concorrentes,
    // campos soltos (compat com formulário antigo, de antes da 42ª rodada)
    concorrente, produto, preco, diferenciais, link, observacoes,
    nossoProduto, nossoPreco, nossoDiferenciais, nossoLink, nossasObservacoes,
    // 68ª rodada: "página de venda" tinha nascido aqui, no nosso lado.
    // 78ª rodada, pedido explícito da Raquel, reverte isso: "link de
    // pagina de venda... menos na nossa" -- passou a ser um campo só dos
    // CONCORRENTES (ver linkPaginaVenda em sanitizeConcorrentes acima), o
    // nosso lado fica só com "Link de referência" (nossoLink). O campo
    // ainda é aceito aqui por compatibilidade com análise antiga que já
    // tinha isso preenchido, mas a tela não mostra/edita mais esse campo
    // do nosso lado.
    nossoLinkVenda
  } = req.body || {};
  const tituloTrim = str(titulo);
  if (!tituloTrim) return res.status(400).json({ error: 'Informe o título da análise.' });
  if (!data) return res.status(400).json({ error: 'Informe a data da análise.' });
  let concorrentesList = sanitizeConcorrentes(concorrentes);
  if (concorrentesList.length === 0 && str(concorrente)) {
    concorrentesList = sanitizeConcorrentes([{ nome: concorrente, produto, preco, diferenciais, observacoes, link }]);
  }
  if (concorrentesList.length === 0) return res.status(400).json({ error: 'Informe ao menos um concorrente.' });
  const item = {
    id: nanoid(),
    brand: validBrand(brand),
    // ---- identificação da análise (41ª rodada) ----
    titulo: tituloTrim,
    data: data || null,
    // ---- lado do(s) concorrente(s) (42ª rodada: vira lista) ----
    concorrentes: concorrentesList,
    // campos soltos mantidos em sincronia com o 1º concorrente, só por
    // compatibilidade com o que ainda lê esses campos direto.
    concorrente: concorrentesList[0].nome,
    produto: concorrentesList[0].produto,
    preco: concorrentesList[0].preco,
    diferenciais: concorrentesList[0].diferenciais,
    observacoes: concorrentesList[0].observacoes,
    link: concorrentesList[0].link,
    // ---- lado "nossa marca" (39ª rodada) — mesmos campos, espelhados ----
    nossoProduto: str(nossoProduto),
    nossoPreco: priceOrNull(nossoPreco),
    nossoDiferenciais: str(nossoDiferenciais),
    nossasObservacoes: str(nossasObservacoes),
    nossoLink: str(nossoLink) || null,
    nossoLinkVenda: str(nossoLinkVenda) || null,
    // 127ª rodada: foto do nosso produto (Ghel/De Bacco) -- só é
    // preenchida depois, pela rota dedicada de upload (POST
    // /concorrencia/:id/foto), nunca por este POST de texto.
    nossaFoto: null,
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    updatedAt: new Date().toISOString()
  };
  db.get('concorrencia').push(item).write();
  logAudit({ user: req.user, entityType: 'concorrencia', entityId: item.id, entityLabel: item.titulo, action: 'create', details: `Análise de concorrência criada: "${item.titulo}" (${concorrentesList.length} concorrente(s))` });
  res.json({ item });
});

router.put('/concorrencia/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('concorrencia').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Registro não encontrado.' });
  const {
    brand, titulo, data, concorrentes, removedConcorrenteIds,
    concorrente, produto, preco, diferenciais, link, observacoes,
    nossoProduto, nossoPreco, nossoDiferenciais, nossoLink, nossasObservacoes, nossoLinkVenda
  } = req.body || {};
  const updates = { updatedAt: new Date().toISOString() };
  if (brand !== undefined) updates.brand = validBrand(brand);
  if (titulo !== undefined) updates.titulo = str(titulo);
  if (data !== undefined) updates.data = data || null;
  if (concorrentes !== undefined) {
    // 134ª rodada: junção por id (preserva concorrente cadastrado por
    // outra edição concorrente), não mais substituição cega da lista.
    const list = mergeConcorrentes(concorrentes, existing.concorrentes, removedConcorrenteIds);
    if (list.length === 0) return res.status(400).json({ error: 'Informe ao menos um concorrente.' });
    updates.concorrentes = list;
    updates.concorrente = list[0].nome;
    updates.produto = list[0].produto;
    updates.preco = list[0].preco;
    updates.diferenciais = list[0].diferenciais;
    updates.observacoes = list[0].observacoes;
    updates.link = list[0].link;
  } else if (concorrente !== undefined) {
    // compat: PUT antigo mandando só os campos soltos de 1 concorrente
    const list = sanitizeConcorrentes([{ nome: concorrente, produto, preco, diferenciais, observacoes, link }], existing.concorrentes);
    if (list.length) {
      updates.concorrentes = list;
      updates.concorrente = list[0].nome;
      updates.produto = list[0].produto;
      updates.preco = list[0].preco;
      updates.diferenciais = list[0].diferenciais;
      updates.observacoes = list[0].observacoes;
      updates.link = list[0].link;
    }
  }
  if (nossoProduto !== undefined) updates.nossoProduto = str(nossoProduto);
  if (nossoPreco !== undefined) updates.nossoPreco = priceOrNull(nossoPreco);
  if (nossoDiferenciais !== undefined) updates.nossoDiferenciais = str(nossoDiferenciais);
  if (nossoLink !== undefined) updates.nossoLink = str(nossoLink) || null;
  if (nossoLinkVenda !== undefined) updates.nossoLinkVenda = str(nossoLinkVenda) || null;
  if (nossasObservacoes !== undefined) updates.nossasObservacoes = str(nossasObservacoes);
  db.get('concorrencia').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'concorrencia', entityId: existing.id, entityLabel: updates.titulo || existing.titulo, action: 'update', details: 'Análise de concorrência atualizada' });
  res.json({ item: db.get('concorrencia').find({ id: req.params.id }).value() });
});

router.delete('/concorrencia/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const target = db.get('concorrencia').find({ id: req.params.id }).value();
  db.get('concorrencia').remove({ id: req.params.id }).write();
  if (target) {
    // 127ª rodada: limpa também as fotos (nossa + concorrentes) desta
    // análise -- mesmo padrão já usado em Comunicados (routes acima).
    const dir = path.join(__dirname, '..', 'data', 'uploads', 'concorrencia', req.params.id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    logAudit({ user: req.user, entityType: 'concorrencia', entityId: target.id, entityLabel: target.titulo || target.concorrente, action: 'delete', details: `Análise de concorrência excluída: "${target.titulo || target.concorrente}"` });
  }
  res.json({ ok: true });
});

// ---------- Análise de concorrência → fotos (127ª rodada) ----------
// Pedido explícito da Raquel: "adicione a opção de colocar uma foto do
// produto que esta sendo citado, e dos concorrentes tbm, a foto do
// produto nosso (Ghel, De Bacco), deve aparecer no canto esquerdo ao
// lado do comparativo." -- 2 fotos possíveis por análise: a nossa
// (1 por análise, campo `nossaFoto`) e a de cada concorrente da lista
// (1 por item de `concorrentes[]`, campo `foto`). Mesmo padrão de
// upload de foto já usado em Usuários (avatar, 20ª rodada) e Chat (foto
// de grupo, 42ª rodada): upload novo substitui o anterior (apaga o
// arquivo físico antigo), lista fechada de formatos de imagem (sem
// SVG, pelo mesmo motivo de risco de XSS armazenado da auditoria de
// 27/10/2026 em routes/auth.js).
const concorrenciaFotosRoot = path.join(__dirname, '..', 'data', 'uploads', 'concorrencia');
function idSeguroConcorrencia(v) {
  return typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v);
}
function fotoConcorrenciaFileFilter(req, file, cb) {
  const tiposPermitidos = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  if (!tiposPermitidos.includes(file.mimetype)) {
    const err = new Error('Envie uma imagem (JPG, PNG, GIF ou WEBP).');
    err.isUploadValidationError = true;
    return cb(err);
  }
  cb(null, true);
}

// ---- nossa foto (1 por análise) ----
const nossaFotoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!idSeguroConcorrencia(req.params.id)) {
      const err = new Error('Identificador inválido.');
      err.isUploadValidationError = true;
      return cb(err);
    }
    const dir = path.join(concorrenciaFotosRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, 'nossa-' + Date.now() + '-' + safe);
  }
});
const uploadNossaFoto = multer({ storage: nossaFotoStorage, limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: fotoConcorrenciaFileFilter });

router.post('/concorrencia/:id/foto', requireAuth, requireProdutosEdit, uploadNossaFoto.single('foto'), (req, res) => {
  const existing = db.get('concorrencia').find({ id: req.params.id }).value();
  if (!existing) {
    if (req.file && req.file.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(404).json({ error: 'Registro não encontrado.' });
  }
  if (!req.file) return res.status(400).json({ error: 'Selecione uma imagem.' });
  if (existing.nossaFoto) {
    const oldPath = path.join(concorrenciaFotosRoot, req.params.id, path.basename(existing.nossaFoto));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  const nossaFoto = `/uploads/concorrencia/${req.params.id}/${req.file.filename}`;
  db.get('concorrencia').find({ id: req.params.id }).assign({ nossaFoto, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'concorrencia', entityId: existing.id, entityLabel: existing.titulo, action: 'update', details: 'Foto do nosso produto atualizada' });
  res.json({ item: db.get('concorrencia').find({ id: req.params.id }).value() });
});

router.delete('/concorrencia/:id/foto', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('concorrencia').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Registro não encontrado.' });
  if (existing.nossaFoto) {
    const oldPath = path.join(concorrenciaFotosRoot, req.params.id, path.basename(existing.nossaFoto));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  db.get('concorrencia').find({ id: req.params.id }).assign({ nossaFoto: null, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'concorrencia', entityId: existing.id, entityLabel: existing.titulo, action: 'update', details: 'Foto do nosso produto removida' });
  res.json({ item: db.get('concorrencia').find({ id: req.params.id }).value() });
});

// ---- foto de cada concorrente ----
const concorrenteFotoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!idSeguroConcorrencia(req.params.id) || !idSeguroConcorrencia(req.params.concorrenteId)) {
      const err = new Error('Identificador inválido.');
      err.isUploadValidationError = true;
      return cb(err);
    }
    const dir = path.join(concorrenciaFotosRoot, req.params.id, 'concorrentes', req.params.concorrenteId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
const uploadConcorrenteFoto = multer({ storage: concorrenteFotoStorage, limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: fotoConcorrenciaFileFilter });

router.post('/concorrencia/:id/concorrentes/:concorrenteId/foto', requireAuth, requireProdutosEdit, uploadConcorrenteFoto.single('foto'), (req, res) => {
  const existing = db.get('concorrencia').find({ id: req.params.id }).value();
  if (!existing) {
    if (req.file && req.file.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(404).json({ error: 'Registro não encontrado.' });
  }
  const concorrentes = existing.concorrentes || [];
  const idx = concorrentes.findIndex((c) => c.id === req.params.concorrenteId);
  if (idx === -1) {
    if (req.file && req.file.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(404).json({ error: 'Concorrente não encontrado nesta análise.' });
  }
  if (!req.file) return res.status(400).json({ error: 'Selecione uma imagem.' });
  if (concorrentes[idx].foto) {
    const oldPath = path.join(concorrenciaFotosRoot, req.params.id, 'concorrentes', req.params.concorrenteId, path.basename(concorrentes[idx].foto));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  const novaLista = concorrentes.slice();
  novaLista[idx] = Object.assign({}, novaLista[idx], { foto: `/uploads/concorrencia/${req.params.id}/concorrentes/${req.params.concorrenteId}/${req.file.filename}` });
  db.get('concorrencia').find({ id: req.params.id }).assign({ concorrentes: novaLista, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'concorrencia', entityId: existing.id, entityLabel: existing.titulo, action: 'update', details: `Foto do concorrente "${novaLista[idx].nome}" atualizada` });
  res.json({ item: db.get('concorrencia').find({ id: req.params.id }).value() });
});

router.delete('/concorrencia/:id/concorrentes/:concorrenteId/foto', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('concorrencia').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Registro não encontrado.' });
  const concorrentes = existing.concorrentes || [];
  const idx = concorrentes.findIndex((c) => c.id === req.params.concorrenteId);
  if (idx === -1) return res.status(404).json({ error: 'Concorrente não encontrado nesta análise.' });
  if (concorrentes[idx].foto) {
    const oldPath = path.join(concorrenciaFotosRoot, req.params.id, 'concorrentes', req.params.concorrenteId, path.basename(concorrentes[idx].foto));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  const novaLista = concorrentes.slice();
  novaLista[idx] = Object.assign({}, novaLista[idx], { foto: null });
  db.get('concorrencia').find({ id: req.params.id }).assign({ concorrentes: novaLista, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'concorrencia', entityId: existing.id, entityLabel: existing.titulo, action: 'update', details: `Foto do concorrente "${novaLista[idx].nome}" removida` });
  res.json({ item: db.get('concorrencia').find({ id: req.params.id }).value() });
});

// ---------- Checklist de Processos do Lançamento (96ª rodada) ----------
// Modelo editável (setor responsável + atividade) -- a Raquel ainda vai
// mandar um fluxograma com os setores de verdade ("ainda n tenho os
// setores"), por enquanto a tela deixa criar/editar/excluir os itens
// livremente, igual o Gerenciar Etiquetas de Demandas. `ordem` é só a
// posição de criação (número crescente), pra manter a lista sempre na
// mesma ordem que foi montada.
function nextChecklistTemplateOrdem() {
  const items = db.get('produtosChecklistTemplate').value();
  return items.length ? Math.max(...items.map((it) => it.ordem || 0)) + 1 : 1;
}

router.get('/checklist-template', requireAuth, (req, res) => {
  const items = db.get('produtosChecklistTemplate').value().slice().sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
  res.json({ items });
});

router.post('/checklist-template', requireAuth, requireProdutosEdit, (req, res) => {
  const { setor, atividade } = req.body || {};
  const atividadeTrim = str(atividade);
  if (!atividadeTrim) return res.status(400).json({ error: 'Informe a atividade do checklist.' });
  const item = {
    id: nanoid(),
    setor: str(setor),
    atividade: atividadeTrim,
    ordem: nextChecklistTemplateOrdem(),
    createdAt: new Date().toISOString(),
    createdBy: req.user.id
  };
  db.get('produtosChecklistTemplate').push(item).write();
  logAudit({ user: req.user, entityType: 'produtosChecklistTemplate', entityId: item.id, entityLabel: item.atividade, action: 'create', details: `Item de checklist de processos criado: "${item.atividade}" (setor: ${item.setor || '—'})` });
  res.json({ item });
});

router.put('/checklist-template/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('produtosChecklistTemplate').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Item do checklist não encontrado.' });
  const { setor, atividade } = req.body || {};
  const updates = {};
  if (setor !== undefined) updates.setor = str(setor);
  if (atividade !== undefined) updates.atividade = str(atividade);
  db.get('produtosChecklistTemplate').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'produtosChecklistTemplate', entityId: existing.id, entityLabel: updates.atividade || existing.atividade, action: 'update', details: 'Item de checklist de processos atualizado' });
  res.json({ item: db.get('produtosChecklistTemplate').find({ id: req.params.id }).value() });
});

router.delete('/checklist-template/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('produtosChecklistTemplate').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Item do checklist não encontrado.' });
  db.get('produtosChecklistTemplate').remove({ id: req.params.id }).write();
  // Importante: excluir um item do MODELO não mexe nos lançamentos que já
  // tinham ele copiado no próprio checklist (`syncChecklist` abaixo nunca
  // remove item nenhum, só adiciona os novos) -- o histórico de quem já
  // conferiu aquela etapa num produto já lançado nunca se perde.
  logAudit({ user: req.user, entityType: 'produtosChecklistTemplate', entityId: existing.id, entityLabel: existing.atividade, action: 'delete', details: `Item de checklist de processos excluído: "${existing.atividade}"` });
  res.json({ ok: true });
});

// Garante que um lançamento tenha, no próprio checklist, todos os itens
// que existem HOJE no modelo -- sem nunca mexer num item que já estava lá
// (preserva `concluido`/`concluidoBy`/`concluidoAt` de quem já conferiu).
// Chamado na leitura (mesmo padrão "on read" já usado em Brindes acima);
// só grava de volta no banco se alguma coisa realmente mudou.
function syncChecklist(item) {
  const template = db.get('produtosChecklistTemplate').value();
  const existing = Array.isArray(item.checklist) ? item.checklist : [];
  const existingIds = new Set(existing.map((c) => c.templateItemId));
  const missing = template
    .filter((t) => !existingIds.has(t.id))
    .map((t) => ({ templateItemId: t.id, setor: t.setor, atividade: t.atividade, concluido: false, concluidoBy: null, concluidoByName: '', concluidoAt: null }));
  if (missing.length === 0) return item;
  const checklist = existing.concat(missing);
  db.get('lancamentosProdutos').find({ id: item.id }).assign({ checklist }).write();
  return Object.assign({}, item, { checklist });
}

// ---------- Lançamentos de produtos ----------
router.get('/lancamentos', requireAuth, (req, res) => {
  const items = db.get('lancamentosProdutos').value().map(syncChecklist);
  res.json({ items });
});

// ---------- link externo da aba "todas as marcas" (158ª rodada) ----------
// Só leitura, mostra a lista inteira (as 2 marcas juntas, exatamente como
// a aba "todas as marcas" aparece dentro da Papoi) -- mesmo padrão já
// usado em Ausências/Feiras/Budget (utils/shareLinks.js). Fica ANTES de
// qualquer rota com "/:id" (mesmo cuidado já documentado em routes/
// feiras.js/routes/budget.js/routes/ausencias.js).
router.get('/lancamentos/public-link', requireAuth, requireProdutosEdit, (req, res) => {
  const link = shareLinks.getLink('lancamentos', 'geral');
  res.json({ publicToken: link ? link.token : null });
});
router.post('/lancamentos/public-link/generate', requireAuth, requireProdutosEdit, (req, res) => {
  const token = shareLinks.generateLink('lancamentos', 'geral', req);
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'lancamentos:geral', entityLabel: 'Lançamentos de Produtos', action: 'generate_public_link' });
  res.json({ publicToken: token });
});
router.delete('/lancamentos/public-link', requireAuth, requireProdutosEdit, (req, res) => {
  shareLinks.revokeLink('lancamentos', 'geral');
  logAudit({ user: req.user, entityType: 'shareLink', entityId: 'lancamentos:geral', entityLabel: 'Lançamentos de Produtos', action: 'revoke_public_link' });
  res.json({ ok: true });
});
router.get('/lancamentos/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'lancamentos') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const items = db.get('lancamentosProdutos').value().map(syncChecklist);
  res.json({ items });
});

router.post('/lancamentos', requireAuth, requireProdutosEdit, (req, res) => {
  const { brand, produto, nome, codigo, diferenciais, dataLancamento, status, descricao } = req.body || {};
  const nomeTrim = str(nome);
  if (!nomeTrim) return res.status(400).json({ error: 'Informe o nome do produto.' });
  // Todo lançamento novo já nasce com o checklist de processos atual
  // (modelo inteiro, tudo desmarcado) -- "cada produto lançado deve ter
  // esse check list conferido".
  const checklist = db.get('produtosChecklistTemplate').value().map((t) => ({
    templateItemId: t.id, setor: t.setor, atividade: t.atividade,
    concluido: false, concluidoBy: null, concluidoByName: '', concluidoAt: null
  }));
  const item = {
    id: nanoid(),
    brand: validBrand(brand),
    produto: str(produto),
    nome: nomeTrim,
    codigo: str(codigo),
    diferenciais: str(diferenciais),
    dataLancamento: dataLancamento || null,
    status: LANCAMENTO_STATUSES.includes(status) ? status : LANCAMENTO_STATUSES[0],
    descricao: str(descricao),
    arquivos: [],
    // 158ª rodada, pedido da Raquel: "alem de por arquivos, deve ter a
    // opção de por links" -- lista paralela a `arquivos`, cada item só
    // com url + um rótulo opcional (ver POST/DELETE .../links abaixo).
    links: [],
    checklist,
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    updatedAt: new Date().toISOString()
  };
  db.get('lancamentosProdutos').push(item).write();
  logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: item.id, entityLabel: item.nome, action: 'create', details: `Lançamento de produto criado: "${item.nome}"` });
  res.json({ item });
});

// Marca/desmarca 1 item do checklist DE UM lançamento específico --
// carimba quem conferiu e quando (só quando está marcando; desmarcar
// limpa o carimbo, já que deixou de estar conferido por aquela pessoa).
router.put('/lancamentos/:id/checklist/:itemId', requireAuth, requireProdutosEdit, (req, res) => {
  const existingRaw = db.get('lancamentosProdutos').find({ id: req.params.id }).value();
  if (!existingRaw) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  const existing = syncChecklist(existingRaw);
  const alvo = (existing.checklist || []).find((c) => c.templateItemId === req.params.itemId);
  if (!alvo) return res.status(404).json({ error: 'Item do checklist não encontrado neste lançamento.' });
  const concluido = !!(req.body || {}).concluido;
  const checklist = existing.checklist.map((c) => {
    if (c.templateItemId !== req.params.itemId) return c;
    return concluido
      ? Object.assign({}, c, { concluido: true, concluidoBy: req.user.id, concluidoByName: req.user.name, concluidoAt: new Date().toISOString() })
      : Object.assign({}, c, { concluido: false, concluidoBy: null, concluidoByName: '', concluidoAt: null });
  });
  db.get('lancamentosProdutos').find({ id: req.params.id }).assign({ checklist }).write();
  logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: existing.id, entityLabel: existing.nome, action: 'update', details: `Checklist "${alvo.atividade}" ${concluido ? 'marcado como conferido' : 'desmarcado'}` });
  res.json({ item: db.get('lancamentosProdutos').find({ id: req.params.id }).value() });
});

router.put('/lancamentos/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('lancamentosProdutos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  const { brand, produto, nome, codigo, diferenciais, dataLancamento, status, descricao } = req.body || {};
  const updates = { updatedAt: new Date().toISOString() };
  if (brand !== undefined) updates.brand = validBrand(brand);
  if (produto !== undefined) updates.produto = str(produto);
  if (nome !== undefined) updates.nome = str(nome);
  if (codigo !== undefined) updates.codigo = str(codigo);
  if (diferenciais !== undefined) updates.diferenciais = str(diferenciais);
  if (dataLancamento !== undefined) updates.dataLancamento = dataLancamento || null;
  if (status !== undefined) updates.status = LANCAMENTO_STATUSES.includes(status) ? status : existing.status;
  if (descricao !== undefined) updates.descricao = str(descricao);
  db.get('lancamentosProdutos').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: existing.id, entityLabel: updates.nome || existing.nome, action: 'update', details: 'Lançamento de produto atualizado' });
  res.json({ item: db.get('lancamentosProdutos').find({ id: req.params.id }).value() });
});

router.delete('/lancamentos/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const target = db.get('lancamentosProdutos').find({ id: req.params.id }).value();
  db.get('lancamentosProdutos').remove({ id: req.params.id }).write();
  if (target) {
    const dir = path.join(__dirname, '..', 'data', 'uploads', 'lancamentos', req.params.id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: target.id, entityLabel: target.nome, action: 'delete', details: `Lançamento de produto excluído: "${target.nome}"` });
  }
  res.json({ ok: true });
});

// ---------- Arquivos do lançamento (39ª rodada) ----------
// Mesmo padrão já usado em Demandas: um arquivo por vez, guardado em
// data/uploads/lancamentos/:id/, com metadados (nome, tamanho, quem
// enviou) na própria lista `arquivos` do lançamento.
const lancamentosUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'lancamentos');
const lancamentosStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(lancamentosUploadsRoot, req.params.id);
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
// servido depois). Anexos de lançamento/comunicado/revisão de catálogo são
// documentos/comprovantes -- aceita imagem ou PDF, rejeita o resto com um
// erro claro.
function documentoOuImagemFileFilter(req, file, cb) {
  const tipoOk = (file.mimetype && file.mimetype.startsWith('image/')) || file.mimetype === 'application/pdf';
  if (tipoOk) return cb(null, true);
  cb(new Error('Tipo de arquivo não permitido -- envie apenas imagens ou PDF.'));
}
const uploadLancamento = multer({ storage: lancamentosStorage, limits: { fileSize: 1024 * 1024 * 1024 }, fileFilter: documentoOuImagemFileFilter }); // 1GB

router.post('/lancamentos/:id/files', requireAuth, requireProdutosEdit, uploadLancamento.single('file'), (req, res) => {
  const existing = db.get('lancamentosProdutos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo.' });
  const fileMeta = {
    id: nanoid(),
    name: req.file.originalname,
    url: `/uploads/lancamentos/${req.params.id}/${req.file.filename}`,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  const arquivos = [...(existing.arquivos || []), fileMeta];
  db.get('lancamentosProdutos').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: existing.id, entityLabel: existing.nome, action: 'file_upload', details: `Arquivo enviado: ${fileMeta.name}` });
  res.json({ item: db.get('lancamentosProdutos').find({ id: req.params.id }).value() });
});

router.delete('/lancamentos/:id/files/:fileId', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('lancamentosProdutos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  const target = (existing.arquivos || []).find((f) => f.id === req.params.fileId);
  const arquivos = (existing.arquivos || []).filter((f) => f.id !== req.params.fileId);
  db.get('lancamentosProdutos').find({ id: req.params.id }).assign({ arquivos, updatedAt: new Date().toISOString() }).write();
  if (target) {
    const filePath = path.join(lancamentosUploadsRoot, req.params.id, path.basename(target.url));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: existing.id, entityLabel: existing.nome, action: 'file_delete', details: `Arquivo removido: ${target.name}` });
  }
  res.json({ item: db.get('lancamentosProdutos').find({ id: req.params.id }).value() });
});

// ---------- Links do lançamento (158ª rodada) ----------
// Mesma ideia dos arquivos acima, mas sem upload -- só grava a URL + um
// rótulo opcional na lista `links` do lançamento (ver criação do item
// mais acima). Validação solta (só confere que começa com http/https),
// igual ao campo "link" já usado em Análise de Concorrência.
function validUrl(v) {
  const s = str(v);
  return /^https?:\/\//i.test(s) ? s : '';
}
router.post('/lancamentos/:id/links', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('lancamentosProdutos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Lançamento não encontrado.' });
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
  db.get('lancamentosProdutos').find({ id: req.params.id }).assign({ links, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: existing.id, entityLabel: existing.nome, action: 'link_add', details: `Link adicionado: ${url}` });
  res.json({ item: db.get('lancamentosProdutos').find({ id: req.params.id }).value() });
});

router.delete('/lancamentos/:id/links/:linkId', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('lancamentosProdutos').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  const target = (existing.links || []).find((l) => l.id === req.params.linkId);
  const links = (existing.links || []).filter((l) => l.id !== req.params.linkId);
  db.get('lancamentosProdutos').find({ id: req.params.id }).assign({ links, updatedAt: new Date().toISOString() }).write();
  if (target) {
    logAudit({ user: req.user, entityType: 'lancamentoProduto', entityId: existing.id, entityLabel: existing.nome, action: 'link_delete', details: `Link removido: ${target.url}` });
  }
  res.json({ item: db.get('lancamentosProdutos').find({ id: req.params.id }).value() });
});

// ---------- Catálogo (68ª rodada, pedido da Raquel: "adicione em
// produtos um sub menu com o nome catálogo... deve ser separado por
// marca") -- 1 arquivo atual (upload substitui o anterior) por marca,
// mesmo módulo genérico usado pelo Catálogo de Expositores (ver
// routes/expositores.js) -- são 2 catálogos DIFERENTES, coleções
// separadas de propósito, só a mecânica de upload é compartilhada.
router.use('/catalogo', makeCatalogFileRouter({
  collectionName: 'produtosCatalogoFiles',
  uploadsSubdir: 'produtos-catalogo',
  brands: BRANDS,
  brandLabelPt: BRAND_LABEL_PT,
  permissionKey: 'produtos',
  resourceLabel: 'Catálogo de Produtos'
}));

// ---------- Produtos fora de linha → Comunicados (96ª rodada) ----------
// Item 6 da fila de pedidos da Raquel: novo submenu "Produtos fora de
// linha", começando com a aba "Comunicados" -- cada comunicado tem nome,
// data, descrição e um arquivo anexado (upload novo substitui o anterior,
// mesmo padrão já usado no Catálogo). Lista única (sem separação por
// marca -- não foi pedido aqui).
router.get('/comunicados', requireAuth, (req, res) => {
  const items = db.get('produtosComunicados').value().slice().sort((a, b) => String(b.data || '').localeCompare(String(a.data || '')));
  res.json({ items });
});

router.post('/comunicados', requireAuth, requireProdutosEdit, (req, res) => {
  const b = req.body || {};
  if (!str(b.nome)) return res.status(400).json({ error: 'Preencha o nome do comunicado.' });
  const item = {
    id: nanoid(),
    nome: str(b.nome),
    data: str(b.data),
    descricao: str(b.descricao),
    arquivo: null,
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    createdByName: req.user.name,
    updatedAt: new Date().toISOString()
  };
  db.get('produtosComunicados').push(item).write();
  logAudit({ user: req.user, entityType: 'produtoComunicado', entityId: item.id, entityLabel: item.nome, action: 'create' });
  res.json({ item });
});

router.put('/comunicados/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('produtosComunicados').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Comunicado não encontrado.' });
  const b = req.body || {};
  if (b.nome !== undefined && !str(b.nome)) return res.status(400).json({ error: 'Preencha o nome do comunicado.' });
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.id, updatedByName: req.user.name };
  ['nome', 'data', 'descricao'].forEach((k) => { if (b[k] !== undefined) updates[k] = str(b[k]); });
  db.get('produtosComunicados').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'produtoComunicado', entityId: existing.id, entityLabel: updates.nome || existing.nome, action: 'update' });
  res.json({ item: db.get('produtosComunicados').find({ id: req.params.id }).value() });
});

router.delete('/comunicados/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const target = db.get('produtosComunicados').find({ id: req.params.id }).value();
  db.get('produtosComunicados').remove({ id: req.params.id }).write();
  if (target) {
    const dir = path.join(__dirname, '..', 'data', 'uploads', 'produtos-comunicados', req.params.id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    logAudit({ user: req.user, entityType: 'produtoComunicado', entityId: target.id, entityLabel: target.nome, action: 'delete' });
  }
  res.json({ ok: true });
});

const comunicadosUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'produtos-comunicados');
const comunicadosStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(comunicadosUploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
const uploadComunicado = multer({ storage: comunicadosStorage, limits: { fileSize: 1024 * 1024 * 1024 }, fileFilter: documentoOuImagemFileFilter }); // 1GB

router.post('/comunicados/:id/file', requireAuth, requireProdutosEdit, uploadComunicado.single('file'), (req, res) => {
  const existing = db.get('produtosComunicados').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Comunicado não encontrado.' });
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo.' });
  // Upload novo substitui o anterior (mesmo padrão do Catálogo) -- apaga
  // o arquivo físico antigo, se existia, antes de gravar o novo.
  if (existing.arquivo && existing.arquivo.url) {
    const oldPath = path.join(comunicadosUploadsRoot, req.params.id, path.basename(existing.arquivo.url));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  const arquivo = {
    name: req.file.originalname,
    url: `/uploads/produtos-comunicados/${req.params.id}/${req.file.filename}`,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  db.get('produtosComunicados').find({ id: req.params.id }).assign({ arquivo, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'produtoComunicado', entityId: existing.id, entityLabel: existing.nome, action: 'file_upload', details: `Arquivo enviado: ${arquivo.name}` });
  res.json({ item: db.get('produtosComunicados').find({ id: req.params.id }).value() });
});

router.delete('/comunicados/:id/file', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('produtosComunicados').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Comunicado não encontrado.' });
  if (existing.arquivo && existing.arquivo.url) {
    const oldPath = path.join(comunicadosUploadsRoot, req.params.id, path.basename(existing.arquivo.url));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  db.get('produtosComunicados').find({ id: req.params.id }).assign({ arquivo: null, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'produtoComunicado', entityId: existing.id, entityLabel: existing.nome, action: 'file_delete' });
  res.json({ item: db.get('produtosComunicados').find({ id: req.params.id }).value() });
});

// ---------- Catálogo → Revisão Catálogo (96ª rodada) ----------
// Item 7 da fila de pedidos: "planilhas de revisão" com nome da pessoa +
// data + arquivo revisado anexado, com opção de adicionar VÁRIAS pessoas
// por planilha de revisão. Ver comentário extenso em db.js sobre a
// ambiguidade de qual catálogo (entrou dentro de Produtos → Catálogo,
// pendente de confirmação da Raquel).
function sanitizePessoas(pessoas) {
  if (!Array.isArray(pessoas)) return [];
  return pessoas.map((p) => str(p)).filter(Boolean);
}

router.get('/catalogo-revisoes', requireAuth, (req, res) => {
  const items = db.get('produtosCatalogoRevisoes').value().slice().sort((a, b) => String(b.data || '').localeCompare(String(a.data || '')));
  res.json({ items });
});

router.post('/catalogo-revisoes', requireAuth, requireProdutosEdit, (req, res) => {
  const b = req.body || {};
  const pessoas = sanitizePessoas(b.pessoas);
  if (pessoas.length === 0) return res.status(400).json({ error: 'Informe pelo menos 1 pessoa.' });
  const item = {
    id: nanoid(),
    pessoas,
    data: str(b.data),
    arquivo: null,
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    createdByName: req.user.name,
    updatedAt: new Date().toISOString()
  };
  db.get('produtosCatalogoRevisoes').push(item).write();
  logAudit({ user: req.user, entityType: 'catalogoRevisao', entityId: item.id, entityLabel: pessoas.join(', '), action: 'create' });
  res.json({ item });
});

router.put('/catalogo-revisoes/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Planilha de revisão não encontrada.' });
  const b = req.body || {};
  const updates = { updatedAt: new Date().toISOString(), updatedBy: req.user.id, updatedByName: req.user.name };
  if (b.pessoas !== undefined) {
    const pessoas = sanitizePessoas(b.pessoas);
    // Planilha automática (`catalogRevisaoSessaoId` setado, ver
    // criarPlanilhaRevisaoAutomatica) já tem `revisores` preenchido
    // sozinho -- "pessoas" aqui vira só um extra opcional, não precisa
    // de nenhuma pra poder salvar (ex.: só pra anexar o arquivo
    // revisado). Planilha criada à mão continua exigindo pelo menos 1,
    // do jeito que sempre funcionou.
    if (pessoas.length === 0 && !existing.catalogRevisaoSessaoId) {
      return res.status(400).json({ error: 'Informe pelo menos 1 pessoa.' });
    }
    updates.pessoas = pessoas;
  }
  if (b.data !== undefined) updates.data = str(b.data);
  db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'catalogoRevisao', entityId: existing.id, entityLabel: (updates.pessoas || existing.pessoas).join(', '), action: 'update' });
  res.json({ item: db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).value() });
});

router.delete('/catalogo-revisoes/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const target = db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).value();
  db.get('produtosCatalogoRevisoes').remove({ id: req.params.id }).write();
  if (target) {
    const dir = path.join(__dirname, '..', 'data', 'uploads', 'produtos-catalogo-revisoes', req.params.id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    logAudit({ user: req.user, entityType: 'catalogoRevisao', entityId: target.id, entityLabel: (target.pessoas || []).join(', '), action: 'delete' });
  }
  res.json({ ok: true });
});

const catalogoRevisoesUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'produtos-catalogo-revisoes');
const catalogoRevisoesStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(catalogoRevisoesUploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
const uploadCatalogoRevisao = multer({ storage: catalogoRevisoesStorage, limits: { fileSize: 1024 * 1024 * 1024 }, fileFilter: documentoOuImagemFileFilter }); // 1GB

router.post('/catalogo-revisoes/:id/file', requireAuth, requireProdutosEdit, uploadCatalogoRevisao.single('file'), (req, res) => {
  const existing = db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Planilha de revisão não encontrada.' });
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo.' });
  // Upload novo substitui o anterior (mesmo padrão do Catálogo/
  // Comunicados) -- apaga o arquivo físico antigo, se existia.
  if (existing.arquivo && existing.arquivo.url) {
    const oldPath = path.join(catalogoRevisoesUploadsRoot, req.params.id, path.basename(existing.arquivo.url));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  const arquivo = {
    name: req.file.originalname,
    url: `/uploads/produtos-catalogo-revisoes/${req.params.id}/${req.file.filename}`,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).assign({ arquivo, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'catalogoRevisao', entityId: existing.id, entityLabel: (existing.pessoas || []).join(', '), action: 'file_upload', details: `Arquivo enviado: ${arquivo.name}` });
  res.json({ item: db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).value() });
});

router.delete('/catalogo-revisoes/:id/file', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Planilha de revisão não encontrada.' });
  if (existing.arquivo && existing.arquivo.url) {
    const oldPath = path.join(catalogoRevisoesUploadsRoot, req.params.id, path.basename(existing.arquivo.url));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).assign({ arquivo: null, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'catalogoRevisao', entityId: existing.id, entityLabel: (existing.pessoas || []).join(', '), action: 'file_delete' });
  res.json({ item: db.get('produtosCatalogoRevisoes').find({ id: req.params.id }).value() });
});


// ---------- Catálogo → Revisão Catálogo COM MARCAÇÃO (158ª rodada) ----------
// Pedido da Raquel: "preciso que [a Revisão Catálogo] tenha de alguma
// forma como subir o arquivo do catálogo a ser revisado e que esse link
// possa ser enviado para quem precisa corrigir... as pessoas devem
// conseguir marcar no local onde querem a correção e escrever, riscar,
// desenhar... e essas correções devem aparecer em tempo real. Depois que
// a correção estiver ali, o coordenador ou o designer GhelPlus ou
// designer De Bacco poderá marcar a correção como feita. Mas a correção
// não irá sumir, ficará apenas marcada como feita."
//
// Feature NOVA, ao lado do log simples que já existia (acima, coleção
// `produtosCatalogoRevisoes`) -- essa aqui é uma "sessão de revisão": 1
// PDF enviado + várias "anotações" (marcações) em cima das páginas dele,
// com autor/horário carimbados em cada uma.
//
// Link externo: reaproveita o sistema genérico de utils/shareLinks.js
// (resource 'catalogRevisao', scopeKey = id da sessão, sempre modo
// 'edicao' -- não faria sentido mandar um link só-leitura pra quem vai
// corrigir). Quem abre o link não tem login na Papoi, então -- mesmo
// padrão já usado no link externo de Brindes (`routes/brindes.js`,
// `PUT /public/:token/catalog/:id`) -- precisa digitar o PRÓPRIO NOME
// antes de marcar qualquer correção; fica gravado como autor dessa
// anotação específica (nunca um usuário autenticado, `autorUserId: null`).
//
// "Tempo real": sem websocket na Papoi hoje -- mesmo padrão já usado no
// Chat (polling a cada poucos segundos, ver pollChatMessages no
// front-end). O front-end relê a sessão (GET .../:id ou
// GET .../public/:token) a cada ~5s enquanto a tela de marcação estiver
// aberta.
//
// "Marcar como feita" NUNCA apaga a anotação -- só marca `resolvido` +
// quem/quando resolveu. Só quem tem cargo Coordenador(a) ou Designer (ou
// é Administrador da plataforma) pode fazer isso -- ver
// `canResolveCatalogRevisao` abaixo.
function canResolveCatalogRevisao(req) {
  const user = db.get('users').find({ id: req.user.id }).value();
  if (!user) return false;
  return !!(user.isSuperAdmin || user.cargo === 'coordenador' || user.cargo === 'designer');
}
function requireCatalogRevisaoResolver(req, res, next) {
  if (!canResolveCatalogRevisao(req)) return res.status(403).json({ error: 'Só um Coordenador(a), um Designer ou um administrador da plataforma pode marcar uma correção como feita.' });
  next();
}

// Pedido da Raquel (continuação da 158ª rodada): sempre que uma sessão de
// revisão com marcação é criada, cria junto (automaticamente) uma
// "planilha de revisão" (a tela antiga/simples de "Pessoas | Data |
// Arquivo revisado", coleção `produtosCatalogoRevisoes` -- ver comentário
// grande mais acima). Essa planilha fica LIGADA à sessão via
// `catalogRevisaoSessaoId`, e o campo novo `revisores` vai sendo
// preenchido sozinho (nome + setor + horário) conforme as pessoas forem
// corrigindo -- ver registrarRevisorNaPlanilhaAutomatica, chamada nas
// rotas de criar anotação (autenticada e do link externo). O campo
// `pessoas` (antigo, texto livre) continua existindo do jeito que
// sempre funcionou, pra quem cria planilha manualmente -- essa aqui só
// soma o campo novo por cima.
//
// Setor de quem corrige: quem acessa pelo LINK EXTERNO já digita o
// próprio setor (nome+setor obrigatórios, ver mais abaixo) -- usa
// exatamente isso. Quem já está LOGADO na Papoi e marca direto (sem
// passar pelo link) é sempre considerado do setor de Marketing (decisão
// da Raquel: "quem ja esta logado no setor é setor de mkt, apenas isso,
// use sempre o setor").
const CATALOG_REVISAO_SETOR_INTERNO = 'Marketing';

function criarPlanilhaRevisaoAutomatica(session, req) {
  const item = {
    id: nanoid(),
    pessoas: [],
    data: new Date().toISOString().slice(0, 10),
    arquivo: null,
    catalogRevisaoSessaoId: session.id,
    // Guarda o título/marca já formatados (não só o id) -- assim a
    // planilha continua identificável mesmo se a sessão de marcação for
    // excluída depois (a planilha NÃO é apagada junto, ver DELETE
    // /catalogo-revisao-sessoes/:id -- fica como registro histórico de
    // quem corrigiu).
    tituloSessao: session.titulo || BRAND_LABEL_PT[session.brand] || session.brand,
    revisores: [],
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    createdByName: req.user.name,
    updatedAt: new Date().toISOString()
  };
  db.get('produtosCatalogoRevisoes').push(item).write();
  return item;
}

// Registra (1 vez só por pessoa, por sessão -- identificada por
// `viewerKey`, mesmo identificador já usado nas reações/respostas das
// marcações) quem corrigiu na planilha automática ligada a essa sessão.
// Se a sessão não tiver planilha ligada (ex.: sessão criada ANTES dessa
// funcionalidade existir), simplesmente não faz nada -- não quebra a
// criação da marcação em si.
function registrarRevisorNaPlanilhaAutomatica(sessaoId, { viewerKey, nome, setor }) {
  const planilha = db.get('produtosCatalogoRevisoes').find({ catalogRevisaoSessaoId: sessaoId }).value();
  if (!planilha) return;
  const revisores = planilha.revisores || [];
  if (revisores.some((r) => r.viewerKey === viewerKey)) return;
  const novosRevisores = revisores.concat([{ viewerKey, nome, setor, quando: new Date().toISOString() }]);
  db.get('produtosCatalogoRevisoes').find({ id: planilha.id }).assign({ revisores: novosRevisores, updatedAt: new Date().toISOString() }).write();
}

function serializeCatalogRevisaoSessao(s) {
  if (!s) return null;
  return {
    id: s.id,
    brand: s.brand,
    titulo: s.titulo || '',
    arquivo: s.arquivo || null,
    createdAt: s.createdAt,
    createdByName: s.createdByName,
    updatedAt: s.updatedAt,
    // Rotação por página ({ [numeroDaPagina]: 0|90|180|270 }), pedido da
    // Raquel pra corrigir página que veio de lado/invertida no PDF
    // original. É do DOCUMENTO (vale pra todo mundo que abrir essa
    // sessão), não uma preferência pessoal de quem está vendo -- por
    // isso só quem pode "resolver" (Coordenador(a)/Designer/admin, ver
    // canResolveCatalogRevisao) pode mudar, e TODAS as marcações
    // daquela página (normalizadas em relação ao canvas já rotacionado)
    // continuam alinhadas porque todo mundo sempre vê a mesma rotação.
    rotations: s.rotations || {}
  };
}

router.get('/catalogo-revisao-sessoes', requireAuth, (req, res) => {
  const brand = validBrand(req.query.brand);
  const items = db.get('catalogRevisaoSessoes').filter({ brand }).value()
    .slice()
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map(serializeCatalogRevisaoSessao);
  res.json({ items });
});

router.post('/catalogo-revisao-sessoes', requireAuth, requireProdutosEdit, (req, res) => {
  const b = req.body || {};
  const brand = validBrand(b.brand);
  const session = {
    id: nanoid(),
    brand,
    titulo: str(b.titulo),
    arquivo: null,
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    createdByName: req.user.name,
    updatedAt: new Date().toISOString()
  };
  db.get('catalogRevisaoSessoes').push(session).write();
  criarPlanilhaRevisaoAutomatica(session, req);
  logAudit({ user: req.user, entityType: 'catalogoRevisaoSessao', entityId: session.id, entityLabel: session.titulo || brand, action: 'create' });
  res.json({ session: serializeCatalogRevisaoSessao(session) });
});

router.delete('/catalogo-revisao-sessoes/:id', requireAuth, requireProdutosEdit, (req, res) => {
  const target = db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value();
  if (!target) return res.status(404).json({ error: 'Sessão de revisão não encontrada.' });
  db.get('catalogRevisaoSessoes').remove({ id: req.params.id }).write();
  db.get('catalogRevisaoAnotacoes').remove({ sessaoId: req.params.id }).write();
  shareLinks.revokeLink('catalogRevisao', req.params.id);
  const dir = path.join(__dirname, '..', 'data', 'uploads', 'catalog-revisao-sessoes', req.params.id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  logAudit({ user: req.user, entityType: 'catalogoRevisaoSessao', entityId: target.id, entityLabel: target.titulo || target.brand, action: 'delete' });
  res.json({ ok: true });
});

const catalogRevisaoUploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'catalog-revisao-sessoes');
const catalogRevisaoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(catalogRevisaoUploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  // Nome fixo (não timestamp) -- só existe 1 arquivo por sessão, upload
  // novo sempre substitui o anterior (mesmo espírito das outras telas de
  // Produtos), e um nome fixo evita acumular lixo de versões antigas.
  filename: (req, file, cb) => cb(null, 'catalogo.pdf')
});
// Só PDF (diferente de documentoOuImagemFileFilter, usado no log simples
// acima) -- a tela de marcação é construída em cima do PDF.js, que só
// sabe renderizar PDF.
function pdfFileFilter(req, file, cb) {
  if (file.mimetype === 'application/pdf') return cb(null, true);
  cb(new Error('Envie um arquivo PDF -- esta tela só aceita PDF (é o que a marcação consegue abrir).'));
}
const uploadCatalogRevisaoArquivo = multer({ storage: catalogRevisaoStorage, limits: { fileSize: 1024 * 1024 * 1024 }, fileFilter: pdfFileFilter }); // 1GB

router.post('/catalogo-revisao-sessoes/:id/arquivo', requireAuth, requireProdutosEdit, uploadCatalogRevisaoArquivo.single('file'), (req, res) => {
  const existing = db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Sessão de revisão não encontrada.' });
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo PDF.' });
  // `pageCount` vem do NAVEGADOR (contado pelo PDF.js no momento do
  // upload) -- o backend não tem como abrir um PDF sozinho, só confia no
  // número que o front-end mandou junto.
  const pageCount = Math.max(1, Number(req.body.pageCount) || 1);
  const arquivo = {
    name: req.file.originalname,
    url: `/uploads/catalog-revisao-sessoes/${req.params.id}/${req.file.filename}?v=${Date.now()}`,
    size: req.file.size,
    pageCount,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  db.get('catalogRevisaoSessoes').find({ id: req.params.id }).assign({ arquivo, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'catalogoRevisaoSessao', entityId: existing.id, entityLabel: existing.titulo || existing.brand, action: 'file_upload', details: `Arquivo enviado: ${arquivo.name} (${pageCount} página(s))` });
  res.json({ session: serializeCatalogRevisaoSessao(db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value()) });
});

// Gira uma página específica do catálogo (0/90/180/270) -- só
// Coordenador(a)/Designer/admin, porque é um ajuste do DOCUMENTO, não uma
// preferência pessoal de quem está vendo (ver comentário em
// serializeCatalogRevisaoSessao acima). Vale pra todo mundo, inclusive
// quem acessa pelo link externo (que só enxerga, não pode girar).
router.put('/catalogo-revisao-sessoes/:id/paginas/:page/rotacao', requireAuth, requireCatalogRevisaoResolver, (req, res) => {
  const session = db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value();
  if (!session) return res.status(404).json({ error: 'Sessão de revisão não encontrada.' });
  const page = Number(req.params.page);
  if (!Number.isInteger(page) || page < 1 || (session.arquivo && page > session.arquivo.pageCount)) {
    return res.status(400).json({ error: 'Página inválida.' });
  }
  const rotation = Number((req.body || {}).rotation);
  if (![0, 90, 180, 270].includes(rotation)) return res.status(400).json({ error: 'Rotação inválida.' });
  const rotations = Object.assign({}, session.rotations || {});
  rotations[String(page)] = rotation;
  db.get('catalogRevisaoSessoes').find({ id: req.params.id }).assign({ rotations, updatedAt: new Date().toISOString() }).write();
  res.json({ session: serializeCatalogRevisaoSessao(db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value()) });
});

// Gera (ou devolve, se já existir) o link externo de edição dessa sessão
// -- sempre modo 'edicao' (não existe modo leitura aqui, ver comentário
// grande acima).
router.post('/catalogo-revisao-sessoes/:id/link', requireAuth, requireProdutosEdit, (req, res) => {
  const existing = db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value();
  if (!existing) return res.status(404).json({ error: 'Sessão de revisão não encontrada.' });
  const token = shareLinks.generateLink('catalogRevisao', req.params.id, req, 'edicao');
  res.json({ token });
});

// `viewerKey` identifica quem está vendo (pra saber se ESSA pessoa já deu
// "joia" -- "jaReagiu"). Autenticado: `u:<userId>`. Link externo (sem
// login): `v:<nome>|<setor>` (não é um identificador forte, mas é o mesmo
// usado pra registrar quem corrigiu -- não existe login no link externo).
function serializeCatalogRevisaoAnotacao(a, viewerKey) {
  const reacoes = a.reacoes || [];
  return {
    id: a.id,
    sessaoId: a.sessaoId,
    page: a.page,
    tipo: a.tipo,
    pontos: a.pontos || null,
    texto: a.texto || null,
    x: a.x === undefined ? null : a.x,
    y: a.y === undefined ? null : a.y,
    cor: a.cor,
    espessura: a.espessura || null,
    autorNome: a.autorNome,
    createdAt: a.createdAt,
    resolvido: !!a.resolvido,
    resolvidoEm: a.resolvidoEm || null,
    resolvidoPorNome: a.resolvidoPorNome || null,
    reacoesCount: reacoes.length,
    jaReagiu: viewerKey ? reacoes.some((r) => r.viewerKey === viewerKey) : false,
    respostas: (a.respostas || []).map((r) => ({ id: r.id, texto: r.texto, autorNome: r.autorNome, createdAt: r.createdAt })),
    editadoEm: a.editadoEm || null
  };
}

// Edição do PRÓPRIO texto de uma marcação do tipo 'texto' -- mesma regra do
// authorToken já usada na exclusão (ver comentário logo abaixo, na rota de
// exclusão): só quem escreveu, só enquanto ainda está com a mesma revisão
// aberta na tela (o authorToken fica só em memória no navegador), e nunca
// depois de a marcação já ter sido concluída. 159ª rodada, pedido da
// Raquel: "deixe ter a opção de editar ele, após escrever. Desde que seja
// na mesma correção, se a pessoa fechar o link, n deve mais conseguir
// editar".
function editarTextoAnotacao(req, res, { anotacaoId, sessaoId, viewerKey, auditUser, auditDetails }) {
  const anotacao = db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId, sessaoId }).value();
  if (!anotacao) return res.status(404).json({ error: 'Marcação não encontrada.' });
  if (anotacao.tipo !== 'texto') return res.status(400).json({ error: 'Só é possível editar marcações de texto (correções escritas).' });
  if (anotacao.resolvido) return res.status(403).json({ error: 'Esta marcação já foi concluída e não pode mais ser editada.' });
  const authorToken = str((req.body || {}).authorToken);
  if (!authorToken || authorToken !== anotacao.authorToken) {
    return res.status(403).json({ error: 'Você só pode editar uma marcação enquanto estiver com a revisão aberta, sem ter fechado a tela.' });
  }
  const texto = str((req.body || {}).texto);
  if (!texto) return res.status(400).json({ error: 'Escreva o texto da marcação.' });
  db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId }).assign({ texto, editadoEm: new Date().toISOString() }).write();
  const atualizada = db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId }).value();
  logAudit({ user: auditUser, entityType: 'catalogoRevisaoAnotacao', entityId: atualizada.id, entityLabel: `página ${atualizada.page}`, action: 'editar', details: auditDetails || undefined });
  res.json({ anotacao: serializeCatalogRevisaoAnotacao(atualizada, viewerKey) });
}

function validAnotacaoBody(b, existingSession) {
  const tipo = ['desenho', 'texto', 'risco'].includes(b.tipo) ? b.tipo : null;
  if (!tipo) return { error: 'Tipo de marcação inválido.' };
  const page = Number(b.page);
  if (!Number.isInteger(page) || page < 1 || page > (existingSession.arquivo ? existingSession.arquivo.pageCount : 1)) {
    return { error: 'Página inválida.' };
  }
  const cor = /^#[0-9a-fA-F]{6}$/.test(b.cor) ? b.cor : '#e53935';
  const out = { tipo, page, cor };
  if (tipo === 'texto') {
    const texto = str(b.texto);
    if (!texto) return { error: 'Escreva o texto da marcação.' };
    const x = Number(b.x), y = Number(b.y);
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return { error: 'Posição inválida.' };
    out.texto = texto;
    out.x = x;
    out.y = y;
  } else {
    if (!Array.isArray(b.pontos) || b.pontos.length < 2) return { error: 'Marcação de desenho/risco precisa de pelo menos 2 pontos.' };
    const pontos = b.pontos.map((p) => ({ x: Number(p.x), y: Number(p.y) })).filter((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
    if (pontos.length < 2) return { error: 'Pontos de marcação inválidos.' };
    out.pontos = pontos;
    out.espessura = Math.min(20, Math.max(1, Number(b.espessura) || 3));
  }
  return { out };
}

// Lê a sessão + todas as anotações juntas -- usado tanto na carga inicial
// quanto no polling de "tempo real" de quem já está com a tela aberta
// (ver comentário grande acima).
router.get('/catalogo-revisao-sessoes/:id', requireAuth, (req, res) => {
  const session = db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value();
  if (!session) return res.status(404).json({ error: 'Sessão de revisão não encontrada.' });
  const viewerKey = `u:${req.user.id}`;
  const anotacoes = db.get('catalogRevisaoAnotacoes').filter({ sessaoId: req.params.id }).value().map((a) => serializeCatalogRevisaoAnotacao(a, viewerKey));
  res.json({ session: serializeCatalogRevisaoSessao(session), anotacoes, podeResolver: canResolveCatalogRevisao(req) });
});

router.post('/catalogo-revisao-sessoes/:id/anotacoes', requireAuth, (req, res) => {
  const session = db.get('catalogRevisaoSessoes').find({ id: req.params.id }).value();
  if (!session) return res.status(404).json({ error: 'Sessão de revisão não encontrada.' });
  const { out, error } = validAnotacaoBody(req.body || {}, session);
  if (error) return res.status(400).json({ error });
  const authorToken = nanoid();
  const anotacao = Object.assign({
    id: nanoid(),
    sessaoId: req.params.id,
    autorNome: req.user.name,
    autorUserId: req.user.id,
    authorToken,
    createdAt: new Date().toISOString(),
    resolvido: false,
    resolvidoEm: null,
    resolvidoPorNome: null,
    resolvidoPorUserId: null,
    reacoes: [],
    respostas: []
  }, out);
  db.get('catalogRevisaoAnotacoes').push(anotacao).write();
  registrarRevisorNaPlanilhaAutomatica(req.params.id, { viewerKey: `u:${req.user.id}`, nome: req.user.name, setor: CATALOG_REVISAO_SETOR_INTERNO });
  res.json({ anotacao: serializeCatalogRevisaoAnotacao(anotacao, `u:${req.user.id}`), authorToken });
});

// Exclusão da PRÓPRIA marcação, só enquanto quem marcou ainda está com a
// revisão aberta (o navegador guarda o authorToken só em memória -- ao
// fechar/recarregar a tela, ele se perde e a marcação não pode mais ser
// excluída por ninguém; a partir daí só Coordenador(a)/Designer/admin pode
// agir sobre ela, marcando como feita, nunca excluindo).
router.delete('/catalogo-revisao-sessoes/:id/anotacoes/:anotacaoId', requireAuth, (req, res) => {
  const anotacao = db.get('catalogRevisaoAnotacoes').find({ id: req.params.anotacaoId, sessaoId: req.params.id }).value();
  if (!anotacao) return res.status(404).json({ error: 'Marcação não encontrada.' });
  if (anotacao.resolvido) return res.status(403).json({ error: 'Esta marcação já foi concluída e não pode mais ser excluída.' });
  const authorToken = str((req.body || {}).authorToken);
  if (!authorToken || authorToken !== anotacao.authorToken) {
    return res.status(403).json({ error: 'Você só pode excluir uma marcação enquanto estiver com a revisão aberta, sem ter fechado a tela.' });
  }
  db.get('catalogRevisaoAnotacoes').remove({ id: req.params.anotacaoId }).write();
  logAudit({ user: req.user, entityType: 'catalogoRevisaoAnotacao', entityId: anotacao.id, entityLabel: `página ${anotacao.page}`, action: 'excluir' });
  res.json({ ok: true });
});

// Edição da PRÓPRIA marcação de texto, mesma janela de "enquanto a revisão
// segue aberta na tela" da exclusão acima (ver editarTextoAnotacao).
router.put('/catalogo-revisao-sessoes/:id/anotacoes/:anotacaoId', requireAuth, (req, res) => {
  editarTextoAnotacao(req, res, { anotacaoId: req.params.anotacaoId, sessaoId: req.params.id, viewerKey: `u:${req.user.id}`, auditUser: req.user });
});

router.put('/catalogo-revisao-sessoes/:id/anotacoes/:anotacaoId/resolver', requireAuth, requireCatalogRevisaoResolver, (req, res) => {
  const anotacao = db.get('catalogRevisaoAnotacoes').find({ id: req.params.anotacaoId, sessaoId: req.params.id }).value();
  if (!anotacao) return res.status(404).json({ error: 'Marcação não encontrada.' });
  const resolvido = req.body && req.body.resolvido !== undefined ? !!req.body.resolvido : true;
  const updates = resolvido
    ? { resolvido: true, resolvidoEm: new Date().toISOString(), resolvidoPorNome: req.user.name, resolvidoPorUserId: req.user.id }
    : { resolvido: false, resolvidoEm: null, resolvidoPorNome: null, resolvidoPorUserId: null };
  db.get('catalogRevisaoAnotacoes').find({ id: req.params.anotacaoId }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'catalogoRevisaoAnotacao', entityId: anotacao.id, entityLabel: `página ${anotacao.page}`, action: resolvido ? 'resolver' : 'reabrir' });
  res.json({ anotacao: serializeCatalogRevisaoAnotacao(db.get('catalogRevisaoAnotacoes').find({ id: req.params.anotacaoId }).value(), `u:${req.user.id}`) });
});

// "Joia"/reação (só pra marcação do tipo 'texto') -- qualquer um que esteja
// vendo (autenticado OU visitante do link externo) pode dar ou tirar a
// própria reação; não precisa ser coordenador/designer, é só um "concordo"
// informal entre quem está revisando. Um viewerKey só pode reagir 1 vez por
// marcação (toggle).
function toggleReacaoAnotacao(req, res, { anotacaoId, sessaoId, viewerKey, viewerNome }) {
  const anotacao = db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId, sessaoId }).value();
  if (!anotacao) return res.status(404).json({ error: 'Marcação não encontrada.' });
  if (anotacao.tipo !== 'texto') return res.status(400).json({ error: 'Só é possível reagir a marcações de texto (correções escritas).' });
  const reacoes = anotacao.reacoes || [];
  const idx = reacoes.findIndex((r) => r.viewerKey === viewerKey);
  let novasReacoes;
  if (idx >= 0) {
    novasReacoes = reacoes.slice(0, idx).concat(reacoes.slice(idx + 1));
  } else {
    novasReacoes = reacoes.concat([{ viewerKey, viewerNome, createdAt: new Date().toISOString() }]);
  }
  db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId }).assign({ reacoes: novasReacoes }).write();
  res.json({ anotacao: serializeCatalogRevisaoAnotacao(db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId }).value(), viewerKey) });
}

// Resposta/comentário (só pra marcação do tipo 'texto') -- quem quiser dar
// sua opinião sobre a correção do colega, sem precisar ser
// coordenador/designer. Nunca apaga nem edita a marcação original, só
// acrescenta na lista `respostas`.
function addRespostaAnotacao(req, res, { anotacaoId, sessaoId, viewerKey, autorNome, texto }) {
  const anotacao = db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId, sessaoId }).value();
  if (!anotacao) return res.status(404).json({ error: 'Marcação não encontrada.' });
  if (anotacao.tipo !== 'texto') return res.status(400).json({ error: 'Só é possível responder a marcações de texto (correções escritas).' });
  const textoTrim = str(texto).slice(0, 1000);
  if (!textoTrim) return res.status(400).json({ error: 'Escreva algo antes de responder.' });
  const resposta = { id: nanoid(), texto: textoTrim, autorNome, createdAt: new Date().toISOString() };
  const respostas = (anotacao.respostas || []).concat([resposta]);
  db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId }).assign({ respostas }).write();
  res.json({ anotacao: serializeCatalogRevisaoAnotacao(db.get('catalogRevisaoAnotacoes').find({ id: anotacaoId }).value(), viewerKey) });
}

router.post('/catalogo-revisao-sessoes/:id/anotacoes/:anotacaoId/reagir', requireAuth, (req, res) => {
  toggleReacaoAnotacao(req, res, { anotacaoId: req.params.anotacaoId, sessaoId: req.params.id, viewerKey: `u:${req.user.id}`, viewerNome: req.user.name });
});

router.post('/catalogo-revisao-sessoes/:id/anotacoes/:anotacaoId/respostas', requireAuth, (req, res) => {
  addRespostaAnotacao(req, res, { anotacaoId: req.params.anotacaoId, sessaoId: req.params.id, viewerKey: `u:${req.user.id}`, autorNome: req.user.name, texto: (req.body || {}).texto });
});

// ---- Acesso público (link externo, sem login, ver utils/shareLinks.js) ----

router.get('/catalogo-revisao-sessoes/public/:token', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'catalogRevisao') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const session = db.get('catalogRevisaoSessoes').find({ id: link.scopeKey }).value();
  if (!session) return res.status(404).json({ error: 'Link inválido ou desativado.' });
  // `nome`/`setor` vêm por query string aqui (GET não tem corpo) -- só pra
  // calcular `jaReagiu` de quem está vendo; quem não mandar esses dois
  // simplesmente nunca vê a própria reação marcada (não impede nada, só não
  // sabe dizer "você já reagiu" sem saber quem é "você").
  const qNome = str(req.query.nome);
  const qSetor = str(req.query.setor);
  const viewerKey = (qNome && qSetor) ? `v:${qNome}|${qSetor}` : null;
  const anotacoes = db.get('catalogRevisaoAnotacoes').filter({ sessaoId: session.id }).value().map((a) => serializeCatalogRevisaoAnotacao(a, viewerKey));
  res.json({ session: serializeCatalogRevisaoSessao(session), mode: link.mode || 'edicao', anotacoes });
});

router.post('/catalogo-revisao-sessoes/public/:token/anotacoes', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'catalogRevisao') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  if (link.mode !== 'edicao') return res.status(403).json({ error: 'Este link não permite marcar correções.' });
  const session = db.get('catalogRevisaoSessoes').find({ id: link.scopeKey }).value();
  if (!session) return res.status(404).json({ error: 'Link inválido ou desativado.' });
  const b = req.body || {};
  const nomeTrim = str(b.nome);
  const setorTrim = str(b.setor);
  if (!nomeTrim) return res.status(400).json({ error: 'Informe seu nome antes de marcar -- fica registrado quem corrigiu.' });
  if (!setorTrim) return res.status(400).json({ error: 'Informe seu setor antes de marcar -- fica registrado quem corrigiu.' });
  const { out, error } = validAnotacaoBody(b, session);
  if (error) return res.status(400).json({ error });
  const authorToken = nanoid();
  const anotacao = Object.assign({
    id: nanoid(),
    sessaoId: session.id,
    autorNome: `${nomeTrim} (${setorTrim}) -- via link externo`,
    autorUserId: null,
    authorToken,
    createdAt: new Date().toISOString(),
    resolvido: false,
    resolvidoEm: null,
    resolvidoPorNome: null,
    resolvidoPorUserId: null,
    reacoes: [],
    respostas: []
  }, out);
  db.get('catalogRevisaoAnotacoes').push(anotacao).write();
  registrarRevisorNaPlanilhaAutomatica(session.id, { viewerKey: `v:${nomeTrim}|${setorTrim}`, nome: nomeTrim, setor: setorTrim });
  logAudit({ user: { id: null, name: `${nomeTrim} (${setorTrim}) -- via link externo` }, entityType: 'catalogoRevisaoAnotacao', entityId: anotacao.id, entityLabel: `página ${anotacao.page}`, action: 'create', details: 'Marcação criada por visitante via link externo.' });
  res.json({ anotacao: serializeCatalogRevisaoAnotacao(anotacao, `v:${nomeTrim}|${setorTrim}`), authorToken });
});

router.delete('/catalogo-revisao-sessoes/public/:token/anotacoes/:anotacaoId', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'catalogRevisao') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  if (link.mode !== 'edicao') return res.status(403).json({ error: 'Este link não permite marcar correções.' });
  const anotacao = db.get('catalogRevisaoAnotacoes').find({ id: req.params.anotacaoId, sessaoId: link.scopeKey }).value();
  if (!anotacao) return res.status(404).json({ error: 'Marcação não encontrada.' });
  if (anotacao.resolvido) return res.status(403).json({ error: 'Esta marcação já foi concluída e não pode mais ser excluída.' });
  const authorToken = str((req.body || {}).authorToken);
  if (!authorToken || authorToken !== anotacao.authorToken) {
    return res.status(403).json({ error: 'Você só pode excluir uma marcação enquanto estiver com a revisão aberta, sem ter fechado a tela.' });
  }
  db.get('catalogRevisaoAnotacoes').remove({ id: req.params.anotacaoId }).write();
  logAudit({ user: { id: null, name: anotacao.autorNome }, entityType: 'catalogoRevisaoAnotacao', entityId: anotacao.id, entityLabel: `página ${anotacao.page}`, action: 'excluir', details: 'Marcação excluída por visitante via link externo.' });
  res.json({ ok: true });
});

router.put('/catalogo-revisao-sessoes/public/:token/anotacoes/:anotacaoId', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'catalogRevisao') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  if (link.mode !== 'edicao') return res.status(403).json({ error: 'Este link não permite marcar correções.' });
  const nomeTrim = str((req.body || {}).nome);
  const setorTrim = str((req.body || {}).setor);
  const viewerKey = (nomeTrim && setorTrim) ? `v:${nomeTrim}|${setorTrim}` : null;
  editarTextoAnotacao(req, res, {
    anotacaoId: req.params.anotacaoId,
    sessaoId: link.scopeKey,
    viewerKey,
    auditUser: { id: null, name: nomeTrim && setorTrim ? `${nomeTrim} (${setorTrim}) -- via link externo` : 'visitante via link externo' },
    auditDetails: 'Marcação editada por visitante via link externo.'
  });
});

// "Joia" e resposta no link externo (visitante, sem login) -- mesma regra
// de identidade usada pra registrar quem corrigiu: nome+setor mandados no
// corpo da requisição (não existe sessão/login aqui pra saber quem é quem).
router.post('/catalogo-revisao-sessoes/public/:token/anotacoes/:anotacaoId/reagir', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'catalogRevisao') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  if (link.mode !== 'edicao') return res.status(403).json({ error: 'Este link não permite marcar correções.' });
  const nomeTrim = str((req.body || {}).nome);
  const setorTrim = str((req.body || {}).setor);
  if (!nomeTrim || !setorTrim) return res.status(400).json({ error: 'Informe seu nome e seu setor antes de reagir.' });
  toggleReacaoAnotacao(req, res, {
    anotacaoId: req.params.anotacaoId,
    sessaoId: link.scopeKey,
    viewerKey: `v:${nomeTrim}|${setorTrim}`,
    viewerNome: `${nomeTrim} (${setorTrim}) -- via link externo`
  });
});

router.post('/catalogo-revisao-sessoes/public/:token/anotacoes/:anotacaoId/respostas', (req, res) => {
  const link = shareLinks.findByToken(req.params.token);
  if (!link || link.resource !== 'catalogRevisao') return res.status(404).json({ error: 'Link inválido ou desativado.' });
  if (link.mode !== 'edicao') return res.status(403).json({ error: 'Este link não permite marcar correções.' });
  const nomeTrim = str((req.body || {}).nome);
  const setorTrim = str((req.body || {}).setor);
  if (!nomeTrim || !setorTrim) return res.status(400).json({ error: 'Informe seu nome e seu setor antes de responder.' });
  addRespostaAnotacao(req, res, {
    anotacaoId: req.params.anotacaoId,
    sessaoId: link.scopeKey,
    viewerKey: `v:${nomeTrim}|${setorTrim}`,
    autorNome: `${nomeTrim} (${setorTrim}) -- via link externo`,
    texto: (req.body || {}).texto
  });
});

module.exports = router;
