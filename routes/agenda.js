const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// Agenda (160ª rodada, pedido da Raquel: "criar menu agenda, ele deve ser
// um calendário mensal, mostrando os eventos, captações, feiras e
// imersões. Cada um deve ter uma cor e deve ser possível filtrar para ver
// apenas uma dessas coisas") -- esta rota só AGREGA e devolve em um
// formato único os itens com data exata que já existem espalhados em
// módulos diferentes, pra alimentar o calendário mensal da tela nova:
//
//   - Feiras   (routes/feiras.js, campo dataInicio/dataFim adicionado
//               nesta mesma rodada)
//   - Eventos  (routes/eventos.js, idem)
//   - Captações   (routes/captacoes.js, módulo novo da 160ª rodada --
//                 rodada atual: ganhou campo `envolvidos`, cada pessoa
//                 marcada gera uma Demanda automática, ver
//                 utils/scheduleDemandCascade.js)
//   - Immersiones e Treinamentos (tipos de ação "imersoes"/"treinamentos"
//                 dentro de Ações Sazonais -- Immersiones é exclusivo De
//                 Bacco, Treinamentos vale pras duas marcas; usando o
//                 período dataInicio/dataFim que a ação já tem -- decisão
//                 confirmada com a Raquel: puxar de lá, não duplicar
//                 cadastro. Rodada atual: ganharam campo `responsaveis`,
//                 cada pessoa apontada gera uma Demanda automática, mesmo
//                 esquema de Captações).
//
// Devolve a lista INTEIRA (sem filtro de mês/ano aqui) -- mesmo padrão já
// usado em /api/social-posts pro Cronograma: quem navega por mês filtra
// no próprio frontend, que já guarda esse estado (ver cronogramaCalMonth).
// Só entra na lista quem tem dataInicio preenchida -- feira/evento sem
// data ainda definida continua existindo normalmente nos módulos deles,
// só não aparece aqui até alguém preencher.
//
// Leitura aberta a qualquer pessoa logada, mesmo que não tenha permissão
// de Budget (Feiras/Eventos) -- a Agenda só expõe título/data/marca, não
// valores financeiros nenhum, então não faz sentido escondê-la atrás da
// mesma permissão que protege o orçamento.

function serializeFeiraOuEvento(f, tipo) {
  return {
    id: `${tipo}:${f.id}`,
    tipo,
    titulo: `${f.nome} ${f.ano}`,
    brand: f.brand,
    dataInicio: f.dataInicio,
    dataFim: f.dataFim || f.dataInicio,
    sourceId: f.id
  };
}

function serializeCaptacao(c) {
  return {
    id: `captacao:${c.id}`,
    tipo: 'captacao',
    titulo: c.titulo,
    brand: c.brand || '',
    dataInicio: c.dataInicio,
    dataFim: c.dataFim || c.dataInicio,
    local: c.local || '',
    observacoes: c.observacoes || '',
    // Rodada atual: pra tela da Agenda já poder pré-carregar quem está
    // marcado como envolvido ao abrir o formulário de edição direto por
    // aqui (ver routes/captacoes.js).
    envolvidos: Array.isArray(c.envolvidos) ? c.envolvidos : [],
    sourceId: c.id
  };
}

// Rodada atual, pedido da Raquel: "o mesmo vale para as imerssiones (deve
// ter esse nome, atualize isso) e treinamentos (adicione isso)" -- Imersão
// (exclusiva De Bacco) e Treinamento (as duas marcas) são os 2 tipos de
// Ações Sazonais com data que entram na Agenda; os dois ganham card de
// Demanda automático por responsável (ver routes/acoesSazonais.js). O
// nome de exibição confirmado com a Raquel é "Immersiones" (mesma grafia
// já usada no fluxo do Budget, "Immersiones - 2.5.3.2").
const AS_AGENDA_TYPE_TO_TIPO = { imersoes: 'imersao', treinamentos: 'treinamento' };
const AS_AGENDA_TIPO_TITLE_FALLBACK = { imersao: 'Immersiones', treinamento: 'Treinamento' };

function serializeAcaoAgendavel(a) {
  const tipo = AS_AGENDA_TYPE_TO_TIPO[a.type];
  return {
    id: `${tipo}:${a.id}`,
    tipo,
    titulo: a.title || AS_AGENDA_TIPO_TITLE_FALLBACK[tipo],
    brand: a.brand,
    dataInicio: a.dataInicio,
    dataFim: a.dataFim || a.dataInicio,
    // Rodada atual: pra tela da Agenda poder abrir o formulário de
    // edição já com quem está apontado como responsável (ver
    // routes/acoesSazonais.js -- campo `responsaveis`).
    responsaveis: Array.isArray(a.responsaveis) ? a.responsaveis : [],
    fluxo: a.fluxo || '',
    sourceId: a.id
  };
}

router.get('/', requireAuth, (req, res) => {
  const itens = [];

  db.get('feiras').value()
    .filter((f) => f.dataInicio)
    .forEach((f) => itens.push(serializeFeiraOuEvento(f, 'feira')));

  db.get('eventos').value()
    .filter((e) => e.dataInicio)
    .forEach((e) => itens.push(serializeFeiraOuEvento(e, 'evento')));

  db.get('captacoes').value()
    .filter((c) => c.dataInicio)
    .forEach((c) => itens.push(serializeCaptacao(c)));

  db.get('acoesSazonaisActions').value()
    .filter((a) => (a.type === 'imersoes' || a.type === 'treinamentos') && a.dataInicio)
    .forEach((a) => itens.push(serializeAcaoAgendavel(a)));

  itens.sort((a, b) => String(a.dataInicio).localeCompare(String(b.dataInicio)));
  res.json({ itens });
});

module.exports = router;
