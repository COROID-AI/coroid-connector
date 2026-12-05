import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentProfile } from './agent-profiles.js';
import { ADAPTERS } from './agent-install.js';
import { AGENT_PROFILES, agentProfiles } from './agent-profiles.js';
import { modelSetting, reportedModelLabels } from './agent-models.js';
import { probeAgent } from './probe.js';

/**
 * Plan 47 Phase 3: what the connector says about each coding agent on the
 * machine. It starts the agent and opens a session, without a model request.
 *
 * Failure modes, written before the code:
 * A1 an agent that asks for a sign-in is reported ready;
 * A2 an agent that is not installed, ends at once or refuses a session for
 *    another reason ends the connector, or is reported ready;
 * A3 an agent that never answers keeps the connector waiting for ever, or is
 *    left running;
 * A4 a version the profile was not tried on is reported as tried;
 * A5 the probe opens the session in the directory the connector runs in, or
 *    without the profile's switch for the agent's own tools, so a mere check
 *    starts an agent with the person's files and tools in reach;
 * A6 the agent is still running after a probe that succeeded;
 * A7 a profile ships without a switch for its agent's own tools;
 * A8 an agent gives up on a call to CoRoid's tools before the tool can end
 *    (Claude Code by itself waits about a minute; a build or the tests run
 *    through `exec_command` for up to 30 minutes);
 * A9 (Plan 48c) Claude Code keeps a transcript of a turn in the person's home
 *    directory.
 *
 * Phase 5b, the agent's own models (what a session's settings offer):
 * B1 the models are not reported, or another setting's values (the mode's,
 *    the effort's) are reported as models;
 * B2 models that come in groups are lost, or out of order;
 * B3 a setting that says what it is only by its id, or only by its
 *    category, is not found;
 * B4 an agent whose session offers no choice of model is reported as not
 *    working, or as offering an empty list;
 * B5 an agent with thousands of models makes the machine's description a
 *    request too large for CoRoid to take, so the machine never connects.
 *
 * Plan 48 (Cursor), written before the code:
 * A10 Cursor's switch lets through a tool of its own: its permissions file
 *     (`.cursor/cli.json` in the session's directory, where a deny wins)
 *     must deny its shell, reads, writes and web fetches on every path and
 *     allow the tools of the session's one server only;
 * A11 an agent whose ACP answer names no version (Cursor) is never tried,
 *     though the profile knows how to ask it for one;
 * A12 an agent that refuses on this machine is started anyway, or reported
 *     ready;
 * A13 Cursor is used though its own settings let it run tools without
 *     asking (an approval mode other than its allowlist, web searches
 *     accepted automatically, a settings file that cannot be read), so the
 *     connector never gets to refuse its web fetch, web search and browser;
 *     or it is refused with its default settings.
 */
