// 109ª rodada, pedido da Raquel: "quero poder enviar e-mail de notificação
// para o email de cada membro da equipe -- somente as notificações de: ...
// pedido de aprovação em espera a mais de 24 horas (somente para quem
// aprova) ...".
//
// Terceiro recurso baseado em temporizador de verdade da Papoi (ver
// utils/pontoReminders.js, 47ª rodada, e utils/demandaAtrasadaReminders.js,
// também 109ª rodada). Só e-mail (sem recado/push) -- mesmo motivo
// explicado em utils/demandaAtrasadaReminders.js.
//
// Cobre os 2 lugares da Papoi que têm um conceito de "esperando
// aprovação":
//  - Agendamento de redes sociais (routes/socialPosts.js): post com
//    `approvalStatus` 'pendente' (default quando o campo nunca foi
//    gravado, ver serialize() ali) E `pendingApprovalSince` preenchido
//    (campo novo desta rodada -- post de antes dela não tem, fica de fora
//    até a próxima vez que a aprovação dele for tocada).
//  - Demandas (routes/demandas.js): card com status 'aprovacao' ("Em
//    Aprovação") E `pendingApprovalSince` preenchido (mesma lógica, campo
//    novo).
//
// "Quem aprova": só gerente/coordenador(a) ou admin da Plataforma --
// mesmo público de `canApprove` (routes/socialPosts.js) e do equivalente
// duplicado em routes/demandas.js. Demandas não tem uma trava de
// permissão de verdade pra quem marca "Em Aprovação" (quadro é livre,
// qualquer um move qualquer card pra qualquer status) -- usar o mesmo
// público de "quem aprova" de Agendamento foi decisão própria, por ser o
// único grupo com esse papel já estabelecido na Papoi; fácil de ajustar
// se a Raquel quiser outro público pra Demandas especificamente.
//
// 159ª rodada, pedido da Raquel (depois de ver 5 e-mails separados
// chegarem quase juntos, 1 por post): "sim deve vir um e-mail diário
// resumindo tudo." -- antes disparava 1 e-mail por post/demanda pendente
// por dia (dedup por entidade); agora é 1 único e-mail por dia, pra quem
// aprova, LISTANDO tudo que estiver pendente há mais de 24h no momento da
// checagem (continua dentro do padrão "1x por dia enquanto continuar
// esperando"). Dedup mudou de "por entidade" pra "por dia" -- reaproveita
// a mesma coleção `pendingApprovalEmailFired`, só que agora com uma linha
// `{ digest: true, dateStr }` em vez de uma por post/demanda; as linhas
// antigas (de antes desta rodada) ficam como dado morto, inofensivo, sem
// precisar de migração. Se não tiver NADA pendente há mais de 24h no
// momento da checagem, não manda e-mail nenhum (mesmo pedido de antes:
// "deve vir um aviso apenas quando tiver algo para aprovar").
//
// Checa de 30 em 30 minutos.

