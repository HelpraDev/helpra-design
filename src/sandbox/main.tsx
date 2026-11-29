import { createRoot } from "react-dom/client";
import { installPreviewRuntime } from "../render/runtime.js";
import { ContextMenuProvider } from "../ui/ContextMenu.js";
import { HomeHeaderAccessory } from "../ui/Entry.js";
import { Session } from "../ui/Session.js";
import { TooltipLayer } from "../ui/TooltipLayer.js";
import { applyStoredUiTheme } from "../ui/uiTheme.js";
import { currentLanguage, setLanguage, useWorkbenchLanguage } from "../ui/workbenchI18n.js";
import { previewBackground } from "./artboardBackground.js";
import { HomeIdePreview } from "./HomeIdePreview.js";
import { SketchPreview } from "./SketchPreview.js";
import { SandboxClient } from "./SandboxClient.js";
import "../ui/editorStyles.js";
import "./sandbox.css";

const url = new URL(location.href);
const renderId = url.searchParams.get("render");
const channelId = url.searchParams.get("channel");
const preview = window.parent !== window && Boolean(renderId && channelId);
const view = url.searchParams.get("view");
const previewView = preview ? (view === "home" || view === "system" || view === "sketch" ? view : "empty") : undefined;

if (preview && renderId && channelId) {
  const theme = url.searchParams.get("theme");
  document.documentElement.dataset.theme = theme === "light" ? "light" : "dark";
  if (previewView === "empty" && document.getElementById("root")) {
    document.documentElement.dataset.sandboxEmptyArtboard = "";
    document.documentElement.style.backgroundColor = previewBackground(url.searchParams.get("background"));
  }
  Object.assign(window, { __HELPRA_SCENARIO_READY__: true });
  installPreviewRuntime({
    renderId, channelId, controlOrigin: url.origin,
    scenario: url.searchParams.get("scenario") ?? "default", sources: {},
  });
} else {
  applyStoredUiTheme();
}

setLanguage(currentLanguage("en"));

function SandboxApp({ client, view }: { client: SandboxClient; view: "home" | "system" | "editor" }) {
  useWorkbenchLanguage();
  return (
    <ContextMenuProvider>
      <HomeHeaderAccessory value={view === "home" ? <HomeIdePreview /> : null}>
        <Session client={client} copies={[client.copy]} onSignOut={() => undefined} sandboxView={view} />
      </HomeHeaderAccessory>
      <TooltipLayer />
    </ContextMenuProvider>
  );
}

const root = document.getElementById("root");
if (root && previewView !== "empty") {
  createRoot(root).render(previewView === "sketch" ? <SketchPreview /> : <SandboxApp client={new SandboxClient()} view={previewView ?? "editor"} />);
}
