import { Session, type Profiler } from 'node:inspector';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { readFile, writeFile } from 'node:fs/promises';

const cgroup = async () => Object.fromEntries(await Promise.all(['memory.current', 'memory.peak', 'memory.events', 'cpu.stat'].map(async name => [name, await readFile(`/sys/fs/cgroup/${name}`, 'utf8').catch(() => 'unavailable')])));
/** Offserver test instrumentation only: no inspector listener, heap snapshot or pause. */
export async function runtimeSampler(profilePath?: string) {
 const session = profilePath ? new Session() : undefined;
 if (session) {
  session.connect();
  await new Promise<void>((resolve, reject) => session.post('Profiler.enable', error => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => session.post('Profiler.start', error => error ? reject(error) : resolve()));
 }
 const before = await cgroup(), cpu = process.cpuUsage(), loop = monitorEventLoopDelay({ resolution: 20 });
 loop.enable();
 return {
  async stop() {
   loop.disable();
   if (session && profilePath) {
    try {
     const result = await new Promise<Profiler.StopReturnType>((resolve, reject) => session.post('Profiler.stop', (error, result) => error ? reject(error) : resolve(result)));
     await writeFile(profilePath, JSON.stringify(result.profile));
    } finally { session.disconnect(); }
   }
   const used = process.cpuUsage(cpu);
   return { eventLoopMaxMs: loop.max / 1e6, eventLoopP99Ms: loop.percentile(99) / 1e6, cpuMs: (used.user + used.system) / 1000, cgroupBefore: before, cgroupAfter: await cgroup() };
  },
 };
}
