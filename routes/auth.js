const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { nanoid } = require('../utils/id');
const { requireAuth, requireSuperAdmin, JWT_SECRET } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { msLockedFor, registerFailedAttempt, registerSuccessfulLogin, LOCKOUT_MS } = require('../utils/loginRateLimit');
const { isInResetCooldown, registerResetRequest } = require('../utils/passwordResetRateLimit');
const { sendEmailToUsers } = require('../utils/mailer');
const { renderBrandedEmail, papoiLogoAttachment, COLOR_PRIMARY_DARK, COLOR_BORDER } = require('../utils/emailTemplate');
const crypto = require('crypto');

// Mesmo padrão de utils/metaPublisher.js / utils/socialAccounts.js pra
// montar URL absoluta da Papoi (usada no botão do e-mail de senha nova).
const APP_BASE_URL = (process.env.PAPOI_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

const router = express.Router();

// Foto de perfil (20ª rodada, pedido da Raquel: "Em usuários, deve ter a
// opção de cadastrar a foto da pessoa, e ai no bate papo e no calendário,
// cronograma, deve aparecer a fotinho da pessoa"). Uma foto por pessoa —
// cada upload novo soma um arquivo (mesmo padrão de nunca apagar nada
// já usado nos outros uploads da Plataforma), e o registro só passa a
// apontar pro arquivo mais recente.
const avatarsRoot = path.join(__dirname, '..', 'data', 'uploads', 'avatars');
const avatarStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    // req.params.id existe em POST /users/:id/photo (admin); em POST
    // /me/photo (autoatendimento) usa o id de quem está logado.
    const userId = req.params.id || (req.user && req.user.id);
    // Auditoria (27/10/2026): o id vem direto da URL (POST /users/:id/photo)
    // -- sem validar o formato, alguém podia mandar algo tipo ".." e sair
    // escrevendo fora de data/uploads/avatars/ (path traversal). Os ids
    // reais (ver utils/id.js: nanoid) só usam letras, números, '-' e '_',
    // então qualquer outra coisa é rejeitada aqui antes de montar o caminho.
    if (!userId || !/^[A-Za-z0-9_-]+$/.test(userId)) {
      const err = new Error('Identificador de usuário inválido.');
      err.isUploadValidationError = true;
      return cb(err);
    }
    const dir = path.join(avatarsRoot, userId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.\-]+/g, '_');
    cb(null, Date.now() + '-' + safe);
  }
});
const uploadAvatar = multer({
  storage: avatarStorage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB — suficiente pra uma foto de perfil
  fileFilter: (req, file, cb) => {
    // Auditoria (27/10/2026): mimetype vem do cliente (não é confiável
    // sozinho), mas antes isso aceitava QUALQUER "image/*", inclusive SVG
    // -- um SVG pode conter <script> e abrir XSS persistente quando a foto
    // é exibida depois. Lista fechada dos formatos de foto que fazem
    // sentido aqui; SVG e qualquer outro tipo ficam de fora.
    const tiposPermitidos = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (!tiposPermitidos.includes(file.mimetype)) {
      const err = new Error('Envie uma imagem (JPG, PNG, GIF ou WEBP).');
      err.isUploadValidationError = true;
      return cb(err);
    }
    cb(null, true);
  }
});

// Brindes/Produtos/Expositores: view fica aberta a todo mundo (não são
// gates de visualização como o Orçamento) — essas 3 chaves controlam só
// quem pode EDITAR em cada uma. Produtos e Expositores ainda são só
// placeholders na tela, mas o campo já fica pronto no cadastro de usuário
// pra quando ganharem conteúdo de verdade.
// 100ª rodada, pedido da Raquel: novas chaves 'pagamentos' (controla quem
// edita o novo menu Pagamentos: Assinaturas/Controle de Pagamentos/
// Terceirizados) e 'fornecedores' (controla quem edita o novo menu
// Fornecedores) -- mesmo padrão de Brindes/Produtos/Expositores (view
// aberta a todo mundo, só controla quem pode EDITAR). Brindes → Compras/
// Orçamentos (também desta rodada) reaproveita a chave 'brindes' que já
// existe, por serem submenus de Brindes.
//
// 103ª rodada, pedido da Raquel: nova chave 'configuracoes' -- reverte a
// decisão da 76ª rodada ("Configurações visível pra todos, só o admin
// edita"). Agora Configurações (as telas Usuários e Integrações
// especificamente -- Tema escuro/Ativar notificações continuam liberados
// pra qualquer um, são preferência pessoal, não dado de ninguém) fica
// PRIVADA por padrão: só o admin da plataforma vê, a não ser que ele
// libere 'visualizar' pra alguém (ver canViewConfiguracoes() em
// routes/auth.js e routes/socialAccounts.js). Igual ao Orçamento
// (budget), mas sem a opção 'editor' nesta chave -- CRIAR/EDITAR/EXCLUIR
// usuário e conectar/desconectar uma rede social continuam só do super
// admin de verdade (nunca de quem só tem uma permissão liberada), porque
// delegar isso por permissão abriria brecha pra alguém se promover a
// admin ou desconectar uma integração sozinho -- 'visualizar' é o único
// nível que faz sentido delegar aqui.
const EMPTY_PERMISSIONS = { trafegoPago: 'none', acoesSazonais: 'none', redesSociais: 'none', budget: 'none', brindes: 'none', retiradasInternas: 'none', produtos: 'none', expositores: 'none', campanhaCooperada: 'none', pagamentos: 'none', fornecedores: 'none', configuracoes: 'none' };
const FULL_PERMISSIONS = { trafegoPago: 'admin', acoesSazonais: 'admin', redesSociais: 'admin', budget: 'admin', brindes: 'admin', retiradasInternas: 'admin', produtos: 'admin', expositores: 'admin', campanhaCooperada: 'admin', pagamentos: 'admin', fornecedores: 'admin', configuracoes: 'admin' };
// 43ª rodada, pedido da Raquel: nova chave 'campanhaCooperada' — mesmo
// padrão de Brindes/Produtos/Expositores (view aberta a todo mundo, só
// controla quem pode EDITAR).
// 88ª rodada, pedido da Raquel: "as retiradas internas podem aparecer p
// todos, mas só podem ser editadas por quem p admin autorizar" — até
// aqui, Retiradas Internas usava a mesma chave 'brindes' do Catálogo/
// Registro de Saídas (quem editava um, editava o outro). Agora vira uma
// chave independente, pra dar pra autorizar uma edição sem a outra.
const PERMISSION_KEYS = ['trafegoPago', 'acoesSazonais', 'redesSociais', 'budget', 'brindes', 'retiradasInternas', 'produtos', 'expositores', 'campanhaCooperada', 'pagamentos', 'fornecedores', 'configuracoes'];

