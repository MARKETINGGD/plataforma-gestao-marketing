const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { resolveUserName, resolveUserPhoto } = require('../utils/names');
const { alsoInvolvedUserIds, syncLinkedDemandas, mirrorArrayField, mirrorCommentToSiblings, getSiblings, pararCronometrosRodando } = require('../utils/demandCascade');
// 36ª rodada: sincronização de 3 vias Influencers <-> Agendamento <-> Demandas
// (ver utils/tripleSync.js). Seguro exigir aqui -- tripleSync.js não exige
// demandas.js de volta, então não cria require circular.
const { markSocialPostPublished, deleteInfluencerTriad } = require('../utils/tripleSync');
// 109ª rodada, pedido da Raquel: notificação (recado + e-mail) de "pedido
// de ajuste" quando uma demanda entra em "Em Refação" -- primeira
// notificação automática de qualquer tipo neste arquivo. Seguro exigir
// routes/recados.js aqui -- ele não exige demandas.js de volta (mesmo
// cuidado documentado em utils/tripleSync.js acima, pra não criar require
// circular).
const { createAutoRecado } = require('./recados');

const router = express.Router();

// Acompanhamento de Demandas — quadro estilo Trello com uma lista por membro
// da equipe. Qualquer pessoa logada na Plataforma pode usar (criar, mover,
// comentar); não tem permissão por dashboard como Orçamento/Tráfego/Ações/Redes.
//
// Um card pode ser compartilhado com várias pessoas (assigneeIds) — nesse
// caso ele aparece, com os mesmos dados, na lista de cada uma delas. "Status"
// continua existindo como campo do card (não é mais o eixo do quadro) e
// alimenta os contadores da tela Início.
//
// Cada demanda tem um campo `visibility`:
// - 'geral' (padrão): quadro visto por todo mundo — pra analisar as demandas
//   de modo geral, como já era.
// - 'pessoal': só quem criou e quem foi marcado como responsável enxerga —
//   é a área pessoal de cada um, pra organizar as próprias demandas sem
//   aparecer pra quem não foi marcado.

// 92ª rodada, pedido da Raquel: "nos status das demandas adicione tbm: Em
// refação, em revisão" -- 2 status novos, puramente aditivos (não tiram nem
// renomeiam nenhum dos 4 que já existiam). Posição escolhida pra refletir o
// fluxo mais comum (sai de "Em Andamento", passa por revisão, pode voltar
// pra refação, só então vai pra aprovação) -- mas como "Status" é só um
// campo do card (não é mais o eixo do quadro, ver comentário acima), dá pra
// qualquer card pular direto pra qualquer status a qualquer momento, sem
// trava nenhuma de ordem.
// 97ª rodada, pedido da Raquel: "em demandas, no status - adicione a
// Aprovado" -- mais 1 status aditivo, distinto de "Em Aprovação"
// (aprovacao, que é "mandado pra aprovar, esperando resposta"): "Aprovado"
// é o card que JÁ foi aprovado e só falta ser finalizado/publicado. Entra
// depois de "aprovacao" e antes de "concluida", seguindo o mesmo fluxo.
// 158ª rodada, pedido da Raquel: "No menu demandas: add a aopcao de
// Pausado no status das demandas do card, quando ele estiver pausado,
// deve aparecer uma etiqueta nesse card, destacando que esta pausado" --
// mesmo padrão de sempre (92ª/97ª rodadas: Em Revisão/Em Refação/
// Aprovado) pra adicionar um status novo.
const STATUSES = ['a_fazer', 'andamento', 'em_revisao', 'em_refacao', 'aprovacao', 'aprovado', 'pausado', 'concluida'];
const VISIBILITIES = ['geral', 'pessoal'];
// Marca (37ª rodada, pedido da Raquel): opcional -- mostra o ícone da marca
// no início do título do card. Demanda criada automaticamente a partir de
// um agendamento/ação de influencer já vem com isso preenchido sozinha
// (ver createDemandCardsForNewInvolved em routes/socialPosts.js); quem cria
// direto na aba Demandas pode escolher (ou deixar em branco). Mesmos 4
// valores usados em Agendamento (routes/socialPosts.js BRANDS).
const BRANDS = ['debacco', 'ghelplus', 'duranox', 'boutiqueinox'];
// Rede (38ª rodada, pedido da Raquel: "quando a demanda for criada na
// página de demandas, coloque além do ícone da marca, o ícone da rede,
// precisa ter a opção de escolha de rede, porque às vezes são criadas
// demandas de rede ali") -- antes o campo `network` só era preenchido
// sozinho quando a demanda vinha de um agendamento (ver
// createDemandCardsForNewInvolved em routes/socialPosts.js); agora quem
// cria direto na aba Demandas também pode escolher (ou deixar em branco).
// Mesmos valores usados em Agendamento (routes/socialPosts.js PLATFORMS).
const NETWORKS = ['instagram', 'facebook', 'linkedin', 'tiktok', 'youtube', 'pinterest', 'newsletter', 'influencer', 'blog'];
// Recorrência (44ª rodada, pedido da Raquel: "demandas recorrentes hoje só
// suportam recorrência mensal" -- pendência 16 do handoff -- adicionar
// também recorrência DIÁRIA). Antes disso era só um booleano (`recurring`)
// com bounce sempre mensal; agora é uma frequência (`recurrence`), com o
// mesmo comportamento de bounce pras duas (ao concluir, em vez de arquivar,
// o card volta sozinho pra "A Fazer" com a `dueDate` empurrada — só muda
// quanto: 1 mês pra 'mensal', 1 dia pra 'diaria').
//
// Compatibilidade retroativa, sem migração de dados: todo card criado antes
// desta rodada só tem o booleano `recurring` (sem `recurrence` nenhum) —
// `effectiveRecurrence()` abaixo trata `recurring: true` sem `recurrence`
// como 'mensal', exatamente o comportamento que esse card já tinha. Campo
// `recurring` continua sendo gravado (como antes) só por compatibilidade
// com qualquer leitura antiga desse campo — a fonte de verdade a partir de
// agora é `recurrence`.
const RECURRENCE_VALUES = ['none', 'mensal', 'semanal', 'diaria'];
const RECURRENCE_LABEL_PT = { none: 'nenhuma', mensal: 'mensal', semanal: 'semanal', diaria: 'diária' };
function validRecurrence(v) {
  return RECURRENCE_VALUES.includes(v) ? v : null;
}
function effectiveRecurrence(d) {
  if (d && d.recurrence && RECURRENCE_VALUES.includes(d.recurrence)) return d.recurrence;
  return d && d.recurring ? 'mensal' : 'none';
}

// Quem pode ver/editar uma demanda pessoal: quem criou ou quem está marcado.
// Demandas gerais continuam abertas pra qualquer pessoa logada, como antes.
function canAccess(demanda, user) {
  if (demanda.visibility !== 'pessoal') return true;
  return demanda.createdBy === user.id || (demanda.assigneeIds || []).includes(user.id);
}

// ---------- Listas pessoais da Área Pessoal (78ª rodada) ----------
// Pedido da Raquel: "na area pessoal, deve ter a opção de criar listas e
// nomear elas, hoje só tem a opção de criar cards... isso deve valer
// apenas para a area pessoal" — e, no mesmo pedido, a correção de um bug
// relacionado: "quem criou a demanda e marcou o outro colega, não precisa
// ter o card duplicado e uma lista com o nome da pessoa marcada, o card
// deve aparecer na lista pessoal de quem foi marcado e aparecer no card
// de quem marcou, apenas isso" (ver pendência #28 do handoff).
//
// Cada lista pertence a UMA pessoa (`ownerId`) — mesmo quando uma demanda
// pessoal é compartilhada com outra pessoa marcada (`assigneeIds`), as
// listas continuam 100% privadas: a Ana nunca vê o nome das listas da
// Bia, e vice-versa. `personalPlacements` (no próprio documento da
// demanda) é o que resolve isso: é um mapa `{ [userId]: listId }` —
// cada pessoa que organiza esse card no próprio quadro grava a PRÓPRIA
// escolha ali, sem mexer na escolha de mais ninguém. Quem nunca organizou
// aquele card no próprio quadro (o caso mais comum de "fui marcado por
// alguém") cai sozinho na lista padrão da própria pessoa — nunca cria
// lista nova, nunca duplica nada.
function ensureDefaultPersonalList(userId) {
  const existing = db.get('personalLists').value().filter((l) => l.ownerId === userId);
  if (existing.length > 0) return existing.slice().sort((a, b) => a.order - b.order)[0];
  const list = { id: nanoid(), ownerId: userId, name: 'Minhas tarefas', order: Date.now(), createdAt: new Date().toISOString() };
  db.get('personalLists').push(list).write();
  return list;
}

function personalListsFor(userId) {
  ensureDefaultPersonalList(userId);
  return db.get('personalLists').value().filter((l) => l.ownerId === userId).slice().sort((a, b) => a.order - b.order);
}

function personalListIdFor(demanda, userId) {
  const placements = demanda.personalPlacements || {};
  if (placements[userId] && db.get('personalLists').find({ id: placements[userId], ownerId: userId }).value()) {
    return placements[userId];
  }
  return ensureDefaultPersonalList(userId).id;
}

function isOverdue(demanda) {
  if (!demanda.dueDate || demanda.status === 'concluida' || demanda.archived) return false;
  const today = new Date().toISOString().slice(0, 10);
  return demanda.dueDate < today;
}

// Demanda recorrente (15ª rodada): repete todo mês, no mesmo dia da data de
// entrega. Ao marcar como "Concluída", em vez de ficar concluída ela volta
// sozinha pra "A Fazer" com a data empurrada pro mesmo dia do mês seguinte —
// sem criar card novo nem guardar histórico (decisão da Raquel).
function addOneMonthSameDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const targetYear = m === 12 ? y + 1 : y;
  const targetMonth0 = m === 12 ? 0 : m; // já é o mês seguinte, 0-indexado
  const lastDayOfTargetMonth = new Date(targetYear, targetMonth0 + 1, 0).getDate();
  const targetDay = Math.min(d, lastDayOfTargetMonth);
  const mm = String(targetMonth0 + 1).padStart(2, '0');
  const dd = String(targetDay).padStart(2, '0');
  return `${targetYear}-${mm}-${dd}`;
}

// Recorrência diária (44ª rodada): mesmo "bounce", só empurrando 1 dia em
// vez de 1 mês.
function addOneDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + 1);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

// Recorrência semanal (46ª rodada): mesmo "bounce", empurrando 7 dias —
// cai sempre no mesmo dia da semana.
function addOneWeek(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + 7);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function advanceDueDate(dateStr, recurrence) {
  if (recurrence === 'diaria') return addOneDay(dateStr);
  if (recurrence === 'semanal') return addOneWeek(dateStr);
  return addOneMonthSameDay(dateStr);
}

function validUserIds(ids) {
  if (!Array.isArray(ids)) return [];
  const users = db.get('users').value();
  return ids.filter((id) => users.some((u) => u.id === id));
}

// Um único id de usuário válido (30ª rodada: usado pro responsável geral da
// demanda e pro responsável de cada item do checklist) — null/inválido vira
// null, nunca quebra.
function validUserId(id) {
  if (!id) return null;
  const users = db.get('users').value();
  return users.some((u) => u.id === id) ? id : null;
}

function validBrand(brand) {
  return BRANDS.includes(brand) ? brand : null;
}

// 79ª rodada, pedido explícito da Raquel: "deixa a opção de usar mais de
// uma marca no card, em vez de ser so de bacco, ou spo Ghel, poder marcar
// mais de uma" -- o card passou a aceitar 0 ou mais marcas (`brands`,
// array), em vez de só 1 (`brand`, string, usado até aqui). Filtra contra
// a lista de marcas válidas e tira repetido; aceita tanto um array quanto
// um valor solto (compatibilidade com quem ainda mandar `brand` string).
function validBrands(input) {
  const arr = Array.isArray(input) ? input : (input ? [input] : []);
  const seen = new Set();
  const out = [];
  arr.forEach((b) => {
    if (BRANDS.includes(b) && !seen.has(b)) {
      seen.add(b);
      out.push(b);
    }
  });
  return out;
}

// Lê as marcas de uma demanda gravada no banco, migrando "on read" o campo
// antigo (`brand`, string única, de antes da 79ª rodada) pro novo formato
// (`brands`, array) sem precisar rodar nenhuma migração no dado já salvo --
// mesmo espírito das outras migrações "on read" já usadas nesta base
// (postType em routes/socialPosts.js, items de retiradasInternas, etc.).
function brandsOf(d) {
  if (Array.isArray(d.brands)) return d.brands.filter((b) => BRANDS.includes(b));
  if (d.brand && BRANDS.includes(d.brand)) return [d.brand];
  return [];
}

function validNetwork(network) {
  return NETWORKS.includes(network) ? network : null;
}

function validLabelIds(ids) {
  if (!Array.isArray(ids)) return [];
  const labels = db.get('labels').value();
  return ids.filter((id) => labels.some((l) => l.id === id));
}

// 136ª rodada, pedido da Raquel pra verificar o mesmo padrão de perda de
// dado por formulário desatualizado (134ª rodada, Análise de
// Concorrência) em outras telas -- achado em Demandas: o formulário
// principal de edição do card mandava `assigneeIds`/`labelIds` INTEIROS,
// com base no que a tela tinha carregado quando foi ABERTA. Isso tinha um
// efeito diferente do de Concorrência (lá, uma ADIÇÃO feita por outra
// pessoa podia se perder; aqui, era uma REMOÇÃO -- por exemplo, alguém
// clicando em "Sair do card", ver `/:id/leave` abaixo -- podendo ser
// DESFEITA por um salvamento desatualizado de outra pessoa com o
// formulário ainda aberto, fazendo a pessoa que saiu "reaparecer" no
// card). A correção por junção usada na 134ª rodada (preservar o que já
// existe e não foi explicitamente marcado pra remover) não resolve esse
// caso -- ali o problema é uma ADIÇÃO se perder; aqui é uma REMOÇÃO
// concorrente sendo desfeita por alguém que nem sabia que ela tinha
// acontecido.
//
// Em vez de mandar a lista inteira, o formulário agora manda só a
// DIFERENÇA desta edição (quem foi marcado/desmarcado NESTA sessão de
// edição, calculado no front comparando com o que a tela tinha quando foi
// aberta) -- `addedXxxIds`/`removedXxxIds`. O servidor aplica essa
// diferença em cima do estado MAIS ATUAL do banco (nunca da lista que o
// formulário mandou), então: uma adição concorrente de outra pessoa nunca
// se perde (ela não está em `removedIds`, então sobrevive), e uma remoção
// concorrente de outra pessoa (ex.: "Sair do card") nunca é desfeita por
// engano (quem saiu não está no `currentArr` vivo do banco, e como esta
// edição não marcou essa pessoa como `added`, ela não volta).
function applyIdDelta(currentArr, addedArr, removedArr) {
  const current = Array.isArray(currentArr) ? currentArr : [];
  const added = (Array.isArray(addedArr) ? addedArr : []).map((v) => String(v)).filter(Boolean);
  const removed = new Set((Array.isArray(removedArr) ? removedArr : []).map((v) => String(v)).filter(Boolean));
  const base = current.filter((id) => !removed.has(id));
  added.forEach((id) => { if (!base.includes(id)) base.push(id); });
  return base;
}

// Cor de fundo opcional do card (pedido da Raquel, 12ª rodada) — mesma ideia
// das etiquetas coloridas, mas aplicada ao card inteiro em vez de uma tag.
// null/vazio = sem cor (visual padrão de sempre).
function validColor(color) {
  if (!color || typeof color !== 'string') return null;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color : null;
}

// Link opcional da demanda (26ª rodada, pedido da Raquel: "ter onde colocar
// link"). Só valida que é uma string não-vazia depois de aparada — não exige
// http(s):// pra não travar quem cola um link de app interno ou atalho.
function validLink(link) {
  if (link === undefined || link === null) return null;
  const trimmed = String(link).trim();
  return trimmed ? trimmed : null;
}

// Título do checklist (26ª rodada, pedido da Raquel: "opção de dar um
// titulo para o check list"). Vazio/ausente cai no nome padrão de sempre.
function validChecklistTitle(title) {
  const trimmed = (title === undefined || title === null) ? '' : String(title).trim();
  return trimmed || 'Checklist';
}

// Sanitiza uma lista de itens de checklist vinda do cliente ao criar o card
// (26ª rodada: agora dá pra montar o checklist ANTES de salvar o card pela
// primeira vez, então o POST precisa aceitar os itens já montados no
// rascunho). Gera um id novo do servidor pra cada item (nunca confia no id
// que o rascunho local tiver usado) e descarta itens sem texto.
function sanitizeChecklistInput(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((it) => {
      const done = !!(it || {}).done;
      return {
        id: nanoid(),
        text: String((it || {}).text || '').trim(),
        done,
        assigneeId: validUserId((it || {}).assigneeId),
        doneAt: done ? new Date().toISOString() : null,
        // Data de entrega do item (31ª rodada, pedido da Raquel: "adicione a
        // função de por a data de entrega de cada um dos itens de check
        // liste, de forma individual") — opcional, independente da data de
        // entrega do card. Mesmo padrão simples de validação já usado pra
        // dueDate do card inteiro (só aceita string não-vazia ou null).
        dueDate: (it || {}).dueDate || null,
        // De qual marca é este item (79ª rodada, pedido da Raquel: "quando o
        // card tiver mais de uma marca, o checklist deve ter a opção de
        // dizer de qual marca é o check") -- opcional, 1 marca só por item
        // (a tela só mostra esse seletor quando o card TEM mais de 1 marca
        // marcada, mas o campo aceita normalmente mesmo fora desse caso).
        brand: validBrand((it || {}).brand)
      };
    })
    .filter((it) => it.text);
}

