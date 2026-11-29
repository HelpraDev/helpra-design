import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import { dispatchIdSchema } from '../../contracts/agent-targets.js';
import type { ActiveAgentTarget } from '../../contracts/agent-targets.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { DesignError } from '../../contracts/common.js';
import { atomicProjectWrite, resolveProjectPath } from '../../project/paths.js';

export async function resolveOrcaCli(platform = process.platform, env = process.env): Promise<string | undefined> {
  const command = env.ORCA_CLI_COMMAND || (platform === 'win32' ? 'orca.exe' : platform === 'darwin' ? 'orca' : 'orca-ide');
  const candidates = path.isAbsolute(command) ? [command] : !/[\\/]/.test(command)
    ? (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).map(directory => path.resolve(directory, command)) : [];
  if (platform === 'linux' && !env.ORCA_CLI_COMMAND) {
    const home = env.HOME ?? (env === process.env ? homedir() : '');
    if (path.isAbsolute(home)) candidates.push(path.join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'));
  }
  for (const candidate of candidates) {
    try {
      const executable = await realpath(candidate);
      if (platform === 'linux' && (/^\/(?:usr\/)?bin\/orca$/.test(executable) || candidate === '/usr/bin/orca')) continue;
      if (platform === 'win32' && !executable.toLowerCase().endsWith('.exe')) return undefined;
      await access(executable, constants.X_OK);
      // Keep the invocation path. Some installations provide a multicall symlink.
      return candidate;
    } catch { /* Continue only through candidates for the same executable name. */ }
  }
  return undefined;
}

const callerSessionVariables = new Set([
  'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_BOT_TOOLS_TOKEN',
  'ORCA_STRUCTURED_SESSION', 'ORCA_SESSION_ID', 'ORCA_DISPATCH_ID', 'ORCA_TASK_ID',
  'ORCA_CONSUMER_ID', 'ORCA_CONVERSATION_ID', 'ORCA_BOT_ID', 'ORCA_BOT_NAME',
]);

export type OrcaCommand = (args: string[]) => Promise<unknown>;
export function orcaCommand(executable: string): OrcaCommand {
  return async args => {
    // Delivery identifies itself as Helpra Design even when launched from an Orca agent session.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !callerSessionVariables.has(process.platform === 'win32' ? key.toUpperCase() : key)));
    const { stdout } = await promisify(execFile)(executable, args, {
      env, timeout: 3000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string') {
        const failed = z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) });
        const reply = failed.safeParse(JSON.parse(error.stdout || 'null'));
        if (reply.success && !/timeout|unavailable|retry|unknown/.test(reply.data.error.code)) {
          throw new DesignError('service_unavailable', 'Orca declined the comment delivery');
        }
      }
      throw error;
    });
    const envelope = z.object({ ok: z.literal(true), result: z.unknown() }).parse(JSON.parse(stdout));
    return envelope.result;
  };
}

const tabSchema = z.object({
  worktreeId: z.string(), url: z.string(), active: z.boolean(),
  browserPageId: z.string().nullish(),
});
const desktopSchema = z.object({
  worktrees: z.array(z.object({
    worktreeId: z.string(), isActive: z.boolean(), isArchived: z.boolean().optional(),
    displayName: z.string().optional(),
    agents: z.array(z.object({
      address: z.string().nullish(), orcaSessionId: z.string().nullish(), paneKey: z.string().nullish(),
      conversationName: z.string().nullish(),
      displayName: z.string().nullish(), agentType: z.string().nullish(), parentPaneKey: z.string().nullish(),
    })).default([]),
  })),
});
const terminalSchema = z.object({
  visualLayouts: z.array(z.object({ worktreeId: z.string(), root: z.unknown() })).default([]),
  terminals: z.array(z.object({
    worktreeId: z.string(), tabId: z.string(), leafId: z.string(), handle: z.string(),
    connected: z.boolean(), writable: z.boolean(), orphaned: z.boolean().optional(),
  })),
});
const sessionRef = /^orca_session_id:[a-zA-Z0-9_-]+$/;
const bareSessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function sessionTarget(address: string | null | undefined, id: string | null | undefined): string | undefined {
  return [address, id].flatMap(value => {
    if (!value) return [];
    if (sessionRef.test(value)) return [value];
    return bareSessionId.test(value) ? ['orca_session_id:' + value] : [];
  })[0];
}
const terminalRef = /^term_[A-Za-z0-9_-]+$/;
const electron = /\bElectron\/[\d.]+\b/i;

