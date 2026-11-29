import { ConnectorState } from './connector-state.js';
import { TerminalKeys } from './terminal-keys.js';
import { TuiNavigator, renderDashboard } from './ui.js';

// A terminal can pack repeats into one read, split a wheel/escape sequence, or send
// a literal Escape. Log navigation must follow the tail only while at the end,
// use the actual page size, and hold the first readable entry through appends and eviction.
const esc = '\x1b';

function screen(rows: number, view: 'logs' | 'main' = 'logs') {
  const state = new ConnectorState({
    version: 'test',
    machineName: 'laptop',
    api: 'https://api.example.test',
    platform: 'darwin',
    credentialStore: 'keychain',
    maxConcurrency: 1,
    logLevel: 'basic',
  });
  const nav = new TuiNavigator(
    state,
    {
      onCommand: cmd => {
        if (cmd === 'clear') state.clearLogs();
      },
      onSigInt: () => undefined,
    },
    undefined,
    () => rows
  );
  nav.setView(view);
  const keys = new TerminalKeys(key => nav.handleKey(key));
  const add = (i: number, verboseOnly = false) =>
    state.log('info', 'Record #' + i, verboseOnly);
  const shown = () =>
    [
      ...renderDashboard(state, {
        cols: 100,
        rows,
        view: nav.view,
        actionIndex: nav.actionIndex,
        menuOpen: nav.menuOpen,
        menuIndex: nav.menuIndex,
        selectedAgentIndex: nav.selectedAgentIndex,
        color: false,
        scrollOffset: nav.scrollOffset,
      }).matchAll(/Record #(\d+)/g),
    ].map(match => Number(match[1]));
  return { nav, state, keys, add, shown };
}

describe('reading connector activity in a terminal', () => {
  it.each(['main', 'logs'] as const)(
    '%s pages by visible rows, clamps repeated keys at history boundaries and follows from End',
    view => {
      const { keys, add, shown } = screen(23, view);
      for (let i = 1; i <= 60; i++) add(i);
      const page = shown().length;
      expect(page).toBeGreaterThan(1);
      expect(shown().at(-1)).toBe(60);
      keys.write(esc + '[5~');
      expect(shown().at(-1)).toBe(60 - page);
      keys.write(esc + 'OH');
      keys.write((esc + '[A').repeat(4));
      expect(shown()[0]).toBe(1);
      keys.write(esc + 'OB');
      expect(shown()[0]).toBe(2);
      keys.write(esc + '[6~');
      expect(shown()[0]).toBe(2 + page);
      keys.write(esc + '[4~');
      add(61);
      expect(shown().at(-1)).toBe(61);
    }
  );

  it('consumes repeated input and fragmented arrow and SGR wheel reports without interpreting their bytes as shortcuts', () => {
    const { nav, keys, add, shown } = screen(18);
    for (let i = 1; i <= 40; i++) add(i);
    keys.write(esc + '[A' + esc);
    keys.write('[1;2A' + esc + '[<64;');
    keys.write('14;8M');
    expect(shown().at(-1)).toBe(35);
    keys.write(esc + '[<65;14;8M');
    expect(shown().at(-1)).toBe(38);
    keys.write(esc + '[200~4qq' + esc + '[H' + esc + '[20');
    keys.write('1~');
    expect(nav.view).toBe('logs');
    expect(shown().at(-1)).toBe(38);
    jest.useFakeTimers();
    try {
      keys.write(esc);
      jest.advanceTimersByTime(300);
      expect(nav.view).toBe('main');
      keys.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  it('accepts old mouse wheel reports without treating button coordinates as shortcuts, even across delayed reads', () => {
    const { nav, keys, add, shown } = screen(18);
    for (let i = 1; i <= 40; i++) add(i);
    jest.useFakeTimers();
    try {
      // The x/y bytes of an X10 mouse packet can also spell terminal shortcuts.
      keys.write(esc + '[M' + String.fromCharCode(32 + 64));
      jest.advanceTimersByTime(400);
      keys.write('q4');
      expect(shown().at(-1)).toBe(37);
      keys.write(esc + '[M' + String.fromCharCode(32) + '1s');
      expect(nav.view).toBe('logs');
      keys.write(esc + '[<65;14;');
      jest.advanceTimersByTime(400);
      keys.write('8M');
      expect(shown().at(-1)).toBe(40);
    } finally {
      keys.dispose();
      jest.useRealTimers();
    }
  });

  it('renders a multiline log as one row even when an agent sends terminal control characters', () => {
    const { nav, state } = screen(18);
    state.log('info', 'First\nsecond\rthird\x1b[2J');
    const frame = renderDashboard(state, {
      cols: 100,
      rows: 18,
      view: nav.view,
      actionIndex: 0,
      menuOpen: false,
      menuIndex: 0,
      selectedAgentIndex: 0,
      color: false,
    });
    expect(frame.split('\n')).toHaveLength(18);
    expect(frame).toContain('First second third');
    expect(frame).not.toContain(esc + '[2J');
  });

  it('anchors older entries through new records, a verbosity switch and oldest-first trimming', () => {
    const { nav, state, keys, add, shown } = screen(18);
    for (let i = 1; i <= 6_000; i++) add(i);
    keys.write(esc + '[H');
    const oldest = shown()[0]!;
    expect(oldest).toBeGreaterThan(1);
    keys.write(esc + '[B' + esc + '[B' + esc + '[B');
    const earlier = shown();
    add(6_001, true);
    add(6_002);
    expect(shown()).toEqual(earlier);
    state.setLogLevel('verbose');
    expect(shown()).toEqual(earlier);
    state.setLogLevel('basic');
    for (let i = 6_003; i <= 6_010; i++) add(i);
    expect(shown()[0]).toBeGreaterThan(earlier[0]!);
    keys.write(esc + '[B');
    expect(shown()[0]).toBe(Number(state.visibleLogs()[1]!.message.slice(8)));
    keys.write(esc + '[F');
    add(6_011);
    expect(shown().at(-1)).toBe(6_011);
    expect(nav.scrollOffset).toBe(0);
  });
});
