import { browserUuid } from '../shared/browser-uuid.js';
import { localized } from "./localizedCopy.js";
import { useEffect, useRef, useState } from "react";
import type {
  AnnotationMutationInput,
  AnnotationPatch,
  AnnotationValue,
  CanvasAnnotation,
} from "../contracts/annotations.js";
import { DesignClient, errorMessage } from "./api.js";
import { ApiError } from "./ApiError.js";
import {
  annotationMutationSchema,
  type OpenProject,
  type Topology,
} from "./models.js";

interface Selection {
  pageId: string;
  id: string;
}
interface Editor {
  pageId: string;
  selection: Selection | null;
  baseRevision: string;
  original: AnnotationValue;
  draft: AnnotationValue;
  editing: boolean;
}
interface Pending extends Selection {
  kind: AnnotationMutationInput["kind"];
  baseRevision: string;
  editing: boolean;
  refreshed: boolean;
}
type MoveBase = Pick<Editor, "baseRevision" | "original">;

function valueOf(value: CanvasAnnotation): AnnotationValue {
  const common = {
    position: value.position,
    width: value.width,
    text: value.text,
    fontSize: value.fontSize,
    weight: value.weight,
    italic: value.italic,
    textColor: value.textColor,
  };
  return value.kind === "note"
    ? { ...common, kind: "note", noteFill: value.noteFill }
    : { ...common, kind: "text" };
}
function changed(editor: Editor): boolean {
  return (
    !editor.selection ||
    JSON.stringify(editor.original) !== JSON.stringify(editor.draft)
  );
}
function changedPatch(editor: Editor): AnnotationPatch {
  const { original: base, draft } = editor;
  return {
    ...(base.position.x !== draft.position.x ||
    base.position.y !== draft.position.y
      ? { position: draft.position }
      : {}),
    ...(base.width !== draft.width ? { width: draft.width } : {}),
    ...(base.text !== draft.text ? { text: draft.text } : {}),
    ...(base.fontSize !== draft.fontSize ? { fontSize: draft.fontSize } : {}),
    ...(base.weight !== draft.weight ? { weight: draft.weight } : {}),
    ...(base.italic !== draft.italic ? { italic: draft.italic } : {}),
    ...(base.textColor !== draft.textColor
      ? { textColor: draft.textColor }
      : {}),
    ...(base.kind === "note" &&
    draft.kind === "note" &&
    base.noteFill !== draft.noteFill
      ? { noteFill: draft.noteFill }
      : {}),
  };
}
function updated(
  value: AnnotationValue,
  patch: AnnotationPatch,
): AnnotationValue {
  const { noteFill, ...common } = patch;
  return value.kind === "note"
    ? { ...value, ...common, ...(noteFill === undefined ? {} : { noteFill }) }
    : { ...value, ...common };
}

