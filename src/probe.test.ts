import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'smol-toml';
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
 *
 * Codex's own MCP servers (2026-12-13: a turn's Codex called the person's
 * `node_repl` server, which ran a command on the machine without asking),
 * written before the code:
 * A15 an MCP server the person's Codex configuration (`~/.codex/config.toml`)
 *     names in a `[mcp_servers.<name>]` table (bare or quoted, with or
 *     without sub-tables) is still on in a turn;
 *     a server named in a form the connector does not read (an array of
 *     tables, a profile's servers) is left on, instead of Codex being
 *     refused;
 *     a name the configuration does not hold is switched off (Codex then
 *     refuses its whole configuration: "invalid transport"), as are names
 *     that are only in a comment or inside a multi-line string;
 *     a missing configuration refuses Codex, or one that cannot be read
 *     does not;
 *     the servers switched off in a turn are not the ones the configuration
 *     names when the turn starts.
 *
 * CoRoid Review on #2744, written before the code:
 * A16 a server whose key reaches `mcp_servers.<name>` in a form the connector
 *     skipped is left on: a quoted key with a TOML escape
 *     (`"mcp_\u0073ervers"`, `\U0000…`), keys under an `[mcp_servers]`
 *     table, dotted keys at the top level; or a line the connector cannot
 *     read (an escape TOML does not have, a line that is no table or key, a
 *     value left open) is skipped instead of refused; or the lines of a
 *     multi-line array are read as tables.
 * A17 a server of Codex's system or managed configuration
 *     (`/etc/codex/config.toml`, `/etc/codex/managed_config.toml`) is left
 *     on, or one of those files that cannot be read is taken as empty.
 * A18 the configuration names other servers once Codex has opened its
 *     session than when the turn read it, and the turn is not told.
 * A19 a refusal, which goes to CoRoid as the turn's reason, names the
 *     person's home directory instead of `~/.codex/config.toml`.
 *
 * CoRoid Review on #2744, second round, written before the code:
 * A20 a configuration that is TOML is read otherwise than TOML reads it:
 *     words inside a multi-line string taken for a table (an escaped quote
 *     before its closing quotes), or servers written inline at the top
 *     refused although TOML names them plainly; a document that is not
 *     TOML is read at all; `mcp_servers` or a server that is no table, or a
 *     server's name with other characters than letters, digits, `-` and `_`
 *     (a dot would split a key Codex is given), is switched off as if it
 *     were well formed instead of refusing Codex.
 *
 * Connector 0.9.4, Codex in a home of the connector's own (2026-12-20: in the
 * person's home, a turn's Codex started node_repl, computer use, ChatGPT's
 * apps, Stripe and Linear, and ran the person's hooks 1,625 times, though
 * the session's own settings switched all of it off: codex-acp gives Codex
 * those settings per session, and Codex starts these with its process),
 * written before the code:
 * C1 a turn's Codex runs in the person's Codex home (`~/.codex`), so their
 *    plugins and the servers those bring, ChatGPT's apps and their hooks
 *    reach CoRoid's turn;
 * C2 the connector's Codex home can be read by other users of the machine,
 *    or its configuration does not switch Codex's own features off when
 *    Codex starts, or does not switch off the servers of Codex's system
 *    configuration there, or a configuration someone changed is kept; or it
 *    is written again though it is the same, which wakes every watcher of
 *    the file at each turn;
 * C3 the person's own Codex configuration, which Codex no longer reads,
 *    still decides whether Codex may be used, or which servers a turn
 *    switches off. (A19 then no longer arises: no file in the person's home
 *    is read for Codex.)
 */