// Ordem manual do card dentro das listas do quadro (21ª rodada, pedido da
// Raquel: "os cards dentro das listas devem poder ser mudados de ordem ao
// puxar"). Um número só, não por lista — como um card pode aparecer em mais
// de uma coluna ao mesmo tempo (quando tem vários responsáveis), arrastar
// ele numa coluna reposiciona ele em todas; na prática, quase toda demanda
// tem um responsável só, então isso raramente aparece. Demandas antigas
// (antes dessa rodada) não têm esse campo gravado — pra elas, usa a data de
// criação como posição, o que mantém a ordem de sempre (mais antiga
// primeiro) sem precisar rodar nenhuma migração nos dados já existentes.
function cardOrder(d) {
  return d.order != null ? d.order : new Date(d.createdAt).getTime();
}

// Rótulos em PT do status, usados só pra montar frases legíveis no
// histórico (22ª rodada) — mesmos valores de STATUSES acima.
const STATUS_LABEL_PT = { a_fazer: 'A Fazer', andamento: 'Em Andamento', em_revisao: 'Em Revisão', em_refacao: 'Em Refação', aprovacao: 'Em Aprovação', aprovado: 'Aprovado', pausado: 'Pausado', concluida: 'Concluída' };

// 126ª rodada, pedido da Raquel: "quem faz as aprovações de tudo, é
// sempre a gerente, coordenadora e admin" -- mesmo público já usado em
// `canApprove` (routes/socialPosts.js) e em `approverIds()`
// (utils/aprovacaoPendenteReminders.js); duplicado aqui (não importado)
// pelo mesmo motivo já documentado nesses outros lugares -- são arquivos
// pequenos e independentes, sem relação de require entre eles.
function demandaApproverIds() {
  return db.get('users').value()
    .filter((u) => u.isSuperAdmin || u.cargo === 'gerente' || u.cargo === 'coordenador')
    .map((u) => u.id);
}

// Ordem do checklist dentro do card (125ª rodada, pedido da Raquel: "os check
// list dentro dos cards, precisam sempre ficar em ordem crescente, da data
// de entrega mais próxima para a mais distante"). Compara pela `dueDate` de
// cada item (string "AAAA-MM-DD" do <input type="date">, comparável direto
// como texto). Item sem data de entrega não tem "mais próxima" nenhuma --
// fica sempre depois de todo item com data, mantendo entre si a ordem de
// sempre (criação). `Array.prototype.sort` é estável no Node usado aqui, por
// isso dois itens com a mesma data (ou os dois sem data) não trocam de
// posição entre si.
function compareChecklistByDueDate(a, b) {
  const dueA = (a || {}).dueDate || null;
  const dueB = (b || {}).dueDate || null;
  if (dueA && dueB) return dueA < dueB ? -1 : dueA > dueB ? 1 : 0;
  if (dueA && !dueB) return -1;
  if (!dueA && dueB) return 1;
  return 0;
}

// 158ª rodada, item #122, pedido da Raquel: cronômetro de tempo por
// pessoa dentro do card (checkbox opcional pra ativar -- ver
// PUT /:id/time-tracking abaixo -- e então iniciar/parar). Guardado em
// `d.timeTracking`, um objeto por userId: { enabled, startedAt (ISO,
// só enquanto rodando) , totalSeconds (acumulado, NÃO conta a sessão em
// andamento) }. Esta função calcula, AO VIVO (sem gravar nada), quanto
// tempo já passou de uma sessão em andamento e soma no total -- usada
// tanto no card (serialize() abaixo) quanto no Acompanhamento da Equipe
// e em "Trabalhando agora" (ver GET /trabalhando-agora), sempre a
// mesma fonte de verdade pra não deixar o número divergir entre telas.
function timeTrackingWithElapsed(d) {
  const tt = d.timeTracking || {};
  const out = {};
  Object.keys(tt).forEach((uid) => {
    const entry = tt[uid] || {};
    const running = !!entry.startedAt;
    const liveElapsed = running ? Math.max(0, Math.floor((Date.now() - new Date(entry.startedAt).getTime()) / 1000)) : 0;
    out[uid] = {
      enabled: !!entry.enabled,
      startedAt: entry.startedAt || null,
      totalSeconds: entry.totalSeconds || 0,
      elapsedSeconds: (entry.totalSeconds || 0) + liveElapsed
    };
  });
  return out;
}

function serialize(d, viewerId) {
  // Quando a demanda veio de um agendamento de redes sociais (uma por
  // pessoa marcada como envolvida, ver createDemandCardsForNewInvolved em
  // routes/socialPosts.js), mostra quem mais foi marcado junto no mesmo
  // agendamento (34ª rodada, pedido da Raquel) — sem isso a marcação
  // original só existia "escondida" em cards separados de cada pessoa.
  const alsoInvolvedNames = alsoInvolvedUserIds(d).map((id) => resolveUserName(id, '')).filter(Boolean);
  // 36ª rodada, pedido da Raquel: o card precisa mostrar quem mais está
  // envolvido do MESMO jeito que aparece no Agendamento (fotinho/avatar,
  // não só o nome em texto) -- facilita reconhecer de cara e evitar
  // demanda duplicada pra quem já está marcado em outro card do mesmo
  // agendamento.
  const alsoInvolvedPeople = alsoInvolvedUserIds(d).map((id) => ({
    id, name: resolveUserName(id, ''), photoUrl: resolveUserPhoto(id)
  })).filter((p) => p.name);
  return Object.assign({}, d, {
    assigneeIds: d.assigneeIds || [],
    labelIds: d.labelIds || [],
    color: d.color || null,
    link: d.link || null,
    checklistTitle: d.checklistTitle || 'Checklist',
    // 79ª rodada: `brands` (array, 0+ marcas) é a fonte de verdade a partir
    // de agora -- `brand` (string única) continua devolvido só por
    // compatibilidade com qualquer leitura antiga desse campo (sempre a
    // primeira marca, ou null sem nenhuma).
    brands: brandsOf(d),
    brand: brandsOf(d)[0] || null,
    network: d.network || null,
    // Marca de cada item do checklist (79ª rodada) -- normaliza pra null
    // item que nunca teve esse campo gravado (checklist criado antes desta
    // rodada). Sempre devolvido em ordem crescente de data de entrega (125ª
    // rodada, pedido da Raquel) -- ver compareChecklistByDueDate acima. A
    // ordem gravada no banco continua sendo a de criação (inclusive na
    // cópia espelhada em cada demanda-irmã, via mirrorArrayField); é só
    // esta função, chamada em toda resposta da API, que devolve o checklist
    // já ordenado -- então a tela sempre mostra ordenado, de qualquer
    // demanda do grupo.
    checklist: (d.checklist || []).map((it) => Object.assign({}, it, {
      brand: it.brand || null,
      // 155ª rodada, pedido da Raquel: espaço pra link ou arquivo embaixo
      // de cada item concluído do checklist -- normaliza pra null o item
      // de checklist criado antes desta rodada (nunca teve esses campos).
      attachmentLink: it.attachmentLink || null,
      attachmentFile: it.attachmentFile || null
    })).sort(compareChecklistByDueDate),
    // Responsável geral (30ª rodada, marcação passou a pontuar na 32ª):
    // pontua igual a qualquer outro marcado na demanda — ver GET
    // /reis-do-marketing abaixo.
    responsibleId: d.responsibleId || null,
    // 109ª rodada, pedido da Raquel: "pedido de aprovação em espera a mais
    // de 24 horas (somente para quem aprova)" -- marca desde QUANDO este
    // card está parado no status "Em Aprovação" (ver bloco de transição no
    // PUT /:id abaixo), pra utils/aprovacaoPendenteReminders.js (novo,
    // 109ª rodada) saber quando os 24h se completaram.
    pendingApprovalSince: d.pendingApprovalSince || null,
    // 78ª rodada: em qual lista pessoal ESSA pessoa (quem está pedindo)
    // organiza esse card — só existe de verdade quando visibility ===
    // 'pessoal' e a chamada informou quem está vendo (ver personalListIdFor
    // acima). Sempre null pra demanda do quadro Geral.
    personalListId: (d.visibility === 'pessoal' && viewerId) ? personalListIdFor(d, viewerId) : null,
    // recurrence é a fonte de verdade a partir da 44ª rodada (mensal/
    // diária); `recurring` continua sendo devolvido, recalculado ao vivo,
    // só por compatibilidade com qualquer leitura antiga desse campo.
    recurrence: effectiveRecurrence(d),
    recurring: effectiveRecurrence(d) !== 'none',
    overdue: isOverdue(d),
    order: cardOrder(d),
    alsoInvolvedNames,
    alsoInvolvedPeople,
    // Nome/foto de quem criou, resolvidos ao vivo (20ª/22ª rodada) — ver utils/names.js.
    createdByName: resolveUserName(d.createdBy, d.createdByName),
    createdByPhoto: resolveUserPhoto(d.createdBy),
    files: (d.files || []).map((f) => Object.assign({}, f, {
      uploadedByName: resolveUserName(f.uploadedBy, f.uploadedByName)
    })),
    // 158ª rodada, item #122: ver timeTrackingWithElapsed() acima.
    timeTracking: timeTrackingWithElapsed(d)
  });
}

// Monta uma frase legível descrevendo o que mudou num PUT /:id (22ª
// rodada, pedido da Raquel: o histórico do card deve mostrar "o que foi
// feito, alterado" — não só "atualizado" sem detalhe nenhum). `updates` é
// o mesmo objeto que já vai ser gravado (inclusive depois do ajuste de
// recorrência, se for o caso) — comparado contra o card antes da mudança.
function describeChanges(before, updates) {
  const parts = [];
  if (updates.title !== undefined && updates.title !== before.title) {
    parts.push(`título alterado para "${updates.title}"`);
  }
  if (updates.status !== undefined && updates.status !== before.status) {
    parts.push(`status: ${STATUS_LABEL_PT[before.status] || before.status} → ${STATUS_LABEL_PT[updates.status] || updates.status}`);
  }
  if (updates.dueDate !== undefined && updates.dueDate !== (before.dueDate || null)) {
    parts.push(`data de entrega: ${before.dueDate || 'sem data'} → ${updates.dueDate || 'sem data'}`);
  }
  if (updates.description !== undefined && updates.description !== before.description) {
    parts.push('descrição alterada');
  }
  if (updates.assigneeIds !== undefined) {
    const beforeIds = before.assigneeIds || [];
    const added = updates.assigneeIds.filter((id) => !beforeIds.includes(id));
    const removed = beforeIds.filter((id) => !updates.assigneeIds.includes(id));
    if (added.length) parts.push(`responsável(is) adicionado(s): ${added.map((id) => resolveUserName(id, '?')).join(', ')}`);
    if (removed.length) parts.push(`responsável(is) removido(s): ${removed.map((id) => resolveUserName(id, '?')).join(', ')}`);
  }
  // Correção: histórico não descrevia mudança de rede, marca ou responsável
  // (campos que já existiam no card, só não tinham frase nenhuma aqui) --
  // mesmo padrão das comparações acima (before x updates).
  if (updates.network !== undefined && updates.network !== (before.network || null)) {
    parts.push(`rede: ${before.network || 'nenhuma'} → ${updates.network || 'nenhuma'}`);
  }
  if (updates.brands !== undefined) {
    const beforeBrands = brandsOf(before);
    const addedBrands = updates.brands.filter((b) => !beforeBrands.includes(b));
    const removedBrands = beforeBrands.filter((b) => !updates.brands.includes(b));
    if (addedBrands.length) parts.push(`marca(s) adicionada(s): ${addedBrands.join(', ')}`);
    if (removedBrands.length) parts.push(`marca(s) removida(s): ${removedBrands.join(', ')}`);
  }
  if (updates.responsibleId !== undefined && updates.responsibleId !== (before.responsibleId || null)) {
    const fromName = before.responsibleId ? resolveUserName(before.responsibleId, '?') : 'nenhum';
    const toName = updates.responsibleId ? resolveUserName(updates.responsibleId, '?') : 'nenhum';
    parts.push(`responsável: ${fromName} → ${toName}`);
  }
  if (updates.labelIds !== undefined) {
    const beforeIds = before.labelIds || [];
    const changed = updates.labelIds.length !== beforeIds.length || updates.labelIds.some((id) => !beforeIds.includes(id));
    if (changed) parts.push('etiquetas alteradas');
  }
  if (updates.color !== undefined && updates.color !== (before.color || null)) {
    parts.push('cor do card alterada');
  }
  if (updates.recurrence !== undefined && updates.recurrence !== effectiveRecurrence(before)) {
    parts.push(`recorrência: ${RECURRENCE_LABEL_PT[effectiveRecurrence(before)]} → ${RECURRENCE_LABEL_PT[updates.recurrence]}`);
  }
  if (updates.link !== undefined && updates.link !== (before.link || null)) {
    parts.push(updates.link ? 'link alterado' : 'link removido');
  }
  if (updates.checklistTitle !== undefined && updates.checklistTitle !== (before.checklistTitle || 'Checklist')) {
    parts.push(`checklist renomeado para "${updates.checklistTitle}"`);
  }
  // 105ª rodada: mover entre Quadro Geral <-> Área Pessoal.
  if (updates.visibility !== undefined && updates.visibility !== before.visibility) {
    parts.push(updates.visibility === 'pessoal' ? 'movido para a Área Pessoal' : 'movido para o Quadro Geral');
  }
  return parts.join('; ');
}

