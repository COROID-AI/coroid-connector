import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** An agent refused a request, did not answer, or is not there. `code` is its JSON-RPC error code, if it gave one. */
export class AcpFailure extends Error {
  constructor(
    message: string,
    readonly code: number | null = null
  ) {
    super(message);
    this.name = 'AcpFailure';
  }
}

/** What the client does with what the agent sends on its own. Without it, every request of the agent is refused. */
export interface AcpListener {
  /** A notification: the agent's messages and tool calls during a turn. */
  notified?(method: string, params: Record<string, unknown>): void;
  /** A request, e.g. for permission. Undefined refuses it as not offered. */
  asked?(
    method: string,
    params: Record<string, unknown>
  ): Record<string, unknown> | undefined;
  /** A line written by the agent to stderr (for verbose diagnostics). */
  stderr?(line: string): void;
}

export interface AcpAgent {
  pid: number | null;
  /** Sends one request and waits for its answer. */
  request(
    method: string,
    params: unknown,
    timeoutMs: number
  ): Promise<Record<string, unknown>>;
  /** Tells the agent something that needs no answer. */
  notify(method: string, params: unknown): void;
  /** Ends the agent: asked first, then made to. */
  stop(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const mentionsSignIn = (message: string): boolean =>
  /\b(sign|log) ?in\b|authenticat/i.test(message);

/** Probe and run must agree that this agent can use the turn's HTTP tools. */
export function requireHttpTools(
  hello: Record<string, unknown>,
  profile: { name: string; assumesHttpMcp?: boolean }
): void {
  const capabilities = hello.agentCapabilities;
  const mcp =
    isRecord(capabilities) && isRecord(capabilities.mcpCapabilities)
      ? capabilities.mcpCapabilities
      : {};
  if (mcp.http === true || (profile.assumesHttpMcp && mcp.http !== false))
    return;
  throw new AcpFailure(`${profile.name} cannot use an MCP server over HTTP`);
}

const SAFE_AGENT_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'LANG',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'PWD',
  'SHLVL',
  'EDITOR',
  'VISUAL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GIT_SSL_CAINFO',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'WINDIR',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'ProgramFiles',
  'HOMEDRIVE',
  'HOMEPATH',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
]);

/**
 * Plan 69 Phase 4: builds a scrubbed environment for local ACP agents so
 * developer shell secrets (`AWS_*`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`, etc.)
 * are never inherited by the spawned agent process. Explicit `overrides`
 * from an agent profile still apply (with `undefined` omitting a key).
 */
export function scrubbedAgentEnv(
  inherited: Record<string, string | undefined> = process.env,
  overrides?: Record<string, string | undefined>
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (
      typeof value === 'string' &&
      (SAFE_AGENT_ENV_KEYS.has(key) || key.startsWith('LC_'))
    ) {
      env[key] = value;
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

/**
 * Starts a coding agent that speaks the Agent Client Protocol over its
 * standard input and output (JSON-RPC, one message per line). This client
 * offers the agent nothing by itself: a request of the agent is refused
 * unless the listener answers it.
 */
export function startAgent(
  command: string[],
  options: {
    cwd: string;
    env?: Record<string, string | undefined>;
    listener?: AcpListener;
    signal?: AbortSignal;
  }
): AcpAgent {
  const [executable, ...args] = command;
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: scrubbedAgentEnv(process.env, options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = new Map<
    number,
    {
      resolve: (result: Record<string, unknown>) => void;
      reject: (error: AcpFailure) => void;
    }
  >();
  let ended: AcpFailure | null = null;
  let signInHint = false;
  let nextId = 1;

  const rejectWaiting = (failure: AcpFailure): void => {
    for (const pending of waiting.values()) pending.reject(failure);
    waiting.clear();
  };
  const onAbort = () =>
    rejectWaiting(new AcpFailure('The connector was stopped'));
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const end = (failure: AcpFailure): void => {
    ended ??= failure;
    options.signal?.removeEventListener('abort', onAbort);
    rejectWaiting(ended);
  };
  child.once('error', error =>
    end(new AcpFailure(`${executable} could not be started: ${error.message}`))
  );
  child.once('close', (code, signal) => {
    // This failure may be sent to CoRoid. Raw local diagnostics belong only to stderr observers.
    end(
      new AcpFailure(
        `The agent ended before it answered (${signal ?? `exit code ${code}`})${signInHint ? '. Sign in to the agent.' : ''}`
      )
    );
  });
  // A write to an agent that has gone is reported by its exit, not here.
  child.stdin.on('error', () => undefined);

  if (child.stderr) {
    createInterface({ input: child.stderr }).on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      signInHint ||= mentionsSignIn(trimmed);
      options.listener?.stderr?.(trimmed);
    });
  }

  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.trim().startsWith('{')) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // The protocol is one JSON message per line: an agent that sends something else is not working.
      return end(
        new AcpFailure('The agent sent a line that is not a JSON message')
      );
    }
    if (!isRecord(message)) return;
    if (typeof message.method === 'string') {
      const params = isRecord(message.params) ? message.params : {};
      if (message.id === undefined)
        return options.listener?.notified?.(message.method, params);
      const answer = options.listener?.asked?.(message.method, params);
      child.stdin.write(
        `${JSON.stringify(
          answer
            ? { jsonrpc: '2.0', id: message.id, result: answer }
            : {
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32601, message: 'Not offered by this client' },
              }
        )}\n`
      );
      return;
    }
    const pending =
      typeof message.id === 'number' ? waiting.get(message.id) : undefined;
    if (!pending) return;
    waiting.delete(message.id as number);
    if (isRecord(message.error)) {
      const code =
        typeof message.error.code === 'number' ? message.error.code : null;
      pending.reject(
        new AcpFailure(
          String(message.error.message ?? 'The agent refused the request'),
          code
        )
      );
    } else {
      pending.resolve(isRecord(message.result) ? message.result : {});
    }
  });

  return {
    pid: child.pid ?? null,
    request: (method, params, timeoutMs) =>
      new Promise((resolve, reject) => {
        if (options.signal?.aborted)
          return reject(new AcpFailure('The connector was stopped'));
        if (ended) return reject(ended);
        const id = nextId++;
        const late = setTimeout(() => {
          waiting.delete(id);
          reject(
            new AcpFailure(
              `The agent did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`
            )
          );
        }, timeoutMs);
        waiting.set(id, {
          resolve: result => {
            clearTimeout(late);
            resolve(result);
          },
          reject: error => {
            clearTimeout(late);
            reject(error);
          },
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
        );
      }),
    notify: (method, params) => {
      if (!ended)
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`
        );
    },
    stop: () =>
      new Promise(resolve => {
        if (
          child.exitCode !== null ||
          child.signalCode !== null ||
          child.pid === undefined
        )
          return resolve();
        // ACP adapters dispose model sidecars when the stdio transport closes.
        // Bound both the graceful close and the subsequent termination attempt.
        const terminate = setTimeout(() => child.kill('SIGTERM'), 500);
        const force = setTimeout(() => child.kill('SIGKILL'), 2_500);
        terminate.unref();
        force.unref();
        child.once('exit', () => {
          clearTimeout(terminate);
          clearTimeout(force);
          resolve();
        });
        child.stdin.end();
      }),
  };
}
