import { readFile } from "node:fs/promises";
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { artboardSchema } from "../../src/contracts/project.js";
import { DesignClient } from "../../src/ui/api.js";
import { InlineApprovalPopover } from "../../src/ui/approvals/InlineApprovalPopover.js";
import type { InlineApproval } from "../../src/ui/approvals/useInlineApproval.js";

vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});
vi.mock("react-dom", async importOriginal => {
  const reactDom = await importOriginal<typeof import("react-dom")>();
  return { ...reactDom, createPortal: (children: unknown) => children };
});
vi.mock("@helpra/ui/primitives", async importOriginal => {
  const primitives = await importOriginal<typeof import("@helpra/ui/primitives")>();
  return { ...primitives, useAnchoredOverlay: () => ({ container: {}, modalOwner: undefined }) };
});
vi.mock("../../src/ui/agentDelivery.js", async importOriginal => {
  const agent = await importOriginal<typeof import("../../src/ui/agentDelivery.js")>();
  return { ...agent, useAgentDelivery: (...args: Parameters<typeof agent.useAgentDelivery>) => ({
    ...agent.useAgentDelivery(...args),
    available: true,
    checked: true,
    prepareSend: () => ({ version: 1, destination: { ideId: "fixture-agent", targetRef: "fixture-thread" } }),
  }) };
});

afterEach(() => vi.unstubAllGlobals());

it("renders photo, agent dot, and send controls in one footer for inline rework", async () => {
  vi.stubGlobal("CSS", { supports: () => false });
  const artboard = artboardSchema.parse(JSON.parse(await readFile(new URL(
    "../../examples/demo-project/canvases/landing/pages/main/artboards/desktop/artboard.json", import.meta.url,
  ), "utf8")));
  artboard.approval = { status: "needs_rework", updatedAt: "2026-01-01T00:00:00.000Z" };
  const client = new DesignClient("synthetic", "http://127.0.0.1:4444");
  vi.spyOn(client, "can").mockImplementation(name => name === "design_upload_review_attachment");
  const menu: InlineApproval = {
    id: "approval", anchor: null, dismiss: vi.fn(), toggle: vi.fn(),
    controls: {
      canEdit: true, canManageQueue: true, busy: false, error: "", workingCopyId: "demo",
      client, clearError: vi.fn(), setStatus: vi.fn(), saveNoteWithDelivery: vi.fn(),
      displayItems: new Map(), statuses: undefined,
      cancelAdvanceForInlineDraft: vi.fn(), trackInlineDraft: vi.fn(), approvalWriteFor: vi.fn(),
    },
  };
  vi.mocked(useState).mockReturnValueOnce([{ choice: "needs_rework", text: "Поправить отступы", ready: true }, vi.fn()]);
  const html = renderToStaticMarkup(createElement(InlineApprovalPopover, {
    artboard, trigger: new EventTarget() as HTMLButtonElement, menu,
  }));
  expect(html).toContain('placeholder="Что поправить?"');
  const footer = html.match(/class="comment-composer-footer"[\s\S]*?<\/form>/)?.[0];
  expect(footer).toContain('data-testid="review-attach-button"');
  expect(footer).toContain(">Фото<");
  expect(footer).toContain("ide-status-dot-btn");
  expect(footer).toContain(">Отправить<");
  expect(footer).toContain('aria-label="Способ отправки"');
  expect(html).not.toMatch(/type="checkbox"|agent-target-label|<select/);
});
