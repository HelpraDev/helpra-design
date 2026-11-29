import { z } from 'zod';
import { DesignError } from './common.js';

function fieldName(path: readonly PropertyKey[]): string {
  return path.reduce<string>((field, part) => typeof part === 'number' ? `${field}[${part}]`
    : field ? `${field}.${String(part)}` : String(part), '') || '$';
}

type JsonSchema = z.core.JSONSchema.JSONSchema;
function schemasAt(schema: JsonSchema, path: readonly PropertyKey[]): JsonSchema[] {
  const alternatives = [schema, ...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])];
  if (!path.length) return alternatives;
  const [key, ...rest] = path;
  return alternatives.flatMap(node => {
    const child = typeof key === 'number' ? node.items : node.properties?.[String(key)];
    return child && typeof child === 'object' && !Array.isArray(child) ? schemasAt(child, rest) : [];
  });
}

export function inputErrorDetails(schema: z.ZodType, issues: readonly z.core.$ZodIssue[], prefix: readonly PropertyKey[] = []) {
  const shape = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  const entries = issues.slice(0, 12).map(issue => {
    const nodes = schemasAt(shape, issue.path);
    const allowedKeys = [...new Set(nodes.flatMap(node => Object.keys(node.properties ?? {})))];
    const values = nodes.flatMap(node => node.enum ?? (node.const === undefined ? [] : [node.const]));
    const field = fieldName([...prefix, ...issue.path, ...(issue.code === 'unrecognized_keys' ? [issue.keys[0] ?? ''] : [])]).slice(0, 512);
    const reason = issue.code === 'unrecognized_keys' ? 'Unknown field' : issue.message;
    return { field, reason,
      ...(allowedKeys.length ? { allowedKeys } : {}),
      expected: issue.code === 'unrecognized_keys' ? 'one of the allowed keys' : values.length ? values : issue.code === 'invalid_type' ? issue.expected : issue.message.slice(0, 512),
    };
  });
  return { ...entries[0], issues: entries };
}

export function inputFailure(error: unknown, schema?: z.ZodType): DesignError | undefined {
  if (error instanceof z.ZodError && schema) {
    const details = inputErrorDetails(schema, error.issues);
    return new DesignError('invalid_input', details.reason ?? 'Invalid input', details);
  }
  if (!(error instanceof DesignError) || error.code !== 'invalid_input') return undefined;
  const raw = error.details && typeof error.details === 'object' ? error.details : {};
  const details = {
    field: 'field' in raw && typeof raw.field === 'string' ? raw.field : 'path' in raw && typeof raw.path === 'string' ? raw.path : '$',
    reason: error.message, expected: error.message, ...raw,
  };
  return new DesignError('invalid_input', error.message, details);
}
