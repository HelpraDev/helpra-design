import type { Language } from './workbenchI18n.js';

export const commentPoolCopy = {
  ru: {
    add: 'В пул', addExisting: '+ В пул', save: 'Сохранить', sendNow: 'Отправить сразу',
    remove: 'Убрать из пула', queued: 'В пуле', show: 'Показать пул',
    sent: 'Отправлено', saved: 'Сохранён', addToPool: 'Добавить в пул', queuedAtAgent: 'В очереди агента', noAgent: 'Без агента',
    clear: 'Очистить пул', empty: 'Пул пуст',
    send: (count: number) => 'Отправить пул агенту (' + count + ')',
    failed: 'Не удалось отправить пул. Комментарии сохранены в пуле.',
    unconfirmed: 'Отправка пула пока не подтверждена. Комментарии сохранены в пуле.',
    reconciled: 'Доставка предыдущего пакета подтверждена.',
    unknown: 'Не удалось подтвердить доставку. Эти комментарии убраны из пула и остались в обсуждениях.',
    immediateFailed: 'Комментарий сохранён. Не удалось подтвердить отправку агенту.',
    addFailed: 'Комментарий сохранён. Не удалось добавить его в пул. Повторите попытку из обсуждения.',
    full: 'В пуле достигнут предел комментариев.',
  },
  en: {
    add: 'Add to pool', addExisting: '+ Add to pool', save: 'Save', sendNow: 'Send now',
    remove: 'Remove from pool', queued: 'Queued', show: 'Show pool',
    sent: 'Sent', saved: 'Saved', addToPool: 'Add to pool', queuedAtAgent: 'Queued for agent', noAgent: 'No agent',
    clear: 'Clear pool', empty: 'The pool is empty',
    send: (count: number) => 'Send queued comments (' + count + ')',
    failed: 'Could not send the pool. The comments are still queued.',
    unconfirmed: 'Delivery is still unconfirmed. The comments are still queued.',
    reconciled: 'Delivery of the previous batch is confirmed.',
    unknown: 'Delivery could not be confirmed. These comments were removed from the pool and remain in Discussions.',
    immediateFailed: 'The comment was saved. Delivery to the agent could not be confirmed.',
    addFailed: 'The comment was saved. Try adding it to the pool again from the discussion.',
    full: 'The comment pool is full.',
  },
};

export const commentDeliveryModes = {
  ru: {
    send: 'Отправить', queue: 'В очередь', pool: commentPoolCopy.ru.add, save: commentPoolCopy.ru.save, options: 'Способ отправки',
    queueUnavailable: 'Очередь доступна для занятого треда T3 Code.',
  },
  en: {
    send: 'Send', queue: 'Queue', pool: commentPoolCopy.en.add, save: commentPoolCopy.en.save, options: 'Delivery options',
    queueUnavailable: 'Queueing is available for a busy T3 Code thread.',
  },
};

export function sentCommentCount(language: Language, count: number): string {
  const form = new Intl.PluralRules(language).select(count);
  if (language === 'en') return 'Sent ' + count + (form === 'one' ? ' comment' : ' comments');
  return 'Отправлено ' + count + (form === 'one' ? ' комментарий' : form === 'few' ? ' комментария' : ' комментариев');
}
