import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { TooltipLayer } from "./TooltipLayer.js";
import { applyStoredUiTheme } from "./uiTheme.js";

applyStoredUiTheme();
const root = document.getElementById("root");
if (root) createRoot(root).render(<><App /><TooltipLayer /></>);

import "./editorStyles.js";
