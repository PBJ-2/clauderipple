// Anthropic native provider used by the OpenAI ingress.
// `claude-code` auth borrows Claude Code's credential read-only. It never refreshes, writes, or
// logs a token because refresh-token rotation would invalidate Claude Code's own credential.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AnthropicProvider } from "../config.ts";
import { type ObservedClaudeCodeAuth, type ObservedClaudeCodeAuthSnapshot } from "./anthropic-observed.ts";
import { readClaudeAuthFile, saveClaudeOAuthFile } from "./anthropic-token-file.ts";
import { claudeCliUserAgent, claudeCliVersion, type ClaudeCliVersionSources } from "./claude-cli-version.ts";
import { CLAUDE_OAUTH, refreshClaudeOAuth, type FetchLike } from "./claude-oauth.ts";

export const CLAUDE_CODE_OAUTH_BETA = "claude-code-20250219,oauth-2025-04-20";
export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
const KEYCHAIN_SERVICE = "Claude Code-credentials";
const CACHE_MS = 60_000;

export type ClaudeCodeCredentials = { accessToken: string; expiresAt: number };
export type CredentialReader = () => string | null;
export type ClaudeCodeCredentialReaders = {
  keychain: CredentialReader;
  credentialsFile: CredentialReader;
  /**
   * When present the Keychain is read through this instead, off the loop, and `keychain` is not
   * called. The real readers are always read this way; this is the test seam for it.
   */
  keychainAsync?: () => Promise<string | null>;
};
/** Source labels are deliberately metadata only: no token value reaches an admin response. */
export type ClaudeCodeAuthSource = "observed" | "env" | "keychain" | "credentials-file" | "token-file";
export type ClaudeCodeAuth =
  | { source: "observed"; observed: ObservedClaudeCodeAuthSnapshot }
  | { source: "env" | "token-file" | "stored"; credentials: ClaudeCodeCredentials };
export type ClaudeCodeAuthOptions = {
  observed?: ObservedClaudeCodeAuth;
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Test seam for Claude Code's OS-owned credential sources. */
  credentialReaders?: ClaudeCodeCredentialReaders;
  /** Test seam for the OAuth refresh. */
  fetch?: FetchLike;
  log?: (line: string) => void;
};

function claudeConfigDir(): string {
  return path.join(os.homedir(), ".claude");
}

/**
 * Claude Code's login from the macOS Keychain. `security` can take seconds when the Keychain prompts
 * or is locked, so it is never run synchronously: that held every relayed stream for as long.
 */
export function readClaudeCodeKeychainAsync(): Promise<string | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFile("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], { encoding: "utf8", timeout: 5_000 }, (error, stdout) => {
        resolve(error ? null : String(stdout).trim());
      });
    } catch {
      resolve(null);
    }
  });
}

export function readClaudeCodeCredentialsFile(): string | null {
  try {
    return fs.readFileSync(path.join(claudeConfigDir(), ".credentials.json"), "utf8").trim();
  } catch {
    return null;
  }
}

export function parseClaudeCodeCredentials(raw: string | null): ClaudeCodeCredentials | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
    const oauth = parsed.claudeAiOauth;
    if (typeof oauth?.accessToken !== "string" || oauth.accessToken.length === 0 || typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt)) return null;
    return { accessToken: oauth.accessToken, expiresAt: oauth.expiresAt };
  } catch {
    return null;
  }
}

export class ClaudeCodeCredentialStore {
  private cached: ClaudeCodeCredentials | null = null;
  private checkedAt: number | undefined;
  private source: "keychain" | "credentials-file" | null = null;
  private readonly read: CredentialReader;
  /** Set only for the real OS sources: they are read asynchronously, never on the caller's turn. */
  private readonly readAsync: (() => Promise<string | null>) | undefined;
  private readonly now: () => number;
  /** The one read in flight, shared by every caller that finds the cache stale meanwhile. */
  private loading: Promise<void> | null = null;
  /** Bumped by `invalidate`, so a read that started before it cannot put its result back. */
  private generation = 0;

  constructor(read: CredentialReader | ClaudeCodeCredentialReaders | undefined = undefined, now: () => number = Date.now) {
    this.now = now;
    const keychainAsync = read === undefined ? readClaudeCodeKeychainAsync : typeof read === "object" ? read.keychainAsync : undefined;
    if (keychainAsync) {
      // The real sources (or a test's stand-in for the Keychain): Claude Code's Keychain item (macOS)
      // and its credential file, read off the loop.
      const fileReader = typeof read === "object" ? read.credentialsFile : undefined;
      this.readAsync = async () => {
        const keychain = await keychainAsync();
        if (parseClaudeCodeCredentials(keychain)) {
          this.source = "keychain";
          return keychain;
        }
        const file = fileReader
          ? fileReader()
          : await fs.promises.readFile(path.join(claudeConfigDir(), ".credentials.json"), "utf8").then((text) => text.trim(), () => null);
        this.source = parseClaudeCodeCredentials(file) ? "credentials-file" : null;
        return file;
      };
      this.read = () => null;
      return;
    }
    if (read === undefined) throw new Error("unreachable: the default readers are asynchronous");
    this.read = typeof read === "function" ? read : () => {
      const keychain = read.keychain();
      if (parseClaudeCodeCredentials(keychain)) {
        this.source = "keychain";
        return keychain;
      }
      const file = read.credentialsFile();
      this.source = parseClaudeCodeCredentials(file) ? "credentials-file" : null;
      return file;
    };
  }

