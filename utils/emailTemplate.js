const fs = require('fs');
const path = require('path');

// 158ª rodada, pedido da Raquel: "deixe na id visual do papoi" -- esse
// e-mail (e qualquer outro que use essa função no futuro) respeita o
// mesmo visual da plataforma: degradê de marca no topo (mesmas cores do
// painel esquerdo da tela de login, ver public/style.css
// --brand-gradient) com a logo branca, e o resto no "tema claro" padrão
// (--bg/--card/--text/--primary) -- e-mail não respeita tema escuro do
// usuário, então usamos sempre o claro, que é o mais legível em
// qualquer cliente de e-mail.
//
// Layout em tabela (não flex/grid) de propósito: é o único jeito que
// renderiza de forma consistente em clientes de e-mail (especialmente
// Outlook desktop, que usa o motor do Word pra renderizar HTML e ignora
// boa parte do CSS moderno). O degradê é declarado como
// `background-image` (clientes modernos tipo Gmail/Apple Mail honram)
// COM um `background-color` sólido de fallback (brand-blue) pros
// clientes que ignoram gradiente -- nunca fica sem cor nenhuma.
//
// A logo vai embutida como anexo inline (cid, ver utils/mailer.js) em
// vez de um <img src="https://..."> apontando pro servidor -- assim ela
// aparece mesmo em clientes que bloqueiam imagem externa por padrão até
// a pessoa clicar em "exibir imagens".

const BRAND_GRADIENT_CSS = 'linear-gradient(100deg, #8C6FE0 0%, #6C7EF2 30%, #6FA9FE 55%, #FB9B18 85%, #FB5A2E 100%)';
const BRAND_SOLID_FALLBACK = '#6C7EF2'; // brand-blue -- usado quando o cliente de e-mail ignora o gradiente
const COLOR_PRIMARY = '#6D63E0';
const COLOR_PRIMARY_DARK = '#5148C4';
const COLOR_BG = '#f5f7f6';
const COLOR_CARD = '#ffffff';
const COLOR_TEXT = '#1c2521';
const COLOR_MUTED = '#6b7670';
const COLOR_BORDER = '#e2e6e4';

function papoiLogoAttachment() {
  return {
    filename: 'papoi-logo-white.png',
    path: path.join(__dirname, '..', 'public', 'img', 'papoi-logo-white.png'),
    cid: 'papoiLogoWhite'
  };
}

// Monta o HTML completo do e-mail na identidade visual da Papoi.
// `bodyHtml` é o conteúdo específico de cada e-mail (já em HTML, sem
// precisar se preocupar com o cabeçalho/rodapé/moldura).
// `cta` opcional: { text, url } -- mostra um botão de destaque.
function renderBrandedEmail({ bodyHtml, cta }) {
  const ctaHtml = cta && cta.url
    ? `
          <tr>
            <td align="center" style="padding:28px 32px 4px 32px;">
              <a href="${cta.url}" target="_blank" style="display:inline-block;background-color:${COLOR_PRIMARY};color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 28px;border-radius:8px;font-family:Arial, Helvetica, sans-serif;">${cta.text}</a>
            </td>
          </tr>`
    : '';

  return `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Papoi</title>
  </head>
  <body style="margin:0;padding:0;background-color:${COLOR_BG};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${COLOR_BG};padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:${COLOR_CARD};border-radius:14px;overflow:hidden;border:1px solid ${COLOR_BORDER};font-family:Arial, Helvetica, sans-serif;">
            <tr>
              <td align="center" style="background-color:${BRAND_SOLID_FALLBACK};background-image:${BRAND_GRADIENT_CSS};padding:28px 32px;">
                <img src="cid:papoiLogoWhite" alt="Papoi" width="104" style="display:block;width:104px;height:auto;">
              </td>
            </tr>
            <tr>
              <td style="padding:32px 32px 8px 32px;color:${COLOR_TEXT};font-size:15px;line-height:1.55;">
                ${bodyHtml}
              </td>
            </tr>
            ${ctaHtml}
            <tr>
              <td style="padding:24px 32px 28px 32px;">
                <hr style="border:none;border-top:1px solid ${COLOR_BORDER};margin:0 0 16px 0;">
                <p style="margin:0;color:${COLOR_MUTED};font-size:12px;line-height:1.5;">Papoi · Plataforma de Gestão de Marketing. Este é um e-mail automático, não é necessário responder.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

module.exports = {
  renderBrandedEmail,
  papoiLogoAttachment,
  COLOR_PRIMARY,
  COLOR_PRIMARY_DARK,
  COLOR_TEXT,
  COLOR_MUTED,
  COLOR_BORDER
};
