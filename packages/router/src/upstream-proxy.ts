// Which proxy, if any, the router's own outbound connections go through.
//
// Where a network refuses a direct connection to the upstream (a region block, a corporate
// gateway), the router has to leave through the same proxy the rest of the machine uses. The
// address is never fixed here: the saved `upstreamProxy` wins, then the standard proxy variables
// of the process, and with neither the connection is direct.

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
    url = new URL(value);
  } catch {
    return { ok: false, reason: "is not a URL (expected scheme://host:port)" };
  }
  if (!SUPPORTED_PROTOCOLS.has(url.protocol)) return { ok: false, reason: `uses ${url.protocol.replace(/:$/, "")}://, which is not supported (use an http:// or https:// proxy)` };
  if (!url.hostname) return { ok: false, reason: "has no host" };
  return { ok: true, url };
}

function isLoopbackHost(hostname: string): boolean {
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
    return parsed.ok && !pointsAtSelf(parsed.url, selfPorts) ? value : undefined;
  };
  const https = usable(configured) ?? usable(envValue(env, "HTTPS_PROXY")) ?? usable(envValue(env, "ALL_PROXY"));
  const http = usable(configured) ?? usable(envValue(env, "HTTP_PROXY")) ?? usable(envValue(env, "ALL_PROXY"));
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