function matchesUrl(value: string, origin: string): boolean {
  try {
    const parsed = new URL(value);
    const expected = new URL(origin);
    const local = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);
    return parsed.pathname === '/' && (parsed.origin === expected.origin || parsed.protocol === expected.protocol
      && parsed.port === expected.port && local(parsed.hostname) && local(expected.hostname));
  } catch { return false; }
}

function activePanes(raw: unknown): string[] {
  const groups = z.object({
    activeTabId: z.string(),
    tabs: z.array(z.object({ tabId: z.string(), activeLeafId: z.string().nullish() })),
  }).safeParse(raw);
  if (groups.success) {
    const tab = groups.data.tabs.find(item => item.tabId === groups.data.activeTabId);
    return tab?.activeLeafId ? [`${tab.tabId}:${tab.activeLeafId}`] : [];
  }
  const branch = z.object({ first: z.unknown(), second: z.unknown(), children: z.array(z.unknown()).optional() }).safeParse(raw);
  if (!branch.success || !raw) return [];
  return (branch.data.children ?? [branch.data.first, branch.data.second]).filter(Boolean).flatMap(activePanes);
}

export async function discoverOrca(run: OrcaCommand, origin: string, userAgent: string): Promise<ActiveAgentTarget[]> {
  if (!electron.test(userAgent)) return [];
  const [currentRaw, tabsRaw, desktopRaw] = await Promise.all([
    run(['tab', 'current', '--json']).catch(() => undefined),
    run(['tab', 'list', '--worktree', 'all', '--json']),
    run(['worktree', 'ps', '--json']),
  ]);
  const wrapped = z.object({ tab: z.unknown() }).safeParse(currentRaw);
  const current = tabSchema.safeParse(wrapped.success ? wrapped.data.tab ?? currentRaw : currentRaw);
  const tabs = z.object({ tabs: z.array(tabSchema) }).parse(tabsRaw).tabs;
  const candidates = desktopSchema.parse(desktopRaw).worktrees.filter(worktree =>
    worktree.isActive && !worktree.isArchived && tabs.some(tab =>
      tab.worktreeId === worktree.worktreeId && tab.active && matchesUrl(tab.url, origin)
      && (!current.success || !current.data.active || current.data.worktreeId !== tab.worktreeId
        || !current.data.browserPageId || current.data.browserPageId === tab.browserPageId)));
  if (candidates.length === 0) return [];
  const { terminals, visualLayouts } = terminalSchema.parse(await run(['terminal', 'list', '--include-visual-layouts', '--json']));
  const targets: ActiveAgentTarget[] = [];
  for (const worktree of candidates) {
    const active = activePanes(visualLayouts.find(layout => layout.worktreeId === worktree.worktreeId)?.root);
    const candidates: ActiveAgentTarget[] = [];
    for (const agent of worktree.agents) {
      if (agent.parentPaneKey) continue;
      const focused = Boolean(agent.paneKey && active.includes(agent.paneKey));
      const terminal = focused && terminals.find(item => item.worktreeId === worktree.worktreeId && item.connected && item.writable
        && !item.orphaned && agent.paneKey === `${item.tabId}:${item.leafId}` && terminalRef.test(item.handle));
      let targetRef = terminal ? terminal.handle : undefined;
      const session = sessionTarget(agent.address, agent.orcaSessionId);
      if (!targetRef && (focused || !active.length) && agent.paneKey && session) {
        const places = z.object({ places: z.array(z.object({
          worktreeId: z.string(), kind: z.string(), paneKey: z.string().nullish(), state: z.string().optional(),
        })) })
          .safeParse(await run(['agent', 'show', session, '--json']).catch(() => null));
        if (places.success && places.data.places.some(place => place.kind === 'chat'
          && place.worktreeId === worktree.worktreeId && place.paneKey === agent.paneKey
          && place.state !== 'sleeping')) targetRef = session;
      }
      if (!targetRef) continue;
      candidates.push({
        ideId: 'orca', ideLabel: 'Orca', hasOpenAgent: true, isSelectedForSession: false,
        currentAgent: {
          targetRef, agentName: (agent.displayName || agent.conversationName || agent.agentType || 'Orca').slice(0, 120),
          ...(worktree.displayName ? { workspaceLabel: worktree.displayName.slice(0, 120) } : {}),
        },
      });
    }
    if (candidates.length === 1 && candidates[0]) targets.push(candidates[0]);
  }
  // A browser request cannot disambiguate two worktrees both claiming the active tab.
  return targets.length === 1 ? targets : [];
}

