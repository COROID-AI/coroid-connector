import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, TomlError } from 'smol-toml';

/**
 * Codex's own MCP servers (2026-12-13). Codex starts every MCP server its
 * configuration names in each session, also in a connector's turn: there a
 * person's `node_repl` server ran a command on the machine without asking,
 * though Codex's shell was switched off. A turn switches each of them off
 * (`mcp_servers.<name>.enabled = false` in `CODEX_CONFIG`), so the turn's
 * one server is the only one Codex has.
 *
 * The connector reads the configuration files Codex reads, here on the
 * machine, and keeps only the names of their servers; nothing of the files
 * is sent anywhere. It reads them with a TOML parser (smol-toml, TOML 1.1),
 * so a server is found however TOML lets its key be written. A name must be
 * one the configuration holds: Codex refuses its whole configuration for a
 * server it has no other setting of. A file that is not TOML, servers that
 * are not a table of named tables, `mcp_servers` anywhere but at the top (a
 * profile's), or a name with other characters than letters, digits, `-` and
 * `_` would leave a server on or unknown, so Codex is then not used, and the
 * person is told why.
 *
 * The files: Codex's system and managed configuration (`/etc/codex`) and the
 * person's own (`~/.codex/config.toml`; the connector does not pass
 * `CODEX_HOME` on). A turn's directory is a new one of the system's
 * temporary directory, so no project's `.codex/config.toml` applies to it.
 * Codex's other layers are not files the connector can read: settings an
 * organization manages through the operating system (MDM) or its ChatGPT
 * workspace.
 */
export type CodexOwnServers = { servers: string[] } | { refusal: string };

/** Where Codex keeps its system and managed configuration. */
export const CODEX_SYSTEM_DIR = '/etc/codex';

const TABLE = 'mcp_servers';

/** The names Codex gives its servers; any other is refused rather than switched off by a guess. */
const NAME = /^[A-Za-z0-9_-]+$/;

type Unread = { unread: string; tables?: true };

/** A TOML table as the parser gives it: not an array, a date or another value. */
function isTable(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** True when `value` holds a `mcp_servers` key at any depth. */
function holdsServers(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsServers);
  if (!isTable(value)) return false;
  return Object.entries(value).some(
    ([key, inner]) => key === TABLE || holdsServers(inner)
  );
}

/** The servers one configuration names, or what about it keeps CoRoid from telling. */
function serversIn(content: string): { servers: string[] } | Unread {
  let document: Record<string, unknown>;
  try {
    document = parse(content);
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    return { unread: `is not TOML CoRoid can read (line ${error.line})` };
  }
  const { [TABLE]: servers, ...rest } = document;
  // A profile's servers, or servers inside a server, are not where Codex's switch reaches.
  if (holdsServers(rest))
    return { unread: 'names MCP servers below its top level', tables: true };
  if (servers === undefined) return { servers: [] };
  if (!isTable(servers) || holdsServers(servers))
    return {
      unread: 'names its MCP servers in a form Codex does not read',
      tables: true,
    };
  const names = Object.keys(servers);
  if (names.some(name => !isTable(servers[name])))
    return { unread: 'has an MCP server that is not a table', tables: true };
  if (names.some(name => !NAME.test(name)))
    return {
      unread:
        'has an MCP server whose name has other characters than letters, digits, - and _',
    };
  return { servers: names };
}

const missing = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT';

/** The MCP servers Codex's configuration names, or why they cannot be told. */
export function codexOwnServers(
  home: string,
  system: string = CODEX_SYSTEM_DIR
): CodexOwnServers {
  // Labelled as the person knows them: a refusal goes to CoRoid as the turn's reason, without their home directory.
  const files = [
    join(system, 'config.toml'),
    join(system, 'managed_config.toml'),
  ].map(path => ({ path, label: path }));
  files.push({
    path: join(home, '.codex', 'config.toml'),
    label: '~/.codex/config.toml',
  });
  const servers: string[] = [];
  for (const { path, label } of files) {
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      if (missing(error)) continue;
      return {
        refusal: `Codex's configuration (${label}) could not be read, so CoRoid cannot tell which MCP servers Codex would start`,
      };
    }
    const read = serversIn(content);
    if ('unread' in read)
      return {
        refusal: `Codex's configuration (${label}) ${read.unread}, so CoRoid cannot tell which MCP servers Codex would start${read.tables ? '. Write each server as a [mcp_servers.<name>] table, and CoRoid can use Codex' : ''}`,
      };
    for (const name of read.servers)
      if (!servers.includes(name)) servers.push(name);
  }
  return { servers };
}

/** Why Codex may not be used on this machine, or null. */
export function codexSettingsRefusal(
  home: string,
  system: string = CODEX_SYSTEM_DIR
): string | null {
  const own = codexOwnServers(home, system);
  return 'refusal' in own ? own.refusal : null;
}