const STAND_IN = join(__dirname, 'test-utils', 'stand-in-agent.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'coroid-connector-probe-'));
const record = join(scratch, 'record.json');

const profile = (
  mode: string,
  extra: Partial<AgentProfile> = {},
  version = '2.2.7'
): AgentProfile => ({
  id: 'opencode',
  name: 'Stand-in',
  command: [process.execPath, STAND_IN, '--mode', mode, '--version', version],
  ownToolsOff: () => ({
    env: { STAND_IN_RECORD: record, STAND_IN_SWITCH: 'own-tools-off' },
    files: { 'stand-in.json': '{"ownTools":false}' },
    sessionMeta: { standIn: { ownTools: false } },
  }),
  switchedOffBy: 'the stand-in’s own switches',
  tried: found => found.startsWith('2.2.'),
  ...extra,
});
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ESRCH'
    )
      return false;
    throw error;
  }
};

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('what the connector finds out about an agent', () => {
  it.each([
    ['codex', 'CODEX_PATH'],
    ['claude', 'CLAUDE_CODE_EXECUTABLE'],
  ])(
    'runs the pinned %s engine even when the parent has an executable override',
    async (agent, override) => {
      const pinned = AGENT_PROFILES.find(known => known.id === agent);
      if (!pinned) throw new Error(`Missing ${agent} profile`);
      const record = join(scratch, `${agent}-environment.json`);
      const parent = jest.replaceProperty(process, 'env', {
        ...process.env,
        [override]: 'alternate-engine',
        TZ: 'UTC',
        STAND_IN_UNRELATED: 'scrub-me',
      });
      try {
        await probeAgent({
          ...pinned,
          command: [
            process.execPath,
            '-e',
            `
          const [override, record, standIn] = process.argv.slice(1);
          require('node:fs').writeFileSync(record, JSON.stringify({
            hasOverride: Object.hasOwn(process.env, override),
            hasUnrelated: Object.hasOwn(process.env, 'STAND_IN_UNRELATED'),
            tz: process.env.TZ,
          }));
          import(require('node:url').pathToFileURL(standIn).href);
        `,
            override,
            record,
            STAND_IN,
          ],
        });
        expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({
          hasOverride: false,
          hasUnrelated: false,
          tz: 'UTC',
        });
        expect(process.env[override]).toBe('alternate-engine');
      } finally {
        parent.restore();
      }
    }
  );

  // A probe must match what a real turn can use. Broken setup must be cleaned up,
  // and an unresponsive adapter must not keep the connector running after quit.
  it('reports an incompatible transport or missing ACP session as unavailable', async () => {
    expect(await probeAgent(profile('no-http'))).toMatchObject({
      state: 'not_working',
    });
    expect(
      await probeAgent(
        profile('ready', {
          command: [
            process.execPath,
            '-e',
            `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method } = JSON.parse(line);
        const result = method === 'initialize' ? { agentCapabilities: { mcpCapabilities: { http: true } } } : {};
        console.log(JSON.stringify({ id, jsonrpc: '2.0', result }));
      });`,
          ],
        })
      )
    ).toMatchObject({ state: 'not_working' });
  });

  it('cleans up a partially prepared switch and reports the broken agent', async () => {
    const marker = join(scratch, 'partial');
    const broken = profile('ready', {
      ownToolsOff: () => ({
        prepare() {
          writeFileSync(marker, 'partial');
          throw new Error('Could not prepare local configuration');
        },
        cleanup() {
          rmSync(marker, { force: true });
        },
      }),
    });
    expect(await probeAgent(broken)).toMatchObject({
      state: 'not_working',
      detail: expect.stringContaining('Could not prepare'),
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps adapter stderr local and redacts credentials from scan failure details', async () => {
    const exited = await probeAgent(
      profile('exits', {
        command: [
          process.execPath,
          '-e',
          "console.error('local diagnostic text'); process.exitCode = 2;",
        ],
      })
    );
    expect(exited.detail).toContain('exit code 2');
    expect(exited.detail).not.toContain('local diagnostic text');
    const signIn = await probeAgent(
      profile('exits', {
        command: [
          process.execPath,
          '-e',
          "console.error('Please sign in for private-example-user'); console.error('shutting down'); process.exitCode = 3;",
        ],
      })
    );
    expect(signIn.state).toBe('sign_in_needed');
    expect(signIn.detail).not.toContain('private-example-user');
    const refused = await probeAgent(
      profile('ready', {
        ownToolsOff: () => ({
          prepare() {
            throw new Error('Refused Bearer example-test-credential');
          },
        }),
      })
    );
    expect(refused.detail).toBe('Refused Bearer [redacted]');
  });

  it('closes ACP stdin so an adapter can dispose its sidecar before exiting', async () => {
    const disposed = join(scratch, 'disposed');
    const command = [
      process.execPath,
      '-e',
      `
      process.stdin.once('end', () => require('node:fs').writeFileSync(process.argv[1], 'disposed'));
      import(require('node:url').pathToFileURL(process.argv[2]).href);
    `,
      disposed,
      STAND_IN,
    ];
    expect(await probeAgent(profile('ready', { command }))).toMatchObject({
      state: 'ready',
    });
    expect(existsSync(disposed)).toBe(true);
  });

  it('allows quitting a scan while the adapter is still initializing', async () => {
    const controller = new AbortController();
    const pids: number[] = [];
    const report = await probeAgent(profile('silent'), {
      timeoutMs: 2_000,
      signal: controller.signal,
      started(pid) {
        pids.push(pid);
        controller.abort();
      },
    });
    expect(report).toMatchObject({
      state: 'not_working',
      detail: expect.stringMatching(/stopped/i),
    });
    expect(pids).toHaveLength(1);
    expect(alive(pids[0])).toBe(false);
  });

  it('continues servicing the connector while a CLI reports its version', async () => {
    const waiting = join(scratch, 'waiting');
    const released = join(scratch, 'released');
    const slowVersion = [
      process.execPath,
      '-e',
      `const fs = require('node:fs');
      fs.writeFileSync(process.argv[1], 'waiting');
      setInterval(() => { if (fs.existsSync(process.argv[2])) { console.log('2.2.9'); process.exit(0); } }, 10);
      setTimeout(() => process.exit(1), 2000);`,
      waiting,
      released,
    ];
    const timer = setInterval(() => {
      if (existsSync(waiting)) writeFileSync(released, 'released');
    }, 10);
    try {
      expect(
        await probeAgent(profile('ready', { versionCommand: slowVersion }, ''))
      ).toMatchObject({ version: '2.2.9' });
    } finally {
      clearInterval(timer);
    }
  });

  it('A5, A6: opens a session in a new, empty directory with the profile’s switch, and stops the agent', async () => {
    const pids: number[] = [];
    const report = await probeAgent(profile('ready'), {
      started: pid => pids.push(pid),
    });
    expect(report).toEqual({
      id: 'opencode',
      version: '2.2.7',
      tried: true,
      state: 'ready',
      detail: null,
      models: null,
    });

    const seen = JSON.parse(readFileSync(record, 'utf8'));
    expect(seen.cwd).not.toBe(process.cwd());
    expect(seen.startedIn).toBe(seen.cwd);
    expect(seen.filesInCwd).toEqual(['stand-in.json']);
    expect(seen.mcpServers).toEqual([]);
    expect(seen.meta).toEqual({ standIn: { ownTools: false } });
    expect(seen.switchInEnvironment).toBe('own-tools-off');
    expect(existsSync(seen.cwd)).toBe(false);
    expect(pids).toHaveLength(1);
    expect(alive(pids[0])).toBe(false);
  });

  it('A1: an agent that asks for a sign-in needs one', async () => {
    expect(await probeAgent(profile('sign-in'))).toEqual({
      id: 'opencode',
      version: '2.2.7',
      tried: true,
      state: 'sign_in_needed',
      detail: 'Authentication required',
      models: null,
    });
  });

  it('A2: an agent that is missing, ends at once or refuses a session is not working, and says why in one line', async () => {
    expect(await probeAgent(profile('broken'))).toEqual({
      id: 'opencode',
      version: '2.2.7',
      tried: true,
      state: 'not_working',
      detail: 'This client is no longer supported.',
      models: null,
    });
    const missing = await probeAgent(
      profile('ready', { command: ['coroid-no-such-agent-binary', 'acp'] })
    );
    expect(missing).toMatchObject({
      version: null,
      tried: false,
      state: 'not_working',
    });
    expect(missing.detail).toContain('coroid-no-such-agent-binary');
    const exits = await probeAgent(profile('exits'));
    expect(exits).toMatchObject({
      version: null,
      tried: false,
      state: 'not_working',
    });
    expect(exits.detail).toMatch(/ended/);
  });

  it('A3: an agent that never answers is given up on, and stopped', async () => {
    const pids: number[] = [];
    const started = Date.now();
    const report = await probeAgent(profile('silent'), {
      timeoutMs: 400,
      started: pid => pids.push(pid),
    });
    expect(report).toMatchObject({ version: null, state: 'not_working' });
    expect(report.detail).toMatch(/did not answer/);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(alive(pids[0])).toBe(false);
  });

  it('A4: a version the profile was not tried on is said to be untried', async () => {
    expect(await probeAgent(profile('ready', {}, '3.0.0'))).toEqual({
      id: 'opencode',
      version: '3.0.0',
      tried: false,
      state: 'ready',
      detail: null,
      models: null,
    });
  });

  const offering = (...flags: string[]): AgentProfile => {
    const base = profile('ready');
    return { ...base, command: [...(base.command ?? []), ...flags] };
  };

  it('B1: reports the models of the session’s model setting and the one it is on, not another setting’s values', async () => {
    const report = await probeAgent(
      offering('--models', 'small,large,huge', '--current-model', 'large')
    );
    expect(report).toMatchObject({ state: 'ready', detail: null });
    expect(report.models).toEqual({
      current: 'large',
      offered: ['small', 'large', 'huge'],
    });
  });

  it('B2: models that come in groups are reported as one list, in the agent’s order', async () => {
    const report = await probeAgent(
      offering('--models', 'a/one,a/two,b/three', '--grouped')
    );
    expect(report.models).toEqual({
      current: 'a/one',
      offered: ['a/one', 'a/two', 'b/three'],
    });
  });

  it('B3: the setting is found by its category under another id, and by its id without a category', async () => {
    const byCategory = await probeAgent(
      offering('--models', 'small,large', '--model-setting', 'llm')
    );
    expect(byCategory.models).toEqual({
      current: 'small',
      offered: ['small', 'large'],
    });
    const byId = await probeAgent(
      offering('--models', 'small,large', '--model-category', 'none')
    );
    expect(byId.models).toEqual({
      current: 'small',
      offered: ['small', 'large'],
    });
  });

  it('B4: an agent whose session offers no choice of model is ready, and says nothing about models', async () => {
    const report = await probeAgent(offering());
    expect(report).toMatchObject({ state: 'ready', models: null });
  });

  it('B5: of thousands of models the report keeps the first ones, and stays a small request', async () => {
    const report = await probeAgent(offering('--many-models', '3000'));
    expect(report.state).toBe('ready');
    expect(report.models?.current).toBe(`provider-0/${'m'.repeat(90)}`);
    expect(report.models?.offered.slice(0, 2)).toEqual([
      `provider-0/${'m'.repeat(90)}`,
      `provider-1/${'m'.repeat(90)}`,
    ]);
    // Three such reports and the rest of a description fit the 100 kB a request to CoRoid may be.
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(32_000);
    expect(report.models?.offered.length).toBeGreaterThan(100);
  });

  it('A8: Claude Code waits for a tool call longer than exec_command may run', () => {
    const claude = AGENT_PROFILES.find(known => known.id === 'claude');
    const env = claude?.ownToolsOff('coroid_0123456789ab').env ?? {};
    expect(Number(env.MCP_TOOL_TIMEOUT)).toBeGreaterThan(30 * 60_000);
  });

  it('A9: Claude Code keeps no transcript of a turn', () => {
    const claude = AGENT_PROFILES.find(known => known.id === 'claude');
    expect(
      claude?.ownToolsOff('coroid_0123456789ab').sessionMeta
    ).toMatchObject({ claudeCode: { options: { persistSession: false } } });
  });

  it('A7: every profile switches its agent’s own tools off, and names the versions it was tried on', () => {
    expect(AGENT_PROFILES.map(known => known.id).sort()).toEqual([
      'antigravity',
      'claude',
      'codex',
      'cursor',
      'opencode',
    ]);
    for (const known of AGENT_PROFILES) {
      const switched = known.ownToolsOff('coroid_0123456789ab');
      expect([known.id, Object.keys(switched).length > 0]).toEqual([
        known.id,
        true,
      ]);
      expect(known.switchedOffBy).toMatch(/\S+ \S+/);
      expect(known.tried('0.0.0-not-a-tried-version')).toBe(false);
    }
    const tried = Object.fromEntries(
      AGENT_PROFILES.map(known => [known.id, known])
    );
    expect(tried.antigravity.tried('1.5.14')).toBe(true);
    expect(tried.antigravity.tried('1.4.0')).toBe(false);
    expect(tried.claude.tried('0.109.1')).toBe(false);
    expect(tried.claude.tried('0.113.0')).toBe(true);
    expect(tried.codex.tried('2.12.1')).toBe(true);
    expect(tried.codex.tried('2.6.0')).toBe(false);
    expect(tried.opencode.tried('2.2.7')).toBe(true);
    // Cursor's CLI updates itself; the profile takes the builds of the month it was tried in (Plan 48).
    expect(tried.cursor.tried('2026.11.13-eacade1')).toBe(true);
    expect(tried.cursor.tried('2026.12.01-0a1b2c3')).toBe(false);
    // Claude and Codex are installed at the adapter version that was tried (Plan 48a), not at whatever is newest.
    expect(ADAPTERS.claude.manifest.dependencies).toEqual({
      '@agentclientprotocol/claude-agent-acp': '0.113.0',
    });
    expect(ADAPTERS.codex.manifest.dependencies).toEqual({
      '@agentclientprotocol/codex-acp': '2.12.1',
    });
  });

  it('A10: Cursor’s permissions file denies its own tools everywhere and allows only the session’s server', () => {
    const cursor = AGENT_PROFILES.find(known => known.id === 'cursor');
    const files = cursor?.ownToolsOff('coroid_0123456789ab').files ?? {};
    expect(Object.keys(files)).toEqual(['.cursor/cli.json']);
    const { permissions } = JSON.parse(files['.cursor/cli.json']) as {
      permissions: { allow: string[]; deny: string[] };
    };
    expect(permissions.allow).toEqual(['Mcp(coroid_0123456789ab:*)']);
    for (const denied of [
      'Shell(*)',
      'Read(**)',
      'Read(/**)',
      'Read(~/**)',
      'Write(**)',
      'Write(/**)',
      'Write(~/**)',
      'WebFetch(*)',
    ]) {
      expect(permissions.deny).toContain(denied);
    }
    expect(cursor?.command).toEqual(['agent', 'acp']);
  });

  it('A11: an agent whose ACP answer names no version is asked with the profile’s own command', async () => {
    const silent = profile(
      'ready',
      {
        versionCommand: [
          process.execPath,
          '-e',
          "console.log('2.2.9 (build x)')",
        ],
      },
      ''
    );
    expect(await probeAgent(silent)).toMatchObject({
      version: '2.2.9',
      tried: true,
      state: 'ready',
    });
    expect(await probeAgent(profile('ready', {}, ''))).toMatchObject({
      version: null,
      tried: false,
    });
  });

  it('A12: an agent that refuses on this machine is not started, and says why', async () => {
    rmSync(record, { force: true });
    const refusing = profile('ready', {
      refuses: () => 'Its settings run tools without asking',
    });
    expect(await probeAgent(refusing)).toEqual({
      id: 'opencode',
      version: null,
      tried: false,
      state: 'not_working',
      detail: 'Its settings run tools without asking',
      models: null,
    });
    expect(existsSync(record)).toBe(false);
  });

  it('A13: Cursor’s own settings decide whether it may be used', () => {
    const home = mkdtempSync(join(scratch, 'home-'));
    const refusal = () =>
      agentProfiles(home)
        .find(known => known.id === 'cursor')
        ?.refuses?.() ?? null;
    const settings = (content: string) => {
      mkdirSync(join(home, '.cursor'), { recursive: true });
      writeFileSync(join(home, '.cursor', 'cli-config.json'), content);
    };
    // No settings file: Cursor's defaults ask first.
    expect(refusal()).toBeNull();
    settings(
      JSON.stringify({
        approvalMode: 'allowlist',
        autoAcceptWebSearch: false,
        permissions: { allow: ['Shell(ls)'] },
      })
    );
    expect(refusal()).toBeNull();
    settings(JSON.stringify({ approvalMode: 'auto-run' }));
    expect(refusal()).toMatch(/auto-run/);
    settings(
      JSON.stringify({ approvalMode: 'allowlist', autoAcceptWebSearch: true })
    );
    expect(refusal()).toMatch(/web search/i);
    settings('{ not json');
    expect(refusal()).toMatch(/could not be read/);
    for (const malformed of [null, [], { autoAcceptWebSearch: 'yes' }]) {
      settings(JSON.stringify(malformed));
      expect(refusal()).toMatch(/cannot tell/);
    }
  });

  it('A14: Antigravity starts with isolated strict settings, disables default customizations, and cleans up its temporary CLI dir', () => {
    const home = mkdtempSync(join(scratch, 'agy-home-'));
    const geminiBin = join(home, '.gemini', 'bin');
    mkdirSync(geminiBin, { recursive: true });
    writeFileSync(join(geminiBin, 'agy'), '#!/bin/sh\necho 1.5.14\n', {
      mode: 0o755,
    });
    const agy = agentProfiles(home).find(known => known.id === 'antigravity');
    expect(agy).toBeDefined();
    expect(agy?.command?.[1]).toBe('acp');
    expect(agy?.mode).toBe('default');
    expect(agy?.assumesHttpMcp).toBe(true);
    const switched = agy!.ownToolsOff('coroid_0123456789ab');
    expect(switched.args).toContain('--include-default-customizations=false');
    const cliDirFlagAt = switched.args?.indexOf('--cli_dir_name') ?? -1;
    expect(cliDirFlagAt).toBeGreaterThanOrEqual(0);
    const cliDirName = switched.args![cliDirFlagAt + 1]!;
    const settingsPath = join(
      home,
      '.gemini',
      'antigravity-cli',
      cliDirName,
      'settings.json'
    );
    expect(existsSync(settingsPath)).toBe(false);
    switched.prepare?.();
    expect(existsSync(settingsPath)).toBe(true);
    const written = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      toolPermission: string;
      allowNonWorkspaceAccess: boolean;
      permissions: { deny: string[] };
    };
    expect(written.toolPermission).toBe('strict');
    expect(written.allowNonWorkspaceAccess).toBe(false);
    for (const denied of [
      'read_file(*)',
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
    ]) {
      expect(written.permissions.deny).toContain(denied);
    }
    switched.cleanup?.();
    expect(
      existsSync(join(home, '.gemini', 'antigravity-cli', cliDirName))
    ).toBe(false);
  });

  it('B6: captures human-readable model labels dynamically from ACP configOptions without hardcoding models', () => {
    const setting = modelSetting({
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'fable',
          options: [
            {
              value: 'default',
              name: 'Default (recommended)',
              description: 'Opus 5.5',
            },
            {
              value: 'opus',
              name: 'Opus 5.5',
              description: 'For complex work',
            },
            {
              value: 'fable',
              name: 'Fable 5.2',
              description: 'For your toughest challenges',
            },
            { value: 'same-id', name: 'SAME-ID' },
          ],
        },
      ],
    });
    expect(setting?.offered).toEqual(['default', 'opus', 'fable', 'same-id']);
    expect(reportedModelLabels(setting!.offered, setting!.labels)).toEqual({
      default: 'Default — Opus 5.5',
      opus: 'Opus 5.5',
      fable: 'Fable 5.2',
    });
  });
});
