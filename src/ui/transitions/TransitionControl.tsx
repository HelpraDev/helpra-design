import { Button as UiButton } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import { useRef, useState } from "react";
import type { Artboard } from "../../contracts/project.js";
import type { ScreenTransition } from "../../contracts/screen-transition.js";
import type { DomNode } from "../../contracts/render.js";
import type { Topology } from "../models.js";
import { IconButton, Button, Icon } from "../primitives.js";
import { TransitionPickerPopover } from "./TransitionPickerPopover.js";
import {
  artboardLocationLabel,
  frameTransitions,
  resolveSelectedNodeTransition,
  type SelectionTransitionMeta,
  type TransitionOverrides,
} from "./transitionUtils.js";
import type { SaveTransitionRequest } from "./useScreenTransitions.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import "./transitions.css";

export function ElementTransitionSection({
  topology,
  artboard,
  node,
  ancestors,
  selectionMeta,
  overrides,
  canEdit,
  busy,
  error,
  onSave,
  onJump,
}: {
  topology: Topology;
  artboard: Artboard;
  node: DomNode;
  ancestors: readonly DomNode[];
  selectionMeta?: SelectionTransitionMeta | null;
  overrides?: TransitionOverrides;
  canEdit: boolean;
  busy: boolean;
  error: string;
  onSave: (request: SaveTransitionRequest) => Promise<boolean>;
  onJump: (sourceArtboardId: string, targetArtboardId: string) => boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const [pickerOpen, setPickerOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const list = frameTransitions(artboard, overrides);
  const explicit = resolveSelectedNodeTransition(list, node, ancestors, selectionMeta);
  const declarativeTargetId = !explicit ? selectionMeta?.declarativeTarget : undefined;
  const activeTargetId = explicit?.targetArtboardId ?? declarativeTargetId ?? null;
  const targetBoard = activeTargetId
    ? topology.artboards.find(({ value }) => value.id === activeTargetId)?.value
    : undefined;
  const targetLocation = activeTargetId ? artboardLocationLabel(topology, activeTargetId) : "";

  const canTarget = Boolean(explicit || node.nodeId || selectionMeta?.selector);

  function saveTarget(targetArtboardId: string) {
    if (!canTarget) return;
    const nodeId = explicit?.nodeId ?? node.nodeId;
    const instanceId = explicit?.nodeId ? explicit.instanceId : node.nodeId ? node.instanceId : undefined;
    const selector = !nodeId ? (explicit?.selector ?? selectionMeta?.selector) : undefined;
    void onSave({
      artboardId: artboard.id,
      ...(explicit ? { transitionId: explicit.id } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(selector ? { selector } : {}),
      targetArtboardId,
    });
  }

  function removeCurrent() {
    if (!explicit) return;
    void onSave({
      artboardId: artboard.id,
      transitionId: explicit.id,
      ...(explicit.nodeId ? { nodeId: explicit.nodeId } : {}),
      ...(explicit.instanceId ? { instanceId: explicit.instanceId } : {}),
      ...(explicit.selector ? { selector: explicit.selector } : {}),
      targetArtboardId: null,
    });
  }

  return (
    <div className="transition-section" data-testid="element-transition-section">
      <div className="transition-section-head">
        <span className="eyebrow">{t("clickTransition")}</span>
        {declarativeTargetId && <span className="transition-source-tag">{t("transitionFromHtml")}</span>}
      </div>

      {activeTargetId ? (
        <div className="transition-card">
          <div className="transition-card-target">
            <span className="transition-card-arrow" aria-hidden="true">
              <Icon name="arrowRight" size={14} />
            </span>
            <div className="transition-card-names">
              <strong className="truncate">
                {targetBoard?.name ?? activeTargetId}
              </strong>
              {targetLocation && <small className="truncate">{targetLocation}</small>}
              {!targetBoard && <small className="transition-missing">{t("transitionScreenMissing")}</small>}
            </div>
          </div>
          <div className="transition-card-actions">
            {targetBoard && (
              <Button
                variant="ghost"
                icon="arrowRight"
                className="transition-action-btn"
                data-tooltip={t("jumpToTransitionTarget")}
                onClick={() => onJump(artboard.id, targetBoard.id)}
              >
                {t("jumpToScreen")}
              </Button>
            )}
            {canEdit && canTarget && (
              <Button
                ref={triggerRef}
                variant="ghost"
                className="transition-action-btn"
                aria-expanded={pickerOpen}
                aria-haspopup="dialog"
                onClick={() => setPickerOpen((open) => !open)}
              >
                {t(explicit ? "changeTransition" : "overrideTransition")}
              </Button>
            )}
            {canEdit && explicit && (
              <Button
                variant="ghost"
                icon="trash"
                className="transition-action-icon"
                aria-label={t("removeTransition")}
                data-tooltip={t("removeTransition")}
                onClick={removeCurrent}
              />
            )}
          </div>
          <p className="transition-hint">
            {t("clickTransitionHint")}
          </p>
        </div>
      ) : canEdit && canTarget ? (
        <Button
          ref={triggerRef}
          variant="default"
          icon="link"
          className="full-width transition-choose-btn"
          aria-expanded={pickerOpen}
          aria-haspopup="dialog"
          onClick={() => setPickerOpen((open) => !open)}
        >
          <span>{t("chooseTransition")}</span>
        </Button>
      ) : (
        <p className="muted">{t("noTransition")}</p>
      )}

      {error && (
        <p className="transition-error" role="alert">
          {error}
        </p>
      )}

      {pickerOpen && triggerRef.current && (
        <TransitionPickerPopover
          topology={topology}
          currentArtboardId={artboard.id}
          selectedTargetId={activeTargetId}
          trigger={triggerRef.current}
          busy={busy}
          onChoose={saveTarget}
          onRemove={explicit ? removeCurrent : undefined}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}

export function ArtboardTransitionsSection({
  topology,
  artboard,
  overrides,
  canEdit,
  onSave,
  onJump,
}: {
  topology: Topology;
  artboard: Artboard;
  overrides?: TransitionOverrides;
  canEdit: boolean;
  onSave: (request: SaveTransitionRequest) => Promise<boolean>;
  onJump: (sourceArtboardId: string, targetArtboardId: string) => boolean;
}) {
  const list: readonly ScreenTransition[] = frameTransitions(artboard, overrides);
  if (!list.length) return null;

  return (
    <section className="panel-section artboard-transitions-list" aria-label={localized("Переходы экрана")}>
      <div className="transition-section-head">
        <span className="eyebrow">{localized("Переходы экрана")}</span>
        <small className="muted">{list.length}</small>
      </div>
      <ul className="transition-summary-rows">
        {list.map((transition) => {
          const targetBoard = topology.artboards.find(
            ({ value }) => value.id === transition.targetArtboardId,
          )?.value;
          const triggerLabel =
            transition.label || transition.nodeId || transition.selector || transition.id;
          return (
            <li key={transition.id} className="transition-summary-row">
              <UiButton variant="ghost" size="sm"
                type="button"
                className="transition-summary-jump"
                disabled={!targetBoard}
                data-tooltip={
                  targetBoard
                    ? localized("Перейти к «%1»", targetBoard.name)
                    : localized("Целевой экран не найден")
                }
                onClick={() => targetBoard && onJump(artboard.id, targetBoard.id)}
              >
                <span className="transition-summary-trigger truncate">{triggerLabel}</span>
                <span className="transition-summary-target truncate">
                  → {targetBoard?.name ?? transition.targetArtboardId}
                </span>
              </UiButton>
              {canEdit && (
                <IconButton size="sm"
                  type="button"
                  className="transition-summary-delete"
                  aria-label={localized("Удалить переход %1", triggerLabel)}
                  data-tooltip={localized("Удалить переход")}
                  onClick={() =>
                    void onSave({
                      artboardId: artboard.id,
                      transitionId: transition.id,
                      targetArtboardId: null,
                    })
                  } icon={<Icon name="close" size={12} />} />
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
