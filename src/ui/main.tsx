import "./editorStyles.js";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { TooltipLayer } from "./TooltipLayer.js";
import { Toaster } from "./Toaster.js";
import { applyStoredUiTheme } from "./uiTheme.js";
import { CanvasOpening } from "./CanvasOpening.js";
import { installOverlayMotion } from "./overlay-motion.js";
import { syncOrcaTabUrl } from "./orcaBrowserContext.js";
import { StartupOpening } from "./StartupSplash.js";

syncOrcaTabUrl();
applyStoredUiTheme();
installOverlayMotion(document);
const root = document.getElementById("root");
if (root) createRoot(root).render(<StartupOpening><Toaster><CanvasOpening><App /></CanvasOpening><TooltipLayer /></Toaster></StartupOpening>);
