import { randomBytes } from 'node:crypto';
import {
  CONNECTOR_REPORT_EVENT_LIMIT,
  parseConnectorPlanEntries,
} from './protocol/local-agents.js';
import type {
  ConnectorTurn,
  ConnectorTurnDirective,
  ConnectorTurnEvent,
} from './protocol/local-agents.js';
import { AcpFailure, requireHttpTools, type AcpListener } from './acp.js';
import { putOnModel } from './agent-models.js';
import type { AgentProfile } from './agent-profiles.js';
import {
  isCallToServer,
  isToolApprovalForServer,
  permissionAnswer,
} from './permission.js';
import { startSwitchedAgent } from './switch-files.js';
import { redactLogText } from './connector-state.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;
const nonNegInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;

const CANCEL_GRACE_MS = 300;
/**
 * How long an agent may take to open its session. From 2026-12-19, Codex on a
 * busy Mac waited up to 95 s to open one, for the machine's file watcher
 * (fseventsd), and a turn that gave up after a minute went to CoRoid's cloud.
 */
const SESSION_OPENS_WITHIN_MS = 180_000;
/**
 * While an agent starts, the turn tells CoRoid it is there this often: CoRoid
 * counts a turn it has not heard from in five minutes as lost, and a start
 * may take longer (120 s to answer, 180 s to open the session, a minute for
 * each setting).
 */
const STARTING_REPORT_EVERY_MS = 30_000;
/** A timer may fire a moment before the wall clock reaches the deadline it was set for. */
const DEADLINE_SLACK_MS = 50;
// The orchestrator's JSON middleware accepts 100 KiB. Leave room for the report envelope and sequence.
const REPORT_EVENT_BYTES = 100 * 1024 - 128;

function queueMessage(events: ConnectorTurnEvent[], text: string): void {
  const event = { type: 'message', text } as const;
  if (Buffer.byteLength(JSON.stringify(event)) < REPORT_EVENT_BYTES) {
    events.push(event);
    return;
  }
  // JSON escapes use at most six bytes per UTF-16 code unit. Split only messages
  // that would exceed a whole request, and keep each Unicode character intact.
  const chunkSize = Math.floor((REPORT_EVENT_BYTES - 64) / 6);
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + chunkSize, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    events.push({ type: 'message', text: text.slice(start, end) });
    start = end;
  }
}

export type ConnectorRunResult = 'ended' | 'failed' | 'lost' | 'unconfirmed';

/** CoRoid ended the turn while its agent was starting. */
class EndedWhileStarting extends Error {
  constructor(readonly directive: ConnectorTurnDirective) {
    super('CoRoid ended the turn while its agent was starting');
  }
}

function resultOf(directive: ConnectorTurnDirective): ConnectorRunResult {
  if (directive.action !== 'end' || !directive.outcome) return 'unconfirmed';
  if (directive.outcome === 'done' || directive.outcome === 'suspended')
    return 'ended';
  return directive.outcome === 'lost' ? 'lost' : 'failed';
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
}

/** How a compaction the agent reported (ACP `compaction_update`) ended. */
export type CompactionResult = 'completed' | 'failed' | 'cancelled';
const isCompactionResult = (value: string | null): value is CompactionResult =>
  value === 'completed' || value === 'failed' || value === 'cancelled';

/** Optional live observer for UI telemetry and verbose logging during a turn. */
export interface TurnObserver {
  onActivity?(activity: string): void;
  onToolCall?(tool: string, allowed: boolean): void;
  /** The agent finished compacting its context: once per compaction, never as a tool call. */
  onCompaction?(result: CompactionResult): void;
  onPermission?(tool: string, allowed: boolean): void;
  onUsage?(usage: TurnUsage): void;
  onMessage?(message: string): void;
  onStderr?(line: string): void;
}

/** Extracts input/output token counts from ACP `usage` payloads across agents. */
export function extractUsage(source: unknown): TurnUsage | null {
  if (!isRecord(source)) return null;
  const bag = isRecord(source.usage) ? source.usage : source;
  const input =
    nonNegInt(bag.inputTokens) ??
    nonNegInt(bag.input_tokens) ??
    nonNegInt(bag.promptTokens) ??
    nonNegInt(bag.prompt_tokens);
  const output =
    nonNegInt(bag.outputTokens) ??
    nonNegInt(bag.output_tokens) ??
    nonNegInt(bag.completionTokens) ??
    nonNegInt(bag.completion_tokens);
  if (input === null && output === null) return null;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0 };
}

