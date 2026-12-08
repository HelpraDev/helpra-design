import { createHmac, randomBytes } from 'node:crypto';
import type { OrcaEditorTab } from './orca-editor-tabs.js';
import type { AgentBrowser } from './provider-contract.js';

const maxRecentOwners = 4096;

export class OrcaPageOwners {
  private readonly key = randomBytes(32);
  private readonly recent = new Map<string, string>();

  proof(browser: AgentBrowser, marker: string, editor: OrcaEditorTab | undefined, enrolling: boolean): string | undefined {
    if (!editor?.browserPageId || editor.generation === undefined || !browser.preferencePrincipal) return;
    const document = JSON.stringify([browser.origin, marker]);
    const remembered = this.recent.get(document);
    const proof = createHmac('sha256', this.key).update(JSON.stringify([
      document, browser.session, browser.preferencePrincipal, editor.worktreeId, editor.browserPageId, editor.generation,
    ])).digest('hex');
    if (remembered && remembered !== proof) return;
    if (enrolling ? browser.followOrcaCurrent || browser.orcaPageProof : browser.orcaPageProof !== proof) return;
    this.recent.delete(document);
    this.recent.set(document, proof);
    if (this.recent.size > maxRecentOwners) {
      const oldest = this.recent.keys().next();
      if (!oldest.done) this.recent.delete(oldest.value);
    }
    return proof;
  }
}