// Cargo (função) da pessoa na equipe — usado pro Cronograma de Marketing:
// a aba Calendário fica restrita a todo mundo, exceto quem tem cargo
// 'gerente'. '' (não definido) conta como liberado, pra não travar
// usuários antigos que ainda não tiveram o cargo cadastrado.
const CARGOS = ['gerente', 'analista', 'auxiliar', 'coordenador', 'designer', 'designer3d', 'videomaker'];

// Horário de ponto (47ª rodada, pedido da Raquel: "cada colaborador tem um
// horário diferente de entrada e saida... deixe um campo que apenas o
// admin pode ver, para ajustar os horarios quando necessário"). 4 horários
// por pessoa (entrada da manhã, saída pro almoço, volta do almoço, saída
// final) — usados por utils/pontoReminders.js pra disparar os lembretes
// automáticos em Recados. Campo NÃO exposto por publicUser() (usado em
// /me, /team e no login) — só as rotas /users (já restritas a super
// admin) devolvem esse campo, exatamente como a Raquel pediu ("só o admin
// vê"). Pessoa sem nenhum horário preenchido (`pontoSchedule: null`, ou
// os 4 campos vazios) simplesmente não recebe nenhum lembrete — é assim
// que a Raquel/Melissa, que não batem ponto, ficam de fora, sem precisar
// de nenhuma flag especial.
// E-mail (109ª rodada, pedido da Raquel: "quero poder enviar e-mail de
// notificação para o email de cada membro da equipe") -- campo opcional
// em cada usuário, usado só por utils/mailer.js (3º canal de
// notificação, ao lado de recado interno + push) pra saber pra onde
// mandar. Validação solta (só confere o formato básico nome@dominio) --
// não é login nem credencial, é só o endereço de entrega.
function validEmail(v) {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  if (!s) return '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}
const PONTO_SLOTS = ['entradaManha', 'saidaAlmoco', 'voltaAlmoco', 'saidaFinal'];
function validTimeHHMM(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
}
function sanitizePontoSchedule(input) {
  if (!input || typeof input !== 'object') return null;
  const out = {};
  let any = false;
  PONTO_SLOTS.forEach((k) => {
    const v = validTimeHHMM(input[k]);
    out[k] = v;
    if (v) any = true;
  });
  return any ? out : null;
}

// Cores customizáveis pedidas pela Raquel na 13ª rodada: a cor da lista de
// cada pessoa no quadro de Demandas (columnColor) e a cor de fundo da
// própria tela Início (homeColor, preferência pessoal — cada um escolhe a
// sua). Mesmo padrão de validação usado em routes/demandas.js pra cor do
// card: hex de 6 dígitos ou null (sem cor / volta ao padrão).
function validColor(color) {
  if (!color || typeof color !== 'string') return null;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color : null;
}

// Alfabeto sem caracteres ambíguos (sem 0/O, 1/l/I) -- a pessoa pode
// precisar digitar essa senha temporária de cabeça/no celular, então
// evita confusão visual. 10 caracteres é bem acima do mínimo de 6
// exigido no resto da Plataforma, e crypto.randomInt (não Math.random)
// garante que não dá pra prever/repetir a sequência.
const TEMP_PASSWORD_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
function generateTempPassword() {
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    out += TEMP_PASSWORD_ALPHABET[crypto.randomInt(0, TEMP_PASSWORD_ALPHABET.length)];
  }
  return out;
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, role: user.isSuperAdmin ? 'super_admin' : 'user' },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    name: u.name || u.username,
    isSuperAdmin: !!u.isSuperAdmin,
    permissions: u.permissions || EMPTY_PERMISSIONS,
    cargo: u.cargo || '',
    email: u.email || '',
    columnColor: u.columnColor || null,
    homeColor: u.homeColor || null,
    // Som das notificações (133ª rodada, pedido explícito da Raquel:
    // "preciso que tenha a opção de desativar o som das notificações da
    // plataforma") -- preferência pessoal, mesmo espírito do homeColor/
    // theme (cada um escolhe o próprio, sincroniza entre aparelhos). Liga
    // sozinho (`!== false`) pra quem nunca tocou nisso -- nunca silencia
    // ninguém sem pedir.
    notificationSoundEnabled: u.notificationSoundEnabled !== false,
    // Tema escuro (14ª melhoria, 24/09/2026, pedido da Raquel: "deixe a
    // possibilidade de deixar o tema escuro") -- preferência pessoal,
    // mesmo espírito do homeColor (cada um escolhe o próprio, não afeta
    // quem mais está usando a Papoi). 'light' é o padrão pra quem nunca
    // mexeu (inclusive contas antigas, sem esse campo salvo ainda).
    theme: u.theme === 'dark' ? 'dark' : 'light',
    // Ordem pessoal das colunas do quadro de Demandas (17ª rodada, pedido
    // da Raquel: cada um pode arrastar as listas e deixar do jeito que
    // quiser organizar — é preferência de quem está vendo, não muda o que
    // os outros enxergam, mesma lógica do homeColor).
    columnOrder: Array.isArray(u.columnOrder) ? u.columnOrder : [],
    photoUrl: u.photoUrl || null,
    createdAt: u.createdAt
  };
}

