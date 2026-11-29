import { spawn } from 'node:child_process';

/**
 * How long the machine stays awake after its last turn ends. A Coordinator
 * dispatches the next role within minutes, and a machine that slept between
 * two turns leaves the next one to the profile's cloud model.
 */
export const KEEP_AWAKE_AFTER_TURN_MS = 15 * 60_000;

/** Something that keeps the machine from sleeping until it is stopped. */
export interface Inhibitor {
  /** False once it could not start or has ended on its own. */
  readonly alive: boolean;
  stop(): void;
}

export type InhibitorStarter = () => Inhibitor | null;

/** What an inhibitor needs of the helper process it starts. */
export interface InhibitorProcess {
  on(event: 'error' | 'exit', listener: () => void): unknown;
  kill(): unknown;
  unref(): unknown;
}
export type SpawnInhibitor = (
  command: string,
  args: string[]
) => InhibitorProcess;

const spawnIgnoringOutput: SpawnInhibitor = (command, args) =>
  spawn(command, args, { stdio: 'ignore' });

/**
 * The platform's way to keep this machine from sleeping while this process
 * lives, or null when there is none. The helper is tied to the connector's
 * process id, so it ends with the connector even when the connector is killed.
 * - macOS: `caffeinate -i -s` (idle sleep, and system sleep on power: the
 *   maintenance sleep that ends a dark wake);
 * - Linux: `systemd-inhibit` around `tail --pid`;
 * - Windows: none yet.
 */
export function platformInhibitor(
  platform: typeof process.platform = process.platform,
  pid: number = process.pid,
  run: SpawnInhibitor = spawnIgnoringOutput
): InhibitorStarter | null {
  const pidText = String(pid);
  if (platform === 'darwin')
    return () =>
      childInhibitor(run, '/usr/bin/caffeinate', ['-i', '-s', '-w', pidText]);
  if (platform === 'linux')
    return () =>
      childInhibitor(run, 'systemd-inhibit', [
        '--what=idle:sleep',
        '--who=CoRoid Connector',
        '--why=Coding agents are working for CoRoid',
        '--mode=block',
        'tail',
        `--pid=${pidText}`,
        '-f',
        '/dev/null',
      ]);
  return null;
}

function childInhibitor(
  run: SpawnInhibitor,
  command: string,
  args: string[]
): Inhibitor {
  let alive = true;
  const child = run(command, args);
  // The helper never keeps the connector running.
  child.unref();
  // A machine without the helper still runs its turns; it may only sleep.
  child.on('error', () => {
    alive = false;
  });
  child.on('exit', () => {
    alive = false;
  });
  return {
    get alive() {
      return alive;
    },
    stop() {
      if (!alive) return;
      alive = false;
      child.kill();
    },
  };
}

/**
 * Keeps the machine awake while turns run and for a while after the last one
 * (`afterMs`). One inhibitor serves every turn; one that died is started
 * again by the next turn.
 */
export class KeepAwake {
  private holds = 0;
  private inhibitor: Inhibitor | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly afterMs: number;
  private readonly onChange?: (awake: boolean) => void;

  constructor(
    private readonly start: InhibitorStarter | null,
    options: { afterMs?: number; onChange?: (awake: boolean) => void } = {}
  ) {
    this.afterMs = options.afterMs ?? KEEP_AWAKE_AFTER_TURN_MS;
    this.onChange = options.onChange;
  }

  /** Keeps the machine awake for a turn; call the answer once the turn has ended. */
  hold(): () => void {
    this.holds += 1;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.start && !this.inhibitor?.alive) {
      const fresh = !this.inhibitor;
      this.inhibitor = this.start();
      if (fresh && this.inhibitor) this.onChange?.(true);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (this.holds > 0) return;
      this.timer = setTimeout(() => this.end(), this.afterMs);
      this.timer.unref?.();
    };
  }

  /** The connector stops: the machine may sleep at once. */
  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.end();
  }

  private end(): void {
    if (!this.inhibitor) return;
    this.inhibitor.stop();
    this.inhibitor = null;
    this.onChange?.(false);
  }
}
