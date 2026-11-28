const ESC = String.fromCharCode(0x1b);
const CSI = ESC + '[';
const ERASE_TAIL = CSI + 'K';
const TRAILING_STYLES = new RegExp(`(?:${ESC}\\[[0-9;]*m)+$`);

function replaceRow(line: string): string {
  const styles = line.search(TRAILING_STYLES);
  const last = (styles < 0 ? line.length : styles) - 1;
  // Draw over the old row first. Clear the tail immediately before its last
  // glyph: erasing *after* a full-width line would erase its right border.
  // Layout rows end in padding, ASCII, or box drawing. Leave unfamiliar
  // endings intact (for example combining marks and joined emoji).
  if (!/^[ -~─-╿]$/.test(line.charAt(last))) return ERASE_TAIL + line;
  return line.slice(0, last) + ERASE_TAIL + line.slice(last);
}

/** Paint changed rows in place. A terminal may ignore synchronized output. */
export class TerminalScreen {
  private previous: string[] | null = null;
  private columns = 0;
  private height = 0;

  invalidate(): void {
    this.previous = null;
  }

  update(frame: string[], columns: number, height: number): string {
    const redraw = this.columns !== columns || this.height !== height;
    const changes: string[] = [];
    for (let i = 0; i < height; i += 1) {
      const line = frame[i] ?? '';
      if (!redraw && this.previous && (this.previous[i] ?? '') === line)
        continue;
      changes.push(`${CSI}${i + 1};1H${replaceRow(line)}`);
    }
    this.previous = frame;
    this.columns = columns;
    this.height = height;
    if (!changes.length) return '';
    // Address rows explicitly and suppress autowrap while painting, including at
    // the bottom-right cell or when a wide character reaches the right margin.
    return `${CSI}?2026h${CSI}?7l${changes.join('')}${CSI}?7h${CSI}?2026l`;
  }
}