const uploadsRoot = path.join(__dirname, '..', 'data', 'uploads', 'demandas');
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(uploadsRoot, req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
// Limite alto pra caber vídeos e arquivos grandes de criativo, não só documentos.
const upload = multer({ storage, limits: { fileSize: 1024 * 1024 * 1024 } }); // 1GB

// Upload de arquivo por ITEM de checklist (155ª rodada, pedido da Raquel:
// "ao clicar no quadradinho do check... deve aparecer em baixo dele um
// espaço para colocar link ou arquivo, referente aquel check concluido")
// -- pasta própria por item, dentro da pasta de uploads da própria
// demanda; nunca mistura com os arquivos "do card" (`/:id/files` acima),
// porque aqui é 1 arquivo por ITEM -- upload novo SUBSTITUI o anterior
// desse mesmo item ("um espaço", não uma lista que só soma).
const checklistItemStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(uploadsRoot, req.params.id, 'checklist', req.params.itemId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
const uploadChecklistItemFile = multer({ storage: checklistItemStorage, limits: { fileSize: 1024 * 1024 * 1024 } }); // 1GB, mesmo limite do upload de arquivos do card

function findOr404(req, res) {
  const demanda = db.get('demandas').find({ id: req.params.id }).value();
  if (!demanda) {
    res.status(404).json({ error: 'Demanda não encontrada.' });
    return null;
  }
  if (!canAccess(demanda, req.user)) {
    res.status(403).json({ error: 'Essa demanda é pessoal e você não foi marcado nela.' });
    return null;
  }
  return demanda;
}

router.get('/', requireAuth, (req, res) => {
  const archived = req.query.archived === 'true';
  const scope = req.query.scope === 'pessoal' ? 'pessoal' : 'geral';
  const all = db.get('demandas').value().filter((d) => !!d.archived === archived);
  const filtered = scope === 'geral'
    ? all.filter((d) => d.visibility !== 'pessoal')
    : all.filter((d) => d.visibility === 'pessoal' && canAccess(d, req.user));
  res.json({ demandas: filtered.map((d) => serialize(d, req.user.id)) });
});

// Histórico do quadro geral inteiro (22ª rodada, pedido da Raquel: "no
// quadro geral, ao lado de ver arquivadas, deve ter o histórico... podemos
// ver tudo que foi feito no quadro"). Fica ANTES de "GET /:id/history" por
// segurança de rota (mesmo cuidado do "PUT /reorder" acima), mesmo não
// havendo hoje nenhuma "GET /:id" que colidisse.
//
// Só entram ações marcadas como 'geral' no momento em que aconteceram
// (campo `visibility` gravado pelo logAudit desde esta rodada, via
// `meta`) — ações de demandas pessoais nunca aparecem aqui, e ações de
// antes desta rodada (que não têm essa marcação) também ficam de fora, de
// propósito: sem a marcação não dá pra garantir que não é uma demanda
// pessoal de alguém, e privacidade vem na frente de completude aqui.
router.get('/history', requireAuth, (req, res) => {
  const entries = db.get('auditLog').value()
    .filter((e) => e.entityType === 'demanda' && e.visibility === 'geral')
    .slice()
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    .slice(0, 300)
    .map((e) => ({
      id: e.id,
      entityId: e.entityId,
      entityLabel: e.entityLabel,
      action: e.action,
      details: e.details || '',
      createdAt: e.createdAt,
      userName: resolveUserName(e.userId, e.username),
      userPhoto: resolveUserPhoto(e.userId)
    }));
  res.json({ history: entries });
});

// Contadores usados no resumo da tela Início — só conta o quadro geral
// (demandas pessoais não entram nos números públicos da tela Início).
//
// 61ª rodada, pedido da Raquel: "na tela de início, onde aparece os
// resumos, ao clicar deve mostrar os dados: Demandas atrasadas, em
// andamento, em aprovação, concluídas (mostrar quais são as demandas)" --
// além dos contadores de sempre (que continuam do mesmo jeito, ninguém
// mais depende só deles), devolve também a listinha enxuta de cada
// categoria, já pronta pra tela Início listar ao clicar e depois abrir o
// card certo (usa o mesmo `id` que o quadro geral já usa).
router.get('/summary', requireAuth, (req, res) => {
  const all = db.get('demandas').value().filter((d) => !d.archived && d.visibility !== 'pessoal');
  // 92ª rodada: precisa inicializar as chaves dos 2 status novos aqui --
  // sem isso, `summary[d.status] += 1` logo abaixo viraria NaN pra card
  // em "Em Revisão"/"Em Refação" (a tela Início continua só mostrando as
  // 4 barras de sempre, ver loadHome() no app.js, mas o número por trás
  // não pode quebrar por causa disso). 97ª rodada: mesma lógica pro status
  // novo "aprovado".
  // Correção de bug (158ª rodada): faltava a chave `pausado` aqui --
  // `STATUSES` (linha ~59) já incluía esse status desde que o "Pausado"
  // foi adicionado, mas esses dois objetos nunca foram atualizados. Toda
  // vez que existisse QUALQUER demanda com status 'pausado', o
  // `lists[d.status].push(...)` lá embaixo quebrava com "Cannot read
  // properties of undefined (reading 'push')" -- e como é um forEach
  // sobre TODAS as demandas, isso derrubava o /summary inteiro (erro
  // 500), fazendo o resumo de Demandas da tela Início sumir pra
  // QUALQUER pessoa, não só pra quem tinha a demanda pausada.
  const summary = { a_fazer: 0, andamento: 0, em_revisao: 0, em_refacao: 0, aprovacao: 0, aprovado: 0, pausado: 0, concluida: 0, atrasada: 0 };
  const lists = { a_fazer: [], andamento: [], em_revisao: [], em_refacao: [], aprovacao: [], aprovado: [], pausado: [], concluida: [], atrasada: [] };
  const toLite = (d) => ({
    id: d.id,
    title: d.title,
    dueDate: d.dueDate || null,
    brands: brandsOf(d),
    network: d.network || null,
    assigneeNames: (d.assigneeIds || []).map((id) => resolveUserName(id, '')).filter(Boolean)
  });
  all.forEach((d) => {
    if (STATUSES.includes(d.status)) { summary[d.status] += 1; lists[d.status].push(toLite(d)); }
    if (isOverdue(d)) { summary.atrasada += 1; lists.atrasada.push(toLite(d)); }
  });
  res.json({ summary, lists });
});

// "REIS DO MARKETING" (28ª/30ª/32ª rodada, pedido da Raquel) — ranking de
// quem mais concluiu demandas NESTE mês, pra mostrar na tela Início com
// foto e coroa pro 1º lugar.
//
// 32ª rodada: regra de pontuação reescrita do zero, a pedido explícito da
// Raquel (substitui a regra "só o checklist conta quando existe" da 30ª
// rodada). Agora são DUAS fontes de ponto, que somam entre si (não são mais
// exclusivas uma da outra):
//
// 1) Card inteiro marcado como concluído neste mês (usando `updatedAt`,
//    como sempre): pontua todo mundo marcado no card (`assigneeIds`) E
//    o "responsável geral" (`responsibleId`), se tiver um marcado — cada
//    pessoa só 1 ponto por essa conclusão, mesmo que ela seja ao mesmo
//    tempo marcada E responsável geral (não pontua em dobro pelo mesmo
//    evento). Não importa quem foi que marcou como concluído.
// 2) Cada item de checklist concluído neste mês (usando `doneAt`, gravado
//    no PUT do item): pontua 1 ponto pra quem está marcado nesse item —
//    isso agora vale SEMPRE que o item tiver responsável e tiver sido
//    concluído no mês, independente do card (inteiro) estar concluído ou
//    não, e independente da pontuação em (1).
//
// Quem CRIOU o card não ganha ponto só por isso — só pontua se também se
// enquadrar em (1) ou (2) (estiver marcado no card, for o responsável
// geral, ou estiver marcado em algum item de checklist concluído), porque
// `addPoint` só é chamado pros ids que vêm de `assigneeIds`/`responsibleId`/
// `assigneeId` do item — nunca pro `createdBy` diretamente.
//
// 31ª rodada (mantido): quem tem cargo "Gerente" ou "Coordenador(a)" some
// do gráfico e não pontua de jeito nenhum, por nenhuma das duas fontes.
//
// 36ª rodada, pedido da Raquel: demanda RECORRENTE agora pontua pela fonte
// (1) também -- antes ficava de fora, porque ao marcar como concluída ela
// volta sozinha pra "A Fazer" na mesma gravação (ver PUT /:id acima) e
// nunca ficava parada em status 'concluida', que era o que a fonte (1)
// checava. Resolvido com um campo `lastCompletedAt`, gravado no momento
// exato da conclusão e que sobrevive ao "bounce" de volta pra "A Fazer" --
// a fonte (1) agora olha pra esse campo, não pro status atual. A fonte
// (2), por usar `doneAt` do item, nunca teve essa limitação.
//
// 36ª rodada também: demanda ARQUIVADA agora continua pontuando (antes
// era ignorada por inteiro) -- desde que a conclusão em si (`lastCompletedAt`)
// tenha caído dentro do mês. Arquivar é só uma forma de tirar do quadro
// ativo, não deveria apagar ponto já ganho.
//
// 33ª rodada, pedido da Raquel: demanda do quadro PESSOAL (visibility
// 'pessoal') agora TAMBÉM pontua — antes só o quadro geral contava (mesmo
// filtro usado no /summary, que continua só-geral porque aquele card é
// especificamente sobre o quadro geral). Aqui no ranking não faz mais essa
// distinção: pontua igual, venha de onde vier.
//
// 39ª rodada, pedido da Raquel: "quando finalizamos um card que não é do
// mês vigente, ele não deve pontuar". Antes, as duas fontes só olhavam pra
// quando a conclusão aconteceu (`lastCompletedAt`/`doneAt`) — um card com
// entrega de AGOSTO, concluído com atraso em SETEMBRO, pontuava pra
// setembro do mesmo jeito que um card que era mesmo de setembro. Agora as
// duas fontes também exigem que a DATA DE ENTREGA (do card, fonte 1, ou do
// item do checklist, fonte 2) caia no mesmo mês da conclusão — só assim
// conta como "do mês vigente". Card/item SEM data de entrega continua
// pontuando normalmente (sem data, não dá pra dizer que "não é do mês
// vigente" — não fica de fora).
//
// Card RECORRENTE precisa de um campo à parte pra isso: a `dueDate` dele
// já é empurrada pro mês seguinte NA MESMA gravação em que é concluído
// (ver "PUT /:id" abaixo), então na hora que essa rota lê o card, o campo
// `dueDate` já não é mais a data de entrega que estava valendo quando ele
// foi concluído — é a da PRÓXIMA ocorrência. Por isso o `lastCompletedAt`
// agora vem acompanhado de `lastCompletedDueDate` (gravado no mesmo
// instante, com a data de entrega que valia ANTES do empurrão), e é esse
// campo que essa rota usa pra checar o mês — não a `dueDate` atual.
//
// Retroativo: como o cálculo é sempre ao vivo (não é um placar guardado),
// o ajuste já vale sozinho pra qualquer conclusão já registrada. A única
// ressalva é card RECORRENTE concluído ANTES desta rodada: esses não têm
// `lastCompletedDueDate` gravado (campo novo), então caem no fallback
// abaixo (usa a `dueDate` atual) — que pra card recorrente já vai estar
// um mês à frente da que valia na conclusão. Não afeta o card comum (não
// recorrente), cuja `dueDate` nunca muda sozinha.
//
// Importante: essa rota calcula tudo na hora, direto dos dados atuais —
// não é um placar guardado à parte. Então já vale automaticamente pra
// toda demanda concluída neste mês até agora e pra qualquer uma concluída
// daqui pra frente, sem precisar de nenhuma migração.
router.get('/reis-do-marketing', requireAuth, (req, res) => {
  const ym = new Date().toISOString().slice(0, 7); // 'YYYY-MM'
  const excludedIds = new Set(
    db.get('users').value()
      .filter((u) => u.cargo === 'gerente' || u.cargo === 'coordenador')
      .map((u) => u.id)
  );
  const counts = {};
  function addPoint(id) { if (id && !excludedIds.has(id)) counts[id] = (counts[id] || 0) + 1; }
  // "É do mês vigente?" — sem data de entrega, conta (não dá pra dizer
  // que não é do mês); com data, só conta se ela cair no mesmo mês `ym`
  // da conclusão que estamos somando.
  function isMesVigente(dueDate) {
    return !dueDate || dueDate.slice(0, 7) === ym;
  }
  db.get('demandas').value().forEach((d) => {
    // 78ª rodada, pedido explícito da Raquel: demanda da Área Pessoal
    // (visibility 'pessoal') deixa de pontuar -- reverte a decisão da 33ª
    // rodada ("pontua igual, venha de onde vier"). Só o Quadro Geral
    // conta a partir de agora.
    if (d.visibility === 'pessoal') return;
    // 36ª rodada, pedido da Raquel: demanda arquivada continua pontuando,
    // desde que a conclusão em si tenha acontecido dentro do mês --
    // arquivar é só "tirar do quadro ativo", não deveria zerar ponto já
    // ganho. (Antes, `if (d.archived) return;` tirava a demanda inteira da
    // contagem, inclusive a fonte 1 abaixo.)
    //
    // (1) card inteiro concluído neste mês -- usa `lastCompletedAt` (36ª
    // rodada) em vez de `status === 'concluida' && updatedAt`: pontua
    // igual pra demanda comum (que fica parada em 'concluida') e pra
    // demanda RECORRENTE (que volta sozinha pra 'a_fazer' na mesma hora,
    // então nunca fica parada em 'concluida' -- antes disso, recorrente
    // nunca pontuava por essa fonte). Marcados + responsável geral, sem
    // duplicar ponto pra quem for as duas coisas ao mesmo tempo.
    //
    // 39ª rodada: só pontua se a data de entrega que valia na conclusão
    // (`lastCompletedDueDate`; card de antes desta rodada cai no fallback
    // pra `dueDate` atual) também for desse mesmo mês -- card sem nenhuma
    // data de entrega continua pontuando normalmente.
    if (d.lastCompletedAt && d.lastCompletedAt.slice(0, 7) === ym) {
      const dueDateNaConclusao = d.lastCompletedDueDate !== undefined ? d.lastCompletedDueDate : d.dueDate;
      if (isMesVigente(dueDateNaConclusao)) {
        const pontuamNesseCard = new Set(d.assigneeIds || []);
        if (d.responsibleId) pontuamNesseCard.add(d.responsibleId);
        pontuamNesseCard.forEach(addPoint);
      }
    }
    // (2) itens de checklist concluídos neste mês -- 1 ponto por item, à
    // parte da pontuação do card (soma, não substitui). 39ª rodada: mesma
    // regra do mês vigente, usando a data de entrega do PRÓPRIO item (o
    // item não tem recorrência, então não precisa de campo separado --
    // `dueDate` do item nunca é empurrada sozinha).
    (d.checklist || []).forEach((it) => {
      if (it.assigneeId && it.done && it.doneAt && it.doneAt.slice(0, 7) === ym && isMesVigente(it.dueDate)) {
        addPoint(it.assigneeId);
      }
    });
  });
  res.json({ month: ym, counts, excludedIds: Array.from(excludedIds) });
});

// 158ª rodada, item #121, pedido da Raquel: mostrar quantos pontos cada
// ação gerou dentro do Acompanhamento da Equipe. Reaproveita a mesma
// regra de pontuação do REIS DO MARKETING (GET /reis-do-marketing acima:
// 1 ponto pelo card concluído -- marcados + responsável geral, sem
// duplicar quem for os dois -- mais 1 ponto por item de checklist
// concluído, excluindo sempre gerente/coordenador).
//
// AJUSTE (158ª rodada, nova pedida da Raquel): a versão original desta
// função (até o commit anterior) não tinha NENHUM recorte de data --
// contava tudo que já tinha sido concluído algum dia, confiando que quem
// chamava (`GET /team-report`, via `matchesPeriodAndBrand`) já tinha
// filtrado as demandas por período antes. O problema: esse filtro de
// período filtra pela data de CRIAÇÃO da demanda, não pela data de
// CONCLUSÃO -- então uma demanda criada em outubro mas concluída em
// novembro contava (ou não) os pontos de novembro de um jeito que nunca
// batia com o Reis do Marketing (que sempre olha a data de CONCLUSÃO do
// mês vigente). Pedido literal da Raquel: "quero que o relatorio, ao
// puxar na data do mes de vigencia, os pontos batam com o grafico".
//
// Essa função agora recebe `from`/`to` (os mesmos parâmetros de período
// da tela) e generaliza a MESMA regra do Reis do Marketing (que é fixa no
// mês vigente) pra um período qualquer: só pontua concluções (de card ou
// de item de checklist) cuja DATA DE CONCLUSÃO caia dentro de
// `from`/`to`. Sem período nenhum selecionado (from/to vazios), mantém o
// comportamento de sempre: conta tudo que já foi concluído algum dia.
//
// CORREÇÃO (158ª rodada, mesma conversa): a 1ª versão desta função exigia
// que a data de entrega TAMBÉM caísse dentro do `from`/`to` escolhido --
// igual ao Reis do Marketing só quando o período escolhido for o mês
// INTEIRO certinho (dia 1 ao último dia). Mas um período PARCIAL do mês
// vigente (ex.: "01/11 até hoje", bem comum de se digitar sem reparar que
// o mês ainda não acabou) rejeitava uma entrega marcada pra mais tarde no
// MESMO mês (ex.: concluída dia 20, com entrega dia 28) -- ponto que o
// Reis do Marketing CONTA (mesmo mês = `ym`), mas que o período parcial
// FICAVA DE FORA (28 > "até" 24), fazendo o relatório ficar sempre menor
// que o gráfico (achado pela Raquel com os dados reais da Anelize: 76 no
// relatório contra 84 no Reis do Marketing). `mesBate` abaixo resolve
// isso comparando a entrega com o MÊS DA PRÓPRIA CONCLUSÃO daquele evento
// (não mais com o from/to escolhido) -- exatamente o que `isMesVigente`
// do Reis do Marketing já fazia, só que usando sempre o mês de "agora";
// aqui generalizado pra funcionar com QUALQUER período, inclusive parcial
// ou nenhum. `from`/`to` agora só decidem quais conclusões ENTRAM na
// soma (a janela de tempo que a Raquel escolheu olhar) -- não mexem mais
// na regra de "a entrega bateu com o mês" em si.
//
// Quando `filterUserId` está definido (coordenadora clicou numa pessoa
// específica no resumo), só pontua o que for atribuído A ELA; sem pessoa
// escolhida (lista mista de todo mundo), soma os pontos de todo mundo que
// participou daquela ação específica.
function pontosDaAcaoNoPeriodo(d, filterUserId, excludedIds, from, to) {
  function dentroDoPeriodo(dataStr) {
    if (!dataStr) return false;
    const dia = dataStr.slice(0, 10);
    if (from && dia < from) return false;
    if (to && dia > to) return false;
    return true;
  }
  // "Mês vigente" por evento -- a entrega só precisa bater com o mês da
  // PRÓPRIA conclusão (não com o from/to escolhido na tela). Sem data de
  // entrega, conta sempre (mesma regra de sempre).
  function mesBate(dataConclusao, dueDate) {
    if (!dueDate) return true;
    return dueDate.slice(0, 7) === dataConclusao.slice(0, 7);
  }
  let pontos = 0;
  if (d.lastCompletedAt && dentroDoPeriodo(d.lastCompletedAt)) {
    const dueDateNaConclusao = d.lastCompletedDueDate !== undefined ? d.lastCompletedDueDate : d.dueDate;
    if (mesBate(d.lastCompletedAt, dueDateNaConclusao)) {
      const pontuamNesseCard = new Set(d.assigneeIds || []);
      if (d.responsibleId) pontuamNesseCard.add(d.responsibleId);
      pontuamNesseCard.forEach((id) => {
        if (!id || excludedIds.has(id)) return;
        if (filterUserId && id !== filterUserId) return;
        pontos += 1;
      });
    }
  }
  (d.checklist || []).forEach((it) => {
    if (!(it.assigneeId && it.done && it.doneAt)) return;
    if (!dentroDoPeriodo(it.doneAt)) return;
    if (!mesBate(it.doneAt, it.dueDate)) return;
    if (excludedIds.has(it.assigneeId)) return;
    if (filterUserId && it.assigneeId !== filterUserId) return;
    pontos += 1;
  });
  return pontos;
}

// 158ª rodada (correção, 2º ajuste -- bug reportado pela Raquel com dado
// real: "41 no resumo, só 21 somando a listagem da Eduarda"): card
// "envolve" uma pessoa se ela está marcada no card (`assigneeIds`), OU é
// a RESPONSÁVEL GERAL (`responsibleId`), OU tem pelo menos 1 item de
// checklist com `assigneeId` dela -- mesmo critério que
// `pontosDaAcaoNoPeriodo` usa pra decidir quem pontua (ver
// `pontuamNesseCard.add(d.responsibleId)` logo acima), reaproveitado
// aqui pro filtro da listagem detalhada (ver uso em GET /team-report).
//
// O `responsibleId` faltava aqui porque, pra demanda-irmã de um
// agendamento (`isSiblingGroup`, ver PUT /:id abaixo), o responsável
// pode ser QUALQUER pessoa (representa "quem é responsável pelo
// material inteiro", não precisa estar marcada NESSE card específico) --
// então uma pessoa podia ser responsável geral de várias demandas-irmãs
// de OUTRAS pessoas (cada uma com só a outra pessoa em `assigneeIds`),
// ganhando ponto por cada uma (contado certo no resumo), mas esses
// cards inteiros sumiam da listagem dela (só olhava `assigneeIds`/
// checklist), derrubando a soma visível bem abaixo do resumo.
function cardEnvolve(d, id) {
  if ((d.assigneeIds || []).includes(id)) return true;
  if (d.responsibleId === id) return true;
  return (d.checklist || []).some((it) => it.assigneeId === id);
}

// 158ª rodada, item #122: soma o tempo (em segundos) rastreado nesta
// ação -- sem filtro de pessoa, soma todo mundo que tem alguma sessão
// (atual ou acumulada) registrada; com `filterUserId`, só a dela. Mesma
// fonte de verdade de timeTrackingWithElapsed() (perto de serialize()
// acima) -- nunca recalcula o "ao vivo" de outro jeito, pra não divergir
// do que o próprio card mostra.
function tempoDaAcao(d, filterUserId) {
  const tt = timeTrackingWithElapsed(d);
  let total = 0;
  Object.keys(tt).forEach((uid) => {
    if (filterUserId && uid !== filterUserId) return;
    total += tt[uid].elapsedSeconds;
  });
  return total;
}

// "Trabalhando agora" (158ª rodada, item #122) -- pedido da Raquel: "Na
// tela Início, abaixo do gráfico Reis do Marketing: mostrar em tempo
// real em que cada membro está trabalhando agora (demanda com status
// 'andamento') -- foto + nome da demanda, e se tiver cronômetro
// rodando, o tempo decorrido também." Visível a QUALQUER pessoa logada,
// sem restrição (mesma regra de sempre do Reis do Marketing, que também
// aparece pra todo mundo na Início) -- só NÃO mostra quem tem cargo
// gerente/coordenador (mesma exclusão de sempre: são quem acompanha,
// não quem é acompanhado).
//
// Quando uma pessoa está marcada em mais de 1 demanda 'andamento' ao
// mesmo tempo (comum nesta Plataforma), não dá pra saber com certeza
// qual delas é "a de agora" -- decisão: se ela tiver um cronômetro
// rodando em alguma dessas demandas, é essa (sinal mais forte de
// atividade real); sem nenhum cronômetro rodando, mostra a demanda
// 'andamento' mais recentemente atualizada dela, com um aviso de quantas
// outras ficaram de fora da contagem (`outrasCount`).
router.get('/trabalhando-agora', requireAuth, (req, res) => {
  // 158ª rodada, pedido literal da Raquel: "Coordenadora e Gerente tbm
  // devem aparecer no trabalhando agora." -- diferente do Reis do
  // Marketing e do Acompanhamento da Equipe (que de propósito continuam
  // excluindo gerência: lá é "quem está sendo acompanhado/pontuado"), aqui
  // é só "quem está trabalhando agora", sem distinção de cargo -- por
  // isso NÃO reaproveita o filtro managementIds usado nos outros
  // endpoints deste arquivo.
  //
  // Correção (158ª rodada, 2º ajuste -- bug reportado pela Raquel: "tem
  // um cronômetro rodando e aparece no relatório, mas ele não aparece
  // ... na tela inicial, como havíamos combinado"): ligar o cronômetro
  // (PUT/POST /:id/time-tracking*) NUNCA exigiu status === 'andamento'
  // -- dá pra rastrear tempo numa demanda "A Fazer", "Em Aprovação" etc.
  // Mas este endpoint só olhava pra demandas com status EXATAMENTE
  // 'andamento', então um cronômetro rodando de verdade em qualquer
  // outro status ficava invisível aqui (mesmo aparecendo certinho no
  // tempo total do Acompanhamento da Equipe, que não tem esse filtro).
  // Agora: cronômetro rodando é sinal suficiente de "trabalhando agora"
  // por si só, em QUALQUER status (exceto demanda pessoal) -- o filtro
  // por status 'andamento' continua existindo como critério de
  // DESEMPATE/fallback pra quem não tem nenhum cronômetro rodando.
  const teamUsers = db.get('users').value();
  // 158ª rodada, item #122, 5º ajuste: exclui demanda arquivada daqui
  // (defesa extra, além de pararCronometrosRodando() nos 4 pontos onde uma
  // demanda vira arquivada/concluída, e da migração retroativa em
  // utils/migratePararCronometrosArquivados158.js) -- assim, mesmo que
  // algum caminho futuro esqueça de parar o cronômetro, uma demanda já
  // arquivada NUNCA aparece aqui de novo.
  const minhasVisiveis = db.get('demandas').value().filter((d) => d.visibility !== 'pessoal' && !d.archived);
  const emAndamento = minhasVisiveis.filter((d) => d.status === 'andamento');

  const rows = [];
  teamUsers.forEach((u) => {
    const comCronometroRodando = minhasVisiveis.find((d) => {
      if (!(d.assigneeIds || []).includes(u.id)) return false;
      const tt = (d.timeTracking || {})[u.id];
      return !!(tt && tt.startedAt);
    });
    const minhasAndamento = emAndamento.filter((d) => (d.assigneeIds || []).includes(u.id));
    if (!comCronometroRodando && minhasAndamento.length === 0) return;
    const escolhida = comCronometroRodando || minhasAndamento.slice().sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0];
    const ttEscolhida = timeTrackingWithElapsed(escolhida)[u.id];
    const timerRunning = !!(ttEscolhida && ttEscolhida.startedAt);
    // outrasCount conta as OUTRAS demandas 'Em Andamento' dela, sem contar
    // a escolhida -- se a escolhida veio do cronômetro (e não estava no
    // conjunto `emAndamento`, por ter outro status), nenhuma delas é "a
    // mesma", então não subtrai 1.
    const minhasAndamentoIds = new Set(minhasAndamento.map((d) => d.id));
    const outrasCount = minhasAndamentoIds.size - (minhasAndamentoIds.has(escolhida.id) ? 1 : 0);
    rows.push({
      userId: u.id,
      userName: u.name || u.username,
      photoUrl: u.photoUrl || null,
      demandaId: escolhida.id,
      demandaTitle: escolhida.title,
      timerRunning,
      elapsedSeconds: timerRunning ? ttEscolhida.elapsedSeconds : null,
      outrasCount
    });
  });
  res.json({ rows });
});

// ---------- Acompanhamento da Equipe (77ª rodada) ----------
// Pedido literal da Raquel: "quero poder pegar relatórios de cada pessoa
// da equipe, somente eu (coordenadora) e a gerente teremos acesso, queremos
// saber o que foi feito, a data de inicio, data de entrega e quantas
// pessoas estavam envolvidas. Se teve link ou doc, quero ter acesso tbm."
// Depois confirmado: quer ver TODO status (já feito, em andamento, em
// atraso), "data de início" = data de criação da demanda, e ela mesma
// acumula os dois papéis (coordenadora E admin da Plataforma).
//
// Mesma regra de acesso já usada pra aprovar/reprovar na Prévia do Feed
// (`canApprove` em routes/socialPosts.js) -- admin da Plataforma OU cargo
// gerente/coordenador. Duplicada aqui (não importada) pelo mesmo motivo de
// sempre nesta base: evitar um require cruzado entre rotas que não têm
// mais nada a ver uma com a outra.
function canViewTeamReport(req) {
  if (req.user.role === 'super_admin') return true;
  const user = db.get('users').find({ id: req.user.id }).value();
  return !!user && (user.cargo === 'gerente' || user.cargo === 'coordenador');
}

// 112ª rodada, pedido da Raquel: "em demandas, só quem pode trocar a data
// de entrega é o admin, coordenador ou gerente." Mesma regra de acesso já
// usada em canViewTeamReport/canApprove (admin da Plataforma OU cargo
// gerente/coordenador) -- duplicada aqui (não reaproveitada) pelo mesmo
// motivo de sempre nesta base: evitar acoplar checagens de pontos
// diferentes do arquivo. Vale só pra TROCAR manualmente a data de entrega
// de um card já existente (PUT /:id) -- não restringe definir a data na
// CRIAÇÃO do card (POST), nem o avanço automático de `dueDate` quando um
// card recorrente é concluído (isso é o sistema empurrando a data
// sozinho, não alguém "trocando" ela).
function canChangeDueDate(req) {
  if (req.user.role === 'super_admin') return true;
  const user = db.get('users').find({ id: req.user.id }).value();
  return !!user && (user.cargo === 'gerente' || user.cargo === 'coordenador');
}

const TEAM_REPORT_STATUS_VALUES = STATUSES.concat(['atrasada']);

// "Atrasada" tem prioridade sobre o status de verdade do card pra fins
// deste relatório -- mesmo espírito do badge vermelho já usado no quadro
// geral (ver isOverdue acima): um card "Em Andamento" que já passou da
// data de entrega conta como atrasado aqui, não como "em andamento".
function teamReportStatusKey(d) {
  return isOverdue(d) ? 'atrasada' : d.status;
}

router.get('/team-report', requireAuth, (req, res) => {
  if (!canViewTeamReport(req)) {
    return res.status(403).json({ error: 'Essa área é restrita à coordenação/gerência.' });
  }
  const { userId, status, from, to, brand } = req.query;
  const statusFilter = TEAM_REPORT_STATUS_VALUES.includes(status) ? status : null;
  const brandFilter = BRANDS.includes(brand) ? brand : null;

  // Mesma exclusão do REIS DO MARKETING (ver GET /reis-do-marketing acima):
  // gerente/coordenador são quem ACOMPANHA este relatório, não quem está
  // sendo acompanhado -- ficam de fora da lista de "pessoas da equipe".
  const managementIds = new Set(
    db.get('users').value()
      .filter((u) => u.cargo === 'gerente' || u.cargo === 'coordenador')
      .map((u) => u.id)
  );
  const teamUsers = db.get('users').value().filter((u) => !managementIds.has(u.id));

  const allDemandas = db.get('demandas').value();
  // Correção (privacidade): demanda da Área Pessoal (visibility 'pessoal')
  // não pode entrar neste relatório -- mesma exclusão já aplicada em TODOS
  // os outros endpoints deste arquivo (GET /, GET /reis-do-marketing, etc.,
  // ver comentário "78ª rodada" em GET /reis-do-marketing acima). Usada
  // tanto no resumo por pessoa (`mine`, abaixo) quanto na lista detalhada
  // (`detail`, mais abaixo).
  const allDemandasVisiveis = allDemandas.filter((d) => d.visibility !== 'pessoal');

  // Período (`from`/`to`) e marca filtram a lista detalhada -- são "qual
  // fatia de tempo/marca estamos olhando" (por data de CRIAÇÃO da
  // demanda). Pessoa e status filtram só a lista detalhada -- o resumo
  // por pessoa já mostra a composição por status de cada uma, então
  // escolher 1 status ali esconderia justamente a comparação que o
  // resumo serve pra mostrar.
  //
  // AJUSTE (158ª rodada): o resumo por pessoa (totals, abaixo) deixou de
  // usar este filtro de período -- Raquel reportou que o total de
  // demandas "a fazer"/"em andamento" de uma pessoa ficava bem menor que
  // a realidade sempre que um período ficava selecionado (às vezes sem
  // ela nem perceber, já que o filtro não se limpa sozinho ao trocar de
  // tela). Status "a fazer"/"andamento"/etc é um fato do AGORA da
  // demanda -- não faz sentido escondê-lo filtrando pela data em que a
  // demanda foi CRIADA. `matchesBrandOnly` abaixo é usado pro resumo (só
  // marca, sem período); `matchesPeriodAndBrand` continua existindo pra
  // tudo que já fazia sentido ser "por período" antes (lista detalhada,
  // tempo rastreado).
  function matchesBrandOnly(d) {
    // 79ª rodada: card pode ter mais de uma marca marcada -- filtrar por
    // "De Bacco" também tem que achar um card marcado De Bacco+GhelPlus,
    // não só o que é De Bacco sozinho.
    if (brandFilter && !brandsOf(d).includes(brandFilter)) return false;
    return true;
  }
  function matchesPeriodAndBrand(d) {
    if (from && (!d.createdAt || d.createdAt.slice(0, 10) < from)) return false;
    if (to && (!d.createdAt || d.createdAt.slice(0, 10) > to)) return false;
    return matchesBrandOnly(d);
  }

  // 158ª rodada, 3º ajuste: a lista detalhada ("Demandas") ainda usava
  // `matchesPeriodAndBrand` (filtro por data de CRIAÇÃO), mesmo depois de
  // `pontosNoPeriodo` (resumo) e o `pontos` de cada linha já terem sido
  // corrigidos pra usar a data de CONCLUSÃO (ver comentários de
  // `pontosDaAcaoNoPeriodo` acima). Resultado: uma demanda criada ANTES do
  // período escolhido, mas concluída DENTRO dele, contava ponto no resumo
  // (`pontosNoPeriodo`, que varre todas as demandas) mas não aparecia na
  // lista -- fazendo a soma visível da coluna "Pontos" da lista ficar bem
  // menor que o número do resumo (caso real: Anelize, período 01/11 a
  // 24/11 -- resumo somava 84, lista somava só 38).
  //
  // `matchesDetailInclusion` resolve isso SEM mudar `matchesPeriodAndBrand`
  // (que continua sendo usado por `mine`/`tempoTotalSegundos`, que
  // ninguém reclamou estar errado): uma demanda entra na lista se foi
  // CRIADA dentro do período (comportamento de sempre) OU se rendeu pelo
  // menos 1 ponto dentro do período (novo). Sem período selecionado,
  // `criadaDentro` já cobre tudo (não precisa do segundo teste).
  function matchesDetailInclusion(d) {
    if (!matchesBrandOnly(d)) return false;
    const criadaDentro = (!from || (d.createdAt && d.createdAt.slice(0, 10) >= from)) && (!to || (d.createdAt && d.createdAt.slice(0, 10) <= to));
    if (criadaDentro) return true;
    if (!from && !to) return false;
    return pontosDaAcaoNoPeriodo(d, userId || null, managementIds, from, to) > 0;
  }

  // 107ª rodada, pedido literal da Raquel: "Essas informações devem ficar
  // vinculadas ao relatorio de demandas da equipe, quero poder saber o que
  // cada colaborador teve em relação a feria, saidas e afastamentos." --
  // "relatório de demandas da equipe" é exatamente este endpoint
  // (Acompanhamento Equipe), e ele já é restrito a quem pode ver tudo
  // (`canViewTeamReport` acima = mesma regra de `canViewHorarioRestrito`
  // em routes/ausencias.js), então nenhuma restrição extra é precisa aqui
  // -- inclusive "saida" (saída/chegada fora do horário) pode entrar
  // tranquilamente. Mesmo filtro de período (`from`/`to`) já usado pras
  // demandas: uma ausência entra se o período dela tiver qualquer
  // sobreposição com a janela escolhida (sem `from`/`to`, entra tudo).
  // Observações (texto livre, que pode ter motivo/detalhe sensível)
  // continuam fora daqui, de propósito -- só aparecem na tela própria de
  // Usuários → Ausências, que já tem sua própria regra de acesso mais
  // restrita (`configuracoes`).
  function matchesAbsencePeriod(a) {
    // Correção: ausência em curso (sem `dataFim` -- afastamento sem data de
    // retorno definida) não pode ser descartada aqui comparando `from` com
    // `dataInicio` -- isso fazia uma ausência AINDA ATIVA (começada antes do
    // período, mas sem fim nenhum) sumir do relatório como se já tivesse
    // terminado antes do período escolhido. Só aplica essa exclusão quando
    // existe mesmo uma `dataFim` definida (ausência já encerrada) e ela cai
    // antes de `from`.
    if (from && a.dataFim && a.dataFim < from) return false;
    if (to && (a.dataInicio || a.dataFim) > to) return false;
    return true;
  }
  const allAusencias = db.get('ausencias').value();

  const team = teamUsers.map((u) => {
    // Totais de status (coluna "A Fazer"/"Em Andamento"/etc do resumo):
    // só marca, SEM período (ver comentário de `matchesBrandOnly` acima).
    const mineAtual = allDemandasVisiveis.filter((d) => (d.assigneeIds || []).includes(u.id) && matchesBrandOnly(d));
    const totals = { total: mineAtual.length, a_fazer: 0, andamento: 0, em_revisao: 0, em_refacao: 0, aprovacao: 0, aprovado: 0, concluida: 0, atrasada: 0 };
    mineAtual.forEach((d) => { const k = teamReportStatusKey(d); totals[k] = (totals[k] || 0) + 1; });

    // Tempo registrado (abaixo) continua usando o filtro de período de
    // sempre (por data de criação) -- ninguém reclamou desse número, e
    // mudar o critério dele junto não foi pedido.
    const mine = allDemandasVisiveis.filter((d) => (d.assigneeIds || []).includes(u.id) && matchesPeriodAndBrand(d));

    // Pontos do período selecionado (158ª rodada, ajuste): soma
    // `pontosDaAcaoNoPeriodo` (ver comentário dela acima) em TODAS as
    // demandas da marca escolhida -- não só as de `mine`/`mineAtual`
    // (que são filtradas por data de CRIAÇÃO) -- porque o que importa
    // aqui é a data de CONCLUSÃO de cada ponto, não a de criação do
    // card. Sem período selecionado, `from`/`to` chegam undefined e a
    // função conta tudo que já foi concluído algum dia (mesmo
    // comportamento de antes deste ajuste). Com período = mês vigente,
    // este número bate exatamente com o Reis do Marketing.
    const pontosNoPeriodo = allDemandasVisiveis
      .filter(matchesBrandOnly)
      .reduce((soma, d) => soma + pontosDaAcaoNoPeriodo(d, u.id, managementIds, from, to), 0);

    const minhasAusencias = allAusencias
      .filter((a) => a.userId === u.id && matchesAbsencePeriod(a))
      .slice()
      .sort((a, b) => (b.dataInicio || '').localeCompare(a.dataInicio || ''));
    const ausenciasResumo = { ferias: 0, afastamento: 0, viagem: 0, saida: 0 };
    minhasAusencias.forEach((a) => { if (ausenciasResumo[a.tipo] !== undefined) ausenciasResumo[a.tipo] += 1; });
    const ausencias = minhasAusencias.map((a) => ({
      id: a.id,
      tipo: a.tipo,
      dataInicio: a.dataInicio,
      dataFim: a.dataFim,
      horaChegada: a.horaChegada || null,
      horaSaida: a.horaSaida || null,
      horaRetorno: a.horaRetorno || null
    }));

    const tempoTotalSegundos = mine.reduce((sum, d) => sum + tempoDaAcao(d, u.id), 0);
    return { id: u.id, name: u.name || u.username, photoUrl: u.photoUrl || null, cargo: u.cargo || '', totals, pontosNoPeriodo, ausenciasResumo, ausencias, lastAccessAt: u.lastAccessAt || null, tempoTotalSegundos };
  });

  let detail = allDemandasVisiveis.filter(matchesDetailInclusion);
  if (userId) {
    // Correção (158ª rodada, bug reportado pela Raquel: "a listagem das
    // demandas não bate com a pontuação do gráfico e da tabela de
    // pontos"): um item de CHECKLIST pode ter `assigneeId` de alguém que
    // nem está em `d.assigneeIds` do card (ex.: card marcado só pra
    // coordenadora, com um item de checklist delegado a uma pessoa da
    // equipe) -- `pontosDaAcaoNoPeriodo` já pontua esse item normalmente
    // pra quem concluiu (ver função acima), então o resumo por pessoa e
    // o Reis do Marketing contavam esse ponto, mas o card inteiro sumia
    // da listagem detalhada filtrada por pessoa (só olhava
    // `d.assigneeIds`) -- fazendo a soma da coluna "Pontos" da lista
    // ficar menor que o resumo. `cardEnvolve` agora olha os dois
    // lugares, igual a pontuação já fazia.
    detail = detail.filter((d) => cardEnvolve(d, userId));
  } else {
    // Sem pessoa escolhida: mostra só demandas que envolvem pelo menos 1
    // pessoa DA EQUIPE (não as demandas pessoais só da própria coordenadora/
    // gerente, que não é o que este relatório se propõe a acompanhar).
    // Mesma correção acima: considera também quem é responsável geral
    // (`responsibleId`) ou está marcado só num item de checklist, não só
    // em `d.assigneeIds`.
    detail = detail.filter((d) => (d.assigneeIds || []).some((id) => !managementIds.has(id))
      || (d.responsibleId && !managementIds.has(d.responsibleId))
      || (d.checklist || []).some((it) => it.assigneeId && !managementIds.has(it.assigneeId)));
  }
  if (statusFilter) {
    detail = detail.filter((d) => teamReportStatusKey(d) === statusFilter);
  }

  const demandas = detail
    .slice()
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    .map((d) => Object.assign({}, serialize(d), {
      statusKey: teamReportStatusKey(d),
      assigneeCount: (d.assigneeIds || []).length,
      pontos: pontosDaAcaoNoPeriodo(d, userId || null, managementIds, from, to),
      tempoSegundos: tempoDaAcao(d, userId || null)
    }));

  res.json({ team, demandas });
});

router.post('/', requireAuth, (req, res) => {
  const { title, description, dueDate, assigneeIds, labelIds, status, visibility, color, recurring, recurrence, link, checklistTitle, checklist, responsibleId, brand, brands, network, personalListId } = req.body || {};
  if (!title || !title.trim()) return res.status(400).json({ error: 'Dê um título para a demanda.' });
  // Aceita tanto o campo novo (`recurrence`: 'none'/'mensal'/'diaria')
  // quanto o booleano antigo (`recurring`, mapeado pra 'mensal' — mesmo
  // comportamento de sempre), pra não quebrar nenhum chamador que ainda
  // mande só o booleano.
  const finalRecurrence = validRecurrence(recurrence) || (recurring ? 'mensal' : 'none');
  if (finalRecurrence !== 'none' && !dueDate) return res.status(400).json({ error: 'Defina uma data de entrega para usar recorrência.' });
  let finalAssigneeIds = validUserIds(assigneeIds);
  // 78ª rodada, pedido explícito da Raquel: "toda ação, demanda e afins
  // sempre deve ter um responsável" -- nenhuma demanda pode ser criada
  // sem alguém marcado com a estrela, não importa de onde ela nasça.
  // Demandas geradas automaticamente pelo servidor (Agendamento/
  // Influencer, ver createDemandCardsForNewInvolved em
  // routes/socialPosts.js) já preenchem isso sozinhas -- essa validação
  // aqui é só pra criação manual/direta, feita por uma pessoa.
  //
  // Área Pessoal sem ninguém marcado continua permitida (cai na própria
  // coluna de quem criou, ver comentário no PUT/no front) -- nesse caso
  // específico (sem nenhum envolvido pra escolher) quem criou já é,
  // sozinha, a responsável, sem precisar escolher nada na tela.
  let finalResponsibleId = responsibleId;
  if (finalAssigneeIds.length === 0) {
    finalResponsibleId = req.user.id;
  } else if (!responsibleId || !finalAssigneeIds.includes(responsibleId)) {
    return res.status(400).json({ error: 'Marque um responsável (estrela) para esta demanda.' });
  }
  // Correção: card do Quadro Geral (visibility 'geral', padrão) criado sem
  // ninguém em `assigneeIds` ficava "invisível" no quadro -- não existe
  // mais coluna "Sem responsável" (105ª rodada) e o quadro só lista o card
  // pela coluna de quem está em `assigneeIds`; `finalResponsibleId` (acima)
  // nunca entrava sozinho nesse array. Garante que, nesse caso específico,
  // quem vira responsável sozinho também entra em `assigneeIds`.
  const finalVisibility = VISIBILITIES.includes(visibility) ? visibility : 'geral';
  if (finalVisibility === 'geral' && finalAssigneeIds.length === 0) {
    finalAssigneeIds = [finalResponsibleId || req.user.id];
  }
  const demanda = {
    id: nanoid(),
    title: title.trim(),
    description: description || '',
    status: STATUSES.includes(status) ? status : 'a_fazer',
    visibility: finalVisibility,
    archived: false,
    dueDate: dueDate || null,
    recurrence: finalRecurrence,
    recurring: finalRecurrence !== 'none',
    assigneeIds: finalAssigneeIds,
    // Responsável geral (30ª rodada, obrigatório desde a 78ª): precisa
    // estar entre os marcados na demanda, exceto no caso "sem ninguém
    // marcado" da Área Pessoal (ver comentário acima), que cai pra quem
    // criou.
    responsibleId: finalResponsibleId,
    labelIds: validLabelIds(labelIds),
    color: validColor(color),
    link: validLink(link),
    checklistTitle: validChecklistTitle(checklistTitle),
    // 79ª rodada: aceita `brands` (array, o formato novo) OU `brand` (string
    // solta, formato antigo -- compatibilidade com qualquer chamador que
    // ainda não tenha sido atualizado).
    brands: validBrands(brands !== undefined ? brands : brand),
    network: validNetwork(network),
    // 26ª rodada: o checklist agora pode ser montado antes de o card existir
    // (rascunho local no front) — o que chegar aqui já vira o checklist do
    // card assim que ele é criado, em vez de nascer sempre vazio.
    checklist: sanitizeChecklistInput(checklist),
    // 78ª rodada: em qual lista pessoal (própria de quem criou) o card
    // nasce -- só faz sentido pra visibility 'pessoal', e só grava algo
    // quando a pessoa escolheu uma lista sua de verdade (se não escolher
    // nada, ou mandar uma lista que não é dela, cai sozinho na lista
    // padrão dela, resolvido ao vivo por personalListIdFor()).
    personalPlacements: (VISIBILITIES.includes(visibility) && visibility === 'pessoal' && personalListId && db.get('personalLists').find({ id: personalListId, ownerId: req.user.id }).value())
      ? { [req.user.id]: personalListId }
      : {},
    files: [],
    // 78ª rodada, pedido explícito da Raquel: "todo novo card cadastrado
    // deve ficar em primeiro lugar na lista" -- antes usava `Date.now()`
    // (positivo), que empurrava o card novo pro FIM da lista (qualquer
    // card mais antigo tem um timestamp menor). Usando o negativo do
    // timestamp, o card novo sempre fica menor que qualquer order já
    // existente (todos positivos, sejam da criação normal de antes desta
    // rodada, sejam de arrasto manual/"ordenar por data") -- e, entre 2
    // cards novos, o mais recente ainda fica por cima do anterior (mais
    // negativo). Quem arrastar o card muda a ordem normalmente depois
    // (ver PUT /reorder abaixo) -- isso só define a posição de NASCIMENTO.
    order: -Date.now(),
    createdAt: new Date().toISOString(),
    createdBy: req.user.id,
    createdByName: req.user.name,
    updatedAt: new Date().toISOString()
  };
  db.get('demandas').push(demanda).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'create', meta: { visibility: demanda.visibility } });
  // Pedido da Raquel: "No email de todos, devem vir notificações além da
  // nova senha, apenas notificações quando a demanda estiver atrasada e
  // quando for criada uma nova demanda." -- avisa (recado + push + e-mail)
  // quem foi marcado na demanda nova, perguntado e confirmado com ela que
  // é só quem foi marcado, não o quadro inteiro. Nunca avisa quem CRIOU a
  // própria demanda (senão toda tarefa pessoal, criada só pra si mesma,
  // geraria um e-mail de "nova demanda" sobre a própria tarefa).
  const avisarCriacao = finalAssigneeIds.filter((id) => id !== req.user.id);
  if (avisarCriacao.length > 0) {
    createAutoRecado({
      recipientIds: avisarCriacao,
      text: `Aviso Papoi: você foi marcado(a) na nova demanda "${demanda.title}".`,
      kind: 'demanda_criada',
      emailSubject: `Nova demanda -- ${demanda.title}`
    });
  }
  res.json({ demanda: serialize(demanda, req.user.id) });
});