  /**
   * Valid credential or a client-safe error. This deliberately never refreshes it.
   *
   * With the real OS sources the read happens in the background: a stale or empty cache answers with
   * what it holds (expiry is still judged against the clock) while one shared read renews it, and
   * `ready()` is what an async caller awaits before the very first answer.
   */
  get(): ClaudeCodeCredentials | Error {
    const now = this.now();
    // A missing login is a cached result too: OS credential reads spawn a process.
    if (this.due(now)) {
      if (this.readAsync) {
        void this.load();
      } else {
        this.cached = parseClaudeCodeCredentials(this.read());
        this.checkedAt = now;
      }
    }
    if (!this.cached) return new Error("Claude Code login unavailable — open Claude Code and sign in");
    if (now >= this.cached.expiresAt) return new Error("Claude Code login expired — open Claude Code once to refresh");
    return this.cached;
  }

  /**
   * Resolves once the OS sources have been read as recently as `get` would insist on: the first read,
   * or the reread a stale cache is due (shared with one already in flight). A caller that can wait does
   * not mistake "not read yet" for "not signed in", nor answer with a login Claude Code has since
   * refreshed (the old token is what a false 401 is made of). Immediate while the cache is fresh, and
   * always for injected readers (they are read in `get`).
   */
  ready(): Promise<void> {
    if (!this.readAsync) return Promise.resolve();
    return this.due(this.now()) ? this.load() : Promise.resolve();
  }

  /**
   * A read is due when none was made yet, when the last one is a cache period old, or when the token it
   * returned has expired since it was read (Claude Code refreshes the Keychain item before that, so the
   * reread finds the new token instead of answering "no credential" for up to a minute). A reread that
   * still finds an expired token was made after the expiry, so it is not repeated before the next period.
   * Only the real OS sources (read off the loop, awaited by `ready()`) do this; injected readers keep
   * the plain TTL, where "expiry does not bypass the source TTL" is the contract their tests hold.
   */
  private due(now: number): boolean {
    if (this.checkedAt === undefined || now < this.checkedAt || now - this.checkedAt >= CACHE_MS) return true;
    return this.readAsync !== undefined && this.cached !== null && now >= this.cached.expiresAt && this.checkedAt < this.cached.expiresAt;
  }

  private load(): Promise<void> {
    if (this.loading) return this.loading;
    const generation = this.generation;
    const task: Promise<void> = this.readAsync!()
      .catch(() => null)
      .then((raw) => {
        if (generation !== this.generation) return;
        this.cached = parseClaudeCodeCredentials(raw);
        this.checkedAt = this.now();
      })
      .finally(() => {
        if (this.loading === task) this.loading = null;
      });
    this.loading = task;
    return task;
  }

  /** Source metadata shares the credential TTL, expiry checks and explicit invalidation. */
  describeSource(): "keychain" | "credentials-file" | null {
    return this.get() instanceof Error ? null : this.source;
  }

  /** Recheck after an explicit login change without retaining the previous credential. */
  invalidate(): void {
    this.cached = null;
    this.source = null;
    this.checkedAt = undefined;
    this.generation++;
    this.loading = null;
  }
}

/**
 * Selects a Claude Code subscription credential without refreshing or mutating Claude Code's login.
 * A process-local observed header snapshot wins; all non-observed token sources use the normal OAuth wire shape.
 */
export class ClaudeCodeAuthStore {
  private readonly credentials: ClaudeCodeCredentialStore;
  private readonly observed: ObservedClaudeCodeAuth | undefined;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly log: (line: string) => void;
  private refreshing: Promise<void> | null = null;

  constructor(credentials: ClaudeCodeCredentialStore | undefined = undefined, options: ClaudeCodeAuthOptions = {}) {
    this.credentials = credentials ?? new ClaudeCodeCredentialStore(options.credentialReaders, options.now);
    this.observed = options.observed;
    this.home = options.home ?? (process.env.CLAUDERIPPLE_HOME?.trim() || path.join(os.homedir(), ".clauderipple"));
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch;
    this.log = options.log ?? (() => {});
  }

  /** Resolves once Claude Code's own login has been read at least once (see ClaudeCodeCredentialStore.ready). */
  ready(): Promise<void> {
    return this.credentials.ready();
  }

