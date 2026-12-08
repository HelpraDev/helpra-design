import { localComponentDirs } from '../contracts/project-component-dirs.js';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { ProjectTopology } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { systemSchema } from '../contracts/system.js';
import { inputReferences, resolveInputReference } from '../render/input-references.js';
import { changedCssSelectors, matchesCssSelector } from './css-impact.js';
import { expandHtmlFragments, htmlElements } from './html-fragments.js';
import { readDescriptor, readSnapshotTopology } from './snapshot-topology.js';

export async function changedArtboards(before: SnapshotReader, after: SnapshotReader, paths: readonly string[], next: ProjectTopology) {
  const changed = paths.filter(path => before.members.get(path)?.hash !== after.members.get(path)?.hash);
  const artboardIds = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  if (!changed.length) return { artboardIds: [], diagnostics };
  const cssChanges = new Map(await Promise.all(changed.filter(path => path.endsWith('.css')).map(async path => {
    const read = (reader: SnapshotReader) => reader.members.has(path) ? reader.readFile(path).then(file => file.content) : '';
    return [path, changedCssSelectors(await read(before), await read(after))] as const;
  })));
  const parsedInputs = new Map<string, ReturnType<typeof inputReferences> | null>();
  for (const reader of [before, after]) {
    const { manifest, topology } = await readSnapshotTopology(reader);
    const system = reader.members.has(manifest.designSystem) ? await readDescriptor(reader, manifest.designSystem, systemSchema) : undefined;
    const global = [manifest.designSystem, system?.tokens.foundation, 'design.lock.json'];
    const references = new Map<string, Promise<string[]>>();
    const componentDirs = localComponentDirs(manifest.componentDirs);
    const refs = (path: string): Promise<string[]> => {
      const cached = references.get(path);
      if (cached) return cached;
      const pending = reader.readBytes(path).then(bytes => {
        // Read and verify both versions. Only parsing identical input can be reused.
        const key = JSON.stringify([path, reader.members.get(path)?.hash]);
        let authored = parsedInputs.get(key);
        if (authored === undefined) {
          try { authored = inputReferences(path, bytes); }
          catch { authored = null; }
          parsedInputs.set(key, authored);
        }
        if (!authored) {
          if (!diagnostics.length) diagnostics.push({ code: 'impact_coverage_incomplete', severity: 'warning', path,
            message: 'A runtime or unparseable dependency could not be analyzed for impact.' });
          return [];
        }
        return authored.flatMap(reference => {
          try {
            const match = resolveInputReference(path, reference, reader.members, componentDirs, system?.importSpecifier);
            return match ? [match] : [];
          } catch (error) {
            if (!(error instanceof DesignError)) throw error;
            return [];
          }
        });
      });
      references.set(path, pending);
      return pending;
    };
    const known = new Set(changed);
    const boardIds = new Set(next.artboards.map(({ value }) => value.id));
    for (const { path, value } of topology.artboards) {
      if (artboardIds.has(value.id)) continue;
      if (known.has(path) || !boardIds.has(value.id) || [...global, system?.tokens[value.theme]].some(file => file && known.has(file))) {
        artboardIds.add(value.id);
        continue;
      }
      const pending = [value.entrypoint.path, ...(value.scenario.fixturePath ? [value.scenario.fixturePath] : [])];
      const used = new Set<string>();
      while (pending.length) {
        const file = pending.pop();
        if (!file || used.has(file)) continue;
        used.add(file);
        if (known.has(file) && cssChanges.get(file) === undefined) break;
        pending.push(...await refs(file));
      }
      const modified = changed.filter(file => used.has(file));
      if (!modified.length) continue;
      if (value.entrypoint.kind !== 'html' || modified.some(file => cssChanges.get(file) === undefined)) {
        artboardIds.add(value.id);
        if (value.entrypoint.kind !== 'html' && modified.some(file => cssChanges.has(file)) && !diagnostics.length) {
          diagnostics.push({ code: 'impact_coverage_incomplete', severity: 'warning', targetId: value.id,
            message: 'Stylesheet dependencies are known for React frames. Generated selector matches remain unknown.' });
        }
        continue;
      }
      const files = new Map(await Promise.all([...used].filter(file => /\.fragment\.(?:html|css)$/.test(file)).map(async file => [file, (await reader.readFile(file)).content] as const)));
      const source = (await reader.readFile(value.entrypoint.path)).content;
      const elements = htmlElements(expandHtmlFragments(source, file => {
        const content = files.get(file);
        if (content === undefined) throw new DesignError('missing_reference', 'Artboard component fragment is unavailable', { path: file });
        return content;
      }));
      const root = elements.find(el => el.tagName === 'html');
      if (root) {
        root.attrs = root.attrs.filter(attr => !['data-theme', 'data-scenario'].includes(attr.name));
        root.attrs.push({ name: 'data-theme', value: value.theme }, { name: 'data-scenario', value: value.scenario.id });
      }
      if (elements.some(node => node.tagName === 'script' && !/^(?:application\/(?:ld\+)?json|text\/plain)$/.test(node.attrs.find(attr => attr.name === 'type')?.value ?? ''))
        && !diagnostics.length) {
        diagnostics.push({ code: 'impact_coverage_incomplete', severity: 'warning', targetId: value.id,
          message: 'Stylesheet impact uses saved HTML. Runtime-generated selector matches remain unknown.' });
      }
      if (modified.some(file => cssChanges.get(file)?.some(selector => elements.some(node => matchesCssSelector(node, selector))))) artboardIds.add(value.id);
    }
  }
  return { artboardIds: [...artboardIds].sort(), diagnostics };
}
