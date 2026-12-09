#!/usr/bin/env node
// ClaudeRipple router entry point.
//   CLAUDERIPPLE_HOME   config + certs + logs directory (default ~/.clauderipple)
//   CLAUDERIPPLE_ECHO=1 also print log lines to stdout
//
// Exit codes: 0 clean, 2 bad config/certs, 75 upstream unreachable (supervisor should restart).

import fs from "node:fs";
import path from "node:path";
import { codexEnabled, followCodexCache, writeCodexCatalog } from "../../cli/src/codex.ts";
import { claudeDesktopPresent } from "../../cli/src/picker.ts";
import { ingressModels } from "./ingress/models.ts";
import { ConfigStore, awakeSettings, configPath, homeDir, terminateHosts, tetherSettings } from "./config.ts";
import { targetWarnings } from "./targets.ts";
import { ensureInstallationId } from "./installation-id.ts";
import { AwakeController, execRunner, type Activity } from "./awake.ts";
import { TetherController } from "./tether.ts";
import { AutoUpdater } from "./autoupdate.ts";
import { runCli, startCliDetached } from "./cli-control.ts";
import { powerPlatform } from "./power.ts";
import { defaultAgentDir, PinnedAgentSync } from "./agents.ts";
import { CertStore } from "./certs.ts";
import { Logger } from "./log.ts";
import { UpstreamHealth, EXIT_UPSTREAM_UNREACHABLE, checkConnectivity } from "./health.ts";
import { HoldGate } from "./hold.ts";
import { Proxy } from "./proxy.ts";
import { adoptNewClaudeModels, backfillContextWindows, measureUnsettledModels, startAdmin, type AdminDeps } from "./admin.ts";
import { loadModelCatalog } from "./catalog.ts";
import { openRequestLog } from "./requestlog.ts";
import { OpenAiIngress } from "./ingress/server.ts";
import { ObservedClaudeCodeAuth } from "./providers/anthropic-observed.ts";
import { VERSION } from "./version.ts";
import { allowLongSilences } from "./providers/retry.ts";
import { assetsFingerprint, readLocalAssets, spawnSsh, syncRemoteAssets } from "./remote-host.ts";
import { RemoteTunnels, proxyConnectHost } from "./remote-tunnel.ts";
import { syncContextWindows } from "./context-windows.ts";
import { reconcileIdleCompaction } from "./mod-settings.ts";
import { applyProcessPriority } from "./process-priority.ts";
import { DRAIN_FLUSH_MS, flushWithin } from "./append-writer.ts";
import { describeTurns, RestartWait } from "./restart-wait.ts";

// Startup timing. Claude Desktop routes *all* its traffic through us in picker mode, so every
// second before the socket is open is a second the app cannot reach anything (ERR_PROXY_-
// CONNECTION_FAILED, observed 2026-09-14 after a reboot: 26s between exec and listening).
// `timeOrigin` is process start, so `node` covers interpreter boot + module loading.
const T_MODULE = Date.now();
const T_EXEC = Math.round(performance.timeOrigin);
const since = (t: number): number => Date.now() - t;

const home = homeDir();
const logFile = process.env.CLAUDERIPPLE_NO_LOGFILE ? null : path.join(home, "logs", "router.log");

let log: Logger | null = null;
// Created after listen(); the config callback below runs before that and finds it null.
let tunnels: RemoteTunnels | null = null;
/** The last config read's validation errors: the status and readiness report them (G-D14). */
let configErrors: string[] = [];
let reconcileProxyConfig: ((config: ReturnType<ConfigStore["get"]>) => void) | undefined;
/**
 * Every path that writes or removes a generated worker file goes through this: the config callback
 * below, the dashboard's account endpoints (`AdminDeps.agentsChanged`), and the periodic check that
 * catches a terminal `login`/`logout` the router was never told about. It notifies the tunnels
 * itself, so a remote host never keeps workers after any of them.
 */
