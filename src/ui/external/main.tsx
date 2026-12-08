import "../editorStyles.js";
import "./accountStyles.js";
import { createRoot } from "react-dom/client";
import { applyStoredUiTheme } from "../uiTheme.js";
import { initializeLanguage } from "../workbenchI18n.js";
import { ExternalEntry } from "./Entry.js";
import { TooltipLayer } from "../TooltipLayer.js";
import { Toaster } from "../Toaster.js";
import { CanvasOpening } from "../CanvasOpening.js";
import { installOverlayMotion } from "../overlay-motion.js";
import { syncExternalRouteUrl } from "./navigation.js";
import { StartupOpening } from "../StartupSplash.js";

syncExternalRouteUrl();
applyStoredUiTheme(matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
initializeLanguage(navigator.language.toLowerCase().startsWith("ru") ? "ru" : "en");
installOverlayMotion(document);
const root = document.getElementById("root");
if (root) createRoot(root).render(<StartupOpening><Toaster><CanvasOpening><ExternalEntry /></CanvasOpening><TooltipLayer /></Toaster></StartupOpening>);
