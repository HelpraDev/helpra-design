import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Parser, defaultTreeAdapter } from 'parse5';

const immutableTags = new Set([
  'script', 'style', 'svg', 'math', 'iframe', 'xmp', 'noembed', 'noframes', 'noscript', 'plaintext',
]);
const documentTags = new Set(['html', 'head', 'body', 'frameset']);
const listTags = new Set(['ol', 'ul', 'menu', 'dl', 'table', 'tbody', 'thead', 'tfoot', 'select', 'datalist']);
const cssSpace = /[\t\n\f\r ]+/u;
const identifier = /^-?[_\p{L}-][-_\p{L}\p{N}]*/u;
const attribute = /^\[\s*([_:\p{L}][-_:\p{L}\p{N}]*)(?:\s*=\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^\s"'\[\]\\=<>`]+)))?\s*\]/u;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function parseSelector(selector) {
  let rest = selector.trim();
  const tag = rest.match(identifier)?.[0];
  const conditions = [];
  if (tag) rest = rest.slice(tag.length);
  while (rest.length) {
    const prefix = rest[0];
    if (prefix === '.' || prefix === '#') {
      const name = rest.slice(1).match(identifier)?.[0];
      if (!name) break;
      conditions.push(attrs => prefix === '.' ? attrs.get('class')?.split(cssSpace).includes(name) : attrs.get('id') === name);
      rest = rest.slice(name.length + 1);
      continue;
    }
    const match = rest.match(attribute);
    if (!match) break;
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4];
    conditions.push(attrs => value === undefined ? attrs.has(name) : attrs.get(name) === value);
    rest = rest.slice(match[0].length);
  }
  if (rest.length || (!tag && !conditions.length)) throw new Error(`Unsupported selector ${JSON.stringify(selector)}`);
  return token => (!tag || token.tag === tag.toLowerCase()) && conditions.every(check => check(token.attrs));
}

function readRules(value) {
  if (!Array.isArray(value)) throw new Error('rules.json must contain an array');
  return value.map((entry, index) => {
    if (typeof entry?.selector !== 'string' || typeof entry?.name !== 'string' || !entry.name.trim()) {
      throw new Error(`Invalid rules.json entry ${index + 1}: expected selector and name`);
    }
    return { selector: entry.selector, name: entry.name, matches: parseSelector(entry.selector), occurrences: 0 };
  });
}

function sourceTokens(source) {
  const markup = new Map();
  const elements = new Map();
  const diagnostics = new Map();
  const recoveries = new Set();
  // Keep source order, even when the HTML5 tree moves a node out of a table or recreates formatting.
  class SourceParser extends Parser {
    record(kind, token) {
      const { startOffset: start, endOffset: end } = token.location;
      if (markup.has(start)) return;
      if (start < 0 || end <= start || end > source.length) throw new Error(`Invalid ${kind} token span at offset ${start}`);
      const tag = token.tagName;
      const attrs = kind === 'opening' ? new Map(token.attrs.map(attr => [attr.name, attr.value])) : undefined;
      markup.set(start, { kind, start, end, tag, attrs });
    }
    onStartTag(token) { this.record('opening', token); super.onStartTag(token); }
    onEndTag(token) { this.record('closing', token); super.onEndTag(token); }
    onComment(token) { this.record('comment', token); super.onComment(token); }
    onDoctype(token) { this.record('doctype', token); super.onDoctype(token); }
  }
  SourceParser.parse(source, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      setNodeSourceCodeLocation(node, location) {
        defaultTreeAdapter.setNodeSourceCodeLocation(node, location);
        if (location?.startTag && !elements.has(location.startOffset)) elements.set(location.startOffset, node);
      },
    },
    onParseError(error) {
      const { code, startLine, startCol, startOffset } = error;
      if (code === 'eof-in-tag') throw new Error(`${code} at ${startLine}:${startCol}`);
      if (code === 'missing-end-tag-name' && source.slice(startOffset - 2, startOffset + 1) === '</>') {
        recoveries.add(startOffset - 2);
      }
      diagnostics.set(code, (diagnostics.get(code) ?? 0) + 1);
    },
  });
  for (const start of recoveries) markup.set(start, { kind: 'ignored-end-tag', start, end: start + 3 });
  return { tokens: [...markup.values()].sort((a, b) => a.start - b.start), markup, elements, diagnostics };
}

