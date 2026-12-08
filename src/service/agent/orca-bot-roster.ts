import type { z } from 'zod';
import { botChatsSchema } from './orca-recipient.js';
import type { OrcaCommand } from './orca.js';

export type BotChat = z.infer<typeof botChatsSchema>['chats'][number];
export type BotRosters = Map<string, Map<string, BotChat>>;
const maxConcurrentBotReads = 6;

export async function readBotChats(run: OrcaCommand, bot: string, includeClosed = false): Promise<Map<string, BotChat>> {
  const result = botChatsSchema.parse(await run(['bot', 'chats', '--bot', bot, ...(includeClosed ? ['--all'] : []), '--json']));
  if (result.bot !== bot || result.truncated) throw new Error('Unverified Orca bot roster');
  const chats = new Map(result.chats.map(chat => [chat.id, chat]));
  if (chats.size !== result.chats.length) throw new Error('Duplicate Orca bot chat');
  return chats;
}

export async function readBotRosters(run: OrcaCommand, names: Iterable<string>, signal: AbortSignal): Promise<BotRosters> {
  const bots = [...names];
  const rosters: BotRosters = new Map();
  const pending = bots.values();
  const readNext = async () => {
    for (const bot of pending) {
      if (signal.aborted) return;
      const chats = await readBotChats(run, bot).catch(() => undefined);
      if (chats) rosters.set(bot, chats);
    }
  };
  await Promise.all(bots.slice(0, maxConcurrentBotReads).map(readNext));
  return rosters;
}
