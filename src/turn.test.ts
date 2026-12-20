import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ConnectorTurn,
  ConnectorTurnDirective,
  ConnectorTurnEvent,
} from './protocol/local-agents.js';
import { parseConnectorTurnEvents } from './protocol/local-agents.js';
import type { AgentProfile } from './agent-profiles.js';
import { startFakeCoroid, type FakeCoroid } from './test-utils/fake-coroid.js';
import { failureReason, runTurn } from './turn.js';

/**
 * Plan 47 Phase 4: the connector runs one turn. It starts the agent with its
 * profile's switch, gives the session CoRoid's tools as its only MCP server,
 * hands over the role prompt and the first message, tells CoRoid what the
 * agent says, and ends the agent when CoRoid says so.
 *
 * Failure modes, written before the code:
 * U1  the agent is started in the directory the connector runs in, or
 *     without the profile's switch for this turn's server, or its mode is
 *     not set;
 * U2  the session does not get CoRoid's tools, gets them at another address
 *     or without the turn's token, or gets them under a name a server of the
 *     person's could also have;
 * U3  the role prompt is lost for an agent that takes no system prompt, or
 *     sent twice for one that does;
 * U4  during a turn a tool of the agent's own is allowed, or CoRoid's is
 *     refused; also when Codex asks about a call to CoRoid's server without
 *     naming the call, as it does when it makes several at once (0.9.2);
 * U5  what the agent says reaches CoRoid in fragments, out of order, or not
 *     at all;
 * U6  CoRoid says the turn is over and the agent is left running;
 * U7  an agent that stops by itself ends the turn without CoRoid being
 *     asked, so a role without a verdict passes for finished; or what CoRoid
 *     then says is not put to the agent on the same session;
 * U8  the time limit passes and the agent goes on;
 * U9  an agent that cannot start, or cannot use an MCP server over HTTP,
 *     ends the connector instead of the turn;
 * U10 the turn's token is written where it outlives the turn (the session's
 *     directory is left behind).
 *
 * Phase 5b, a turn that names the model the agent is to use:
 * U11 the agent runs on its own model instead: the setting is not changed,
 *     is changed after the first message, or another setting is changed;
 * U12 a turn that names no model changes the agent's model;
 * U13 the agent does not offer the model, or offers no choice at all, and
 *     the turn runs anyway on whatever the agent is set to;
 * U14 the agent refuses the change, or answers it and stays on its model,
 *     and the turn runs anyway;
 * U15 a turn that ran out of time is reported as something else, because the
 *     agent's pending request timed out a moment before the deadline (a timer
 *     may fire a millisecond early by the wall clock).
 *
 * Plan 67g, the agent's own plan (Codex's update_plan, Claude Code's todo
 * list) is the Developer's todo list in CoRoid:
 * P1  a turn that asks for the plan does not get it, gets part of it, or out
 *     of order with what the agent said;
 * P2  an unchanged plan the agent sends again is reported again;
 * P3  a long plan, a long entry or a state no one knows makes a report
 *     CoRoid refuses, so the turn breaks; or goes out unbounded;
 * P4  a turn that does not ask (an older CoRoid, which refuses an event it
 *     does not know) gets a plan.
 *
 * Connector 0.9.1, an agent that compacts its context during a turn:
 * K1  the connector does not say it understands compaction, so the agent
 *     reports it as a tool call, and the person sees a tool the connector
 *     blocked (Codex's "Compact conversation", 2026-12-07);
 * K2  a compaction is counted as a tool call, allowed or blocked, or is not
 *     shown to the person at all;
 * K3  a compaction that failed is shown as done;
 * K4  a compaction is sent to CoRoid, which refuses an event it does not
 *     know, so the turn breaks;
 * K5  one compaction, reported as started and then as done, is shown twice.
 *
 * Plan 48 (Cursor), written before the code:
 * U16 a switch file in a directory of its own (Cursor's `.cursor/cli.json`)
 *     is not written, so the agent starts with its own tools;
 * U17 an agent that refuses on this machine (Cursor whose settings run tools
 *     without asking) is started for a turn.
 * U21 (CoRoid Review on #2744) what the switch was built from changes
 *     between the switch and the session (Codex reads its configuration in
 *     between), and the turn goes on: CoRoid's work is asked of an agent with
 *     a server the switch did not switch off.
 *
 * Connector 0.9.4, an agent that takes minutes to start (from 2026-12-19,
 * Codex on a busy Mac waited up to 95 s to open a session, for the machine's
 * file watcher, and every turn it did so in failed over to CoRoid's cloud),
 * written before the code:
 * U22 the turn gives up on a session after a minute; or, while the agent
 *     starts, CoRoid hears nothing of the turn, and counts it lost once five
 *     minutes pass (a start may take 120 s, 180 s to open the session and a
 *     minute for each setting);
 * U23 CoRoid ends the turn while the agent starts, and the agent is left
 *     starting, or the turn ends otherwise than CoRoid said.
 */
