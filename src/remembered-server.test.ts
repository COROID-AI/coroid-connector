import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeCoroid, type FakeCoroid } from './test-utils/fake-coroid.js';

/**
 * The connector, built from this source as a release builds it, run as a
 * person runs it, against a stand-in for an organization's own CoRoid
 * (Plan 51): the address its portal shows after `--api`. It is built here
 * because the public repository tests before it builds, and CoRoid's own
 * repository checks elsewhere that its committed file is this build.
 *
 * Failure modes, written before the code:
 * R1 a machine signed in with `--api` goes back to CoRoid's cloud at the next
 *    command that names no address (status, doctor, logout, a restart);
 * R2 an address from `COROID_API` (an organization's setting for its
 *    machines) is saved, and outlives the setting;
 * R3 a run against an address that is no CoRoid API opens a sign-in there,
 *    or saves the address;
 * R4 a run that already has a sign-in waits on that check, so a CoRoid that
 *    is briefly unwell keeps the connector from starting;
 * R5 doctor says an address that is no CoRoid API is fine, or does not say
 *    where the address came from.
 */
const root = join(__dirname, '..');
const bundle = join(root, 'dist', 'coroid-connector.mjs');
const children: ChildProcess[] = [];
const directories: string[] = [];
let coroid: FakeCoroid;

beforeAll(() => {
  execFileSync(process.execPath, [join(root, 'scripts', 'build.mjs')], {
    cwd: root,
    stdio: 'pipe',
  });
}, 60_000);
beforeEach(async () => {
  coroid = await startFakeCoroid();
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  await coroid.close();
});

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'coroid-connector-remembered-'));
  directories.push(directory);
  return directory;
}

/** No keychain, no agents, no browser: only what the test gives it (and the system directory Windows' networking needs). */
const machine = (directory: string, extra: Record<string, string> = {}) => ({
  PATH: directory,
  HOME: directory,
  USERPROFILE: directory,
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...extra,
});

/**
 * Stops a run as a person's Ctrl+C does: it ends cleanly. Windows has no
 * signals: there the run is ended, and it must have ended by that, not before.
 */
async function interrupt(run: {
  child: ChildProcess;
  exited: Promise<number | null>;
}) {
  run.child.kill('SIGINT');
  const code = await run.exited;
  if (process.platform === 'win32') expect(run.child.killed).toBe(true);
  else expect(code).toBe(0);
}

async function until<T>(
  read: () => T | null | undefined,
  timeoutMs: number
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function start(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [bundle, ...args], { env });
  children.push(child);
  let printed = '';
  child.stdout.on('data', chunk => {
    printed += String(chunk);
  });
  child.stderr.on('data', chunk => {
    printed += String(chunk);
  });
  const exited = new Promise<number | null>(resolve =>
    child.once('exit', code => resolve(code))
  );
  return { child, printed: () => printed, exited };
}

/** A run that signs in, as a person approves it in their browser, and stops once it asked for work. */
async function signedInRun(
  directory: string,
  args: string[],
  env: Record<string, string>
) {
  const run = start(
    [
      'run',
      '--plain',
      '--no-browser',
      '--name',
      'Test machine',
      '--state-dir',
      directory,
      ...args,
    ],
    machine(directory, env)
  );
  const approval = await until(
    () =>
      /http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?\S+/.exec(
        run.printed()
      )?.[0],
    15_000
  );
  await fetch(approval, { redirect: 'manual' });
  await fetch(coroid.approve().redirect);
  await until(() => (coroid.polls.length > 0 ? true : null), 15_000);
  await interrupt(run);
  return run;
}

/** A command that ends by itself (the stand-in answers from this process, so it is not waited for synchronously). */
async function ran(
  directory: string,
  args: string[],
  env: Record<string, string> = {}
) {
  const command = start(
    [...args, '--state-dir', directory],
    machine(directory, env)
  );
  const code = await command.exited;
  return { code, printed: command.printed() };
}

const status = async (directory: string, env: Record<string, string> = {}) =>
  (await ran(directory, ['status'], env)).printed;

const savedIn = (directory: string): unknown => {
  const file = join(directory, 'server.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};

describe('a connector for an organization’s own CoRoid', () => {
  jest.setTimeout(60_000);

  it('R1, R4: keeps the CoRoid it was started with, and a signed-in start does not wait on the check', async () => {
    const directory = stateDirectory();
    await signedInRun(directory, ['--api', coroid.api], {});

    expect(savedIn(directory)).toEqual({ api: coroid.api });
    expect(await status(directory)).toContain(`Signed in at ${coroid.api};`);
    // An organization's setting wins over what this machine kept.
    const elsewhere = 'http://127.0.0.1:9';
    expect(await status(directory, { COROID_API: elsewhere })).toContain(
      `Not signed in at ${elsewhere}.`
    );

    // Started again with no address, it works where it signed in, even while CoRoid's metadata is unwell.
    coroid.metadataAnswer = { status: 500, body: { error: 'server_error' } };
    const polled = coroid.polls.length;
    const again = start(
      ['run', '--plain', '--no-browser', '--state-dir', directory],
      machine(directory)
    );
    await until(() => (coroid.polls.length > polled ? true : null), 15_000);
    await interrupt(again);
    expect(again.printed()).toContain(`API ${coroid.api}`);
  });

  it('R2: an address from COROID_API is used, never saved', async () => {
    const directory = stateDirectory();
    await signedInRun(directory, [], { COROID_API: coroid.api });

    expect(savedIn(directory)).toBeNull();
    expect(await status(directory, { COROID_API: coroid.api })).toContain(
      `Signed in at ${coroid.api};`
    );
  });

  it('R3: an address that is no CoRoid API gets no sign-in and is not kept', async () => {
    const directory = stateDirectory();
    coroid.metadataAnswer = { status: 404, body: { error: 'not_found' } };
    const run = start(
      [
        'run',
        '--plain',
        '--no-browser',
        '--state-dir',
        directory,
        '--api',
        coroid.api,
      ],
      machine(directory)
    );

    expect(await run.exited).toBe(1);
    expect(run.printed()).toContain(
      `No CoRoid API answers at ${coroid.api} (HTTP 404).`
    );
    expect(run.printed()).not.toContain('/oauth/authorize');
    expect([coroid.authorizations, savedIn(directory)]).toEqual([[], null]);
  });

  it('R5: doctor fails an address that is no CoRoid API, and says where the address came from', async () => {
    const directory = stateDirectory();
    coroid.metadataAnswer = { status: 404, body: { error: 'not_found' } };
    const doctor = await ran(directory, ['doctor', '--json'], {
      COROID_API: coroid.api,
    });

    expect(doctor.code).toBe(1);
    expect(JSON.parse(doctor.printed)).toMatchObject({
      api: coroid.api,
      apiFrom: 'environment',
      apiReachable: false,
      apiDetail: `No CoRoid API answers at ${coroid.api} (HTTP 404). Use the address CoRoid shows under Settings → Connections → Your machines.`,
    });
  });
});
