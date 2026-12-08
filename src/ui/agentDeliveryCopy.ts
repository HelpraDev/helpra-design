import type { AgentDeliveryErrorCode, AgentProviderId, AgentTarget, ProviderDiscovery } from '../contracts/agent-providers.js';

export const agentDeliveryCopy = {
  en: {
    connectionPicker: 'Choose IDE and agent', connectionAgent: 'Agents', noAgents: 'No agents available',
    current: 'Current', currentUnavailable: 'No active agent found',
    send: 'Send to agent', choose: 'Choose thread', ide: 'Select IDE', channel: 'Select delivery channel',
    unavailable: 'Agent target unavailable', connectionUnavailable: 'Could not verify the agent connection.',
    selectError: 'Could not select this target. Refresh and try again.',
    provider: 'Integration', search: 'Find a thread', clearSearch: 'Clear search', refresh: 'Refresh targets', threadId: 'T3 Code thread ID',
    orcaDiscoveryIncomplete: 'Some Orca chats could not be verified.',
    statusDetails: 'Status details', backToList: 'Back to list',
    setup: 'T3 CLI setup',
    link: 'Link project', project: 'Project', local: 'This computer', remote: 'Remote', unsure: 'Host unverified',
    empty: 'No threads match your search.', changeBinding: 'Link using a thread ID',
    idle: 'No IDEs detected', notConnected: 'Not connected', noActive: 'No active IDEs detected', activeIde: 'Active IDE', home: 'Active IDE for this session',
    preparing: 'Preparing delivery…', sending: 'Sending…', delivered: 'Sent', accepted: 'Accepted',
    queued: 'Queued', unknown: 'Delivery could not be confirmed', failed: 'Delivery failed',
    couldNotRequest: 'Could not request delivery', retry: 'Retry', checkThread: 'Check the selected thread in T3 Code.',
    confirmRetry: 'Send again', checkBeforeRetry: 'Check the selected chat first. Sending again may create a duplicate.',
    resource: 'Image available through Helpra MCP', missingImage: 'Some images are unavailable.',
    noCapture: 'Screenshot not captured', discussion: 'Open discussion',
    approvalPending: 'Note saved. Delivery could not be prepared.', approvalPreparing: 'Preparing discussion…',
    approvalSave: 'Confirm saved note', rebind: 'Link a T3 Code thread',
    states: { ready: 'Ready', busy: 'Busy · queues follow-up', 'waiting-input': 'Waiting for input', unavailable: 'Unavailable', unknown: 'State unknown' },
    discovery: {
      not_installed: 'T3 Code CLI not found', unsupported_cli: 'T3 Code CLI is unsupported',
      runtime_unavailable: 'T3 Code is unavailable', project_unbound: 'Link this project to a T3 Code thread',
      no_threads: 'No eligible threads', discovery_failed: 'Could not read T3 Code threads', ready: '',
    },
  },
  ru: {
    connectionPicker: 'Выбор IDE и агента', connectionAgent: 'Агенты', noAgents: 'Нет доступных агентов',
    current: 'Текущий', currentUnavailable: 'Активный агент не найден',
    send: 'Отправить агенту', choose: 'Выбрать тред', ide: 'Выбрать IDE', channel: 'Выбрать канал доставки',
    unavailable: 'Адресат недоступен', connectionUnavailable: 'Не удалось проверить связь с агентом.',
    selectError: 'Не удалось выбрать адресата. Обновите список и попробуйте ещё раз.',
    provider: 'Интеграция', search: 'Найти тред', clearSearch: 'Очистить поиск', refresh: 'Обновить список', threadId: 'ID треда T3 Code',
    orcaDiscoveryIncomplete: 'Не удалось проверить все чаты Orca.',
    statusDetails: 'Подробности статуса', backToList: 'Назад к списку',
    setup: 'Настройка T3 CLI',
    link: 'Связать проект', project: 'Проект', local: 'Этот компьютер', remote: 'Удалённое окружение', unsure: 'Хост не подтверждён',
    empty: 'По запросу ничего не найдено.', changeBinding: 'Связать по ID треда',
    idle: 'IDE не обнаружены', notConnected: 'Нет подключения', noActive: 'Активные IDE не найдены', activeIde: 'Активная IDE', home: 'Активная IDE в этой сессии',
    preparing: 'Подготовка отправки…', sending: 'Отправляется…', delivered: 'Отправлено', accepted: 'Принято',
    queued: 'В очереди', unknown: 'Нет подтверждения доставки', failed: 'Не доставлено',
    couldNotRequest: 'Не удалось запросить отправку', retry: 'Повторить', checkThread: 'Проверьте выбранный тред в T3 Code.',
    confirmRetry: 'Отправить снова', checkBeforeRetry: 'Сначала проверьте выбранный чат. Повторная отправка может создать дубликат.',
    resource: 'Изображение доступно через Helpra MCP', missingImage: 'Некоторые изображения недоступны.',
    noCapture: 'Снимок не сделан', discussion: 'Открыть обсуждение',
    approvalPending: 'Заметка сохранена. Не удалось подготовить отправку.', approvalPreparing: 'Подготовка обсуждения…',
    approvalSave: 'Подтвердить сохранение заметки', rebind: 'Связать тред T3 Code',
    states: { ready: 'Готов', busy: 'Занят · сообщение в очередь', 'waiting-input': 'Ожидает ответа', unavailable: 'Недоступен', unknown: 'Состояние неизвестно' },
    discovery: {
      not_installed: 'T3 Code CLI не найден', unsupported_cli: 'Версия T3 Code CLI не поддерживается',
      runtime_unavailable: 'T3 Code недоступен', project_unbound: 'Свяжите проект с тредом T3 Code',
      no_threads: 'Нет доступных тредов', discovery_failed: 'Не удалось загрузить треды T3 Code', ready: '',
    },
  },
} satisfies Record<'en' | 'ru', { states: Record<AgentTarget['state'], string>; discovery: Record<ProviderDiscovery['state'], string>; [key: string]: unknown }>;

const providerNames: Record<AgentProviderId, string> = {
  orca: 'Orca', t3code: 'T3 Code', webhook: 'Webhook', host: 'Desktop',
  opencode: 'OpenCode', 'vscode-cline': 'Cline', openclaw: 'OpenClaw',
};
export function providerLabel(provider: AgentProviderId, instance?: string): string {
  return provider === 'host' && instance === 'orca-host' ? providerNames.orca : providerNames[provider];
}

export function deliveryErrorLabel(code: AgentDeliveryErrorCode | undefined, language: 'en' | 'ru') {
  const copy = agentDeliveryCopy[language];
  if (code === 'cli_not_found') return copy.discovery.not_installed;
  if (code === 'cli_unsupported') return copy.discovery.unsupported_cli;
  if (code === 'runtime_unavailable') return copy.discovery.runtime_unavailable;
  if (code === 'project_unbound') return copy.discovery.project_unbound;
  if (code === 'agent_unavailable') return copy.connectionUnavailable;
  if (code === 'target_changed' || code === 'target_unavailable') return copy.unavailable;
  if (code === 'message_too_large') return language === 'en' ? 'The message exceeds the T3 Code limit.' : 'Сообщение превышает лимит T3 Code.';
  return undefined;
}
