import { PreviewLeaseClient } from './usePreviewLease.js';
import type { TouchRecentInput } from "../contracts/recents.js";
import { useContext, useEffect } from "react";
import type { DesignClient } from "./api.js";
import type { MissingDesignSystemInfo } from "./ApiError.js";
import { CanvasLoading, CanvasTopologyStatus } from "./CanvasLoading.js";
import { CanvasOpeningDeadline } from "./CanvasOpening.js";
import { LinkedDiscussionOpeningContext } from "./linkedDiscussionOpening.js";
import type { OpenProject, WorkingCopy } from "./homeModels.js";
import { useProject } from "./useProject.js";
import { Workbench } from "./Workbench.js";

export interface ProjectOpenFailure {
  error: string;
  missingDesignSystem: MissingDesignSystemInfo | null;
}

/**
 * Owns project topology/comment/source-watch state inside the lazy Workbench chunk
 * so Home and standalone Design System routes never download or run Workbench hooks.
 */
export function ProjectWorkbenchRoute({
  client,
  copy,
  opened,
  accessLost,
  visibilityVersion,
  aclVersion,
  onProjects,
  onVisit,
  onOpenSystem,
  onProjectName,
  onOpenFailure,
}: {
  client: DesignClient;
  copy: WorkingCopy | null;
  opened: OpenProject | null;
  accessLost: boolean;
  visibilityVersion: number | undefined;
  aclVersion: number | string | undefined;
  onProjects: () => void;
  onOpenSystem: (systemId: string) => void;
  onVisit: (input: TouchRecentInput) => void;
  onProjectName: (workingCopyId: string, name: string) => void;
  onOpenFailure: (failure: ProjectOpenFailure) => void;
}) {
  const state = useProject(client, accessLost ? null : copy, accessLost ? null : opened);
  const project = state.project;
  const linkedOpening = useContext(LinkedDiscussionOpeningContext);
  const projectWorkingCopyId = project?.workingCopyId;
  const projectName = project?.manifest.name;

  useEffect(() => {
    if (projectWorkingCopyId && projectName) {
      onProjectName(projectWorkingCopyId, projectName);
    }
  }, [projectWorkingCopyId, projectName, onProjectName]);

  const targetWorkingCopyId = (copy ?? opened)?.workingCopyId;
  const hasUsableProject = Boolean(
    project &&
    project.workingCopyId === targetWorkingCopyId &&
    !accessLost &&
    (visibilityVersion === undefined || visibilityVersion === project.visibilityVersion),
  );

  useEffect(() => {
    // Only report an opening failure when no usable project is already mounted for this copy/visibility;
    // transient refresh failures after opening remain inside Workbench's normal error/retry surface.
    if (state.topologyStatus === "failed" && !accessLost && !hasUsableProject) {
      onOpenFailure({
        error: state.error,
        missingDesignSystem: state.missingDesignSystem,
      });
    }
  }, [state.topologyStatus, state.error, state.missingDesignSystem, accessLost, hasUsableProject, onOpenFailure]);

  if (hasUsableProject && project) {
    const deadline = linkedOpening?.workingCopyId === project.workingCopyId ? linkedOpening.deadline : undefined;
    return (
      <CanvasOpeningDeadline value={deadline}><CanvasTopologyStatus value={state.topologyStatus}>
        <PreviewLeaseClient value={client}><Workbench
          key={project.workingCopyId + ":" + (aclVersion ?? "")}
          client={client}
          project={project}
          state={state}
          onProjects={onProjects}
          onVisit={onVisit}
          onOpenSystem={onOpenSystem}
        /></PreviewLeaseClient>
      </CanvasTopologyStatus></CanvasOpeningDeadline>
    );
  }
  return <CanvasLoading onBack={onProjects} />;
}