// 103ª rodada: novo valor 'visualizar' -- um nível só de leitura, entre
// 'none' (sem acesso nenhum) e 'editor' (lê e edita). Hoje só faz
// diferença de verdade pras chaves 'budget' (que já bloqueava visualização
// pra quem tinha 'none') e 'configuracoes' (nova, mesma regra) -- nas
// demais chaves, visualização sempre foi liberada pra todo mundo
// (inclusive 'none'), então 'visualizar' aí equivaleria a 'none' na
// prática; a tela de Usuários só oferece a opção nesses 2 lugares.
function sanitizePermissions(input) {
  const allowed = ['none', 'visualizar', 'editor', 'admin'];
  const out = { ...EMPTY_PERMISSIONS };
  PERMISSION_KEYS.forEach((key) => {
    if (input && allowed.includes(input[key])) out[key] = input[key];
  });
  return out;
}

// 103ª rodada, pedido da Raquel: "esses modulos novos, tbm devem ser
// privados e o admin decide se vai liberar p alguém editar ou somente
// visualizar" -- esclarecido depois pra duas telas específicas:
// Configurações (Usuários/Integrações) e Orçamento (budget, ver
// routes/budget.js). Aqui é a checagem de Configurações -- reaproveitada
// (duplicada, não importada, mesmo motivo de sempre nesta base) em
// routes/socialAccounts.js pra gatear Integrações com a mesma regra.
function canViewConfiguracoes(req) {
  if (req.user.role === 'super_admin') return true;
  const user = db.get('users').find({ id: req.user.id }).value();
  const access = (user && user.permissions && user.permissions.configuracoes) || 'none';
  return access === 'visualizar' || access === 'editor' || access === 'admin';
}

// 88ª rodada: migração única (idempotente) pra separar a permissão de
// Retiradas Internas da de Brindes. Como publicUser() usa
// `u.permissions || EMPTY_PERMISSIONS` (sem mesclar chaves novas num
// objeto que já existe), só adicionar 'retiradasInternas' no
// EMPTY_PERMISSIONS/PERMISSION_KEYS não dava acesso nenhum pra quem já
// tinha usuário cadastrado. Pra não tirar de ninguém o acesso que já
// tinha (quem editava Brindes, editava também as retiradas até agora),
// todo usuário que já tem `permissions` salvo mas ainda não tem a chave
// 'retiradasInternas' definida ganha, uma única vez, o mesmo nível de
// acesso que já tinha em 'brindes'. Roda em todo boot, mas só mexe em
// quem realmente ainda não tem a chave (idempotente).
function migrateRetiradasInternasPermission() {
  const users = db.get('users').value();
  users.forEach((u) => {
    if (!u.permissions || u.permissions.retiradasInternas !== undefined) return;
    const brindesAccess = u.permissions.brindes || 'none';
    db.get('users').find({ id: u.id }).assign({
      permissions: Object.assign({}, u.permissions, { retiradasInternas: brindesAccess })
    }).write();
  });
}
migrateRetiradasInternasPermission();

// Diz ao frontend se ainda não existe nenhum usuário (primeiro acesso)
router.get('/status', (req, res) => {
  const existing = db.get('users').value();
  res.json({ needsSetup: existing.length === 0 });
});

