const db = require('../db');
const { nanoid } = require('./id');

// 158ª rodada (continuação): migração única (idempotente) que cria a
// "planilha de revisão" automática (mesmo mecanismo de
// criarPlanilhaRevisaoAutomatica, ver routes/produtos.js) pras sessões de
// "Revisão com Marcação" que já existiam ANTES dessa funcionalidade
// entrar no ar -- essas sessões não ganharam a planilha sozinhas porque o
// gancho só dispara na CRIAÇÃO da sessão (POST
// /catalogo-revisao-sessoes), nunca retroativamente.
//
// Pedido da Raquel, depois de testar e ver que uma sessão criada antes da
// funcionalidade (ex. "De Bacco 2027") não tinha planilha: "faça isso" --
// migrar as sessões antigas também.
//
// Pra cada sessão de catalogRevisaoSessoes sem planilha ligada
// (catalogRevisaoSessaoId):
//   1. cria a planilha, do mesmo jeito que a automática (pessoas: [],
//      revisores: [], ligada via catalogRevisaoSessaoId, tituloSessao
//      guardado igual ao normal);
//   2. reconstrói `revisores` a partir das marcações
//      (catalogRevisaoAnotacoes) que essa sessão já tem -- 1 entrada por
//      pessoa distinta (mesmo viewerKey usado nas reações/respostas:
//      `u:<userId>` autenticado, `v:<nome>|<setor>` link externo), com
//      `quando` = data da PRIMEIRA marcação dela (reflete o mesmo
//      comportamento de registrarRevisorNaPlanilhaAutomatica, que só
//      registra no 1º acerto de cada pessoa).
//
// Idempotente: só roda pra sessão que AINDA não tem planilha ligada --
// rodar de novo (próximo deploy) não duplica nada, e sessão nova
// continua sendo coberta pelo gancho normal em
// criarPlanilhaRevisaoAutomatica/registrarRevisorNaPlanilhaAutomatica.
const BRAND_LABEL_PT = { debacco: 'De Bacco', ghelplus: 'GhelPlus' };
const CATALOG_REVISAO_SETOR_INTERNO = 'Marketing';

// Autor de link externo é gravado como "Nome (Setor) -- via link
// externo" (ver POST .../public/:token/anotacoes em routes/produtos.js)
// -- não existe campo `setor` solto na anotação, então pra reconstruir
// precisamos extrair de volta desse formato.
const RE_AUTOR_EXTERNO = /^(.*) \((.*)\) -- via link externo$/;

function revisorDeAnotacao(a) {
  if (a.autorUserId) {
    return { viewerKey: `u:${a.autorUserId}`, nome: a.autorNome, setor: CATALOG_REVISAO_SETOR_INTERNO };
  }
  const m = RE_AUTOR_EXTERNO.exec(a.autorNome || '');
  if (m) {
    const nome = m[1].trim();
    const setor = m[2].trim();
    return { viewerKey: `v:${nome}|${setor}`, nome, setor };
  }
  // Formato antigo/inesperado (ex.: marcações de antes do setor virar
  // obrigatório no link externo) -- ainda assim registra alguém, só sem
  // conseguir separar o setor, pra não perder a pessoa da lista. Limpa o
  // sufixo "(via link externo)" do nome só pra ficar mais legível.
  const nomeCru = a.autorNome || 'Desconhecido';
  const nomeLimpo = nomeCru.replace(/\s*\(via link externo\)\s*$/i, '').trim() || nomeCru;
  return { viewerKey: `v:${nomeCru}|?`, nome: nomeLimpo, setor: 'Sem setor' };
}

function migrarPlanilhasRevisaoAutomaticas() {
  const sessoes = db.get('catalogRevisaoSessoes').value() || [];
  sessoes.forEach((session) => {
    const jaTem = db.get('produtosCatalogoRevisoes').find({ catalogRevisaoSessaoId: session.id }).value();
    if (jaTem) return;

    const anotacoes = db.get('catalogRevisaoAnotacoes').filter({ sessaoId: session.id }).value() || [];
    const porViewerKey = {};
    anotacoes
      .slice()
      .sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || '')))
      .forEach((a) => {
        const r = revisorDeAnotacao(a);
        if (!porViewerKey[r.viewerKey]) {
          porViewerKey[r.viewerKey] = { viewerKey: r.viewerKey, nome: r.nome, setor: r.setor, quando: a.createdAt };
        }
      });
    const revisores = Object.values(porViewerKey);

    const item = {
      id: nanoid(),
      pessoas: [],
      data: new Date().toISOString().slice(0, 10),
      arquivo: null,
      catalogRevisaoSessaoId: session.id,
      tituloSessao: session.titulo || BRAND_LABEL_PT[session.brand] || session.brand,
      revisores,
      createdAt: new Date().toISOString(),
      createdBy: session.createdBy || null,
      createdByName: session.createdByName || 'Migração automática (158ª rodada)',
      updatedAt: new Date().toISOString()
    };
    db.get('produtosCatalogoRevisoes').push(item).write();
  });
}

module.exports = { migrarPlanilhasRevisaoAutomaticas };
