import '../service/application-slot-lease.js';
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DesignError } from '../contracts/common.js';
import { gitCommitSchema } from './schemas.js';
import { validateStorePublication } from './validate-store.js';
import { validatePublication } from './validate.js';
import { cutoverBindingSchema } from './cutover.schemas.js';
import { prepareCutoverPublication, readCutoverProof, validateAssembledPublication } from './cutover.js';
import { contained } from '../project/paths.js';
import type { PublicationReceipt, StorePublicationReceipt } from '../contracts/publication.types.js';

async function writeOutput(filename: string, value: unknown, candidate?: string): Promise<void> {
 await mkdir(path.dirname(filename), { recursive: true });
 if (candidate && contained(await realpath(candidate), await realpath(path.dirname(filename)))) throw new DesignError('invalid_input', 'Proof must be outside the candidate');
 const temporary = `${filename}.${randomUUID()}.tmp`;
 try { await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); await rename(temporary, filename); }
 finally { await rm(temporary, { force: true }); }
}

async function main(): Promise<void> {
 const { values } = parseArgs({ options: { root: { type: 'string' }, 'store-root': { type: 'string' }, 'project-id': { type: 'string' }, 'design-system-root': { type: 'string' }, output: { type: 'string' }, 'git-commit': { type: 'string' }, 'proof-output': { type: 'string' }, 'prepared-proof': { type: 'string' }, 'candidate-id': { type: 'string' }, 'validator-image': { type: 'string' } }, strict: true });
 if (!values.output || values['git-commit'] && !gitCommitSchema.safeParse(values['git-commit']).success) throw new DesignError('invalid_input', 'Invalid publication validation arguments');
 const proofMode = Boolean(values['proof-output'] || values['prepared-proof']);
 if (values['proof-output'] && values['prepared-proof'] || proofMode && !values['store-root'] || !proofMode && (values['candidate-id'] || values['validator-image'])) throw new DesignError('invalid_input', 'Invalid internal cutover arguments');
 let receipt: PublicationReceipt | StorePublicationReceipt;
 if (values['store-root']) {
  if (values.root || values['project-id'] || !values['git-commit']) throw new DesignError('invalid_input', 'Store mode requires only store-root and git-commit');
  if (values['proof-output'] || values['prepared-proof']) {
   const binding = cutoverBindingSchema.parse({ candidateId: values['candidate-id'], validatorImage: values['validator-image'] });
   if (values['proof-output']) {
    if (contained(path.resolve(values['store-root']), path.resolve(values['proof-output'])) || path.resolve(values.output) === path.resolve(values['proof-output'])) throw new DesignError('invalid_input', 'Proof must be a separate private output');
    const prepared = await prepareCutoverPublication(values['store-root'], values['git-commit'], binding);
    await writeOutput(values['proof-output'], prepared.proof, values['store-root']);
    receipt = prepared.receipt;
   } else {
    const proofFile = values['prepared-proof'];
    if (!proofFile) throw new DesignError('invalid_input', 'Prepared proof is required');
    if (path.resolve(values.output) === path.resolve(proofFile)) throw new DesignError('invalid_input', 'Proof input is read-only');
    receipt = await validateAssembledPublication(values['store-root'], values['git-commit'], binding, await readCutoverProof(proofFile, values['store-root']));
   }
  } else receipt = await validateStorePublication(values['store-root'], values['git-commit']);
 } else {
  if (!values.root || !values['project-id']) throw new DesignError('invalid_input', 'Project mode requires root and project-id');
  receipt = await validatePublication(values.root, values['project-id'], values['git-commit'], false, undefined, values['design-system-root'] ? { designSystemRoot: values['design-system-root'] } : undefined);
 }
 await writeOutput(values.output, receipt);
 process.stdout.write('publication_valid\n');
}
main().catch(error => { process.stderr.write(`${error instanceof DesignError ? error.code : 'publication_invalid'}\n`); process.exitCode = 1; });
