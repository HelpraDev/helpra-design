import { Button, FloatingPill } from "@helpra/ui/primitives";
import { Icon } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function CanvasBreadcrumb({ projectName, canvasName, pageName, annotationsOmitted, open, hidden, onToggle }: {
  projectName: string;
  canvasName: string | undefined;
  pageName: string;
  annotationsOmitted?: boolean;
  open: boolean;
  hidden?: boolean;
  onToggle: (open: boolean) => void;
}) {
  const { t } = useWorkbenchLanguage();
  const annotationWarning = annotationsOmitted ? t("pageAnnotationsOmitted") : undefined;

  return (
    <FloatingPill surface="float" elevation="lift" className="canvas-breadcrumb"
      data-testid="canvas-breadcrumb" inert={hidden || undefined}>
      <Button variant="ghost" size="sm" className="canvas-breadcrumb-trigger" aria-label={t("canvasAndPage")}
        data-tooltip={annotationWarning} aria-description={annotationWarning}
        aria-expanded={open} onClick={event => {
          if (event.detail < 2) onToggle(!open);
        }}>
        <span className="breadcrumb-parents">
          <span className="breadcrumb-project truncate">{projectName}</span>
          {canvasName !== undefined && (
            <>
              <span className="breadcrumb-sep" aria-hidden="true"><Icon name="arrow" size={11} /></span>
              <span className="breadcrumb-canvas truncate">{canvasName}</span>
            </>
          )}
        </span>
        <span className="breadcrumb-sep" aria-hidden="true"><Icon name="arrow" size={11} /></span>
        <strong className="breadcrumb-page truncate">{pageName}</strong>
        {annotationsOmitted && <Icon name="info" size={14} />}
        <span className="chooser-chevron"><Icon name="arrow" size={11} /></span>
      </Button>
    </FloatingPill>
  );
}