// Reordenar cards dentro de uma lista do quadro (21ª rodada) — usado tanto
// ao arrastar um card só quanto ao clicar em "Ordenar por data" (que
// reordena a lista inteira de uma vez). Recebe {items:[{id,order},...]} e
// grava só o campo order de cada um, sem mexer em mais nada do card. Fica
// ANTES de "PUT /:id" de propósito: como é uma rota fixa (sem parâmetro),
// se viesse depois "/:id" capturaria "reorder" como se fosse um id.
router.put('/reorder', requireAuth, (req, res) => {
  const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
  const updated = [];
  items.forEach((it) => {
    if (!it || typeof it.id !== 'string' || typeof it.order !== 'number') return;
    const demanda = db.get('demandas').find({ id: it.id }).value();
    if (!demanda || !canAccess(demanda, req.user)) return;
    db.get('demandas').find({ id: it.id }).assign({ order: it.order }).write();
    updated.push(it.id);
  });
  res.json({ ok: true, updated });
});

// ---------- Listas pessoais da Área Pessoal (78ª rodada) ----------
// Rotas literais (`/personal-lists...`) DEPOIS de `/reorder` mas SEMPRE
// ANTES de `PUT /:id`/`DELETE /:id` abaixo -- mesmo cuidado de ordem de
// rotas já usado no `/reorder` acima e no `/history` lá em cima (senão o
// Express interpretaria "personal-lists" como um :id de demanda de
// verdade, e essas rotas nunca seriam alcançadas).
function serializePersonalList(l) {
  return { id: l.id, name: l.name, order: l.order };
}

