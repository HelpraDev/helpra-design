import { createHash } from 'node:crypto';
import type { RemoteRef } from './remote-ref.js';

const identity = /^(author [^\n]*>) \d+ \+0000\n(committer [^\n]*>) \d+ \+0000$/mu;
const recentSeconds = 30 * 60;

// Older builds kept only the object ID. Rebuild from the original source and
// identity, and recover bytes only if they hash to that exact prepared commit.
export async function recoverInitialCommit(remote: RemoteRef, draft: string, prepared: string, committedAt?: string) {
  const { stdout } = await remote.git.bytes(['cat-file', 'commit', draft]);
  const raw = stdout.toString('utf8');
  if (!identity.test(raw)) return false;
  const now = Math.floor((committedAt === undefined ? Date.now() : Date.parse(committedAt)) / 1000);
  const start = committedAt === undefined ? now + 5 : now;
  const end = committedAt === undefined ? now - recentSeconds : now;
  const algorithm = prepared.length === 40 ? 'sha1' : 'sha256';
  for (let second = start; second >= end; second--) {
    const bytes = Buffer.from(raw.replace(identity, (_line, author: string, committer: string) =>
      `${author} ${second} +0000\n${committer} ${second} +0000`));
    const hash = createHash(algorithm).update(`commit ${bytes.length}\0`).update(bytes).digest('hex');
    if (hash !== prepared) continue;
    return await remote.git.text(['hash-object', '-t', 'commit', '-w', '--stdin'], { input: bytes }) === prepared;
  }
  return false;
}
