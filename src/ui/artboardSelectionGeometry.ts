import type { Rect } from '../contracts/common.js';
import { frameBounds, unionBounds, type SceneFrame } from './scene.js';

export type Point = Pick<Rect, 'x' | 'y'>;

export function rectBetween(start: Point, end: Point): Rect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
}

export function marqueeMembers(rect: Rect, frames: readonly SceneFrame[], existing: Iterable<string> = []): Set<string> {
  const ids = new Set(existing);
  for (const frame of frames) {
    const board = frameBounds(frame);
    if (rect.x < board.x + board.width && rect.x + rect.width > board.x &&
        rect.y < board.y + board.height && rect.y + rect.height > board.y) ids.add(frame.artboard.id);
  }
  return ids;
}

export type GroupMember = Rect & { artboardId: string };
export type GroupLayout = Rect & { members: GroupMember[] };

export function groupLayout(frames: readonly SceneFrame[]): GroupLayout | null {
  const members = frames.map(frame => ({ artboardId: frame.artboard.id, ...frameBounds(frame) }));
  const bounds = unionBounds(members);
  if (!bounds) return null;
  return { ...bounds, members: members.map(member => ({ ...member, x: member.x - bounds.x, y: member.y - bounds.y })) };
}
