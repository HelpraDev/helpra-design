import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { manifestSchema } from '../src/contracts/project.js';
import { parseFile } from '../src/project/format.js';
import { hashBytes, readProjectBytes } from '../src/project/paths.js';
import { readFlatTable } from './shared-screen-library-json.mjs';
import { directoryIdentity, pathsOverlap } from './shared-screen-library-snapshots.mjs';

const activeProjects = ['Business', 'Works'] as const;
export const projectNames = [...activeProjects, 'Workshop'] as const;
export const sharedDirectory = 'shared-library';
export type ProjectName = typeof projectNames[number];
type Layout = 'migration' | 'checkout' | 'local';

interface ProjectLocation {
  project: ProjectName;
  root: string;
}

export interface LibraryProject extends ProjectLocation {
  projectId: string;
  directoryId: string;
}

export interface ProjectSet {
  layout: Layout;
  projects: LibraryProject[];
  identity: string;
  verify(): Promise<void>;
}

const mappingPath = 'projects.local.json';
const localPath = z.string().min(1).refine(
  value => !path.isAbsolute(value) && !/^[A-Za-z]:/u.test(value) && !value.includes('\\') && !value.includes('\0'),
  'Expected a relative path from the library directory',
);
const mappingSchema = z.strictObject({ Business: localPath, Works: localPath });

export function projectFolder(layout: Layout, project: ProjectName): string {
  return layout === 'migration' ? project : project.toLowerCase();
}

async function inspectProject({ project, root }: ProjectLocation): Promise<LibraryProject> {
  const directoryId = await directoryIdentity(root);
  const { projectId } = await parseFile(root, 'design.manifest.json', manifestSchema);
  return { project, root, projectId, directoryId };
}

async function inspectSet(input: string) {
  const inputId = await directoryIdentity(input);
  const names = await readdir(input);
  const hasCheckout = activeProjects.some(project => names.includes(project.toLowerCase()));
  const layout: Layout = names.includes(mappingPath) ? 'local' : hasCheckout ? 'checkout' : 'migration';
  const bytes = layout === 'local' ? await readProjectBytes(input, mappingPath, true) : undefined;
  const mapping = bytes && readFlatTable(bytes, mappingPath, value => mappingSchema.parse(value));
  const locations: ProjectLocation[] = mapping
    ? activeProjects.map(project => ({ project, root: path.resolve(input, mapping[project]) }))
    : (layout === 'migration' ? projectNames : activeProjects).map(project => ({ project, root: path.join(input, projectFolder(layout, project)) }));
  const projects: LibraryProject[] = [];
  for (const location of locations) {
    const { project, root } = location;
    if (layout === 'local' && pathsOverlap(input, root)) throw new Error(`${project}: choose an external project directory outside the input`);
    if (projects.some(previous => pathsOverlap(previous.root, root))) throw new Error(`${project}: project directories overlap`);
    const entry = await inspectProject(location);
    if (entry.directoryId === inputId || projects.some(previous => previous.directoryId === entry.directoryId)) {
      throw new Error(`${project}: project directories overlap or refer to the same directory`);
    }
    if (projects.some(previous => previous.projectId === entry.projectId)) throw new Error(`${project}: duplicate project identity ${entry.projectId}`);
    projects.push(entry);
  }
  const identity = hashBytes(JSON.stringify({ input, inputId, layout, mapping: bytes && hashBytes(bytes), projects }));
  return { layout, projects, identity };
}

export async function readProjectSet(input: string): Promise<ProjectSet> {
  const mounted = await inspectSet(input);
  return {
    ...mounted,
    async verify() {
      if ((await inspectSet(input)).identity !== mounted.identity) throw new Error('Project set changed during synchronization. Run again.');
    },
  };
}

export async function readCandidateSet(input: string, set: ProjectSet): Promise<LibraryProject[]> {
  const candidates: LibraryProject[] = [];
  for (const source of set.projects) {
    const root = path.join(input, projectFolder(set.layout, source.project));
    const candidate = await inspectProject({ project: source.project, root });
    if (candidate.projectId !== source.projectId) throw new Error(`${source.project}: candidate project identity differs from the source`);
    if (set.projects.some(project => project.directoryId === candidate.directoryId)) throw new Error(`${source.project}: candidate overlaps a source project`);
    candidates.push(candidate);
  }
  return candidates;
}