const db = require('../db');
const { sendEmailToUsers } = require('./mailer');
const { nowSaoPaulo } = require('./pontoReminders');
// 159ª rodada, pedido da Raquel: "deixe ele configurado com a id visual
// do papoi" -- mesmo template de e-mail usado pela senha nova
// (routes/auth.js) e pelos recados automáticos (routes/recados.js).
const { renderBrandedEmail, papoiLogoAttachment } = require('./emailTemplate');

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const THRESHOLD_MS = 24 * 60 * 60 * 1000;
const FIRED_LOG_RETENTION_DAYS = 3;
const APP_BASE_URL = (process.env.PAPOI_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function approverIds() {
  return db.get('users').value()
    .filter((u) => u.isSuperAdmin || u.cargo === 'gerente' || u.cargo === 'coordenador')
    .map((u) => u.id);
}

// Dedup por DIA (159ª rodada) -- 1 registro `{ digest: true, dateStr }`
// por dia em que o resumo já foi enviado, independente de quantos
// posts/demandas entraram na lista daquele dia.
function digestAlreadySentToday(dateStr) {
  return !!db.get('pendingApprovalEmailFired').find({ digest: true, dateStr }).value();
}

function markDigestSent(dateStr) {
  db.get('pendingApprovalEmailFired').push({ digest: true, dateStr, firedAt: new Date().toISOString() }).write();
}

function pruneFiredLog(todayStr) {
  const cutoff = new Date(todayStr + 'T00:00:00');
  cutoff.setDate(cutoff.getDate() - FIRED_LOG_RETENTION_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  db.get('pendingApprovalEmailFired').remove((f) => f.dateStr < cutoffStr).write();
}

function waitingTooLong(sinceIso) {
  if (!sinceIso) return false;
  const since = new Date(sinceIso).getTime();
  if (Number.isNaN(since)) return false;
  return Date.now() - since >= THRESHOLD_MS;
}

function checkAndSendPendingApprovalEmails() {
  const { dateStr } = nowSaoPaulo();
  pruneFiredLog(dateStr);
  const approvers = approverIds();
  if (approvers.length === 0) return;
  if (digestAlreadySentToday(dateStr)) return;

  const items = [];

  const posts = db.get('socialPosts').value();
  posts.forEach((p) => {
    const effectiveApprovalStatus = p.approvalStatus || 'pendente';
    if (effectiveApprovalStatus !== 'pendente') return;
    if (!waitingTooLong(p.pendingApprovalSince)) return;
    const postTitle = p.subject && p.subject.trim() ? p.subject.trim() : `${p.platform} · ${p.scheduledDate || 'sem data'}`;
    items.push({ type: 'post', title: postTitle, since: p.pendingApprovalSince });
  });

  const demandas = db.get('demandas').value();
  demandas.forEach((d) => {
    if (d.status !== 'aprovacao' || d.archived) return;
    if (!waitingTooLong(d.pendingApprovalSince)) return;
    items.push({ type: 'demanda', title: d.title, since: d.pendingApprovalSince });
  });

  if (items.length === 0) return;

  const textoSimples = `Aviso Papoi: ${items.length === 1 ? 'há 1 pendência' : `há ${items.length} pendências`} de aprovação esperando há mais de 24 horas:\n\n` +
    items.map((it) => `- [${it.type === 'post' ? 'Post' : 'Demanda'}] ${it.title}`).join('\n');

  const bodyHtml = `
    <p style="margin:0 0 16px 0;">${items.length === 1 ? 'Há <strong>1 pendência</strong> de aprovação' : `Há <strong>${items.length} pendências</strong> de aprovação`} esperando há mais de 24 horas:</p>
    <ul style="margin:0 0 16px 0;padding-left:20px;">
      ${items.map((it) => `<li style="margin-bottom:6px;"><strong>${it.type === 'post' ? 'Post' : 'Demanda'}:</strong> ${escapeHtml(it.title)}</li>`).join('\n      ')}
    </ul>`;
  const htmlBranded = renderBrandedEmail({ bodyHtml, cta: { text: 'Abrir a Papoi', url: APP_BASE_URL } });

  sendEmailToUsers(approvers, {
    subject: items.length === 1 ? `Aprovação pendente há mais de 24h -- ${items[0].title}` : `${items.length} aprovações pendentes há mais de 24h -- resumo diário`,
    text: textoSimples,
    html: htmlBranded,
    attachments: [papoiLogoAttachment()]
  });
  markDigestSent(dateStr);
}

let started = false;
function startAprovacaoPendenteReminderScheduler() {
  if (started) return; // idempotente — evita 2 intervalos se for chamado 2x por engano
  started = true;
  setInterval(checkAndSendPendingApprovalEmails, CHECK_INTERVAL_MS);
}

module.exports = {
  startAprovacaoPendenteReminderScheduler,
  // Exportado só pra teste automatizado poder chamar a checagem sob
  // demanda (em vez de esperar o setInterval de verdade rodar).
  checkAndSendPendingApprovalEmails
};
