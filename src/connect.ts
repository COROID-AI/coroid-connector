import {
  CONNECTOR_POLL_SECONDS,
  CONNECTOR_TURN_RECONNECT_MS,
  parseConnectorTurn,
  parseConnectorTurnDirective,
  type ConnectorDescription,
  type ConnectorTurn,
  type ConnectorTurnDirective,
  type ConnectorTurnEvent,
} from './protocol/local-agents.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { SignedOut } from './session.js';
import { isAllowedTurnToolsUrl } from './turn.js';
import { failureInWords } from './server.js';

/** How many turns run at once on one machine by default (Phase 5e, E6): the Developer's explorers run beside it. */
export const TURNS_AT_ONCE = 4;
export const MAX_CONCURRENCY = 8;
const FIRST_RETRY_SECONDS = 5;
const LONGEST_RETRY_SECONDS = 60;
const NOT_SERVED_RETRY_SECONDS = 60;
const POLL_TIMEOUT_MS = 45_000;
const REPORT_TIMEOUT_MS = 30_000;
const MAX_REPORT_RETRY_DELAY_MS = 10_000;
const SLEEP_JUMP_THRESHOLD_MS = 30_000;

type Session = { accessToken(): Promise<string>; renew(): Promise<string> };

export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'paused'
  | 'reconnecting'
  | 'not_served'
  | 'stopping';

export interface ConnectionControl {
  /** Forces a fresh machine description probe and wakes any sleeping poll. */
  requestRecheck(): void;
  /** Pauses or resumes accepting new turns without disconnecting. */
  setPaused(paused: boolean): void;
  isPaused(): boolean;
}

export interface PollMetrics {
  latencyMs: number;
  hasTurn: boolean;
  pollAfterSeconds: number;
}

type Answer =
  | {
      kind: 'work';
      pollAfterSeconds: number;
      turn: ConnectorTurn | null;
      unreadable: boolean;
      latencyMs: number;
    }
  | { kind: 'describe' }
  | { kind: 'token_refused' }
  | { kind: 'not_served'; reason: string }
  | { kind: 'failed'; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function safeParseJson(raw: string): unknown {
  if (!raw.trimStart().startsWith('{')) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function post(
  url: string,
  token: string,
  body: string,
  timeoutMs: number,
  parent: AbortSignal | undefined,
  readErrorBody = false
): Promise<{ status: number; raw: string }> {
  parent?.throwIfAborted();
  const request = new AbortController();
  const abort = () => request.abort(parent?.reason);
  parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => request.abort(), timeoutMs);
  timer.unref();
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
      signal: request.signal,
    });
    if (response.ok || readErrorBody)
      return { status: response.status, raw: await response.text() };
    await response.body?.cancel();
    return { status: response.status, raw: '' };
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}

async function ask(
  api: string,
  token: string,
  body: unknown,
  signal: AbortSignal
): Promise<Answer> {
  const startedAt = Date.now();
  const { status, raw } = await post(
    `${api}/connector/v1/poll`,
    token,
    JSON.stringify(body),
    POLL_TIMEOUT_MS,
    signal,
    true
  );
  const latencyMs = Date.now() - startedAt;
  // An answer that is not JSON (a proxy's error page) is a failure like any other; its status says which.
  const said = safeParseJson(raw);
  const record = isRecord(said) ? said : {};
  const reason =
    typeof record.error_description === 'string'
      ? record.error_description
      : `status ${status}`;
  if (status === 200) {
    if (!Object.hasOwn(record, 'turn'))
      return { kind: 'failed', reason: 'invalid poll response' };
    const pace = record.pollAfterSeconds;
    const parsedTurn =
      record.turn == null ? null : parseConnectorTurn(record.turn);
    const turn =
      parsedTurn && isAllowedTurnToolsUrl(parsedTurn.tools.url, api)
        ? parsedTurn
        : null;
    return {
      kind: 'work',
      pollAfterSeconds:
        typeof pace === 'number' && pace >= 1 && pace <= 300
          ? pace
          : CONNECTOR_POLL_SECONDS,
      turn,
      unreadable: record.turn != null && turn === null,
      latencyMs,
    };
  }
  if (status === 409) return { kind: 'describe' };
  if (status === 401) return { kind: 'token_refused' };
  if (status === 403 || status === 503) return { kind: 'not_served', reason };
  return { kind: 'failed', reason };
}

/**
 * Keeps this machine connected: asks CoRoid for work at the pace CoRoid
 * names, which is also the machine's heartbeat. It describes the machine
 * until CoRoid has taken the description, and again when CoRoid asks or when
 * the operator triggers `check`. It ends when it is told to stop, or when the
 * machine's sign-in is over.
 */
