import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DesignClient, type ClientOperationName } from "../../src/ui/api.js";
import { ProjectPicker } from "../../src/ui/Entry.js";
import {
  dismissGitHubStarPrompt,
  gitHubStarPromptAvailable,
  gitHubStarPromptStatus,
  recordGitHubStarValueAction,
  registerGitHubStarVisit,
} from "../../src/ui/githubStarPrompt.js";

vi.mock("../../src/ui/useBridgePresence.js", () => ({ useBridgePresence: () => undefined }));

const storageKey = "helpra-design:github-star-prompt:v1";
const testKey = "helpra-design:github-star-prompt:test";
const now = Date.UTC(2026, 11, 2);
const twoWeeks = 14 * 24 * 60 * 60 * 1000;

function memoryStorage() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  };
}

function operationClient(operation: ClientOperationName) {
  const client = new DesignClient("", "http://127.0.0.1:4000");
  client.useIdentity({
    actor: "human", mode: "local", authMode: "trusted_local",
    previewOrigin: "http://127.0.0.1:4001", operations: [operation],
  });
  return client;
}

const saved = z.object({ saved: z.literal(true) });

describe("Home GitHub link", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["local", "external"] as const)("renders GitHub next to the IDE indicator in the %s header", (mode) => {
    vi.stubGlobal("location", new URL("http://127.0.0.1:4000/"));
    vi.stubGlobal("CSS", { supports: () => false });
    const client = new DesignClient("", "http://127.0.0.1:4000");
    client.useIdentity({
      actor: "human", mode, authMode: mode === "local" ? "trusted_local" : "external_session",
      previewOrigin: "http://127.0.0.1:4001", operations: [],
    });
    const noop = () => {};
    const markup = renderToStaticMarkup(createElement(ProjectPicker, {
      client, copies: [], projectNames: {}, now, starPromptAvailable: false,
      onSelect: noop, onOpenCanvas: noop, onOpenRecentCanvas: noop, onOpenRecentDesignSystem: noop,
      onAction: noop, onEditProject: noop, onRemoveProject: noop, onChangeProjectDs: noop,
      onDeleteCanvas: noop, onSignOut: noop,
      ...(mode === "external" ? { externalHome: { name: "Member", busy: false, admin: false } } : {}),
    }));

    expect(markup).not.toContain("<footer");
    const header = markup.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(header.match(/data-testid="ide-status-indicator"|aria-label="GitHub"|aria-label="Переключить на светлую тему"|data-testid="home-mcp-settings-btn"|aria-label="Язык интерфейса · RU"|data-testid="home-account-trigger"/g)).toEqual([
      'data-testid="ide-status-indicator"',
      'aria-label="GitHub"',
      'aria-label="Переключить на светлую тему"',
      'data-testid="home-mcp-settings-btn"',
      'aria-label="Язык интерфейса · RU"',
      ...(mode === "external" ? ['data-testid="home-account-trigger"'] : []),
    ]);
    const link = header.match(/<a\b[^>]*aria-label="GitHub"[^>]*>[\s\S]*?<\/a>/)?.[0];
    expect(link).toContain('href="https://github.com/HelpraDev/helpra-design"');
    expect(link).toContain('target="_blank"');
    expect(link).toContain('rel="noopener noreferrer"');
    expect(link).toContain('data-tooltip="Поставить звезду на GitHub"');
    expect(link).toContain("helpra-icon-button--ghost");
    expect(link).not.toMatch(/\btitle(?:=|>)/);
  });
});

