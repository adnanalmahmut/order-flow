import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';

export const MAIN_DIST = resolve(process.cwd(), 'dist/main.js');
export const WORKER_DIST = resolve(process.cwd(), 'dist/worker.main.js');
export const CLI_DIST = resolve(process.cwd(), 'dist/messaging.cli.js');

export interface ManagedChild {
  label: string;
  process: ChildProcess;
  /** stdout lines only, so structured log assertions stay JSON. */
  stdout: string[];
  stderr: string[];
}

export function spawnManagedNode(
  label: string,
  scriptPath: string,
  env: Record<string, string>,
  args: string[] = [],
): ManagedChild {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const managed: ManagedChild = {
    label,
    process: child,
    stdout: [],
    stderr: [],
  };
  const collect = (target: string[]) => (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line) target.push(line);
    }
    if (target.length > 5_000) target.splice(0, target.length - 5_000);
  };
  child.stdout?.on('data', collect(managed.stdout));
  child.stderr?.on('data', collect(managed.stderr));
  return managed;
}

export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when the process ended on its own (exit 0 or the re-raised stop signal). */
  clean: boolean;
}

export async function stopManagedChild(
  managed: ManagedChild | null,
  signal: NodeJS.Signals = 'SIGTERM',
  killAfterMs = 10_000,
): Promise<ChildExit | null> {
  if (!managed) return null;
  const { process: child } = managed;
  if (child.exitCode !== null || child.signalCode !== null) {
    return {
      code: child.exitCode,
      signal: child.signalCode,
      clean: child.exitCode === 0 || child.signalCode === signal,
    };
  }
  return new Promise((resolveStop) => {
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      child.kill('SIGKILL');
    }, killAfterMs);
    timer.unref?.();
    child.once('exit', (code, exitSignal) => {
      clearTimeout(timer);
      resolveStop({
        code,
        signal: exitSignal,
        // Nest re-raises the received signal after its shutdown hooks finish.
        clean: !forced && (code === 0 || exitSignal === signal),
      });
    });
    child.kill(signal);
  });
}

export async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label} within ${timeoutMs}ms`);
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to bind port')));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

export async function waitForHttpReady(
  managed: ManagedChild,
  baseUrl: string,
  timeoutMs = 30_000,
): Promise<void> {
  await waitUntil(
    async () => {
      if (managed.process.exitCode !== null) {
        throw new Error(
          `${managed.label} exited (${managed.process.exitCode}):\n${[
            ...managed.stdout,
            ...managed.stderr,
          ]
            .slice(-50)
            .join('\n')}`,
        );
      }
      try {
        return (await fetch(`${baseUrl}/api/health/live`)).status === 200;
      } catch {
        return false;
      }
    },
    timeoutMs,
    `${managed.label} ready`,
  );
}

export function parseJsonLines(
  lines: readonly string[],
): Array<Record<string, unknown>> {
  const parsed: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Non-JSON output is ignored.
    }
  }
  return parsed;
}
