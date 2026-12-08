import { z } from 'zod';
import { DesignError } from '../../contracts/common.js';
import type { AgentTargetKey } from '../../contracts/agent-providers.js';

const sessionRef = /^orca_session_id:[a-zA-Z0-9_-]{1,184}$/;
const bareSessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const terminalRef = /^term_[a-zA-Z0-9_-]{1,195}$/;
export const orcaWorktreeInstanceSchema = z.string().regex(/^worktree-[a-f0-9]{64}$/);

export function isNativeOrca(key?: AgentTargetKey): boolean {
  return key?.providerId === 'host' && key.instanceId === 'orca-host';
}

export function isOrcaDelivery(key?: AgentTargetKey): boolean {
  return key?.providerId === 'orca' || isNativeOrca(key);
}

export function orcaSessionId(address: string | null | undefined, id: string | null | undefined): string | undefined {
  for (const value of [address, id]) {
    if (!value) continue;
    if (sessionRef.test(value)) return value.slice('orca_session_id:'.length);
    if (bareSessionId.test(value)) return value;
  }
  return undefined;
}

export const orcaBotName = z.string().min(1).max(120).refine(name =>
  name === name.trim() && !name.startsWith('-') && !/[:\p{Cc}\p{Cs}]/u.test(name));
const botChatId = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,183}$/).refine(id => id !== 'new');
export const botChatSchema = z.strictObject({ bot: orcaBotName, chatId: botChatId });
export type OrcaBotChat = z.infer<typeof botChatSchema>;
export type OrcaRecipient = string | OrcaBotChat;
export type OrcaIdentity = { orcaBotChat: OrcaBotChat } | { orcaStandalone: true | 'bridge' };
export type OrcaProvenance = { botChat: OrcaBotChat & { home: boolean }; standalone?: never }
  | { standalone: true; botChat?: never };

export function orcaIdentity(provenance: OrcaProvenance, standalone: true | 'bridge'): OrcaIdentity {
  if (provenance.standalone) return { orcaStandalone: standalone };
  const { bot, chatId } = provenance.botChat;
  return { orcaBotChat: { bot, chatId } };
}

export function sameOrcaIdentity(expected: OrcaIdentity, actual?: OrcaIdentity): boolean {
  if (!actual) return false;
  if ('orcaBotChat' in expected) return 'orcaBotChat' in actual && sameOrcaBotChat(expected.orcaBotChat, actual.orcaBotChat);
  return 'orcaStandalone' in actual && expected.orcaStandalone === actual.orcaStandalone;
}

export function orcaAddress(identity: OrcaIdentity, targetRef: string): OrcaRecipient {
  return 'orcaBotChat' in identity ? identity.orcaBotChat : targetRef;
}

export function sameOrcaBotChat(left: OrcaBotChat, right: OrcaBotChat | undefined): boolean {
  return left.bot === right?.bot && left.chatId === right.chatId;
}

export const botChatsSchema = z.object({
  bot: orcaBotName, truncated: z.boolean().optional(), chats: z.array(z.object({
    id: botChatId, title: z.string().nullish(), closed: z.boolean(), home: z.boolean().optional(),
  })),
});

export function orcaRecipientArgs(recipient: OrcaRecipient): string[] {
  if (typeof recipient === 'string') {
    if (sessionRef.test(recipient) || terminalRef.test(recipient)) return ['--to', recipient];
  } else {
    const chat = botChatSchema.safeParse({ bot: recipient.bot, chatId: recipient.chatId }).data;
    if (chat) return ['--to', 'bot:' + chat.bot, '--chat', chat.chatId];
  }
  throw new DesignError('invalid_input', 'Invalid Orca recipient');
}
