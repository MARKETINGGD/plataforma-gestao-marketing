// Rodada "esqueci minha senha por e-mail" (pedido da Raquel: "preciso que
// a equipe receba um e-mail toda vez que tiverem dificuldade c a senha,
// tipo um e-mail de nova senha sabe?") -- cooldown simples por usuário
// pro endpoint POST /api/auth/forgot-password (ver routes/auth.js).
//
// Mesmo espírito do utils/loginRateLimit.js (em memória, por processo,
// reseta sozinho a cada redeploy), mas mais simples: aqui não é pra
// travar um ataque de força bruta (não tem senha pra adivinhar nesse
// endpoint), é só pra ninguém conseguir spammar o e-mail de alguém --
// ou gerar/hashear senha nova à toa -- clicando ou automatizando o botão
// repetidamente. Por isso é 1 cooldown curto, não um bloqueio longo.
const COOLDOWN_MS = 60 * 1000; // 60 segundos entre pedidos pro MESMO usuário

const lastRequestByUsername = new Map(); // username normalizado -> timestamp do último pedido

function normalize(username) {
  return String(username || '').trim().toLowerCase();
}

// Devolve true se esse usuário pediu redefinição há menos de COOLDOWN_MS.
function isInResetCooldown(username) {
  const key = normalize(username);
  if (!key) return false;
  const last = lastRequestByUsername.get(key);
  if (!last) return false;
  return (Date.now() - last) < COOLDOWN_MS;
}

function registerResetRequest(username) {
  const key = normalize(username);
  if (!key) return;
  lastRequestByUsername.set(key, Date.now());
}

module.exports = { isInResetCooldown, registerResetRequest, COOLDOWN_MS };
