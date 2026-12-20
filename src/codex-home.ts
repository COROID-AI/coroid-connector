import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { scrubbedAgentEnv } from './acp.js';

/**
 * Codex in a home of the connector's own (connector 0.9.4). Codex starts with
 * what its home holds (`CODEX_HOME`, `~/.codex` unless set): the person's
 * plugins and the MCP servers they bring, ChatGPT's apps, hooks. The
 * connector's switch for a session (`CODEX_CONFIG`) does not reach those:
 * codex-acp gives Codex those settings per session, and Codex starts the
 * rest with its process. In the person's home a turn's Codex started
 * node_repl, computer use, ChatGPT's apps, Stripe and Linear, and ran the
 * person's hooks at every call (2026-12-20); and it opened each session
 * beside the gigabytes of sessions and databases the person's Codex keeps.
 *
 * So a turn's Codex runs in `~/.coroid/connector/codex`: signed in once for
 * the connector (`coroid-connector add codex`), with a configuration the
 * connector writes, which turns Codex's own features off when Codex starts.
 * The person's own Codex, its sign-in and its sessions are left alone.
 */
export const codexHome = (home: string): string =>
  join(home, '.coroid', 'connector', 'codex');

/** Codex's own features, off for its whole process (the names of Codex 0.177). */
const FEATURES_OFF = [
  'apps',
  'plugins',
  'remote_plugin',
  'plugin_sharing',
  'hooks',
  'shell_snapshot',
  'shell_tool',
  'unified_exec',
  'multi_agent',
  'view_image',
  'image_generation',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'memories',
  'skill_mcp_dependency_install',
  'tool_suggest',
];

/**
 * The connector's Codex configuration. `servers` are the names Codex's system
 * configuration gives its servers (`codexOwnServers`, letters, digits, `-`
 * and `_` only, so each is a bare TOML key); each is switched off here, for
 * the process, as well as in the session's settings.
 */
export function codexHomeConfig(servers: string[]): string {
  const lines = [
    "# Written by the CoRoid connector for the Codex it starts for CoRoid's turns.",
    '# It is written again before a turn whenever it differs: change nothing here.',
    'web_search = "disabled"',
    '',
    '[features]',
    ...FEATURES_OFF.map(feature => `${feature} = false`),
  ];
  for (const server of servers)
    lines.push('', `[mcp_servers.${server}]`, 'enabled = false');
  return `${lines.join('\n')}\n`;
}

/** The connector's Codex home, there and readable only by the person. */
function ownCodexHome(home: string): string {
  const directory = codexHome(home);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  return directory;
}

const missing = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT';

/**
 * Writes the connector's Codex configuration when it differs from what is
 * there (each write wakes every watcher of the file, and Codex watches it),
 * all at once, so a Codex starting meanwhile reads the old file or the new
 * one. Returns the home, for `CODEX_HOME`.
 */
export function prepareCodexHome(home: string, servers: string[]): string {
  const directory = ownCodexHome(home);
  const file = join(directory, 'config.toml');
  const content = codexHomeConfig(servers);
  let current: string | null = null;
  try {
    current = readFileSync(file, 'utf8');
  } catch (error) {
    if (!missing(error)) throw error;
  }
  if (current === content) return directory;
  const written = `${file}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(written, content, { mode: 0o600 });
    renameSync(written, file);
  } finally {
    rmSync(written, { force: true });
  }
  return directory;
}

/** Runs the adapter's own Codex (`codex-acp cli …`) in the connector's home, without the person's shell secrets. */
function codexCli(
  entry: string,
  home: string,
  args: string[],
  stdio: 'ignore' | 'inherit'
): Promise<number | null> {
  const env = scrubbedAgentEnv(process.env, {
    CODEX_HOME: ownCodexHome(home),
    CODEX_PATH: undefined,
  });
  return new Promise(resolve => {
    const child = spawn(process.execPath, [entry, 'cli', ...args], {
      env,
      stdio,
    });
    child.on('error', () => resolve(null));
    child.on('exit', code => resolve(code));
  });
}

const signedIn = async (entry: string, home: string): Promise<boolean> =>
  (await codexCli(entry, home, ['login', 'status'], 'ignore')) === 0;

/**
 * Signs Codex in for the connector, in its own home, unless it is signed in:
 * in the browser, or with a device code on a machine without one. Only in a
 * terminal: where no one can sign in (CI, a script), a sign-in would wait for
 * ever, so it is left for later and the person is told how. False only when a
 * sign-in was started and Codex does not say it is signed in after it.
 */
export async function signInCodex(
  entry: string,
  home: string,
  options: { deviceCode: boolean; inTerminal: boolean; say(line: string): void }
): Promise<boolean> {
  if (!(await signedIn(entry, home))) {
    if (!options.inTerminal) {
      options.say(
        'Codex is not signed in for the connector, so CoRoid’s turns will not run on it yet. To sign it in, run coroid-connector add codex in a terminal.'
      );
      return true;
    }
    options.say(
      'Sign in to Codex for the connector. This sign-in is the connector’s own, kept in ~/.coroid/connector/codex; your own Codex stays as it is.'
    );
    await codexCli(
      entry,
      home,
      ['login', ...(options.deviceCode ? ['--device-auth'] : [])],
      'inherit'
    );
    if (!(await signedIn(entry, home))) {
      options.say(
        'Codex is not signed in for the connector, so CoRoid’s turns will not run on it. Run coroid-connector add codex to sign in (with --no-browser for a device code).'
      );
      return false;
    }
  }
  options.say('Codex is signed in for the connector.');
  return true;
}