// Cria o primeiro usuário — sempre super admin com acesso total. Só funciona
// se ainda não existir ninguém (mesmo padrão dos outros 3 dashboards).
router.post('/setup', (req, res) => {
  const existing = db.get('users').value();
  if (existing.length > 0) {
    return res.status(400).json({ error: 'Já existe um administrador configurado. Peça para ele criar seu usuário.' });
  }
  const { username, password, name } = req.body || {};
  if (!username || !password || password.length < 6) {
    return res.status(400).json({ error: 'Informe um usuário e uma senha com pelo menos 6 caracteres.' });
  }
  const user = {
    id: nanoid(),
    username: username.trim(),
    passwordHash: bcrypt.hashSync(password, 10),
    name: (name || username).trim(),
    isSuperAdmin: true,
    permissions: FULL_PERMISSIONS,
    createdAt: new Date().toISOString()
  };
  db.get('users').push(user).write();
  logAudit({ user, entityType: 'user', entityId: user.id, entityLabel: user.username, action: 'create', details: 'Primeiro administrador da plataforma criado' });
  res.json({ token: signToken(user), user: publicUser(user) });
});

router.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  // Rodada de segurança (15/10/2026): antes de checar a senha, confere se
  // esse usuário já estourou o limite de tentativas erradas seguidas — se
  // sim, recusa mesmo que a senha agora digitada esteja certa (é assim que
  // o bloqueio trava de verdade um ataque automatizado em andamento).
  const lockedMs = msLockedFor(username);
  if (lockedMs > 0) {
    const minutos = Math.ceil(lockedMs / 60000);
    return res.status(429).json({ error: `Muitas tentativas de login erradas pra esse usuário. Tente novamente em ${minutos} minuto(s).` });
  }
  const user = db.get('users').find({ username: (username || '').trim() }).value();
  if (!user || !bcrypt.compareSync(password || '', user.passwordHash)) {
    registerFailedAttempt(username);
    return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
  }
  registerSuccessfulLogin(username);
  res.json({ token: signToken(user), user: publicUser(user) });
});

// Pedido da Raquel: "preciso que a equipe receba um e-mail toda vez que
// tiverem dificuldade c a senha, tipo um e-mail de nova senha sabe?" --
// o botão "Esqueci minha senha" da tela de login (ver public/app.js) só
// orientava a pedir pra um admin trocar manualmente até agora. Gera uma
// senha temporária nova de verdade (já troca a senha do cadastro) e
// manda por e-mail pro endereço já cadastrado da pessoa (campo `email`,
// 109ª rodada) -- usa o MESMO serviço (utils/mailer.js) já usado pros
// outros avisos automáticos, então só sai e-mail de verdade depois que
// as variáveis SMTP_* estiverem configuradas no Railway (sem isso, o
// endpoint responde normal mas nenhum e-mail sai -- mesmo comportamento
// de "canal desligado" que o mailer já tem).
//
// Resposta SEMPRE genérica, exista ou não esse usuário, tenha ou não
// e-mail cadastrado -- não dá pra descobrir de fora quais usuários
// existem tentando usuário por usuário. Nunca loga a senha nova em
// nenhum lugar (nem no audit log) -- só ela existe, só no e-mail.
router.post('/forgot-password', (req, res) => {
  const { username } = req.body || {};
  const RESPOSTA_GENERICA = { ok: true, message: 'Se esse usuário existir e tiver um e-mail cadastrado, uma senha nova foi enviada pra ele(a) agora.' };
  if (!username || !username.trim()) {
    return res.status(400).json({ error: 'Informe seu usuário.' });
  }
  if (isInResetCooldown(username)) {
    return res.json(RESPOSTA_GENERICA);
  }
  registerResetRequest(username);

  const user = db.get('users').find({ username: username.trim() }).value();
  if (user && user.email && user.email.trim()) {
    const novaSenha = generateTempPassword();
    db.get('users').find({ id: user.id }).assign({ passwordHash: bcrypt.hashSync(novaSenha, 10) }).write();
    logAudit({
      user: null,
      entityType: 'user',
      entityId: user.id,
      entityLabel: user.username,
      action: 'password_reset_by_email',
      details: 'Senha redefinida via "Esqueci minha senha" -- nova senha enviada por e-mail (nunca gravada em texto aqui).'
    });
    const textoSimples = `Oi, ${user.name || user.username}!\n\nVocê (ou alguém) pediu pra redefinir sua senha de acesso à Plataforma de Gestão de Marketing.\n\nSua nova senha de acesso é: ${novaSenha}\n\nEntre com ela e, se quiser, troque por uma de sua preferência em Configurações > Minha conta.\n\nSe você não pediu essa redefinição, avise um administrador da plataforma.`;
    // 158ª rodada, pedido da Raquel: "deixe na id visual do papoi" -- usa
    // o mesmo template visual (utils/emailTemplate.js, degradê de marca +
    // logo) dos outros e-mails que forem adotando esse padrão. A senha
    // nova fica num "cartão" destacado, fácil de bater o olho e copiar.
    const htmlBranded = renderBrandedEmail({
      bodyHtml: `
        <p style="margin:0 0 16px 0;">Oi, <strong>${user.name || user.username}</strong>!</p>
        <p style="margin:0 0 16px 0;">Você (ou alguém) pediu pra redefinir sua senha de acesso à Plataforma de Gestão de Marketing.</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px 0;">
          <tr>
            <td align="center" style="background-color:#f5f3ff;border:1px solid ${COLOR_BORDER};border-radius:10px;padding:16px;">
              <span style="display:block;font-size:12px;color:#6b7670;margin-bottom:6px;">Sua nova senha de acesso</span>
              <span style="display:block;font-family:'Courier New', Courier, monospace;font-size:22px;font-weight:700;letter-spacing:2px;color:${COLOR_PRIMARY_DARK};">${novaSenha}</span>
            </td>
          </tr>
        </table>
        <p style="margin:0 0 8px 0;">Entre com ela e, se quiser, troque por uma de sua preferência em <strong>Configurações &gt; Minha conta</strong>.</p>
        <p style="margin:0;color:#6b7670;font-size:13px;">Se você não pediu essa redefinição, avise um administrador da plataforma.</p>`,
      cta: { text: 'Entrar na Papoi', url: APP_BASE_URL }
    });
    sendEmailToUsers([user.id], {
      subject: 'Sua nova senha de acesso à Papoi',
      text: textoSimples,
      html: htmlBranded,
      attachments: [papoiLogoAttachment()]
    });
  }
  res.json(RESPOSTA_GENERICA);
});

