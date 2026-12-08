import { z } from 'zod';
import { DesignError, jsonValueSchema, relativePathSchema } from '../../../contracts/common.js';
import { screenTransitionSchema, type ScreenTransition } from '../../../contracts/screen-transition.js';
import { hashBytes, jsonText } from '../../../project/paths.js';
import { unavailableTarget } from '../policy.js';

type Reference = string | ScreenTransition;
type ReferenceField = 'canvases' | 'pagePaths' | 'artboardPaths' | 'transitions';
interface ProjectedReference { value: Reference; visible: boolean }
export interface DescriptorProjection {
  bytes: Buffer;
  hash: string;
  field: ReferenceField;
  references: ProjectedReference[];
}

export function projectDescriptor<R extends Reference>(descriptor: object, field: ReferenceField, values: R[] | undefined,
  isVisible: (value: R) => boolean): DescriptorProjection | undefined {
  const references = values?.map(value => ({ value, visible: isVisible(value) }));
  if (!references?.some(ref => !ref.visible)) return;
  const visible = references.filter(ref => ref.visible).map(ref => ref.value);
  const bytes = Buffer.from(jsonText({ ...descriptor, [field]: visible }));
  return { bytes, hash: hashBytes(bytes), field, references };
}

const descriptorSchema = z.record(z.string(), jsonValueSchema);
const pathsSchema = z.array(relativePathSchema);
const transitionsSchema = z.array(screenTransitionSchema).optional();
const key = (value: Reference) => typeof value === 'string' ? value : value.id;

export function restoreDescriptorReferences(projection: DescriptorProjection, content: string): string {
  const { field, references } = projection;
  const value = descriptorSchema.safeParse(readJson(content));
  if (!value.success) throw new DesignError('invalid_input', 'The edited descriptor must be a JSON object.');
  const requested = field === 'transitions' ? transitionsSchema.parse(value.data[field]) ?? [] : pathsSchema.parse(value.data[field]);
  const keys = new Set(requested.map(key));
  if (references.some(ref => !ref.visible && keys.has(key(ref.value)))) throw unavailableTarget();

  // Keep hidden references in their slots among surviving siblings, while preserving the requested visible order.
  const restored: Reference[] = [];
  let index = 0;
  for (const ref of references) {
    if (!ref.visible) restored.push(ref.value);
    else if (keys.has(key(ref.value))) {
      const next = requested[index++];
      if (next !== undefined) restored.push(next);
    }
  }
  return jsonText({ ...value.data, [field]: restored.concat(requested.slice(index)) });
}

function readJson(content: string): unknown {
  try { return JSON.parse(content) as unknown; }
  catch (error) {
    if (error instanceof SyntaxError) throw new DesignError('invalid_input', 'The edited descriptor must contain valid JSON.');
    throw error;
  }
}
