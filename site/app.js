// Helpra Design — design.helpra.app
// Zero external dependencies, zero innerHTML, strict CSP compatible.

const THEME_STORAGE_KEY = "helpra-design-theme";
const colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");

function readStoredTheme() {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : null;
  } catch {
    return null;
  }
}

function writeStoredTheme(theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

function resolveInitialTheme() {
  const param = new URLSearchParams(window.location.search).get("theme");
  if (param === "light" || param === "dark") return param;
  const stored = readStoredTheme();
  if (stored) return stored;
  return colorSchemeQuery.matches ? "dark" : "light";
}

const themeToggle = document.querySelector("#theme-toggle");

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  if (!themeToggle) return;
  const next = theme === "dark" ? "light" : "dark";
  const label = next === "light" ? "Switch to light theme" : "Switch to dark theme";
  themeToggle.setAttribute("aria-label", label);
  themeToggle.setAttribute("title", label);
  themeToggle.setAttribute("aria-pressed", String(theme === "dark"));
}

applyTheme(resolveInitialTheme());

themeToggle?.addEventListener("click", () => {
  const current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const next = current === "dark" ? "light" : "dark";
  writeStoredTheme(next);
  applyTheme(next);
});

colorSchemeQuery.addEventListener("change", event => {
  const param = new URLSearchParams(window.location.search).get("theme");
  if (param === "light" || param === "dark") return;
  if (readStoredTheme()) return;
  applyTheme(event.matches ? "dark" : "light");
});

// ---- Header alpha-dissolve on scroll ----
const scrollRegion = document.querySelector("#site-scroll");
const syncScrollFade = () => {
  if (!scrollRegion) return;
  scrollRegion.classList.toggle("is-scrolled", scrollRegion.scrollTop > 0);
};
scrollRegion?.addEventListener("scroll", syncScrollFade, { passive: true });
syncScrollFade();

// ---- Toast helper (strictly textContent, zero innerHTML) ----
let toastTimer;

function showToast(message) {
  const region = document.querySelector(".helpra-toast-region");
  if (!region) return;
  const card = document.createElement("div");
  const title = document.createElement("strong");
  card.className = "helpra-toast helpra-toast--info";
  title.className = "helpra-toast__title";
  title.textContent = message;
  card.append(title);
  region.replaceChildren(card);
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => card.remove(), 3500);
}

// ---- Clipboard helper with fallback ----
function copyFromSelection(text) {
  const focused = document.activeElement;
  const field = document.createElement("textarea");
  field.className = "helpra-visually-hidden";
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus();
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to selection copy below.
  }
  try {
    return copyFromSelection(text);
  } catch {
    return false;
  }
}

// ---- Quickstart Local | Self-hosted tabs ----
const launchModes = {
  local: {
    badge: "Node.js 24+ · stdio MCP",
    instruction: "Start the editor and local MCP server in one command via npm:",
    command: "npx @helpra/design",
    showCode: true
  },
  server: {
    badge: "Optional · Self-hosted",
    instruction: "Local mode is the primary workflow today. Deploying on a server is completely optional:",
    note: "If you want, you can deploy and configure Helpra Design on your own server from the GitHub source. OAuth and turnkey remote sign-in are planned for upcoming releases.",
    showCode: false
  }
};

const launchCode = document.querySelector("#launch-code");
const launchCodeWrap = document.querySelector("#launch-code-wrap");
const launchServerNote = document.querySelector("#launch-server-note");
const launchServerText = document.querySelector("#launch-server-text");
const launchLocalHint = document.querySelector("#launch-local-hint");
const launchInstruction = document.querySelector("#launch-instruction");
const launchBadge = document.querySelector("#launch-env-badge");
const launchPanel = document.querySelector("#launch-panel");
const tabList = document.querySelector('[role="tablist"]');

if (tabList) {
  const tabs = Array.from(tabList.querySelectorAll('[role="tab"]'));
  const selectTab = (tab, shouldFocus = false) => {
    const mode = launchModes[tab.dataset.launch];
    if (!mode) return;
    for (const item of tabs) {
      const active = item === tab;
      item.classList.toggle("is-active", active);
      item.setAttribute("aria-selected", String(active));
      item.tabIndex = active ? 0 : -1;
    }
    if (launchInstruction) launchInstruction.textContent = mode.instruction;
    if (launchBadge) launchBadge.textContent = mode.badge;
    launchPanel?.setAttribute("aria-labelledby", tab.id);
    if (launchCodeWrap) launchCodeWrap.hidden = !mode.showCode;
    if (launchServerNote) launchServerNote.hidden = mode.showCode;
    if (launchLocalHint) launchLocalHint.hidden = !mode.showCode;
    if (mode.command && launchCode) launchCode.textContent = mode.command;
    if (mode.note && launchServerText) launchServerText.textContent = mode.note;
    if (shouldFocus) tab.focus();
  };

  tabList.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target.closest('[role="tab"]') : null;
    if (target) selectTab(target);
  });

  tabList.addEventListener("keydown", event => {
    const index = tabs.indexOf(event.target);
    if (index < 0) return;
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const nextTab = step !== undefined
      ? tabs[(index + step + tabs.length) % tabs.length]
      : { Home: tabs[0], End: tabs.at(-1) }[event.key];
    if (!nextTab) return;
    event.preventDefault();
    selectTab(nextTab, true);
  });

  if (tabs[0]) selectTab(tabs[0]);
}

// ---- Copy launch command ----
const copyButton = document.querySelector("#copy-launch");
const copyButtonLabel = document.querySelector("#copy-launch-label");
let copyResetTimer;

copyButton?.addEventListener("click", async () => {
  const command = launchCode?.textContent?.trim() ?? "npx @helpra/design";
  const ok = await copyText(command);
  if (ok) {
    if (copyButtonLabel) copyButtonLabel.textContent = "Copied";
    window.clearTimeout(copyResetTimer);
    copyResetTimer = window.setTimeout(() => {
      if (copyButtonLabel) copyButtonLabel.textContent = "Copy";
    }, 2000);
    showToast("Command copied");
  } else {
    showToast("Select and copy the command manually");
  }
});

// ---- Interactive Hero Preview & Bento Controls ----
const heroSendAgent = document.querySelector("#hero-send-agent");
const heroAgentSelect = document.querySelector("#hero-agent-select");
heroSendAgent?.addEventListener("change", () => {
  heroAgentSelect?.classList.toggle("is-muted", !heroSendAgent.checked);
});

document.querySelector("#hero-comment-send")?.addEventListener("click", () => {
  const message = heroSendAgent?.checked
    ? "Comment sent to Design reviewer"
    : "Comment saved on canvas";
  showToast(message);
});

const toolbarButtons = Array.from(document.querySelectorAll("[data-preview-tool]"));
for (const btn of toolbarButtons) {
  btn.addEventListener("click", () => {
    for (const item of toolbarButtons) {
      const selected = item === btn;
      item.classList.toggle("is-selected", selected);
      item.setAttribute("aria-pressed", String(selected));
    }
  });
}

const refSwitch = document.querySelector("#bento-ref-switch");
const refBadge = document.querySelector("#bento-ref-badge");
refSwitch?.addEventListener("click", () => {
  const next = refSwitch.getAttribute("aria-checked") !== "true";
  refSwitch.setAttribute("aria-checked", String(next));
  if (refBadge) {
    refBadge.textContent = next ? "Canonical" : "Standard";
    refBadge.dataset.tone = next ? "accent" : "neutral";
  }
});
