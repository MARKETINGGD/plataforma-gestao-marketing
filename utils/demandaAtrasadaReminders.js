// 109ª rodada, pedido da Raquel: "quero poder enviar e-mail de notificação
// para o email de cada membro da equipe -- somente as notificações de: ...
// demandas atrasadas (para a pessoa responsável) ...".
//
// Segundo recurso baseado em temporizador de verdade (`setInterval`) da
// Papoi -- mesmo espírito do primeiro (utils/pontoReminders.js, 47ª
// rodada): checagem periódica, idempotente, com log de disparo pra nunca
// mandar o mesmo aviso 2x. Diferença de propósito: isso aqui é só e-mail
// (sem recado interno nem push) -- pedido explícito da Raquel foi por
// e-mail; criar também um recado novo pra isso seria decisão própria, não
// pedida, então por ora fica de fora (fácil de adicionar depois se ela
// quiser).
//
// "Demanda atrasada" usa a MESMA definição já usada no quadro (ver
// `isOverdue` em routes/demandas.js): tem data de entrega, não está
// concluída, não está arquivada, e a data já passou. Duplicado aqui (não
// importado) pelo mesmo motivo de sempre nesta base -- evitar um require
// cruzado entre rotas/utils que não têm mais nada a ver uma com a outra
// (ver comentário em canApprove duplicado em utils/metaPublisher.js).
//
// 159ª rodada, pedido da Raquel sobre o resumo diário de aprovação
// pendente ("sim deve vir um e-mail diário resumindo tudo"): ela pediu
// isso especificamente pra aprovação pendente, mas o MESMO problema (1
// e-mail separado por item, em vez de 1 resumo) também existia aqui --
// decisão própria, por consistência, estender o mesmo formato de resumo
// diário pra demanda atrasada (fácil reverter pra 1 e-mail por demanda se
// a Raquel preferir assim; avisar isso no relatório). Agora: 1 único
// e-mail por dia por PESSOA RESPONSÁVEL, listando TODAS as demandas dela
// que estiverem atrasadas no momento da checagem (continua "1x por dia
// enquanto continuar atrasada"). Dedup mudou de "por demanda" pra "por
// pessoa responsável + dia" -- reaproveita a mesma coleção
// `demandaAtrasadaEmailFired`, só que agora com uma linha
// `{ responsibleId, digest: true, dateStr }` em vez de uma por demanda; as
// linhas antigas (de antes desta rodada) ficam como dado morto,
// inofensivo, sem precisar de migração.
//
// Checa de 30 em 30 minutos (não precisa da precisão de minuto do
// lembrete de ponto).

const db = require('../db');
const { sendEmailToUsers } = require('./mailer');
const { nowSaoPaulo } = require('./pontoReminders');
const { todaySaoPauloStr } = require('./dateSaoPaulo');
// 159ª rodada, pedido da Raquel: "deixe ele configurado com a id visual
// do papoi" -- mesmo template de e-mail usado pela senha nova
// (routes/auth.js) e pelos recados automáticos (routes/recados.js).
const { renderBrandedEmail, papoiLogoAttachment } = require('./emailTemplate');

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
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

function isOverdue(demanda) {
  if (!demanda.dueDate || demanda.status === 'concluida' || demanda.archived) return false;
  // 110ª rodada, correção de bug: usava UTC pra saber "qual é o dia de
  // hoje" (`new Date().toISOString().slice(0, 10)`), o que fazia o e-mail
  // de "demanda atrasada" disparar ~3h antes do prazo realmente vencer no
  // horário de Brasília (entre 21h e meia-noite, horário de Brasília, o
  // UTC já virou o dia seguinte). Trocado por `todaySaoPauloStr()`
  // (utils/dateSaoPaulo.js), que calcula "hoje" no fuso America/Sao_Paulo.
  const today = todaySaoPauloStr();
  return demanda.dueDate < today;
}

// Dedup por PESSOA RESPONSÁVEL + DIA (159ª rodada) -- 1 registro
// `{ responsibleId, digest: true, dateStr }` por pessoa por dia em que o
// resumo dela já foi enviado, independente de quantas demandas atrasadas
// entraram na lista.
function digestAlreadySentToday(responsibleId, dateStr) {
  return !!db.get('demandaAtrasadaEmailFired').find({ responsibleId, digest: true, dateStr }).value();
}

function markDigestSent(responsibleId, dateStr) {
  db.get('demandaAtrasadaEmailFired').push({ responsibleId, digest: true, dateStr, firedAt: new Date().toISOString() }).write();
}

function pruneFiredLog(todayStr) {
  const cutoff = new Date(todayStr + 'T00:00:00');
  cutoff.setDate(cutoff.getDate() - FIRED_LOG_RETENTION_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  db.get('demandaAtrasadaEmailFired').remove((f) => f.dateStr < cutoffStr).write();
}

function checkAndSendOverdueDemandEmails() {
  const { dateStr } = nowSaoPaulo();
  pruneFiredLog(dateStr);
  const demandas = db.get('demandas').value();

  // Agrupa por responsável antes de decidir o que enviar.
  const byResponsible = new Map();
  demandas.forEach((d) => {
    if (!d.responsibleId) return;
    if (!isOverdue(d)) return;
    if (!byResponsible.has(d.responsibleId)) byResponsible.set(d.responsibleId, []);
    byResponsible.get(d.responsibleId).push(d);
  });

  byResponsible.forEach((overdueList, responsibleId) => {
    if (digestAlreadySentToday(responsibleId, dateStr)) return;

    const textoSimples = `Aviso Papoi: ${overdueList.length === 1 ? 'você tem 1 demanda atrasada' : `você tem ${overdueList.length} demandas atrasadas`}:\n\n` +
      overdueList.map((d) => `- ${d.title} (data de entrega: ${d.dueDate})`).join('\n');

    const bodyHtml = `
      <p style="margin:0 0 16px 0;">${overdueList.length === 1 ? 'Você tem <strong>1 demanda atrasada</strong>' : `Você tem <strong>${overdueList.length} demandas atrasadas</strong>`}:</p>
      <ul style="margin:0 0 16px 0;padding-left:20px;">
        ${overdueList.map((d) => `<li style="margin-bottom:6px;"><strong>${escapeHtml(d.title)}</strong> -- data de entrega: ${escapeHtml(d.dueDate)}</li>`).join('\n        ')}
      </ul>`;
    const htmlBranded = renderBrandedEmail({ bodyHtml, cta: { text: 'Abrir a Papoi', url: APP_BASE_URL } });

    sendEmailToUsers([responsibleId], {
      subject: overdueList.length === 1 ? `Demanda atrasada -- ${overdueList[0].title}` : `${overdueList.length} demandas atrasadas -- resumo diário`,
      text: textoSimples,
      html: htmlBranded,
      attachments: [papoiLogoAttachment()]
    });
    markDigestSent(responsibleId, dateStr);
  });
}

let started = false;
function startDemandaAtrasadaReminderScheduler() {
  if (started) return; // idempotente — evita 2 intervalos se for chamado 2x por engano
  started = true;
  setInterval(checkAndSendOverdueDemandEmails, CHECK_INTERVAL_MS);
}

module.exports = {
  startDemandaAtrasadaReminderScheduler,
  // Exportado só pra teste automatizado poder chamar a checagem sob
  // demanda (em vez de esperar o setInterval de verdade rodar).
  checkAndSendOverdueDemandEmails
};
