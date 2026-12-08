import { z } from "zod";
import { idSchema } from "../contracts/common.schemas.js";
import { artboardSchema, type Artboard } from "../contracts/project.js";

export type HistoryDirection = "undo" | "redo";
export type ArtboardPosition = Artboard["position"];
const historyLimit = 50;
const move = z.object({ boardId: idSchema, pageId: idSchema.optional(), from: artboardSchema.shape.position, to: artboardSchema.shape.position });
export type ArtboardMove = z.infer<typeof move>;
const canvasEdit = z.discriminatedUnion("kind", [
  move.extend({ kind: z.literal("move") }),
  z.object({ kind: z.literal("delete"), boardId: idSchema, operationId: idSchema }),
  z.object({ kind: z.literal("move-group"), moves: z.array(move.extend({ pageId: idSchema })).min(2) }),
  z.object({ kind: z.literal("delete-group"), boardIds: z.array(idSchema).min(2), operationId: idSchema, noticeUntil: z.number() }),
]);
export type CanvasEdit = z.infer<typeof canvasEdit>;
export type MoveEdit = Extract<CanvasEdit, { kind: "move" | "move-group" }>;
export type GroupDeletion = Extract<CanvasEdit, { kind: "delete-group" }>;
const historySchema = z.object({ past: z.array(canvasEdit).max(historyLimit), future: z.array(canvasEdit).max(historyLimit) });

export function samePosition(first: ArtboardPosition | undefined, second: ArtboardPosition): boolean {
  return first?.x === second.x && first.y === second.y;
}

export class CanvasHistory {
  private readonly past: CanvasEdit[];
  private readonly future: CanvasEdit[];

  constructor(private readonly storageKey?: string) {
    let saved: z.infer<typeof historySchema> | undefined;
    try {
      const raw = storageKey && sessionStorage.getItem(storageKey);
      if (raw) saved = historySchema.safeParse(JSON.parse(raw)).data;
    } catch { /* History remains available during this session. */ }
    this.past = saved?.past ?? [];
    this.future = saved?.future ?? [];
  }

  remember(edit: CanvasEdit): void {
    this.past.push(edit);
    if (this.past.length > historyLimit) this.past.shift();
    this.future.length = 0;
    this.save();
  }

  peek(direction: HistoryDirection): CanvasEdit | undefined {
    return this.stack(direction).at(-1);
  }

  transfer(direction: HistoryDirection): void {
    const edit = this.stack(direction).pop();
    if (edit) this.stack(direction === "undo" ? "redo" : "undo").push(edit);
    this.save();
  }

  forget(edit: CanvasEdit): void {
    for (const stack of [this.past, this.future]) {
      const index = stack.indexOf(edit);
      if (index >= 0) stack.splice(index, 1);
    }
    this.save();
  }

  dismissDeletionNotice(): void {
    const edit = this.peek("undo");
    if (edit?.kind === "delete-group") edit.noticeUntil = 0;
    this.save();
  }

  private save(): void {
    if (!this.storageKey) return;
    try { sessionStorage.setItem(this.storageKey, JSON.stringify({ past: this.past, future: this.future })); }
    catch { /* History remains available during this session. */ }
  }

  private stack(direction: HistoryDirection): CanvasEdit[] {
    return direction === "undo" ? this.past : this.future;
  }
}

const histories = new Map<string, CanvasHistory>();
export function workingCopyHistory(workingCopyId: string, owner?: string): CanvasHistory {
  const key = 'helpra.design.canvas-history:' + JSON.stringify([owner, workingCopyId]);
  const existing = histories.get(key);
  if (existing) return existing;
  const history = new CanvasHistory(key);
  histories.set(key, history);
  return history;
}
