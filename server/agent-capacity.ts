import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export class AgentCapacityError extends Error {}

const MiB = 1024 ** 2;

// MemAvailable includes reclaimable host cache. Respect tighter cgroup v2
// limits too, including parent slices shared with other services.
export function availableMiB(read = (path: string) => readFileSync(path, 'utf8')): number | null {
  try {
    const kb = /^MemAvailable:\s+(\d+) kB/m.exec(read('/proc/meminfo'))?.[1];
    if (!kb) return null;
    let bytes = Number(kb) * 1024;
    const group = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup'))?.[1];
    if (group) {
      if (group.split('/').includes('..')) return null;
      const root = '/sys/fs/cgroup';
      for (let dir = join(root, group); ; dir = dirname(dir)) {
        let limit: string;
        try { limit = read(join(dir, 'memory.max')).trim(); }
        catch (error) {
          // The real hierarchy root has no memory controller files.
          if (dir === root && (error as NodeJS.ErrnoException).code === 'ENOENT') break;
          throw error;
        }
        if (limit !== 'max') {
          const used = read(join(dir, 'memory.current')).trim();
          if (!/^\d+$/.test(limit) || !/^\d+$/.test(used)) return null;
          bytes = Math.min(bytes, Number(limit) - Number(used));
        }
        if (dir === root) break;
      }
    }
    return Number.isFinite(bytes) ? Math.max(0, Math.floor(bytes / MiB)) : null;
  } catch { return null; }
}

export function agentCapacity(env: NodeJS.ProcessEnv = process.env, sample = availableMiB) {
  function setting(name: string, fallback: number) {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    return value;
  }
  const max = setting('NOOKFRAME_MAX_AGENTS', 16);
  const reserveMiB = setting('NOOKFRAME_MEMORY_RESERVE_MIB', 1024);
  const agentMiB = setting('NOOKFRAME_AGENT_MEMORY_MIB', 256);
  return (count: number) => {
    const memoryMiB = sample();
    const extra = memoryMiB === null ? null : Math.floor((memoryMiB - reserveMiB) / agentMiB);
    return {
      capacity: Math.min(max, extra === null ? 4 : count + Math.max(0, extra)),
      memoryMiB, reserveMiB, agentMiB, maxAgents: max,
      reclaimFirst: memoryMiB !== null && memoryMiB < 2 * reserveMiB,
    };
  };
}
