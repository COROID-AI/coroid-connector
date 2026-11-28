import { execFile } from 'node:child_process';
import type {
  LocalAgentModels,
  LocalAgentReport,
} from './protocol/local-agents.js';
import { AcpFailure, mentionsSignIn, requireHttpTools } from './acp.js';
import {
  modelSetting,
  reportedModelLabels,
  reportedModels,
} from './agent-models.js';
import type { AgentProfile } from './agent-profiles.js';
import { startSwitchedAgent } from './switch-files.js';
import { redactLogText } from './connector-state.js';

const AUTH_REQUIRED = -32000;
const firstLine = (message: string): string =>
  redactLogText(message).split('\n')[0].trim().slice(0, 300);
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Plan 48: the version an agent's own command prints (Cursor: `agent --version`), its first word. */
async function versionAsked(
  command: string[] | undefined,
  signal?: AbortSignal
): Promise<string | null> {
  if (!command) return null;
  const [executable, ...args] = command;
  return new Promise(resolve => {
    execFile(
      executable,
      args,
      { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', signal },
      (error, stdout) => {
        resolve(error ? null : text(stdout.trim().split(/\s+/)[0] ?? ''));
      }
    );
  });
}

/**
 * Finds out whether an agent is there and signed in, and which models its
 * session offers, without a model request: it is started with its profile's
 * switch, in a new empty directory, and asked to open a session. Then it is
 * stopped and the directory removed.
 */
export async function probeAgent(
  profile: AgentProfile,
  options: {
    timeoutMs?: number;
    started?: (pid: number) => void;
    signal?: AbortSignal;
  } = {}
): Promise<LocalAgentReport> {
  // An agent whose adapter is not added is not started: nothing is downloaded to start it.
  if (!profile.command) {
    return {
      id: profile.id,
      version: null,
      tried: false,
      state: 'not_working',
      detail: `Not added: run coroid-connector add ${profile.id}`,
      models: null,
    };
  }
  // Plan 48: an agent that may not be used on this machine is not started (Cursor whose settings run tools without asking).
  const refusal = profile.refuses?.() ?? null;
  if (refusal)
    return {
      id: profile.id,
      version: null,
      tried: false,
      state: 'not_working',
      detail: firstLine(refusal),
      models: null,
    };
  let agent: ReturnType<typeof startSwitchedAgent> | undefined;
  let version: string | null = null;
  let models: LocalAgentModels | null = null;
  const report = (
    state: LocalAgentReport['state'],
    detail: string | null
  ): LocalAgentReport => ({
    id: profile.id,
    version,
    tried: version !== null && profile.tried(version),
    state,
    detail,
    models,
  });
  try {
    const switched = profile.ownToolsOff('coroid');
    agent = startSwitchedAgent(profile.command, switched, 'coroid-connector-', {
      signal: options.signal,
    });
    if (agent.pid !== null) options.started?.(agent.pid);
    const hello = await agent.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
      options.timeoutMs ?? 120_000
    );
    version =
      (isRecord(hello.agentInfo) ? text(hello.agentInfo.version) : null) ??
      (await versionAsked(profile.versionCommand, options.signal));
    requireHttpTools(hello, profile);
    const session = await agent.request(
      'session/new',
      {
        cwd: agent.directory,
        mcpServers: [],
        ...(switched.sessionMeta ? { _meta: switched.sessionMeta } : {}),
      },
      options.timeoutMs ?? 60_000
    );
    if (!text(session.sessionId))
      throw new AcpFailure(`${profile.name} opened no session`);
    const setting = modelSetting(session);
    if (setting) {
      const offered = reportedModels(setting.offered);
      const labels = reportedModelLabels(offered, setting.labels);
      models = {
        current: setting.current,
        offered,
        ...(labels ? { labels } : {}),
      };
    } else {
      models = null;
    }
    return report('ready', null);
  } catch (error) {
    if (!(error instanceof AcpFailure)) throw error;
    const needsSignIn =
      error.code === AUTH_REQUIRED || mentionsSignIn(error.message);
    return report(
      needsSignIn ? 'sign_in_needed' : 'not_working',
      firstLine(error.message)
    );
  } finally {
    await agent?.stop();
  }
}
