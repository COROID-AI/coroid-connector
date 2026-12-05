import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Which CoRoid a connector works for: CoRoid's cloud, or an organization's
 * own (a licensed installation, Plan 51). Its portal shows the command with
 * its address (`coroid-connector --api <API_URL>`), and its authorization
 * server names the same address: the one its tokens and a turn's tools are
 * made for.
 */

/** CoRoid's cloud: the address when nothing names another. */
export const DEFAULT_API = 'https://api.coroid.ai';

/** Where the address came from: `--api`, `COROID_API`, the address this machine kept, or none. */
export type ApiSource = 'flag' | 'environment' | 'saved' | 'default';

export type ChosenApi = { api: string; from: ApiSource } | { refused: string };

const WHERE_SHOWN =
  'Use the address CoRoid shows under Settings → Connections → Your machines.';

const isLocal = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1';

/**
 * A CoRoid API address: https, or http to this machine; its origin. Without
 * a scheme it is https, or http to this machine (a developer's own CoRoid).
 */
export function apiOrigin(given: string): string | null {
  const text = given.trim();
  if (!text) return null;
  const schemed = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const address = schemed ? text : `https://${text}`;
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (!schemed && isLocal(url.hostname)) url.protocol = 'http:';
  return url.protocol === 'https:' ||
    (url.protocol === 'http:' && isLocal(url.hostname))
    ? url.origin
    : null;
}

/** `--api`, else `COROID_API`, else the address this machine kept, else CoRoid's cloud. */
export function chooseApi(input: {
  flag?: string;
  environment?: string;
  saved: string | null;
}): ChosenApi {
  const refused = (setting: string) => ({
    refused: `${setting} must be your CoRoid’s https address, for example ${DEFAULT_API}`,
  });
  if (input.flag !== undefined) {
    const api = apiOrigin(input.flag);
    return api ? { api, from: 'flag' } : refused('--api');
  }
  if (input.environment?.trim()) {
    const api = apiOrigin(input.environment);
    return api ? { api, from: 'environment' } : refused('COROID_API');
  }
  return input.saved
    ? { api: input.saved, from: 'saved' }
    : { api: DEFAULT_API, from: 'default' };
}

/** The file in a state directory that keeps the address the connector was last started with. */
export const savedApiFile = (stateDir: string): string =>
  join(stateDir, 'server.json');

/** The address this machine kept, or null: none, or a file the connector did not write. */
export function readSavedApi(file: string): string | null {
  if (!existsSync(file)) return null;
  let content: unknown;
  try {
    content = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // Not a file the connector wrote: no address is kept.
    return null;
  }
  const api =
    typeof content === 'object' &&
    content !== null &&
    'api' in content &&
    typeof content.api === 'string'
      ? content.api
      : null;
  return api === null ? null : apiOrigin(api);
}

/** Keeps the address for the runs that name none: readable by its owner only, and never half written. */
export function saveApi(file: string, api: string): void {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(directory, '.server-'));
  try {
    const next = join(staging, 'server.json');
    writeFileSync(next, `${JSON.stringify({ api }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(next, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const UNTRUSTED_CERTIFICATE = new Set([
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
]);

/** The error code of a failed request: fetch puts the network's under `cause`. */
function codeOf(error: unknown): string | null {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && typeof current === 'object' && current !== null;
    depth++
  ) {
    if ('code' in current && typeof current.code === 'string')
      return current.code;
    current = 'cause' in current ? current.cause : null;
  }
  return null;
}

/** AbortSignal.timeout's DOMException, which is not an Error in every realm. */
const timedOut = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'name' in error &&
  error.name === 'TimeoutError';

/**
 * Why a request to `api` got no answer, in words a person can act on; null
 * for any other failure, which keeps its own message.
 */
export function reachFailure(error: unknown, api: string): string | null {
  const host = new URL(api).host;
  const code = codeOf(error);
  if (code !== null && UNTRUSTED_CERTIFICATE.has(code)) {
    return `This machine does not trust the certificate of ${host}. If your organization issues its own, start the connector with NODE_EXTRA_CA_CERTS set to its certificate authority’s file.`;
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return `The certificate of ${host} is for another name. ${WHERE_SHOWN}`;
  }
  if (code === 'CERT_HAS_EXPIRED') {
    return `The certificate of ${host} has expired. Its administrator renews it.`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `${host} is not found. Check the address, or connect to your organization’s network.`;
  }
  if (code === 'ECONNREFUSED') return `Nothing answers at ${host}.`;
  if (
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    timedOut(error)
  ) {
    return `${host} did not answer in time. If your network needs a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1.`;
  }
  return null;
}

/** A failed request in words: the reason for a network failure, else its own message. */
export const failureInWords = (error: unknown, api: string): string =>
  reachFailure(error, api) ??
  (error instanceof Error ? error.message : String(error));

export type CoroidCheck =
  | { ok: true; latencyMs: number }
  | { ok: false; latencyMs: number | null; reason: string };

const CHECK_TIMEOUT_MS = 10_000;

async function recordOf(
  response: Response
): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // A page, not CoRoid's metadata: the caller says the address is no CoRoid API.
    return null;
  }
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body))
    : null;
}

/**
 * Whether `api` is a CoRoid that takes a connector, before a sign-in there:
 * its authorization server's metadata, which names the address its tokens
 * and a turn's tools are made for.
 */
export async function checkCoroidAt(api: string): Promise<CoroidCheck> {
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(`${api}/.well-known/oauth-authorization-server`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, latencyMs: null, reason: failureInWords(error, api) };
  }
  const latencyMs = Date.now() - started;
  const record = await recordOf(response);
  if (response.status === 503 && record?.error === 'temporarily_unavailable') {
    return {
      ok: false,
      latencyMs,
      reason: `CoRoid at ${api} does not offer local agents yet. Its administrator turns them on.`,
    };
  }
  const issuer =
    response.ok &&
    typeof record?.issuer === 'string' &&
    typeof record.registration_endpoint === 'string' &&
    URL.canParse(record.issuer)
      ? record.issuer
      : null;
  if (issuer === null) {
    return {
      ok: false,
      latencyMs,
      reason: `No CoRoid API answers at ${api} (HTTP ${response.status}). ${WHERE_SHOWN}`,
    };
  }
  if (new URL(issuer).origin !== api) {
    return {
      ok: false,
      latencyMs,
      reason: `CoRoid at ${api} names its address ${issuer}. Start the connector with --api ${issuer}.`,
    };
  }
  return { ok: true, latencyMs };
}