router.get('/personal-lists', requireAuth, (req, res) => {
  res.json({ lists: personalListsFor(req.user.id).map(serializePersonalList) });
});

router.post('/personal-lists', requireAuth, (req, res) => {
  const name = ((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'Dê um nome para a lista.' });
  const maxOrder = Math.max(0, ...db.get('personalLists').value().filter((l) => l.ownerId === req.user.id).map((l) => l.order));
  const list = { id: nanoid(), ownerId: req.user.id, name, order: maxOrder + 1000, createdAt: new Date().toISOString() };
  db.get('personalLists').push(list).write();
  res.json({ list: serializePersonalList(list) });
});

router.put('/personal-lists/reorder', requireAuth, (req, res) => {
  const order = Array.isArray((req.body || {}).order) ? req.body.order : [];
  order.forEach((id, idx) => {
    const list = db.get('personalLists').find({ id, ownerId: req.user.id }).value();
    if (!list) return; // ignora id que não existe ou não é dessa pessoa
    db.get('personalLists').find({ id }).assign({ order: idx * 1000 }).write();
  });
  res.json({ ok: true });
});

router.put('/personal-lists/:id', requireAuth, (req, res) => {
  const list = db.get('personalLists').find({ id: req.params.id, ownerId: req.user.id }).value();
  if (!list) return res.status(404).json({ error: 'Lista não encontrada.' });
  const name = ((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'Dê um nome para a lista.' });
  db.get('personalLists').find({ id: req.params.id }).assign({ name }).write();
  res.json({ list: serializePersonalList(db.get('personalLists').find({ id: req.params.id }).value()) });
});

// Apagar uma lista nunca apaga os cards que estavam nela -- eles voltam
// pra lista padrão da própria pessoa (ensureDefaultPersonalList), igual
// já acontece pra quem nunca organizou o card em lista nenhuma. Não deixa
// apagar a última lista que resta (sempre precisa sobrar pelo menos 1,
// senão a Área Pessoal fica sem nenhuma coluna pra mostrar nada).
router.delete('/personal-lists/:id', requireAuth, (req, res) => {
  const mine = db.get('personalLists').value().filter((l) => l.ownerId === req.user.id);
  const list = mine.find((l) => l.id === req.params.id);
  if (!list) return res.status(404).json({ error: 'Lista não encontrada.' });
  if (mine.length <= 1) return res.status(400).json({ error: 'Você precisa ter pelo menos uma lista na Área Pessoal.' });
  db.get('personalLists').remove({ id: req.params.id }).write();
  db.get('demandas').value().forEach((d) => {
    if (d.personalPlacements && d.personalPlacements[req.user.id] === req.params.id) {
      const updated = Object.assign({}, d.personalPlacements);
      delete updated[req.user.id];
      db.get('demandas').find({ id: d.id }).assign({ personalPlacements: updated }).write();
    }
  });
  res.json({ ok: true });
});