function sourceTree(source, { tokens, markup, elements }, rules) {
  let index = 0;
  let cursor = 0;

  function readUntil(limit) {
    const nodes = [];
    while (index < tokens.length && tokens[index].start < limit) {
      const token = tokens[index++];
      if (token.start < cursor || token.end > limit) throw new Error(`Overlapping token at offset ${token.start}`);
      if (cursor < token.start) nodes.push(source.slice(cursor, token.start));
      cursor = token.end;
      nodes.push(token.kind === 'opening' ? readElement(token, limit) : {
        name: token.tag ? `closing-${token.tag}` : token.kind,
        fixed: source.slice(token.start, token.end),
      });
    }
    if (cursor < limit) nodes.push(source.slice(cursor, limit));
    cursor = limit;
    return nodes;
  }

  function readElement(token, limit) {
    const { tag, start, end, attrs } = token;
    const rule = rules.find(candidate => candidate.matches(token));
    if (rule) rule.occurrences++;
    const name = rule?.name ?? `element-${tag}`;
    const location = elements.get(start)?.sourceCodeLocation;
    const endTag = location?.endTag && markup.get(location.endTag.startOffset);
    const closing = endTag?.kind === 'closing' && endTag.tag === tag && endTag.start >= end && endTag.end <= limit ? endTag : null;
    const boundary = Math.max(end, Math.min(limit, closing?.start ?? location?.endTag?.startOffset ?? location?.endOffset ?? end));

    if (immutableTags.has(tag)) {
      if (!location || (location.endOffset > limit && !closing)) {
        throw new Error(`Cannot isolate immutable <${tag}> at offset ${start}`);
      }
      cursor = closing?.end ?? boundary;
      while (index < tokens.length && tokens[index].start < cursor) {
        if (tokens[index++].end > cursor) throw new Error(`Overlapping immutable <${tag}> at offset ${start}`);
      }
      return { name: rule?.name ?? `archive-${tag}`, fixed: source.slice(start, cursor) };
    }

    const open = source.slice(start, end);
    if (!closing && boundary === end) return { name, fixed: open };
    const children = readUntil(boundary);
    if (closing) {
      if (tokens[index++] !== closing) throw new Error(`Cannot pair <${tag}> at offset ${start}`);
      cursor = closing.end;
    }
    return { name, rule, tag, classes: attrs.get('class') ?? '', open, children, close: closing ? source.slice(closing.start, closing.end) : '' };
  }

  return readUntil(source.length);
}

function componentPool() {
  const entries = new Map();
  function use(name, parts, slots = []) {
    const key = JSON.stringify([name, parts]);
    const stem = name.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 52) || 'component';
    const id = `${stem}-${sha256(key).slice(0, 24)}`;
    const known = entries.get(id);
    if (known && known.key !== key) throw new Error(`Component ID collision: ${id}`);
    if (!known) entries.set(id, { key, name, parts, occurrences: 0 });
    entries.get(id).occurrences++;
    return slots.length ? { use: id, slots } : { use: id };
  }
  return { entries, use };
}

