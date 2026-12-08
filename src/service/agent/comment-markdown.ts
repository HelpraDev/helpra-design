import { z } from 'zod';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { artboardLink } from '../../shared/artboard-links.js';

const pointSchema = z.object({ x: z.number(), y: z.number() });
const hintedPointSchema = z.object({ relativePoint: pointSchema });
export function inlineCode(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, ' ');
  const runs = singleLine.match(/`+/g);
  if (!runs) return `\`${singleLine}\``;
  const delimiter = '`'.repeat(1 + Math.max(...runs.map(run => run.length)));
  return `${delimiter} ${singleLine} ${delimiter}`;
}

export function formatCommentMarkdown({ project, artboard, comment, deepLink, canvasTask, commentPool }: AgentCommentDispatchPayload, evidence: string[]): string {
  if (commentPool) return [comment.text, ...(evidence.length ? ['', `Files: ${evidence.join(' · ')}`] : [])].join('\n');
  if (canvasTask) {
    const screens = canvasTask.screens.map(screen => `- ${inlineCode(screen.name)} · ${inlineCode(screen.artboardId)} · <${artboardLink(deepLink, {
      workingCopyId: project.workingCopyId, ...screen,
    })}>`);
    const instruction = comment.text.split(/\r\n?|\n/).map(line => `> ${line}`);
    return ['**Helpra Design · Canvas task**', ...instruction, '', ...screens,
      ...(evidence.length ? ['', `Files: ${evidence.join(' · ')}`] : [])].join('\n');
  }
  const { width, height } = artboard.viewport;
  const name = project.name.replace(/[\r\n]+/g, ' ').replace(/[\\*_]/g, '\\$&');
  const { anchor } = comment;
  const hint = hintedPointSchema.safeParse(anchor.hints);
  const point = hint.data?.relativePoint ?? pointSchema.safeParse(anchor).data ?? pointSchema.safeParse(anchor.rect).data;
  const context = [project.workingCopyId, artboard.artboardId, comment.threadId];
  if (point) context.push(`(${Math.round(point.x)}, ${Math.round(point.y)})`);
  const lines = [
    `**${name}** · ${inlineCode(artboard.name)} (${width}×${height}, ${artboard.theme})${artboard.isEmptySketch ? ' · empty sketch' : ''}`,
    ...comment.text.split(/\r\n?|\n/).map(line => `> ${line}`),
    context.map(inlineCode).join(' · '),
    deepLink,
  ];
  if (evidence.length) lines.push(`Files: ${evidence.join(' · ')}`);
  return lines.join('\n');
}