router.get('/me', requireAuth, (req, res) => {
  const user = db.get('users').find({ id: req.user.id }).value();
  if (!user) return res.status(401).json({ error: 'Usuário não encontrado. Faça login novamente.' });
  // 158ª rodada, item #121 (Acompanhamento da Equipe: "último acesso") --
  // gravar aqui, NUNCA dentro de requireAuth: requireAuth roda em toda e
  // qualquer requisição autenticada da Plataforma inteira, e o lowdb usado
  // nesta base reescreve o db.json INTEIRO a cada .write() (ver
  // AtomicFileSync em db.js) -- gravar o último acesso a cada chamada de
  // API seria reescrever o banco inteiro dezenas de vezes por minuto por
  // usuário ativo. GET /me já é chamado exatamente 1x por carregamento de
  // página/boot do app (ver public/app.js), e o throttle de 5 minutos
  // abaixo evita até isso de virar 1 escrita a cada F5 repetido. Campo
  // não exposto em publicUser() (mesmo espírito do pontoSchedule, 47ª
  // rodada) -- só é lido direto do registro bruto em GET /team-report.
  const nowIso = new Date().toISOString();
  const lastAccessAt = user.lastAccessAt;
  if (!lastAccessAt || (Date.now() - new Date(lastAccessAt).getTime()) > 5 * 60 * 1000) {
    db.get('users').find({ id: user.id }).assign({ lastAccessAt: nowIso }).write();
  }
  res.json({ user: publicUser(user) });
});

// Cada usuário pode trocar a própria senha, sem precisar de um super admin —
// só exige confirmar a senha atual.
router.put('/me/password', requireAuth, (req, res) => {
  const user = db.get('users').find({ id: req.user.id }).value();
  if (!user) return res.status(401).json({ error: 'Usuário não encontrado. Faça login novamente.' });
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !bcrypt.compareSync(currentPassword, user.passwordHash)) {
    return res.status(400).json({ error: 'Senha atual incorreta.' });
  }
  if (!newPassword || newPassword.length < 6) {
    return res.status(400).json({ error: 'A nova senha precisa ter pelo menos 6 caracteres.' });
  }
  db.get('users').find({ id: user.id }).assign({ passwordHash: bcrypt.hashSync(newPassword, 10) }).write();
  logAudit({ user, entityType: 'user', entityId: user.id, entityLabel: user.username, action: 'update', details: 'Senha alterada pelo próprio usuário' });
  res.json({ ok: true });
});

// Lista leve de usuários da plataforma (id/nome/cargo), usada para escolher
// o responsável de uma Demanda ou as pessoas envolvidas num Agendamento.
// Qualquer pessoa logada pode ver — não expõe senha nem permissões.
router.get('/team', requireAuth, (req, res) => {
  const users = db.get('users').value().map((u) => ({ id: u.id, username: u.username, name: u.name || u.username, cargo: u.cargo || '', columnColor: u.columnColor || null, photoUrl: u.photoUrl || null }));
  res.json({ users, cargos: CARGOS });
});

// Cor da lista de cada pessoa no quadro de Demandas (13ª rodada, pedido da
// Raquel: "quero a opção de trocar a cor das listas tbm, onde tem os
// nomes"). Mesmo padrão de acesso aberto já usado em Demandas — qualquer
// pessoa logada pode ajustar a cor de qualquer lista, não só a própria.
router.put('/team/:id/color', requireAuth, (req, res) => {
  const target = db.get('users').find({ id: req.params.id }).value();
  if (!target) return res.status(404).json({ error: 'Pessoa não encontrada.' });
  const columnColor = validColor((req.body || {}).color);
  db.get('users').find({ id: req.params.id }).assign({ columnColor }).write();
  res.json({ ok: true, columnColor });
});

