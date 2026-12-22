import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { VERSION, home, readJson } from './config.js';

type Entry = {
  client?: any;
  tokens?: any;
  redirectUrl?: string;
  /** When a plugin server last answered "login required"; saves asking dozens of them on every start. */
  needsLogin?: number;
};

const file = () => path.join(home(), 'mcp-auth.json');

function readAll(): Record<string, Entry> {
  try {
    return readJson(file()) ?? {};
  } catch {
    return {};
  }
}

/** Logins are keyed by server URL, so a token is only ever sent to the server that issued it. */
export const getAuth = (url: string): Entry => readAll()[url] ?? {};

export function setAuth(url: string, change: Partial<Entry> | undefined): void {
  const all = readAll();
  if (change) all[url] = { ...all[url], ...change };
  else delete all[url];
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file());
}

/** Without `login`, this only uses and refreshes a saved login and never opens a browser. */
export function authProvider(url: string, login?: { redirectUrl: string; state: string; open: (u: URL) => void }): OAuthClientProvider {
  const redirectUrl = login?.redirectUrl ?? getAuth(url).redirectUrl ?? 'http://localhost/callback';
  let verifier = '';
  return {
    redirectUrl,
    clientMetadata: {
      client_name: 'openw',
      software_id: 'openw',
      software_version: VERSION,
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    state: () => login?.state ?? '',
    clientInformation: () => getAuth(url).client,
    saveClientInformation: (client) => setAuth(url, { client }),
    tokens: () => getAuth(url).tokens,
    saveTokens: (tokens) => setAuth(url, { tokens, redirectUrl, needsLogin: undefined }),
    redirectToAuthorization: (u) => login?.open(u),
    saveCodeVerifier: (v) => {
      verifier = v;
    },
    codeVerifier: () => verifier,
    invalidateCredentials: (scope) => {
      if (scope === 'all' || scope === 'client') setAuth(url, { client: undefined });
      if (scope === 'all' || scope === 'tokens') setAuth(url, { tokens: undefined });
    },
  };
}

/** Reads the code out of the address the browser was sent back to. */
export function parseCallback(address: string, state: string): string {
  let q: URLSearchParams;
  try {
    q = new URL(address, 'http://localhost').searchParams;
  } catch {
    throw new Error('That is not a valid address.');
  }
  if (q.get('state') !== state) throw new Error('The reply does not belong to this login. Try again.');
  if (q.get('error')) throw new Error(`Login was refused: ${q.get('error_description') ?? q.get('error')}`);
  const code = q.get('code');
  if (!code) throw new Error('The reply has no login code.');
  return code;
}

export type Callback = { redirectUrl: string; state: string; code: Promise<string>; submit: (code: string) => void; close: () => void };

/** Waits on loopback for the browser to come back from the login page. */
export async function listenForCallback(port = 0): Promise<Callback> {
  const state = randomBytes(24).toString('base64url');
  let done!: (code: string) => void;
  let fail!: (e: Error) => void;
  const code = new Promise<string>((resolve, reject) => ((done = resolve), (fail = reject)));
  code.catch(() => {});
  const server = http.createServer((req, res) => {
    const reply = (status: number, text: string) => res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(text);
    const address = new URL(req.url ?? '/', 'http://localhost');
    // Other local pages can reach this port; only a reply with our state may end the login.
    if (address.pathname !== '/callback' || address.searchParams.get('state') !== state) return reply(404, 'Not found');
    try {
      done(parseCallback(address.href, state));
      reply(200, 'Logged in. You can close this tab and go back to openw.');
    } catch (e: any) {
      fail(e);
      reply(400, e.message);
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  const redirectUrl = `http://localhost:${(server.address() as any).port}/callback`;
  return { redirectUrl, state, code, submit: done, close: () => server.close() };
}

export function openBrowser(url: URL): void {
  // The address comes from the server, so never hand the system anything but a web page.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`Refusing to open ${url.protocol} address.`);
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url.href]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url.href]] : ['xdg-open', [url.href]];
  const child = spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // No browser here: the address is printed as well.
  child.unref();
}
