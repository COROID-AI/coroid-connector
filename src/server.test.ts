import { createServer, type RequestListener } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_API,
  apiOrigin,
  checkCoroidAt,
  chooseApi,
  reachFailure,
  readSavedApi,
  saveApi,
  savedApiFile,
} from './server.js';

/**
 * Which CoRoid a connector works for: CoRoid's cloud, or an organization's
 * own (a licensed installation, Plan 51), whose portal shows
 * `coroid-connector --api <its API_URL>`.
 *
 * Failure modes, written before the code:
 * S1 a machine started once with `--api` goes back to CoRoid's cloud at the
 *    next start, status, doctor or logout without it; or `COROID_API`, set by
 *    an organization for its machines, is ignored or loses to a saved address;
 *    or a saved address wins over `--api`.
 * S2 an address a person types without `https://` is refused or read as
 *    something else; plain http to another machine, another scheme, or junk is
 *    taken, so tokens travel unencrypted; or the refusal does not say which
 *    setting was wrong.
 * S3 a saved address that is missing, unreadable or not an address stops the
 *    connector or is used; the file is readable by others or is left half
 *    written.
 * S4 an address that is no CoRoid API (the portal's), an alias of one whose
 *    tokens and tools are made for its own address, or a CoRoid without local
 *    agents is signed in at anyway, and fails later without saying why.
 * S5 a request that gets no answer says "fetch failed": nothing a person can
 *    act on (an untrusted certificate authority, a proxy, a wrong name).
 */

const servers: Array<{ close(): void }> = [];
afterAll(() => {
  for (const server of servers) server.close();
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** An address where nothing listens: a port that was just free. */
async function closedAddress(): Promise<string> {
  const server = createNetServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const metadataOf = (issuer: string) => ({
  issuer,
  authorization_endpoint: `${issuer}/oauth/authorize`,
  token_endpoint: `${issuer}/oauth/token`,
  registration_endpoint: `${issuer}/oauth/register`,
});

describe('which CoRoid the connector works for', () => {
  it('S1: --api, then COROID_API, then the saved address, then CoRoid’s cloud', () => {
    const flag = 'https://api.coroid.acme.com';
    const environment = 'https://coroid.example.org';
    const saved = 'https://api.enterprise.coroid.ai';
    expect([
      chooseApi({ flag, environment, saved }),
      chooseApi({ environment, saved }),
      chooseApi({ saved }),
      chooseApi({ saved: null }),
      chooseApi({ environment: '  ', saved }),
    ]).toEqual([
      { api: flag, from: 'flag' },
      { api: environment, from: 'environment' },
      { api: saved, from: 'saved' },
      { api: DEFAULT_API, from: 'default' },
      { api: saved, from: 'saved' },
    ]);
  });

  it('S2: an address without a scheme is https (http to this machine); only https, or http to this machine, is an address', () => {
    expect([
      apiOrigin('api.coroid.acme.com'),
      apiOrigin(' https://api.coroid.acme.com/some/page?x=1 '),
      apiOrigin('localhost:3000'),
      apiOrigin('http://localhost:3000'),
      apiOrigin('http://127.0.0.1:3000/'),
    ]).toEqual([
      'https://api.coroid.acme.com',
      'https://api.coroid.acme.com',
      'http://localhost:3000',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ]);
    expect([
      apiOrigin('http://api.coroid.acme.com'),
      apiOrigin('ftp://api.coroid.acme.com'),
      apiOrigin('javascript:alert(1)'),
      apiOrigin('https://'),
      apiOrigin(''),
    ]).toEqual([null, null, null, null, null]);
  });

  it('S2: a refused address names the setting that holds it', () => {
    expect(chooseApi({ flag: 'http://coroid.acme.com', saved: null })).toEqual({
      refused: expect.stringMatching(/^--api must be /),
    });
    expect(
      chooseApi({
        environment: 'ftp://coroid.acme.com',
        saved: 'https://api.coroid.ai',
      })
    ).toEqual({ refused: expect.stringMatching(/^COROID_API must be /) });
  });

  describe('S3: the saved address', () => {
    let directory: string;
    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'coroid-connector-server-'));
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    it('is none when there is no file, or one the connector did not write', () => {
      const file = savedApiFile(directory);
      expect(readSavedApi(file)).toBeNull();
      for (const content of [
        'not json',
        '[]',
        '{"api": 7}',
        '{"api": "http://coroid.acme.com"}',
      ]) {
        writeFileSync(file, content);
        expect(readSavedApi(file)).toBeNull();
      }
    });

    it('is written for its owner only, in a directory of its own, and replaced', () => {
      const file = savedApiFile(join(directory, 'state'));
      saveApi(file, 'https://api.coroid.acme.com');
      saveApi(file, 'https://api.coroid.ai');
      expect([
        readSavedApi(file),
        JSON.parse(readFileSync(file, 'utf8')),
      ]).toEqual(['https://api.coroid.ai', { api: 'https://api.coroid.ai' }]);
      // Windows keeps no POSIX modes: its user profile is the owner's own.
      if (process.platform !== 'win32')
        expect([
          statSync(file).mode & 0o777,
          statSync(join(directory, 'state')).mode & 0o777,
        ]).toEqual([0o600, 0o700]);
    });
  });
});

describe('S4: the connector asks an address whether it is a CoRoid that takes it', () => {
  it('answers yes for a CoRoid that names this address', async () => {
    let api = '';
    api = await serve((_, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(metadataOf(api)));
    });
    expect(await checkCoroidAt(api)).toEqual({
      ok: true,
      latencyMs: expect.any(Number),
    });
  });

  it('refuses a page that is no CoRoid API: not found, a redirect, or no metadata of its own', async () => {
    const answers: Array<[number, Record<string, string>, string]> = [
      [404, { 'Content-Type': 'text/html' }, '<html>Not found</html>'],
      [307, { Location: '/login' }, ''],
      [200, { 'Content-Type': 'application/json' }, '{"name":"portal"}'],
    ];
    for (const [status, headers, body] of answers) {
      const api = await serve((_, response) => {
        response.writeHead(status, headers);
        response.end(body);
      });
      const check = await checkCoroidAt(api);
      expect(check).toEqual({
        ok: false,
        latencyMs: expect.any(Number),
        reason: `No CoRoid API answers at ${api} (HTTP ${status}). Use the address CoRoid shows under Settings → Connections → Your machines.`,
      });
    }
  });

  it('refuses an alias: tokens and tools are made for the address CoRoid names', async () => {
    const api = await serve((_, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(metadataOf('https://api.coroid.acme.com')));
    });
    expect(await checkCoroidAt(api)).toEqual({
      ok: false,
      latencyMs: expect.any(Number),
      reason: `CoRoid at ${api} names its address https://api.coroid.acme.com. Start the connector with --api https://api.coroid.acme.com.`,
    });
  });

  it('refuses a CoRoid that has local agents off, and says who turns them on', async () => {
    const api = await serve((_, response) => {
      response.writeHead(503, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: 'temporarily_unavailable',
          error_description: 'CoRoid MCP is not enabled',
        })
      );
    });
    expect(await checkCoroidAt(api)).toEqual({
      ok: false,
      latencyMs: expect.any(Number),
      reason: `CoRoid at ${api} does not offer local agents yet. Its administrator turns them on.`,
    });
  });

  it('says why an address does not answer', async () => {
    const api = await closedAddress();
    expect(await checkCoroidAt(api)).toEqual({
      ok: false,
      latencyMs: null,
      reason: `Nothing answers at ${new URL(api).host}.`,
    });
  });
});

