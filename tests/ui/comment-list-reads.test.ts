import { afterEach, expect, test, vi } from "vitest";
import { DesignClient } from "../../src/ui/api.js";
import { readCommentPages } from "../../src/ui/commentListReads.js";

const scope = { workingCopyId: "wc-1", revision: "revision-1", epoch: 1 };
const hashA = `sha256:${"a".repeat(64)}`;
const hashB = `sha256:${"b".repeat(64)}`;

function activeReads(pages: { hash: string; count: number; nextCursor?: string }[]) {
  const cursors: (string | undefined)[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
    const { cursor } = JSON.parse(String(init?.body));
    const page = pages[cursors.length];
    if (!page) throw new Error("Unexpected comment page");
    cursors.push(cursor);
    return Response.json({ ok: true, data: {
      projectId: "project-1", workingCopyId: scope.workingCopyId, contentRevision: scope.revision,
      threads: [], warnings: [], coverage: { complete: true, known: 0, unknown: 0, warnings: [] },
      groupMembershipHash: page.hash, resolvedCount: page.count, nextCursor: page.nextCursor,
    } });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new DesignClient("synthetic-key", "https://control.example.test");
  const signal = new AbortController().signal;
  let sequence = 0;
  const read = readCommentPages(client, scope, "active", signal, () => ({ membershipAtRequest: 0, readSeq: ++sequence }));
  return { cursors, read };
}

afterEach(() => vi.unstubAllGlobals());

test("active pagination drops a continuation with a changed hash and starts with a fresh prefix", async () => {
  const { cursors, read } = activeReads([
    { hash: hashA, count: 1, nextCursor: "more" },
    { hash: hashB, count: 0 },
    { hash: hashB, count: 0, nextCursor: "more" },
    { hash: hashB, count: 0 },
  ]);
  const accepted = [];
  for await (const { page, restarted } of read) accepted.push([page.resolvedCount, restarted]);
  expect(accepted).toEqual([[1, false], [0, true], [0, false]]);
  expect(cursors).toEqual([undefined, "more", undefined, "more"]);
});

test("active pagination reports an error when every restarted pass changes membership", async () => {
  const { cursors, read } = activeReads(Array.from({ length: 3 }, () => [
    { hash: hashA, count: 1, nextCursor: "more" },
    { hash: hashB, count: 0 },
  ]).flat());
  const accepted: boolean[] = [];
  const collect = async () => {
    for await (const item of read) accepted.push(item.restarted);
  };
  await expect(collect()).rejects.toThrow("Список обсуждений изменился во время загрузки");
  expect(accepted).toEqual([false, true, true]);
  expect(cursors).toEqual([undefined, "more", undefined, "more", undefined, "more"]);
});
