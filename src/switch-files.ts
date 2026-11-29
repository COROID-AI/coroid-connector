import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AcpFailure,
  startAgent,
  type AcpAgent,
  type AcpListener,
} from './acp.js';
import type { AgentSwitch } from './agent-profiles.js';

/**
 * Writes an agent's switch files into the session's directory before it
 * starts, a file in a directory of its own included (Cursor reads
 * `.cursor/cli.json`, Plan 48).
 */
function writeSwitchFiles(
  directory: string,
  files: Record<string, string> | undefined
): void {
  for (const [name, content] of Object.entries(files ?? {})) {
    const file = join(directory, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

/** Owns the temporary directory and the agent's external switch state from setup through exit. */
export function startSwitchedAgent(
  command: string[],
  switched: AgentSwitch,
  prefix: 'coroid-connector-' | 'coroid-turn-',
  options: { listener?: AcpListener; signal?: AbortSignal }
): AcpAgent & { directory: string } {
  if (options.signal?.aborted)
    throw new AcpFailure('The connector was stopped');
  let directory: string | undefined;
  const cleanup = (): void => {
    try {
      switched.cleanup?.();
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  };
  try {
    directory = mkdtempSync(join(tmpdir(), prefix));
    directory = realpathSync(directory);
    writeSwitchFiles(directory, switched.files);
    switched.prepare?.();
    const agent = startAgent([...command, ...(switched.args ?? [])], {
      cwd: directory,
      env: switched.env,
      ...options,
    });
    return {
      ...agent,
      directory,
      stop: async () => {
        try {
          await agent.stop();
        } finally {
          cleanup();
        }
      },
    };
  } catch (error) {
    cleanup();
    throw new AcpFailure(
      error instanceof Error ? error.message : String(error)
    );
  }
}
