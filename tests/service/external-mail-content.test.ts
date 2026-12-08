import { parseFragment } from 'parse5';
import { expect, it } from 'vitest';
import { renderExternalMail } from '../../src/service/external/mail-content.js';

const recipient = 'designer@example.test';
const expiresAt = Date.UTC(2026, 11, 6, 12, 30, 42);
const deadline = '2026-12-06 12:30:42 UTC';
const inviteUrl = 'https://studio.example.test/invite#sample-invitation';
const verifyUrl = 'https://studio.example.test/verify-email#sample-confirmation';

it.each([
  { purpose: 'invitation', content: inviteUrl, ru: 'Приглашение в Helpra Design', en: 'Invitation to Helpra Design', details: [recipient, deadline] },
  { purpose: 'email_code', content: '012345', ru: 'Код подтверждения', en: 'Verification code', details: ['012345', deadline] },
  { purpose: 'email_link', content: verifyUrl, ru: 'Подтвердите новый адрес', en: 'Confirm your new email', details: [recipient, deadline] },
  { purpose: 'email_changed', content: 'email_changed', ru: 'Адрес аккаунта изменён', en: 'Account email changed', details: ['администратору', 'changed'] },
  { purpose: 'smtp_test', content: '', ru: 'SMTP подключён', en: 'SMTP connected', details: ['SMTP server'] },
] as const)('renders $purpose in plain text and as a branded HTML email', ({ purpose, content, ru, en, details }) => {
  const message = renderExternalMail(purpose === 'smtp_test' ? { purpose } : { purpose, recipient, content, expiresAt });
  expect(message.subject).toContain('Helpra Design');
  expect(message.text.split('\n').slice(0, 2)).toEqual([ru, en]);
  expect(message.text).toContain('Helpra Design');
  expect(message.text).not.toMatch(/<\/?(?:p|table|a)\b/u);
  const heading = /<h1\b[^>]*>([\s\S]*?)<\/h1>/u.exec(message.html)?.[1] ?? '';
  expect(heading).toContain(ru);
  expect(/<span lang="en"[^>]*>([^<]+)<\/span>/u.exec(heading)?.[1]).toBe(en);
  expect(message.html).toContain('Helpra Design');
  expect(message.html).toContain('role="presentation"');
  expect(message.html).not.toMatch(/<(?:script|img|link|iframe)\b|\b(?:src|srcset)\s*=/iu);
  for (const detail of details) {
    expect(message.text).toContain(detail);
    expect(message.html).toContain(detail);
  }
  const links = [...message.html.matchAll(/href="([^"]*)"/gu)].map(match => match[1]);
  if (purpose === 'invitation' || purpose === 'email_link') {
    expect(links).toEqual([content, content]);
    expect(message.text.split('\n')).toContain(content);
  } else {
    expect(links).toHaveLength(0);
  }
});

it('keeps the CTA background and text color together in the link’s inline style', () => {
  const { html } = renderExternalMail({ purpose: 'invitation', recipient, content: inviteUrl, expiresAt });
  const cta = /<td align="center"([^>]*)>\s*<a [^>]*style="([^"]+)"/u.exec(html);
  expect(cta?.[1]).not.toContain('bgcolor');
  expect(cta?.[2]).toMatch(/(?:^|;)background-color:#9d452f;/u);
  expect(cta?.[2]).toMatch(/(?:^|;)color:#ffffff;/u);
});

it.each(['invitation', 'email_link'] as const)('wraps the %s fallback link without changing the copied URL', purpose => {
  const host = `${'w'.repeat(63)}.example.test`;
  const token = 'W'.repeat(96);
  const url = `https://${host}/${token}/verify?token=${token}&source=a-b_c#O'Brien`;
  const escapedUrl = url.replace('&', '&amp;').replace("'", '&#39;');
  const { text, html } = renderExternalMail({ purpose, recipient, content: url, expiresAt });
  const fallback = /<a href="([^"]+)" dir="ltr" style="([^"]+)">([\s\S]*?)<\/a>/u.exec(html);
  const [, href, style, visible = ''] = fallback ?? [];
  expect(href).toBe(escapedUrl);
  expect(style).toContain('overflow-wrap:anywhere');
  expect(style).toContain('word-break:break-word');
  expect(visible).not.toContain('\u200b');
  expect(visible).not.toMatch(/w{21}/iu);
  for (const separator of ['/', '?', '&amp;', '=', '.', '-', '_']) {
    expect(visible).toContain(`${separator}<wbr>`);
  }
  const visibleWithoutBreaks = parseFragment(visible.replaceAll('<wbr>', ''));
  expect(visibleWithoutBreaks.childNodes).toEqual([expect.objectContaining({ nodeName: '#text', value: url })]);
  expect(text.split('\n')).toContain(url);
});

it('escapes HTML in recipient text and the action and fallback links', () => {
  const address = `A & <probe data-value="x">O'Brien</probe>`;
  const url = "http://studio.example.test/invite?a=1&b=2#O'Brien";
  const { text, html } = renderExternalMail({ purpose: 'invitation', recipient: address, content: url, expiresAt });
  expect(text).toContain(address);
  expect(text).toContain(url);
  expect(html).toContain('A &amp; &lt;probe data-value=&quot;x&quot;&gt;O&#39;Brien&lt;/probe&gt;');
  expect(html).not.toContain('<probe ');
  expect(html.match(/href="http:\/\/studio\.example\.test\/invite\?a=1&amp;b=2#O&#39;Brien"/gu)).toHaveLength(2);
});

it.each([
  'javascript:void(0)', 'data:text/html,inert', 'file:sample', '//studio.example.test/invite', '/invite',
  'https:studio.example.test/invite', 'https://user@studio.example.test/invite',
  'https://studio.example.test/invite\r\nX-Probe: value',
])('rejects unsafe links in both link-based messages (%s)', content => {
  for (const purpose of ['invitation', 'email_link'] as const) {
    expect(() => renderExternalMail({ purpose, recipient, content, expiresAt })).toThrow(expect.objectContaining({ code: 'invalid_payload' }));
  }
});

it('refuses to render a malformed verification code', () => {
  expect(() => renderExternalMail({ purpose: 'email_code', recipient, content: '<probe>', expiresAt }))
    .toThrow(expect.objectContaining({ code: 'invalid_payload' }));
});