const STAND_IN = join(__dirname, 'test-utils', 'stand-in-agent.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'coroid-connector-probe-'));
const record = join(scratch, 'record.json');
/** The profiles as on a machine of the test's own: Codex's switch writes the configuration of its home there. */
const isolatedProfiles = (): AgentProfile[] =>
  agentProfiles(
    mkdtempSync(join(scratch, 'home-')),
    mkdtempSync(join(scratch, 'etc-'))
  );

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
      const pinned = isolatedProfiles().find(known => known.id === agent);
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
    for (const known of isolatedProfiles()) {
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
    expect(tried.codex.tried('2.14.1')).toBe(true);
    expect(tried.codex.tried('2.12.1')).toBe(false);
    expect(tried.opencode.tried('2.2.7')).toBe(true);
    // Cursor's CLI updates itself; the profile takes the builds of the month it was tried in (Plan 48).
    expect(tried.cursor.tried('2026.11.13-eacade1')).toBe(true);
    expect(tried.cursor.tried('2026.12.01-0a1b2c3')).toBe(false);
    // Claude and Codex are installed at the adapter version that was tried (Plan 48a), not at whatever is newest.
    expect(ADAPTERS.claude.manifest.dependencies).toEqual({
      '@agentclientprotocol/claude-agent-acp': '0.113.0',
    });
    expect(ADAPTERS.codex.manifest.dependencies).toEqual({
      '@agentclientprotocol/codex-acp': '2.14.1',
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

  it('A15: Codex starts with every MCP server of its system configuration switched off', () => {
    const home = mkdtempSync(join(scratch, 'codex-home-'));
    const system = mkdtempSync(join(scratch, 'codex-etc-'));
    const codex = () => {
      const known = agentProfiles(home, system).find(one => one.id === 'codex');
      if (!known) throw new Error('no Codex profile');
      return known;
    };
    const config = (content: string) => {
      writeFileSync(join(system, 'config.toml'), content);
    };
    const codexConfig = (): Record<string, unknown> =>
      JSON.parse(
        codex().ownToolsOff('coroid_0123456789ab').env?.CODEX_CONFIG ?? '{}'
      ) as Record<string, unknown>;

    // No configuration: nothing to switch off.
    expect(codex().refuses?.()).toBeNull();
    expect(codexConfig().mcp_servers).toBeUndefined();

    config(
      [
        'model = "gpt-6.3-astra" # [mcp_servers.in_a_comment]',
        'developer_instructions = """',
        '[mcp_servers.inside_a_string]',
        '"""',
        '[features]',
        'apps = true',
        '',
        '[mcp_servers.linear]',
        'url = "https://mcp.linear.app/mcp"',
        '',
        '[ mcp_servers . "node_repl" ]',
        'command = "/Applications/Some.app/node_repl"',
        '[mcp_servers.node_repl.env]',
        'NODE_PATH = "/x" # mcp_servers in a comment',
        "[mcp_servers.'openseo-2']",
        'enabled = true',
        '[mcp_servers.computer-use]',
        'enabled = false',
        '# [mcp_servers.commented_out]',
        '[notice.model_migrations]',
        '"gpt-5.2" = "gpt-5.2-codex"',
      ].join('\n')
    );
    expect(codex().refuses?.()).toBeNull();
    expect(codexConfig()).toEqual({
      features: {
        shell_tool: false,
        unified_exec: false,
        apps: false,
        plugins: false,
        multi_agent: false,
        view_image: false,
        image_generation: false,
        browser_use: false,
        computer_use: false,
      },
      web_search: 'disabled',
      mcp_servers: {
        linear: { enabled: false },
        node_repl: { enabled: false },
        'openseo-2': { enabled: false },
        'computer-use': { enabled: false },
      },
    });

    // Forms the connector does not read: Codex is not used, and a turn does not start it.
    for (const unread of [
      '[mcp_servers]\nlinear = "https://mcp.linear.app/mcp"',
      '[[mcp_servers.linear]]\nurl = "https://mcp.linear.app/mcp"',
      '[profiles.work.mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"',
      '[mcp_servers."unterminated]',
    ]) {
      config(unread);
      expect([unread, codex().refuses?.()]).toEqual([
        unread,
        expect.stringMatching(/MCP servers/),
      ]);
      expect(() => codex().ownToolsOff('coroid_0123456789ab')).toThrow(
        /MCP servers/
      );
    }

    // A configuration that cannot be read is refused, not taken as empty.
    rmSync(join(system, 'config.toml'));
    mkdirSync(join(system, 'config.toml'));
    expect(codex().refuses?.()).toMatch(/could not be read/);
    expect(() => codex().ownToolsOff('coroid_0123456789ab')).toThrow(
      /could not be read/
    );
  });

  describe('Codex in a home of the connector’s own', () => {
    const features = [
      'apps',
      'plugins',
      'remote_plugin',
      'hooks',
      'shell_snapshot',
      'shell_tool',
      'unified_exec',
      'multi_agent',
      'browser_use',
      'computer_use',
      'image_generation',
      'view_image',
    ];
    const setUp = () => {
      const home = mkdtempSync(join(scratch, 'codex-home-'));
      const system = mkdtempSync(join(scratch, 'codex-etc-'));
      const codex = () => {
        const known = agentProfiles(home, system).find(
          one => one.id === 'codex'
        );
        if (!known) throw new Error('no Codex profile');
        return known;
      };
      const own = join(home, '.coroid', 'connector', 'codex');
      return { home, system, codex, own, file: join(own, 'config.toml') };
    };
    const readToml = (file: string) =>
      parse(readFileSync(file, 'utf8')) as {
        features?: Record<string, unknown>;
        web_search?: unknown;
        mcp_servers?: Record<string, unknown>;
      };

    it('C1, C3: a turn’s Codex runs in the connector’s home, and the person’s own Codex configuration plays no part', () => {
      const { home, codex, own } = setUp();
      // The person's own Codex: servers, and a form that refused Codex while the connector read it.
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(
        join(home, '.codex', 'config.toml'),
        '[mcp_servers.node_repl]\ncommand = "x"\n[profiles.work.mcp_servers.linear]\nurl = "y"'
      );
      expect(codex().refuses?.()).toBeNull();
      const env = codex().ownToolsOff('coroid_0123456789ab').env ?? {};
      expect(env.CODEX_HOME).toBe(own);
      expect(
        (JSON.parse(env.CODEX_CONFIG ?? '{}') as Record<string, unknown>)
          .mcp_servers
      ).toBeUndefined();

      // Not even a configuration of the person's that cannot be read refuses Codex now.
      rmSync(join(home, '.codex', 'config.toml'));
      mkdirSync(join(home, '.codex', 'config.toml'));
      expect(codex().refuses?.()).toBeNull();
    });

    it('C2: the connector’s Codex home is its own, and its configuration switches Codex’s own features off when Codex starts', () => {
      const { system, codex, own, file } = setUp();
      codex().ownToolsOff('coroid_0123456789ab');
      if (process.platform !== 'win32') {
        expect(statSync(own).mode & 0o777).toBe(0o700);
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
      const written = readToml(file);
      for (const feature of features)
        expect([feature, written.features?.[feature]]).toEqual([
          feature,
          false,
        ]);
      expect(written.web_search).toBe('disabled');
      expect(written.mcp_servers).toBeUndefined();

      // The same configuration is not written again: each write wakes every watcher of the file.
      const before = statSync(file).ino;
      codex().ownToolsOff('coroid_0123456789ab');
      expect(statSync(file).ino).toBe(before);

      // One someone changed is written again before the next turn.
      writeFileSync(file, '[features]\nplugins = true\nhooks = true\n');
      codex().ownToolsOff('coroid_0123456789ab');
      expect(readToml(file).features).toMatchObject({
        plugins: false,
        hooks: false,
      });

      // The system's servers are switched off there too, so Codex does not start them with its process.
      writeFileSync(
        join(system, 'config.toml'),
        '[mcp_servers.corp]\nurl = "x"\n[mcp_servers.corp-two]\ncommand = "y"'
      );
      codex().ownToolsOff('coroid_0123456789ab');
      expect(readToml(file).mcp_servers).toEqual({
        corp: { enabled: false },
        'corp-two': { enabled: false },
      });
    });
  });

  describe('Codex’s configuration as Codex reads it', () => {
    const home = mkdtempSync(join(scratch, 'codex-home-'));
    const system = mkdtempSync(join(scratch, 'codex-etc-'));
    const user = join(system, 'config.toml');
    const codex = () => {
      const known = agentProfiles(home, system).find(one => one.id === 'codex');
      if (!known) throw new Error('no Codex profile');
      return known;
    };
    const write = (file: string, content: string) => {
      mkdirSync(dirname(file), { recursive: true });
      rmSync(file, { recursive: true, force: true });
      writeFileSync(file, content);
    };
    const switchedOff = (): string[] =>
      Object.keys(
        (
          JSON.parse(
            codex().ownToolsOff('coroid_0123456789ab').env?.CODEX_CONFIG ?? '{}'
          ) as { mcp_servers?: Record<string, unknown> }
        ).mcp_servers ?? {}
      );
    afterEach(() => {
      rmSync(join(home, '.codex'), { recursive: true, force: true });
      rmSync(system, { recursive: true, force: true });
      mkdirSync(system);
    });

    it('A16: every key that reaches mcp_servers.<name> is read, escapes too, and anything unread refuses Codex', () => {
      const read: Array<[string, string[]]> = [
        ['[mcp_servers]\nlinear = { url = "x" }', ['linear']],
        [
          '[mcp_servers]\nlinear.url = "x"\nnode_repl.command = "y"',
          ['linear', 'node_repl'],
        ],
        ['mcp_servers.linear.url = "x"', ['linear']],
        ['"mcp_servers".linear.url = "x"', ['linear']],
        ['["mcp_\\u0073ervers".linear]\nurl = "x"', ['linear']],
        ['["mcp_\\U00000073ervers"."lin\\u0065ar"]\nurl = "x"', ['linear']],
        ['"mcp_\\u0073ervers".linear.url = "x"', ['linear']],
        [
          'args = [\n  "[mcp_servers.not_a_table]",\n  [ "nested" ],\n  """\n[mcp_servers.in_a_string]\n""",\n]\n[mcp_servers.linear]\nurl = "x"',
          ['linear'],
        ],
      ];
      for (const [form, names] of read) {
        write(user, form);
        expect([form, codex().refuses?.()]).toEqual([form, null]);
        expect([form, switchedOff()]).toEqual([form, names]);
      }
      for (const unread of [
        '["mcp_\\q".linear]\nurl = "x"',
        '"mcp_\\u0073ervers" = ["linear"]',
        '[mcp_servers.linear]\nurl = "x"\nthis is no toml',
        '[mcp_servers.linear]\nargs = [\n  "unclosed"',
        '[mcp_servers.linear] trailing',
      ]) {
        write(user, unread);
        expect([unread, codex().refuses?.()]).toEqual([
          unread,
          expect.stringMatching(/MCP servers/),
        ]);
      }
    });

    it('A20: Codex’s configuration is read as TOML reads it, and servers TOML does not hold as named tables refuse Codex', () => {
      const read: Array<[string, string[]]> = [
        [
          'mcp_servers = { linear = { url = "x" }, node_repl = {} }',
          ['linear', 'node_repl'],
        ],
        [
          'notes = """x' +
            '\\' +
            '"""\n[mcp_servers.inside_a_string]\nurl = "y"\n"""\n[mcp_servers.linear]\nurl = "x"',
          ['linear'],
        ],
        [
          "notes = '''\n[mcp_servers.inside_a_literal]\n'''\n[mcp_servers.linear]\nurl = 'x'",
          ['linear'],
        ],
      ];
      for (const [form, names] of read) {
        write(user, form);
        expect([form, codex().refuses?.()]).toEqual([form, null]);
        expect([form, switchedOff()]).toEqual([form, names]);
      }
      for (const refused of [
        '[mcp_servers]\nlinear = "x"',
        'mcp_servers = ["linear"]',
        '[mcp_servers."a.b"]\nurl = "x"',
        '[mcp_servers."with space"]\nurl = "x"',
        '[mcp_servers.linear]\nurl = "x"\n[mcp_servers.linear]\nurl = "y"',
      ]) {
        write(user, refused);
        expect([refused, codex().refuses?.()]).toEqual([
          refused,
          expect.stringMatching(/MCP servers/),
        ]);
      }
    });

    it('A17: the system and managed configurations’ servers are switched off, and one that cannot be read refuses Codex', () => {
      write(
        join(system, 'config.toml'),
        '[mcp_servers.corp]\nurl = "x"\n[mcp_servers.corp.env]\nA = "1"'
      );
      write(
        join(system, 'managed_config.toml'),
        '[mcp_servers.managed]\ncommand = "y"'
      );
      // C3: the person's own configuration is not Codex's in a turn any more.
      write(
        join(home, '.codex', 'config.toml'),
        '[mcp_servers.linear]\nurl = "x"'
      );
      expect(codex().refuses?.()).toBeNull();
      expect(switchedOff().sort()).toEqual(['corp', 'managed']);

      rmSync(join(system, 'managed_config.toml'));
      mkdirSync(join(system, 'managed_config.toml'));
      expect(codex().refuses?.()).toBe(
        `Codex's configuration (${join(system, 'managed_config.toml')}) could not be read, so CoRoid cannot tell which MCP servers Codex would start`
      );
    });

    it('A18: a switch whose configuration names other servers once the session is open says so', () => {
      write(user, '[mcp_servers.linear]\nurl = "x"');
      const switched = codex().ownToolsOff('coroid_0123456789ab');
      expect(switched.confirm?.()).toBeNull();
      write(
        user,
        '[mcp_servers.linear]\nurl = "x"\n[mcp_servers.added]\nurl = "y"'
      );
      expect(switched.confirm?.()).toMatch(/changed while the turn started/);
      write(user, '[profiles.work.mcp_servers.linear]\nurl = "x"');
      expect(switched.confirm?.()).toMatch(/MCP servers/);
    });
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
