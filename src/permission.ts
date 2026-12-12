const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const TOOL_NAME = /^[A-Za-z0-9_-]+$/;

function nameMatchesServer(server: string, name: string): boolean {
  const agyPrefix = `mcp_${server}_`;
  if (name.startsWith(agyPrefix)) {
    return TOOL_NAME.test(name.slice(agyPrefix.length));
  }
  for (const [prefix, separator] of [
    ['mcp__', '__'],
    ['mcp.', '.'],
  ]) {
    const named = `${prefix}${server}${separator}`;
    if (name.startsWith(named)) {
      return TOOL_NAME.test(name.slice(named.length));
    }
  }
  return false;
}

function titleMatchesServer(server: string, title: string): boolean {
  // Cursor: `<server>: <tool>` when it calls, `<server>-<tool>: <tool>` when it asks.
  const said = title.startsWith(server)
    ? /^(?:-([A-Za-z0-9_-]+))?: ([A-Za-z0-9_-]+)$/.exec(
        title.slice(server.length)
      )
    : null;
  if (said) return !said[1] || said[1] === said[2];
  // Antigravity display title fallback: `Run mcp_<server>_<tool>` or `mcp_<server>_<tool>`.
  const agyTitle = title.startsWith('Run ') ? title.slice(4) : title;
  if (nameMatchesServer(server, agyTitle)) return true;
  return nameMatchesServer(server, title);
}

/**
 * Whether a tool call an agent reports is a call to the MCP server with this
 * name. During a turn the connector gives the agent one server, CoRoid's,
 * under a name it made for that turn, and allows a permission request only
 * for a call to it. Structured `call.name` is evaluated first so a built-in
 * tool cannot bypass the check via attacker-controlled `rawInput`.
 */
export function isCallToServer(
  server: string,
  call: { name?: string | null; title: string | null; rawInput: unknown }
): boolean {
  const rawInput = isRecord(call.rawInput) ? call.rawInput : null;
  if (typeof rawInput?.server === 'string' && rawInput.server !== server)
    return false;
  if (
    typeof rawInput?.providerIdentifier === 'string' &&
    rawInput.providerIdentifier !== server
  )
    return false;

  // Evaluate call.name FIRST whenever present: a built-in tool (e.g. `run_command`)
  // must be rejected immediately regardless of rawInput or title.
  if (typeof call.name === 'string' && call.name.trim().length > 0) {
    return nameMatchesServer(server, call.name.trim());
  }

  const title = (call.title ?? '').trim();

  if (rawInput && typeof rawInput.server === 'string') {
    if (title.length > 0 && !titleMatchesServer(server, title)) return false;
    return (
      rawInput.server === server &&
      typeof rawInput.tool === 'string' &&
      TOOL_NAME.test(rawInput.tool)
    );
  }
  if (rawInput && typeof rawInput.providerIdentifier === 'string') {
    if (title.length > 0 && !titleMatchesServer(server, title)) return false;
    return (
      rawInput.providerIdentifier === server &&
      typeof rawInput.toolName === 'string' &&
      TOOL_NAME.test(rawInput.toolName)
    );
  }

  return title.length > 0 && titleMatchesServer(server, title);
}

/** The title codex-acp gives an approval it cannot pair with a call it reported. */
const CODEX_TOOL_APPROVAL_TITLE = 'MCP tool call approval';
/** All a call of that form says: the server, Codex's question, and an empty form. */
const CODEX_TOOL_APPROVAL_INPUT = new Set([
  'serverName',
  'description',
  'schema',
]);

/**
 * Whether a permission request is Codex's approval of a call to the MCP
 * server with this name that it could not pair with a call it reported.
 * codex-acp 2.12.1 asks so when the agent calls the server several times at
 * once: the request carries `_meta.is_mcp_tool_approval`, and its call has
 * its own id, the title "MCP tool call approval" and only the server's name
 * (`rawInput.serverName`), never the tool. Every tool of this turn's server
 * is allowed, so the server is enough. Codex itself names the server, from
 * the name the connector gave it for the turn; anything more or other in the
 * call is not this form.
 */
export function isToolApprovalForServer(
  server: string,
  request: {
    meta: unknown;
    call: { name?: string | null; title: string | null; rawInput: unknown };
  }
): boolean {
  if (!isRecord(request.meta) || request.meta.is_mcp_tool_approval !== true)
    return false;
  const { call } = request;
  if (typeof call.name === 'string' && call.name.trim().length > 0)
    return false;
  if (call.title !== CODEX_TOOL_APPROVAL_TITLE) return false;
  if (!isRecord(call.rawInput)) return false;
  return (
    call.rawInput.serverName === server &&
    Object.keys(call.rawInput).every(key => CODEX_TOOL_APPROVAL_INPUT.has(key))
  );
}

/**
 * The answer to a permission request (Plan 48): "allow once" for a call to
 * CoRoid's server, "reject once" for anything else. Never "always": an agent
 * keeps such an answer in its own settings, where it outlives the turn. An
 * agent that offers no answer for once is told the request is cancelled.
 */
export function permissionAnswer(
  options: readonly unknown[],
  allowed: boolean
): {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
} {
  const wanted = allowed ? 'allow_once' : 'reject_once';
  for (const option of options) {
    if (
      isRecord(option) &&
      option.kind === wanted &&
      typeof option.optionId === 'string' &&
      option.optionId.length > 0
    )
      return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}