describe('S5: a request that got no answer, in words a person can act on', () => {
  const api = 'https://api.coroid.acme.com';
  const failed = (code: string) =>
    new TypeError('fetch failed', {
      cause: Object.assign(new Error(code), { code }),
    });

  it('names the certificate, the name, the network or the proxy', () => {
    const untrusted =
      'This machine does not trust the certificate of api.coroid.acme.com. If your organization issues its own, start the connector with NODE_EXTRA_CA_CERTS set to its certificate authority’s file.';
    expect(
      [
        'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        'SELF_SIGNED_CERT_IN_CHAIN',
        'DEPTH_ZERO_SELF_SIGNED_CERT',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      ].map(code => reachFailure(failed(code), api))
    ).toEqual([untrusted, untrusted, untrusted, untrusted]);
    expect([
      reachFailure(failed('ERR_TLS_CERT_ALTNAME_INVALID'), api),
      reachFailure(failed('CERT_HAS_EXPIRED'), api),
      reachFailure(failed('ENOTFOUND'), api),
      reachFailure(failed('ECONNREFUSED'), api),
      reachFailure(failed('UND_ERR_CONNECT_TIMEOUT'), api),
      reachFailure(new DOMException('timed out', 'TimeoutError'), api),
    ]).toEqual([
      'The certificate of api.coroid.acme.com is for another name. Use the address CoRoid shows under Settings → Connections → Your machines.',
      'The certificate of api.coroid.acme.com has expired. Its administrator renews it.',
      'api.coroid.acme.com is not found. Check the address, or connect to your organization’s network.',
      'Nothing answers at api.coroid.acme.com.',
      'api.coroid.acme.com did not answer in time. If your network needs a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1.',
      'api.coroid.acme.com did not answer in time. If your network needs a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1.',
    ]);
  });

  it('leaves any other failure to its own message', () => {
    expect([
      reachFailure(failed('ECONNRESET'), api),
      reachFailure(new Error('CoRoid refused the request (http_400)'), api),
      reachFailure('a string', api),
    ]).toEqual([null, null, null]);
  });
});
