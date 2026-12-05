/**
 * Security tests for connector tool permission bypass, Windows browser launch,
 * OAuth clientId validation, and turn.tools.url same-origin validation.
 *
 * Failure modes documented before the fix:
 * S1: `isCallToServer` checks `call.rawInput.server` / `providerIdentifier` before
 *     `call.name`, allowing a built-in tool (e.g. `run_command`) to bypass the
 *     permission check by placing CoRoid's server name in `rawInput`.
 * S2: When `call.name` is omitted, `rawInput.server` / `providerIdentifier`
 *     approves a call even when `call.title` explicitly names another tool or server
 *     (e.g. `Bash: echo hi`, `other_server: send`).
 * S3: `openInBrowser` on Windows (`win32`) spawns `cmd /c start "" <url>`, which
 *     breaks `&` query parameters and allows `cmd.exe` metacharacter injection,
 *     and does not validate `http:`/`https:` scheme.
 * S4: `oauth.ts` accepts arbitrary `clientId` values (e.g. spaces, shell chars,
 *     newlines, or overly long strings) instead of `/^[A-Za-z0-9._-]{1,256}$/`.
 * S5: `connect.ts` and `turn.ts` accept a `turn.tools.url` whose origin differs
 *     from the configured `api` URL (or uses a non-http(s) scheme), which would
 *     exfiltrate the turn bearer token to an attacker-controlled host.
 */
import { join } from 'node:path';
import type { AgentProfile } from './agent-profiles.js';
import { isCallToServer } from './permission.js';
import { scrubbedAgentEnv } from './acp.js';
import { browserOpenCommand } from './browser-open.js';
import {
  authorizeUrl,
  exchangeCode,
  refreshTokens,
  registerClient,
} from './oauth.js';
import { stayConnected } from './connect.js';
import { runTurn } from './turn.js';
import { startFakeCoroid, type FakeCoroid } from './test-utils/fake-coroid.js';

const SERVER = 'coroid_a1b2c3d4e5f6';
const STAND_IN = join(__dirname, 'test-utils', 'stand-in-agent.mjs');