export function useCanvasAnnotations({
  client,
  project,
  topology,
  onRefresh,
}: {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  onRefresh: () => Promise<boolean>;
}) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const readOnly = !client.can("design_mutate_annotation");
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const running = useRef(false);
  const attempt = useRef<AnnotationMutationInput | null>(null);
  const find = (pageId: string, id: string) =>
    topology.pages
      .find(({ value }) => value.id === pageId)
      ?.value.annotations?.find((value) => value.id === id) ?? null;
  const selection = editor?.selection ?? null;
  const selected = selection ? find(selection.pageId, selection.id) : null;
  const dirty = editor ? changed(editor) : false;

  useEffect(() => {
    if (
      pending &&
      (project.contentRevision !== pending.baseRevision || pending.refreshed)
    ) {
      const annotation = find(pending.pageId, pending.id);
      if (pending.kind === "delete" && !annotation) setEditor(null);
      else if (annotation) {
        const value = valueOf(annotation);
        setEditor({
          pageId: pending.pageId,
          selection: { pageId: pending.pageId, id: pending.id },
          baseRevision: project.contentRevision,
          original: value,
          draft: value,
          editing: pending.editing,
        });
      } else
        setError(
          localized("Сохранённый объект отсутствует в текущей версии. Обновите проект."),
        );
      setPending(null);
      return;
    }
    if (pending) return;
    setEditor((current) => {
      if (
        !current?.selection ||
        changed(current) ||
        current.baseRevision === project.contentRevision
      )
        return current;
      const annotation = find(current.selection.pageId, current.selection.id);
      if (!annotation) return current;
      const value = valueOf(annotation);
      return {
        ...current,
        baseRevision: project.contentRevision,
        original: value,
        draft: value,
      };
    });
  }, [project.contentRevision, topology, pending]);

  function available(): boolean {
    if (running.current || pending) return false;
    return true;
  }
  function select(pageId: string, id: string): boolean {
    if (!available()) return false;
    if (selection?.pageId === pageId && selection.id === id) return true;
    if (dirty) {
      setError(localized("Сохраните или отмените текущее изменение."));
      return false;
    }
    const annotation = find(pageId, id);
    if (!annotation) return false;
    const value = valueOf(annotation);
    setEditor({
      pageId,
      selection: { pageId, id },
      baseRevision: project.contentRevision,
      original: value,
      draft: value,
      editing: false,
    });
    setError("");
    setConflict(false);
    attempt.current = null;
    return true;
  }
  function clearSelection(): boolean {
    if (!available()) return false;
    if (dirty) {
      setError(localized("Сохраните или отмените текущее изменение."));
      return false;
    }
    setEditor(null);
    setError("");
    setConflict(false);
    attempt.current = null;
    return true;
  }
  function cancel() {
    if (!available()) return;
    const annotation = selection ? find(selection.pageId, selection.id) : null;
    if (annotation && selection) {
      const value = valueOf(annotation);
      setEditor({
        pageId: selection.pageId,
        selection,
        baseRevision: project.contentRevision,
        original: value,
        draft: value,
        editing: false,
      });
    } else setEditor(null);
    setError("");
    setConflict(false);
    attempt.current = null;
  }
  async function mutate(
    input: AnnotationMutationInput,
    editing = false,
  ): Promise<boolean> {
    if (readOnly || !available()) return false;
    running.current = true;
    setBusy(true);
    setError("");
    setConflict(false);
    setRefreshed(false);
    attempt.current = input;
    try {
      const result = await client.operation(
        "design_mutate_annotation",
        input,
        annotationMutationSchema,
      );
      setPending({
        pageId: result.pageId,
        id: result.annotationId,
        kind: input.kind,
        baseRevision: input.expectedRevision,
        editing,
        refreshed: false,
      });
      if (await onRefresh())
        setPending((current) =>
          current ? { ...current, refreshed: true } : null,
        );
      return true;
    } catch (reason) {
      setConflict(
        reason instanceof ApiError && reason.code === "source_conflict",
      );
      setError(
        reason instanceof ApiError && reason.code === "source_conflict"
          ? localized("Исходники изменились. Черновик сохранён. Обновите проект перед повтором.")
          : errorMessage(reason),
      );
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  function saveInput(
    current: Editor,
    revision: string,
  ): AnnotationMutationInput {
    const common = {
      workingCopyId: project.workingCopyId,
      operationId: browserUuid(),
      expectedRevision: revision,
      pageId: current.pageId,
    };
    const input: AnnotationMutationInput = current.selection
      ? {
          ...common,
          kind: "update",
          id: current.selection.id,
          value: changedPatch(current),
        }
      : { ...common, kind: "create", value: current.draft };
    const previous = attempt.current;
    return previous &&
      JSON.stringify({ ...previous, operationId: "" }) ===
        JSON.stringify({ ...input, operationId: "" })
      ? previous
      : input;
  }
  async function create(
    pageId: string,
    kind: AnnotationValue["kind"],
    position: AnnotationValue["position"],
  ): Promise<boolean> {
    if (readOnly) return false;
    if (!available() || dirty) {
      if (dirty) setError(localized("Сохраните или отмените текущее изменение."));
      return false;
    }
    const common = {
      position,
      width: 240,
      fontSize: 16,
      weight: 400,
      italic: false,
    };
    const value: AnnotationValue =
      kind === "note"
        ? {
            ...common,
            kind,
            text: localized("Заметка"),
            textColor: "#3B3937",
            noteFill: "#EDEAE5",
          }
        : { ...common, kind, text: localized("Текст"), textColor: "#E7E4DE" };
    const current: Editor = {
      pageId,
      selection: null,
      baseRevision: project.contentRevision,
      original: value,
      draft: value,
      editing: true,
    };
    setEditor(current);
    return mutate(saveInput(current, current.baseRevision), true);
  }
  async function save(): Promise<boolean> {
    if (readOnly || !editor || !available()) return false;
    if (!dirty) {
      setEditor({ ...editor, editing: false });
      return true;
    }
    return mutate(saveInput(editor, editor.baseRevision));
  }
  async function remove(): Promise<boolean> {
    if (readOnly || !editor?.selection || !available()) return false;
    return mutate({
      workingCopyId: project.workingCopyId,
      operationId: browserUuid(),
      expectedRevision: editor.baseRevision,
      pageId: editor.pageId,
      kind: "delete",
      id: editor.selection.id,
    });
  }
  function beginMove(pageId: string, id: string): MoveBase | null {
    if (readOnly) return null;
    if (!available() || dirty) {
      if (dirty) setError(localized("Сначала сохраните или отмените изменение текста."));
      return null;
    }
    if (selection?.pageId === pageId && selection.id === id && editor)
      return { baseRevision: editor.baseRevision, original: editor.original };
    const annotation = find(pageId, id);
    if (!annotation || !select(pageId, id)) return null;
    return {
      baseRevision: project.contentRevision,
      original: valueOf(annotation),
    };
  }
  async function move(
    pageId: string,
    id: string,
    position: AnnotationValue["position"],
    base?: MoveBase,
  ): Promise<boolean> {
    if (readOnly) return false;
    if (!available() || dirty) {
      if (dirty) setError(localized("Сначала сохраните или отмените изменение текста."));
      return false;
    }
    const snapshot = base ?? beginMove(pageId, id);
    if (!snapshot) return false;
    const current: Editor = {
      pageId,
      selection: { pageId, id },
      baseRevision: snapshot.baseRevision,
      original: snapshot.original,
      draft: { ...snapshot.original, position },
      editing: false,
    };
    setEditor(current);
    return mutate(saveInput(current, current.baseRevision));
  }
  async function retry(): Promise<boolean> {
    if (readOnly || !editor || !available()) return false;
    if (conflict && !refreshed) {
      setError(localized("Сначала обновите проект. Черновик останется без изменений."));
      return false;
    }
    const previous = attempt.current;
    const revision = conflict ? project.contentRevision : editor.baseRevision;
    if (previous?.kind === "delete")
      return mutate({
        ...previous,
        expectedRevision: revision,
        operationId:
          revision === previous.expectedRevision
            ? previous.operationId
            : browserUuid(),
      });
    return mutate(
      saveInput(editor, revision),
      editor.editing && !editor.selection,
    );
  }
  async function refresh() {
    try {
      if (!(await onRefresh())) return;
      setRefreshed(true);
      setPending((current) =>
        current ? { ...current, refreshed: true } : null,
      );
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  return {
    readOnly,
    selection,
    selected,
    draft: editor?.draft ?? null,
    draftPageId: editor?.pageId ?? "",
    editing: editor?.editing ?? false,
    dirty,
    busy: busy || Boolean(pending),
    error,
    conflict,
    canRetry: !conflict || refreshed,
    baseRevision: editor?.baseRevision ?? project.contentRevision,
    create,
    select,
    clearSelection,
    edit: () =>
      setEditor((current) =>
        current && !readOnly ? { ...current, editing: true } : current,
      ),
    patch: (patch: AnnotationPatch) =>
      setEditor((current) =>
        current && !readOnly
          ? { ...current, draft: updated(current.draft, patch) }
          : current,
      ),
    save,
    cancel,
    remove,
    beginMove,
    move,
    retry,
    refresh,
  };
}