const agentSync = new PinnedAgentSync({
  config: () => store.get(),
  home,
  dir: defaultAgentDir(),
  log: { warn: (msg) => (log ?? console).warn(msg), info: (msg) => (log ?? console).info(msg) },
  notify: () => tunnels?.assetsChanged(),
});
const store = new ConfigStore(undefined, (c, errors) => {
  configErrors = [...errors];
  applyProcessPriority(c.processPriority, { log: line => (log ?? console).info(line) });
  reconcileProxyConfig?.(c);
  for (const e of errors) (log ?? console).warn(`config: ${e}`);
  for (const w of targetWarnings(c)) (log ?? console).warn(`config: ${w}`);
  log?.info(`config loaded: ${Object.keys(c.routes).length} routes, ${Object.keys(c.providers).length} providers, direct=${c.direct.map((d) => d.prefix).join(",") || "-"}`);
  // Keep the Codex app's model list in step with the models we serve (only while `codex on` is in effect).
  try {
    if (codexEnabled()) writeCodexCatalog(ingressModels(c));
  } catch (e) {
    log?.warn(`codex catalog: ${(e as Error).message}`);
  }
  // One place for the truth: the agent files a worker's model comes from are derived from this
  // config, so a model ticked here cannot disagree with the alias a marker resolves to. A session
  // idle when they change can miss the change; the second touch is for it (`RETOUCH_AFTER_MS`).
  // The stored accounts are part of the derivation (each gets a pinned worker per model), and the
  // regeneration notifies the tunnels, so a remote host gets the rewritten files too.
  agentSync.regenerate(c);
  try { syncContextWindows(c); }
  catch (e) { (log ?? console).warn(`compact windows: ${(e as Error).message}`); }
  // A hand edit of `remote.hosts` takes effect; the agent files were already offered to the tunnels.
  tunnels?.reconcile(c.remote?.hosts ?? []);
});
const cfg0 = store.get();
log = new Logger(logFile, cfg0.log.maxBytes, cfg0.log.keep, !!process.env.CLAUDERIPPLE_ECHO || !logFile);
applyProcessPriority(cfg0.processPriority, { log: line => log!.info(line) });
const T_CONFIG = Date.now();

const certs = new CertStore(home);
// Prices come from the AA cache before the log replays unflushed hours (openRequestLog), so those are priced too.
const requests = openRequestLog(home);
try {
  certs.register(cfg0.upstream, fs.readFileSync(path.join(home, "leaf.pem")), fs.readFileSync(path.join(home, "leaf.key")));
} catch (e) {
  log.error(`cannot load leaf.pem/leaf.key from ${home}: ${(e as Error).message}. Run the installer first.`);
  process.exit(2);
}
// Picker mode: mint leaves for the app's own hosts so the first CONNECT is not slowed down.
// Runs *after* listen(): minting generates an RSA key pair, and a client that has to wait a moment
// for its first CONNECT is far better off than one whose connection is refused outright. Lazy
// minting in the CONNECT path (proxy.ts) covers anything that arrives before this finishes.
function premintLeaves(): void {
  for (const h of terminateHosts(store.get())) {
    if (certs.has(h)) continue;
    try {
      certs.contextFor(h);
      log!.info(`picker: certificate ready for ${h}`);
    } catch (e) {
      log!.error(`picker: cannot mint certificate for ${h}: ${(e as Error).message}`);
    }
  }
}

// One gate for the proxy and the ingress: the tether controller holds new model calls at it while
// it switches the network back to Wi-Fi (hold.ts). Closed when the router drains or exits.
const hold = new HoldGate();
const powerRunner = execRunner();
const health = new UpstreamHealth(
  () => store.get().health.maxConsecutiveUpstreamFailures,
  (n, c) => {
    const why = !c ? "" : c.result === "online" ? ` while this machine is online (${c.detail}): this process is stuck` : ` and the connectivity check could not tell (${c.detail})`;
    log!.error(`${n} consecutive upstream connect failures${why}; exiting ${EXIT_UPSTREAM_UNREACHABLE} for the supervisor to restart`);
    hold.close();
    // The self-exit writes the rows still waiting for a login's email first (each waits at most 500 ms).
    setTimeout(() => {
      void Promise.all([proxy.rows.settled(), ingress.rows.settled()]).finally(() => process.exit(EXIT_UPSTREAM_UNREACHABLE));
    }, 100);
  },
  {
    // A fresh process (curl) asks first; a machine that is offline is not helped by a restart.
    connectivity: () => checkConnectivity(powerRunner, process.platform),
    onOffline: (n, c) => log!.warn(`${n} consecutive upstream connect failures, but this machine is offline too (${c.detail}); not restarting`),
  },
);

