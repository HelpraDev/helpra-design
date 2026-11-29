import { z } from 'zod';
import { relativePathSchema } from './common.js';

// Wire paths are literal public project member names. Encoded aliases cannot name a
// second overlay key, and a portable reference never carries a URL query or fragment.
const privateMember = /(?:^|[._-])(?:secrets?|credentials?|private[-_]?key)(?:[._-]|$)|\.(?:pem|key|p12|pfx|keystore)$/i;
export const safeProjectPathSchema = relativePathSchema.refine(path =>
  !/[%:?#\\]|\p{Cc}/u.test(path) && !path.startsWith('~/') &&
  path.split('/').every(part => !part.startsWith('.') && !/^(?:node_modules|__proto__|id_rsa|id_ed25519)$/i.test(part) && !privateMember.test(part)),
'Expected a public project member path');
export type SafeProjectPath = z.infer<typeof safeProjectPathSchema>;

// Zod records drop the JS prototype setter key. Reject it before parsing so a batch
// cannot silently apply a subset of the submitted changes.
export function wireRecordSchema<V extends z.ZodType>(key: z.ZodString, value: V) {
  const record = z.record(key, value);
  return z.preprocess((input: z.input<typeof record>, ctx) => {
    if (input && Object.hasOwn(input, '__proto__')) {
      ctx.addIssue({ code: 'custom', message: 'Expected ordinary member keys' });
      return z.NEVER;
    }
    return input;
  }, record);
}

// File references belong in typed fields. Prose permits ordinary punctuation, theme
// values and line breaks, while excluding host locations and recognizable credential forms.
const location = /:\/\/|[a-z]:[\\/]|\\|(?:^|[\s\p{Ps}\p{Pi}"'=:,\x60])~?\/[^\s)]/iu;
const assignmentPrefix = /\b(?:password|passwd|(?:api|private|secret)[-_ ]?key|(?:(?:access|refresh|auth)[-_ ]?)?token|(?:client[-_ ]?)?secret|authorization|cookie)\s*["']?\s*[:=]/iu;
const credentialAssignment = new RegExp(assignmentPrefix.source + '\\s*\\S', 'iu');
const providerPrefix = /\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xoxb-)/iu;
const jwtPrefix = /\beyJ/u;
const compactJwt = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/u;
const providerToken = new RegExp(providerPrefix.source + '[\\w-]{16,}', 'iu');
const credentialLiteral = /\bbearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;
// Leave the value unconsumed so a second Token prefix can be checked too.
const tokenValue = /\btoken\s+(?=(\S+))/gi;
const tokenCredential = /^(?:[a-f0-9]{16,}\b|(?=[a-z0-9._-]*[0-9])(?=[a-z0-9._-]*[a-z])[a-z0-9._-]{16,})/i;
const cssCustomProperty = /^--[A-Za-z][A-Za-z0-9_-]*$/;

function hasTokenCredential(text: string): boolean {
  for (const [, value = ''] of text.matchAll(tokenValue)) {
    // A CSS-shaped name can still contain a credential as one of its segments.
    if (value.startsWith('--') && value.slice(2).split(/[-_]/).some(segment => tokenCredential.test(segment))) return true;
    // Strip sentence punctuation only for the property-name check.
    const propertyName = value.replace(/(?<![.,;:!?)}\]])[.,;:!?)}\]]+$/, '');
    if (!cssCustomProperty.test(propertyName) && tokenCredential.test(value)) return true;
  }
  return false;
}

const basicAuth = /\bbasic\s+([a-z0-9+/]+=*)/giu;
function hasCredentials(value: string): boolean {
  if (credentialAssignment.test(value) || credentialLiteral.test(value) || providerToken.test(value) || compactJwt.test(value) || hasTokenCredential(value)) return true;
  for (const [, encoded] of value.matchAll(basicAuth)) {
    // Plain prose such as "basic layout" can match the prefix.
    try { if (encoded && atob(encoded).includes(':')) return true; } catch { /* ordinary text */ }
  }
  return false;
}
export const portableTextSchema = z.string().min(1).max(100_000).refine(value =>
  value.trim().length > 0 && !location.test(value) && !hasCredentials(value) &&
  !/\p{Cc}/u.test(value.replace(/[\t\r\n]/g, '')),
'Expected portable text without host locations or credentials');
export type PortableText = z.infer<typeof portableTextSchema>;

// A stream fragment may be whitespace, but a credential introducer is unsafe before its value arrives.
export const portableStreamTextSchema = z.union([portableTextSchema, z.string().min(1).max(100_000).regex(/^[ \t\r\n]+$/)])
  .refine(text => !/\b(?:bearer|basic)(?=\s|$)/iu.test(text) && !assignmentPrefix.test(text) &&
    !providerPrefix.test(text) && !jwtPrefix.test(text),
    'Credential prefix in streamed text');
export type PortableStreamText = z.infer<typeof portableStreamTextSchema>;