// Mover um card pra outra lista pessoal (78ª rodada) -- só mexe na
// organização de QUEM PEDIU (personalPlacements é por pessoa, ver
// comentário lá em cima); nunca move o card pra fora do alcance de quem
// mais o vê. `listId` precisa ser uma lista da PRÓPRIA pessoa que pediu.
router.put('/:id/personal-list', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  if (demanda.visibility !== 'pessoal') return res.status(400).json({ error: 'Só demandas da Área Pessoal têm lista.' });
  const listId = (req.body || {}).listId;
  const list = db.get('personalLists').find({ id: listId, ownerId: req.user.id }).value();
  if (!list) return res.status(400).json({ error: 'Lista inválida.' });
  const placements = Object.assign({}, demanda.personalPlacements || {}, { [req.user.id]: listId });
  db.get('demandas').find({ id: req.params.id }).assign({ personalPlacements: placements }).write();
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

router.put('/:id', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const { title, description, dueDate, assigneeIds, addedAssigneeIds, removedAssigneeIds, labelIds, addedLabelIds, removedLabelIds, status, color, recurring, recurrence, link, checklistTitle, responsibleId, brand, brands, network, personalListId, visibility } = req.body || {};
  const updates = { updatedAt: new Date().toISOString() };
  // 105ª rodada, pedido da Raquel: "deixe a possibilidade de quando
  // quiser, tirar o card da área pessoal, e por na geral ou vice e
  // versa" -- antes `visibility` só era definido na CRIAÇÃO (ver POST
  // acima), sem jeito nenhum de mudar depois. Só quem já enxerga o card
  // de qualquer forma (criou ou foi marcado) pode mover -- mesmo cuidado
  // que um card Geral (aberto pra qualquer pessoa logada) não pode ser
  // escondido na Área Pessoal por alguém de fora dele, que depois nem
  // conseguiria enxergar o próprio card pra desfazer (canAccess() de
  // demanda pessoal só libera criador/marcados).
  if (visibility !== undefined && VISIBILITIES.includes(visibility) && visibility !== demanda.visibility) {
    const isOwnerOrAssignee = demanda.createdBy === req.user.id || (demanda.assigneeIds || []).includes(req.user.id);
    if (!isOwnerOrAssignee) {
      return res.status(403).json({ error: 'Só quem criou ou está marcado nesta demanda pode movê-la entre Geral e Área Pessoal.' });
    }
    updates.visibility = visibility;
  }
  // Visibilidade "efetiva" depois desta gravação -- usada logo abaixo pra
  // decidir se um `personalListId` enviado junto (mover e já escolher a
  // lista, numa tacada só) deve valer; sem isso, mover de Geral pra
  // Pessoal nunca conseguia vir com a lista já escolhida na mesma
  // chamada (a checagem antiga olhava só `demanda.visibility`, de ANTES
  // desta gravação).
  const effectiveVisibility = updates.visibility !== undefined ? updates.visibility : demanda.visibility;
  // Correção: `assigneeIds` precisa estar normalizado (validUserIds) ANTES
  // do bloco "geral sem ninguém marcado" logo abaixo -- antes essa
  // validação só acontecia mais adiante (perto de `status`), e por isso
  // `effectiveAssigneeIds` ali embaixo sempre lia o valor ANTIGO
  // (`demanda.assigneeIds`), nunca o array novo enviado nesta mesma
  // requisição (ex.: alguém removendo o último marcado de um card 'geral'
  // no mesmo PUT) -- a proteção nunca disparava nesse caso.
  if (addedAssigneeIds !== undefined || removedAssigneeIds !== undefined) {
    updates.assigneeIds = validUserIds(applyIdDelta(demanda.assigneeIds, addedAssigneeIds, removedAssigneeIds));
  } else if (assigneeIds !== undefined) {
    updates.assigneeIds = validUserIds(assigneeIds);
  }
  // 105ª rodada: no Quadro Geral o card só aparece na coluna de quem está
  // marcado (não existe mais coluna "Sem responsável", ver comentário
  // mais acima) -- uma demanda da Área Pessoal sem ninguém marcado (caso
  // comum: tarefa solo de quem criou) virando Geral sem essa correção
  // ficaria sem nenhuma coluna pra aparecer, "sumida" pro quadro inteiro.
  // Marca automaticamente quem está movendo como responsável, exatamente
  // como já acontece na criação (ver POST acima).
  if (effectiveVisibility === 'geral') {
    const effectiveAssigneeIds = updates.assigneeIds !== undefined ? updates.assigneeIds : (demanda.assigneeIds || []);
    if (effectiveAssigneeIds.length === 0) {
      updates.assigneeIds = [req.user.id];
      updates.responsibleId = req.user.id;
    }
  }
  // 78ª rodada: mudar de lista pessoal pelo próprio modal de edição do
  // card (mesma regra da rota dedicada PUT /:id/personal-list acima --
  // só aceita uma lista que seja DA PRÓPRIA pessoa que está salvando, e só
  // mexe na organização dela, nunca na de quem mais vir esse card).
  if (personalListId !== undefined && effectiveVisibility === 'pessoal') {
    const list = db.get('personalLists').find({ id: personalListId, ownerId: req.user.id }).value();
    if (list) {
      updates.personalPlacements = Object.assign({}, demanda.personalPlacements || {}, { [req.user.id]: personalListId });
    }
  }
  if (title !== undefined) updates.title = title.trim();
  if (description !== undefined) updates.description = description;
  // 116ª rodada, pedido da Raquel: data de entrega editada MANUALMENTE
  // aqui (não pelo avanço automático de recorrência, capturado ANTES
  // desse bloco poder ser sobrescrito mais abaixo) precisa voltar pro
  // Agendamento de origem também -- ver bloco de sincronização no fim
  // desta rota.
  // Rodada seguinte à 112ª (que tinha restrito isto a admin/gerente/
  // coordenador(a)): pedido literal da Raquel, revertendo a própria regra
  // de antes -- "preciso que qualquer um possa alterar a data de entrega
  // de uma demanda e que venha um aviso para a gerente e a coordenadora,
  // quando isso acontecer. Dizendo quem fez a mudança e de qual demanda."
  // `canChangeDueDate` continua existindo (ver função acima) só porque a
  // 158ª rodada passou a reaproveitá-la pra decidir quem pode EXCLUIR uma
  // demanda -- aqui, pra TROCAR a data, não há mais checagem nenhuma;
  // qualquer pessoa com acesso ao card pode mudar. O aviso pra gerente/
  // coordenadora (recado + e-mail) é disparado mais abaixo, depois da
  // gravação, comparando a data antiga com `updates.dueDate`.
  let manualDueDateValue;
  if (dueDate !== undefined) {
    const novaDueDate = dueDate || null;
    updates.dueDate = novaDueDate;
    manualDueDateValue = novaDueDate;
  }
  if (status !== undefined && STATUSES.includes(status)) updates.status = status;
  // Responsável geral (30ª rodada): valida contra os marcados que vão valer
  // DEPOIS dessa atualização (novos assigneeIds, se vieram junto; senão os
  // que a demanda já tinha) — pra não perder a marcação por engano quando o
  // card é salvo sem mexer nos marcados.
  const effectiveAssigneeIdsForResp = updates.assigneeIds !== undefined ? updates.assigneeIds : (demanda.assigneeIds || []);
  // 99ª rodada, pedido da Raquel: responsável agora também é sincronizado
  // entre demandas-irmãs de um mesmo agendamento (ver bloco de
  // sincronização mais abaixo) -- como cada demanda-irmã só tem UMA pessoa
  // marcada (a própria envolvida, ver createDemandCardsForNewInvolved em
  // routes/socialPosts.js), a regra normal "responsável precisa estar
  // entre os marcados NESTE card" travaria a sincronização assim que o
  // responsável escolhido não fosse a própria pessoa dessa demanda. Pra
  // esse caso específico (demanda com sourceSocialPostId), o responsável
  // representa "quem é responsável por este material inteiro", não só por
  // este card -- só valida que é um usuário de verdade.
  const isSiblingGroup = !!demanda.sourceSocialPostId;
  if (responsibleId !== undefined) {
    updates.responsibleId = isSiblingGroup
      ? validUserId(responsibleId)
      : (effectiveAssigneeIdsForResp.includes(responsibleId) ? responsibleId : null);
  } else if (!isSiblingGroup && updates.assigneeIds !== undefined && demanda.responsibleId && !updates.assigneeIds.includes(demanda.responsibleId)) {
    // Se o responsável geral atual saiu da lista de marcados nessa mesma
    // atualização, a marcação cai junto (não faz sentido sobreviver sozinha).
    updates.responsibleId = null;
  }
  // Área Pessoal sem ninguém marcado (mesmo caso do POST acima): quem
  // criou a demanda continua sendo a responsável sozinha, sem travar a
  // edição pedindo pra escolher alguém que nem existe pra marcar.
  if (effectiveAssigneeIdsForResp.length === 0 && (updates.responsibleId === null || updates.responsibleId === undefined)) {
    updates.responsibleId = demanda.createdBy || req.user.id;
  }
  // 78ª rodada, pedido da Raquel: "toda demanda deve ter um responsável
  // marcado, não importa de onde veio". A obrigatoriedade de verdade é
  // aplicada na CRIAÇÃO (ver POST acima, e o preenchimento automático em
  // createDemandCardsForNewInvolved pras demandas que nascem de
  // Agendamento/Influencer) -- aqui na edição, só recusa se essa PRÓPRIA
  // edição fosse deixar uma demanda que JÁ TINHA responsável sem nenhum
  // (removido sem substituto), pra nunca "desmarcar" por acidente. Uma
  // demanda antiga (de antes desta regra existir) que ainda não tem
  // responsável nenhum continua editável normalmente nos outros campos --
  // não trava o quadro inteiro até alguém preencher isso peça por peça.
  if (demanda.responsibleId) {
    const effectiveResponsibleId = updates.responsibleId !== undefined ? updates.responsibleId : demanda.responsibleId;
    if (!effectiveResponsibleId) {
      return res.status(400).json({ error: 'Toda demanda precisa de um responsável (estrela) marcado -- escolha um antes de salvar.' });
    }
  }
  if (addedLabelIds !== undefined || removedLabelIds !== undefined) {
    updates.labelIds = validLabelIds(applyIdDelta(demanda.labelIds, addedLabelIds, removedLabelIds));
  } else if (labelIds !== undefined) {
    updates.labelIds = validLabelIds(labelIds);
  }
  if (color !== undefined) updates.color = validColor(color);
  // recurrence (campo novo) tem prioridade; recurring (booleano antigo)
  // continua aceito por compatibilidade, mapeado pra 'mensal'/'none'.
  if (recurrence !== undefined) {
    updates.recurrence = validRecurrence(recurrence) || 'none';
    updates.recurring = updates.recurrence !== 'none';
  } else if (recurring !== undefined) {
    updates.recurrence = recurring ? 'mensal' : 'none';
    updates.recurring = !!recurring;
  }
  if (link !== undefined) updates.link = validLink(link);
  if (checklistTitle !== undefined) updates.checklistTitle = validChecklistTitle(checklistTitle);
  // 79ª rodada: mesma regra de aceitar `brands` (array) OU `brand` (string
  // solta) do POST acima -- qualquer um dos dois dispara a atualização.
  if (brands !== undefined || brand !== undefined) {
    updates.brands = validBrands(brands !== undefined ? brands : brand);
  }
  // 116ª rodada, pedido da Raquel: mesma lógica da data -- rede editada
  // manualmente aqui também volta pro Agendamento de origem.
  let manualNetworkValue;
  if (network !== undefined) {
    updates.network = validNetwork(network);
    manualNetworkValue = updates.network;
  }

  // Recorrência (15ª rodada): se essa demanda é (ou está virando) recorrente,
  // precisa de data de entrega (é ela que define o "dia do mês"). Se o
  // status está sendo marcado como "Concluída", em vez de ficar concluída
  // ela volta sozinha pra "A Fazer" com a data empurrada pro mesmo dia do
  // mês seguinte — sem criar card novo.
  const effectiveRecurrenceValue = updates.recurrence !== undefined ? updates.recurrence : effectiveRecurrence(demanda);
  const effectiveDueDate = updates.dueDate !== undefined ? updates.dueDate : demanda.dueDate;
  if (effectiveRecurrenceValue !== 'none' && !effectiveDueDate) {
    return res.status(400).json({ error: 'Defina uma data de entrega para usar recorrência.' });
  }
  // lastCompletedAt (36ª rodada, pedido da Raquel): guarda o momento exato
  // da conclusão, separado do `status`/`updatedAt` -- sobrevive ao "bounce"
  // de demanda recorrente (que volta sozinha pra "a_fazer" logo abaixo) e
  // não é apagado quando a demanda é arquivada depois. O REIS DO MARKETING
  // usa esse campo (não o status atual) pra saber se/quando um card foi
  // concluído no mês -- antes, demanda recorrente NUNCA pontuava por essa
  // fonte (nunca ficava parada em status 'concluida'), e demanda arquivada
  // era ignorada por inteiro na pontuação.
  //
  // lastCompletedDueDate (39ª rodada, pedido da Raquel): guarda, JUNTO com
  // `lastCompletedAt`, a data de entrega que valia NESTE exato momento --
  // ou seja, `effectiveDueDate`, calculado ACIMA, antes do bloco de
  // recorrência logo abaixo empurrar `updates.dueDate` pro mês seguinte.
  // Precisa ser capturado aqui (e não lido depois, do banco) porque pra
  // card recorrente a `dueDate` muda na MESMA gravação em que é concluído
  // -- se o REIS DO MARKETING fosse olhar a `dueDate` atual do card, já
  // estaria vendo a data da PRÓXIMA ocorrência, não a que valia quando essa
  // conclusão aconteceu.
  if (updates.status === 'concluida' && demanda.status !== 'concluida') {
    updates.lastCompletedAt = updates.updatedAt;
    updates.lastCompletedDueDate = effectiveDueDate || null;
  }
  let recurringReset = null;
  if (updates.status === 'concluida' && effectiveRecurrenceValue !== 'none' && effectiveDueDate) {
    updates.status = 'a_fazer';
    updates.dueDate = advanceDueDate(effectiveDueDate, effectiveRecurrenceValue);
    recurringReset = updates.dueDate;
  }

  // Auto-arquivar ao concluir (40ª rodada, pedido da Raquel: "em demandas,
  // sempre que a demanda for marcada como concluida, ela deve se arquivar
  // automaticamente (para todos que estavam no card)"). Só dispara na
  // TRANSIÇÃO de verdade pra "Concluída" (`demanda.status !== 'concluida'`
  // antes dessa gravação) -- checado DEPOIS do bloco de recorrência acima,
  // porque uma demanda recorrente "concluída" volta sozinha pra "A Fazer"
  // (updates.status já foi revertido ali em cima) e não deve arquivar. As
  // demandas-irmãs do mesmo agendamento (mesmo card, "para todos que
  // estavam") são arquivadas junto logo abaixo, dentro de
  // cascadeCompleteDemandas (utils/demandCascade.js), que agora também
  // grava `archived: true`.
  if (updates.status === 'concluida' && demanda.status !== 'concluida') {
    updates.archived = true;
    // 158ª rodada, 4º ajuste (bug reportado pela Raquel: cronômetro
    // rodando continuava contando na tela Início mesmo depois da demanda
    // concluída/arquivada) -- ver pararCronometrosRodando() em
    // utils/demandCascade.js pro detalhe completo.
    updates.timeTracking = pararCronometrosRodando(demanda.timeTracking);
  }

  // 126ª rodada, pedido explícito da Raquel: "quem faz as aprovações de
  // tudo, é sempre a gerente, coordenadora e admin" -- recados automáticos
  // nas 4 transições de status do quadro de Demandas que envolvem
  // aprovação/revisão (Em Aprovação, Aprovado, Em Refação, Em Revisão).
  // Só pra demanda que NÃO vem de Agendamento/Cronograma
  // (`!isSiblingGroup`) -- a própria Raquel pediu assim, porque uma
  // demanda-irmã de Agendamento já tem a própria regra de aviso/aprovação
  // (a aprovação de verdade acontece no POST, na Prévia do Feed -- ver
  // `canApprove`/`PUT /:id/approval` em routes/socialPosts.js -- e dispara
  // os próprios recados de lá; repetir aqui duplicaria aviso). O cálculo
  // de "quem é o responsável desta gravação" (`effectiveResponsibleId`)
  // segue exatamente a mesma fórmula já usada acima (linha ~1211) pra
  // validar a obrigatoriedade do responsável.
  const effectiveResponsibleId = updates.responsibleId !== undefined ? updates.responsibleId : demanda.responsibleId;
  if (!isSiblingGroup) {
    const demandaTitle = updates.title !== undefined ? updates.title : demanda.title;
    // 1) Entrou em "Em Aprovação" -- aviso pra quem aprova (admin, gerente
    // e coordenador(a)), pedindo a aprovação.
    if (updates.status === 'aprovacao' && demanda.status !== 'aprovacao') {
      const approvers = demandaApproverIds();
      if (approvers.length > 0) {
        createAutoRecado({
          recipientIds: approvers,
          text: `Aviso Papoi: a demanda "${demandaTitle}" está em "Em Aprovação" e precisa da sua aprovação.`,
          kind: 'demanda_aprovacao_pendente'
        });
      }
    }
    // 2) Entrou em "Aprovado" -- aviso pra TODOS os marcados na demanda
    // (155ª rodada, pedido explícito da Raquel: "quando um card de
    // Demandas muda para o status 'aprovado', o sistema dispara
    // automaticamente um recado, para todas as pessoas dentro da
    // demanda" -- reverte, só pra esta transição, o que a 126ª rodada
    // tinha restrito pra só a pessoa responsável/estrelinha).
    if (updates.status === 'aprovado' && demanda.status !== 'aprovado') {
      if (effectiveAssigneeIdsForResp.length > 0) {
        createAutoRecado({
          recipientIds: effectiveAssigneeIdsForResp,
          text: `Aviso Papoi: a demanda "${demandaTitle}" foi aprovada e já pode ser concluída.`,
          kind: 'demanda_aprovada'
        });
      }
    }
    // 3) Entrou em "Em Refação" -- aviso pra TODOS os marcados na
    // demanda (155ª rodada, pedido explícito da Raquel: "quando um card
    // de Demandas muda para o status 'Em Refação', o sistema dispara
    // automaticamente um recado, para todas as pessoas dentro da
    // demanda" -- reverte, só pra esta transição, o que a 126ª rodada
    // tinha restrito pra só a pessoa responsável/estrelinha; a 109ª
    // rodada, antes da 126ª, já tinha sido "todos os marcados" uma vez).
    if (updates.status === 'em_refacao' && demanda.status !== 'em_refacao') {
      if (effectiveAssigneeIdsForResp.length > 0) {
        createAutoRecado({
          recipientIds: effectiveAssigneeIdsForResp,
          text: `Aviso Papoi: a demanda "${demandaTitle}" foi marcada como "Em Refação" -- é preciso refazer algo nela.`,
          kind: 'demanda_ajuste',
          emailSubject: `Pedido de ajuste -- ${demandaTitle}`
        });
      }
    }
    // 4) Entrou em "Em Revisão" -- aviso só pra pessoa responsável
    // (estrelinha): a demanda está sendo analisada.
    if (updates.status === 'em_revisao' && demanda.status !== 'em_revisao') {
      if (effectiveResponsibleId) {
        createAutoRecado({
          recipientIds: [effectiveResponsibleId],
          text: `Aviso Papoi: a demanda "${demandaTitle}" está em "Em Revisão" -- está sendo analisada.`,
          kind: 'demanda_em_revisao'
        });
      }
    }
  }

  // 109ª rodada, pedido da Raquel: "pedido de aprovação em espera a mais
  // de 24 horas (somente para quem aprova)" -- marca (ou limpa)
  // `pendingApprovalSince`, usado pelo scheduler novo
  // utils/aprovacaoPendenteReminders.js. Entra em "Em Aprovação" agora
  // (`demanda.status !== 'aprovacao'` antes dessa gravação) -> começa a
  // contar do zero; sai de "Em Aprovação" pra qualquer outro status ->
  // some (deixou de estar esperando). Fica parado em "Em Aprovação" sem
  // mudar de status (edição de outro campo qualquer) -> não toca no
  // campo, continua contando desde quando entrou de verdade.
  if (updates.status === 'aprovacao' && demanda.status !== 'aprovacao') {
    updates.pendingApprovalSince = updates.updatedAt;
  } else if (updates.status !== undefined && updates.status !== 'aprovacao' && demanda.status === 'aprovacao') {
    updates.pendingApprovalSince = null;
  }

  const details = describeChanges(demanda, updates);
  // Pedido da Raquel (ver comentário acima, na liberação de
  // `canChangeDueDate`): avisa gerente/coordenador(a)/admin (recado + push
  // + e-mail) sempre que a data de entrega muda de verdade, dizendo quem
  // fez a mudança e de qual demanda. Não avisa a própria pessoa que fez a
  // mudança, caso ela mesma já seja gerente/coordenadora/admin (senão ela
  // receberia um aviso sobre a própria ação). Precisa ser calculado AQUI,
  // antes do `.assign(updates).write()` logo abaixo -- `demanda` e o
  // registro gravado no lowdb são o MESMO objeto em memória, então depois
  // do assign() ambos já apontam pra data NOVA; comparar depois do write
  // nunca detectaria mudança nenhuma (mesmo motivo por que
  // `manualDueDateValue`/`manualNetworkValue`, mais abaixo, são capturados
  // antes do write também).
  if (updates.dueDate !== undefined && updates.dueDate !== (demanda.dueDate || null)) {
    const avisarDataEntrega = demandaApproverIds().filter((id) => id !== req.user.id);
    if (avisarDataEntrega.length > 0) {
      const demandaTituloAviso = updates.title !== undefined ? updates.title : demanda.title;
      const dataAntiga = demanda.dueDate || 'sem data';
      const dataNova = updates.dueDate || 'sem data';
      createAutoRecado({
        recipientIds: avisarDataEntrega,
        text: `Aviso Papoi: ${req.user.name} alterou a data de entrega da demanda "${demandaTituloAviso}" de ${dataAntiga} para ${dataNova}.`,
        kind: 'demanda_data_entrega_alterada',
        emailSubject: `Data de entrega alterada -- ${demandaTituloAviso}`
      });
    }
  }
  db.get('demandas').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: updates.title || demanda.title, action: 'update', details, meta: { visibility: demanda.visibility } });
  // 99ª rodada, pedido explícito da Raquel: "a mudança deve ocorrer em
  // todos os cards de demandas irmãs vindas do agendamento... Checklist,
  // comentarios, arquivos, cor do card, responsavel e todos os status,
  // devem mudar para todo tbm... assim todos terão sempre as mesmas
  // informações" -- substitui a antiga lógica que só sincronizava a
  // CONCLUSÃO (cascadeCompleteDemandas, ainda usada só quando é o
  // AGENDAMENTO em si que vira "publicado" — ver routes/socialPosts.js).
  // Qualquer um dos campos abaixo que tenha mudado NESTA gravação (já
  // depois do ajuste de recorrência/auto-arquivamento lá acima, então
  // reflete o estado FINAL de verdade) é replicado pra toda demanda-irmã
  // do mesmo agendamento. `lastCompletedAt`/`lastCompletedDueDate` entram
  // na lista pra que uma conclusão replicada continue pontuando certo no
  // REIS DO MARKETING pra quem está marcado em cada demanda-irmã (mesmo
  // cuidado que já existia em cascadeCompleteDemandas). Diferente da
  // cautela da 98ª rodada, isso agora vale pra QUALQUER status, inclusive
  // concluída/arquivada -- uma demanda-irmã já concluída deixa de ser
  // "intocável": se outra do mesmo grupo mudar, ela acompanha.
  if (demanda.sourceSocialPostId) {
    const mirrorFields = {};
    // 106ª rodada, pedido da Raquel: "o card que sai do pessoal e vai p
    // geral e vice versa, quando ele tem um card irmão, tudo que aconetce
    // em um card deve acontecer no outro, inclusive ir de pessoal p
    // privado, mas sempre na lista da pessoa maracda" -- `visibility`
    // entra no mirror igual aos outros campos; NÃO precisa (e não deve)
    // tocar em `personalPlacements` aqui -- cada demanda-irmã já resolve
    // sua própria lista pessoal via personalListIdFor()/ensureDefaultPersonalList(),
    // usando a pessoa marcada NAQUELA demanda-irmã especificamente, então
    // "sempre na lista da pessoa marcada" já sai de graça.
    // `pendingApprovalSince` (109ª rodada) entra no mirror pelo mesmo
    // motivo de `status` -- se uma demanda-irmã entra/sai de "Em
    // Aprovação", todas acompanham, incluindo desde quando cada uma
    // (nesse caso, todas ao mesmo tempo) ficou esperando.
    ['title', 'description', 'dueDate', 'status', 'color', 'link', 'checklistTitle', 'labelIds', 'network', 'brands', 'responsibleId', 'archived', 'lastCompletedAt', 'lastCompletedDueDate', 'recurrence', 'recurring', 'visibility', 'pendingApprovalSince'].forEach((key) => {
      if (updates[key] !== undefined) mirrorFields[key] = updates[key];
    });
    if (Object.keys(mirrorFields).length > 0) {
      syncLinkedDemandas(
        demanda.sourceSocialPostId,
        mirrorFields,
        req,
        demanda.id,
        'Atualizada automaticamente: outra demanda do mesmo agendamento de redes sociais foi alterada.'
      );
    }
    const linkedPost = db.get('socialPosts').find({ id: demanda.sourceSocialPostId }).value();
    // 139ª rodada, pedido da Raquel: "quando eu mudo uma demanda que veio
    // do agendamento e tem insta e face, as duas deveriam mudar juntas" --
    // até aqui, o bloco acima só sincronizava entre demandas-irmãs do
    // MESMO post; quando esse post tem um espelho Instagram<->Facebook
    // (79ª/130ª/131ª rodada), o grupo de demandas DO ESPELHO nunca
    // recebia nada por essa via -- só editando o Agendamento direto
    // (routes/socialPosts.js, propagateToMirrorPartner) é que isso já
    // acontecia. Replica os mesmos campos pro grupo do parceiro, menos
    // `network` -- cada lado sempre mantém a própria rede (a demanda do
    // lado Instagram nunca deve virar "Facebook" e vice-versa).
    if (linkedPost) {
      const mirrorPartnerPostId = linkedPost.mirroredToPostId || linkedPost.mirroredFromPostId;
      if (mirrorPartnerPostId && Object.keys(mirrorFields).length > 0) {
        const partnerMirrorFields = {};
        Object.keys(mirrorFields).forEach((key) => {
          if (key !== 'network') partnerMirrorFields[key] = mirrorFields[key];
        });
        if (Object.keys(partnerMirrorFields).length > 0) {
          syncLinkedDemandas(
            mirrorPartnerPostId,
            partnerMirrorFields,
            req,
            null,
            'Atualizada automaticamente: uma demanda do post espelhado (Instagram/Facebook) foi alterada.'
          );
        }
      }
    }
    // 36ª rodada (mantido): se o agendamento de origem veio de uma ação da
    // planilha de influencers, concluir a demanda aqui também publica o
    // agendamento e a ação de influencer ligados -- "tudo se altera
    // junto", pedido da Raquel.
    if (updates.status === 'concluida') {
      if (linkedPost && linkedPost.sourceInfluencerPostId) {
        markSocialPostPublished(demanda.sourceSocialPostId, req);
      }
    }
  }
  // 116ª rodada, pedido explícito da Raquel: "quando tem alterações na
  // demanda em relação a data e rede social, muda no card e cards irmãos
  // e tbm na data de postagem do agendamento... essas informações tem
  // nos dois locais". Até aqui, data de entrega/rede só sincronizavam
  // entre as demandas-irmãs (bloco acima) -- nunca voltavam pro próprio
  // Agendamento, que ficava com a informação antiga (e, por tabela, o
  // Cronograma também, já que só lê os dados do Agendamento). Só dispara
  // numa edição MANUAL de verdade (`manualDueDateValue`/
  // `manualNetworkValue`, capturados ANTES do bloco de recorrência lá
  // em cima, que pode reescrever `updates.dueDate` sozinho) -- confirmado
  // com a Raquel que o avanço automático de data de demanda recorrente
  // NUNCA deve mexer no Agendamento ("demandas recorrentes não entram
  // nessa regra, até pq n temos agendamentos que se tornam recorrentes").
  // Escrita direta no banco (mesmo padrão já usado pra sincronizar as
  // demandas-irmãs entre si) -- não chama a rota cheia de
  // routes/socialPosts.js de propósito, pra não disparar de novo toda a
  // lógica dela (tentativa de publicação automática, espelho
  // Instagram->Facebook, etc.) só por causa de uma edição de data/rede
  // vinda de um card de Demanda.
  if (demanda.sourceSocialPostId) {
    const linkedPostForDateNetworkSync = db.get('socialPosts').find({ id: demanda.sourceSocialPostId }).value();
    if (linkedPostForDateNetworkSync) {
      const postUpdates = {};
      // Só propaga data/rede preenchidas -- limpar a data ou a rede na
      // Demanda é uma divergência aceitável do card (nunca deixa o
      // Agendamento sem uma das duas, o que quebraria ele).
      if (manualDueDateValue && manualDueDateValue !== (linkedPostForDateNetworkSync.scheduledDate || null)) {
        postUpdates.scheduledDate = manualDueDateValue;
      }
      if (manualNetworkValue && manualNetworkValue !== (linkedPostForDateNetworkSync.platform || null)) {
        postUpdates.platform = manualNetworkValue;
      }
      if (Object.keys(postUpdates).length > 0) {
        postUpdates.updatedAt = new Date().toISOString();
        db.get('socialPosts').find({ id: linkedPostForDateNetworkSync.id }).assign(postUpdates).write();
        logAudit({
          user: req.user,
          entityType: 'socialPost',
          entityId: linkedPostForDateNetworkSync.id,
          entityLabel: `${postUpdates.platform || linkedPostForDateNetworkSync.platform} ${postUpdates.scheduledDate || linkedPostForDateNetworkSync.scheduledDate}`,
          action: 'update',
          details: 'Atualizado automaticamente: data de entrega/rede foi alterada direto numa demanda deste agendamento.'
        });
        // 139ª rodada: a DATA (não a rede, que é fixa por lado) também
        // precisa valer pro Agendamento do post espelhado (Instagram<->
        // Facebook), senão o Cronograma ficaria com datas divergentes
        // entre os dois lados do mesmo espelhamento.
        if (postUpdates.scheduledDate !== undefined) {
          const mirrorPartnerIdForDate = linkedPostForDateNetworkSync.mirroredToPostId || linkedPostForDateNetworkSync.mirroredFromPostId;
          if (mirrorPartnerIdForDate) {
            const mirrorPartnerPost = db.get('socialPosts').find({ id: mirrorPartnerIdForDate }).value();
            if (mirrorPartnerPost && mirrorPartnerPost.scheduledDate !== postUpdates.scheduledDate) {
              db.get('socialPosts').find({ id: mirrorPartnerIdForDate }).assign({ scheduledDate: postUpdates.scheduledDate, updatedAt: new Date().toISOString() }).write();
              logAudit({
                user: req.user,
                entityType: 'socialPost',
                entityId: mirrorPartnerIdForDate,
                entityLabel: `${mirrorPartnerPost.platform} ${postUpdates.scheduledDate}`,
                action: 'update',
                details: 'Atualizado automaticamente: data de postagem alterada no post espelhado (Instagram/Facebook) por uma edição de demanda.'
              });
            }
          }
        }
      }
    }
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id), recurringReset });
});