const observedClaudeCodeAuth = new ObservedClaudeCodeAuth(path.join(home, "claude-auth-observed.json"));
// Before any provider fetches: a reasoning model may stay silent past fetch's 300s default.
allowLongSilences();
const proxy = new Proxy({ config: () => store.get(), log, certs, health, home, requests, observedClaudeCodeAuth, hold });
reconcileProxyConfig = config => proxy.reconcileConfig(config);
const ingress = new OpenAiIngress({ config: () => store.get(), log, requests, home, observedClaudeCodeAuth, chatgpt: (name) => proxy.chatgptForCodex(name), claudeIdentity: (headers) => proxy.claudeIdentity.identifyWith(headers), claudeModels: () => proxy.claudeModels.peek(), hold });

// Lid-closed awake and hotspot failover (macOS and Windows; no-ops elsewhere, off until configured).
// They read Claude's activity from the two servers' counters. Started after listen(), below.
const activity = (): Activity => {
  const p = proxy.stats;
  const i = ingress.stats;
  const latest = (a?: number, b?: number): number | undefined => (a === undefined ? b : b === undefined ? a : Math.max(a, b));
  const lastStartedAt = latest(p.lastMessageStartedAt, i.lastMessageStartedAt);
  const lastEndedAt = latest(p.lastMessageEndedAt, i.lastMessageEndedAt);
  return {
    inFlight: p.messagesInFlight + i.messagesInFlight,
    ...(lastStartedAt !== undefined ? { lastStartedAt } : {}),
    ...(lastEndedAt !== undefined ? { lastEndedAt } : {}),
  };
};
const autoUpdater = new AutoUpdater({
  home, version: VERSION, enabled: () => store.get().autoUpdate !== false,
  activity, log, runCli, startCliDetached,
});
const awake = new AwakeController({
  platform: process.platform,
  run: powerRunner,
  settings: () => awakeSettings(store.get()),
  activity,
  journalFile: path.join(home, "awake.json"),
  log: { info: (m) => log!.info(m), warn: (m) => log!.warn(m) },
});
const tether = new TetherController({
  platform: process.platform,
  run: powerRunner,
  settings: () => tetherSettings(store.get()),
  activity,
  log: { info: (m) => log!.info(m), warn: (m) => log!.warn(m) },
  hold,
  stateFile: path.join(home, "tether.json"),
});

process.on("uncaughtException", (e) => log!.error(`uncaught ${(e as Error).stack ?? e}`));
process.on("unhandledRejection", (e) => log!.error(`unhandled ${(e as Error)?.stack ?? e}`));
const DRAIN_MS = 90_000; // new model calls are refused during drain, so this is the longest single call we wait for; `clauderipple restart` waits 120s
let draining = false;
/** How long a graceful restart waits for Antigravity agent turns before it drains anyway (restart-wait.ts). */
const AGY_RESTART_WAIT_MS = 30 * 60_000;
/**
 * Under systemd a stop waits only TimeoutStopSec (120 s) before its SIGKILL, so a signal there drains
 * at once as before; `clauderipple restart` waits for the agy turns itself before it asks systemd.
 */
const agyWaitOnSignal = !(process.platform === "linux" && !!process.env.INVOCATION_ID);
let shutdownRequested = false;
let restartWait: RestartWait | undefined;

/**
 * A shutdown request (a signal, `POST /api/shutdown`): when Antigravity agent turns are in progress it
 * waits for them first, up to AGY_RESTART_WAIT_MS, while the router serves as usual (restart-wait.ts),
 * then drains. `force` (the CLI's `--force`, or a second request during the wait) drains at once,
 * cutting them as every restart did before. Idempotent otherwise.
 */
function requestShutdown(reason: string, opts: { force?: boolean; signal?: boolean } = {}): void {
  if (draining) return;
  if (restartWait) {
    // A second request during the wait is the forced restart.
    restartWait.force(opts.force ? `${reason} (forced)` : `${reason} again`);
    return;
  }
  if (shutdownRequested) return;
  shutdownRequested = true;
  autoUpdater.stop();
  const turns = proxy.agyTurns();
  if (opts.force || !turns.length || (opts.signal && !agyWaitOnSignal)) {
    if (turns.length) log!.warn(`${reason}: draining now; ${turns.length} Antigravity agent turn(s) in progress will be cut after the drain: ${describeTurns(turns, Date.now())}`);
    beginDrain(reason);
    return;
  }
  const wait = new RestartWait({ turns: () => proxy.agyTurns(), capMs: AGY_RESTART_WAIT_MS, log: log! });
  restartWait = wait;
  void wait.run(reason).then(() => {
    restartWait = undefined;
    beginDrain(reason);
  });
}

