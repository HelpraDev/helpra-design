import "./zodJitless.js";
import "../ui/editorStyles.js";
import "../ui/external/accountStyles.js";
import { createRoot } from "react-dom/client";
import { installPreviewRuntime } from "../render/runtime.js";
import { TooltipLayer } from "../ui/TooltipLayer.js";
import { Toaster } from "../ui/Toaster.js";
import { CanvasOpening } from "../ui/CanvasOpening.js";
import { StartupOpening, StartupReady } from "../ui/StartupSplash.js";
import { applyStoredUiTheme } from "../ui/uiTheme.js";
import { currentLanguage, setLanguage } from "../ui/workbenchI18n.js";
import { installOverlayMotion } from "../ui/overlay-motion.js";
import { previewBackground } from "./artboardBackground.js";
import { Landing } from "./Landing.js";
import { createLandingHomeReadiness, listenForLandingHomePreferences, useReportLandingHomeReady } from "./landingHomeReadiness.js";
import { SketchPreview } from "./SketchPreview.js";
import { SandboxApp } from "./SandboxApp.js";
import { SandboxClient } from "./SandboxClient.js";
import { SandboxAdminPreview } from "./admin/SandboxSettings.js";
import { adminScreen } from "./admin/screens.js";
import "./sandbox.css";

const url = new URL(location.href);
const query = url.searchParams;
const rootElement = document.documentElement;
const page = rootElement.dataset.sandbox;
const renderId = query.get("render");
const channelId = query.get("channel");
const preview = page !== "editor" && window.parent !== window && Boolean(renderId && channelId);
const embeddedHome = page === "landing-home";
const homeExample = embeddedHome || (page === "preview" && query.get("example") === "home");
const landingHome = page === "landing" ? createLandingHomeReadiness() : undefined;
const view = homeExample ? "home" : page === "preview" && preview ? query.get("view") : undefined;
const screen = view === "admin" ? adminScreen(query.get("screen")) : undefined;
const language = embeddedHome ? rootElement.lang : query.get("lang");

applyStoredUiTheme();
setLanguage((page !== "editor" && (language === "en" || language === "ru")) ? language : currentLanguage("en"));
if (homeExample && window.parent !== window) listenForLandingHomePreferences();

if (preview && renderId && channelId) {
  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== url.origin || event.data?.type !== "sandbox-preview-language") return;
    const language = event.data.language;
    if (language === "en" || language === "ru") setLanguage(language);
  });
  Object.assign(window, { __HELPRA_SCENARIO_READY__: true });
  installPreviewRuntime({
    renderId, channelId, controlOrigin: url.origin,
    scenario: query.get("scenario") ?? "default", sources: {},
  }, landingHome?.ready);
}

function HomeExample({ client }: { client: SandboxClient }) {
  useReportLandingHomeReady();
  return <SandboxApp client={client} view="home" />;
}

function sandboxSurface() {
  if (landingHome) return <Landing homeReadiness={landingHome} />;
  if (page === "preview" && !screen && view !== "home" && view !== "system" && view !== "sketch") {
    document.documentElement.dataset.sandboxEmptyArtboard = "";
    document.documentElement.style.backgroundColor = previewBackground(query.get("background"));
    return null;
  }
  const client = new SandboxClient();
  if (homeExample) return <HomeExample client={client} />;
  if (screen) return <SandboxAdminPreview client={client} screen={screen} />;
  if (view === "sketch") return <><StartupReady /><SketchPreview client={client} /></>;
  return <SandboxApp client={client} view={view === "home" || view === "system" ? view : "editor"} />;
}

const root = document.getElementById("root");
const app = root && sandboxSurface();
if (root && app) {
  installOverlayMotion(document);
  createRoot(root).render(<StartupOpening><Toaster><CanvasOpening>{app}</CanvasOpening><TooltipLayer /></Toaster></StartupOpening>);
}
