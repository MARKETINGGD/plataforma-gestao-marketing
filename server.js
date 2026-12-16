require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const app = express();
app.use(cors());
app.use(express.json());

// Pasta onde ficam os anexos das Demandas — no mesmo volume de dados usado
// pelo db.json, então sobrevive aos deploys.
const uploadsDir = path.join(__dirname, 'data', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/dashboards', require('./routes/dashboards'));
app.use('/api/budget', require('./routes/budget'));
app.use('/api/demandas', require('./routes/demandas'));
app.use('/api/labels', require('./routes/labels'));
app.use('/api/recados', require('./routes/recados'));
app.use('/api/lembretes', require('./routes/lembretes'));
app.use('/api/social-posts', require('./routes/socialPosts'));
// Conectar Agendamento de Redes Sociais à API de verdade da Meta (54ª
// rodada) — ver routes/socialAccounts.js.
app.use('/api/social-accounts', require('./routes/socialAccounts'));
app.use('/api/brindes', require('./routes/brindes'));
// Pagamentos (100ª rodada) -- Controle de Assinaturas, Controle de
// Pagamentos (Cartão/Mensal/Extras) e Terceirizados. Ver routes/pagamentos.js.
app.use('/api/pagamentos', require('./routes/pagamentos'));
// Fornecedores (102ª rodada) -- cadastro completo, alimentado desde a
// 101ª rodada por utils/fornecedoresHelper.js. Ver routes/fornecedores.js.
app.use('/api/fornecedores', require('./routes/fornecedores'));
app.use('/api/retiradas-internas', require('./routes/retiradasInternas'));
app.use('/api/influencers', require('./routes/influencers'));
// Análise de Influencer (89ª rodada) — ver routes/influencerAnalises.js.
app.use('/api/influencer-analises', require('./routes/influencerAnalises'));
// Propostas de Influencer (158ª rodada, item #117) — ver routes/influencerPropostas.js.
app.use('/api/influencer-propostas', require('./routes/influencerPropostas'));
app.use('/api/produtos', require('./routes/produtos'));
app.use('/api/expositores', require('./routes/expositores'));
app.use('/api/feiras', require('./routes/feiras'));
// Eventos (rodada "Feiras e Eventos", pedido da Raquel) — mesmo formato de
// Feiras acima, módulo próprio. Ver routes/eventos.js.
app.use('/api/eventos', require('./routes/eventos'));
app.use('/api/captacoes', require('./routes/captacoes'));
app.use('/api/agenda', require('./routes/agenda'));
app.use('/api/integrations', require('./routes/integrations'));
app.use('/api/chat', require('./routes/chat'));
// Notificação push de verdade, funciona com o app fechado (81ª rodada) —
// ver utils/webPush.js e routes/push.js.
app.use('/api/push', require('./routes/push'));
// Campanha Cooperada (43ª rodada) — ver routes/campanhaCooperada.js.
app.use('/api/campanha-cooperada', require('./routes/campanhaCooperada'));
// Link externo genérico (66ª rodada) — só o resolvedor "de qual recurso é
// esse token" mora aqui; cada recurso mantém seu próprio GET /public/:token
// com os dados de verdade (ver routes/budget.js, feiras.js, brindes.js,
// campanhaCooperada.js).
app.use('/api/share-links', require('./routes/shareLinksPublic'));
// Backup completo (rodada de segurança, 15/10/2026) — ver routes/backup.js.
app.use('/api/backup', require('./routes/backup'));
// Ausências (104ª rodada) -- calendário de férias/afastamentos/saídas
// fora do horário, dentro de Usuários. Ver routes/ausencias.js.
app.use('/api/ausencias', require('./routes/ausencias'));
// 156a rodada, pedido da Raquel: "eu quero que ele pertenca a plataforma,
// que fique dentro dela. Com o login dela, mas quero que mantenha o link
// externo de visualizacao" -- Trafego Pago migrado de um app Railway
// separado pra dentro da Papoi como modulo nativo (mesmo login/sessao,
// dados nas colecoes trafegoPago* do db.js, permissao pela chave
// permissions.trafegoPago que ja existia). Ver routes/trafegoPago.js.
app.use('/api/trafego-pago', require('./routes/trafegoPago'));

// 158a rodada, item #124: Ações Sazonais migrado do app Railway separado
// (dashboard-acoes-sazonais) pra dentro da Papoi como modulo nativo,
// mesmo padrao do Trafego Pago acima -- mesmo login/sessao, dados nas
// colecoes acoesSazonais* do db.js, permissao pela chave
// permissions.acoesSazonais que ja existia (antes so controlava a
// visibilidade do card no hub via iframe; agora tambem controla edicao).
// Backend apenas por enquanto -- ver claude/PLANO-MIGRACAO-ACOES-SAZONAIS-124.md
// (frontend nativo e migracao de dados reais do Railway ainda pendentes,
// o iframe antigo em public/app.js continua funcionando ate o corte).
// Ver routes/acoesSazonais.js.
app.use('/api/acoes-sazonais', require('./routes/acoesSazonais'));

// Importação automática (só roda uma vez) do orçamento 2026 real da
// GhelPlus e da De Bacco, vindo das planilhas oficiais — agora linha a
// linha (25ª rodada: fornecedor, título da compra e quantidade por
// lançamento), substituindo os agregados por categoria/mês das rodadas
// 23/24 — ver utils/seedBudget2026GhelplusGranular.js e
// utils/seedBudget2026DebaccoGranular.js (a migração segura de agregado
// pra granular está documentada em cada um desses arquivos).
require('./utils/seedBudget2026GhelplusGranular').seedBudget2026GhelplusGranular();
require('./utils/seedBudget2026DebaccoGranular').seedBudget2026DebaccoGranular();
// 172ª rodada: a planilha antiga do GhelPlus só tinha valores 2025 na aba
// "BUDGET PLANEJADO 2025" (sem aba Realizado 2025), e o Budget da Papoi
// estava zerado pra 2025 — ver utils/seedBudget2025Ghelplus.js (não inclui
// Feiras e Eventos nem Transporte de propósito, ver nota no próprio seed).
require('./utils/seedBudget2025Ghelplus').seedBudget2025Ghelplus();
// 41ª rodada: importação única do histórico de feiras (FEICON/GhelPlus
// 2025+2026 — ver utils/seedFeirasGhelplus2025_2026.js). ExpoRevestir/De
// Bacco entrou na 42ª rodada, quando a Raquel mandou o link certo — ver
// utils/seedFeirasExporevestirDebacco2025_2026.js.
require('./utils/seedFeirasGhelplus2025_2026').seedFeirasGhelplus2025_2026();
require('./utils/seedFeirasExporevestirDebacco2025_2026').seedFeirasExporevestirDebacco2025_2026();
// 34ª rodada: completa retroativamente demandas ligadas a agendamentos
// já publicados, ou a grupos onde alguém já tinha concluído manualmente
// antes desse recurso existir (ver utils/demandCascade.js).
require('./utils/migrateAutoCompleteDemandasFromPosts').migrateAutoCompleteDemandasFromPosts();
// 36ª rodada: dá lastCompletedAt retroativo pra demanda já concluída antes
// desse campo existir (ver utils/migrateLastCompletedAt.js).
require('./utils/migrateLastCompletedAt').migrateLastCompletedAt();
// 37ª rodada: dá `brand` retroativo pra demanda que já veio de um
// agendamento/ação de influencer antes desse campo existir (ver
// utils/migrateDemandaBrand.js).
require('./utils/migrateDemandaBrand').migrateDemandaBrand();
// 99ª rodada: reconcilia retroativamente qualquer grupo de demandas-irmãs
// que tenha ficado divergente ANTES da sincronização total entre elas
// existir (ver utils/demandCascade.js e utils/migrateReconcileSiblingDemandas99.js) --
// pedido explícito da Raquel pra garantir que nenhum card-irmão ficou
// desatualizado em relação aos outros.
require('./utils/migrateReconcileSiblingDemandas99').migrateReconcileSiblingDemandas99();
// 100ª rodada: importação única (idempotente) das planilhas "CONTROLE DE
// PAGAMENTOS" e "CONTROLE DE ASSINATURAS MKT" que a Raquel colou direto no
// chat -- ver utils/seedPagamentosImport2026.js. Nasce tudo com
// `historicalImport: true`, pra nunca lançar automaticamente no Budget
// (regra explícita dela).
require('./utils/seedPagamentosImport2026').seedPagamentosImport2026();
// 42ª rodada: dá `concorrentes[]` retroativo pra análise de concorrência
// criada antes da tela suportar várias marcas por análise (ver
// utils/migrateConcorrenciaMultiMarca.js), e importa (uma vez só) a
// planilha "PRODUTOS GHELPLUS" que a Raquel mandou (GhelPlus x
// Tramontina/Forminox/Fabrinox — ver
// utils/seedConcorrenciaGhelplusImport2026.js).
require('./utils/migrateConcorrenciaMultiMarca').migrateConcorrenciaMultiMarca();
require('./utils/seedConcorrenciaGhelplusImport2026').seedConcorrenciaGhelplusImport2026();
// 47ª rodada: importação única dos horários de ponto que a Raquel mandou
// por print, casando pelo nome já cadastrado (ver
// utils/migratePontoScheduleInicial.js).
require('./utils/migratePontoScheduleInicial').migratePontoScheduleInicial();
// 107ª rodada: o tipo "Jornada Incompleta" (criado na 106ª) foi fundido em
// "Saída fora do horário" (tipo `saida`) -- converte qualquer registro
// antigo que por acaso já exista com o tipo extinto (ver
// utils/migrateConvertJornadaIncompleta107.js). E corrige o TEXTO de
// comunicados de ausência já enviados antes da correção estará/esteve
// existir, trocando pro passado só quando a data já passou, sem tocar em
// nada que ainda esteja certo (ver utils/migrateFixAusenciaTense107.js).
require('./utils/migrateConvertJornadaIncompleta107').migrateConvertJornadaIncompleta107();
require('./utils/migrateFixAusenciaTense107').migrateFixAusenciaTense107();

// 140ª rodada, pedido da Raquel: importa, uma única vez, os gastos de
// "ExpoRevestir 2027" (De Bacco) que já estavam lançados no Budget mas
// nunca viraram item na tela de Feiras (ver
// utils/migrateImportExpoRevestirFeiraItems140.js) -- nunca move/apaga o
// lançamento original do Budget, só copia os valores.
require('./utils/migrateImportExpoRevestirFeiraItems140').migrateImportExpoRevestirFeiraItems140();

// 141ª rodada: correção da 140ª rodada acima -- ela não achou nenhum
// lançamento pra importar (filtrava por `year === 2027`, mas os
// lançamentos de "ExpoRevestir 2027" foram importados com `year: 2026`,
// o ano orçamentário, não o ano do evento citado no título) e tinha se
// marcado como concluída mesmo sem importar nada. Esta roda de novo com o
// filtro corrigido (ver utils/migrateImportExpoRevestirFeiraItems141.js).
require('./utils/migrateImportExpoRevestirFeiraItems141').migrateImportExpoRevestirFeiraItems141();

// 161ª rodada, pedido da Raquel: "ao atualizar os valores dela [feira],
// seja atualizado o budget e ao atualizar o budget ... tbm puxe nessa
// tabela, isso tudo deve ser automatico" -- os itens de "ExpoRevestir
// 2027" criados pelas migrações 140ª/141ª acima nasceram marcados
// `origem: 'import'`, o que bloqueia a sincronia automática pra sempre
// (ver routes/feiras.js). Esta liga de verdade cada item ao(s)
// lançamento(s) de onde seus valores vieram e muda pra `origem: 'manual'`
// -- dali pra frente sincroniza nos dois sentidos, igual qualquer outro
// item (ver utils/linkExpoRevestir2027FeiraItemsToBudget161.js).
require('./utils/linkExpoRevestir2027FeiraItemsToBudget161').linkExpoRevestir2027FeiraItemsToBudget161();

// 162ª rodada, pedido da Raquel depois de já ter feito o deploy da 161ª e
// conferido de novo "ExpoRevestir 2027": "eu ja fiz o push, e n
// atualizou, vou atualizar dessa vez de forma manual, mas nas proximas
// tem que funcionar certinho". A 161ª acima só ligava item cujo nome E
// fornecedor batessem exatamente com o Budget, e se marca como concluída
// pra sempre mesmo deixando itens de fora -- por isso não adiantou rodar
// de novo sozinha. Esta roda com nome de migração diferente (não é
// pulada pelo "já rodou uma vez" da 161ª), relaxando pra só exigir nome
// igual, e criando lançamento novo pros itens que mesmo assim não
// corresponderem a nenhum (ver utils/linkExpoRevestir2027FeiraItemsToBudget162.js).
require('./utils/linkExpoRevestir2027FeiraItemsToBudget162').linkExpoRevestir2027FeiraItemsToBudget162();

// 163ª rodada, pedido da Raquel depois de conferir a lista definitiva da
// feira "ExpoRevestir 2027" (De Bacco) contra o Budget: "isso é tudo que
// deve estar lançado... esses valores estão corretos... isso é o que
// esta no budget e que vc deve alterar, para ficar exatamente igual ao
// que esta cadastrado nas feiras" + "quero que ajuste p que bate
// certinho nos dois lugares, e que esteja dentro do realizado". Faz a
// reconciliação definitiva (apaga tudo que sobrou de errado/órfão e
// recria do zero, Planejado=Realizado=valor atual da Feira) e corrige o
// "ano orçamentário" dessa feira pra 2026 de vez, pra edições futuras
// pela tela também lançarem sempre no ano certo (ver
// utils/linkExpoRevestir2027FeiraItemsToBudget163.js e o comentário sobre
// `anoOrcamento` em routes/feiras.js).
require('./utils/linkExpoRevestir2027FeiraItemsToBudget163').linkExpoRevestir2027FeiraItemsToBudget163();

// 176ª rodada, pedido da Raquel: "tudo que já está cadastrado deve se
// manter, precisa estar bem sincronizado" -- empurra TODAS as feiras e
// eventos já cadastrados pra Ações Sazonais de uma vez (ver
// utils/backfillFeirasEventosAcoesSazonais176.js), já que a sincronia nova
// só dispara a partir de agora, em criações/edições futuras.
require('./utils/backfillFeirasEventosAcoesSazonais176').backfillFeirasEventosAcoesSazonais176();

// 158ª rodada, item #122, 5º ajuste: para retroativamente qualquer
// cronômetro que tenha ficado preso rodando numa demanda que já estava
// concluída/arquivada ANTES da correção de pararCronometrosRodando() subir
// em produção (bug reportado pela Raquel -- cronômetro de pessoa continuava
// contando em "Trabalhando agora" mesmo com a demanda já no histórico). Ver
// utils/migratePararCronometrosArquivados158.js.
require('./utils/migratePararCronometrosArquivados158').migratePararCronometrosArquivados158();

// 47ª rodada: lembretes automáticos de bater o ponto (5 min antes/depois
// de cada horário cadastrado por pessoa, só dias úteis) — primeiro recurso
// da Plataforma que precisa de um temporizador de verdade rodando sozinho
// no servidor (ver utils/pontoReminders.js).
require('./utils/pontoReminders').startPontoReminderScheduler();

// 54ª rodada: publicador automático da Meta -- checa a cada 2 minutos se
// tem post de Instagram/Facebook (estático) com a data/hora batendo e conta
// conectada, e publica sozinho (ver utils/metaPublisher.js).
require('./utils/metaPublisher').startMetaPublisherScheduler();

// 156a rodada: sincronizacao automatica do Meta Ads do Trafego Pago nativo
// (porte de utils/metaAdsSync.js do app separado -- ver
// utils/trafegoPagoMetaAdsSync.js). So liga de verdade se
// META_ADS_ACCESS_TOKEN/META_ADS_ACCOUNT_ID estiverem configurados nesta
// instancia (ver aviso no proprio modulo se nao estiverem).
require('./utils/trafegoPagoMetaAdsSync').startTrafegoPagoMetaAdsSyncScheduler();
require('./utils/seedTrafegoPagoMigration156').seedTrafegoPagoMigration156();

// 158ª rodada, item #129, pedido da Raquel ("eu preciso que vc migre ao
// papoi, tudo que ja estava cadastrado nas ações sazonais" + "quero pegar
// os arquivos anexados tbm") -- importação única (idempotente) do
// histórico real de Ações Sazonais do app separado (Railway), exportado
// via railway ssh pela própria Raquel -- ver
// utils/migrateAcoesSazonaisHistorico129.js.
require('./utils/migrateAcoesSazonaisHistorico129').migrateAcoesSazonaisHistorico129();

// 158ª rodada, item #130, pedido da Raquel ("agora revise cada lançamento
// do budget da GhelPlus... compare com essa planilha do drive" + "o
// budget GhelPlus do drive, deve ficar exatamente igual aos lançamentos
// do papoi") -- 3 ajustes pontuais confirmados por ela depois da
// auditoria linha a linha dos 490 lançamentos (ver
// RELATORIO-AUDITORIA-BUDGET-GHELPLUS.md e
// utils/migrateBudgetGhelplusReconciliacao130.js).
require('./utils/migrateBudgetGhelplusReconciliacao130').migrateBudgetGhelplusReconciliacao130();

// 158ª rodada (continuação): migração única (idempotente) que cria a
// planilha de revisão automática pras sessões de "Revisão com Marcação"
// que já existiam antes dessa funcionalidade existir (ver
// utils/migrarPlanilhasRevisaoAutomaticas.js). Pedido da Raquel depois de
// constatar que uma sessão antiga não tinha planilha: "2, sim, faça
// isso".
require('./utils/migrarPlanilhasRevisaoAutomaticas').migrarPlanilhasRevisaoAutomaticas();

// 67ª rodada: mesma ideia, agora pra LinkedIn -- checa a cada 2 minutos se
// tem post de LinkedIn com a data/hora batendo e conta conectada (ver
// utils/linkedinPublisher.js). Ainda sem nenhum teste real -- depende da
// Raquel terminar a aprovação do App na LinkedIn primeiro (ver
// PLANO-INTEGRACAO-REDES-SOCIAIS-E-EMAIL.md, seção 7).
require('./utils/linkedinPublisher').startLinkedInPublisherScheduler();

// 69ª rodada: mesma ideia, agora pro YouTube -- checa a cada 2 minutos se
// tem "Vídeo YouTube" com a data/hora batendo e conta conectada (ver
// utils/youtubePublisher.js). Publica direto como público (Opção A,
// decidida com a Raquel em 25/09/2026 -- ver
// PLANO-INTEGRACAO-REDES-SOCIAIS-E-EMAIL.md, seção 8.2).
require('./utils/youtubePublisher').startYouTubePublisherScheduler();

// 75ª rodada: mesma ideia, agora pro Pinterest ("vamos começar com
// pinterest, é apenas de bacco") -- checa a cada 2 minutos se tem "Pin" com
// a data/hora batendo e conta conectada (ver utils/pinterestPublisher.js).
// Só a De Bacco usa Pinterest por enquanto.
require('./utils/pinterestPublisher').startPinterestPublisherScheduler();

// 76ª rodada: mesma ideia, agora pra TikTok ("Vamos para o tik tok, usamos
// ele na Ghel e na De Bacco") -- checa a cada 2 minutos se tem "Vídeo
// TikTok" com a data/hora batendo e conta conectada (ver
// utils/tiktokPublisher.js). Ainda sem nenhum teste real -- a TikTok exige
// uma auditoria própria antes de publicar conteúdo público (até lá, tudo
// sai em modo privado).
require('./utils/tiktokPublisher').startTikTokPublisherScheduler();

// 78ª rodada: aviso de aniversário de influencer, 10 dias antes, pra quem
// cadastrou o influencer + a coordenadora (ver
// utils/influencerBirthdayReminders.js) -- checa de hora em hora.
require('./utils/influencerBirthdayReminders').startInfluencerBirthdayScheduler();

// 109ª rodada, pedido da Raquel: notificação por e-mail de "demanda
// atrasada" (pra pessoa responsável) -- checa de 30 em 30 minutos (ver
// utils/demandaAtrasadaReminders.js).
require('./utils/demandaAtrasadaReminders').startDemandaAtrasadaReminderScheduler();

// 109ª rodada, pedido da Raquel: notificação por e-mail de "pedido de
// aprovação em espera a mais de 24 horas" (pra quem aprova), cobrindo
// Agendamento de redes sociais e Demandas -- checa de 30 em 30 minutos
// (ver utils/aprovacaoPendenteReminders.js).
require('./utils/aprovacaoPendenteReminders').startAprovacaoPendenteReminderScheduler();

// 112ª rodada, pedido da Raquel sobre o Budget recorrente: o Realizado de
// um lançamento marcado `recorrente:true` se preenche sozinho (copiando o
// Planejado) assim que o mês dele chega, contanto que o Realizado ainda
// esteja vazio -- checa de hora em hora (ver
// utils/budgetRecorrenteRealizado.js).
require('./utils/budgetRecorrenteRealizado').startBudgetRecorrenteRealizadoScheduler();

// Evita o navegador servir um index.html/app.js antigo depois de um deploy
// (mesmo ajuste já usado no dashboard de Ações Sazonais).
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-cache');
  next();
});