  /**
   * True when Claude Code's own stored login (Keychain or credential file) is what answers for it: no
   * observed login or environment token comes first. Only then does a turn have to wait for that
   * store to be read.
   */
  usesStoredLogin(): boolean {
    return !this.observed?.getFresh(this.now()) && !this.env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  }

  get(): ClaudeCodeAuth | Error {
    const observed = this.observed?.getFresh(this.now());
    if (observed) return { source: "observed", observed };
    const environment = this.env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
    if (environment) return { source: "env", credentials: { accessToken: environment, expiresAt: Number.POSITIVE_INFINITY } };
    const stored = this.credentials.get();
    if (!(stored instanceof Error)) return { source: "stored", credentials: stored };
    const tokenFile = readClaudeAuthFile(this.home);
    if (tokenFile?.source === "setup-token") return { source: "token-file", credentials: { accessToken: tokenFile.token, expiresAt: Number.POSITIVE_INFINITY } };
    if (tokenFile?.source === "oauth") {
      if (this.now() >= tokenFile.expiresAt) return new Error("ClaudeRipple's Claude sign-in expired and could not be refreshed — connect the subscription again");
      return { source: "token-file", credentials: { accessToken: tokenFile.token, expiresAt: tokenFile.expiresAt } };
    }
    return stored;
  }

  /**
   * Refreshes our own OAuth grant when it is about to expire. Only ClaudeRipple's file is ever
   * written; Claude Code's credential is never refreshed (rotation would invalidate its copy).
   * Concurrent callers share one refresh. Failures are logged and leave the file as it was, so
   * get() reports the expiry once it arrives.
   */
  refreshIfNeeded(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    // Higher-precedence sources make the file irrelevant; do not touch the network for it.
    if (this.observed?.getFresh(this.now()) || this.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || !(this.credentials.get() instanceof Error)) return Promise.resolve();
    const tokenFile = readClaudeAuthFile(this.home);
    if (tokenFile?.source !== "oauth" || this.now() < tokenFile.expiresAt - CLAUDE_OAUTH.refreshLeadMs) return Promise.resolve();
    this.refreshing = refreshClaudeOAuth(tokenFile.refreshToken, { ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}), now: this.now })
      .then(
        (grant) => {
          saveClaudeOAuthFile(this.home, grant, tokenFile.createdAt);
          this.log(`claude oauth: access token refreshed, valid until ${new Date(grant.expiresAt).toISOString()}`);
        },
        (error: Error) => {
          this.log(`claude oauth: refresh failed: ${error.message}`);
        },
      )
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /**
   * Returns only the currently usable credential source. This never returns a credential,
   * tests validity using the same precedence as get(), and does not refresh anything.
   */
  describeSource(): ClaudeCodeAuthSource | null {
    if (this.observed?.getFresh(this.now())) return "observed";
    if (this.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return "env";
    const stored = this.credentials.describeSource();
    if (stored) return stored;
    return readClaudeAuthFile(this.home) ? "token-file" : null;
  }

  /** CLI version of the last recent observation, so fallback headers can name it (issue #103). */
  observedCliVersion(): string | null {
    return this.observed?.cliVersion(this.now()) ?? null;
  }

  /** Counts an observed login being presented or answered on as still current (issue #123). */
  noteObservedUse(authorization: string): void {
    this.observed?.noteUsed(authorization, this.now());
  }

  /** Drops an observed login the upstream rejected; a newer observed token is left alone (issue #123). */
  forgetObserved(authorization: string): void {
    this.observed?.forget(authorization);
  }
}

/**
 * Construct native Anthropic auth headers. OAuth wire requirements are behaviorally measured,
 * while API-key mode follows the public Messages API header convention.
 */
/** Reuses an observed CLI header set without adding manufactured fingerprint fields. */
export function observedAnthropicHeaders(observed: ObservedClaudeCodeAuthSnapshot): Record<string, string> {
  return { ...observed.headers };
}

export function nativeAnthropicHeaders(provider: AnthropicProvider, credentials?: ClaudeCodeCredentials, versionSources: ClaudeCliVersionSources = {}): Record<string, string> {
  if (provider.auth === "api-key") {
    const apiKey = provider.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("Anthropic API key missing — set providers.<name>.apiKey or ANTHROPIC_API_KEY");
    return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  }
  if (!credentials) throw new Error("Claude Code login unavailable — open Claude Code and sign in");
  return {
    authorization: `Bearer ${credentials.accessToken}`,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": CLAUDE_CODE_OAUTH_BETA,
    "user-agent": claudeCliUserAgent(claudeCliVersion(versionSources)),
    "x-app": "cli",
    "x-stainless-lang": "js",
    "x-stainless-package-version": "0.74.0",
    "x-stainless-os": process.platform,
    "x-stainless-arch": process.arch,
    "x-claude-code-session-id": crypto.randomUUID(),
    "x-client-request-id": crypto.randomUUID(),
  };
}
