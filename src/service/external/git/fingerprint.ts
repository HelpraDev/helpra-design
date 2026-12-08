export function orderedJson(value: unknown): string {
  return JSON.stringify(value, (_, member: unknown) => member && typeof member === 'object' && !Array.isArray(member)
    ? Object.fromEntries(Object.entries(member).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : member);
}
