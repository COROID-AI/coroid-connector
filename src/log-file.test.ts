import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectorState } from './connector-state.js';
import { ConnectorUI } from './ui.js';

function session(logFile: string): ConnectorUI {
  const state = new ConnectorState({
    version: 'test',
    machineName: 'host',
    api: 'https://example.test',
    platform: 'test',
    credentialStore: 'test',
    maxConcurrency: 1,
    logLevel: 'basic',
  });
  return new ConnectorUI(
    state,
    { onCommand: () => undefined, onSigInt: () => undefined },
    { plain: true, json: false, logFile }
  );
}

// Reopening an existing session log must preserve history and enforce its documented access mode.
it('appends privately to an existing session log', () => {
  const directory = mkdtempSync(join(tmpdir(), 'connector-log-'));
  try {
    const logFile = join(directory, 'activity.log');
    writeFileSync(logFile, 'earlier entry\n');
    chmodSync(logFile, 0o644);
    const ui = session(logFile);
    ui.log('debug', 'new entry', true);
    expect(readFileSync(logFile, 'utf8')).toMatch(
      /^earlier entry\n.*new entry\n$/
    );
    if (process.platform !== 'win32')
      expect(statSync(logFile).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// A disabled on-disk log must be reported even when there is no TUI to show its history.
it('reports the first file error once to a headless operator', () => {
  const directory = mkdtempSync(join(tmpdir(), 'connector-log-'));
  const output = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const ui = session(directory);
    ui.log('debug', 'first', true);
    ui.log('debug', 'second', true);
    expect(output.mock.calls.map(([value]) => value)).toEqual([
      expect.stringContaining('Disabled log file'),
    ]);
  } finally {
    output.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});
