import type { MailDelivery, MailPurpose } from '../../src/service/external/account-protocol.js';
import type { MailSender } from '../../src/service/external/mail-outbox.js';

export function externalMailFixture(deliver: (message: MailDelivery) => 'sent' | 'retry' | 'failed' = () => 'sent') {
  const messages: MailDelivery[] = [];
  const sender: MailSender = {
    transportVersion: 1,
    async send(message) {
      messages.push(message);
      return deliver(message);
    },
  };
  return {
    sender,
    received: (purpose: MailPurpose, recipient: string) => messages.findLast(message => message.purpose === purpose && message.recipient === recipient),
  };
}