/** What CoRoid is told when a turn fails: its time limit when that is what ended it, else the agent's failure in one line. */
export function failureReason(
  error: Error,
  now: number,
  deadline: number,
  turnToken?: string
): string {
  return now >= deadline - DEADLINE_SLACK_MS
    ? 'The turn’s time limit passed'
    : redactLogText(error.message, turnToken).split('\n')[0].slice(0, 300);
}

/** Waits up to `ms`, settling immediately if `signal` aborts, with no leaked timer. */
function pauseWithCancel(
  ms: number,
  signal?: AbortSignal
): { promise: Promise<'paused' | 'aborted'>; cancel: () => void } {
  if (signal?.aborted)
    return { promise: Promise.resolve('aborted'), cancel: () => undefined };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cancel = (): void => {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  };
  const promise = new Promise<'paused' | 'aborted'>(resolve => {
    timer = setTimeout(() => {
      cancel();
      resolve('paused');
    }, ms);
    if (signal) {
      onAbort = () => {
        cancel();
        resolve('aborted');
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return { promise, cancel };
}

/**
 * Runs one turn (Plan 47 Phase 4): one role's work, done by an agent on this
 * machine. The agent is started with its profile's switch in a new, empty
 * directory, and its session gets one MCP server: CoRoid's tools for this
 * turn, under a name made for this turn, so that no server of the person's
 * can pass for it. CoRoid hears what the agent says, and says when the turn
 * is over: an agent that stops by itself is not done until CoRoid agrees.
 *
 * A turn that names a model runs on that model or not at all (Phase 5b): an
 * agent that does not offer it, or does not change to it, fails the turn
 * before anything is asked of it, and CoRoid runs the role on its own model.
 *
 * When the turn is over the agent is stopped and the directory removed,
 * whatever happened.
 */
/** Validates that `turn.tools.url` is an http(s) URL matching the configured API origin when provided. */
export function isAllowedTurnToolsUrl(toolsUrl: string, api?: string): boolean {
  let parsedTools: URL;
  try {
    parsedTools = new URL(toolsUrl);
  } catch {
    return false;
  }
  if (parsedTools.protocol !== 'https:' && parsedTools.protocol !== 'http:') {
    return false;
  }
  if (api !== undefined) {
    let parsedApi: URL;
    try {
      parsedApi = new URL(api);
    } catch {
      return false;
    }
    if (parsedApi.protocol !== 'https:' && parsedApi.protocol !== 'http:') {
      return false;
    }
    if (parsedTools.origin !== parsedApi.origin) {
      return false;
    }
  }
  return true;
}

export async function runTurn(input: {
  turn: ConnectorTurn;
  profile: AgentProfile;
  /** Configured CoRoid API origin; when present, `turn.tools.url` must match its origin. */
  api?: string;
  /** Tells CoRoid what happened since the last report, and returns what CoRoid wants next. */
  report(events: ConnectorTurnEvent[]): Promise<ConnectorTurnDirective>;
  reportEveryMs?: number;
  /** How often the turn tells CoRoid it is there while its agent starts. */
  startingReportEveryMs?: number;
  started?: (pid: number) => void;
  signal?: AbortSignal;
  observer?: TurnObserver;
}): Promise<ConnectorRunResult> {
  const { turn, profile, observer } = input;
  if (!profile.command) {
    await input.report([
      {
        type: 'failed',
        reason: `${profile.name} is not added on this machine`,
      },
    ]);
    return 'failed';
  }
  // Plan 48: an agent that may not be used on this machine is not started, though it was when the machine connected.
  const refusal = profile.refuses?.() ?? null;
  if (refusal) {
    await input.report([
      { type: 'failed', reason: redactLogText(refusal, turn.tools.token) },
    ]);
    return 'failed';
  }
  if (!isAllowedTurnToolsUrl(turn.tools.url, input.api)) {
    await input.report([
      {
        type: 'failed',
        reason: 'The turn tools address does not match CoRoid’s origin',
      },
    ]);
    return 'failed';
  }
  const deadline = Date.now() + turn.timeLimitSeconds * 1000;
  const left = (): number => Math.max(deadline - Date.now(), 1);
  const server = `coroid_${randomBytes(6).toString('hex')}`;
  const switched = profile.ownToolsOff(server);
  // What the agent has said and not yet been reported: fragments are joined into whole messages.
  const unsent: ConnectorTurnEvent[] = [];
  let saying = '';
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let lastReportedInput = -1;
  let lastReportedOutput = -1;

  const recordUsage = (usage: TurnUsage, cumulative: boolean): void => {
    if (cumulative) {
      totalInputTokens = Math.max(totalInputTokens, usage.inputTokens);
      totalOutputTokens = Math.max(totalOutputTokens, usage.outputTokens);
    } else {
      totalInputTokens += usage.inputTokens;
      totalOutputTokens += usage.outputTokens;
    }
    if (
      totalInputTokens !== lastReportedInput ||
      totalOutputTokens !== lastReportedOutput
    ) {
      lastReportedInput = totalInputTokens;
      lastReportedOutput = totalOutputTokens;
      unsent.push({
        type: 'usage',
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
      });
      observer?.onUsage?.({
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
      });
    }
  };

  const endMessage = (): void => {
    if (saying.trim()) {
      const message = redactLogText(saying, turn.tools.token);
      queueMessage(unsent, message);
      observer?.onMessage?.(message);
    }
    saying = '';
  };
  // Calls the agent reported, by id: some agents ask about a call by its id alone.
  const reported = new Map<
    string,
    { name: string | null; title: string | null; rawInput: unknown }
  >();

  // Plan 67g: the agent's plan as last reported, so an unchanged one is not reported again.
  let lastPlan: string | null = null;
  const reportPlan = (entries: unknown[]): void => {
    endMessage();
    const plan = parseConnectorPlanEntries(
      entries.map(entry =>
        isRecord(entry) ? { title: entry.content, state: entry.status } : entry
      )
    );
    const seen = JSON.stringify(plan);
    if (seen === lastPlan) return;
    lastPlan = seen;
    unsent.push({ type: 'plan', entries: plan });
    observer?.onActivity?.('Planning…');
  };

  let sessionId: string | null = null;
  const listener: AcpListener = {
    notified: (method, params) => {
      if (
        method !== 'session/update' ||
        !sessionId ||
        params.sessionId !== sessionId ||
        !isRecord(params.update)
      )
        return;
      const update = params.update;
      if (
        update.sessionUpdate === 'agent_message_chunk' &&
        isRecord(update.content)
      ) {
        saying += text(update.content.text) ?? '';
        observer?.onActivity?.('Responding…');
      } else if (update.sessionUpdate === 'tool_call') {
        endMessage();
        const id = text(update.toolCallId);
        const name = text(update.name);
        const title = text(update.title);
        if (id) reported.set(id, { name, title, rawInput: update.rawInput });
        const allowed = isCallToServer(server, {
          name,
          title,
          rawInput: update.rawInput,
        });
        const label = name ?? title ?? 'tool';
        observer?.onToolCall?.(label, allowed);
        observer?.onActivity?.(
          allowed ? `Calling ${label}` : `Blocked ${label}`
        );
      } else if (
        update.sessionUpdate === 'tool_call_update' &&
        (update.status === 'completed' || update.status === 'failed')
      ) {
        if (typeof update.toolCallId === 'string')
          reported.delete(update.toolCallId);
      } else if (update.sessionUpdate === 'compaction_update') {
        // The person's to see, never CoRoid's: an older CoRoid refuses an event it does not know.
        const result = text(update.status);
        if (result === 'in_progress')
          observer?.onActivity?.('Compacting context…');
        else if (isCompactionResult(result)) observer?.onCompaction?.(result);
      } else if (update.sessionUpdate === 'plan') {
        // Only to a CoRoid that asks: an older one refuses an event it does not know.
        if (turn.reportPlan && Array.isArray(update.entries))
          reportPlan(update.entries);
      } else if (
        update.sessionUpdate === 'usage_update' ||
        update.sessionUpdate === 'usage' ||
        update.sessionUpdate === 'token_usage'
      ) {
        const parsed = extractUsage(update);
        if (parsed) recordUsage(parsed, true);
      }
    },
    asked: (method, params) => {
      if (method !== 'session/request_permission') return undefined;
      const call = isRecord(params.toolCall) ? params.toolCall : {};
      const known = reported.get(text(call.toolCallId) ?? '');
      const name = text(call.name) ?? known?.name ?? null;
      const title = text(call.title) ?? known?.title ?? null;
      const allowed =
        sessionId !== null &&
        params.sessionId === sessionId &&
        (isCallToServer(server, {
          name,
          title,
          rawInput: call.rawInput ?? known?.rawInput,
        }) ||
          // Codex calling the server several times at once: the request names the server, not the call.
          isToolApprovalForServer(server, {
            meta: params._meta,
            call: {
              name: text(call.name),
              title: text(call.title),
              rawInput: call.rawInput,
            },
          }));
      observer?.onPermission?.(name ?? title ?? 'unknown', allowed);
      return permissionAnswer(
        Array.isArray(params.options) ? params.options : [],
        allowed
      );
    },
    stderr: line => observer?.onStderr?.(redactLogText(line, turn.tools.token)),
  };

  const tell = async (
    event?: ConnectorTurnEvent
  ): Promise<ConnectorTurnDirective> => {
    endMessage();
    if (event) unsent.push(event);
    const pending = unsent.splice(0);
    let first = 0;
    let directive: ConnectorTurnDirective;
    do {
      let end = first;
      let bytes = 0;
      while (
        end < pending.length &&
        end - first < CONNECTOR_REPORT_EVENT_LIMIT
      ) {
        const size = Buffer.byteLength(JSON.stringify(pending[end])) + 1;
        if (end > first && bytes + size > REPORT_EVENT_BYTES) break;
        bytes += size;
        end++;
      }
      directive = await input.report(pending.slice(first, end));
      first = end;
    } while (directive.action === 'continue' && first < pending.length);
    return directive;
  };

  const settleReport = async (event: ConnectorTurnEvent) => {
    let directive = await tell(event);
    // A closed turn may still be waiting for its last tool result to settle the outcome.
    while (directive.action === 'continue' && Date.now() < deadline) {
      const wait = pauseWithCancel(
        Math.min(left(), input.reportEveryMs ?? 3_000),
        input.signal
      );
      if ((await wait.promise) === 'aborted') break;
      directive = await tell();
    }
    return directive;
  };

  /**
   * One of the agent's answers while it starts: meanwhile CoRoid hears from
   * the turn (a report with nothing to tell), and may end it.
   */
  const whileStarting = async <T>(request: Promise<T>): Promise<T> => {
    const answered = request.then(value => ({ value }));
    for (;;) {
      const waiter = pauseWithCancel(
        input.startingReportEveryMs ?? STARTING_REPORT_EVERY_MS,
        input.signal
      );
      const answer = await Promise.race([answered, waiter.promise]);
      waiter.cancel();
      // A stopped connector stops the agent, whose request then fails.
      if (answer === 'aborted') return request;
      if (answer !== 'paused') return answer.value;
      const directive = await tell();
      if (directive.action === 'end') {
        answered.catch(() => undefined);
        throw new EndedWhileStarting(directive);
      }
    }
  };

  let agent: ReturnType<typeof startSwitchedAgent> | undefined;
  try {
    observer?.onActivity?.('Starting agent…');
    agent = startSwitchedAgent(profile.command, switched, 'coroid-turn-', {
      listener,
      signal: input.signal,
    });
    if (agent.pid !== null) input.started?.(agent.pid);
    observer?.onActivity?.('Initializing ACP…');
    const hello = await whileStarting(
      agent.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            // So an agent reports its compaction as one, not as a tool call the turn would show as blocked.
            session: { compaction: {} },
          },
        },
        Math.min(left(), 120_000)
      )
    );
    const capabilities = isRecord(hello.agentCapabilities)
      ? hello.agentCapabilities
      : {};
    requireHttpTools(hello, profile);
    const takesSystemPrompt =
      isRecord(capabilities.sessionCapabilities) &&
      isRecord(capabilities.sessionCapabilities.systemPrompt);

    observer?.onActivity?.('Opening session…');
    const session = await whileStarting(
      agent.request(
        'session/new',
        {
          cwd: agent.directory,
          mcpServers: [
            {
              type: 'http',
              name: server,
              url: turn.tools.url,
              headers: [
                { name: 'Authorization', value: `Bearer ${turn.tools.token}` },
              ],
            },
          ],
          ...(takesSystemPrompt
            ? {
                systemPrompt: {
                  mode: 'append',
                  content: [{ type: 'text', text: turn.rolePrompt }],
                },
              }
            : {}),
          ...(switched.sessionMeta ? { _meta: switched.sessionMeta } : {}),
        },
        Math.min(left(), SESSION_OPENS_WITHIN_MS)
      )
    );
    sessionId = text(session.sessionId);
    if (!sessionId) throw new AcpFailure(`${profile.name} opened no session`);
    // U21: the agent read its own settings after the switch was made from them.
    const unconfirmed = switched.confirm?.() ?? null;
    if (unconfirmed) throw new AcpFailure(unconfirmed);
    if (profile.mode)
      await whileStarting(
        agent.request(
          'session/set_mode',
          { sessionId, modeId: profile.mode },
          Math.min(left(), 60_000)
        )
      );
    if (turn.model) {
      observer?.onActivity?.(`Setting model ${turn.model}…`);
      await whileStarting(
        putOnModel({
          agent,
          agentName: profile.name,
          session,
          sessionId,
          model: turn.model,
          timeoutMs: Math.min(left(), 60_000),
        })
      );
    }

    let next = takesSystemPrompt
      ? turn.message
      : `${turn.rolePrompt}\n\n${turn.message}`;
    for (;;) {
      if (input.signal?.aborted) {
        await tell({
          type: 'failed',
          reason: 'The connector was stopped',
        }).catch(() => undefined);
        return 'failed';
      }
      observer?.onActivity?.('Thinking…');
      const asked = agent
        .request(
          'session/prompt',
          { sessionId, prompt: [{ type: 'text', text: next }] },
          left()
        )
        .then(result => ({
          stopped: text(result.stopReason) ?? 'stopped',
          usage: extractUsage(result),
        }));
      // While the agent works, CoRoid hears what it said so far, and may end the turn.
      let answer:
        | { stopped: string; usage: TurnUsage | null }
        | 'paused'
        | 'aborted' = 'paused';
      while (answer === 'paused') {
        const waiter = pauseWithCancel(
          input.reportEveryMs ?? 3_000,
          input.signal
        );
        answer = await Promise.race([asked, waiter.promise]);
        waiter.cancel();
        if (answer === 'aborted') {
          asked.catch(() => undefined);
          await tell({
            type: 'failed',
            reason: 'The connector was stopped',
          }).catch(() => undefined);
          return 'failed';
        }
        if (answer === 'paused') {
          const directive = await tell();
          if (directive.action !== 'end') continue;
          // The request is left unanswered on purpose: the agent is told to stop and then stopped.
          asked.catch(() => undefined);
          return resultOf(directive);
        }
      }
      if (answer.usage) recordUsage(answer.usage, false);
      const directive = await settleReport({
        type: 'stopped',
        reason: answer.stopped,
      });
      if (directive.action !== 'say') return resultOf(directive);
      next = directive.text;
    }
  } catch (error) {
    if (error instanceof EndedWhileStarting) return resultOf(error.directive);
    if (!(error instanceof AcpFailure)) throw error;
    const reason = failureReason(error, Date.now(), deadline, turn.tools.token);
    const directive = await settleReport({ type: 'failed', reason });
    return directive.action === 'end' && directive.outcome
      ? resultOf(directive)
      : 'failed';
  } finally {
    if (sessionId && agent) {
      // Told first, so that an agent that honours it ends its own work; then stopped either way.
      agent.notify('session/cancel', { sessionId });
      const grace = pauseWithCancel(CANCEL_GRACE_MS);
      await grace.promise;
    }
    await agent?.stop();
  }
}
