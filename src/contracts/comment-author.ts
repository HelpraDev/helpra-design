import { z } from 'zod';

const authorName = z.string().trim().min(1).max(200);
const authorRole = z.enum(['human', 'agent']);
const emojiFormatting = new Set(['\u200d', '\ufe0e', '\ufe0f']);

export const commentAuthorInput = {
  authorName: authorName.optional().describe('Display name of the agent writing this comment.'),
  agentName: authorName.optional().describe('Alias for authorName.'),
  author: authorName.optional().describe('Legacy alias for an agent display name. Role values are accepted for compatibility.'),
  authorType: authorRole.optional().describe('Legacy author role hint. The authenticated actor determines the stored role.'),
  role: authorRole.optional().describe('Alias for authorType.'),
};

type AuthorInput = z.infer<z.ZodObject<typeof commentAuthorInput>>;

export function normalizedAgentName(value?: string): string | undefined {
  const name = value?.normalize('NFKC')
    .replace(/[\p{White_Space}\p{Z}]+/gu, ' ')
    // Keep emoji joiners and presentation selectors for display only.
    .replace(/[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}\u2800]/gu,
      character => emojiFormatting.has(character) ? character : '')
    .replace(/ +/g, ' ')
    .trim();
  const label = name?.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Z}\u2800]/gu, '');
  if (!label || /^(вы|you)$/iu.test(label)) return;
  return authorName.safeParse(name).data;
}

function suppliedName(input: AuthorInput) {
  const explicitName = input.author === 'agent' || input.author === 'human' ? undefined : input.author;
  return input.authorName ?? input.agentName ?? explicitName;
}

export function commentAttribution(input: AuthorInput, actor: 'human' | 'agent') {
  const name = actor === 'agent' ? normalizedAgentName(suppliedName(input)) : undefined;
  return { author: actor, ...(name ? { authorName: name } : {}) };
}

export function storedCommentAttribution(input: AuthorInput) {
  const agent = input.author === 'agent' || input.authorType === 'agent' ||
    input.role === 'agent' || Boolean(suppliedName(input));
  return commentAttribution(input, agent ? 'agent' : 'human');
}

export function commentClientName(input: Record<string, unknown>, clientName?: string) {
  const name = authorName.safeParse(clientName);
  if (!name.success || input.authorName !== undefined || input.agentName !== undefined ||
    (input.author !== undefined && input.author !== 'agent' && input.author !== 'human')) return input;
  return { ...input, authorName: name.data };
}
