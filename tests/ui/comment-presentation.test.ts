import { describe, expect, test } from 'vitest';
import { threadCoreSchema } from '../../src/contracts/review.js';
import { commentAttribution } from '../../src/contracts/comment-author.js';
import { closedDiscussionCount, commentAuthor, commentAuthorInitial, commentBoardLabel } from '../../src/ui/commentPresentation.js';

test.each([
  ['H01 · Начальная страница · Гибрид', 'H01 · Гибрид'],
  ['C02 · Pencil notes · Graphite', 'C02 · Графит'],
  ['Landing desktop', 'Landing desktop'],
  ['Dashboard · Sales · Graphite', 'Dashboard · Sales · Graphite'],
])('formats the thread label for %s', (name, label) => {
  expect(commentBoardLabel(name)).toBe(label);
});

test.each([' You ', 'you', 'Вы', 'вЫ', 'Ｙｏｕ', ' y\u200bou ', 'В\u00a0ы', 'Y\u2800ou', '\u2800Вы\u2800',
  'Y\u3164o\uFFA0u', 'В\u115F\u1160ы', 'Y\u180Eou', '\u2800\u3164\u180E'])('guards the agent byline from reserved spelling %s', authorName => {
  const agent = commentAttribution({ authorName, author: 'human', role: 'human' }, 'agent');
  expect(agent).toEqual({ author: 'agent' });
  expect(commentAuthor({ ...agent, authorName, isOwn: true, id: 'reply', body: '', createdAt: '2026-12-01T00:00:00.000Z' })).toBe('Агент');
});

test('ignores submitted identity for a human and preserves normalized display names for an agent', () => {
  const fields = { author: 'agent', authorType: 'agent', role: 'agent', authorName: '  👩‍💻 Helpra\t Works  ' } as const;
  expect(commentAttribution(fields, 'human')).toEqual({ author: 'human' });
  expect(commentAttribution(fields, 'agent')).toEqual({ author: 'agent', authorName: '👩‍💻 Helpra Works' });
  expect(commentAuthorInitial({ ...commentAttribution(fields, 'agent'), id: 'reply', body: '', createdAt: '2026-12-01T00:00:00.000Z' })).toBe('👩‍💻');
});

describe('closed discussion count', () => {
  test.each([
    [1, 'Закрыто 1 обсуждение'],
    [2, 'Закрыто 2 обсуждения'],
    [5, 'Закрыто 5 обсуждений'],
    [11, 'Закрыто 11 обсуждений'],
    [21, 'Закрыто 21 обсуждение'],
  ])('formats %i in Russian', (count, label) => {
    expect(closedDiscussionCount(count)).toBe(label);
  });
});

test('names agents and localizes fallbacks and ownership independently of edit permissions', () => {
  const message = { id: 'message', body: 'Reply', createdAt: '2026-12-01T00:00:00.000Z' };
  const legacy = threadCoreSchema.shape.messages.parse([
    { ...message, author: 'human', authorType: 'agent', agentName: 'Helpra Works Designer' },
    { ...message, role: 'agent' },
    { ...message, author: 'agent', authorName: 'You' },
    { ...message, author: 'human', isOwn: false, editable: true },
    { ...message, author: 'human', isOwn: true },
  ]);
  expect(legacy.map(commentAuthor)).toEqual(['Helpra Works Designer', 'Агент', 'Агент', 'Пользователь', 'Вы']);
});