// Cor de fundo da tela Início — preferência pessoal (só a própria pessoa
// muda a dela, não afeta o que os outros veem).
router.put('/me/home-color', requireAuth, (req, res) => {
  const homeColor = validColor((req.body || {}).color);
  db.get('users').find({ id: req.user.id }).assign({ homeColor }).write();
  res.json({ ok: true, homeColor });
});

// Tema escuro (14ª melhoria) -- mesmo padrão do home-color acima, mas
// pra tela inteira: só 'light'/'dark' são aceitos, qualquer outra coisa
// cai em 'light' (nunca guarda lixo no banco).
router.put('/me/theme', requireAuth, (req, res) => {
  const theme = (req.body || {}).theme === 'dark' ? 'dark' : 'light';
  db.get('users').find({ id: req.user.id }).assign({ theme }).write();
  res.json({ ok: true, theme });
});

// Som das notificações (133ª rodada) -- mesmo padrão do tema escuro
// acima: preferência pessoal, salva no perfil, sincroniza entre
// aparelhos. `enabled: false` desativa; qualquer outro valor (inclusive
// ausente) liga -- nunca guarda lixo no banco, e o padrão pra quem nunca
// tocou nisso é sempre ligado (ver publicUser() acima).
router.put('/me/notification-sound', requireAuth, (req, res) => {
  const enabled = (req.body || {}).enabled !== false;
  db.get('users').find({ id: req.user.id }).assign({ notificationSoundEnabled: enabled }).write();
  res.json({ ok: true, notificationSoundEnabled: enabled });
});

// Ordem pessoal das colunas do quadro de Demandas (17ª rodada): a Raquel
// pediu pra cada pessoa poder arrastar as listas e organizar do seu jeito
// (por exemplo, deixar algumas pessoas antes de outras), e isso muda só
// pra quem arrastou — igual o homeColor, não é uma ordem compartilhada.
// Guarda só uma lista de ids de usuário na ordem desejada; ids que não
// estão na lista (gente nova, por exemplo) aparecem depois, na ordem de
// sempre — ver kanbanColumns() no app.js.
router.put('/me/column-order', requireAuth, (req, res) => {
  const order = (req.body || {}).order;
  if (!Array.isArray(order) || !order.every((id) => typeof id === 'string')) {
    return res.status(400).json({ error: 'Ordem inválida.' });
  }
  db.get('users').find({ id: req.user.id }).assign({ columnOrder: order }).write();
  res.json({ ok: true, columnOrder: order });
});

// Gerenciamento leve de equipe, direto da tela de Acompanhamento de
// Demandas — qualquer pessoa logada pode adicionar ou remover um colega,
// pra manter as colunas do quadro em dia sem precisar ser administrador
// da plataforma. Continua criando um usuário de verdade (com login), só
// que sempre sem permissões especiais e sem admin — isso continua só na
// tela Usuários, restrita a super admin.
router.post('/team', requireAuth, (req, res) => {
  const { username, password, name, cargo } = req.body || {};
  if (!username || !password || password.length < 6) {
    return res.status(400).json({ error: 'Informe um usuário e uma senha com pelo menos 6 caracteres.' });
  }
  if (db.get('users').find({ username: username.trim() }).value()) {
    return res.status(400).json({ error: 'Já existe um usuário com esse nome.' });
  }
  const user = {
    id: nanoid(),
    username: username.trim(),
    passwordHash: bcrypt.hashSync(password, 10),
    name: (name || username).trim(),
    isSuperAdmin: false,
    permissions: { ...EMPTY_PERMISSIONS },
    cargo: CARGOS.includes(cargo) ? cargo : '',
    createdAt: new Date().toISOString()
  };
  db.get('users').push(user).write();
  logAudit({ user: req.user, entityType: 'user', entityId: user.id, entityLabel: user.username, action: 'create', details: 'Adicionado(a) pela tela de Acompanhamento de Demandas' });
  res.json({ user: publicUser(user) });
});

router.delete('/team/:id', requireAuth, (req, res) => {
  const target = db.get('users').find({ id: req.params.id }).value();
  if (!target) return res.status(404).json({ error: 'Pessoa não encontrada.' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'Você não pode remover a si mesmo(a).' });
  if (target.isSuperAdmin) return res.status(400).json({ error: 'Não é possível remover um administrador da plataforma por aqui — peça pra outro admin fazer isso na tela de Usuários.' });
  db.get('users').remove({ id: req.params.id }).write();
  logAudit({ user: req.user, entityType: 'user', entityId: target.id, entityLabel: target.username, action: 'delete', details: 'Removido(a) pela tela de Acompanhamento de Demandas' });
  res.json({ ok: true });
});

