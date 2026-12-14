const low = require('lowdb');
const FileSync = require('lowdb/adapters/FileSync');
const path = require('path');
const fs = require('fs');
const { nanoid } = require('./utils/id');

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Adaptador com escrita atomica: o FileSync padrao do lowdb faz
// fs.writeFileSync diretamente sobre data/db.json, o que NAO e atomico.
// Se o processo for encerrado/crashar no meio da escrita, o arquivo inteiro
// (com todas as ~50 colecoes) pode ficar truncado/corrompido. Para evitar
// isso, escrevemos em um arquivo temporario e so entao fazemos um rename
// (operacao atomica no mesmo filesystem) para o arquivo final.
class AtomicFileSync extends FileSync {
  write(data) {
    const tmpPath = `${this.source}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, this.serialize(data));
      fs.renameSync(tmpPath, this.source);
    } finally {
      // Se o rename falhou e o temp ainda existir, tenta limpar (nao deve
      // deixar lixo acumulando na pasta data/).
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (e) {
        // ignora erro de limpeza
      }
    }
  }
}

const adapter = new AtomicFileSync(path.join(dataDir, 'db.json'));
const db = low(adapter);

db.defaults({
  users: [],
  // Orçamento planejado x realizado (aba "Orçamento" da plataforma)
  budgetEntries: [],
  // Acompanhamento de Demandas (quadro estilo Trello, listas por pessoa).
  // Cada demanda tem visibility 'geral' (quadro visto por todo mundo) ou
  // 'pessoal' (só visível pra quem criou + quem foi marcado).
  demandas: [],
  // Etiquetas coloridas usadas nos cards de Demandas (nome + cor, editável)
  labels: [],
  // Recados do mural da tela Início — coloridos, com destinatários
  recados: [],
  // Lembretes (158ª rodada, pedido da Raquel: "diminua um pouco a aba
  // recados e ao lado dela coloque Lembretes (isso será individual para
  // cada membro e os lembretes devem ser no estilo post it)") -- post-its
  // 100% pessoais (cada um só vê/edita os PRÓPRIOS, nunca de outra
  // pessoa, nem o super admin) -- bem diferente de Recados, que é
  // endereçado a alguém.
  lembretes: [],
  // Agendamento de posts de redes sociais (manual por enquanto — a ideia é
  // no futuro conectar com as APIs da Meta/LinkedIn/TikTok/YouTube/Pinterest)
  socialPosts: [],
  // Brindes — catálogo/estoque e registro de saídas por representante
  brindesCatalog: [],
  brindesLog: [],
  // Retiradas Internas (38ª rodada, pedido da Raquel: submenu novo dentro
  // de Brindes) — registro de retirada interna de brinde/vinho (não é
  // saída pra representante/cliente, isso já é o `brindesLog` acima). Ver
  // routes/retiradasInternas.js.
  retiradasInternas: [],
  auditLog: [],
  // Gerenciamento de Influencers (14ª rodada) — dividido por marca
  // (De Bacco / GhelPlus). Cada influencer tem sua própria "tabela"
  // (influencerPosts) e pode ter um link externo próprio (publicToken).
  influencers: [],
  influencerPosts: [],
  // Chat da Equipe (18ª rodada) — mural único de conversa, visível pra
  // qualquer pessoa logada na Plataforma (não são conversas privadas).
  chatMessages: [],
  // Conversas do Chat (40ª rodada, pedido da Raquel: grupos + conversas
  // privadas) — cada registro é um grupo ('group', com `name` e
  // `participantIds`) ou uma conversa privada de 2 pessoas ('dm', sem
  // `name`, só `participantIds` com exatamente 2 ids). O mural "Geral" de
  // sempre NÃO tem registro aqui — continua sendo o `chatMessages` sem
  // `conversationId` (ou com o valor 'geral'), pra não precisar migrar
  // nada e a janelinha flutuante de chat continuar funcionando sem
  // nenhuma mudança (ela só fala com o mural Geral). Ver routes/chat.js.
  chatConversations: [],
  // Link externo por dashboard (28ª rodada) — igual ao link externo dos
  // Influencers: um token por dashboard (Mídias, Tráfego Pago), pra gente
  // de fora acompanhar sem precisar de conta na Plataforma. Um registro
  // por dashboard, upsert por 'key' (ver routes/dashboards.js).
  dashboardPublicLinks: [],
  // Produtos (33ª rodada, pedido da Raquel: "no botão produtos deve ter um
  // sub menu com: análise de concorrência, lançamentos de produtos") — duas
  // listas independentes, por marca, com o mesmo padrão de permissão
  // "produtos" (editor/admin) já usado pra editar Brindes/Expositores.
  concorrencia: [],
  lancamentosProdutos: [],
  // Feiras (41ª rodada, pedido da Raquel) — cada feira (FEICON, ExpoRevestir
  // etc.) é uma edição por marca/ano/fluxo, com uma lista de itens (nome,
  // quantidade, fornecedor, valor mês a mês). Ver routes/feiras.js.
  feiras: [],
  // Eventos (rodada "Feiras e Eventos", pedido da Raquel: "crtie um menu
  // chamado feiras e eventos dentro um sub menus: feiras eventos") —
  // estrutura idêntica a `feiras` acima (edição por marca/ano/fluxo, itens
  // mês a mês, arquivos/links/informações), só que num módulo próprio,
  // separado do histórico de feiras. Ver routes/eventos.js.
  eventos: [],
  // Captações (160ª rodada, pedido da Raquel: nova Agenda com calendário
  // mensal mostrando eventos/feiras/captações/imersões) — "captação de
  // conteúdo" (dias de gravação/fotos pra redes sociais, catálogo etc.),
  // sem módulo de orçamento próprio como Feiras/Eventos: só título, data
  // e observações, cadastrada direto pela tela da Agenda. Ver
  // routes/captacoes.js.
  captacoes: [],
  // Campanha Cooperada (43ª rodada, pedido da Raquel: botão novo logo
  // abaixo de Brindes) — cada registro é uma campanha cooperada com um
  // cliente/representante, separada por marca (De Bacco / GhelPlus), com
  // um documento de orçamento anexo. Ver routes/campanhaCooperada.js.
  campanhasCooperadas: [],
  // Ponto (47ª rodada, pedido da Raquel) — log de dedup dos lembretes
  // automáticos de bater o ponto (5 min antes / 5 min depois de cada
  // horário cadastrado por pessoa), pra garantir que cada lembrete dispara
  // no máximo 1 vez por dia mesmo com o servidor checando a cada poucos
  // segundos. Ver utils/pontoReminders.js — entradas antigas (+ de alguns
  // dias) são limpas automaticamente a cada checagem, pra não crescer à
  // toa.
  pontoFired: [],
  // Link externo agregado dos Influencers (51ª rodada, pedido da Raquel: "A
  // planilha geral de influencers e aquela separada por marcas, tbm deve ter
  // link externo") — mesmo espírito do link por influencer (publicToken),
  // só que 1 link por "chave" da aba "Todas as ações": 'todos' (todas as
  // marcas), 'debacco' ou 'ghelplus'. Upsert por `key`, mesmo padrão de
  // dashboardPublicLinks acima (coleção separada porque é outro recurso —
  // aqui é a tabela agregada de posts, não um dashboard SSO).
  influencerGroupLinks: [],
  // Link externo por recurso (65ª... 66ª rodada, "Rodada H" da Pendência
  // 51, pedido da Raquel: "budget, feiras, expositores, brindes, campanha
  // cooperada, devem gerar link externo") -- mesmo espírito de
  // dashboardPublicLinks/influencerGroupLinks acima, generalizado pra
  // qualquer recurso: um registro por `resource`+`scopeKey` (upsert),
  // `mode` guarda se é 'leitura' (implementado nesta rodada) ou 'edicao'
  // (ver utils/shareLinks.js -- a parte de edição com sincronia de volta
  // ainda depende de a Raquel confirmar o que cada recurso deve deixar
  // editar de fora, por segurança).
  shareLinks: [],
  // 156a rodada, pedido da Raquel: "eu quero que ele pertenca a plataforma,
  // que fique dentro dela. Com o login dela, mas quero que mantenha o link
  // externo de visualizacao" -- Trafego Pago deixou de ser um app Railway
  // separado (login/dados proprios) e passou a ser modulo nativo da Papoi.
  // 4 colecoes, 1 por colecao que o app separado tinha (campaigns/results/
  // monthly/settings) -- prefixo trafegoPago pra nao colidir com nenhuma
  // das colecoes ja existentes. auditLog e shareLinks (acima) sao
  // REAPROVEITADOS, nao duplicados -- ver routes/trafegoPago.js. Dados reais
  // migrados (exportados do Railway antes de desligar o servico de la) via
  // utils/migrateTrafegoPagoFromExport156.js.
  trafegoPagoCampaigns: [],
  trafegoPagoResults: [],
  trafegoPagoMonthly: [],
  trafegoPagoSettings: [],
  // Contas de redes sociais conectadas de verdade (54ª rodada, pedido da
  // Raquel: "conectar o agendamento de redes sociais às apis de verdade").
  // Uma conta por marca+plataforma. 'meta' (Instagram+Facebook, via Login
  // do Facebook para Empresas) desde a 54ª rodada: {id, brand,
  // platform: 'meta', igUserId, igUsername, pageId, pageName,
  // pageAccessToken, tokenExpiresAt, connectedBy, connectedByName,
  // connectedAt}. 'linkedin' desde a 67ª rodada ("vamos para a proxima
  // integração de API, vamos para o linkedin"): {id, brand,
  // platform: 'linkedin', organizationId, organizationUrn, orgName,
  // accessToken, tokenExpiresAt, connectedBy, connectedByName,
  // connectedAt} — ver utils/linkedinClient.js/linkedinPublisher.js. 'youtube'
  // desde a 69ª rodada: {id, brand, platform: 'youtube', channelId,
  // channelTitle, refreshToken, connectedBy, connectedByName, connectedAt}.
  // 'pinterest' desde a 75ª rodada ("vamos começar com pinterest, é apenas
  // de bacco"): {id, brand, platform: 'pinterest', boardId, boardName,
  // refreshToken, connectedBy, connectedByName, connectedAt} — ver
  // utils/pinterestClient.js/pinterestPublisher.js. 'tiktok' desde a 76ª
  // rodada ("Vamos para o tik tok, usamos ele na Ghel e na De Bacco"):
  // {id, brand, platform: 'tiktok', creatorUsername, creatorNickname,
  // creatorAvatarUrl, refreshToken, connectedBy, connectedByName,
  // connectedAt} — ver utils/tiktokClient.js/tiktokPublisher.js. Meta/
  // YouTube/TikTok valem pra 'ghelplus'/'debacco' (Meta/YouTube: únicas
  // marcas com Página/canal pronto; TikTok: contas separadas confirmadas
  // pra cada marca); LinkedIn vale só pra 'ghelplus' (76ª rodada, pedido
  // explícito da Raquel, a De Bacco não tem Página própria); Pinterest
  // vale só pra 'debacco' (75ª rodada, pedido explícito, a GhelPlus não
  // usa Pinterest). O token NUNCA é devolvido pro frontend (ver
  // serialize() em routes/socialAccounts.js) — só usado no servidor,
  // pelos publicadores automáticos.
  socialAccounts: [],
  // Controle de Expositores (68ª rodada, "Rodada I" da Pendência 51,
  // pedido da Raquel: "suba exatamente a planilha que te mandei" --
  // EXPOSITORES 2026.xlsx, aba "2026", 44 itens: 26 GhelPlus + 18 De
  // Bacco). Cada registro é 1 linha da planilha (algumas linhas da
  // planilha original descrevem o mesmo "código entrada" com um "código
  // saída" diferente -- viraram registros separados aqui, com a mesma
  // descrição/código de entrada repetidos, fiéis ao que a própria
  // planilha mostrava célula por célula depois de resolvido o
  // mesclado/merge de células). Ver routes/expositores.js pro
  // significado de cada campo e quais são calculados (nunca aceitos do
  // formulário: saldoTotal, pendenciaPR/SP/NE, valorTotalMensal -- a
  // própria planilha já os calculava por fórmula, e a legenda dela
  // ("Bloqueadas p/ edição") marcava TOTAL/R$ TOTAL como não-editáveis).
  expositoresEstoque: [],
  // Lançamento mensal de Expositores no Budget (70ª rodada, pedido da
  // Raquel: "os lançamentos mensais, o total de cada marca no mês, deve
  // ser automaticamente adicionado ao budget"). Cada registro é 1
  // mês/ano/marca "lançado" a partir do Controle de Expositores acima —
  // upsert por brand+year+month (relançar o mesmo mês substitui, nunca
  // duplica), com o id do lançamento gerado em `budgetEntries`
  // (`budgetEntryId`) pra conseguir substituir/remover se relançado. A
  // aba "Total Mensal" da tela soma os registros das 2 marcas por
  // mês/ano. Ver routes/expositores.js.
  expositoresLancamentosMensais: [],
  // Catálogo (arquivo) de Produtos e de Expositores (68ª rodada, pedidos
  // separados da Raquel: "adicione em produtos um sub menu com o nome
  // catálogo... deve ser separado por marca" e, à parte, o mesmo pra
  // Expositores) -- 1 arquivo atual por marca (upload substitui o
  // anterior, que é apagado do disco), nunca um histórico de versões.
  // Coleções separadas de propósito (são pedidos distintos, "catálogos"
  // diferentes) -- ver utils/catalogFileStore.js (mesmo módulo genérico
  // reaproveitado pelos 3).
  produtosCatalogoFiles: [],
  expositoresCatalogoFiles: [],
  // 78ª rodada: Book Técnico de Expositores vira arquivo por marca, mesmo
  // padrão do Catálogo -- precisa da própria coleção vazia inicial, senão
  // db.get('expositoresBookTecnicoFiles') não existe e o upload silenciosamente
  // não persiste nada (achado ao testar essa mesma rodada).
  expositoresBookTecnicoFiles: [],
  // Aviso de aniversário de influencer (78ª rodada) -- registro de "já
  // avisei esse influencer nesse ano" pra nunca mandar o mesmo aviso 2x
  // (ver utils/influencerBirthdayReminders.js).
  influencerBirthdayFired: [],
  // Orçamentos de Expositores (78ª rodada, pedido da Raquel: nome do
  // expositor, ano de lançamento, imagens, desenho técnico e uma
  // planilha comparativa de empresas orçadas por expositor) -- ver
  // routes/expositores.js.
  expositoresOrcamentos: [],
  // Listas nomeáveis da Área Pessoal de Demandas (78ª rodada, pedido da
  // Raquel: "na area pessoal, deve ter a opção de criar listas e nomear
  // elas... isso deve valer apenas para a area pessoal"). Cada lista
  // pertence a UMA pessoa (`ownerId`) -- nunca é vista por mais ninguém,
  // nem por quem tiver uma demanda em comum (ver personalListIdFor em
  // routes/demandas.js). Lista sempre com pelo menos 1 item por pessoa
  // (a "Minhas tarefas" default é criada sozinha na primeira vez que
  // alguém abre a Área Pessoal).
  personalLists: [],
  // Notificações push de verdade (81ª rodada, pedido da Raquel: "as
  // notificações devem vir no cel, mesmo qdo o app esta fechado") --
  // antes, "notificação do sistema" (80ª rodada) só funcionava enquanto a
  // PÁGINA da Papoi estava aberta rodando (o polling de dentro do
  // JavaScript da tela é quem detectava recado/mensagem novo e pedia pro
  // service worker mostrar a notificação) -- fechando a aba (ou o
  // Android matando o processo em segundo plano, o que acontece rápido),
  // nada mais chegava. Com Web Push de verdade, o PRÓPRIO SERVIDOR manda
  // a notificação pro navegador entregar (via Chrome/Android), que
  // acorda o service worker sozinho mesmo com a Papoi fechada -- ver
  // utils/webPush.js. Cada registro é 1 "inscrição" (1 por
  // navegador/aparelho onde a pessoa concedeu permissão), upsert por
  // `endpoint` (o mesmo navegador pode reconceder a permissão sem virar
  // registro duplicado). Uma pessoa pode ter várias (celular +
  // computador, por exemplo) -- todas recebem.
  pushSubscriptions: [],
  // Análise de Influencer (89ª rodada, pedido da Raquel: "aidicione um sub
  // menu em influencers, com o nome Análise de influencer" + planilha
  // "MAPEAMENTO DE INFLUENCIADORES" que ela compartilhou, com os campos
  // exatos das abas "Mapeamento" e "Informações importantes") — é a etapa
  // ANTERIOR ao Gerenciamento de Influencers (`influencers` acima): aqui
  // entram candidatas/os em avaliação (métricas de audiência, valores
  // cobrados por formato, dados pessoais informais) ainda sem virar um
  // cadastro de verdade. Pedido explícito da Raquel: "deixe conectado com
  // a outra aba das influencers, pq quando aprovada uma influencer da aba
  // analise, ja deve criar automaticamnete um cadastro e uma planilha p
  // ela no outra aba que ja existe" — aprovar uma análise
  // (POST /:id/aprovar em routes/influencerAnalises.js) cria direto um
  // registro em `influencers` (sem exigir os dados pessoais formais —
  // CPF/RG/etc. — que só são obrigatórios no cadastro manual normal desde
  // a 78ª rodada; dá pra completar depois editando o influencer já
  // criado) com a "planilha" (tabela de ações, `influencerPosts`) nascendo
  // vazia do jeito que já acontece hoje pra qualquer influencer novo.
  // 158ª rodada, item #117: esse "cria direto" MUDOU — aprovar uma
  // Análise agora cria uma Proposta (influencerPropostas, abaixo), NÃO
  // mais o influencer direto; o influencer só nasce quando a PRÓPRIA
  // Proposta é aprovada (ver routes/influencerPropostas.js).
  influencerAnalises: [],
  // Propostas de Influencer (158ª rodada, item #117) — etapa nova
  // inserida entre a Análise aprovada e o cadastro de verdade em
  // Gerenciamento de Influencers (acima). Pedido da Raquel: Análise
  // aprovada vira 1 Proposta na aba "Propostas em Análise" (links,
  // arquivos, textos, datas de entrega, valor total, entregas, período
  // de vigência, forma de pagamento) -- se reprovada, vai pra "Propostas
  // Reprovadas"; só quando a PROPOSTA é aprovada o influencer entra em
  // Gerenciamento de verdade (e fica disponível pro relatório Ações
  // Sazonais, #116, e pro Budget via parcela/entrega, mesmo fluxo de
  // sempre). Ver routes/influencerPropostas.js.
  influencerPropostas: [],
  // Checklist de Processos do Lançamento de Produtos (96ª rodada, pedido
  // da Raquel: "em produtos- adicionar aba dentro de lançamento de
  // produtos, um check list de processos a serem seguidos... deixe de
  // forma editavel, p poder por o setor responsavel e a atividade de cada
  // um, pq cada produto lançado deve ter esse check list conferido") —
  // `produtosChecklistTemplate` é o MODELO (editável, setor + atividade de
  // cada etapa do processo — a Raquel ainda vai mandar os setores de
  // verdade, por enquanto fica vazio/genérico até ela editar); cada
  // lançamento (`lancamentosProdutos`) guarda sua PRÓPRIA cópia desse
  // checklist (campo `checklist`, ver routes/produtos.js), marcada item a
  // item conforme o produto avança -- editar o modelo depois não apaga
  // nem desmarca o que já tinha em lançamentos existentes.
  produtosChecklistTemplate: [],
  // Produtos fora de linha (96ª rodada) -- novo submenu dentro de Produtos,
  // começando com a aba "Comunicados" (exatamente os campos pedidos pela
  // Raquel: nome, data, descrição, arquivo): avisos sobre produtos
  // descontinuados/fora de linha. Coleção única, sem separação por marca
  // (a Raquel não pediu isso aqui, diferente de Catálogo/Lançamentos).
  // Cada registro guarda no máximo 1 arquivo anexado (upload novo
  // substitui o anterior, mesmo padrão do Catálogo).
  produtosComunicados: [],
  // Catálogo → Revisão Catálogo (96ª rodada, pedido chegou depois do bug
  // do ponto): "em catálogo, adicione um sub menu chamado Revisão
  // Catálogo, nele deve tera possibilidade de criar planilhas de revisão
  // com Nome da pessoa e data e tbm um local adiconar o arquyivo q foi
  // revisado nessa planilha. Deixe aopção de adiconar pessoas." A Raquel
  // não disse QUAL catálogo (Produtos ou Expositores já existem os 2) --
  // entrou como um novo submenu dentro de Produtos → Catálogo (mesmo
  // lugar de onde ela mandou o pedido anterior desta leva, item 6,
  // "Produtos fora de linha"), por ser a leitura mais direta da palavra
  // "catálogo" sozinha nesta conversa; fica fácil de replicar pro
  // Catálogo de Expositores depois se ela quiser lá também, já que é o
  // mesmo modelo genérico. CONFIRMAR COM A RAQUEL. Cada "planilha de
  // revisão" é 1 registro com uma ou mais pessoas (nome livre, dá pra
  // adicionar várias), 1 data e 1 arquivo revisado anexado (upload novo
  // substitui o anterior).
  produtosCatalogoRevisoes: [],
  // 158ª rodada, pedido da Raquel: "preciso que [a Revisão Catálogo]
  // tenha de alguma forma como subir o arquivo do catálogo a ser
  // revisado e que esse link possa ser enviado pra quem precisa
  // corrigir... as pessoas devem conseguir marcar no local onde querem
  // a correção e escrever, riscar, desenhar... e essas correções devem
  // aparecer em tempo real". Feature NOVA, separada do log simples
  // acima (`produtosCatalogoRevisoes` continua existindo do jeito que
  // está) -- essa aqui é uma sessão de revisão COM MARCAÇÃO em cima de
  // um PDF, pensada pra poder ser aberta por quem não tem login na
  // Papoi (via link externo gerado em cima do sistema genérico de
  // utils/shareLinks.js, resource 'catalogRevisao', scopeKey = id da
  // sessão).
  //
  // Cada sessão = 1 PDF enviado pra revisão (campo `pageCount` descoberto
  // no NAVEGADOR, com PDF.js, no momento do upload -- não tem lib de PDF
  // no backend, só guarda o número que o navegador mandou).
  catalogRevisaoSessoes: [],
  // Cada "marcação" (anotação) de uma sessão: 1 por desenho livre, 1 por
  // texto, 1 por risco/tachado -- sempre presa a 1 página específica
  // (`page`, 1-indexed) e com coordenadas NORMALIZADAS (0 a 1, relativas
  // à largura/altura da página) pra funcionar em qualquer zoom/tamanho de
  // tela. "Marcar como feita" (`resolvido`) nunca apaga o registro -- só
  // marca, junto com quem resolveu e quando (pedido explícito da Raquel:
  // "a correção não irá sumir, ficará apenas marcada como feita").
  catalogRevisaoAnotacoes: [],
  // 100ª rodada, pedido da Raquel (mega-pedido: Pagamentos + Fornecedores +
  // Brindes/Compras) -- ver claude/PLATAFORMA-UNIFICADA-HANDOFF.md.
  //
  // Novo menu Pagamentos: Controle de Assinaturas (`assinaturas`), Controle
  // de Pagamentos com abas Cartão/Mensal/Extras (`pagamentos`, campo `aba`
  // distingue qual) e Terceirizados (`terceirizados`, com documentos
  // necessários: contratos/checklist/pagamentos, cada um com arquivos).
  // As planilhas que a Raquel colou direto no chat ("CONTROLE DE
  // PAGAMENTOS" e "CONTROLE DE ASSINATURAS MKT") foram importadas 1x só
  // (ver utils/seedPagamentosImport2026.js) com `historicalImport: true` --
  // marca que não deve nunca disparar sincronização automática com o
  // Budget (ver abaixo), exatamente como ela pediu: "o que ja esta na
  // planilha, voce n deve colocar no budget... essa regra de comunicação
  // só deve valer a partir de hoje, das informações que eu adicionar a
  // partir de hoje" (22/10/2026).
  assinaturas: [],
  pagamentos: [],
  terceirizados: [],
  // Novo menu Fornecedores: cadastro único (Tipo em lista aberta -- pode
  // cadastrar tipo novo, ver routes/fornecedores.js) com busca por nome/
  // tipo e "últimos pedidos feitos" agregado automaticamente de qualquer
  // lugar do sistema que tenha orçamento->pedido (por enquanto só Brindes
  // Compras, ver abaixo -- pensado pra crescer pra outros módulos sem
  // precisar migrar nada).
  fornecedores: [],
  // Brindes -- novo submenu Compras (pedido efetuado: item, quantidade,
  // valor unitário/total, quem pediu, quem autorizou, fornecedor, data da
  // compra, forma de pagamento, data de entrega, conferência) + nova aba
  // Orçamentos (cotação -> ao aprovar, nasce automaticamente um pedido em
  // Compras, com `sourceOrcamentoId` ligando os dois -- ver
  // routes/brindesCompras.js).
  brindesOrcamentos: [],
  brindesCompras: [],
  // 104ª rodada, pedido da Raquel: calendário de ausências dentro de
  // Usuários -- férias, afastamentos e saídas fora do horário de cada
  // colaborador(a). `tipo`: 'ferias' | 'afastamento' | 'saida'.
  // `dataInicio`/`dataFim` (YYYY-MM-DD, inclusive dos dois lados; pra
  // 'saida' nasce com os dois iguais, só 1 dia). Usado pelo calendário
  // admin (ver routes/ausencias.js), pelo aviso na coluna da pessoa em
  // Demandas, pelo aviso de conflito ao marcar entrega durante a
  // ausência, e pelo comunicado automático em Recados.
  ausencias: [],
  // 109ª rodada, pedido da Raquel: notificação por e-mail de "demanda
  // atrasada" (pra pessoa responsável) e de "pedido de aprovação em
  // espera a mais de 24 horas" (pra quem aprova) -- log de dedup de cada
  // um, mesmo espírito do `pontoFired` acima, pra nunca mandar o mesmo
  // aviso 2x no mesmo dia. Ver utils/demandaAtrasadaReminders.js e
  // utils/aprovacaoPendenteReminders.js.
  demandaAtrasadaEmailFired: [],
  pendingApprovalEmailFired: [],
  // 158ª rodada, item 9/11 (#124, pedido da Raquel confirmado em 24/11):
  // migração do dashboard de Ações Sazonais (app Railway separado, pasta
  // dashboard-acoes-sazonais) pra dentro da Papoi como módulo nativo --
  // mesmo molde da migração do Tráfego Pago (156ª rodada). 4 coleções
  // novas (prefixo acoesSazonais*, nunca reaproveita nome já existente):
  // Ações, Expositores Especiais ("Showroom" do app separado -- NÃO
  // confundir com o módulo "Expositores" já nativo, expositoresEstoque
  // acima, que é outra coisa), catálogo de produtos e orçamento anual por
  // bucket. auditLog e budgetEntries (acima) são REAPROVEITADOS, não
  // duplicados -- ver routes/acoesSazonais.js. Backend apenas nesta
  // rodada -- frontend e migração do dado real do Railway ficam pra uma
  // próxima etapa (ver claude/PLANO-MIGRACAO-ACOES-SAZONAIS-124.md no
  // Project da Raquel).
  acoesSazonaisActions: [],
  acoesSazonaisShowrooms: [],
  acoesSazonaisBudgets: [],
  acoesSazonaisProducts: []
}).write();

// Migração: os cards de Demandas tinham só 1 responsável (assigneeId).
// Agora o quadro é organizado em listas por pessoa e um card pode ser
// compartilhado com várias pessoas (assigneeIds) e ter etiquetas (labelIds).
const demandasParaMigrar = db.get('demandas').filter((d) => d.assigneeIds === undefined).value();
if (demandasParaMigrar.length > 0) {
  demandasParaMigrar.forEach((d) => {
    const assigneeIds = d.assigneeId ? [d.assigneeId] : [];
    db.get('demandas').find({ id: d.id }).assign({
      assigneeIds,
      labelIds: d.labelIds || []
    }).write();
  });
}

// Migração: demandas antigas não tinham o conceito de quadro pessoal —
// todas elas continuam valendo como quadro geral (visível a todo mundo).
const demandasSemVisibilidade = db.get('demandas').filter((d) => d.visibility === undefined).value();
if (demandasSemVisibilidade.length > 0) {
  demandasSemVisibilidade.forEach((d) => {
    db.get('demandas').find({ id: d.id }).assign({ visibility: 'geral' }).write();
  });
}

// Migração: Agendamento para Redes Sociais passou a ser dividido por marca
// (De Bacco / GhelPlus). Posts antigos, criados antes dessa separação,
// caem em 'debacco' por padrão — a Raquel pode reclassificar editando o post.
const socialPostsSemMarca = db.get('socialPosts').filter((p) => p.brand === undefined).value();
if (socialPostsSemMarca.length > 0) {
  socialPostsSemMarca.forEach((p) => {
    db.get('socialPosts').find({ id: p.id }).assign({ brand: 'debacco' }).write();
  });
}

// Migração (70ª rodada, bug real reportado pela Raquel: "a planilha do
// papoi deve ser exatamente igual a essa que te enviei... o valor não
// deve ser somado a mais, deve ser considerado uma única vez, exatamente
// como na planilha"). Célula mesclada na planilha original
// (`EXPOSITORES 2026.xlsx`) fez o seed de `expositoresEstoque` (68ª
// rodada, ver routes/expositores.js) importar a MESMA combinação
// brand+código de entrada+código de saída DUPLICADA (2x ou 3x, com os
// mesmos valores) em vez de 1 vez só -- inflava a soma de Consumo
// mensal/R$ Total mês por marca, e o lançamento automático no Budget
// (70ª rodada) herdava esse valor errado. `seedIfEmpty()` já foi
// corrigido pra nunca duplicar de novo numa instalação nova (só roda 1x,
// na coleção vazia) -- esta migração corrige um banco que já rodou o
// seed ANTIGO (com a duplicata), removendo as cópias extras de cada
// grupo. Nunca agrupa só por código de entrada (um mesmo componente pode
// alimentar mais de um código de saída de verdade, ex.: 30.04.00569 ->
// 03464 e 03465 -- isso continua 2 linhas) -- só remove quando
// brand+entrada+saída são TODOS iguais. Mantém, de cada grupo
// duplicado, a versão mais RECENTEMENTE atualizada (`updatedAt`) -- se
// alguém já tiver editado uma das cópias antes desta correção rodar,
// essa edição sobrevive; em empate, mantém a 1ª encontrada.
const expositoresPorChave = {};
db.get('expositoresEstoque').value().forEach((it) => {
  const chave = [it.brand, it.codigoEntrada, it.codigoSaida].join('|');
  (expositoresPorChave[chave] = expositoresPorChave[chave] || []).push(it);
});
Object.values(expositoresPorChave).forEach((grupo) => {
  if (grupo.length <= 1) return;
  const manter = grupo.reduce((a, b) => (new Date(b.updatedAt) > new Date(a.updatedAt) ? b : a));
  grupo.forEach((it) => {
    if (it.id !== manter.id) db.get('expositoresEstoque').remove({ id: it.id }).write();
  });
});

// Migração (144ª rodada, pedido da Raquel sobre Expositores > Orçamentos:
// "opção de colocar mais de um tipo de expositor no mesmo orçamento").
// Até a 78ª rodada, cada "Orçamento" tinha exatamente 1 expositor (nome +
// imagens + desenhoTecnico + fornecedores direto no documento). Agora
// `expositores` é uma LISTA (cada expositor com seu próprio
// nome/imagens/desenhoTecnico/fornecedores, confirmado com a Raquel --
// "por expositor" na comparação de fornecedores), e o orçamento em si
// ganha campos novos no nível de cima (fluxo/formaPagamento/parcelas/
// arquivoOrcamento/aprovado/dataPrimeiroPedido).
//
// Nunca perde orçamento real já cadastrado: todo orçamento sem o campo
// `expositores` (ou seja, do formato antigo) vira 1 expositor dentro da
// lista nova, com o nome/imagens/desenhoTecnico/fornecedores que já
// tinha. Os campos antigos (`nome`/`imagens`/`desenhoTecnico`/
// `fornecedores` soltos no orçamento) ficam no documento, sem uso -- só
// não removidos pra nunca arriscar apagar dado de verdade numa migração.
const orcamentosParaMigrar = db.get('expositoresOrcamentos').filter((o) => o.expositores === undefined).value();
if (orcamentosParaMigrar.length > 0) {
  orcamentosParaMigrar.forEach((o) => {
    const expositorEnvolvido = {
      id: nanoid(),
      nome: o.nome || '',
      imagens: o.imagens || [],
      desenhoTecnico: o.desenhoTecnico || [],
      fornecedores: o.fornecedores || []
    };
    db.get('expositoresOrcamentos').find({ id: o.id }).assign({
      expositores: [expositorEnvolvido],
      fluxo: o.fluxo || null,
      formaPagamento: o.formaPagamento || '',
      parcelas: o.parcelas || [],
      arquivoOrcamento: o.arquivoOrcamento || [],
      aprovado: !!o.aprovado,
      dataPrimeiroPedido: o.dataPrimeiroPedido || null
    }).write();
  });
}

// Catálogo inicial de produtos de Ações Sazonais (158ª rodada, #124) --
// mesmo padrão do app separado: só roda 1x, na coleção vazia (seed
// original ou uso normal do sistema depois) -- nunca duplica/sobrescreve.
if (db.get('acoesSazonaisProducts').size().value() === 0) {
  const acoesSazonaisInitialProducts = require('./utils/acoesSazonaisProductCatalogSeed');
  const nowSeed = new Date().toISOString();
  const seededAcoesProducts = acoesSazonaisInitialProducts.map((p) => ({
    id: nanoid(),
    brand: p.brand,
    nome: p.nome,
    createdAt: nowSeed,
    createdBy: 'seed'
  }));
  db.get('acoesSazonaisProducts').push(...seededAcoesProducts).write();
  console.log(`[acoesSazonais] Catálogo de produtos inicial cadastrado: ${seededAcoesProducts.length} itens.`);
}

module.exports = db;
