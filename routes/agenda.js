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
//   - Captações (routes/captacoes.js, módulo novo desta rodada)
//   - Imersões  (tipo de ação "imersoes" dentro de Ações Sazonais,
//               exclusivo De Bacco, usando o período dataInicio/dataFim
//               que a ação já tem -- decisão confirmada com a Raquel:
//               puxar de lá, não duplicar cadastro)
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
    sourceId: c.id
  };
}

function serializeImersao(a) {
  return {
    id: `imersao:${a.id}`,
    tipo: 'imersao',
    titulo: a.title || 'Immersione',
    brand: a.brand,
    dataInicio: a.dataInicio,
    dataFim: a.dataFim || a.dataInicio,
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
    .filter((a) => a.type === 'imersoes' && a.dataInicio)
    .forEach((a) => itens.push(serializeImersao(a)));

  itens.sort((a, b) => String(a.dataInicio).localeCompare(String(b.dataInicio)));
  res.json({ itens });
});

module.exports = router;
