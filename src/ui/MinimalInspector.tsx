import { useEffect, useRef } from "react";
import type { DesignClient } from "./api.js";
import type { useProject } from "./useProject.js";
import type { useWorkbench } from "./useWorkbench.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import type { useScreenTransitions } from "./transitions/useScreenTransitions.js";
import { Button } from "./primitives.js";
import { AnnotationProperties } from "./AnnotationProperties.js";
import { AnnotationDetails } from "./AnnotationDetails.js";
import { ElementTransitionSection } from "./transitions/TransitionControl.js";
import { ElementProperties } from "./ElementProperties.js";
import { ArtboardPropertiesSection } from "./ArtboardPropertiesSection.js";
import { publicSandbox } from "./publicSandbox.js";
import type { LiveStyles } from "./useLiveInspection.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import type { useArtboardCommands } from "./useArtboardCommands.js";

interface Props {
  client: DesignClient;
  state: ReturnType<typeof useProject>;
  editor: ReturnType<typeof useWorkbench>;
  annotations: ReturnType<typeof useCanvasAnnotations>;
  liveStyles: LiveStyles | null;
  transitions: ReturnType<typeof useScreenTransitions>;
  onMoveArtboard: ReturnType<typeof useArtboardCommands>["move"];
}

export function MinimalInspector({
  client,
  state,
  editor,
  annotations,
  transitions,
  liveStyles,
  onMoveArtboard,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const closeRef = useRef<HTMLButtonElement>(null);
  const artboard = editor.artboard;

  useEffect(() => {
    const focusedArtboard = publicSandbox && document.activeElement?.matches(".frame-title, .canvas-nav-artboard-btn");
    if (editor.inspectorOpen && editor.panel === "inspect" && !focusedArtboard) {
      closeRef.current?.focus();
    }
  }, [editor.inspectorOpen, editor.panel]);

  return (
    <aside
      className="inspector-panel minimal-inspector"
      aria-label={t("inspectorPanel")}
      data-testid="minimal-inspector"
      data-canvas-overlay=""
    >
      <header className="minimal-panel-head">
        <h2>{t("propertiesTitle")}</h2>
        <Button
          ref={closeRef}
          variant="ghost"
          icon="close"
          aria-label={t("closePanel")}
          onClick={() => {
            editor.setInspectorOpen(false);
            document
              .querySelector<HTMLButtonElement>(`[aria-label="${t("propertiesTitle")}"]`)
              ?.focus();
          }}
        />
      </header>

      <div className="inspector-scroll minimal-inspector-body">
        {annotations.draft ? (
          annotations.readOnly ? (
            <AnnotationDetails value={annotations.draft} />
          ) : (
            <AnnotationProperties controller={annotations} />
          )
        ) : artboard && editor.node ? (
          <ElementProperties
            node={editor.nodes.find(({ id }) => id === editor.node?.id) ?? editor.node}
            liveStyles={liveStyles?.renderId === editor.current.record?.renderId ? liveStyles : null}
            transition={(
              <ElementTransitionSection
                key={editor.node.id}
                topology={state.topology}
                artboard={artboard}
                node={editor.node}
                ancestors={editor.nodes}
                selectionMeta={editor.selectionMeta}
                overrides={transitions.optimisticTransitions}
                canEdit={transitions.canEdit}
                busy={transitions.busy}
                error={transitions.error}
                onSave={transitions.saveTransition}
                onJump={transitions.jumpToTarget}
              />
            )}
          />
        ) : artboard ? (
          <ArtboardPropertiesSection
            client={client}
            key={artboard.id}
            state={state}
            artboard={artboard}
            onMove={onMoveArtboard}
          />
        ) : (
          <div className="minimal-inspector-empty">
            <strong>{t("selectElement")}</strong>
            <p>{t("selectArtboardHint")}</p>
          </div>
        )}
      </div>
    </aside>
  );
}