router.put('/:id/archive', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const archived = !!(req.body || {}).archived;
  const archivePayload = { archived, updatedAt: new Date().toISOString() };
  // 158ª rodada, 4º ajuste: arquivar manualmente (fora do fluxo de
  // concluir) também precisa parar qualquer cronômetro rodando -- mesmo
  // cuidado do PUT /:id acima (ver pararCronometrosRodando()).
  if (archived) archivePayload.timeTracking = pararCronometrosRodando(demanda.timeTracking);
  db.get('demandas').find({ id: req.params.id }).assign(archivePayload).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: archived ? 'archive' : 'unarchive', meta: { visibility: demanda.visibility } });
  // 99ª rodada: arquivar/desarquivar manualmente (fora do fluxo de
  // concluir) também é um dos campos que precisa ficar igual em toda
  // demanda-irmã do mesmo agendamento -- mesmo espírito do PUT /:id acima.
  if (demanda.sourceSocialPostId) {
    syncLinkedDemandas(
      demanda.sourceSocialPostId,
      { archived },
      req,
      demanda.id,
      archived ? 'Arquivada automaticamente: outra demanda do mesmo agendamento foi arquivada.' : 'Desarquivada automaticamente: outra demanda do mesmo agendamento foi desarquivada.'
    );
  }
  res.json({ ok: true });
});

// Sair do card (53ª rodada, pedido da Raquel: "se eu for colocada em um
// card, e quiser sair dele, eu posso sair e aí o card some automaticamente
// da minha lista. Mas ele permanece para as demais pessoas. Independente
// da forma que o card foi criado, por demanda, por planilha de influencer,
// por agendamento"). Tira só quem pediu de `assigneeIds` (e do
// `responsibleId`, se era ela a marcada) -- o card em si nunca é tocado
// pras outras pessoas, seja lá de onde ele tiver nascido (criado direto
// aqui, ou automaticamente a partir de um Agendamento/ação de Influencer:
// pra essa rota não faz diferença nenhuma, é sempre o mesmo campo
// `assigneeIds` do mesmo tipo de registro `demanda`).
router.post('/:id/leave', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  if (!(demanda.assigneeIds || []).includes(req.user.id)) {
    return res.status(400).json({ error: 'Você não está marcado(a) nessa demanda.' });
  }
  const assigneeIds = (demanda.assigneeIds || []).filter((id) => id !== req.user.id);
  const updates = { assigneeIds, updatedAt: new Date().toISOString() };
  if (demanda.responsibleId === req.user.id) updates.responsibleId = null;
  db.get('demandas').find({ id: demanda.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'update', details: `${req.user.name} saiu do card`, meta: { visibility: demanda.visibility } });
  res.json({ ok: true });
});

router.delete('/:id', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  // 53ª rodada, pedido da Raquel: antes, qualquer pessoa marcada (ou, no
  // Quadro Geral, qualquer pessoa logada) conseguia excluir a demanda pra
  // todo mundo. Agora só quem CRIOU o card pode excluir de vez -- quem só
  // foi marcado e quer se desvincular usa "Sair do card" (rota acima), que
  // não mexe em nada pra ninguém além de quem saiu.
  // 114ª rodada, bug encontrado em auditoria (pedido da Raquel: "conserte
  // esses bugs"): card-irmão gerado automaticamente a partir de um
  // agendamento tem createdBy = quem editou/criou o agendamento (ex.:
  // coordenadora), não necessariamente a própria pessoa marcada -- isso
  // fazia a regra "só quem criou pode excluir" impedir a própria dona do
  // card de excluí-lo, mesmo sendo a única pessoa marcada nele. Pra esses
  // cards (sourceSocialPostId preenchido), também libera quem está
  // marcado como responsável único do próprio card (assigneeIds) --
  // continua restrito só a ela mesma, nunca abre pra qualquer pessoa do
  // quadro. Demanda criada manualmente (sem sourceSocialPostId) mantém a
  // regra de sempre, sem nenhuma mudança.
  const isOwnAutoGeneratedCard = !!demanda.sourceSocialPostId && (demanda.assigneeIds || []).includes(req.user.id);
  // 158ª rodada (3º pedido), pedido literal da Raquel: "A coordenadora,
  // pode tirar as pessoas de demandas, excluir demandas, mudar status de
  // demandas de qualquer pessoa e em qualquer card." -- "tirar pessoas" e
  // "mudar status" (algumas linhas acima/abaixo, em `assigneeIds`/
  // `status`) nunca tiveram restrição nenhuma pra ninguém com acesso ao
  // card (ver `canAccess`/`findOr404` -- Quadro Geral é aberto a qualquer
  // pessoa logada; só a Área Pessoal continua fechada pra quem não criou/
  // foi marcado, sem mudança nenhuma aqui). "Excluir" era o único dos 3
  // que realmente travava pra ela -- só quem criou o card podia excluir
  // (53ª rodada). Agora gerente/coordenador(a)/admin também podem excluir
  // QUALQUER demanda do Quadro Geral, não só a que criaram -- reaproveita
  // `canChangeDueDate` (mesma regra de acesso já usada pra trocar data de
  // entrega, só admin/gerente/coordenador(a); mesmo arquivo, sem motivo
  // pra duplicar a função de novo aqui).
  if (demanda.createdBy !== req.user.id && !isOwnAutoGeneratedCard && !canChangeDueDate(req)) {
    return res.status(403).json({ error: 'Só quem criou a demanda, ou gerente/coordenador(a)/admin, pode excluí-la. Se você foi marcado(a) nela e quer sair, use "Sair do card".' });
  }
  // 36ª rodada: se essa demanda veio (via sourceSocialPostId) de um
  // agendamento criado a partir de uma ação de influencer, apagar o card
  // apaga o trio inteiro (demanda(s) irmãs + agendamento + ação de
  // influencer) -- pedido da Raquel: "se a ação é excluída... tudo que
  // está ligado a ela deve ser alterado também". Agendamento comum
  // (sem vínculo de influencer) mantém o comportamento de sempre: só a
  // própria demanda some.
  if (demanda.sourceSocialPostId) {
    const linkedPost = db.get('socialPosts').find({ id: demanda.sourceSocialPostId }).value();
    if (linkedPost && linkedPost.sourceInfluencerPostId) {
      deleteInfluencerTriad({ socialPostId: linkedPost.id }, req);
      return res.json({ ok: true });
    }
  }
  db.get('demandas').remove({ id: req.params.id }).write();
  const dir = path.join(uploadsRoot, req.params.id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'delete', meta: { visibility: demanda.visibility } });
  // 114ª rodada, pedido da Raquel (bug #4 da auditoria): quando UM card de
  // um grupo (demandas-irmãs do mesmo agendamento) é excluído
  // individualmente por aqui (sem ser o caminho do trio de influencer
  // acima, que já apaga tudo junto), as demandas-irmãs que sobram NÃO
  // mudam de estado -- só ganham uma nota informativa no Histórico, pra
  // quem abrir o card-irmão saber que uma pessoa saiu/foi removida do
  // grupo. Isso é só um aviso, nunca uma cascata de exclusão -- excluir o
  // card de uma pessoa nunca deve "levar junto" o card de outra.
  if (demanda.sourceSocialPostId) {
    const deletedPersonName = resolveUserName((demanda.assigneeIds || [])[0]);
    getSiblings(demanda.sourceSocialPostId, demanda.id).forEach((sib) => {
      logAudit({
        user: req.user,
        entityType: 'demanda',
        entityId: sib.id,
        entityLabel: sib.title,
        action: 'comment',
        details: `O card de ${deletedPersonName || 'uma pessoa'} deste mesmo agendamento foi excluído (por ${req.user.name}). Este card-irmão não foi afetado.`,
        meta: { visibility: sib.visibility }
      });
    });
  }
  res.json({ ok: true });
});

// Histórico de UMA demanda (card) — 22ª rodada, pedido da Raquel: "no
// card... deve aparecer o histórico daquele card, mostrando o que foi
// feito, alterado, excluído e quem foi que fez (nome e fotinho)".
// Reaproveita findOr404, que já barra quem não pode ver uma demanda
// pessoal (mesmo controle de acesso de sempre).
router.get('/:id/history', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const entries = db.get('auditLog').value()
    .filter((e) => e.entityType === 'demanda' && e.entityId === demanda.id)
    .slice()
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    .map((e) => ({
      id: e.id,
      action: e.action,
      details: e.details || '',
      createdAt: e.createdAt,
      userName: resolveUserName(e.userId, e.username),
      userPhoto: resolveUserPhoto(e.userId)
    }));
  res.json({ history: entries });
});

// Comentários (78ª rodada, pedido da Raquel: "no card, deve ter a opção de
// por comentários que ficam no histórico dele") -- vira só mais uma
// entrada no MESMO auditLog do histórico acima (`action: 'comment'`), sem
// precisar de uma coleção nova nem de uma tela separada: o comentário
// aparece junto com o resto do histórico, na ordem certa, com quem
// escreveu e quando. Mesmo controle de acesso de sempre (findOr404) —
// comentar numa demanda pessoal exige poder VER ela.
router.post('/:id/comments', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const text = ((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: 'Escreva um comentário.' });
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'comment', details: text, meta: { visibility: demanda.visibility } });
  // 99ª rodada, pedido da Raquel: comentário também é um dos campos que
  // precisa "aparecer pra todo mundo" -- registra o mesmo comentário no
  // Histórico de cada demanda-irmã do mesmo agendamento.
  if (demanda.sourceSocialPostId) {
    mirrorCommentToSiblings(demanda.sourceSocialPostId, demanda.id, text, req);
  }
  res.json({ ok: true });
});

// ---------- Cronômetro de tempo por pessoa (158ª rodada, item #122)
// ----------
// Pedido literal da Raquel: "Dentro do card (por pessoa, campo
// opcional -- um checkbox pra ativar): iniciar/parar cronômetro de
// tempo gasto na demanda; tempo registrado no card e no relatório da
// pessoa." É um cronômetro PESSOAL -- só a própria pessoa marcada
// (assigneeIds) liga/desliga e inicia/para o PRÓPRIO relógio; ninguém
// mais (nem o admin, nem quem criou o card) pode mexer no cronômetro de
// outra pessoa por aqui -- mesmo espírito do "post-it" dos Lembretes
// (123ª... item #123 desta mesma rodada), cada um só controla o seu.
function requireOwnAssignee(demanda, req, res) {
  if (!(demanda.assigneeIds || []).includes(req.user.id)) {
    res.status(403).json({ error: 'Só quem está marcado na demanda pode controlar o próprio cronômetro.' });
    return false;
  }
  return true;
}

