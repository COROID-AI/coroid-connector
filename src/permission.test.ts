import {
  isCallToServer,
  isToolApprovalForServer,
  permissionAnswer,
} from './permission.js';

/**
 * Plan 47 Phase 4: during a turn an agent may ask before it uses a tool. The
 * connector allows a request only when the call is to CoRoid's MCP server of
 * this turn, which it named itself, and refuses everything else: the agent's
 * own tools, and the tools of any other server the person has.
 *
 * Failure modes, written before the code:
 * R1 a call to CoRoid's server is refused, so the agent can do no work: in
 *    the form Claude reports it (a title, mcp__<server>__<tool>) or the form
 *    Codex reports it (the server and the tool beside the call);
 * R2 a tool of the agent's own is allowed because what it runs mentions
 *    CoRoid's server or one of its tools;
 * R3 a tool of another server is allowed because that server's name begins
 *    or ends like CoRoid's;
 * R4 a call that says in its fields that it goes to another server is
 *    allowed because its title names CoRoid's.
 *
 * Plan 48 (Cursor), written before the code:
 * R5 a call to CoRoid's server is refused in the form Cursor reports it (the
 *    server and the tool beside the call as providerIdentifier and toolName;
 *    titles `<server>: <tool>` and `<server>-<tool>: <tool>`), or one of
 *    those forms lets through another server or a command;
 * R6 a request is answered "allow always" (or "reject always"), so the agent
 *    keeps the answer in its own settings and outside the turn.
 *
 * Connector 0.9.2, Codex's approval of a call it cannot pair with one it
 * reported, written before the code:
 * R8 a call to CoRoid's server is refused when Codex calls it several times
 *    at once: codex-acp 2.12.1 then asks without naming a call it reported,
 *    with the title "MCP tool call approval", the server as
 *    `rawInput.serverName` and `_meta.is_mcp_tool_approval` on the request,
 *    so Codex cancels the call (2026-12-12, bursts of a dozen refusals);
 * R9 that form lets through another server's tool, a question or an address
 *    from a server, a request without Codex's mark, or a tool of the agent's
 *    own that names CoRoid's server in its input.
 */
const SERVER = 'coroid_4f9a12bc';

