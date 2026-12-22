/** Modelos dos e-mails (português do Brasil). HTML simples, compatível com os clientes de e-mail. */

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function layout(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="pt-BR">
  <body style="margin:0;padding:24px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
    <table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:8px;border-top:6px solid #c62828;">
      <tr><td style="padding:24px;">
        <h1 style="margin:0 0 16px;font-size:20px;">${escapeHtml(title)}</h1>
        ${bodyHtml}
        <p style="margin:24px 0 0;font-size:13px;color:#4b5563;">App193 · Corpo de Bombeiros Militar de Campo Verde (MT). Em caso de emergência, ligue 193.</p>
      </td></tr>
    </table>
  </body>
</html>`;
}

export function passwordResetEmail(params: { name: string; code: string; ttlMinutes: number }) {
  const first = params.name.trim().split(/\s+/)[0] || "";
  const subject = "Seu código para redefinir a senha do App193";

  const text = [
    `Olá${first ? `, ${first}` : ""}.`,
    "",
    "Recebemos um pedido para redefinir a senha da sua conta no App193.",
    `Seu código é: ${params.code}`,
    `Ele vale por ${params.ttlMinutes} minutos e só pode ser usado uma vez.`,
    "",
    "Se não foi você, ignore este e-mail: sua senha continua a mesma.",
    "Nunca compartilhe este código com ninguém.",
  ].join("\n");

  const html = layout(
    "Redefinir a senha",
    `<p style="margin:0 0 12px;">Olá${first ? `, ${escapeHtml(first)}` : ""}.</p>
     <p style="margin:0 0 16px;">Recebemos um pedido para redefinir a senha da sua conta no App193. Use este código:</p>
     <p style="margin:0 0 16px;text-align:center;font-size:32px;font-weight:bold;letter-spacing:8px;color:#b71c1c;">${escapeHtml(params.code)}</p>
     <p style="margin:0 0 12px;">O código vale por ${params.ttlMinutes} minutos e só pode ser usado uma vez.</p>
     <p style="margin:0;">Se não foi você, ignore este e-mail: sua senha continua a mesma. Nunca compartilhe este código com ninguém.</p>`,
  );

  return { subject, text, html };
}

export function emailVerificationEmail(params: { name: string; code: string; ttlMinutes: number }) {
  const first = params.name.trim().split(/\s+/)[0] || "";
  const subject = "Confirme o seu e-mail no App193";

  const text = [
    `Olá${first ? `, ${first}` : ""}.`,
    "",
    "Para concluir o cadastro no App193, confirme o seu e-mail com este código:",
    params.code,
    `Ele vale por ${params.ttlMinutes} minutos e só pode ser usado uma vez.`,
    "",
    "Se você não fez este cadastro, ignore este e-mail.",
    "Nunca compartilhe este código com ninguém.",
  ].join("\n");

  const html = layout(
    "Confirme o seu e-mail",
    `<p style="margin:0 0 12px;">Olá${first ? `, ${escapeHtml(first)}` : ""}.</p>
     <p style="margin:0 0 16px;">Para concluir o cadastro no App193, confirme o seu e-mail com este código:</p>
     <p style="margin:0 0 16px;text-align:center;font-size:32px;font-weight:bold;letter-spacing:8px;color:#b71c1c;">${escapeHtml(params.code)}</p>
     <p style="margin:0 0 12px;">O código vale por ${params.ttlMinutes} minutos e só pode ser usado uma vez.</p>
     <p style="margin:0;">Se você não fez este cadastro, ignore este e-mail. Nunca compartilhe este código com ninguém.</p>`,
  );

  return { subject, text, html };
}

export function inviteEmail(params: { name: string; email: string; code: string; ttlHours: number; panelUrl: string }) {
  const first = params.name.trim().split(/\s+/)[0] || "";
  const link = `${params.panelUrl}/primeiro-acesso?email=${encodeURIComponent(params.email)}`;
  const subject = "Seu acesso ao painel do App193";

  const text = [
    `Olá${first ? `, ${first}` : ""}.`,
    "",
    "Você foi cadastrado no painel de despacho do App193 (CBM Campo Verde).",
    "Para criar a sua senha, abra o endereço abaixo e informe este código:",
    link,
    "",
    `Código: ${params.code}`,
    `Ele vale por ${params.ttlHours} horas e só pode ser usado uma vez.`,
    "",
    "Se você não esperava este convite, ignore este e-mail.",
    "Nunca compartilhe este código com ninguém.",
  ].join("\n");

  const html = layout(
    "Crie a sua senha",
    `<p style="margin:0 0 12px;">Olá${first ? `, ${escapeHtml(first)}` : ""}.</p>
     <p style="margin:0 0 16px;">Você foi cadastrado no painel de despacho do App193 (CBM Campo Verde). Para criar a sua senha, use este código:</p>
     <p style="margin:0 0 16px;text-align:center;font-size:32px;font-weight:bold;letter-spacing:8px;color:#b71c1c;">${escapeHtml(params.code)}</p>
     <p style="margin:0 0 16px;text-align:center;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#c62828;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">Criar minha senha</a></p>
     <p style="margin:0 0 12px;">O código vale por ${params.ttlHours} horas e só pode ser usado uma vez. Criar a senha também confirma o seu e-mail.</p>
     <p style="margin:0;">Se você não esperava este convite, ignore este e-mail. Nunca compartilhe este código com ninguém.</p>`,
  );

  return { subject, text, html };
}

export function passwordChangedEmail(params: { name: string }) {
  const first = params.name.trim().split(/\s+/)[0] || "";
  const subject = "A senha da sua conta no App193 foi alterada";

  const text = [
    `Olá${first ? `, ${first}` : ""}.`,
    "",
    "A senha da sua conta no App193 acabou de ser alterada.",
    "Se foi você, não precisa fazer nada.",
    "Se não foi você, redefina a senha agora pela opção 'Esqueci a senha' e procure o Corpo de Bombeiros.",
  ].join("\n");

  const html = layout(
    "Senha alterada",
    `<p style="margin:0 0 12px;">Olá${first ? `, ${escapeHtml(first)}` : ""}.</p>
     <p style="margin:0 0 12px;">A senha da sua conta no App193 acabou de ser alterada.</p>
     <p style="margin:0 0 12px;">Se foi você, não precisa fazer nada.</p>
     <p style="margin:0;"><strong>Se não foi você</strong>, redefina a senha agora pela opção "Esqueci a senha" e procure o Corpo de Bombeiros.</p>`,
  );

  return { subject, text, html };
}