// Gestão de usuários da plataforma. `pontoSchedule` (47ª rodada) só é
// devolvido/aceito pra quem é super admin -- nunca por /me ou /team, que
// qualquer pessoa logada pode chamar, e (76ª rodada) nunca pra quem só está
// VISUALIZANDO esta lista também.
function adminUserView(u) {
  return { ...publicUser(u), pontoSchedule: u.pontoSchedule || null };
}
// 76ª rodada, pedido explícito da Raquel: "Configurações... visivel para
// todos, mas somente o admin pode editar" -- listar (GET) os usuários
// cadastrados passou a ser permitido pra QUALQUER pessoa logada, não só
// super admin (criar/editar/excluir continuam abaixo, com
// `requireSuperAdmin`, essa sim é a edição de verdade que a Raquel pediu
// pra manter restrita).
//
// 103ª rodada, pedido da Raquel: decisão REVERTIDA -- "o único módulo que
// só o admin vê (a não ser que ele dê autorização) é: configurações,
// budget". Esta lista volta a ser privada por padrão (`canViewConfiguracoes`
// acima); quem não é super admin nem tem 'configuracoes: visualizar'
// recebe 403. Quem tem acesso (super admin ou 'visualizar') continua
// recebendo a versão pública (`publicUser`, sem `pontoSchedule`) de cada
// usuário -- o horário de ponto de cada pessoa continua um dado só do
// admin de verdade ver.
router.get('/users', requireAuth, (req, res) => {
  if (!canViewConfiguracoes(req)) {
    return res.status(403).json({ error: 'Essa área é restrita -- peça pro admin liberar o acesso em Configurações.' });
  }
  // BUG CRÍTICO corrigido na 95ª rodada (15/10/2026, reportado pela Raquel:
  // "a cada atualização do papoi, os horários do ponto da equipe somem"):
  // `req.user` vem do token JWT ({id, username, role} -- ver signToken() e
  // requireAuth() em middleware/auth.js), que NUNCA tem uma propriedade
  // `isSuperAdmin` (só `role: 'super_admin'|'user'`). A checagem antiga
  // (`req.user.isSuperAdmin`) era SEMPRE `undefined`/falsy, pra qualquer
  // pessoa, inclusive o super admin de verdade -- então esta rota nunca
  // devolvia `pontoSchedule` pra ninguém. Resultado: a tela de Usuários
  // sempre abria o formulário de edição com os 4 campos de horário em
  // branco (mesmo quando já existia um horário cadastrado) e, ao salvar
  // QUALQUER edição de QUALQUER usuário (trocar cargo, permissão, nome
  // etc. -- não precisa nem mexer no horário), o formulário mandava os 4
  // campos vazios pro PUT /users/:id, que apagava (`null`) o horário de
  // ponto que já existia. Corrigido comparando com `req.user.role`, igual
  // já era feito (corretamente) em requireSuperAdmin() logo abaixo.
  const view = req.user.role === 'super_admin' ? adminUserView : publicUser;
  res.json({ users: db.get('users').value().map(view) });
});

router.post('/users', requireAuth, requireSuperAdmin, (req, res) => {
  const { username, password, name, isSuperAdmin, permissions, cargo, pontoSchedule, email } = req.body || {};
  if (!username || !password || password.length < 6) {
    return res.status(400).json({ error: 'Informe um usuário e uma senha com pelo menos 6 caracteres.' });
  }
  if (db.get('users').find({ username: username.trim() }).value()) {
    return res.status(400).json({ error: 'Já existe um usuário com esse nome.' });
  }
  const emailValido = validEmail(email);
  if (emailValido === null) return res.status(400).json({ error: 'E-mail em formato inválido.' });
  const user = {
    id: nanoid(),
    username: username.trim(),
    passwordHash: bcrypt.hashSync(password, 10),
    name: (name || username).trim(),
    email: emailValido || '',
    isSuperAdmin: !!isSuperAdmin,
    permissions: isSuperAdmin ? FULL_PERMISSIONS : sanitizePermissions(permissions),
    cargo: CARGOS.includes(cargo) ? cargo : '',
    pontoSchedule: sanitizePontoSchedule(pontoSchedule),
    createdAt: new Date().toISOString()
  };
  db.get('users').push(user).write();
  logAudit({ user: req.user, entityType: 'user', entityId: user.id, entityLabel: user.username, action: 'create', details: `Super admin: ${user.isSuperAdmin}` });
  res.json({ user: adminUserView(user) });
});