function compileTree(nodes, use) {
  const childKey = child => `${child.tag}\0${child.classes}`;

  function compileText(text) {
    const pieces = text.split('<');
    const result = pieces[0] ? [pieces[0]] : [];
    for (const piece of pieces.slice(1)) {
      result.push(use('literal-less-than', ['<']));
      if (piece) result.push(piece);
    }
    return result;
  }

  function template(node) {
    if (node.fixed !== undefined) return use(node.name, [node.fixed]);
    if (!node.rule || documentTags.has(node.tag) || listTags.has(node.tag)) {
      return use(node.name, [node.open, node.close], [node.children.flatMap(compile)]);
    }

    const counts = new Map();
    for (const child of node.children) {
      if (!child.close || child.rule || documentTags.has(child.tag)) continue;
      const key = childKey(child);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    // Fold single structural children into the named template. Repeated children and rule matches remain slots.
    const parts = [node.open];
    const slots = [];
    let pending = [];
    for (const child of node.children) {
      if (child.close && !child.rule && counts.get(childKey(child)) === 1) {
        parts.push(child.open, child.close);
        slots.push(pending, child.children.flatMap(compile));
        pending = [];
      } else {
        pending.push(...compile(child));
      }
    }
    parts.push(node.close);
    slots.push(pending);
    return use(node.name, parts, slots);
  }

  function compile(node) {
    return typeof node === 'string' ? compileText(node) : [template(node)];
  }
  return nodes.flatMap(compile);
}

function expand(nodes, entries, used, chunks = []) {
  for (const node of nodes) {
    if (typeof node === 'string') {
      if (node.includes('<')) throw new Error('Raw < in recipe text');
      chunks.push(node);
      continue;
    }
    const parts = entries.get(node.use)?.parts;
    const slots = node.slots ?? [];
    if (!parts || parts.length !== slots.length + 1) throw new Error(`Invalid component reference: ${node.use}`);
    used.add(node.use);
    chunks.push(parts[0]);
    for (let index = 0; index < slots.length; index++) {
      expand(slots[index], entries, used, chunks);
      chunks.push(parts[index + 1]);
    }
  }
  return chunks;
}

function migrateHtml(bytes, rules, pool) {
  let source;
  try {
    source = utf8.decode(bytes);
  } catch (error) {
    throw new Error('Original is not valid UTF-8', { cause: error });
  }
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const html = source.slice(bom.length);
  const parsed = sourceTokens(html);
  const body = compileTree(sourceTree(html, parsed, rules), pool.use);
  if (bom) body.unshift(bom);
  const used = new Set();
  const reconstructed = Buffer.from(expand(body, pool.entries, used).join(''));
  if (!reconstructed.equals(bytes)) throw new Error('Byte-for-byte round trip failed');
  return {
    recipe: { schemaVersion: 1, body },
    verification: {
      bytes: bytes.length, sha256: sha256(bytes), roundTrip: true,
      components: used.size, parseDiagnostics: Object.fromEntries(parsed.diagnostics),
    },
  };
}

function relativePath(value) {
  return typeof value === 'string' && !/[\\:\x00-\x1f\x7f]/u.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function readBoards(value) {
  if (!Array.isArray(value)) throw new Error('boards.json must contain an array');
  return value.map((board, index) => {
    if (!relativePath(board?.project) || board.project.includes('/') || !relativePath(board.entrypoint)
        || typeof board.id !== 'string' || !board.id.trim()) {
      throw new Error(`Invalid boards.json entry ${index + 1}: expected project, entrypoint and id`);
    }
    return { project: board.project, entrypoint: board.entrypoint, id: board.id };
  });
}

async function readOriginal(root, { project, entrypoint }) {
  const file = await realpath(path.join(root, project, entrypoint));
  if (file !== path.join(root, project, entrypoint)) throw new Error('Original path crosses a symlink');
  return readFile(file);
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function migrateUnit(unitDir) {
  const readJson = async name => JSON.parse(await readFile(path.join(unitDir, name), 'utf8'));
  const boards = readBoards(await readJson('boards.json'));
  const rules = readRules(await readJson('rules.json'));
  const originalRoot = await realpath(path.resolve(unitDir, '../../original'));
  const pool = componentPool();
  const screens = new Map();
  const report = { schemaVersion: 1, boards: [], skipped: [] };

  for (const board of boards) {
    const { project, entrypoint } = board;
    if (!/\.html?$/iu.test(entrypoint)) {
      report.skipped.push({ ...board, reason: 'non-html-entrypoint' });
      continue;
    }
    let screen = screens.get(entrypoint);
    try {
      if (screen && screen.project !== project) throw new Error('Recipe path also used by another project');
      if (!screen) {
        screen = { project, ...migrateHtml(await readOriginal(originalRoot, board), rules, pool) };
        screens.set(entrypoint, screen);
      }
    } catch (error) {
      throw new Error(`${project}/${entrypoint} (${board.id}): ${error.message}`, { cause: error });
    }
    report.boards.push({ ...board, recipe: `recipes/${entrypoint}.screen.json`, ...screen.verification });
  }

  const components = [...pool.entries].sort(([left], [right]) => left < right ? -1 : Number(left > right));
  report.rules = rules.map(({ selector, name, occurrences }) => ({ selector, name, occurrences }));
  report.components = components.map(([id, { name, parts, occurrences }]) => ({ id, name, slots: parts.length - 1, occurrences }));
  for (const [entrypoint, screen] of screens) {
    await writeJson(path.join(unitDir, 'recipes', `${entrypoint}.screen.json`), screen.recipe);
  }
  await writeJson(path.join(unitDir, 'pool.json'), Object.fromEntries(components.map(([id, { parts }]) => [id, parts])));
  await writeJson(path.join(unitDir, 'report.json'), report);
  console.log(`Verified ${screens.size} HTML entrypoints for ${report.boards.length} boards, ${components.length} components, ${report.skipped.length} non-HTML boards skipped`);
}

try {
  if (process.argv.length !== 3) throw new Error('Usage: node design-app/scripts/migrate-component-screens.mjs component-migration/units/UNIT');
  await migrateUnit(await realpath(process.argv[2]));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
