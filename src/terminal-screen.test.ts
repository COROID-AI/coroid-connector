import { TerminalScreen } from './terminal-screen.js';
import { stripVTControlCharacters } from 'node:util';

/**
 * A full-screen erase flashes terminals without synchronized output.
 * A cached row must be replaced when it shrinks, invalidated after reflow,
 * and left alone when only another row (such as the clock) changes.
 */
describe('painting an interactive terminal', () => {
  it('updates only the changed row and writes nothing for an identical frame', () => {
    const screen = new TerminalScreen();
    const first = screen.update(['Clock 12:01', 'Ready', 'Menu'], 30, 3);
    expect(stripVTControlCharacters(first)).toContain('Menu');
    expect(first).not.toContain('\x1b[2J');
    const tick = screen.update(['Clock 12:02', 'Ready', 'Menu'], 30, 3);
    expect(stripVTControlCharacters(tick)).toContain('Clock 12:02');
    expect(tick).not.toContain('Ready');
    expect(tick).not.toContain('Menu');
    expect(tick).not.toContain('\x1b[2J');
    expect(screen.update(['Clock 12:02', 'Ready', 'Menu'], 30, 3)).toBe('');
  });

  it('erases stale row content when text shrinks or disappears', () => {
    const screen = new TerminalScreen();
    screen.update(['Top', 'running a tool', 'another job'], 30, 3);
    const change = screen.update(['Top', 'idle'], 30, 3);
    expect(change).toContain('\x1b[2;1H');
    expect(stripVTControlCharacters(change)).toContain('idle');
    expect(change).toContain('\x1b[3;1H\x1b[K');
    expect(change).not.toContain('Top');
  });

  it('repaints visible rows after resizing or re-entering the alternate screen', () => {
    const screen = new TerminalScreen();
    const rows = ['Top', 'Middle', 'Bottom'];
    screen.update(rows, 40, 3);
    const resized = screen.update(rows, 36, 2);
    expect(stripVTControlCharacters(resized)).toContain('Top');
    expect(stripVTControlCharacters(resized)).toContain('Middle');
    expect(resized).not.toContain('Bottom');
    expect(resized).not.toContain('\n');
    screen.invalidate();
    expect(stripVTControlCharacters(screen.update(rows, 36, 2))).toContain(
      'Middle'
    );
  });

  it('keeps a full-width row visible while replacing it, including its colored right border', () => {
    const screen = new TerminalScreen();
    screen.update(['│old  │'], 7, 1);
    const change = screen.update(['│new  \x1b[90m│\x1b[0m'], 7, 1);
    // At the margin, erasing after the border can remove the border itself.
    expect(change).toContain('\x1b[1;1H│new  \x1b[90m\x1b[K│\x1b[0m');
    // A final glyph made of several code points still arrives intact.
    const unicode = screen.update(['👩‍💻\x1b[0m'], 7, 1);
    expect(unicode).toContain('👩‍💻\x1b[0m');
  });
});