router.put('/users/:id', requireAuth, requireSuperAdmin, (req, res) => {
  const target = db.get('users').find({ id: req.params.id }).value();
  if (!target) return res.status(404).json({ error: 'Usuário não encontrado.' });
  const { name, username, password, isSuperAdmin, permissions, cargo, pontoSchedule, email } = req.body || {};
  const updates = {};
  if (name) updates.name = name.trim();
  if (username && username.trim() !== target.username) {
    const novoUsername = username.trim();
    const jaExiste = db.get('users').find({ username: novoUsername }).value();
    if (jaExiste && jaExiste.id !== target.id) {
      return res.status(400).json({ error: 'Já existe um usuário com esse nome.' });
    }
    updates.username = novoUsername;
  }
  if (email !== undefined) {
    const emailValido = validEmail(email);
    if (emailValido === null) return res.status(400).json({ error: 'E-mail em formato inválido.' });
    updates.email = emailValido;
  }
  if (typeof isSuperAdmin === 'boolean') updates.isSuperAdmin = isSuperAdmin;
  if (cargo !== undefined) updates.cargo = CARGOS.includes(cargo) ? cargo : '';
  if (pontoSchedule !== undefined) updates.pontoSchedule = sanitizePontoSchedule(pontoSchedule);
  // Auditoria (27/10/2026): se alguém era super admin (permissions =
  // FULL_PERMISSIONS no banco) e é rebaixado (isSuperAdmin: false) sem o
  // caller mandar um novo `permissions` no corpo da requisição, o `||`
  // abaixo caía pra `target.permissions` -- que pra um ex-super-admin É o
  // próprio FULL_PERMISSIONS, então a pessoa continuava com admin em tudo
  // mesmo "rebaixada". Ao detectar esse rebaixamento sem permissions
  // explícito, o padrão seguro é zerar tudo (EMPTY_PERMISSIONS) -- quem
  // rebaixou decide depois, explicitamente, o que liberar de novo.
  const sendoRebaixado = target.isSuperAdmin === true && updates.isSuperAdmin === false;
  updates.permissions = updates.isSuperAdmin || (updates.isSuperAdmin === undefined && target.isSuperAdmin)
    ? FULL_PERMISSIONS
    : sanitizePermissions(permissions || (sendoRebaixado ? EMPTY_PERMISSIONS : target.permissions));
  if (password) {
    if (password.length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
    updates.passwordHash = bcrypt.hashSync(password, 10);
  }
  db.get('users').find({ id: req.params.id }).assign(updates).write();
  logAudit({ user: req.user, entityType: 'user', entityId: target.id, entityLabel: target.username, action: 'update', details: 'Permissões/dados atualizados' });
  res.json({ user: adminUserView(db.get('users').find({ id: req.params.id }).value()) });
});

// Foto de perfil — pela tela Usuários, um super admin pode cadastrar/trocar
// a foto de qualquer pessoa. `req.params.id` já é usado como pasta de
// destino pelo multer configurado acima.
router.post('/users/:id/photo', requireAuth, requireSuperAdmin, uploadAvatar.single('photo'), (req, res) => {
  const target = db.get('users').find({ id: req.params.id }).value();
  if (!target) {
    // Auditoria (27/10/2026): o multer já escreveu o arquivo em disco antes
    // deste handler rodar -- se o usuário não existe, não faz sentido
    // deixar o arquivo órfão espalhado em data/uploads/avatars/.
    if (req.file && req.file.path) {
      try { fs.unlinkSync(req.file.path); } catch (e) { /* já pode não existir */ }
    }
    return res.status(404).json({ error: 'Usuário não encontrado.' });
  }
  if (!req.file) return res.status(400).json({ error: 'Envie uma imagem.' });
  const photoUrl = `/uploads/avatars/${req.params.id}/${req.file.filename}`;
  db.get('users').find({ id: req.params.id }).assign({ photoUrl }).write();
  logAudit({ user: req.user, entityType: 'user', entityId: target.id, entityLabel: target.username, action: 'update', details: 'Foto de perfil atualizada' });
  res.json({ user: publicUser(db.get('users').find({ id: req.params.id }).value()) });
});

// Cada pessoa também pode cadastrar/trocar a própria foto (sem precisar de
// um super admin), mesmo padrão de autoatendimento já usado em /me/password.
router.post('/me/photo', requireAuth, uploadAvatar.single('photo'), (req, res) => {
  const user = db.get('users').find({ id: req.user.id }).value();
  if (!user) return res.status(401).json({ error: 'Usuário não encontrado. Faça login novamente.' });
  if (!req.file) return res.status(400).json({ error: 'Envie uma imagem.' });
  const photoUrl = `/uploads/avatars/${req.user.id}/${req.file.filename}`;
  db.get('users').find({ id: req.user.id }).assign({ photoUrl }).write();
  res.json({ user: publicUser(db.get('users').find({ id: req.user.id }).value()) });
});

router.delete('/users/:id', requireAuth, requireSuperAdmin, (req, res) => {
  const target = db.get('users').find({ id: req.params.id }).value();
  if (!target) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'Você não pode excluir o próprio usuário logado.' });
  db.get('users').remove({ id: req.params.id }).write();
  logAudit({ user: req.user, entityType: 'user', entityId: target.id, entityLabel: target.username, action: 'delete', details: 'Usuário removido' });
  res.json({ ok: true });
});

module.exports = router;
// Reaproveitado por utils/pontoReminders.js (47ª rodada) — mesma lista de
// horários e mesma regex de validação usada aqui, sem duplicar a fonte.
module.exports.PONTO_SLOTS = PONTO_SLOTS;