export async function stayConnected(options: {
  api: string;
  session: Session;
  describe(): Promise<ConnectorDescription>;
  /** Runs a turn CoRoid handed over, to its end. Up to `maxConcurrency` run at once. */
  work(turn: ConnectorTurn): Promise<void>;
  /** Waits; returns early when `signal` fires. */
  sleep(seconds: number, signal: AbortSignal): Promise<void>;
  say(line: string): void;
  signal: AbortSignal;
  /** Maximum concurrent turns (default 4, clamped 1..8). */
  maxConcurrency?: number;
  /** Receives interactive control hooks (recheck, pause/resume). */
  onControl?(control: ConnectionControl): void;
  /** Called when the high-level connection state changes. */
  onStateChange?(state: ConnectionState, detail?: string): void;
  /** Called after every successful poll with latency & pacing metrics. */
  onPoll?(metrics: PollMetrics): void;
}): Promise<'stopped' | 'signed_out'> {
  const limit = Math.max(
    1,
    Math.min(
      MAX_CONCURRENCY,
      Math.floor(options.maxConcurrency ?? TURNS_AT_ONCE)
    )
  );
  let descriptionGeneration = 0;
  let acceptedGeneration = -1;
  let renewalDue = false;
  let renewedWithoutSuccess = false;
  let failures = 0;
  let paused = false;
  let lastSaid = '';
  let state: ConnectionState = 'connecting';
  let wakeController = new AbortController();

  const setState = (next: ConnectionState, detail?: string): void => {
    if (next !== state || detail) {
      state = next;
      options.onStateChange?.(next, detail);
    }
  };
  const wake = (): void => {
    wakeController.abort();
    wakeController = new AbortController();
  };
  const say = (line: string): void => {
    if (line !== lastSaid) options.say(line);
    lastSaid = line;
  };

  const control: ConnectionControl = {
    requestRecheck: () => {
      descriptionGeneration++;
      wake();
    },
    setPaused: next => {
      if (paused === next) return;
      paused = next;
      setState(
        paused
          ? 'paused'
          : acceptedGeneration === descriptionGeneration
            ? 'connected'
            : 'connecting'
      );
      wake();
    },
    isPaused: () => paused,
  };
  options.onControl?.(control);

  const sleepInterruptible = async (seconds: number): Promise<void> => {
    const started = Date.now();
    const localWake = wakeController;
    const sleepAbort = new AbortController();
    const forward = (): void => sleepAbort.abort();
    if (options.signal.aborted || localWake.signal.aborted) return;
    options.signal.addEventListener('abort', forward, { once: true });
    localWake.signal.addEventListener('abort', forward, { once: true });
    try {
      await options.sleep(seconds, sleepAbort.signal);
    } finally {
      options.signal.removeEventListener('abort', forward);
      localWake.signal.removeEventListener('abort', forward);
    }
    // Sleep/wake detection: if wall-clock jumped far beyond expected sleep, reset retry backoff.
    const elapsed = Date.now() - started;
    if (elapsed > seconds * 1000 + SLEEP_JUMP_THRESHOLD_MS) {
      failures = 0;
    }
  };

  // The turns that run: each is its own agent in its own directory. One that throws is said, and the rest go on.
  const running = new Set<Promise<void>>();
  const start = (turn: ConnectorTurn): void => {
    const work = options.work(turn).catch((error: unknown) => {
      options.say(
        `A turn could not be run: ${error instanceof Error ? error.message : String(error)}`
      );
    });
    running.add(work);
    void work.finally(() => running.delete(work));
  };

  let ended: 'stopped' | 'signed_out' = 'stopped';
  setState('connecting');
  while (!options.signal.aborted) {
    if (paused) {
      await sleepInterruptible(5);
      continue;
    }
    // With all slots full, wait until one finishes OR shutdown/pause fires.
    if (running.size >= limit) {
      let removeAbort: (() => void) | undefined;
      const aborted = new Promise<void>(resolve => {
        if (options.signal.aborted) return resolve();
        const done = (): void => resolve();
        options.signal.addEventListener('abort', done, { once: true });
        removeAbort = () => options.signal.removeEventListener('abort', done);
      });
      await Promise.race([...running, aborted]);
      removeAbort?.();
      continue;
    }
    const generation = descriptionGeneration;
    let answer: Answer;
    try {
      const token = renewalDue
        ? await options.session.renew()
        : await options.session.accessToken();
      if (renewalDue) renewedWithoutSuccess = true;
      renewalDue = false;
      const body =
        acceptedGeneration === generation
          ? {}
          : { description: await options.describe() };
      answer = await ask(options.api, token, body, options.signal);
    } catch (error) {
      if (options.signal.aborted) break;
      if (error instanceof SignedOut) {
        ended = 'signed_out';
        break;
      }
      answer = { kind: 'failed', reason: failureInWords(error, options.api) };
    }

    if (options.signal.aborted) break;
    if (answer.kind === 'token_refused') {
      // One renewal. A new token that is refused too means the sign-in is over.
      if (renewedWithoutSuccess) {
        ended = 'signed_out';
        break;
      }
      renewalDue = true;
      continue;
    }
    if (answer.kind === 'describe') {
      acceptedGeneration = -1;
      continue;
    }
    if (answer.kind === 'work') {
      acceptedGeneration = generation;
      renewedWithoutSuccess = false;
      failures = 0;
      setState(paused ? 'paused' : 'connected');
      say('Connected.');
      options.onPoll?.({
        latencyMs: answer.latencyMs,
        hasTurn: answer.turn !== null,
        pollAfterSeconds: answer.pollAfterSeconds,
      });
      if (answer.unreadable)
        say('CoRoid sent work this connector cannot read. It was left alone.');
      if (answer.turn) {
        // The next may be waiting already (a Developer's explorer): ask again at once.
        start(answer.turn);
        continue;
      }
      if (generation === descriptionGeneration)
        await sleepInterruptible(answer.pollAfterSeconds);
      continue;
    }
    if (answer.kind === 'not_served') {
      setState('not_served', answer.reason);
      say(`CoRoid is not serving this machine: ${answer.reason}`);
      await sleepInterruptible(NOT_SERVED_RETRY_SECONDS);
      continue;
    }
    failures += 1;
    setState('reconnecting', answer.reason);
    say(`CoRoid could not be reached (${answer.reason}). Trying again.`);
    await sleepInterruptible(
      Math.min(FIRST_RETRY_SECONDS * 2 ** (failures - 1), LONGEST_RETRY_SECONDS)
    );
  }
  setState('stopping');
  // A turn that still runs is not dropped: it ends as CoRoid or its time limit says.
  await Promise.allSettled([...running]);
  return ended;
}

