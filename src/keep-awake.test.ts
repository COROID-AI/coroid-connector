import { EventEmitter } from 'node:events';
import {
  KEEP_AWAKE_AFTER_TURN_MS,
  KeepAwake,
  platformInhibitor,
  type Inhibitor,
  type SpawnInhibitor,
} from './keep-awake.js';

/**
 * A Mac that sleeps in the middle of a turn loses it: CoRoid hears nothing,
 * ends the turn as lost and the role goes on on the profile's cloud model
 * (2026-11-29, three Codex turns lost when the Mac went back to sleep at
 * 09:44:33 CET and their Developers ran on deepseek until it woke at 09:59).
 *
 * Failure modes, written before the code:
 * W1 a turn runs and nothing keeps the machine awake;
 * W2 the machine may sleep while another turn still runs;
 * W3 the machine is kept awake for good after the last turn;
 * W4 a turn within the grace period starts a second inhibitor beside the first;
 * W5 an inhibitor that died (no caffeinate, killed) is never started again;
 * W6 a release called twice lets the machine sleep under a running turn;
 * W7 the inhibitor outlives the connector: it must end with the process
 *    (`-w <pid>`), and stop() at shutdown ends it;
 * W8 a platform without a known inhibitor, or one that cannot start, fails a turn.
 */

class FakeInhibitor implements Inhibitor {
  stopped = false;
  alive = true;
  stop(): void {
    this.stopped = true;
    this.alive = false;
  }
}

function harness(afterMs = 1_000) {
  const started: FakeInhibitor[] = [];
  const changes: boolean[] = [];
  const awake = new KeepAwake(
    () => {
      const inhibitor = new FakeInhibitor();
      started.push(inhibitor);
      return inhibitor;
    },
    { afterMs, onChange: value => changes.push(value) }
  );
  return { awake, started, changes };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('keeping the machine awake while agents work', () => {
  it('W1, W3: a turn keeps the machine awake until the grace period after it has passed', () => {
    const { awake, started, changes } = harness();
    const release = awake.hold();
    expect(started).toHaveLength(1);
    expect(started[0].stopped).toBe(false);
    release();
    jest.advanceTimersByTime(999);
    expect(started[0].stopped).toBe(false);
    jest.advanceTimersByTime(1);
    expect(started[0].stopped).toBe(true);
    expect(changes).toEqual([true, false]);
  });

  it('W2: the machine stays awake while any turn runs', () => {
    const { awake, started } = harness();
    const first = awake.hold();
    const second = awake.hold();
    first();
    jest.advanceTimersByTime(10_000);
    expect(started).toHaveLength(1);
    expect(started[0].stopped).toBe(false);
    second();
    jest.advanceTimersByTime(1_000);
    expect(started[0].stopped).toBe(true);
  });

  it('W4: a turn within the grace period keeps the one inhibitor', () => {
    const { awake, started } = harness();
    awake.hold()();
    jest.advanceTimersByTime(500);
    const next = awake.hold();
    jest.advanceTimersByTime(5_000);
    expect(started).toHaveLength(1);
    expect(started[0].stopped).toBe(false);
    next();
    jest.advanceTimersByTime(1_000);
    expect(started[0].stopped).toBe(true);
  });

  it('W5: an inhibitor that died is started again for the next turn', () => {
    const { awake, started } = harness();
    const release = awake.hold();
    started[0].alive = false;
    const second = awake.hold();
    expect(started).toHaveLength(2);
    release();
    second();
    jest.advanceTimersByTime(1_000);
    expect(started[1].stopped).toBe(true);
  });

  it('W6: releasing a turn twice does not let the machine sleep under another', () => {
    const { awake, started } = harness();
    const first = awake.hold();
    const second = awake.hold();
    first();
    first();
    jest.advanceTimersByTime(10_000);
    expect(started[0].stopped).toBe(false);
    second();
    jest.advanceTimersByTime(1_000);
    expect(started[0].stopped).toBe(true);
  });

  it('W7: stopping the connector ends the inhibitor at once, even mid-turn', () => {
    const { awake, started } = harness();
    awake.hold();
    awake.stop();
    expect(started[0].stopped).toBe(true);
  });

  it('W8: without an inhibitor turns still run', () => {
    const none = new KeepAwake(null);
    const release = none.hold();
    expect(() => release()).not.toThrow();
    none.stop();
    const failing = new KeepAwake(() => null);
    expect(() => failing.hold()()).not.toThrow();
  });

  it('keeps the machine awake for 15 minutes after a turn: a Coordinator dispatches the next role within that', () => {
    expect(KEEP_AWAKE_AFTER_TURN_MS).toBe(15 * 60_000);
  });
});

describe('the platform inhibitor', () => {
  function fakeSpawn() {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const children: Array<EventEmitter & { kill: jest.Mock }> = [];
    const run: SpawnInhibitor = (command, args) => {
      calls.push({ command, args });
      const child = Object.assign(new EventEmitter(), {
        kill: jest.fn(),
        unref: jest.fn(),
      });
      children.push(child);
      return child;
    };
    return { calls, children, run };
  }

  it('W7: on macOS caffeinate holds idle and system sleep and ends with the connector', () => {
    const { calls, children, run } = fakeSpawn();
    const start = platformInhibitor('darwin', 4242, run);
    const inhibitor = start?.();
    expect(calls).toEqual([
      { command: '/usr/bin/caffeinate', args: ['-i', '-s', '-w', '4242'] },
    ]);
    expect(inhibitor?.alive).toBe(true);
    inhibitor?.stop();
    expect(children[0].kill).toHaveBeenCalled();
  });

  it('W7: on Linux systemd-inhibit blocks idle and sleep while the connector lives', () => {
    const { calls, run } = fakeSpawn();
    platformInhibitor('linux', 4242, run)?.();
    expect(calls[0].command).toBe('systemd-inhibit');
    expect(calls[0].args).toEqual(
      expect.arrayContaining(['--what=idle:sleep', '--mode=block'])
    );
    expect(calls[0].args.slice(-4)).toEqual([
      'tail',
      '--pid=4242',
      '-f',
      '/dev/null',
    ]);
  });

  it('W5, W8: an inhibitor that cannot start or exits reads as not alive, and Windows has none', () => {
    const { children, run } = fakeSpawn();
    const inhibitor = platformInhibitor('darwin', 1, run)?.();
    expect(() => children[0].emit('error', new Error('ENOENT'))).not.toThrow();
    expect(inhibitor?.alive).toBe(false);
    const second = platformInhibitor('darwin', 1, run)?.();
    children[1].emit('exit', 1);
    expect(second?.alive).toBe(false);
    expect(platformInhibitor('win32', 1, run)).toBeNull();
  });
});
