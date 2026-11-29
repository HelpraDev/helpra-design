import { referenceExcerpt } from './reference-excerpt.js';
import type { ProjectBrief } from '../contracts/project-brief.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { mcpTextBytes } from '../service/mcp-content.js';
import { profileShell } from './shell.js';
import type { SearchBudget } from '../search/budget.js';
import type { projectMap } from './trajectory.js';

type Candidate = ReturnType<typeof projectMap>['candidates'][number];
const QUOTA = 24 * 1024;
const MAX_REFERENCES = 8;
const MAX_EXCERPT_BYTES = 4 * 1024;

export async function referenceScreens(reader: SnapshotReader, candidates: Candidate[], budget: SearchBudget, options: {
  importSpecifier?: string;
  preview?: (artboardId: string, revision: string) => string | undefined;
} = {}) {
  const selected = candidates.filter(({ board }) => board.reference?.enabled).slice(0, MAX_REFERENCES);
  const screens: ProjectBrief['referenceScreens'] = [];
  const sources: string[] = [];
  for (const { board, canvas, page } of selected) {
    const entry = board.entrypoint;
    const { content } = await reader.readFile(entry.path);
    const { profile } = budget.runSync(() => profileShell(entry, content, budget, options.importSpecifier));
    sources.push(content);
    screens.push({
      artboardId: board.id, canvasId: canvas.id, canvasName: canvas.name.slice(0, 200),
      pageId: page.id, pageName: page.name.slice(0, 200), name: board.name.slice(0, 200),
      viewport: board.viewport, theme: board.theme, referenceNote: board.reference?.note,
      entrypoint: { kind: entry.kind, path: entry.path }, shellProfile: profile, codeExcerpt: '',
      previewResourceUri: options.preview?.(board.id, reader.record.contentRevision),
    });
  }
  const perScreen = Math.min(MAX_EXCERPT_BYTES, Math.floor(18000 / Math.max(screens.length, 1)));
  const fits = () => mcpTextBytes({ referenceScreens: screens }) <= QUOTA;
  for (const limit of [perScreen, 3072, 2048, 1024, 512, 128, 0].filter(value => value <= perScreen)) {
    for (const [index, screen] of screens.entries()) {
      screen.codeExcerpt = budget.runSync(() => referenceExcerpt(sources[index] ?? '', screen.entrypoint.kind, limit));
    }
    if (fits()) return screens;
  }
  // Preserve all selected reference identities when verbose profile evidence fills the quota.
  for (const width of [8, 4, 2, 1, 0]) {
    for (const { shellProfile: profile } of screens) {
      for (const key of ['headings', 'landmarkTags', 'topClasses', 'cssVariablesUsed', 'componentsUsed'] as const) profile[key] = profile[key].slice(0, width);
      profile.partial = true;
    }
    if (fits()) return screens;
  }
  for (const screen of screens) {
    delete screen.referenceNote;
    delete screen.previewResourceUri;
  }
  if (fits()) return screens;
  for (const limit of [64, 24]) {
    for (const screen of screens) {
      screen.name = screen.name.slice(0, limit);
      screen.canvasName = screen.canvasName.slice(0, limit);
      screen.pageName = screen.pageName.slice(0, limit);
    }
    if (fits()) return screens;
  }
  // Exact entrypoints and IDs can still exceed the quota. Keep the longest prefix that fits.
  while (!fits()) screens.pop();
  return screens;
}
