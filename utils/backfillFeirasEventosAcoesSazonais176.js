const db = require('../db');
const feirasRouter = require('../routes/feiras');
const eventosRouter = require('../routes/eventos');

// 176ª rodada, pedido da Raquel: "ao criar um evento ou uma feira, além de
// ir o valor no budget, deve aparecer em gerenciamento de ações sazonais
// ... Mas tudo que já está cadastrado deve se manter, precisa estar bem
// sincronizado." A sincronia nova (ver notifyAcoesSazonaisFeira em
// routes/feiras.js e notifyAcoesSazonaisEvento em routes/eventos.js) só
// dispara quando uma Feira/Evento é criada, editada ou tem um item
// mexido -- então, sem isso, TODA Feira e Evento já cadastrados antes
// desta rodada só apareceriam em Ações Sazonais na próxima vez que
// alguém tocasse neles pela tela (o que pode nunca acontecer pra um
// evento antigo já encerrado). Esta migração roda uma vez (idempotente,
// mesmo padrão de oneTimeMigrationsCompleted já usado nas migrações
// anteriores) e empurra TODAS as feiras e eventos já existentes pra
// Ações Sazonais de uma vez, best-effort (nunca derruba o boot do
// servidor se o outro serviço estiver fora do ar -- nesse caso, como a
// migração só marca "concluída" DEPOIS de disparar todas as chamadas,
// não HOUVE confirmação de entrega; mas como o próprio notifyAcoesSazonais
// já é best-effort/silencioso por natureza, e qualquer edição futura
// dessas mesmas feiras/eventos reenvia tudo de novo mesmo assim, não há
// necessidade de travar o boot esperando resposta de rede).
const MIGRATION_NAME = 'backfillFeirasEventosAcoesSazonais176';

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

function backfillFeirasEventosAcoesSazonais176() {
  if (hasOneTimeMigrationRun(MIGRATION_NAME)) return;

  const feiras = db.get('feiras').value() || [];
  const eventos = db.get('eventos').value() || [];

  feiras.forEach((feira) => {
    feirasRouter.notifyAcoesSazonaisFeira(feira);
  });
  eventos.forEach((evento) => {
    eventosRouter.notifyAcoesSazonaisEvento(evento);
  });

  console.log(`[backfillFeirasEventosAcoesSazonais176] Disparada a sincronia pra ${feiras.length} feira(s) e ${eventos.length} evento(s) já cadastrados (best-effort -- confira o log de [acoesSazonaisSync] acima/abaixo pra ver se o outro serviço respondeu).`);
  markOneTimeMigrationRun(MIGRATION_NAME);
}

module.exports = { backfillFeirasEventosAcoesSazonais176 };
