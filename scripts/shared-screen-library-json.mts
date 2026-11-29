const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function readFlatTable<T extends object>(bytes: Buffer, file: string, parse: (value: unknown) => T): T {
  try {
    const source = utf8.decode(bytes);
    const table = parse(JSON.parse(source));
    // Valid tables have no nested objects. Count member names before accepting JSON.parse's result.
    let keys = 0;
    for (const match of source.matchAll(/"(?:[^"\\]+|\\.)*"(\s*:)?/gsu)) if (match[1]) keys++;
    if (keys !== Object.keys(table).length) throw new Error(`Duplicate JSON key in ${file}`);
    return table;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${file}: ${message}`, { cause: error });
  }
}