/**
 * Re-derive the worker files after a stored account was added, removed, relabelled or reauthorized
 * from the dashboard: pinned workers are named and pinned from that store, so they follow it
 * without a router restart or a config save. Never throws (the next check retries), and the tunnels
 * are notified by the sync itself.
 */
const regenerateAgents = (): void => agentSync.regenerate();

/**
 * Stop accepting, let in-flight model calls finish, exit. Idempotent.
 *
 * Reachable two ways: a POSIX signal, and `POST /api/shutdown`. The second exists because Windows
 * has no SIGTERM — `process.kill(pid, "SIGTERM")` terminates the target outright there, which
 * would cut the drain — so a supervisor asks over the admin API instead and waits for the process
 * to go. The same path serves both platforms rather than only being exercised on one.
 */
function beginDrain(reason: string): void {
  if (draining) return;
  draining = true;
  shutdownRequested = true;
  autoUpdater.stop();
  log!.info(`${reason}: draining, proxy=${proxy.stats.messagesInFlight} ingress=${ingress.stats.messagesInFlight} model calls`);
  let lastReported = -1;
  // Each drain() closes the shared hold gate first (hold.ts): a call held for a network switch is
  // let go, refused with the retryable 503 like any new call, and waited for.
  // A failed cleanup (an ACP workspace Windows keeps locked) is logged, never a reason to stay up:
  // the listeners are already closed, so a process that does not exit serves nobody.
  void Promise.allSettled([
    proxy.drain(DRAIN_MS, () => {}),
    ingress.drain(DRAIN_MS, () => {}),
  ])
    .then(async (drains) => {
      for (const d of drains) if (d.status === "rejected") log!.error(`drain: ${(d.reason as Error)?.stack ?? d.reason}`);
      const left = proxy.stats.messagesInFlight + ingress.stats.messagesInFlight;
      if (left !== lastReported) log!.info(`drain complete, exiting (model calls still open: ${left})`);
      // Each drain has waited for its own rows; this is the last stage, for what was written since (this
      // line, the tunnels' and the updater's) and for the request history, in the files before the exit.
      // Bounded: a disk that stalls must not carry the restart past the 120 s its command waits.
      await flushWithin(DRAIN_FLUSH_MS, requests, log!);
      // The sleep bit is left as it is (awake.ts header): the successor reconciles it within one
      // tick, and the journal carries the working window across the restart.
      tether.stop();
      awake.stop();
      awake.beforeExit();
      setTimeout(() => process.exit(0), 200).unref();
    });
}

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => requestShutdown(sig, { signal: true }));
// Tunnels go with the process, not with the start of a drain: a remote session's in-flight model
// call travels through one, and the drain exists to let it finish. Every exit path ends here
// (drain, the health self-exit, a fatal startup error); a SIGKILL is covered by the pid record.
process.on("exit", () => tunnels?.stopAll());

const statsEvery = 5 * 60 * 1000;
setInterval(() => {
  const s = proxy.stats;
  const oi = ingress.stats;
  log!.info(`stats proxy=${s.started}/${s.completed}/${s.failed} inFlight=${s.inFlight} ingress=${oi.started}/${oi.completed}/${oi.failed} inFlight=${oi.inFlight} consecutiveUpstreamFailures=${health.consecutiveFailures}`);
}, statsEvery).unref();

// The config callback above rewrites the Codex catalog when *our* models change; this covers
// Codex's side (a new OpenAI model arriving in its cache).
followCodexCache(() => ingressModels(store.get()), undefined, undefined, (e) => log!.warn(`codex catalog: ${e.message}`));

