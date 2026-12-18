import { EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

// Which proxy, if any, the router's own outbound connections go through.
//
// Where a network refuses a direct connection to the upstream (a region block, a corporate
// gateway), the router has to leave through the same proxy the rest of the machine uses. The
// address is never fixed here: the saved `upstreamProxy`, else, only when the process opts in with
// CLAUDERIPPLE_PROXY_FROM_ENV=1, its standard proxy variables; with neither the connection is direct.
// The variables are not read by default: a proxy program that is later closed would then take every
// upstream connection down with it, with the network itself perfectly fine.

/** What Node's `proxyEnv` agent option reads. */
export type UpstreamProxyEnv = { HTTP_PROXY?: string; HTTPS_PROXY?: string; NO_PROXY?: string };

/** Hosts that are this machine itself: a proxy never carries them, whatever NO_PROXY says. */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:"]);

/** Read a variable under either spelling; the lower-case one wins, as it does in Node and curl. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name.toLowerCase()] ?? env[name.toUpperCase()];
  return value && value.trim() ? value.trim() : undefined;
}

/** A proxy URL Node's agent can use, or a reason it cannot. */
export function parseProxyUrl(value: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { ok: false, reason: "is not a URL (expected scheme://host:port)" };
  }
  if (!SUPPORTED_PROTOCOLS.has(url.protocol)) return { ok: false, reason: `uses ${url.protocol.replace(/:$/, "")}://, which is not supported (use an http:// or https:// proxy)` };
  if (!url.hostname) return { ok: false, reason: "has no host" };
  return { ok: true, url };
}

/**
 * The proxy URL as Node's agent needs it: lower-case scheme and host, no surrounding space, no path.
 * Node takes the value only when it begins with "http://" or "https://" as written, and otherwise
 * ignores it without a word: a saved "HTTP://proxy:3128" sent every connection direct.
 */
export function proxyHref(url: URL): string {
  const auth = url.username || url.password ? `${url.username}${url.password ? `:${url.password}` : ""}@` : "";
  return `${url.protocol}//${auth}${url.host}`;
}

/**
 * `text` with the user:password part of every URL in it removed. Node names the proxy by its full
 * URL in a tunnel failure ("Failed to establish tunnel to api.anthropic.com:443 via
 * http://user:secret@proxy:3128: HTTP/1.1 407 ..."), and the CLI quotes a foreign HTTPS_PROXY as
 * it found it: neither may reach a log, a client's error body or the dashboard with its password.
 */
export function redactUrlCredentials(text: string): string {
  // Greedy up to the last "@" before the path: a password typed with a bare "@" goes as a whole.
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, "$1");
}

/** Any 127.x.x.x, localhost or ::1: this machine itself. NO_PROXY cannot say "all of 127/8", so callers check this. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_HOSTS.includes(host) || host.startsWith("127.");
}

/** True when the proxy is this router (or one of its sibling listeners): sending upstream there would loop. */
function pointsAtSelf(url: URL, selfPorts: readonly number[]): boolean {
  if (!isLoopbackHost(url.hostname)) return false;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return selfPorts.includes(port);
}

/**
 * The proxy settings for the router's outbound agents, or undefined for a direct connection.
 *
 * `configured` is the saved `upstreamProxy`. `selfPorts` are the router's own listening ports: the
 * CLI's settings.json points HTTPS_PROXY at the router, and a router started from such a shell must
 * not send its upstream traffic back to itself.
 */
export function upstreamProxyEnv(configured: string | undefined, env: NodeJS.ProcessEnv, selfPorts: readonly number[]): UpstreamProxyEnv | undefined {
  const usable = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    const parsed = parseProxyUrl(value);
    return parsed.ok && !pointsAtSelf(parsed.url, selfPorts) ? proxyHref(parsed.url) : undefined;
  };
  const fromEnv = ["1", "true"].includes(envValue(env, "CLAUDERIPPLE_PROXY_FROM_ENV")?.toLowerCase() ?? "");
  const https = usable(configured) ?? (fromEnv ? usable(envValue(env, "HTTPS_PROXY")) ?? usable(envValue(env, "ALL_PROXY")) : undefined);
  const http = usable(configured) ?? (fromEnv ? usable(envValue(env, "HTTP_PROXY")) ?? usable(envValue(env, "ALL_PROXY")) : undefined);
  if (!https && !http) return undefined;
  const bypass = [...(envValue(env, "NO_PROXY")?.split(",").map((part) => part.trim()).filter(Boolean) ?? []), ...LOOPBACK_HOSTS];
  return {
    ...(http ? { HTTP_PROXY: http } : {}),
    ...(https ? { HTTPS_PROXY: https } : {}),
    NO_PROXY: [...new Set(bypass)].join(","),
  };
}