// Liga/desliga o cronômetro pra ESTA pessoa nesta demanda (o checkbox
// opcional do pedido). Desligar enquanto o relógio está rodando para o
// relógio primeiro (acumula o tempo corrido até aqui) antes de desativar
// -- nunca perde tempo já contado, só esconde os controles de novo.
router.put('/:id/time-tracking', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  if (!requireOwnAssignee(demanda, req, res)) return;
  const enabled = !!(req.body || {}).enabled;
  const timeTracking = Object.assign({}, demanda.timeTracking || {});
  const existing = timeTracking[req.user.id] || { enabled: false, startedAt: null, totalSeconds: 0 };
  let totalSeconds = existing.totalSeconds || 0;
  if (!enabled && existing.startedAt) {
    totalSeconds += Math.max(0, Math.floor((Date.now() - new Date(existing.startedAt).getTime()) / 1000));
  }
  timeTracking[req.user.id] = {
    enabled,
    startedAt: enabled ? existing.startedAt : null,
    totalSeconds
  };
  db.get('demandas').find({ id: req.params.id }).assign({ timeTracking, updatedAt: new Date().toISOString() }).write();
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

// 158ª rodada, 3º ajuste (pedido explícito da Raquel: "somente 1
// cronômetro pode rodar por pessoa... sempre 1 rodando"): ao iniciar um
// cronômetro NOVO, para (e acumula o tempo corrido) qualquer outro
// cronômetro da MESMA pessoa que já estivesse rodando em OUTRA demanda
// -- nunca mais de 1 rodando ao mesmo tempo. Reaproveita exatamente a
// mesma conta de "tempo corrido" do stop manual (ver
// POST /:id/time-tracking/stop logo abaixo), só que varrendo todas as
// demandas em vez de uma só.
function pausarOutrosCronometrosRodando(userId, exceptDemandaId) {
  db.get('demandas').value().forEach((d) => {
    if (d.id === exceptDemandaId) return;
    const entry = (d.timeTracking || {})[userId];
    if (!entry || !entry.startedAt) return;
    const elapsed = Math.max(0, Math.floor((Date.now() - new Date(entry.startedAt).getTime()) / 1000));
    const timeTracking = Object.assign({}, d.timeTracking || {});
    timeTracking[userId] = Object.assign({}, entry, { startedAt: null, totalSeconds: (entry.totalSeconds || 0) + elapsed });
    db.get('demandas').find({ id: d.id }).assign({ timeTracking, updatedAt: new Date().toISOString() }).write();
  });
}

router.post('/:id/time-tracking/start', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  if (!requireOwnAssignee(demanda, req, res)) return;
  const timeTracking = Object.assign({}, demanda.timeTracking || {});
  const existing = timeTracking[req.user.id];
  if (!existing || !existing.enabled) {
    return res.status(400).json({ error: 'Ative o cronômetro desta demanda antes de iniciar.' });
  }
  // Já rodando: idempotente, não reinicia startedAt (evitaria perder o
  // tempo já corrido se a pessoa clicar "iniciar" 2x por engano).
  if (!existing.startedAt) {
    pausarOutrosCronometrosRodando(req.user.id, req.params.id);
    timeTracking[req.user.id] = Object.assign({}, existing, { startedAt: new Date().toISOString() });
    db.get('demandas').find({ id: req.params.id }).assign({ timeTracking, updatedAt: new Date().toISOString() }).write();
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

router.post('/:id/time-tracking/stop', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  if (!requireOwnAssignee(demanda, req, res)) return;
  const timeTracking = Object.assign({}, demanda.timeTracking || {});
  const existing = timeTracking[req.user.id];
  if (!existing || !existing.startedAt) {
    return res.status(400).json({ error: 'O cronômetro desta demanda não está rodando.' });
  }
  const elapsed = Math.max(0, Math.floor((Date.now() - new Date(existing.startedAt).getTime()) / 1000));
  timeTracking[req.user.id] = Object.assign({}, existing, { startedAt: null, totalSeconds: (existing.totalSeconds || 0) + elapsed });
  db.get('demandas').find({ id: req.params.id }).assign({ timeTracking, updatedAt: new Date().toISOString() }).write();
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

// ---------- checklist ----------
router.post('/:id/checklist', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const text = ((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: 'Escreva o item do checklist.' });
  // Responsável do item (30ª rodada): opcional, quem for marcado aqui passa
  // a pontuar no REIS DO MARKETING quando o item for concluído.
  const assigneeId = validUserId((req.body || {}).assigneeId);
  // Data de entrega do item (31ª rodada) — opcional, aceita já na criação.
  const dueDate = (req.body || {}).dueDate || null;
  // De qual marca é este item (79ª rodada) — opcional, aceita já na criação.
  const brand = validBrand((req.body || {}).brand);
  // 155ª rodada, pedido da Raquel: "ao clicar no quadradinho do check...
  // deve aparecer em baixo dele um espaço para colocar link ou arquivo,
  // referente aquel check concluido" -- os 2 campos já nascem nulos, o
  // link se preenche pelo PUT normal do item e o arquivo tem rota própria
  // (POST/DELETE /:id/checklist/:itemId/file, mais abaixo).
  const item = { id: nanoid(), text, done: false, assigneeId, doneAt: null, dueDate, brand, attachmentLink: null, attachmentFile: null };
  const checklist = [...(demanda.checklist || []), item];
  db.get('demandas').find({ id: req.params.id }).assign({ checklist, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'checklist_add', details: `Item adicionado ao checklist: "${text}"`, meta: { visibility: demanda.visibility } });
  // 99ª rodada, pedido da Raquel: checklist precisa ficar igual em toda
  // demanda-irmã do mesmo agendamento -- substitui o checklist inteiro
  // (não só o item novo) pra garantir que fica exatamente igual, mesmo se
  // as listas já tivessem divergido antes.
  if (demanda.sourceSocialPostId) {
    mirrorArrayField(demanda.sourceSocialPostId, demanda.id, 'checklist', checklist, req, `Item adicionado ao checklist (em outra demanda do mesmo agendamento): "${text}"`);
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

router.put('/:id/checklist/:itemId', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const { text, done, assigneeId, dueDate, brand, attachmentLink } = req.body || {};
  const before = (demanda.checklist || []).find((it) => it.id === req.params.itemId);
  const checklist = (demanda.checklist || []).map((it) => {
    if (it.id !== req.params.itemId) return it;
    const patch = Object.assign(
      {},
      text !== undefined ? { text } : {},
      done !== undefined ? { done: !!done } : {},
      assigneeId !== undefined ? { assigneeId: validUserId(assigneeId) } : {},
      // Data de entrega do item (31ª rodada) — envia string vazia/null pra
      // limpar, igual ao padrão já usado na dueDate do card inteiro.
      dueDate !== undefined ? { dueDate: dueDate || null } : {},
      // De qual marca é este item (79ª rodada) — mesmo padrão de limpar com
      // string vazia/null.
      brand !== undefined ? { brand: validBrand(brand) } : {},
      // Link solto digitado pela pessoa (155ª rodada) -- alternativa ao
      // arquivo enviado pela rota própria abaixo; mesmo padrão de limpar
      // com string vazia/null.
      attachmentLink !== undefined ? { attachmentLink: (attachmentLink || '').trim() || null } : {}
    );
    // doneAt (30ª rodada): marca o instante em que o item foi concluído —
    // é o que o REIS DO MARKETING usa pra saber se a conclusão foi NESTE
    // mês. Só mexe quando `done` está de fato mudando de valor (chega/sai
    // de concluído); grava/limpa junto com o done, nunca fica desalinhado.
    if (done !== undefined && !!done !== !!it.done) {
      patch.doneAt = done ? new Date().toISOString() : null;
    }
    return Object.assign({}, it, patch);
  });
  db.get('demandas').find({ id: req.params.id }).assign({ checklist, updatedAt: new Date().toISOString() }).write();
  // Histórico (22ª rodada): registra só quando algo de fato mudou (marcar/
  // desmarcar ou renomear) — evita entrada de histórico "vazia" pra
  // requisições que não alteraram nada.
  if (before) {
    const after = checklist.find((it) => it.id === req.params.itemId);
    let detail = '';
    if (after && done !== undefined && !!done !== !!before.done) {
      detail = (after.done ? 'Item do checklist marcado como concluído: ' : 'Item do checklist desmarcado: ') + `"${after.text}"`;
    } else if (after && text !== undefined && text !== before.text) {
      detail = `Item do checklist renomeado para "${after.text}"`;
    } else if (after && dueDate !== undefined && (after.dueDate || null) !== (before.dueDate || null)) {
      detail = `Data de entrega do item "${after.text}" ajustada para ${after.dueDate ? after.dueDate : 'sem data'}`;
    } else if (after && attachmentLink !== undefined && (after.attachmentLink || null) !== (before.attachmentLink || null)) {
      detail = after.attachmentLink ? `Link anexado ao item "${after.text}" do checklist` : `Link removido do item "${after.text}" do checklist`;
    }
    if (detail) logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'checklist_update', details: detail, meta: { visibility: demanda.visibility } });
  }
  // 99ª rodada: mesma sincronização de checklist do POST acima -- qualquer
  // edição de item (marcar/desmarcar, renomear, mudar data/responsável/marca)
  // replica o checklist inteiro pras demandas-irmãs.
  if (demanda.sourceSocialPostId) {
    mirrorArrayField(demanda.sourceSocialPostId, demanda.id, 'checklist', checklist, req, 'Checklist atualizado (em outra demanda do mesmo agendamento).');
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

router.delete('/:id/checklist/:itemId', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const target = (demanda.checklist || []).find((it) => it.id === req.params.itemId);
  const checklist = (demanda.checklist || []).filter((it) => it.id !== req.params.itemId);
  db.get('demandas').find({ id: req.params.id }).assign({ checklist, updatedAt: new Date().toISOString() }).write();
  if (target) logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'checklist_remove', details: `Item removido do checklist: "${target.text}"`, meta: { visibility: demanda.visibility } });
  // 99ª rodada: mesma sincronização de checklist -- remover um item
  // também precisa remover ele de todas as demandas-irmãs.
  if (demanda.sourceSocialPostId && target) {
    mirrorArrayField(demanda.sourceSocialPostId, demanda.id, 'checklist', checklist, req, `Item removido do checklist (em outra demanda do mesmo agendamento): "${target.text}"`);
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

// ---------- arquivos ----------
router.post('/:id/files', requireAuth, upload.single('file'), (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) {
    // Correção: o multer (diskStorage definido acima) já grava o arquivo em
    // disco ANTES deste handler rodar -- se a demanda não existe ou a
    // pessoa não tem acesso (404/403, já respondidos por findOr404 acima),
    // o arquivo ficaria órfão pra sempre na pasta de uploads. Apaga esse
    // arquivo aqui, sem reestruturar o multer.
    if (req.file && req.file.path) {
      try { fs.unlinkSync(req.file.path); } catch (e) { /* já pode não existir */ }
    }
    return;
  }
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo.' });
  const fileMeta = {
    id: nanoid(),
    name: req.file.originalname,
    url: `/uploads/demandas/${req.params.id}/${req.file.filename}`,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  const files = [...(demanda.files || []), fileMeta];
  db.get('demandas').find({ id: req.params.id }).assign({ files, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'file_upload', details: `Arquivo enviado: ${fileMeta.name}`, meta: { visibility: demanda.visibility } });
  // 99ª rodada, pedido da Raquel: arquivo precisa aparecer em toda
  // demanda-irmã do mesmo agendamento, não só na que recebeu o upload --
  // o arquivo físico continua guardado só na pasta de quem recebeu
  // (`req.params.id`, dentro de `uploadsRoot`), mas a URL já aponta pra lá
  // de qualquer lugar, então basta cada demanda-irmã ganhar a MESMA
  // entrada de metadado na própria lista `files` pra poder ver/baixar
  // igual. Cada demanda-irmã recebe o array completo (não só o item novo)
  // pra já corrigir qualquer divergência anterior também.
  if (demanda.sourceSocialPostId) {
    mirrorArrayField(demanda.sourceSocialPostId, demanda.id, 'files', files, req, `Arquivo adicionado (em outra demanda do mesmo agendamento): ${fileMeta.name}`);
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

router.delete('/:id/files/:fileId', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const target = (demanda.files || []).find((f) => f.id === req.params.fileId);
  const files = (demanda.files || []).filter((f) => f.id !== req.params.fileId);
  db.get('demandas').find({ id: req.params.id }).assign({ files, updatedAt: new Date().toISOString() }).write();
  if (target) {
    // 99ª rodada: como um arquivo agora pode aparecer em várias
    // demandas-irmãs mas só fica guardado de verdade na pasta de QUEM
    // RECEBEU o upload originalmente, a exclusão física precisa achar
    // essa pasta pela própria URL do arquivo (`/uploads/demandas/<id-de-
    // verdade>/<arquivo>`) -- nunca pelo `req.params.id` da rota, que
    // pode ser uma demanda-irmã diferente, sem a pasta física nenhuma.
    const urlParts = String(target.url || '').split('/').filter(Boolean); // ['uploads','demandas','<id>','<arquivo>']
    const ownerDemandaId = urlParts.length >= 3 ? urlParts[2] : req.params.id;
    const filePath = path.join(uploadsRoot, ownerDemandaId, path.basename(target.url));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'file_delete', details: `Arquivo removido: ${target.name}`, meta: { visibility: demanda.visibility } });
    // Mesma sincronização das outras mudanças -- remover o arquivo em
    // qualquer demanda-irmã remove ele de todas (a lista inteira some,
    // não só o metadado; o arquivo físico já foi apagado acima, uma vez
    // só, independente de quantas demandas-irmãs o estavam exibindo).
    if (demanda.sourceSocialPostId) {
      mirrorArrayField(demanda.sourceSocialPostId, demanda.id, 'files', files, req, `Arquivo removido (em outra demanda do mesmo agendamento): ${target.name}`);
    }
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

// ---------- arquivo/link por item do checklist (155ª rodada) ----------
router.post('/:id/checklist/:itemId/file', requireAuth, uploadChecklistItemFile.single('file'), (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) {
    // Mesma correção já usada em POST /:id/files acima: o multer grava o
    // arquivo em disco ANTES deste handler rodar -- se a demanda não
    // existe/não tem acesso, o arquivo ficaria órfão pra sempre.
    if (req.file && req.file.path) {
      try { fs.unlinkSync(req.file.path); } catch (e) { /* já pode não existir */ }
    }
    return;
  }
  const before = (demanda.checklist || []).find((it) => it.id === req.params.itemId);
  if (!before) {
    if (req.file && req.file.path) {
      try { fs.unlinkSync(req.file.path); } catch (e) { /* já pode não existir */ }
    }
    return res.status(404).json({ error: 'Item do checklist não encontrado.' });
  }
  if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo.' });
  // Substitui o arquivo anterior desse mesmo item, se tinha (1 arquivo por
  // item, nunca acumula) -- apaga o físico antigo pra não ficar órfão.
  if (before.attachmentFile && before.attachmentFile.url) {
    const oldPath = path.join(__dirname, '..', 'data', before.attachmentFile.url.replace(/^\//, ''));
    if (fs.existsSync(oldPath)) { try { fs.unlinkSync(oldPath); } catch (e) { /* ignora */ } }
  }
  const fileMeta = {
    id: nanoid(),
    name: req.file.originalname,
    url: `/uploads/demandas/${req.params.id}/checklist/${req.params.itemId}/${req.file.filename}`,
    size: req.file.size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: req.user.id,
    uploadedByName: req.user.name
  };
  const checklist = (demanda.checklist || []).map((it) => (it.id === req.params.itemId ? Object.assign({}, it, { attachmentFile: fileMeta }) : it));
  db.get('demandas').find({ id: req.params.id }).assign({ checklist, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'checklist_update', details: `Arquivo anexado ao item "${before.text}" do checklist: ${fileMeta.name}`, meta: { visibility: demanda.visibility } });
  // 99ª rodada (reaproveitado aqui): mesma sincronização de checklist --
  // anexar arquivo num item replica o checklist inteiro pras demandas-irmãs.
  if (demanda.sourceSocialPostId) {
    mirrorArrayField(demanda.sourceSocialPostId, demanda.id, 'checklist', checklist, req, `Arquivo anexado a um item do checklist (em outra demanda do mesmo agendamento): ${fileMeta.name}`);
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

router.delete('/:id/checklist/:itemId/file', requireAuth, (req, res) => {
  const demanda = findOr404(req, res);
  if (!demanda) return;
  const before = (demanda.checklist || []).find((it) => it.id === req.params.itemId);
  if (!before || !before.attachmentFile) return res.status(404).json({ error: 'Esse item não tem arquivo anexado.' });
  const removedName = before.attachmentFile.name;
  const filePath = path.join(__dirname, '..', 'data', before.attachmentFile.url.replace(/^\//, ''));
  if (fs.existsSync(filePath)) { try { fs.unlinkSync(filePath); } catch (e) { /* ignora */ } }
  const checklist = (demanda.checklist || []).map((it) => (it.id === req.params.itemId ? Object.assign({}, it, { attachmentFile: null }) : it));
  db.get('demandas').find({ id: req.params.id }).assign({ checklist, updatedAt: new Date().toISOString() }).write();
  logAudit({ user: req.user, entityType: 'demanda', entityId: demanda.id, entityLabel: demanda.title, action: 'checklist_update', details: `Arquivo removido do item "${before.text}" do checklist: ${removedName}`, meta: { visibility: demanda.visibility } });
  if (demanda.sourceSocialPostId) {
    mirrorArrayField(demanda.sourceSocialPostId, demanda.id, 'checklist', checklist, req, `Arquivo removido de um item do checklist (em outra demanda do mesmo agendamento): ${removedName}`);
  }
  res.json({ demanda: serialize(db.get('demandas').find({ id: req.params.id }).value(), req.user.id) });
});

module.exports = router;