const STAND_IN = join(__dirname, 'test-utils', 'stand-in-agent.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'coroid-connector-turn-'));
const record = join(scratch, 'record.json');
const log = join(scratch, 'log.jsonl');
let coroid: FakeCoroid;

beforeEach(async () => {
  coroid = await startFakeCoroid();
  rmSync(record, { force: true });
  rmSync(log, { force: true });
});
afterEach(() => coroid.close());
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const profile = (
  mode: string,
  extra: Partial<AgentProfile> = {}
): AgentProfile => ({
  id: 'codex',
  name: 'Stand-in',
  command: [process.execPath, STAND_IN, '--mode', mode],
  ownToolsOff: server => ({
    env: {
      STAND_IN_RECORD: record,
      STAND_IN_LOG: log,
      STAND_IN_SWITCH: `only ${server}`,
    },
    files: { 'stand-in.json': JSON.stringify({ only: server }) },
    sessionMeta: { standIn: { only: server } },
  }),
  mode: 'ask',
  switchedOffBy: 'the stand-in’s own switches',
  tried: () => true,
  ...extra,
});
const turn = (extra: Partial<ConnectorTurn> = {}): ConnectorTurn => ({
  id: 'turn-1',
  agent: 'codex',
  rolePrompt: 'You are the QA agent.',
  message: 'Verify the change and report your verdict.',
  tools: {
    url: `${coroid.api}/connector/v1/turns/turn-1/mcp`,
    token: coroid.turnToken,
  },
  timeLimitSeconds: 30,
  model: null,
  ...extra,
});
const logged = (): Array<Record<string, unknown>> =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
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

/** Runs a turn; CoRoid answers each report with the next scripted directive, then "end" once the agent has stopped. */
async function run(
  mode: string,
  options: {
    turn?: Partial<ConnectorTurn>;
    profile?: Partial<AgentProfile>;
    directives?: ConnectorTurnDirective[];
    startingReportEveryMs?: number;
  } = {}
) {
  const reports: ConnectorTurnEvent[][] = [];
  const pids: number[] = [];
  const scripted = [...(options.directives ?? [])];
  const outcome = await runTurn({
    turn: turn(options.turn),
    profile: profile(mode, options.profile),
    reportEveryMs: 50,
    ...(options.startingReportEveryMs
      ? { startingReportEveryMs: options.startingReportEveryMs }
      : {}),
    started: pid => pids.push(pid),
    report: async events => {
      reports.push(events);
      const stopped = events.some(
        event => event.type === 'stopped' || event.type === 'failed'
      );
      return (
        scripted.shift() ??
        (events.some(event => event.type === 'failed')
          ? { action: 'end', outcome: 'gave_up' }
          : stopped
            ? { action: 'end', outcome: 'done' }
            : { action: 'continue' })
      );
    },
  });
  return { outcome, reports, events: reports.flat(), pids };
}

describe('the connector runs a turn', () => {
  // A recovering machine may have accumulated more messages than one CoRoid
  // report can carry. Each batch must fit the real HTTP parser and event schema.
  // A lost-turn acknowledgement during a drain ends delivery immediately.
  it.each([false, true])(
    'delivers the reconnect backlog in order, stopping if the server closes it (lost=%s)',
    async lost => {
      const gate = join(scratch, `burst-${lost}`);
      let unblock: () => void = () => undefined;
      const burstEnded = new Promise<void>(resolve => {
        unblock = resolve;
      });
      const delivered: ConnectorTurnEvent[] = [];
      let closeSent = false;
      const outcome = await runTurn({
        turn: turn(),
        profile: profile('report-burst', {
          command: [
            process.execPath,
            STAND_IN,
            '--mode',
            'report-burst',
            '--burst-after',
            gate,
          ],
        }),
        reportEveryMs: 10,
        observer: {
          onToolCall: tool => {
            if (tool === 'backlog-ready') unblock();
          },
        },
        report: async events => {
          // Opening the gate after the first report starts makes the backlog deterministic.
          if (!existsSync(gate)) {
            writeFileSync(gate, '');
            await burstEnded;
          }
          expect(closeSent).toBe(false);
          expect(events.length).toBeLessThanOrEqual(200);
          expect(
            Buffer.byteLength(JSON.stringify({ events, sequence: 999 }))
          ).toBeLessThanOrEqual(100 * 1024);
          expect(parseConnectorTurnEvents(events)).toEqual(events);
          delivered.push(...events);
          if (lost && events.length) {
            closeSent = true;
            return { action: 'end', outcome: 'lost' };
          }
          return events.some(event => event.type === 'stopped')
            ? { action: 'end', outcome: 'done' }
            : { action: 'continue' };
        },
      });
      const messages = delivered.flatMap(event =>
        event.type === 'message' ? [event.text] : []
      );
      const numbered = Array.from(
        { length: 220 },
        (_, index) => `message ${index}`
      );
      if (lost) {
        expect(outcome).toBe('lost');
        expect(messages.length).toBeGreaterThan(0);
        expect(messages.length).toBeLessThan(numbered.length);
        expect(messages).toEqual(numbered.slice(0, messages.length));
      } else {
        expect(outcome).toBe('ended');
        expect(messages.slice(0, numbered.length)).toEqual(numbered);
        expect(messages.slice(numbered.length).join('')).toBe(
          '🙂\u0003'.repeat(70_000) + 'done'
        );
        expect(delivered.at(-1)).toEqual({
          type: 'stopped',
          reason: 'end_turn',
        });
      }
    }
  );

  it('U1, U2, U3, U5, U10: starts the agent switched, with CoRoid’s tools only, and tells CoRoid what it says', async () => {
    const { outcome, events, pids } = await run('ready');
    expect(outcome).toBe('ended');

    const seen = JSON.parse(readFileSync(record, 'utf8'));
    expect(seen.cwd).not.toBe(process.cwd());
    expect(seen.startedIn).toBe(seen.cwd);
    expect(seen.mcpServers).toHaveLength(1);
    const server = seen.mcpServers[0];
    expect(server).toEqual({
      type: 'http',
      name: expect.stringMatching(/^coroid_[0-9a-f]{12}$/),
      url: `${coroid.api}/connector/v1/turns/turn-1/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${coroid.turnToken}` }],
    });
    // The switch is the profile's, for this turn's server.
    expect(seen.switchInEnvironment).toBe(`only ${server.name}`);
    expect(seen.meta).toEqual({ standIn: { only: server.name } });
    expect(seen.filesInCwd).toEqual(['stand-in.json']);
    expect(seen.systemPrompt).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'You are the QA agent.' }],
    });

    const inside = logged();
    expect(inside).toContainEqual({ mode: 'ask' });
    expect(inside.filter(entry => 'prompt' in entry)).toEqual([
      { prompt: 'Verify the change and report your verdict.' },
    ]);
    expect(inside).toContainEqual({
      listed: ['read_file', 'report_qa_verdict'],
    });
    expect(
      coroid.toolRequests
        .filter(request => request.method === 'tools/call')
        .map(request => [request.name, request.token])
    ).toEqual([
      ['read_file', coroid.turnToken],
      ['report_qa_verdict', coroid.turnToken],
    ]);

    // Whole messages, in the order they were said, then that the agent stopped.
    expect(events).toEqual([
      { type: 'message', text: 'Reading the change.' },
      { type: 'message', text: 'The verdict is PASS.' },
      { type: 'stopped', reason: 'end_turn' },
    ]);
    expect(pids).toHaveLength(1);
    expect(alive(pids[0])).toBe(false);
    // U10: nothing of the turn is left on the machine.
    expect(() => readFileSync(join(seen.cwd, 'stand-in.json'))).toThrow();
  });

  it('U3: an agent that takes no system prompt gets the role prompt before its first message', async () => {
    await run('no-system-prompt');
    const seen = JSON.parse(readFileSync(record, 'utf8'));
    expect(seen.systemPrompt).toBeNull();
    expect(logged().filter(entry => 'prompt' in entry)).toEqual([
      {
        prompt:
          'You are the QA agent.\n\nVerify the change and report your verdict.',
      },
    ]);
  });

  it('U4: an agent that asks is allowed CoRoid’s tools and refused its own', async () => {
    const { outcome } = await run('asks');
    expect(outcome).toBe('ended');
    const inside = logged();
    expect(
      inside.filter(entry => 'called' in entry).map(entry => entry.called)
    ).toEqual(['read_file', 'report_qa_verdict']);
    expect(inside.filter(entry => 'refused' in entry)).toEqual([]);
    expect(inside).toContainEqual({ ownToolAllowed: false });
  });

  it('U4: CoRoid’s tools are allowed when Codex asks without naming the call, and another server is not', async () => {
    const { outcome } = await run('asks-at-once');
    expect(outcome).toBe('ended');
    const inside = logged();
    expect(
      inside.filter(entry => 'called' in entry).map(entry => entry.called)
    ).toEqual(['read_file', 'report_qa_verdict']);
    expect(inside.filter(entry => 'refused' in entry)).toEqual([]);
    expect(inside).toContainEqual({ otherServerAllowed: false });
  });

  it('U7: an agent that stops is put what CoRoid says, on the same session, until CoRoid ends the turn', async () => {
    const { outcome, events } = await run('forgets', {
      directives: [
        {
          action: 'say',
          text: 'You have not reported a verdict. Call report_qa_verdict now.',
        },
      ],
    });
    expect(outcome).toBe('ended');
    expect(logged().filter(entry => 'prompt' in entry)).toEqual([
      { prompt: 'Verify the change and report your verdict.' },
      {
        prompt: 'You have not reported a verdict. Call report_qa_verdict now.',
      },
    ]);
    expect(events.filter(event => event.type === 'stopped')).toHaveLength(2);
    expect(
      coroid.toolRequests
        .filter(request => request.method === 'tools/call')
        .map(request => request.name)
    ).toContain('report_qa_verdict');
  });

  it('U6: when CoRoid ends the turn the agent is told to stop, and stopped', async () => {
    const { outcome, pids } = await run('slow', {
      directives: [{ action: 'continue' }, { action: 'end', outcome: 'done' }],
    });
    expect(outcome).toBe('ended');
    expect(alive(pids[0])).toBe(false);
    expect(logged()).toContainEqual({ cancelled: true });
  });

  // A reconnect can receive the close in either a heartbeat or a stopped report.
  it.each(['slow', 'ready'])(
    'reports a lost %s turn instead of success',
    async mode => {
      const result = await run(mode, {
        directives: [{ action: 'end', outcome: 'lost' }],
      });
      expect(result.outcome).toBe('lost');
    }
  );
  it('waits for the server to settle the turn when the agent fails', async () => {
    const result = await run('no-http', {
      directives: [{ action: 'continue' }, { action: 'end', outcome: 'lost' }],
    });
    expect(result.outcome).toBe('lost');
  });
  it('does not claim success for a close from a legacy server', async () => {
    expect(
      (await run('slow', { directives: [{ action: 'end' }] })).outcome
    ).toBe('unconfirmed');
  });

  it('U8: an agent that goes past the time limit is stopped, and CoRoid is told', async () => {
    const started = Date.now();
    const { outcome, events, pids } = await run('slow', {
      turn: { timeLimitSeconds: 0.4 },
    });
    expect(outcome).toBe('failed');
    expect(events.at(-1)).toEqual({
      type: 'failed',
      reason: expect.stringMatching(/time limit/),
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(alive(pids[0])).toBe(false);
  });

  it('U22: while the agent opens its session, CoRoid hears from the turn, and the turn goes on once it is open', async () => {
    const opening = (delayMs: number) => ({
      command: [
        process.execPath,
        STAND_IN,
        '--mode',
        'ready',
        '--open-after',
        String(delayMs),
      ],
    });
    const { outcome, reports } = await run('ready', {
      profile: opening(600),
      startingReportEveryMs: 50,
    });
    expect(outcome).toBe('ended');
    // Reports with nothing to tell, before the agent said anything: CoRoid's timer for a lost turn starts again at each.
    const first = reports.findIndex(events => events.length > 0);
    expect(first).toBeGreaterThanOrEqual(3);
    expect(reports.slice(0, first).every(events => events.length === 0)).toBe(
      true
    );
    expect(logged().some(entry => 'prompt' in entry)).toBe(true);
  });

  it('U23: CoRoid ends the turn while the agent starts: the turn ends as CoRoid says, and the agent is stopped', async () => {
    const started = Date.now();
    const { outcome, events, pids } = await run('ready', {
      profile: {
        command: [
          process.execPath,
          STAND_IN,
          '--mode',
          'ready',
          '--open-after',
          '20000',
        ],
      },
      startingReportEveryMs: 50,
      directives: [{ action: 'continue' }, { action: 'end', outcome: 'lost' }],
    });
    expect(outcome).toBe('lost');
    expect(events).toEqual([]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(alive(pids[0])).toBe(false);
    expect(existsSync(log) && logged().some(entry => 'prompt' in entry)).toBe(
      false
    );
  });

  it('U9: an agent that cannot start, or cannot reach CoRoid’s tools, fails the turn and not the connector', async () => {
    const missing = await run('ready', {
      profile: { command: ['coroid-no-such-agent-binary', 'acp'] },
    });
    expect(missing.outcome).toBe('failed');
    expect(missing.events).toEqual([
      {
        type: 'failed',
        reason: expect.stringContaining('coroid-no-such-agent-binary'),
      },
    ]);

    const noHttp = await run('no-http');
    expect(noHttp.outcome).toBe('failed');
    expect(noHttp.events).toEqual([
      { type: 'failed', reason: expect.stringMatching(/MCP server over HTTP/) },
    ]);
    expect(coroid.toolRequests).toEqual([]);
    expect(alive(noHttp.pids[0])).toBe(false);
  });

  it('U16: a switch file in a directory of its own is written before the agent starts', async () => {
    const nested = await run('ready', {
      profile: {
        ownToolsOff: server => ({
          env: {
            STAND_IN_RECORD: record,
            STAND_IN_LOG: log,
            STAND_IN_SWITCH: `only ${server}`,
          },
          files: {
            '.cursor/cli.json': JSON.stringify({ only: server }),
            'stand-in.json': JSON.stringify({ only: server }),
          },
          sessionMeta: { standIn: { only: server } },
        }),
      },
    });
    expect(nested.outcome).toBe('ended');
    expect(nested.pids).toHaveLength(1);
  });

  it('U17: an agent that refuses on this machine fails the turn and is not started', async () => {
    const refused = await run('ready', {
      profile: { refuses: () => 'Cursor runs some tools without asking' },
    });
    expect(refused.outcome).toBe('failed');
    expect(refused.events).toEqual([
      { type: 'failed', reason: 'Cursor runs some tools without asking' },
    ]);
    expect(refused.pids).toEqual([]);
  });

  it('U21: a switch the opened session no longer matches fails the turn before anything is asked of the agent', async () => {
    const changed = await run('ready', {
      profile: {
        ownToolsOff: server => ({
          env: { STAND_IN_RECORD: record, STAND_IN_LOG: log },
          sessionMeta: { standIn: { only: server } },
          confirm: () => 'The configuration changed while the turn started',
        }),
      },
    });
    expect(changed.outcome).toBe('failed');
    expect(changed.events).toEqual([
      {
        type: 'failed',
        reason: 'The configuration changed while the turn started',
      },
    ]);
    expect(logged().filter(entry => 'prompt' in entry)).toEqual([]);
    expect(coroid.toolRequests).toEqual([]);
  });

  const offering = (...flags: string[]): Partial<AgentProfile> => ({
    command: [process.execPath, STAND_IN, '--mode', 'ready', ...flags],
  });
  const configured = (): unknown[] =>
    logged()
      .filter(entry => 'configured' in entry)
      .map(entry => entry.configured);

  it('U11: a turn that names a model puts the agent on it before the first message', async () => {
    const { outcome } = await run('ready', {
      turn: { model: 'large' },
      profile: offering('--models', 'small,large', '--model-setting', 'llm'),
    });
    expect(outcome).toBe('ended');
    const inside = logged();
    // One change, of the model's setting, while nothing had been asked yet.
    expect(inside.filter(entry => 'configured' in entry)).toEqual([
      { configured: { configId: 'llm', value: 'large' }, prompts: 0 },
    ]);
    expect(inside.filter(entry => 'promptedOn' in entry)).toEqual([
      { promptedOn: 'large' },
    ]);
  });

  it('U11: a model that comes in a group is one the agent offers, and one it is already on needs no change', async () => {
    const grouped = await run('ready', {
      turn: { model: 'b/three' },
      profile: offering('--models', 'a/one,a/two,b/three', '--grouped'),
    });
    expect(grouped.outcome).toBe('ended');
    expect(logged().filter(entry => 'promptedOn' in entry)).toEqual([
      { promptedOn: 'b/three' },
    ]);

    rmSync(log, { force: true });
    const already = await run('ready', {
      turn: { model: 'large' },
      profile: offering('--models', 'small,large', '--current-model', 'large'),
    });
    expect(already.outcome).toBe('ended');
    expect(configured()).toEqual([]);
    expect(logged().filter(entry => 'promptedOn' in entry)).toEqual([
      { promptedOn: 'large' },
    ]);
  });

  it('U12: a turn that names no model leaves the agent on the model its owner set', async () => {
    const { outcome } = await run('ready', {
      profile: offering('--models', 'small,large', '--current-model', 'large'),
    });
    expect(outcome).toBe('ended');
    expect(configured()).toEqual([]);
    expect(logged().filter(entry => 'promptedOn' in entry)).toEqual([
      { promptedOn: 'large' },
    ]);
  });

  it('U13: a model the agent does not offer fails the turn before anything is asked of the agent', async () => {
    const notOffered = await run('ready', {
      turn: { model: 'huge' },
      profile: offering('--models', 'small,large'),
    });
    expect(notOffered.outcome).toBe('failed');
    expect(notOffered.events).toEqual([
      {
        type: 'failed',
        reason: 'Stand-in does not offer the model huge on this machine',
      },
    ]);
    expect(
      logged().filter(entry => 'prompt' in entry || 'configured' in entry)
    ).toEqual([]);
    expect(coroid.toolRequests).toEqual([]);
    expect(alive(notOffered.pids[0])).toBe(false);

    const noChoice = await run('ready', { turn: { model: 'large' } });
    expect(noChoice.outcome).toBe('failed');
    expect(noChoice.events).toEqual([
      {
        type: 'failed',
        reason: 'Stand-in does not offer the model large on this machine',
      },
    ]);
    expect(coroid.toolRequests).toEqual([]);
  });

  it('U14: an agent that refuses the model, or stays on its own, fails the turn before anything is asked of it', async () => {
    const refuses = await run('refuses-model', {
      turn: { model: 'large' },
      profile: {
        command: [
          process.execPath,
          STAND_IN,
          '--mode',
          'refuses-model',
          '--models',
          'small,large',
        ],
      },
    });
    expect(refuses.outcome).toBe('failed');
    expect(refuses.events).toEqual([
      {
        type: 'failed',
        reason: expect.stringContaining('That model is not available.'),
      },
    ]);
    expect(logged().filter(entry => 'prompt' in entry)).toEqual([]);

    rmSync(log, { force: true });
    const ignores = await run('ignores-model', {
      turn: { model: 'large' },
      profile: {
        command: [
          process.execPath,
          STAND_IN,
          '--mode',
          'ignores-model',
          '--models',
          'small,large',
        ],
      },
    });
    expect(ignores.outcome).toBe('failed');
    expect(ignores.events).toEqual([
      { type: 'failed', reason: 'Stand-in did not change to the model large' },
    ]);
    expect(logged().filter(entry => 'prompt' in entry)).toEqual([]);
    expect(coroid.toolRequests).toEqual([]);
  });

  it('U15: a request that times out at the deadline, or a moment before it, is the turn’s time limit', () => {
    const deadline = 1_000_000;
    const late = new Error(
      'The agent did not answer session/prompt within 0 s'
    );
    expect(failureReason(late, deadline + 1, deadline)).toBe(
      'The turn’s time limit passed'
    );
    expect(failureReason(late, deadline - 3, deadline)).toBe(
      'The turn’s time limit passed'
    );
    // Long before it, the agent's own failure is said, in one line.
    expect(
      failureReason(
        new Error('Codex refused\nmore'),
        deadline - 60_000,
        deadline
      )
    ).toBe('Codex refused');
  });

  it('U18: extracts token usage from session/prompt results and emits usage events and observer callbacks', async () => {
    const usages: Array<{ inputTokens: number; outputTokens: number }> = [];
    const tools: Array<{ tool: string; allowed: boolean }> = [];
    const reports: ConnectorTurnEvent[][] = [];
    const outcome = await runTurn({
      turn: turn(),
      profile: profile('ready', {
        command: [
          process.execPath,
          STAND_IN,
          '--mode',
          'ready',
          '--usage',
          '1200,340',
        ],
      }),
      reportEveryMs: 50,
      observer: {
        onUsage: usage => usages.push(usage),
        onToolCall: (tool, allowed) => tools.push({ tool, allowed }),
      },
      report: async events => {
        reports.push(events);
        return events.some(e => e.type === 'stopped')
          ? { action: 'end', outcome: 'done' }
          : { action: 'continue' };
      },
    });
    expect(outcome).toBe('ended');
    const allEvents = reports.flat();
    expect(allEvents).toContainEqual({
      type: 'usage',
      inputTokens: 1200,
      outputTokens: 340,
    });
    expect(usages).toContainEqual({ inputTokens: 1200, outputTokens: 340 });
    expect(tools.length).toBeGreaterThan(0);
  });

  it('U19: assumesHttpMcp allows omitted mcpCapabilities while still rejecting explicit http: false', async () => {
    const omitted = await run('omitted-mcp-caps', {
      profile: { assumesHttpMcp: true },
    });
    expect(omitted.outcome).toBe('ended');
    const explicitFalse = await run('no-http', {
      profile: { assumesHttpMcp: true },
    });
    expect(explicitFalse.outcome).toBe('failed');
    expect(explicitFalse.events).toContainEqual({
      type: 'failed',
      reason: 'Stand-in cannot use an MCP server over HTTP',
    });
  });

  it('stops a silent adapter during initialization, before any session or prompt', async () => {
    const abort = new AbortController();
    const events: ConnectorTurnEvent[] = [];
    const result = await runTurn({
      turn: turn({ timeLimitSeconds: 2 }),
      profile: profile('silent'),
      signal: abort.signal,
      started: () => abort.abort(),
      report: async batch => {
        events.push(...batch);
        return { action: 'end', outcome: 'gave_up' };
      },
    });
    expect(result).toBe('failed');
    expect(events).toContainEqual({
      type: 'failed',
      reason: 'The connector was stopped',
    });
    expect(existsSync(record)).toBe(false);
  });

  it('K1–K5: a compaction is shown once as a compaction, never as a tool, and never sent to CoRoid', async () => {
    const tools: Array<{ tool: string; allowed: boolean }> = [];
    const compactions: string[] = [];
    const activities: string[] = [];
    const reports: ConnectorTurnEvent[][] = [];
    const outcome = await runTurn({
      turn: turn(),
      profile: profile('compacting'),
      reportEveryMs: 50,
      observer: {
        onToolCall: (tool, allowed) => tools.push({ tool, allowed }),
        onCompaction: result => compactions.push(result),
        onActivity: activity => activities.push(activity),
      },
      report: async events => {
        reports.push(events);
        return events.some(event => event.type === 'stopped')
          ? { action: 'end', outcome: 'done' }
          : { action: 'continue' };
      },
    });
    expect(outcome).toBe('ended');
    // K1: the agent was told, so it reported compactions, not tool calls.
    expect(logged()).toContainEqual({ compactionUpdates: true });
    // K2, K3, K5: one line for each compaction, failed as failed.
    expect(compactions).toEqual(['completed', 'failed']);
    expect(activities).toContain('Compacting context…');
    expect(tools).toEqual([
      { tool: expect.stringContaining('read_file'), allowed: true },
      { tool: expect.stringContaining('report_qa_verdict'), allowed: true },
    ]);
    // K4: CoRoid gets only events it knows.
    for (const report of reports)
      expect(parseConnectorTurnEvents(report)).toEqual(report);
  });

  it('P1–P4: a turn that asks gets the agent’s plan whole and bounded, once per change, in order', async () => {
    const asked = await run('planning', { turn: { reportPlan: true } });
    expect(asked.outcome).toBe('ended');
    const plans = asked.events.flatMap(event =>
      event.type === 'plan' ? [event.entries] : []
    );
    expect(plans.slice(0, 2)).toEqual([
      [
        { title: 'Read the change', state: 'in_progress' },
        { title: 'Report the verdict', state: 'pending' },
      ],
      [
        { title: 'Read the change', state: 'completed' },
        { title: 'Report the verdict', state: 'in_progress' },
      ],
    ]);
    expect(plans).toHaveLength(3);
    expect(plans[2]).toHaveLength(25);
    expect(plans[2][0]).toEqual({ title: 'x'.repeat(200), state: 'pending' });
    expect(plans[2][1]).toEqual({ title: 'Odd state', state: 'pending' });
    // After what the agent said before it.
    const said = asked.events.findIndex(
      event => event.type === 'message' && event.text === 'Reading the change.'
    );
    const planned = asked.events.findIndex(event => event.type === 'plan');
    expect(said).toBeGreaterThanOrEqual(0);
    expect(planned).toBeGreaterThan(said);
    for (const report of asked.reports)
      expect(parseConnectorTurnEvents(report)).toEqual(report);

    const older = await run('planning');
    expect(older.outcome).toBe('ended');
    expect(older.events.some(event => event.type === 'plan')).toBe(false);
  });

  it('reports messages from the open ACP session only', async () => {
    const result = await run('mixed-sessions');
    expect(result.outcome).toBe('ended');
    expect(result.events).toContainEqual({
      type: 'message',
      text: 'Reading the change.',
    });
    expect(result.events).not.toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining('Another session'),
      })
    );
  });

  it('removes credentials before reporting or truncating adapter diagnostics', async () => {
    const current = turn();
    const stderr: string[] = [];
    const events: ConnectorTurnEvent[] = [];
    // Only test credentials supplied by the test's fake local tool server.
    const command = [
      process.execPath,
      '-e',
      `
      require('node:readline').createInterface({input: process.stdin}).on('line', line => {
        const {id, method, params} = JSON.parse(line);
        const send = fields => console.log(JSON.stringify({jsonrpc:'2.0', id, ...fields}));
        if(method === 'initialize') return send({result:{agentCapabilities:{mcpCapabilities:{http:true}}}});
        const header = params.mcpServers[0].headers[0].value;
        const token = header.slice('Bearer '.length);
        console.error('adapter: ' + token);
        send({error:{code:-32001, message:'Failed with ' + header + ' and ' + token}});
      });
    `,
    ];
    await runTurn({
      turn: current,
      profile: profile('ready', { command }),
      report: async batch => {
        events.push(...batch);
        return { action: 'end', outcome: 'gave_up' };
      },
      observer: { onStderr: line => stderr.push(line) },
    });
    expect(events).toContainEqual({
      type: 'failed',
      reason: expect.stringContaining('Failed with'),
    });
    expect(stderr.join(' ')).toContain('adapter:');
    expect(JSON.stringify([events, stderr])).not.toContain(current.tools.token);
  });

  it('U20: aborting a turn via signal cancels and stops the agent promptly', async () => {
    const abort = new AbortController();
    const pids: number[] = [];
    setTimeout(() => abort.abort(), 150);
    const outcome = await runTurn({
      turn: turn({ timeLimitSeconds: 30 }),
      profile: profile('slow'),
      reportEveryMs: 50,
      signal: abort.signal,
      started: pid => pids.push(pid),
      report: async () => ({ action: 'continue' }),
    });
    expect(outcome).toBe('failed');
    expect(alive(pids[0])).toBe(false);
  });
});