/** A stable key for an agent cache: the same settings give the same agent. */
export function proxyKey(proxy: UpstreamProxyEnv | undefined): string {
  return proxy ? `${proxy.HTTP_PROXY ?? ""}|${proxy.HTTPS_PROXY ?? ""}|${proxy.NO_PROXY ?? ""}` : "";
}

/** Sockets one outbound agent may hold open at once. */
const MAX_SOCKETS = 64;

/** Keep-alive agent options for the router's outbound connections. */
export function agentOptions(proxy: UpstreamProxyEnv | undefined): { keepAlive: true; maxSockets: number; proxyEnv?: UpstreamProxyEnv } {
  return { keepAlive: true, maxSockets: MAX_SOCKETS, ...(proxy ? { proxyEnv: proxy } : {}) };
}

/**
 * True when `e` is a failure to reach the proxy itself rather than the upstream behind it: the
 * socket error carries the port it dialled, and that is the proxy's. Such an error says nothing
 * about whether the upstream is stuck, so it must not count toward the router's health verdict.
 */
export function isProxyConnectError(e: unknown, proxy: UpstreamProxyEnv | undefined): boolean {
  if (!proxy) return false;
  const { port } = e as { port?: unknown };
  if (typeof port !== "number") return false;
  return [proxy.HTTPS_PROXY, proxy.HTTP_PROXY].some((value) => {
    const parsed = value ? parseProxyUrl(value) : undefined;
    return parsed?.ok === true && port === Number(parsed.url.port || (parsed.url.protocol === "https:" ? 443 : 80));
  });
}

const dispatchers = new Map<string, EnvHttpProxyAgent>();

/**
 * `fetch` for the calls that are not made on one of the router's agents (a provider's connection
 * test, a model list): through the same proxy as the traffic they test, so a green test means the
 * real path works. Plain global `fetch` when there is no proxy.
 */
export function fetchVia(proxy: UpstreamProxyEnv | undefined, url: string, init: RequestInit): Promise<Response> {
  if (!proxy || isLoopbackHost(new URL(url).hostname)) return fetch(url, init);
  const key = proxyKey(proxy);
  let dispatcher = dispatchers.get(key);
  if (!dispatcher) {
    dispatcher = new EnvHttpProxyAgent({
      ...(proxy.HTTP_PROXY ? { httpProxy: proxy.HTTP_PROXY } : {}),
      ...(proxy.HTTPS_PROXY ? { httpsProxy: proxy.HTTPS_PROXY } : {}),
      ...(proxy.NO_PROXY ? { noProxy: proxy.NO_PROXY } : {}),
    });
    dispatchers.set(key, dispatcher);
  }
  return (undiciFetch(url, { ...init, dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>).catch((e: unknown) => {
    throw withoutUrlCredentials(e);
  });
}

/** The error with the credentials taken out of its message and its cause's: callers quote both. */
function withoutUrlCredentials(e: unknown): unknown {
  for (let error = e, depth = 0; error instanceof Error && depth < 4; error = error.cause, depth++) {
    const clean = redactUrlCredentials(error.message);
    if (clean !== error.message) {
      try { error.message = clean; } catch { /* a read-only message (DOMException) carries no URL */ }
    }
  }
  return e;
}

/**
 * Why this Node cannot carry an `upstreamProxy`, or null. The agent option that sends a connection
 * through the proxy (`proxyEnv`) exists from Node 24.5; an older Node ignores it without a word, and
 * the router would go direct while its config says otherwise.
 */
export function proxyNodeProblem(version: string = process.versions.node): string | null {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 5) ? null : `needs Node 24.5 or newer to be used (this is ${version}); older versions ignore it and connect directly`;
}
