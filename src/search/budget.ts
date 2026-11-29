import { Script } from 'node:vm';
import { DesignError } from '../contracts/common.js';
import type { ProjectFileAdmission, ProjectReadBudget } from '../contracts/project-read.types.js';

export function exhausted(): never { throw new DesignError('resource_limit', 'Static element search exceeded its work limit'); }

// The script calls our synchronous parser with a V8 deadline. Project text is
// always parser input and is never evaluated as JavaScript.
const invoke = new Script('work()');
export class SearchBudget implements ProjectReadBudget {
 private readonly deadline = performance.now() + 30_000;
 private remainingBytes = 128 * 1024 * 1024;
 private remainingEntries = 20_000;
 private remainingNodes = 1_000_000;
 private remainingText = 256 * 1024 * 1024;

 timeLeft() {
  const ms = Math.floor(this.deadline - performance.now());
  if (ms <= 0) exhausted();
  return ms;
 }
 check() { this.timeLeft(); }
 entries(count = 1) {
  this.check();
  if ((this.remainingEntries -= count) < 0) exhausted();
 }
 admitFile(size: number, admission?: ProjectFileAdmission) {
  this.check();
  // Older managed systems wrote every theme palette into every CSS theme block.
  const fileLimit = (admission === 'generated-stylesheet' ? 32 : 4) * 1024 * 1024;
  if (size > fileLimit || size > this.remainingBytes) exhausted();
 }
 private bytes(size: number, admission?: ProjectFileAdmission) { this.admitFile(size, admission); this.remainingBytes -= size; }
 file(size: number, admission?: ProjectFileAdmission) { this.entries(); this.bytes(size, admission); }
 nodes(count = 1, depth = 0) {
  this.check();
  if ((this.remainingNodes -= count) <= 0 || depth > 256) exhausted();
 }
 text(size: number) { this.check(); if ((this.remainingText -= size) < 0) exhausted(); }

 runSync<T>(work: () => T): T {
  try {
   const result = invoke.runInNewContext({ work }, { timeout: this.timeLeft() }) as T;
   this.check();
   return result;
  } catch (error) {
   if (error instanceof RangeError || (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')) exhausted();
   throw error;
  }
 }
 parseSource<T>(source: string, parse: () => T, kind?: 'typescript'): T {
  this.check();
  this.admitFile(source.length);
  this.bytes(Buffer.byteLength(source));
  // Allow fixed headroom for short TypeScript inputs that trigger error recovery.
  // The TypeScript allocator separately enforces the hard cap during parsing.
  const headroom = 4 * (source.length + 1) + (kind === 'typescript' ? 64 : 0);
  if (headroom > this.remainingNodes) exhausted();
  return this.runSync(parse);
 }
 parseJson<T>(source: string, validate: (value: unknown) => T): T {
  return this.runSync(() => {
   // Admit containers, keys and values before JSON.parse or schema validation
   // allocates them. String contents do not contribute structural nodes.
   let quoted = false, depth = 0;
   this.nodes();
   for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted) {
     if (char === '[' || char === '{') this.nodes(1, ++depth);
     else if (char === ']' || char === '}') depth--;
     else if (char === ',' || char === ':') this.nodes();
    }
   }
   return validate(JSON.parse(source) as unknown);
  });
 }
}
