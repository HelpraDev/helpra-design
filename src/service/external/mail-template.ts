type BilingualCopy = { ru: string; en: string };
type MailAction = { kind: 'link'; label: BilingualCopy; url: string } | { kind: 'code'; code: string };
type MailBody = { title: BilingualCopy; summary: BilingualCopy; details?: string[]; action?: MailAction };
export type MailTemplate = MailBody & { subject: string };

const color = {
  paper: '#e8e3da', card: '#f7f5f1', inset: '#edeae5', line: '#b0aba4',
  ink: '#3b3937', muted: '#434341', copper: '#9d452f', white: '#ffffff',
};
const font = 'Inter,-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif';
const table = 'role="presentation" cellspacing="0" cellpadding="0" border="0"';
const fallback = {
  ru: 'Если кнопка не открывается, скопируйте ссылку в браузер.',
  en: 'If the button doesn’t work, copy this link into your browser.',
};
const automated = {
  ru: 'Письмо отправлено автоматически.',
  en: 'This email was sent automatically.',
};

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function breakableUrl(url: string): string {
  // Short fragments still wrap when a mail client removes the link’s CSS.
  return url.split(/(?<=[/?&=._#-])/u)
    .flatMap(segment => segment.match(/.{1,14}/gu) ?? [])
    .map(escapeHtml).join('<wbr>');
}

function textAction(action: MailAction): string {
  return action.kind === 'link' ? `${action.label.ru} / ${action.label.en}\n${action.url}` : `Код / Code: ${action.code}`;
}

function htmlAction(action: MailAction): string {
  if (action.kind === 'code') {
    return `<table ${table} style="margin:0 0 20px;"><tr><td bgcolor="${color.inset}" dir="ltr"
      style="padding:12px 18px;border-radius:10px;font:700 28px/1.25 ${font};letter-spacing:4px;color:${color.copper};">${escapeHtml(action.code)}</td></tr></table>`;
  }
  const url = escapeHtml(action.url);
  return `<table ${table} style="margin:22px 0 0;"><tr><td align="center">
    <a href="${url}" style="display:inline-block;padding:11px 18px;background-color:${color.copper};color:${color.white};border-radius:10px;text-decoration:none;font:700 15px/1.3 ${font};">
      ${escapeHtml(action.label.ru)}<br><span lang="en" style="font-size:12px;font-weight:400;">${escapeHtml(action.label.en)}</span></a>
    </td></tr></table>
    <table ${table} width="100%" style="width:100%;table-layout:fixed;margin:22px 0 0;"><tr>
      <td bgcolor="${color.inset}" style="padding:12px 14px;border-radius:10px;font:400 12px/1.55 ${font};color:${color.muted};">
        <p style="margin:0 0 6px;">${fallback.ru}<br><span lang="en">${fallback.en}</span></p>
        <a href="${url}" dir="ltr" style="color:${color.copper};text-decoration:underline;word-break:break-word;overflow-wrap:anywhere;">${breakableUrl(action.url)}</a>
      </td></tr></table>`;
}

function htmlBody({ title, summary, details, action }: MailBody): string {
  const description = `<h1 style="margin:0 0 12px;font:700 26px/1.2 ${font};color:${color.ink};">${escapeHtml(title.ru)}<br>
          <span lang="en" style="font:600 16px/1.35 ${font};color:${color.muted};">${escapeHtml(title.en)}</span></h1>
        <p style="margin:0 0 6px;font:400 15px/1.55 ${font};color:${color.ink};">${escapeHtml(summary.ru)}</p>
        <p lang="en" style="margin:0 0 18px;font:400 13px/1.55 ${font};color:${color.muted};">${escapeHtml(summary.en)}</p>`;
  const metadata = (details ?? []).map(detail => `<p style="margin:0 0 5px;font:400 13px/1.5 ${font};color:${color.muted};word-break:break-word;overflow-wrap:anywhere;">${escapeHtml(detail)}</p>`).join('\n');
  const actionHtml = action ? htmlAction(action) : '';
  return action?.kind === 'code' ? description + actionHtml + metadata : description + metadata + actionHtml;
}

export function renderMailTemplate(body: MailBody): { text: string; html: string } {
  const { title, summary, details = [], action } = body;
  const metadata = details.join('\n');
  const actionText = action ? textAction(action) : '';
  const instructions = action?.kind === 'code' ? [actionText, metadata] : [metadata, actionText];
  const text = [`${title.ru}\n${title.en}`, `${summary.ru}\n${summary.en}`, ...instructions, '© Helpra Design', `${automated.ru}\n${automated.en}`]
    .filter(Boolean).join('\n\n');
  const html = `<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title.ru)}</title></head>
<body style="margin:0;padding:0;background:${color.paper};color:${color.ink};">
  <table ${table} width="100%" bgcolor="${color.paper}" style="width:100%;">
    <tr><td align="center" style="padding:24px 12px;">
      <table ${table} width="100%" style="width:100%;max-width:560px;table-layout:fixed;">
        <tr><td style="padding:0 16px 14px;border-bottom:1px solid ${color.line};white-space:nowrap;">
          <span style="font:400 30px/1 Georgia,serif;color:${color.ink};">Helpra</span>&nbsp;
          <span style="font:700 15px/1 ${font};color:${color.copper};">Design</span>
        </td></tr>
        <tr><td style="padding-top:16px;">
          <table ${table} width="100%" style="width:100%;table-layout:fixed;">
            <tr><td bgcolor="${color.card}" style="padding:24px;border-radius:16px;" align="left">
              ${htmlBody(body)}
            </td></tr>
          </table>
        </td></tr>
        <tr><td align="left" style="padding:16px 16px 0;font:400 12px/1.55 ${font};color:${color.muted};">
          <strong>© Helpra Design</strong><br>${automated.ru}<br><span lang="en">${automated.en}</span>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  return { text, html };
}
