import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.HELPRA_TEST_T3_STATE;
const state = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'));
const response = JSON.parse(readFileSync(new URL('./t3code-responses.json', import.meta.url), 'utf8'));
const args = process.argv.slice(2);
const [family, action, id, input] = args;
const emit = (value) => process.stdout.write(JSON.stringify(value));
const fail = (message) => { process.stderr.write(message); process.exitCode = 1; };
const thread = response.threads.find(item => item.threadId === id);
if (family === '--version') process.stdout.write(state.version ?? '0.1.13');
else if (family !== 'thread') fail('Unrecognized command');
else if (args.includes('--help')) {
  if (state.unsupported) fail('No thread commands in this release');
  else process.stdout.write(action === 'list' ? '--project --json --base-dir'
    : action === 'show' ? '--messages --json --base-dir' : 'A busy thread queues the message. --json --base-dir');
} else if (action === 'list') {
  appendFileSync(join(root, 'commands.jsonl'), JSON.stringify({ action, args, cwd: process.cwd() }) + '\n');
  const project = args.indexOf('--project');
  if (state.readFailure) fail('No running T3 Code server uses a fixture directory. Start T3 Code, then retry.');
  else if ((project === -1 && state.unbound) || (project !== -1 && args[project + 1] !== response.threads[0].projectId)) {
    fail('No T3 Code project matches the fixture.');
  } else {
    const items = state.noThreads ? [] : response.threads.filter(item => !state.omit?.includes(item.threadId));
    const threads = items.map(item => ({ ...item, futureField: true, ...state.listOverrides?.[item.threadId] }));
    emit(state.wrongListEnvelope ? { threads } : state.duplicates ? [...threads, ...threads] : threads);
  }
} else if (action === 'show' && args.includes('--json') && args[args.indexOf('--messages') + 1] === '0') {
  appendFileSync(join(root, 'commands.jsonl'), JSON.stringify({ action, args, cwd: process.cwd() }) + '\n');
  if (!thread || state.readFailure) fail('Could not reach the T3 Code server at the fixture origin.');
  else emit({ thread: { ...thread, ...response.detail, ...state.showOverrides?.[id], futureField: true }, messages: [], error: null });
} else if (action === 'send' && thread && input === '-' && args.includes('--json')) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('utf8');
  appendFileSync(join(root, 'sends.jsonl'), JSON.stringify({ id, args, body }) + '\n');
  if (state.sendMode === 'invalid') process.stdout.write('{');
  else if (state.sendMode === 'wrong-thread') emit({ ...response.accepted, threadId: 'wrong-fixture' });
  else if (state.sendMode === 'steered') emit({ ...response.accepted, threadId: id, delivery: 'steered' });
  else if (state.sendMode === 'exit') fail('Connection closed after the fixture received the message');
  else if (state.sendMode === 'overflow') process.stdout.write('x'.repeat(2 * 1024 * 1024));
  else if (state.sendMode === 'hang') await new Promise(resolve => setTimeout(resolve, 60_000));
  else emit(thread.status === 'running' ? response.queued : response.accepted);
} else fail('Incorrect fixture CLI arguments');