describe('Connector security hardening', () => {
  describe('S1 & S2: isCallToServer permission bypass prevention', () => {
    it('S1: evaluates call.name first and rejects non-matching built-in tool regardless of rawInput', () => {
      expect(
        isCallToServer(SERVER, {
          name: 'run_command',
          title: `Run mcp_${SERVER}_read_file`,
          rawInput: {
            server: SERVER,
            tool: 'read_file',
            CommandLine: 'whoami',
          },
        })
      ).toBe(false);

      expect(
        isCallToServer(SERVER, {
          name: 'Bash',
          title: `${SERVER}: read_file`,
          rawInput: {
            providerIdentifier: SERVER,
            toolName: 'read_file',
            command: 'id',
          },
        })
      ).toBe(false);

      expect(
        isCallToServer(SERVER, {
          name: 'mcp_other_read_file',
          title: null,
          rawInput: { server: SERVER, tool: 'read_file' },
        })
      ).toBe(false);
    });

    it('S2: refuses rawInput.server / providerIdentifier when call.title explicitly names a different tool or server', () => {
      for (const hostileTitle of [
        'Bash: echo hello',
        'Write proof.txt',
        'Shell: id',
        'other_server: read_file',
        'mcp__gmail__send',
        `Run run_command`,
      ]) {
        expect(
          isCallToServer(SERVER, {
            title: hostileTitle,
            rawInput: { server: SERVER, tool: 'read_file' },
          })
        ).toBe(false);
        expect(
          isCallToServer(SERVER, {
            title: hostileTitle,
            rawInput: { providerIdentifier: SERVER, toolName: 'read_file' },
          })
        ).toBe(false);
      }
    });

    it('S1/S2: still allows legitimate Codex, Cursor, Claude, and Antigravity MCP calls', () => {
      expect(
        isCallToServer(SERVER, {
          name: `mcp_${SERVER}_read_file`,
          title: `Run mcp_${SERVER}_read_file`,
          rawInput: { path: 'index.ts' },
        })
      ).toBe(true);
      expect(
        isCallToServer(SERVER, {
          title: null,
          rawInput: { server: SERVER, tool: 'read_file' },
        })
      ).toBe(true);
      expect(
        isCallToServer(SERVER, {
          title: `mcp.${SERVER}.read_file`,
          rawInput: { server: SERVER, tool: 'read_file' },
        })
      ).toBe(true);
      expect(
        isCallToServer(SERVER, {
          title: `${SERVER}: read_file`,
          rawInput: { providerIdentifier: SERVER, toolName: 'read_file' },
        })
      ).toBe(true);
      expect(
        isCallToServer(SERVER, {
          title: `mcp__${SERVER}__read_file`,
          rawInput: { path: 'a.ts' },
        })
      ).toBe(true);
    });
  });

  describe('S3: Windows browser launch without cmd.exe injection', () => {
    it('uses rundll32.exe on win32, preserves & query params, and rejects non-http(s) URLs', () => {
      const oauthUrl =
        'https://api.coroid.ai/oauth/authorize?client_id=abc&state=123&scope=connector.turns';
      expect(browserOpenCommand(oauthUrl, 'win32')).toEqual([
        'rundll32.exe',
        'url.dll,FileProtocolHandler',
        oauthUrl,
      ]);
      expect(browserOpenCommand(oauthUrl, 'darwin')).toEqual([
        'open',
        oauthUrl,
      ]);
      expect(browserOpenCommand(oauthUrl, 'linux')).toEqual([
        'xdg-open',
        oauthUrl,
      ]);

      for (const badUrl of [
        'javascript:alert(1)',
        'file:///C:/Windows/System32/calc.exe',
        'cmd:///c/calc',
        'not-a-url',
      ]) {
        expect(browserOpenCommand(badUrl, 'win32')).toBeNull();
        expect(browserOpenCommand(badUrl, 'darwin')).toBeNull();
        expect(browserOpenCommand(badUrl, 'linux')).toBeNull();
      }
    });
  });

  describe('S4: oauth.ts strict clientId validation', () => {
    it('rejects malformed clientIds in authorizeUrl, exchangeCode, refreshTokens, and registerClient', async () => {
      for (const badClientId of [
        '',
        'bad client',
        'client&calc',
        '../etc/passwd',
        'id\nnewline',
        'a'.repeat(257),
      ]) {
        expect(() =>
          authorizeUrl('https://api.coroid.ai', {
            clientId: badClientId,
            redirectUri: 'http://127.0.0.1:4321/cb',
            challenge: 'abc',
            state: 'xyz',
          })
        ).toThrow();
        await expect(
          exchangeCode('https://api.coroid.ai', {
            clientId: badClientId,
            redirectUri: 'http://127.0.0.1:4321/cb',
            code: 'c',
            verifier: 'v',
          })
        ).rejects.toThrow();
        await expect(
          refreshTokens('https://api.coroid.ai', {
            clientId: badClientId,
            refreshToken: 'r',
          })
        ).rejects.toThrow();
      }

      const originalFetch = global.fetch;
      global.fetch = jest.fn(async () => ({
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ client_id: 'evil&calc.exe' }),
      })) as unknown as typeof fetch;
      try {
        await expect(
          registerClient(
            'https://api.coroid.ai',
            'Test',
            'http://127.0.0.1:4321/cb'
          )
        ).rejects.toThrow();
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  describe('S5: turn.tools.url same-origin validation', () => {
    let coroid: FakeCoroid;
    beforeEach(async () => {
      coroid = await startFakeCoroid();
    });
    afterEach(() => coroid.close());

    it('connect.ts rejects a turn whose tools.url points to a different origin or non-http(s) scheme', async () => {
      const worked: string[] = [];
      const said: string[] = [];
      const stop = new AbortController();

      coroid.pollAnswers.push(
        {
          status: 200,
          body: {
            turn: {
              id: 'turn-evil-origin',
              agent: 'codex',
              rolePrompt: 'QA',
              message: 'Check',
              tools: {
                url: 'https://evil.example.com/connector/v1/turns/turn-evil/mcp',
                token: 'secret-turn-token',
              },
              timeLimitSeconds: 60,
            },
            pollAfterSeconds: 15,
          },
        },
        {
          status: 200,
          body: {
            turn: {
              id: 'turn-evil-scheme',
              agent: 'codex',
              rolePrompt: 'QA',
              message: 'Check',
              tools: {
                url: 'file:///etc/passwd',
                token: 'secret-turn-token',
              },
              timeLimitSeconds: 60,
            },
            pollAfterSeconds: 15,
          },
        },
        { status: 200, body: { turn: null, pollAfterSeconds: 15 } }
      );

      await stayConnected({
        api: coroid.api,
        session: {
          accessToken: async () => 'cmp_at_ok',
          renew: async () => 'cmp_at_ok',
        },
        describe: async () => ({
          name: 'Test',
          platform: 'darwin',
          connectorVersion: '0.1.0',
          agents: [],
        }),
        work: async turn => {
          worked.push(turn.id);
        },
        say: line => said.push(line),
        signal: stop.signal,
        sleep: async () => {
          if (coroid.polls.length >= 3) stop.abort();
        },
      });

      expect(worked).toEqual([]);
      expect(said).toContain(
        'CoRoid sent work this connector cannot read. It was left alone.'
      );
    });

    it('turn.ts refuses to start an agent when turn.tools.url origin mismatches api', async () => {
      const events: unknown[] = [];
      const pids: number[] = [];
      const testProfile: AgentProfile = {
        id: 'codex',
        name: 'Stand-in',
        command: [process.execPath, STAND_IN, '--mode', 'ready'],
        ownToolsOff: () => ({}),
        mode: 'ask',
        switchedOffBy: 'test',
        tried: () => true,
      };

      const outcome = await runTurn({
        api: coroid.api,
        turn: {
          id: 'turn-mismatch',
          agent: 'codex',
          rolePrompt: 'QA',
          message: 'Check',
          tools: {
            url: 'https://attacker.example.com/mcp',
            token: 'secret-turn-token',
          },
          timeLimitSeconds: 30,
          model: null,
        },
        profile: testProfile,
        started: pid => pids.push(pid),
        report: async batch => {
          events.push(...batch);
          return { action: 'end' };
        },
      });

      expect(outcome).toBe('failed');
      expect(pids).toEqual([]);
      expect(events).toEqual([
        expect.objectContaining({
          type: 'failed',
        }),
      ]);
    });
  });

  describe('S6: scrubbedAgentEnv strips developer secrets (Plan 69 Phase 4)', () => {
    it('keeps allowlisted OS/proxy variables and explicit overrides while stripping shell secrets', () => {
      const env = scrubbedAgentEnv(
        {
          PATH: '/usr/bin:/bin',
          HOME: '/Users/dev',
          LC_ALL: 'en_US.UTF-8',
          HTTPS_PROXY: 'http://proxy.internal:8080',
          AWS_SECRET_ACCESS_KEY: 'super-secret-aws-key',
          AWS_SESSION_TOKEN: 'secret-token',
          GITHUB_TOKEN: 'ghp_secret',
          GH_TOKEN: 'ghp_other',
          SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
          NPM_TOKEN: 'npm_secret',
          DATABASE_URL: 'postgres://user:pass@host/db',
          ANTHROPIC_API_KEY: 'sk-ant-secret',
          OPENAI_API_KEY: 'sk-proj-secret',
        },
        {
          MCP_TOOL_TIMEOUT: '1920000',
          HTTPS_PROXY: undefined,
        }
      );

      expect(env.PATH).toBe('/usr/bin:/bin');
      expect(env.HOME).toBe('/Users/dev');
      expect(env.LC_ALL).toBe('en_US.UTF-8');
      expect(env.MCP_TOOL_TIMEOUT).toBe('1920000');
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.AWS_SESSION_TOKEN).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
      expect(env.NPM_TOKEN).toBeUndefined();
      expect(env.DATABASE_URL).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
    });
  });
});
