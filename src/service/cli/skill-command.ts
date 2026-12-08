import { constants } from 'node:fs';
import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { DesignError } from '../../contracts/common.js';
import { entryStat } from '../../project/paths.js';
import { agentNames, runAgentSkills, skillOperationFailed, type SkillAgent } from './agent-skills.js';

const names = agentNames.join(',');
const command = 'helpra-design skills install';
const choiceFile = 'agent-skill-choice';
type SkillResults = Awaited<ReturnType<typeof runAgentSkills>>;

function usage(): DesignError {
  return new DesignError('invalid_input', `Use ${command} [--agents ${names}] [--uninstall | --status].`);
}

function parseSkillOptions(args: string[]) {
  if (args[0] !== 'install') throw usage();
  try {
    return parseArgs({
      args: args.slice(1),
      options: { agents: { type: 'string', multiple: true }, uninstall: { type: 'boolean' }, status: { type: 'boolean' } },
    }).values;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      throw new DesignError('invalid_input', `Invalid option value. Use --agents with a list of names from ${names}. The --status and --uninstall flags take no value.`);
    }
    throw usage();
  }
}

function parseAgentNames(selection: string[]): SkillAgent[] {
  const agents = new Set<SkillAgent>();
  for (const name of selection.flatMap(list => list.split(','))) {
    const agent = agentNames.find(candidate => candidate === name.trim());
    if (!agent) throw new DesignError('invalid_input', `Unknown agent ${JSON.stringify(name.trim())}. Supported agents are ${names}.`);
    agents.add(agent);
  }
  return [...agents];
}

function formatResults(results: SkillResults): string {
  return results.map(({ agent, detected, status, detail }) =>
    `${agent}: ${detected ? 'detected' : 'not detected'}, ${status}${detail ? ` (${detail})` : ''}\n`).join('');
}

function formatWarnings(results: SkillResults): string {
  return results.flatMap(({ agent, retainedPaths }) => (retainedPaths ?? []).map(
    retained => `Warning: ${agent} skill cleanup or recovery needs attention at ${JSON.stringify(retained)}\n`,
  )).join('');
}

export async function runSkillsCommand(args: string[]): Promise<void> {
  const options = parseSkillOptions(args);
  if (options.status && options.uninstall) throw usage();
  const action = options.status ? 'status' : options.uninstall ? 'uninstall' : 'install';
  const results = await runAgentSkills(action, options.agents && parseAgentNames(options.agents));
  process.stdout.write(results.length ? formatResults(results) :
    `No supported agent environments detected. Use ${command} --agents with ${names}.\n`);
  const warnings = formatWarnings(results);
  if (warnings) process.stderr.write(warnings);
  if (action !== 'status' && results.some(skillOperationFailed)) process.exitCode = 1;
}

async function askToInstall(
  agents: readonly SkillAgent[], input: typeof process.stdin, output: typeof process.stderr,
): Promise<boolean | undefined> {
  if (input.readableEnded || input.destroyed) return undefined;
  const reader = createInterface({ input, output, terminal: true, historySize: 0 });
  const interrupted = new AbortController();
  reader.once('close', () => interrupted.abort());
  reader.on('SIGINT', () => interrupted.abort());
  const prompt = `Install the Helpra Design skill for detected AI agents (${agents.join(', ')})? [Y/n] `;
  try {
    while (!interrupted.signal.aborted) {
      const answer = (await reader.question(prompt, { signal: interrupted.signal })).trim().toLowerCase();
      if (answer === '' || answer === 'y' || answer === 'yes') return true;
      if (answer === 'n' || answer === 'no') return false;
      output.write('Please answer yes or no.\n');
    }
  } catch (error) {
    if (!interrupted.signal.aborted) throw error;
  } finally { reader.close(); }
  return undefined;
}

export async function offerAgentSkills(state: string, options: { disabled: boolean; explicit?: boolean }): Promise<void> {
  const input = process.stdin;
  const output = process.stderr;
  if (options.disabled || process.env.CI !== undefined || !input.isTTY || !process.stdout.isTTY || !output.isTTY) return;
  try {
    const filename = path.join(state, choiceFile);
    if (!options.explicit && await entryStat(filename)) return;
    await access(state, constants.W_OK);
    const statuses = await runAgentSkills('status');
    const agents = statuses
      .filter(result => result.detected && ['not installed', 'outdated', 'partial installation'].includes(result.status))
      .map(result => result.agent);
    if (agents.length === 0) return;
    const accepted = await askToInstall(agents, input, output);
    if (accepted === undefined) return;
    await writeFile(filename, accepted ? 'accepted\n' : 'declined\n', { flag: 'wx', mode: 0o600 }).catch(error => {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    });
    if (accepted) {
      const results = await runAgentSkills('install', agents);
      output.write(formatResults(results) + formatWarnings(results));
      if (results.some(skillOperationFailed)) output.write(`Resolve the reported issue and run ${command} to retry.\n`);
    }
  } catch {
    output.write(`Helpra Design could not offer skill installation. Run ${command} to try again.\n`);
  }
}
