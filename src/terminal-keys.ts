const ESC = '\x1b';
const PASTE_BEGIN = ESC + '[200~';
const PASTE_END = ESC + '[201~';
const ESCAPE_TIMEOUT_MS = 75;

/** Raw TTY reads have arbitrary boundaries. Dispatch only complete key sequences. */
export class TerminalKeys {
  private pending = '';
  private inPaste = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly onKey: (key: string) => void) {}

  write(chunk: string): void {
    clearTimeout(this.timer);
    this.pending += chunk;
    while (this.pending) {
      if (this.inPaste) {
        const end = this.pending.indexOf(PASTE_END);
        if (end === -1) {
          this.pending = this.pending.slice(1 - PASTE_END.length);
          return;
        }
        this.pending = this.pending.slice(end + PASTE_END.length);
        this.inPaste = false;
        continue;
      }
      if (!this.pending.startsWith(ESC)) {
        const key = this.pending[0]!;
        this.pending = this.pending.slice(1);
        this.onKey(key);
        continue;
      }
      if (this.pending.length === 1) break;
      // Two adjacent Escape keys still work when the terminal batches them.
      if (this.pending[1] === ESC) {
        this.pending = this.pending.slice(1);
        this.onKey(ESC);
        continue;
      }
      if (this.pending[1] !== '[' && this.pending[1] !== 'O') {
        this.pending = this.pending.slice(2); // an unbound Alt + key
        continue;
      }
      // Terminals without SGR mouse support send three raw bytes after CSI M.
      // A coordinate byte can be any shortcut, including q.
      if (this.pending.startsWith(ESC + '[M')) {
        if (this.pending.length < 6) break;
        const button = this.pending.charCodeAt(3) - 32;
        this.pending = this.pending.slice(6);
        this.onKey(ESC + '[<' + button + ';0;0M');
        continue;
      }
      const suffix = this.pending.slice(2);
      const control = /^[0-?]*[ -/]*[@-~]/.exec(suffix);
      if (!control) {
        const prefix = /^[0-?]*[ -/]*/.exec(suffix)![0];
        if (suffix === prefix && suffix.length <= 64) break;
        this.pending = suffix.slice(prefix.length);
        continue;
      }
      const key = this.pending.slice(0, 2 + control[0].length);
      this.pending = this.pending.slice(key.length);
      if (key === PASTE_BEGIN) this.inPaste = true;
      else this.onKey(key);
    }
    if (this.pending === ESC) {
      this.timer = setTimeout(() => {
        this.pending = '';
        this.onKey(ESC);
      }, ESCAPE_TIMEOUT_MS);
      this.timer.unref();
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.pending = '';
    this.inPaste = false;
  }
}