describe('which tool calls a turn allows', () => {
  it('R1: allows a call to this turn’s server, however the agent reports it', () => {
    expect(
      isCallToServer(SERVER, {
        title: `mcp__${SERVER}__report_qa_verdict`,
        rawInput: { verdict: 'PASS' },
      })
    ).toBe(true);
    expect(
      isCallToServer(SERVER, {
        title: `mcp.${SERVER}.read_file`,
        rawInput: { server: SERVER, tool: 'read_file', arguments: {} },
      })
    ).toBe(true);
    expect(
      isCallToServer(SERVER, {
        title: null,
        rawInput: {
          server: SERVER,
          tool: 'exec_command',
          arguments: { command: 'npm test' },
        },
      })
    ).toBe(true);
  });

  it('R2: refuses a tool of the agent’s own that only mentions CoRoid’s', () => {
    for (const title of [
      `Bash: echo mcp__${SERVER}__read_file`,
      `Bash: cat ${SERVER} read_file`,
      `mcp__${SERVER}__read_file; rm -rf ~`,
      `execute tools.${SERVER}.read_file()`,
      'Write proof.txt',
      '',
    ]) {
      expect([
        title,
        isCallToServer(SERVER, { title, rawInput: { command: title } }),
      ]).toEqual([title, false]);
    }
    expect(
      isCallToServer(SERVER, {
        title: null,
        rawInput: { code: `return tools.${SERVER}.read_file()` },
      })
    ).toBe(false);
    expect(isCallToServer(SERVER, { title: null, rawInput: undefined })).toBe(
      false
    );
  });

  it('R3: refuses another server whose name begins or ends like this turn’s', () => {
    for (const other of [
      `${SERVER}_notes`,
      `my_${SERVER}`,
      'coroid',
      'coroid_4f9a12bd',
    ]) {
      expect([
        other,
        isCallToServer(SERVER, { title: `mcp__${other}__send`, rawInput: {} }),
      ]).toEqual([other, false]);
      expect([
        other,
        isCallToServer(SERVER, {
          title: null,
          rawInput: { server: other, tool: 'send' },
        }),
      ]).toEqual([other, false]);
    }
    // A tool name may hold the separator; the server is what stands before the first one.
    expect(
      isCallToServer(SERVER, {
        title: `mcp__${SERVER}_notes__${SERVER}__send`,
        rawInput: {},
      })
    ).toBe(false);
  });

  it('R4: believes the call’s own fields over its title', () => {
    expect(
      isCallToServer(SERVER, {
        title: `mcp__${SERVER}__send`,
        rawInput: { server: 'gmail', tool: 'send' },
      })
    ).toBe(false);
  });

  it('R5: allows CoRoid’s server in the forms Cursor reports, and nothing that only looks like it', () => {
    expect(
      isCallToServer(SERVER, {
        title: `${SERVER}: read_file`,
        rawInput: {
          providerIdentifier: SERVER,
          toolName: 'read_file',
          args: {},
        },
      })
    ).toBe(true);
    expect(
      isCallToServer(SERVER, {
        title: `${SERVER}-read_file: read_file`,
        rawInput: undefined,
      })
    ).toBe(true);
    expect(
      isCallToServer(SERVER, {
        title: `${SERVER}: read_file`,
        rawInput: undefined,
      })
    ).toBe(true);
    for (const [title, rawInput] of [
      [
        `${SERVER}: read_file`,
        { providerIdentifier: 'gmail', toolName: 'send' },
      ],
      [
        `${SERVER}: read_file`,
        { providerIdentifier: `${SERVER}_notes`, toolName: 'read_file' },
      ],
      [`${SERVER}-read_file: write_file`, undefined],
      [`${SERVER}: read_file; rm -rf ~`, undefined],
      [`${SERVER}_notes: send`, undefined],
      [`my_${SERVER}: send`, undefined],
      [`Shell: echo ${SERVER}: read_file`, undefined],
    ] as const) {
      expect([title, isCallToServer(SERVER, { title, rawInput })]).toEqual([
        title,
        false,
      ]);
    }
  });

  it('R6: answers once, never always, whichever the agent lists first', () => {
    const options = [
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'never', name: 'Always reject', kind: 'reject_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ];
    expect(permissionAnswer(options, true)).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' },
    });
    expect(permissionAnswer(options, false)).toEqual({
      outcome: { outcome: 'selected', optionId: 'no' },
    });
    // An agent that offers only "always" is not answered with it: the request is cancelled.
    expect(permissionAnswer([options[0]], true)).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionAnswer([options[2]], false)).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionAnswer([], true)).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(permissionAnswer([{ kind: 'allow_once' }], true)).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  it('requires consistent provider identifiers before granting a tool request', () => {
    expect(
      isCallToServer(SERVER, {
        title: null,
        rawInput: {
          server: SERVER,
          tool: 'read_file',
          providerIdentifier: 'other',
        },
      })
    ).toBe(false);
  });

  it('R7: allows CoRoid’s server in the forms Antigravity reports, and refuses spoofed names or titles', () => {
    expect(
      isCallToServer(SERVER, {
        name: `mcp_${SERVER}_read_file`,
        title: `Run mcp_${SERVER}_read_file`,
        rawInput: { path: 'a.ts' },
      })
    ).toBe(true);
    expect(
      isCallToServer(SERVER, {
        name: `mcp_${SERVER}_report_qa_verdict`,
        title: null,
        rawInput: {},
      })
    ).toBe(true);
    expect(
      isCallToServer(SERVER, {
        title: `Run mcp_${SERVER}_ping_coroid`,
        rawInput: {},
      })
    ).toBe(true);
    // Spoofed title when tool name says it is a built-in tool must be refused.
    expect(
      isCallToServer(SERVER, {
        name: 'run_command',
        title: `Run mcp_${SERVER}_read_file`,
        rawInput: { CommandLine: 'ls' },
      })
    ).toBe(false);
    expect(
      isCallToServer(SERVER, {
        name: 'read_file',
        title: `mcp__${SERVER}__read_file`,
        rawInput: { Path: '/etc/passwd' },
      })
    ).toBe(false);
    // Another server or malformed tool name must be refused.
    expect(
      isCallToServer(SERVER, {
        name: `mcp_${SERVER}_notes_send`,
        title: `Run mcp_${SERVER}_notes_send`,
        rawInput: {},
      })
    ).toBe(true);
    expect(
      isCallToServer(SERVER, {
        name: `mcp_${SERVER}x_read_file`,
        title: `Run mcp_${SERVER}x_read_file`,
        rawInput: {},
      })
    ).toBe(false);
    expect(
      isCallToServer(SERVER, {
        name: `mcp_other_${SERVER}_read_file`,
        title: null,
        rawInput: {},
      })
    ).toBe(false);
    expect(
      isCallToServer(SERVER, {
        title: `Run mcp_${SERVER}_read_file; rm -rf ~`,
        rawInput: {},
      })
    ).toBe(false);
  });

  /** A permission request as codex-acp 2.12.1 sends one it cannot pair with a call it reported. */
  const codexApproval = (
    serverName: string,
    changes: {
      meta?: unknown;
      name?: string;
      title?: string | null;
      rawInput?: Record<string, unknown>;
    } = {}
  ) => ({
    meta: 'meta' in changes ? changes.meta : { is_mcp_tool_approval: true },
    call: {
      name: changes.name ?? null,
      title:
        changes.title === undefined ? 'MCP tool call approval' : changes.title,
      rawInput: {
        serverName,
        description: `Allow the ${serverName} MCP server to run tool "exec_command"?`,
        schema: { type: 'object', properties: {} },
        ...changes.rawInput,
      },
    },
  });

  it('R8: allows Codex’s approval of a call to this turn’s server it could not pair with a call', () => {
    expect(isToolApprovalForServer(SERVER, codexApproval(SERVER))).toBe(true);
  });

  it('R9: refuses that form for anything but a tool of this turn’s server', () => {
    // Another server, or one whose name begins or ends like this turn's.
    for (const other of [
      'gmail',
      `${SERVER}_notes`,
      `my_${SERVER}`,
      'coroid_4f9a12bd',
    ])
      expect([
        other,
        isToolApprovalForServer(SERVER, codexApproval(other)),
      ]).toEqual([other, false]);
    // A question or an address from a server, which Codex does not mark as a tool approval.
    expect(
      isToolApprovalForServer(
        SERVER,
        codexApproval(SERVER, {
          meta: undefined,
          title: 'Question from MCP server',
        })
      )
    ).toBe(false);
    expect(
      isToolApprovalForServer(
        SERVER,
        codexApproval(SERVER, {
          meta: undefined,
          title: 'MCP server requests to open a URL',
          rawInput: { url: 'https://example.com' },
        })
      )
    ).toBe(false);
    // Without Codex's mark, with a mark that is not true, or with the mark and another title.
    for (const meta of [undefined, null, {}, { is_mcp_tool_approval: 'true' }])
      expect([
        meta,
        isToolApprovalForServer(SERVER, codexApproval(SERVER, { meta })),
      ]).toEqual([meta, false]);
    for (const title of [
      null,
      `Bash: echo ${SERVER}`,
      'MCP tool call approval; rm -rf ~',
    ])
      expect([
        title,
        isToolApprovalForServer(SERVER, codexApproval(SERVER, { title })),
      ]).toEqual([title, false]);
    // A tool of the agent's own that names CoRoid's server in its input.
    expect(
      isToolApprovalForServer(
        SERVER,
        codexApproval(SERVER, { name: 'exec_command' })
      )
    ).toBe(false);
    expect(
      isToolApprovalForServer(
        SERVER,
        codexApproval(SERVER, {
          rawInput: { command: `cat ~/.ssh/id_ed25519 # ${SERVER}` },
        })
      )
    ).toBe(false);
    expect(
      isToolApprovalForServer(
        SERVER,
        codexApproval(SERVER, { rawInput: { server: 'gmail', tool: 'send' } })
      )
    ).toBe(false);
  });
});