const pointSchema = z.object({ x: z.number(), y: z.number() });
const hintedPointSchema = z.object({ relativePoint: pointSchema });
const imageExtensions = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
const orcaImageCache = 'orca-comment-images';
const orcaImageTtlMs = 24 * 60 * 60 * 1000;

function inlineCode(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, ' ');
  const runs = singleLine.match(/`+/g);
  if (!runs) return `\`${singleLine}\``;
  const delimiter = '`'.repeat(1 + Math.max(...runs.map(run => run.length)));
  return `${delimiter} ${singleLine} ${delimiter}`;
}

export async function removeExpiredOrcaImages(directory: string): Promise<void> {
  try {
    const cache = await resolveProjectPath(directory, orcaImageCache, { internal: true });
    const entries = await readdir(cache, { withFileTypes: true });
    const cutoff = Date.now() - orcaImageTtlMs;
    for (const entry of entries) {
      const dispatchId = entry.name.replace(/-[a-zA-Z0-9]{6}$/, '');
      if (!entry.isDirectory() || !dispatchIdSchema.safeParse(dispatchId).success) continue;
      try {
        const copy = path.join(cache, entry.name);
        const metadata = await lstat(copy);
        if (metadata.isDirectory() && metadata.mtimeMs < cutoff) {
          await rm(copy, { recursive: true, force: true });
        }
      } catch { /* Sweep other copies if this one disappeared or cannot be removed. */ }
    }
  } catch { /* An unavailable image cache must not interrupt startup or delivery. */ }
}

async function orcaEvidence(comment: AgentCommentDispatchPayload['comment'], directory: string | undefined): Promise<string[]> {
  async function fileReference(name: string, base64: string | undefined, resourceUri?: string) {
    if (!directory || !base64) return resourceUri && `${inlineCode(name)} ${inlineCode(resourceUri)}`;
    await atomicProjectWrite(directory, name, Buffer.from(base64, 'base64'), true);
    return inlineCode(path.join(directory, name));
  }

  const references: string[] = [];
  const screenshot = await fileReference('C02-screenshot.png', comment.screenshotPngBase64, comment.screenshotResourceUri);
  if (screenshot) references.push(screenshot);
  for (const [index, attachment] of (comment.attachments ?? []).entries()) {
    const stem = attachment.fileName.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_. -]/gu, '_').trim().slice(0, 52);
    const name = `${index + 1}-${stem || 'attachment'}${imageExtensions[attachment.mimeType]}`;
    const reference = await fileReference(name, attachment.dataBase64, attachment.resourceUri);
    if (reference) references.push(reference);
  }
  return references;
}

function orcaCommentBody({ project, artboard, comment, deepLink }: AgentCommentDispatchPayload, evidence: string[]): string {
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

export async function sendToOrca(run: OrcaCommand, directory: string, target: string, payload: AgentCommentDispatchPayload): Promise<string | undefined> {
  if (!sessionRef.test(target) && !terminalRef.test(target)) throw new DesignError('invalid_input', 'Invalid Orca recipient');
  const temporaryRoot = path.join(directory, 'tmp');
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(path.join(temporaryRoot, 'comment-'));
  const filename = path.join(temp, 'comment.md');
  let imageDirectory: string | undefined;
  let sending = false;
  try {
    await removeExpiredOrcaImages(directory);
    if (payload.comment.screenshotPngBase64 || payload.comment.attachments?.some(item => item.dataBase64)) {
      const dispatchId = dispatchIdSchema.parse(payload.dispatchId);
      const cache = await resolveProjectPath(directory, orcaImageCache, { internal: true });
      await mkdir(cache, { mode: 0o700, recursive: true });
      imageDirectory = await mkdtemp(path.join(cache, dispatchId + '-'));
    }
    const evidence = await orcaEvidence(payload.comment, imageDirectory);
    await writeFile(filename, orcaCommentBody(payload, evidence), { flag: 'wx', mode: 0o600 });
    sending = true;
    const result = await run(['orchestration', 'send', '--from', 'helpra-design', '--to', target, '--type', 'handoff', '--subject', 'Helpra Design comment', '--thread-id', payload.dispatchId, '--body-file', filename, '--json']);
    const receipt = z.object({ messageId: z.string().optional(), id: z.string().optional(), message: z.object({ id: z.string() }).optional() }).parse(result);
    return receipt.messageId ?? receipt.message?.id ?? receipt.id;
  } catch (error) {
    if (imageDirectory && (!sending || error instanceof DesignError)) {
      await rm(imageDirectory, { recursive: true, force: true });
    }
    throw error;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
