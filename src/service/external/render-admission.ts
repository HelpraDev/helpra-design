import { SharedWork } from '../../shared/shared-work.js';
import type { RenderRecord, RenderRequest } from '../../contracts/render.js';
import type { LocalRendererService } from '../../render/renderer.types.js';
import type { WorkBudget } from '../work-budget.js';

export class RenderAdmission {
  private readonly pending = new SharedWork<RenderRecord>();

  constructor(private readonly renderer: LocalRendererService, private readonly budget: WorkBudget) {}

  async run(input: RenderRequest, visibilityVersion: number, signal?: AbortSignal): Promise<RenderRecord> {
    signal?.throwIfAborted();
    const build = (jobSignal?: AbortSignal) => this.budget.run(() => this.renderer.render(input, jobSignal), undefined, jobSignal);
    if (!input.contentRevision) return build(signal);
    // Each caller authorizes and issues its own grant. Only the build is shared.
    const key = JSON.stringify([input.workingCopyId, input.artboardId, input.contentRevision,
      input.theme, input.scenario, input.viewport?.width, input.viewport?.height, visibilityVersion]);
    return this.pending.run(key, build, signal);
  }
}
