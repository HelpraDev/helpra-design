import type { OpenProject } from "./models.js";
import type { DesignClient } from "./api.js";
import type { PreviewContext } from "./Preview.js";
import type { useProject } from "./useProject.js";
import type { useWorkbench } from "./useWorkbench.js";

export type WorkbenchProjectState = ReturnType<typeof useProject>;
export type WorkbenchEditor = ReturnType<typeof useWorkbench>;

export interface WorkbenchProject {
  client: DesignClient;
  project: OpenProject;
}

export interface DetachedCommentTarget {
  body?: string;
  id?: string;
  pick?: PreviewContext["commentPick"];
  regionScreenshot?: boolean;
  scroll: PreviewContext["scroll"];
  target: NonNullable<WorkbenchEditor["target"]>;
  record: NonNullable<WorkbenchEditor["current"]["record"]>;
}
