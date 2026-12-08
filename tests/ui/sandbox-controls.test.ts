import { Button, IconButton } from "@helpra/ui/primitives";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { SetupCommand } from "../../src/sandbox/SetupCommand.js";
import { ButtonLink } from "../../src/ui/ButtonLink.js";
import { MotionTabs } from "../../src/ui/MotionSelection.js";

test.each(["primary", "secondary"] as const)("ButtonLink keeps the upstream %s Button appearance on an anchor", variant => {
  const button = renderToStaticMarkup(createElement(Button, { variant, size: "md" }));
  const link = renderToStaticMarkup(createElement(ButtonLink, { variant, href: "/details", target: "_blank", rel: "noopener noreferrer" }));
  expect(link).toMatch(/^<a\b[^>]*href="\/details"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
  const buttonClass = /\bclass="([^"]+)"/.exec(button)?.[1];
  expect(buttonClass).toBeTruthy();
  expect(/\bclass="([^"]+)"/.exec(link)?.[1]).toBe(buttonClass);
});

test("ButtonLink shares the compact primary Button appearance used by the star prompt", () => {
  const button = renderToStaticMarkup(createElement(Button, { variant: "primary", size: "sm" }));
  const link = renderToStaticMarkup(createElement(ButtonLink, { variant: "primary", size: "sm", href: "/repository" }));
  expect(/\bclass="([^"]+)"/.exec(link)?.[1]).toBe(/\bclass="([^"]+)"/.exec(button)?.[1]);
});

test("the accessible icon-only anchor shares IconButton appearance and icon markup", () => {
  const button = renderToStaticMarkup(createElement(IconButton, {
    variant: "ghost", size: "md", icon: "Icon", "aria-label": "GitHub",
  }));
  const link = renderToStaticMarkup(createElement(ButtonLink, {
    iconOnly: true, href: "/repository", "aria-label": "GitHub", "data-tooltip": "Star on GitHub",
  }, "Icon"));
  expect(link.match(/class="[^"]+"/g)).toEqual(button.match(/class="[^"]+"/g));
  expect(link).toContain('aria-hidden="true"');
  expect(link).toContain('data-tooltip="Star on GitHub"');
  expect(link).not.toContain("title=");
});

test("Quickstart provides an accessible tabpanel and a selectable setup command", () => {
  const markup = renderToStaticMarkup(createElement(MotionTabs, {
    items: [{ id: "local", label: "Local" }, { id: "server", label: "Self-hosted" }],
    activeTabId: "local",
    label: "Launch mode",
    panel: createElement(SetupCommand),
  }));
  expect(markup).toMatch(/<div\b(?=[^>]*role="tablist")(?=[^>]*aria-label="Launch mode")[^>]*>/);
  expect(markup).toContain('role="tabpanel"');
  expect(markup).toContain('aria-selected="true"');
  expect(markup).toContain("<code>npx @helpra/design</code>");
  expect(markup).toContain('aria-live="polite"');
});
