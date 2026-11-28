/**
 * Builds the OS command to open an OAuth approval URL in the default browser.
 * Only `https:` and `http:` URLs are permitted, and Windows uses `rundll32.exe`
 * with `url.dll,FileProtocolHandler` instead of `cmd /c start` so `&` query
 * parameters are preserved and shell metacharacter injection is impossible.
 */
export function browserOpenCommand(
  url: string,
  platform: string = process.platform
): [string, ...string[]] | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  const safeUrl = parsed.toString();
  if (platform === 'darwin') {
    return ['open', safeUrl];
  }
  if (platform === 'win32') {
    return ['rundll32.exe', 'url.dll,FileProtocolHandler', safeUrl];
  }
  return ['xdg-open', safeUrl];
}
