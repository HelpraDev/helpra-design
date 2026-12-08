import os from 'node:os';

/** Advances a service fixture's wall and uptime clocks without advancing the browser. */
export function previewTimeFixture() {
 const dateNow = Date.now;
 const uptime = os.uptime;
 let elapsed = 0;
 let wallOffset = 0;
 Date.now = () => dateNow() + elapsed + wallOffset;
 os.uptime = () => uptime() + elapsed / 1000;
 return {
  advanceTo(milliseconds: number) { elapsed = milliseconds; },
  shiftWall(milliseconds: number) { wallOffset = milliseconds; },
  restore() { Date.now = dateNow; os.uptime = uptime; },
 };
}