proxy
  .listen()
  .then(async () => {
    const c = store.get();
    log!.info(
      `clauderipple router listening on ${c.listen.host}:${c.listen.port} upstream=${c.upstream} home=${home}` +
        ` (startup ${since(T_EXEC)}ms: node ${T_MODULE - T_EXEC}, config ${T_CONFIG - T_MODULE}, listen ${since(T_CONFIG)})`,
    );
    const ingressPort = await ingress.listen();
    log!.info(`clauderipple OpenAI ingress listening on 127.0.0.1:${ingressPort}`);
    // Reverse tunnels to remote (SSH) hosts, after listen() so their far end has something to reach.
    const assets = () => readLocalAssets({ home, agentDir: defaultAgentDir() });
    tunnels = new RemoteTunnels({
      log: log!,
      proxyTarget: () => ({ host: proxyConnectHost(store.get().listen.host), port: store.get().listen.port }),
      pidFile: path.join(home, "remote-tunnels.json"),
      sync: (host) => syncRemoteAssets(spawnSsh, host, assets()),
      fingerprint: () => {
        try {
          return assetsFingerprint(assets());
        } catch {
          return "";
        }
      },
    });
    tunnels.cleanupStale();
    tunnels.reconcile(c.remote?.hosts ?? []);
    // Quota only arrives on GPT response headers, so a quiet day left the status 11 hours stale
    // (2026-09-20). Ask once now, after listen(), and never wait for the answer.
    proxy.chatgptRefreshAll();
    // The model catalogue is where a GPT model's real window comes from (6.1 Sol runs 500000 × 95%
    // = 475000), and until now only an open dashboard asked for it. Read it now and every two hours;
    // the adapter's own hour-long cache makes the interval the refresh, not a poll (§4, 2026-10-23).
    const catalogEvery = 2 * 60 * 60_000;
    proxy.chatgptRefreshCatalog();
    setInterval(() => proxy.chatgptRefreshCatalog(), catalogEvery).unref();
    // Also notices hand edits to global/model settings and catalogue/agent changes, without a restart.
    const syncCompact = () => {
      if (draining) return;
      try { syncContextWindows(store.get()); }
      catch (e) { log!.warn(`compact windows: ${(e as Error).message}`); }
    };
    syncCompact();
    // `idleCompaction` in Claude Code's settings.json is derived from the stored mod settings
    // (the toggle alone). Saves keep it right; this fixes it after a hand edit of
    // either file or a store that changed while the router was down.
    try { reconcileIdleCompaction(); }
    catch (e) { log!.warn(`idleCompaction: ${(e as Error).message}`); }
    // The terminal CLI signs accounts in and out without telling a running router; the signature
    // costs three small file reads and moves only when a worker file would change, so this is the
    // cheapest place to notice. Same cadence as the compact-window sync above.
    const watchAccounts = () => {
      if (draining || !agentSync.changed()) return;
      log!.info("agent files: the stored accounts changed; regenerating the pinned workers");
      agentSync.regenerate();
    };
    setInterval(() => { syncCompact(); watchAccounts(); }, 15_000).unref();
    // Captured once, at start: this process's installation id and pid are what it reports and what
    // a control request is checked against, whatever the files say later (B01/D6).
    const instance = {
      installId: (() => {
        try {
          return ensureInstallationId(homeDir());
        } catch {
          return null;
        }
      })(),
      pid: process.pid,
    };
    const adminDeps: AdminDeps = {
      autoUpdater,
      instance,
      agentsChanged: regenerateAgents,
      config: () => store.get(),
      configErrors: () => configErrors,
      configFile: configPath(),
      log: log!,
      stats: () => proxy.stats,
      health: () => health.consecutiveFailures,
      providerHealth: () => proxy.providerHealth.snapshot(),
      modelHealth: () => proxy.modelHealth.snapshot(),
      version: VERSION,
      requests,
      compactPick: (session, model) => model === null ? proxy.compactPicks.clear(session) : proxy.compactPicks.set(session, model),
      agentProgress: (session) => proxy.agentProgress.get(session),
      workerBridge: proxy.workerBridge,
      chatgpt: () => ({
        quota: proxy.chatgptRateLimits,
        auth: proxy.chatgptAuthStatus(),
        refresh: (name) => proxy.chatgptFetchRateLimits(name),
        models: (name) => proxy.chatgptFetchModels(name),
        accounts: () => proxy.chatgptAccounts(),
        clearCooldown: (id) => proxy.chatgptClearCooldown(id),
        usageCapChanged: (id) => proxy.chatgptUsageCapChanged(id),
      }),
      google: () => ({
        accounts: () => proxy.googleAccounts(),
        models: (name: string) => proxy.googleFetchModels(name),
        usage: (name: string) => proxy.googleUsage(name),
        quotaScope: (name: string, model: string) => proxy.googleQuotaScope(name, model),
        clearCooldown: (id: string) => proxy.googleClearCooldown(id),
        recheckVerification: (id: string) => proxy.googleRecheckVerification(id),
      }),
      credentials: () => proxy.credentialHealth(),
      clearCredentialCooldown: (provider, id) => proxy.clearCredentialCooldown(provider, id),
      claudeClearCooldown: (id) => proxy.claudeClearCooldown(id),
      picker: () => ({ enabled: !!store.get().picker?.enabled, hosts: terminateHosts(store.get()).slice(1), last: proxy.lastPickerInjection, desktopPresent: claudeDesktopPresent() }),
      observedClaudeCodeAuth,
      claudeUsage: () => proxy.claudeUsage.snapshot(),
      claudeModels: () => proxy.claudeModels.list(),
      claudeIdentity: () => proxy.claudeIdentity.identify(),
      // The usage cache names the login a reading came from only as a hash; the identity cache maps it back.
      claudeReadingIdentity: (reading) => {
        const key = proxy.claudeUsage.readWithOf(reading);
        return key === undefined ? undefined : proxy.claudeIdentity.cachedFor(key);
      },
      opencodeUsage: (name, credentialId) => proxy.opencodeLimits(name, credentialId),
      minimaxUsage: (name, credentialId) => proxy.minimaxLimits(name, credentialId),
      commandCodeUsage: (name: string) => proxy.commandCodeLimits(name),
      grokUsage: (name: string) => proxy.grokLimits(name),
      agyUsage: (name: string) => proxy.agyLimits(name),
      image: (req, signal, meta) => proxy.generateImage(req, signal, meta),
      modelCatalog: () => loadModelCatalog(),
      shutdown: (force) => requestShutdown("shutdown requested", { force: force === true }),
      restartState: () => ({ agyTurns: proxy.agyTurns().length, waiting: restartWait?.state() ?? null }),
      remote: {
        status: () => tunnels!.status(),
        reload: () => {
          tunnels!.reconcile(store.get().remote?.hosts ?? []);
          return tunnels!.status();
        },
      },
      power: {
        status: () => ({ platform: powerPlatform(process.platform), awake: awake.status(), tether: tether.status() }),
        pin: (on) => tether.setPin(on),
        poke: async () => {
          tether.kick();
          await awake.refresh();
        },
      },
    };
    const admin = await startAdmin(adminDeps);
    log!.info(`clauderipple admin GUI on http://127.0.0.1:${admin.port}/`);
    // The first awake tick is the reconcile: a bit a previous process set is kept or cleared now.
    void awake.start().catch((e: Error) => log!.warn(`awake: ${e.message}`));
    tether.start();
    if (!shutdownRequested) autoUpdater.start();
    setImmediate(premintLeaves);
    // A minute in, once start-up traffic has settled: first the catalogue's context windows are
    // written into models already saved without one (a one-shot pass), then a few one-token requests
    // per model whose effort nobody has measured yet, so effort works without the owner re-saving the
    // provider. The backfill runs first so its write lands before the measured jobs re-read the config.
    setTimeout(() => {
      void backfillContextWindows(adminDeps)
        .catch((e: Error) => log!.warn(`context windows: ${e.message}`))
        .finally(() => measureUnsettledModels(adminDeps));
    }, 60_000).unref();
    // Claude releases reach the declared models without a ClaudeRipple release: checked a minute in,
    // then every six hours. A missed pass also runs when the catalogue first gets a list.
    let adoptionMissed = false;
    const adopt = () => void adoptNewClaudeModels(adminDeps)
      .then((declared) => { adoptionMissed = declared === null; })
      .catch((e: Error) => log!.warn(`claude models: ${e.message}`));
    // A pass that found no list runs again as soon as the first list arrives, not six hours later.
    proxy.claudeModels.onFirstList(() => { if (adoptionMissed) adopt(); });
    setTimeout(adopt, 60_000).unref();
    setInterval(adopt, 6 * 60 * 60_000).unref();
  })
  .catch((e) => {
    log!.error(`listen failed: ${(e as Error).message}`);
    process.exit(2);
  });