describe("GitHub star prompt", () => {
  beforeEach(() => {
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("sessionStorage", memoryStorage());
    vi.stubGlobal("navigator", { webdriver: false });
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("counts one visit across reloads and unlocks the prompt in a new tab session", () => {
    registerGitHubStarVisit();
    registerGitHubStarVisit();
    expect(gitHubStarPromptStatus().visible).toBe(false);
    expect(localStorage.getItem(storageKey)).toContain('"sessionCount":1');

    vi.stubGlobal("sessionStorage", memoryStorage());
    registerGitHubStarVisit();
    expect(gitHubStarPromptStatus().visible).toBe(true);
    expect(localStorage.getItem(storageKey)).toContain('"sessionCount":2');
  });

  it("remembers a useful action from the first session", () => {
    registerGitHubStarVisit();
    recordGitHubStarValueAction("local");
    expect(gitHubStarPromptStatus().visible).toBe(true);
    expect(localStorage.getItem(storageKey)).toContain('"hasValueAction":true');
  });

  it.each<{ name: ClientOperationName; input: object; qualifies: boolean }>([
    { name: "design_create_artboard", input: {}, qualifies: true },
    { name: "design_duplicate_artboard", input: {}, qualifies: true },
    { name: "design_create_comment", input: {}, qualifies: true },
    { name: "design_reply_comment", input: { body: "New reply" }, qualifies: true },
    { name: "design_reply_comment", input: { editMessageId: "old" }, qualifies: false },
    { name: "design_open_project", input: {}, qualifies: false },
  ])("uses successful $name with $input as a value action only when intended", async ({ name, input, qualifies }) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ok: true, data: { saved: true } })));
    await operationClient(name).operation(name, input, saved);
    expect(gitHubStarPromptStatus().visible).toBe(qualifies);
  });

  it("ignores failed or invalid results from a value operation", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: false, error: { code: "source_conflict", message: "Conflict" } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true, data: {} })));
    const client = operationClient("design_create_artboard");
    await expect(client.operation("design_create_artboard", {}, saved)).rejects.toMatchObject({ code: "source_conflict" });
    await expect(client.operation("design_create_artboard", {}, saved)).rejects.toMatchObject({ code: "invalid_response" });
    expect(gitHubStarPromptStatus().visible).toBe(false);
  });

  it.each(["star", "close"] as const)("hides the prompt permanently after %s", (action) => {
    recordGitHubStarValueAction("local");
    expect(gitHubStarPromptStatus().visible).toBe(true);
    dismissGitHubStarPrompt(action);
    expect(localStorage.getItem(storageKey)).toContain('"dismissedPermanent":true');

    vi.setSystemTime(now + twoWeeks * 2);
    vi.stubGlobal("sessionStorage", memoryStorage());
    registerGitHubStarVisit();
    recordGitHubStarValueAction("local");
    expect(gitHubStarPromptStatus().visible).toBe(false);
  });

  it.each(["later", "close"] as const)("snoozes once for exactly 14 days then dismisses on %s", (action) => {
    recordGitHubStarValueAction("local");
    dismissGitHubStarPrompt("later");
    dismissGitHubStarPrompt("later"); // A stale card in another tab must not consume the reminder.
    expect(localStorage.getItem(storageKey)).toContain('"snoozeCount":1');
    expect(gitHubStarPromptStatus()).toEqual({ visible: false, wakeAt: now + twoWeeks });

    vi.setSystemTime(now + twoWeeks - 1);
    expect(gitHubStarPromptStatus().visible).toBe(false);
    vi.setSystemTime(now + twoWeeks);
    expect(gitHubStarPromptStatus().visible).toBe(true);
    dismissGitHubStarPrompt(action);
    vi.setSystemTime(now + twoWeeks * 2);
    expect(gitHubStarPromptStatus()).toEqual({ visible: false });
    expect(localStorage.getItem(storageKey)).toContain('"dismissedPermanent":true');
  });

  it("suppresses webdriver unless the test opts in explicitly", () => {
    vi.stubGlobal("navigator", { webdriver: true });
    expect(gitHubStarPromptAvailable("local", false)).toBe(false);
    recordGitHubStarValueAction("local");
    expect(localStorage.getItem(storageKey)).toBeNull();
    localStorage.setItem(testKey, "true");
    expect(gitHubStarPromptAvailable("local", false)).toBe(true);
    expect(gitHubStarPromptAvailable("external", false)).toBe(false);
    expect(gitHubStarPromptAvailable("local", false, true)).toBe(false);
  });

  it("allows local users and external instance admins, and excludes Sandbox", () => {
    expect(gitHubStarPromptAvailable("local", false)).toBe(true);
    expect(gitHubStarPromptAvailable("external", true)).toBe(true);
    expect(gitHubStarPromptAvailable("external", false)).toBe(false);
    expect(gitHubStarPromptAvailable("external", true, true)).toBe(false);
    expect(gitHubStarPromptAvailable("remote", true)).toBe(false);
    expect(gitHubStarPromptAvailable("server", true)).toBe(false);
    expect(gitHubStarPromptAvailable(undefined, true)).toBe(false);
  });

  it("keeps Home usable when storage is inaccessible or malformed", () => {
    localStorage.setItem(storageKey, "{");
    expect(gitHubStarPromptStatus().visible).toBe(false);
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("storage unavailable"); },
    });
    expect(() => registerGitHubStarVisit()).not.toThrow();
    expect(() => dismissGitHubStarPrompt("close")).not.toThrow();
    expect(gitHubStarPromptStatus().visible).toBe(false);
  });
});
