import { describe, expect, test } from "vitest";
import { MOUNT_BUFFER_PX, selectMountedFrames, visibleWorkspace, type MountCandidate } from "../../src/ui/frameMounting.js";

const viewport = { x: 0, y: 0, width: 1000, height: 800 };
const frame = (id: string, x: number, y: number, ready = true, size = 100): MountCandidate => ({
  id, ready, rect: { x, y, width: size, height: size },
});
const none = new Set<string>();

describe("live frame mount buffer", () => {
  test("mounts every visible ready frame and at most two nearest overscan frames", () => {
    const frames = [
      frame("visible-a", 10, 10),
      frame("visible-b", 800, 600),
      frame("waiting", 300, 300, false),
      // All in the 160px buffer to the right, at increasing distance.
      frame("over-c", 1010, 300),
      frame("over-a", 1005, 350),
      frame("over-b", 1005, 350),
      frame("far", 1000 + MOUNT_BUFFER_PX + 1, 300),
    ];
    const mounted = selectMountedFrames({ frames, viewport, pinned: none, mounted: none });
    // Equal distance breaks ties by artboard ID.
    expect([...mounted].toSorted()).toEqual(["over-a", "over-b", "visible-a", "visible-b"]);
  });

  test("the buffer is measured in screen pixels and requires positive-area intersection", () => {
    const edge = frame("edge", 1000 + MOUNT_BUFFER_PX, 0);
    const inside = frame("inside", 1000 + MOUNT_BUFFER_PX - 1, 0);
    const mounted = selectMountedFrames({ frames: [edge, inside], viewport, pinned: none, mounted: none });
    expect([...mounted]).toEqual(["inside"]);
  });

  test("retains mounted frames inside the buffer and releases them outside it", () => {
    const previous = new Set(["kept", "gone"]);
    const frames = [frame("kept", 1050, 0), frame("gone", 2000, 0), frame("new", 1040, 0)];
    const mounted = selectMountedFrames({ frames, viewport, pinned: none, mounted: previous });
    // The retained frame uses one of the two overscan slots.
    expect([...mounted].toSorted()).toEqual(["kept", "new"]);
    const crowded = selectMountedFrames({
      frames: [frame("a", 1050, 0), frame("b", 1050, 200), frame("c", 1050, 400)],
      viewport, pinned: none, mounted: new Set(["a", "b"]),
    });
    expect([...crowded].toSorted()).toEqual(["a", "b"]);
  });

  test("pins outlive the buffer and an unpin releases", () => {
    const far = frame("selected", 5000, 5000);
    const other = frame("other", 6000, 6000);
    const pinned = selectMountedFrames({ frames: [far, other], viewport, pinned: new Set(["selected"]), mounted: none });
    expect([...pinned]).toEqual(["selected"]);
    expect(selectMountedFrames({ frames: [far, other], viewport, pinned: none, mounted: pinned }).size).toBe(0);
    // A pin without a ready record cannot mount.
    expect(selectMountedFrames({ frames: [frame("selected", 0, 0, false)], viewport, pinned: new Set(["selected"]), mounted: none }).size).toBe(0);
  });

  test("a captured pan across many frames keeps only the gesture owner beyond the buffer", () => {
    // A row of 40 frames, 300px apart in screen space; the camera pans 200px per step.
    const row = (offset: number) => Array.from({ length: 40 }, (_, index) => frame(`frame-${String(index).padStart(2, "0")}`, index * 300 - offset, 300));
    const owner = new Set(["frame-01"]);
    let mounted: ReadonlySet<string> = none;
    const sizes: number[] = [];
    for (let offset = 0; offset <= 9000; offset += 200) {
      const frames = row(offset);
      mounted = selectMountedFrames({ frames, viewport, pinned: owner, mounted });
      sizes.push(mounted.size);
      const buffer = { x: -MOUNT_BUFFER_PX, width: viewport.width + MOUNT_BUFFER_PX * 2 };
      for (const id of mounted) {
        if (owner.has(id)) continue;
        const rect = frames.find((item) => item.id === id)!.rect;
        // Every unpinned live frame still intersects the 160px buffer.
        expect(rect.x < buffer.x + buffer.width && rect.x + rect.width > buffer.x).toBe(true);
      }
    }
    expect(mounted.has("frame-01")).toBe(true);
    expect(mounted.has("frame-05")).toBe(false);
    // Visible frames (at most four 100px frames in 1000px) plus the owner plus two buffered.
    expect(Math.max(...sizes)).toBeLessThanOrEqual(7);
    // A background pan owns no iframe: the same sweep releases the first frame too.
    let free: ReadonlySet<string> = none;
    for (let offset = 0; offset <= 9000; offset += 200) free = selectMountedFrames({ frames: row(offset), viewport, pinned: none, mounted: free });
    expect(free.has("frame-01")).toBe(false);
  });

  test("clips the workspace to the browser viewport before buffering", () => {
    expect(visibleWorkspace({ x: -50, y: 60, width: 2000, height: 2000 }, 1440, 1000)).toEqual({ x: 0, y: 60, width: 1440, height: 940 });
    const empty = selectMountedFrames({ frames: [frame("a", 0, 0)], viewport: { x: 0, y: 0, width: 0, height: 0 }, pinned: none, mounted: new Set(["a"]) });
    expect(empty.size).toBe(0);
  });
});
