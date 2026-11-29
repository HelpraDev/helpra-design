import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./migrate-component-screens.mjs', import.meta.url));
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const rules = [
  { selector: 'article.card', name: 'RequestCard' },
  { selector: '.reply', name: 'ReplyContent' },
  { selector: '[data-state="needs review"]', name: 'ReviewStatus' },
  { selector: '[data-note]', name: 'Note' },
  { selector: '#archive', name: 'ArchiveAction' },
  { selector: 'button', name: 'Button' },
];

function migration(t, name, files, { selectors = rules, extraBoards = [] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'component-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const unit = path.join(root, 'units', name);
  const original = path.join(root, 'original', 'Test');
  mkdirSync(unit, { recursive: true });
  const boards = Object.entries(files).map(([entrypoint, html], index) => {
    const file = path.join(original, entrypoint);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, html);
    return { project: 'Test', entrypoint, id: `board-${index + 1}` };
  });
  writeFileSync(path.join(unit, 'boards.json'), JSON.stringify([...boards, ...extraBoards]));
  writeFileSync(path.join(unit, 'rules.json'), JSON.stringify(selectors));
  const result = spawnSync(process.execPath, [cli, path.relative(root, unit)], { cwd: root, encoding: 'utf8' });
  return { original, unit, result };
}

function recipe({ unit, original, result }, entrypoint) {
  assert.equal(result.status, 0, result.stderr);
  const pool = readJson(path.join(unit, 'pool.json'));
  const screen = readJson(path.join(unit, 'recipes', `${entrypoint}.screen.json`));
  const uses = new Set();
  function render(nodes) {
    return nodes.map(node => {
      if (typeof node === 'string') {
        assert.ok(!node.includes('<'), `Unexpected raw markup in ${node}`);
        return node;
      }
      uses.add(node.use);
      const parts = pool[node.use];
      const slots = node.slots ?? [];
      assert.equal(parts.length, slots.length + 1, node.use);
      return parts.slice(1).reduce((html, part, index) => html + render(slots[index]) + part, parts[0]);
    }).join('');
  }
  assert.equal(screen.schemaVersion, 1);
  assert.deepEqual(Buffer.from(render(screen.body)), readFileSync(path.join(original, entrypoint)));
  return { pool, screen, uses };
}

function card(title, reply) {
  return `<!DOCTYPE html><html><head><style>.card::before{content:"<"}</style></head><body>
<article class="other card"><h2>${title}</h2><div class="reply">${reply}</div><span data-state="needs&#32;review">Open</span><i data-note>Note</i></article>
<button id="archive">Archive</button><button>Send</button>
<svg viewBox="0 0 16 16"><path d="M1 1h8"/></svg><script>const payload = '<a>archive script</a>';</script>
</body></html>`;
}

test('shares compound templates with text and child slots across screens and units', t => {
  const firstFile = 'src/a.html';
  const secondFile = 'src/b.html';
  const first = migration(t, 'one', {
    [firstFile]: card('Очередь &amp; ответ', '<strong>Ready</strong>'),
    [secondFile]: card('Second title', '<button>Reopen</button><em>Later</em>'),
  });
  const second = migration(t, 'two', { [secondFile]: card('Another title', 'No response') });
  const a = recipe(first, firstFile);
  const b = recipe(first, secondFile);
  const c = recipe(second, secondFile);

  const component = [...a.uses].find(id => /request-?card/i.test(id));
  assert.ok(component && b.uses.has(component) && c.uses.has(component));
  assert.ok(a.pool[component].length > 2);
  assert.ok(a.pool[component].join('').includes('<h2></h2>'));
  assert.ok(!a.pool[component].join('').includes('Очередь'));
  for (const name of ['reply-?content', 'review-?status', 'note', 'archive-?action', 'button']) {
    assert.ok([...a.uses].some(id => new RegExp(name, 'i').test(id)), name);
  }
  const html = JSON.stringify(a.screen);
  assert.ok(!html.includes('archive script') && !html.includes('content:') && !html.includes('M1 1h8'));
  assert.ok(Object.values(a.pool).every(parts => parts.join('').length < card('A', 'B').length));
});

test('preserves source order, implied tags, raw text and malformed but recoverable HTML5', t => {
  const source = '\uFEFF<!doctype HTML>\r\n<HTML LANG=ru><HEAD><TiTLe>Линия 1 < 2 &amp; 3</TiTLe></HEAD><body>'
    + '<!--keep <section> here--><table>Before<div class=x>Moved</div><tr><td>A<td>B<tr><td>C</table>'
    + '<p><b>before<i>nested</b> after</i><p>left < right</bogus><div/><div data-note="a > b">last</div>'
    + '<svg><style>.a{fill: red}</style><![CDATA[<keep>]]><use xlink:href="#shape" /></svg>'
    + '<textarea>\r\n<tag> &lt;</textarea><noscript><a>No script</a></noscript></body></HTML>\r\n';
  const unit = migration(t, 'legacy', { 'src/page.htm': source }, {
    extraBoards: [{ project: 'Test', entrypoint: 'src/client.tsx', id: 'native' },
      { project: 'Test', entrypoint: 'src/page.htm', id: 'duplicate-view' }],
  });
  const { screen, pool, uses } = recipe(unit, 'src/page.htm');
  assert.ok(!JSON.stringify(screen).includes('fill: red'));
  assert.ok([...uses].some(id => pool[id].length === 1 && pool[id][0].includes('<![CDATA[<keep>]]>')));
  const report = readJson(path.join(unit.unit, 'report.json'));
  assert.equal(report.boards.length, 2);
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].entrypoint, 'src/client.tsx');
});

test('fails before writing output for unsupported selectors, truncated tags and invalid UTF-8', t => {
  const invalid = [
    ['selector', '<p>text</p>', [{ selector: 'main > .card', name: 'Unsupported' }], /selector/i],
    ['truncated', '<p>text</p><img src="unterminated', [], /eof-in-tag/i],
    ['encoding', Buffer.from([0xff]), [], /utf-8/i],
  ];
  for (const [name, source, selectors, error] of invalid) {
    const unit = migration(t, name, { 'src/good.html': '<p>ok</p>', 'src/bad.html': source }, { selectors });
    assert.notEqual(unit.result.status, 0);
    assert.match(unit.result.stderr, error);
    assert.ok(!existsSync(path.join(unit.unit, 'pool.json')));
    assert.ok(!existsSync(path.join(unit.unit, 'recipes')));
    assert.ok(!existsSync(path.join(unit.unit, 'report.json')));
  }
});