/**
 * Tells CoRoid what happened in a turn and returns what CoRoid wants next.
 * A token CoRoid no longer takes is renewed once. Transient network or 5xx
 * failures retry while the machine turn can reconnect. A turn
 * CoRoid does not know any more is over: the agent's session is to end.
 */
export async function reportTurn(
  api: string,
  session: Session,
  turnId: string,
  events: ConnectorTurnEvent[],
  options: {
    retryDelayMs?: number;
    sequence?: number;
    retryUntil?: number;
    signal?: AbortSignal;
  } = {}
): Promise<ConnectorTurnDirective> {
  const deadline = Math.min(
    Date.now() + CONNECTOR_TURN_RECONNECT_MS,
    options.retryUntil ?? Infinity
  );
  let delay = options.retryDelayMs ?? 1_000;
  const body = JSON.stringify({ events, sequence: options.sequence });
  const send = (token: string) => {
    const timeout = Math.max(
      1,
      Math.min(REPORT_TIMEOUT_MS, deadline - Date.now())
    );
    return post(
      `${api}/connector/v1/turns/${encodeURIComponent(turnId)}/events`,
      token,
      body,
      timeout,
      options.signal
    );
  };

  do {
    options.signal?.throwIfAborted();
    let status: number | undefined;
    try {
      let response = await send(await session.accessToken());
      if (response.status === 401) response = await send(await session.renew());
      status = response.status;
      if (status >= 200 && status < 300) {
        const directive = safeParseJson(response.raw);
        if (isRecord(directive) && typeof directive.action === 'string') {
          return parseConnectorTurnDirective(directive);
        }
      }
    } catch (error) {
      if (error instanceof SignedOut) throw error;
      options.signal?.throwIfAborted();
    }
    if (status === 401) throw new SignedOut();
    if (status === 404 || status === 409 || status === 410)
      return { action: 'end', outcome: 'lost' };
    if (
      status !== undefined &&
      status >= 300 &&
      status < 500 &&
      status !== 408 &&
      status !== 429
    )
      throw new Error(
        `CoRoid did not take the turn's report (status ${status})`
      );

    if (events.some(event => event.type === 'failed')) break;
    await sleep(
      Math.min(delay, Math.max(0, deadline - Date.now())),
      undefined,
      { signal: options.signal }
    );
    delay = Math.min(delay * 2, MAX_REPORT_RETRY_DELAY_MS);
  } while (Date.now() < deadline);
  return { action: 'end', outcome: 'lost' };
}
