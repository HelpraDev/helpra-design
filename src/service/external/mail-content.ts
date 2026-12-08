import { DesignError } from '../../contracts/design-error.js';
import type { MailDelivery } from './account-protocol.js';
import { renderMailTemplate, type MailTemplate } from './mail-template.js';

type MailInput = Pick<MailDelivery, 'purpose' | 'recipient' | 'content' | 'expiresAt'> | { purpose: 'smtp_test' };
type RenderedMail = { subject: string; text: string; html: string };

function mailLink(value: string): string {
  const url = /^https?:\/\//iu.test(value) && !/[\s\p{Cc}\\]/u.test(value) ? URL.parse(value) : null;
  if (!url || url.username || url.password) throw new DesignError('invalid_payload', 'The email link is invalid.');
  return url.href;
}

function verificationCode(value: string): string {
  if (value.length !== 6 || /\D/u.test(value)) throw new DesignError('invalid_payload', 'The email verification code is invalid.');
  return value;
}

function deadline(expiresAt: number): string {
  const time = new Date(expiresAt).toISOString();
  return `Действует до / Valid until: ${time.slice(0, 19).replace('T', ' ')} UTC`;
}

function mailContent(mail: MailInput): MailTemplate {
  switch (mail.purpose) {
    case 'invitation':
      return {
        subject: 'Приглашение в Helpra Design / Helpra Design invitation',
        title: { ru: 'Приглашение в Helpra Design', en: 'Invitation to Helpra Design' },
        summary: {
          ru: 'Примите приглашение и создайте аккаунт с указанным адресом.',
          en: 'Accept the invitation and create an account with the email below.',
        },
        details: [`Адрес для регистрации / Sign-up email: ${mail.recipient}`, deadline(mail.expiresAt)],
        action: { kind: 'link', label: { ru: 'Принять приглашение', en: 'Accept invitation' }, url: mailLink(mail.content) },
      };
    case 'email_code':
      return {
        subject: 'Код Helpra Design / Helpra Design verification code',
        title: { ru: 'Код подтверждения', en: 'Verification code' },
        summary: {
          ru: 'Введите этот код в Helpra Design, чтобы продолжить смену адреса. Никому не сообщайте код.',
          en: 'Enter this code in Helpra Design to continue changing your email address. Keep it private.',
        },
        details: [deadline(mail.expiresAt)],
        action: { kind: 'code', code: verificationCode(mail.content) },
      };
    case 'email_link':
      return {
        subject: 'Подтвердите адрес Helpra Design / Confirm your Helpra Design email',
        title: { ru: 'Подтвердите новый адрес', en: 'Confirm your new email' },
        summary: {
          ru: 'Подтвердите, что хотите использовать этот адрес для входа в Helpra Design.',
          en: 'Confirm that you want to use this email address to sign in to Helpra Design.',
        },
        details: [`Новый адрес / New email: ${mail.recipient}`, deadline(mail.expiresAt)],
        action: { kind: 'link', label: { ru: 'Подтвердить адрес', en: 'Confirm email address' }, url: mailLink(mail.content) },
      };
    case 'email_changed':
      return {
        subject: 'Адрес Helpra Design изменён / Helpra Design email changed',
        title: { ru: 'Адрес аккаунта изменён', en: 'Account email changed' },
        summary: {
          ru: 'Адрес для входа в ваш аккаунт Helpra Design изменён. Если вы не меняли его, обратитесь к своему администратору.',
          en: 'Your Helpra Design sign-in email has changed. If you didn’t request this, contact your administrator.',
        },
      };
    case 'smtp_test':
      return {
        subject: 'Тестовое письмо / Helpra Design test email',
        title: { ru: 'SMTP подключён', en: 'SMTP connected' },
        summary: {
          ru: 'Helpra Design отправил тестовое письмо через настроенный SMTP-сервер.',
          en: 'Helpra Design sent this test email through the configured SMTP server.',
        },
      };
  }
}

export function renderExternalMail(mail: MailInput): RenderedMail {
  const { subject, ...template } = mailContent(mail);
  return { subject, ...renderMailTemplate(template) };
}