// 32ª rodada, pedido da Raquel: "a plataforma deve ser atualizada tbm por
// f5, hoje não consigo atualizar dessa forma" — o Cache-Control acima já
// pedia pro navegador revalidar antes de reusar o cache, mas isso depende
// do navegador/rede realmente respeitar a revalidação; pra não depender
// disso, o index.html passa a ser servido com um "carimbo de versão"
// (`?v=<hora que este processo subiu>`) colado nas tags de <script> e
// <link> dele. Como essa URL muda sozinha a cada deploy (processo novo =
// timestamp novo), o navegador é obrigado a buscar o app.js/style.css
// novos — um F5 comum passa a bastar, sem precisar de Ctrl+F5/limpar
// cache.
const BUILD_VERSION = String(Date.now());
const indexHtmlRaw = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const indexHtmlVersioned = indexHtmlRaw
  .replace('href="/style.css"', `href="/style.css?v=${BUILD_VERSION}"`)
  .replace('src="/app.js"', `src="/app.js?v=${BUILD_VERSION}"`);
function sendVersionedIndex(req, res) {
  // no-store (mais forte que o no-cache genérico acima) só pro HTML em si
  // — ele é pequeno e é o que decide qual versão de app.js/style.css vai
  // ser buscada, então precisa vir sempre fresco do servidor.
  res.set('Cache-Control', 'no-store');
  res.type('html').send(indexHtmlVersioned);
}

// index:false pra o express não responder "/" com o index.html cru (sem o
// carimbo de versão) antes de chegar nas rotas abaixo.
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

app.get('*', sendVersionedIndex);

// Handler de erro — garante que erro de upload (arquivo grande demais, etc.)
// volta como JSON pro frontend em vez de uma página de erro quebrada.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Esse arquivo é maior que o limite atual (1GB por arquivo). Tente um arquivo menor ou comprimido.' });
    }
    return res.status(400).json({ error: 'Não foi possível enviar o arquivo: ' + err.message });
  }
  // Auditoria (27/10/2026): erros de validação de upload de foto (id
  // inválido / tipo de arquivo não permitido -- ver routes/auth.js e
  // routes/chat.js) não são instâncias de multer.MulterError, então caíam
  // no 500 genérico abaixo em vez de devolver a mensagem clara pro usuário.
  if (err && err.isUploadValidationError) {
    return res.status(400).json({ error: err.message });
  }
  if (err) {
    console.error(err);
    return res.status(500).json({ error: 'Erro inesperado no servidor.' });
  }
  next();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Plataforma de Gestão de Marketing rodando na porta ${PORT}`);
});
