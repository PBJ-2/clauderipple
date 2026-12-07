// Update detection for the engine's plugin API (phase-2 design §C.3).
//
// Claude Code writes its plugin API declarations beside every mod it loads
// (<home>/mod/.claude-plugin/types/claude-code/index.d.ts, first line "Written by Claude Code X")
// and rewrites them after an update. This module notices when that file is no longer the one the mod
// was last reviewed against, and says how much of the API the mod actually consumes moved.
//
//   - A reviewed snapshot (engine-contract.snapshot.json, committed) holds the full-file SHA-256 and a
//     canonical map of the consumed surface: every `$.noun.method`, every hooked event (input, result,
//     stream chunk) and every name the mod imports from 'claude-code', each flattened to
//     member → description, plus every named type reachable from those (unions, optionality,
//     overloads, inherited members and aliases included).
//   - checkEngineContract() reads the installed file once, parses it with the TypeScript compiler API
//     and diffs the same map against the snapshot: cosmetic (only the file's bytes changed), additive
//     (new union members, optional members, overloads) or breaking (anything removed or changed, or a
//     new required member of a type the mod builds).
//   - Nothing here blesses a new baseline. The snapshot only changes when someone runs
//     scripts/engine-contract-snapshot.mts and commits the result.
//
// The compiler is loaded on demand. It is a development dependency, so an installed host without it
// still hashes the file but answers "not checked: compiler-unavailable" rather than guessing.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineCompatibility, EngineCompatibilitySeverity } from "./protocol.ts";

type Ts = typeof import("typescript");
type TsType = import("typescript").Type;
type TsSymbol = import("typescript").Symbol;

export const CONTRACT_SCHEMA = 1;
const MODULE_NAME = "claude-code";
const VIRTUAL_FILE = "/engine/claude-code/index.d.ts";
/** A description longer than this is cut and suffixed with a hash of the whole, so a change past the cut still shows. */
const DESCRIPTION_CAP = 300;
const MAX_SYMBOLS = 2000;
/**
 * Types that index the whole API (`$`, the hook table, the per-event maps). The mod's use of them is
 * already pinned call by call and event by event, so expanding them would turn every unrelated change
 * in the engine into a change of something consumed.
 */
const OPAQUE = new Set(["EngineInterface", "CoreEngineInterface", "NoEngineInterface", "On", "Events", "EventOf", "ResultOf", "NounEventOf", "CoreEventOf",
  "EngineEventOf", "EngineResultOf", "ClassicEventOf", "ClassicResultOf", "ChunkOf", "EventCalls", "EventName"]);
const MAX_DEPTH = 8;
const REPORT_SYMBOLS = 40;
const REPORT_MEMBERS = 20;
const REPORT_SUMMARY_SYMBOLS = 20;
const HASH_SHOWN = 12;

export type Role = "in" | "out" | "both";
export interface ConsumedApi {
  /** `turn.abort`: the `$.turn.abort` calls the mod makes */
  calls: string[];
  /** `turn.step`: the events it hooks with `on(...)` */
  events: string[];
  /** names it imports from 'claude-code' */
  types: string[];
}
export interface SymbolEntry { role: Role; members: Record<string, string> }
export interface ContractSnapshot {
  schema: typeof CONTRACT_SCHEMA;
  /** the Claude Code version that wrote the reviewed file, when its header said */
  engineVersion: string | null;
  /** SHA-256 of the whole reviewed file */
  fullHash: string;
  consumes: ConsumedApi;
  /** root symbols (`$.turn.abort`, `on:turn.step`, …) and every named type reachable from them */
  symbols: Record<string, SymbolEntry>;
}
export type Surface = Record<string, SymbolEntry>;

export interface SymbolChange {
  symbol: string;
  /** one of the roots the mod consumes directly, not a type reached through them */
  root: boolean;
  severity: EngineCompatibilitySeverity;
  added: string[];
  removed: string[];
  changed: { member: string; before: string; after: string }[];
}
export type NotCheckedReason = "missing" | "unreadable" | "partial" | "unstable" | "compiler-unavailable" | "snapshot-unavailable";
export interface ContractReport extends EngineCompatibility {
  schema: typeof CONTRACT_SCHEMA;
  changes: SymbolChange[];
  /** more changed symbols or members than the report lists */
  truncated?: true;
}

// ---- reading the installed file --------------------------------------------------------------

/** `<home>/mod/.claude-plugin/types/claude-code/index.d.ts`, where `home` is the host's CLAUDERIPPLE_HOME logic. */
export function engineTypesPath(home: string): string {
  return path.join(home, "mod", ".claude-plugin", "types", "claude-code", "index.d.ts");
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** "// Written by Claude Code 2.1.335." → "2.1.335". Only the first line is looked at. */
export function engineVersionOf(text: string): string | null {
  const first = text.slice(0, 200).split(/\r?\n/, 1)[0] ?? "";
  const match = /^\/\/ Written by Claude Code (\d[\w.+-]*?)\.?\s*$/.exec(first);
  return match?.[1] ?? null;
}

export type FileRead =
  | { ok: true; text: string; hash: string; version: string | null }
  | { ok: false; reason: "missing" | "unreadable" | "unstable" };

/** The file's bytes, read twice around a stat: a writer that is still going moves size or mtime between the two. */
export async function readTypesFile(file: string): Promise<FileRead> {
  try {
    const before = await fsp.stat(file);
    if (!before.isFile()) return { ok: false, reason: "unreadable" };
    const bytes = await fsp.readFile(file);
    const after = await fsp.stat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes.length !== after.size) return { ok: false, reason: "unstable" };
    const text = bytes.toString("utf8");
    return { ok: true, text, hash: sha256(bytes), version: engineVersionOf(text) };
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
}

// ---- the consumed surface --------------------------------------------------------------------

const ROLE_BITS: Record<Role, number> = { in: 1, out: 2, both: 3 };
const roleOf = (bits: number): Role => (bits === 1 ? "in" : bits === 2 ? "out" : "both");

class NotParsable extends Error {
  readonly reason: "partial";
  constructor(message: string) { super(message); this.reason = "partial"; }
}

const bounded = (text: string): string =>
  text.length <= DESCRIPTION_CAP ? text : `${text.slice(0, DESCRIPTION_CAP - 12)}…#${sha256(text).slice(0, 8)}`;

/** Splits "A | B<C | D> | E" at its top level. */
export function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "(" || c === "[" || c === "<") depth++;
    else if (c === "}" || c === ")" || c === "]" || c === ">") depth = Math.max(0, depth - 1);
    else if (depth === 0 && text.startsWith(separator, i)) { parts.push(text.slice(start, i)); i += separator.length - 1; start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts.map(part => part.trim());
}

/**
 * Parses the engine's declarations and flattens the consumed API. Throws NotParsable when the text
 * is not a complete declaration file (a write still in progress) or has no 'claude-code' module.
 */
export function extractSurface(ts: Ts, text: string, consumes: ConsumedApi): Surface {
  const options: import("typescript").CompilerOptions = {
    target: ts.ScriptTarget.ES2023, lib: ["lib.es2023.d.ts"], noResolve: true, types: [], skipLibCheck: true, noEmit: true, strict: true,
  };
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, ...rest) =>
    name === VIRTUAL_FILE ? ts.createSourceFile(name, text, languageVersion, true) : getSourceFile(name, languageVersion, ...rest);
  const program = ts.createProgram({ rootNames: [VIRTUAL_FILE], options, host });
  const sf = program.getSourceFile(VIRTUAL_FILE);
  if (!sf) throw new NotParsable("no source file");
  if (program.getSyntacticDiagnostics(sf).length) throw new NotParsable("syntax errors");
  const moduleDeclaration = sf.statements.find((s): s is import("typescript").ModuleDeclaration =>
    ts.isModuleDeclaration(s) && ts.isStringLiteral(s.name) && s.name.text === MODULE_NAME && !!s.body);
  if (!moduleDeclaration) throw new NotParsable(`no declare module '${MODULE_NAME}'`);
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(moduleDeclaration.name);
  if (!moduleSymbol) throw new NotParsable("module symbol");
  const exported = new Map(checker.getExportsOfModule(moduleSymbol).map(symbol => [symbol.name, symbol]));

  const ownCache = new Map<TsSymbol, boolean>();
  /** declared inside `declare module 'claude-code'` itself, so a lib type or another module's is only named, never expanded */
  const isOwn = (symbol: TsSymbol): boolean => {
    let known = ownCache.get(symbol);
    if (known === undefined) {
      known = !!symbol.declarations?.some(declaration => {
        for (let node: import("typescript").Node | undefined = declaration.parent; node; node = node.parent) if (node === moduleDeclaration) return true;
        return false;
      });
      ownCache.set(symbol, known);
    }
    return known;
  };

  const surface: Surface = {};
  const queue: { symbol: TsSymbol; bits: number }[] = [];
  const queued = new Map<string, number>();
  const enqueue = (symbol: TsSymbol, bits: number): void => {
    const seen = queued.get(symbol.name) ?? 0;
    if ((seen | bits) === seen) return;
    queued.set(symbol.name, seen | bits);
    queue.push({ symbol, bits: seen | bits });
  };
  const flags = ts.TypeFlags;
  const objectFlags = ts.ObjectFlags;
  const printed = (type: TsType): string => checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope);
  const withoutUndefined = (types: readonly TsType[]): TsType[] => types.filter(type => !(type.flags & flags.Undefined));

  const named = (symbol: TsSymbol, args: readonly TsType[] | undefined, bits: number, depth: number): string => {
    if (!OPAQUE.has(symbol.name)) enqueue(symbol, bits);
    return args?.length ? `${symbol.name}<${args.map(arg => describe(arg, bits, depth + 1)).join(", ")}>` : symbol.name;
  };

  function describeUnion(types: readonly TsType[], bits: number, depth: number): string {
    return [...new Set(types.map(member => describe(member, bits, depth + 1)))].sort().join(" | ");
  }

  function describeSignature(signature: import("typescript").Signature, bits: number, depth: number): string {
    const generics = signature.typeParameters?.length
      ? `<${signature.typeParameters.map(parameter => {
          const constraint = checker.getBaseConstraintOfType(parameter);
          return constraint && constraint !== parameter ? `${parameter.symbol.name} extends ${describe(constraint, bits, depth + 1)}` : parameter.symbol.name;
        }).join(", ")}>`
      : "";
    // Parameter names are not part of the contract; their types, order and optionality are.
    const parameters = signature.parameters.map(parameter => {
      const declaration = parameter.valueDeclaration;
      const rest = !!declaration && ts.isParameter(declaration) && !!declaration.dotDotDotToken;
      const optional = !!declaration && ts.isParameter(declaration) && (!!declaration.questionToken || !!declaration.initializer);
      const type = checker.getTypeOfSymbol(parameter);
      const shown = optional && type.isUnion() ? describeUnion(withoutUndefined(type.types), ROLE_BITS.out, depth) : describe(type, ROLE_BITS.out, depth + 1);
      return `${rest ? "..." : ""}${shown}${optional ? "?" : ""}`;
    });
    return `${generics}(${parameters.join(", ")}) => ${describe(checker.getReturnTypeOfSignature(signature), ROLE_BITS.in, depth + 1)}`;
  }

  /** One type as text, in a form that does not depend on how the declaration file was formatted or ordered. */
  function describe(type: TsType, bits: number, depth: number): string {
    if (depth > MAX_DEPTH) return "…";
    const alias = type.aliasSymbol;
    if (alias && isOwn(alias)) return named(alias, type.aliasTypeArguments, bits, depth);
    if (type.isUnion()) return describeUnion(type.types, bits, depth);
    if (type.isIntersection()) return [...new Set(type.types.map(member => describe(member, bits, depth + 1)))].sort().join(" & ");
    if (type.flags & flags.Object) {
      const object = type as import("typescript").ObjectType;
      if (object.objectFlags & objectFlags.Reference) {
        const reference = object as import("typescript").TypeReference;
        const args = checker.getTypeArguments(reference);
        const symbol = reference.target.symbol ?? reference.symbol;
        if (checker.isArrayType(reference)) return `${describe(args[0] ?? checker.getAnyType(), bits, depth + 1)}[]`;
        if (checker.isTupleType(reference)) return printed(type);
        if (symbol) {
          if (isOwn(symbol)) return named(symbol, args.slice(0, (reference.target as import("typescript").InterfaceType).typeParameters?.length ?? 0), bits, depth);
          return args.length ? `${symbol.name}<${args.map(arg => describe(arg, bits, depth + 1)).join(", ")}>` : symbol.name;
        }
      }
      const symbol = type.symbol;
      if (symbol && isOwn(symbol) && symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.Enum)) return named(symbol, undefined, bits, depth);
      if (!(object.objectFlags & (objectFlags.Mapped | objectFlags.Reference))) {
        const calls = type.getCallSignatures();
        const construct = type.getConstructSignatures();
        const properties = checker.getPropertiesOfType(type);
        if (!properties.length && calls.length === 1 && !construct.length) return `(${describeSignature(calls[0]!, bits, depth + 1)})`;
        const parts: string[] = [];
        for (const property of properties) parts.push(`${property.name}${propertyText(property, bits, depth + 1)}`);
        for (const signature of calls) parts.push(`call${describeSignature(signature, bits, depth + 1)}`);
        for (const signature of construct) parts.push(`new${describeSignature(signature, bits, depth + 1)}`);
        for (const info of checker.getIndexInfosOfType(type)) parts.push(`[${describe(info.keyType, bits, depth + 1)}]: ${describe(info.type, bits, depth + 1)}`);
        return `{ ${parts.sort().join("; ")} }`;
      }
    }
    if (type.flags & flags.TypeParameter) return type.symbol?.name ?? printed(type);
    return printed(type);
  }

  function propertyText(property: TsSymbol, bits: number, depth: number): string {
    const optional = !!(property.flags & ts.SymbolFlags.Optional);
    const readonly = !!property.declarations?.some(declaration => ts.getCombinedModifierFlags(declaration as import("typescript").Declaration) & ts.ModifierFlags.Readonly);
    const type = checker.getTypeOfSymbol(property);
    const shown = optional && type.isUnion() ? describeUnion(withoutUndefined(type.types), bits, depth) : describe(type, bits, depth);
    return `${readonly ? "ro" : ""}${optional ? "?" : ""}: ${shown}`;
  }

  const unionKey = (member: TsType, text: string): string => {
    if (text.length <= 80 && !/[{}]/.test(text)) return text;
    for (const name of ["kind", "type", "t", "op", "name"]) {
      const property = member.getProperty(name);
      if (!property) continue;
      const propertyType = checker.getTypeOfSymbol(property);
      if (propertyType.isStringLiteral()) return `${name}=${propertyType.value}`;
    }
    return `#${sha256(text).slice(0, 10)}`;
  };

  /** A named type's members: union constituents, properties (inherited ones too), signatures, bases. */
  function members(type: TsType, bits: number): Record<string, string> {
    const out: Record<string, string> = {};
    if (type.isUnion()) {
      for (const member of type.types) {
        const text = describe(member, bits, 1);
        out[`|${unionKey(member, text)}`] = bounded(text);
      }
      return out;
    }
    if (type.isIntersection()) {
      // Named parts are listed (their own members are flattened below anyway); an inline part is only its properties.
      for (const member of type.types) { const text = describe(member, bits, 1); if (!/[\s{(]/.test(text)) out[`&${text}`] = ""; }
    }
    if (type.flags & flags.Object && (type as import("typescript").ObjectType).objectFlags & objectFlags.ClassOrInterface) {
      for (const base of checker.getBaseTypes(type as import("typescript").InterfaceType)) out[`extends ${bounded(describe(base, bits, 1))}`] = "";
    }
    if (!(type.flags & (flags.Object | flags.Intersection))) { out["="] = bounded(describe(type, bits, 1)); return out; }
    for (const property of checker.getPropertiesOfType(type)) out[property.name] = bounded(propertyText(property, bits, 1));
    const signatureMembers = (kind: "()" | "new()", signatures: readonly import("typescript").Signature[]): void => {
      for (const signature of signatures) {
        const text = describeSignature(signature, bits, 1);
        out[signatures.length === 1 ? kind : `${kind}#${sha256(text).slice(0, 10)}`] = bounded(text);
      }
    };
    signatureMembers("()", type.getCallSignatures());
    signatureMembers("new()", type.getConstructSignatures());
    for (const info of checker.getIndexInfosOfType(type)) out[`[${describe(info.keyType, bits, 1)}]`] = bounded(describe(info.type, bits, 1));
    return out;
  }

  /** A root that is a value or a property: its signatures when it is callable, its members otherwise. */
  function rootMembers(type: TsType, bits: number): Record<string, string> {
    return type.getCallSignatures().length || type.getConstructSignatures().length || type.flags & (flags.Object | flags.Intersection | flags.Union)
      ? members(type, bits) : { "=": bounded(describe(type, bits, 1)) };
  }

  const absent = (): Record<string, string> => ({ "<absent>": "" });
  const propertyOf = (type: TsType, name: string): TsType | undefined => {
    const property = checker.getPropertyOfType(type, name);
    return property ? checker.getTypeOfSymbol(property) : undefined;
  };
  const exportedType = (name: string): TsType | undefined => {
    const symbol = exported.get(name);
    return symbol ? checker.getDeclaredTypeOfSymbol(symbol) : undefined;
  };

  // Roots. Each is described with `both` roles at the top; the types reached through its signatures take the
  // role of the position they sit in (parameters are what the mod hands the engine, returns what it gets back).
  const engine = exportedType("EngineInterface");
  for (const call of [...consumes.calls].sort()) {
    const [noun, method] = call.split(".");
    const target = engine && noun ? propertyOf(engine, noun) : undefined;
    const type = target && method ? propertyOf(target, method) : target;
    surface[`$.${call}`] = { role: "both", members: type ? rootMembers(type, ROLE_BITS.both) : absent() };
  }
  const eventInputs = exportedType("EventOf");
  const eventResults = exportedType("ResultOf");
  const eventChunks = exportedType("ChunkOf");
  for (const event of [...consumes.events].sort()) {
    const out: Record<string, string> = {};
    const input = eventInputs && propertyOf(eventInputs, event);
    const result = eventResults && propertyOf(eventResults, event);
    const chunk = eventChunks && propertyOf(eventChunks, event);
    // A union is listed member by member: one long enough to be cut would hide which member moved.
    const field = (label: string, type: TsType | undefined, bits: number): void => {
      if (!type) return;
      // A named union is one symbol of its own, whose members are listed there.
      if (!type.isUnion() || (type.aliasSymbol && isOwn(type.aliasSymbol))) { out[label] = bounded(describe(type, bits, 1)); return; }
      for (const member of type.types) { const text = describe(member, bits, 1); out[`${label}|${unionKey(member, text)}`] = bounded(text); }
    };
    field("input", input, ROLE_BITS.in);
    field("result", result, ROLE_BITS.out);
    field("chunk", chunk, ROLE_BITS.both);
    surface[`on:${event}`] = { role: "both", members: Object.keys(out).length ? out : absent() };
  }
  for (const name of [...consumes.types].sort()) {
    const symbol = exported.get(name);
    if (!symbol) { surface[name] = { role: "both", members: absent() }; continue; }
    if (OPAQUE.has(name)) surface[name] = { role: "both", members: { "=": "opaque" } };
    else if (symbol.flags & (ts.SymbolFlags.Type)) enqueue(symbol, ROLE_BITS.both);
    else surface[`value:${name}`] = { role: "both", members: rootMembers(checker.getTypeOfSymbol(symbol), ROLE_BITS.both) };
  }

  // Everything named that those descriptions mention, and everything those mention in turn.
  for (let next = queue.shift(); next; next = queue.shift()) {
    if (Object.keys(surface).length > MAX_SYMBOLS) throw new NotParsable("surface too large");
    const { symbol, bits } = next;
    surface[symbol.name] = { role: roleOf(bits), members: members(checker.getDeclaredTypeOfSymbol(symbol), bits) };
  }
  return surface;
}

/** The same surface as a snapshot's `symbols`, keys sorted so a regenerated file diffs line by line. */
export function sortedSurface(surface: Surface): Surface {
  const out: Surface = {};
  for (const name of Object.keys(surface).sort()) {
    const entry = surface[name]!;
    const members: Record<string, string> = {};
    for (const key of Object.keys(entry.members).sort()) members[key] = entry.members[key]!;
    out[name] = { role: entry.role, members };
  }
  return out;
}

// ---- comparing -------------------------------------------------------------------------------

const RANK: Record<EngineCompatibilitySeverity, number> = { cosmetic: 0, additive: 1, breaking: 2 };
const worse = (a: EngineCompatibilitySeverity, b: EngineCompatibilitySeverity): EngineCompatibilitySeverity => (RANK[a] >= RANK[b] ? a : b);

/** `: T`, `?: T`, `ro?: T` → the type text, and whether the member is optional. */
function parseProperty(value: string): { optional: boolean; type: string } | null {
  const match = /^(ro)?(\?)?: ([\s\S]*)$/.exec(value);
  return match ? { optional: !!match[2], type: match[3]! } : null;
}

/** What a member that changed in place counts as. A union that only gained members is additive wherever it sits. */
function changedSeverity(before: string, after: string): EngineCompatibilitySeverity {
  const a = parseProperty(before);
  const b = parseProperty(after);
  const x = a ? a.type : before;
  const y = b ? b.type : after;
  if (a && b && a.optional !== b.optional) return "breaking";
  const was = new Set(splitTopLevel(x, " | "));
  const now = splitTopLevel(y, " | ");
  if (was.size > 1 || now.length > 1) {
    const stays = [...was].every(member => now.includes(member));
    if (stays && now.length > was.size) return "additive";
  }
  return "breaking";
}

function addedSeverity(member: string, value: string, role: Role): EngineCompatibilitySeverity {
  if (member.includes("|") || member.startsWith("&") || member.startsWith("extends ") || member.startsWith("(") || member.startsWith("new(")) return "additive";
  const property = parseProperty(value);
  if (property && !property.optional && role !== "in") return "breaking";
  return "additive";
}

export function compareSurfaces(before: Surface, after: Surface): SymbolChange[] {
  const changes: SymbolChange[] = [];
  const isRoot = (name: string): boolean => name.startsWith("$.") || name.startsWith("on:") || name.startsWith("value:");
  for (const symbol of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const was = before[symbol];
    const now = after[symbol];
    if (!now) { changes.push({ symbol, root: isRoot(symbol), severity: isRoot(symbol) ? "breaking" : "cosmetic", added: [], removed: ["(symbol)"], changed: [] }); continue; }
    if (!was) { changes.push({ symbol, root: isRoot(symbol), severity: "additive", added: ["(symbol)"], removed: [], changed: [] }); continue; }
    const change: SymbolChange = { symbol, root: isRoot(symbol), severity: "cosmetic", added: [], removed: [], changed: [] };
    for (const member of Object.keys(was.members).sort()) {
      const previous = was.members[member]!;
      const current = now.members[member];
      if (current === undefined) { change.removed.push(member); change.severity = worse(change.severity, "breaking"); }
      else if (current !== previous) {
        change.changed.push({ member, before: previous, after: current });
        change.severity = worse(change.severity, changedSeverity(previous, current));
      }
    }
    for (const member of Object.keys(now.members).sort()) {
      if (was.members[member] !== undefined) continue;
      change.added.push(member);
      change.severity = worse(change.severity, addedSeverity(member, now.members[member]!, now.role));
    }
    if (change.added.length || change.removed.length || change.changed.length) changes.push(change);
  }
  return changes;
}

// ---- the check -------------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
/** Beside the source in a checkout (packages/remote/) and beside dist/remote/src in an install: build-npm.mjs copies it. */
export const SNAPSHOT_FILE = path.resolve(here, "..", "engine-contract.snapshot.json");

export function parseSnapshot(raw: string): ContractSnapshot | null {
  try {
    const value = JSON.parse(raw) as Partial<ContractSnapshot> | null;
    if (!value || value.schema !== CONTRACT_SCHEMA || typeof value.fullHash !== "string" || !value.symbols || !value.consumes) return null;
    const { consumes } = value;
    if (![consumes.calls, consumes.events, consumes.types].every(list => Array.isArray(list))) return null;
    return value as ContractSnapshot;
  } catch { return null; }
}

export function loadSnapshot(file = SNAPSHOT_FILE): ContractSnapshot | null {
  try { return parseSnapshot(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export async function loadCompiler(): Promise<Ts | null> {
  try { return (await import("typescript")).default; } catch { return null; }
}

export interface CheckOptions {
  /** the installed engine declarations */
  file: string;
  snapshot: ContractSnapshot | null;
  now?: () => number;
  /** swapped by tests; the default imports `typescript` when it is installed */
  compiler?: () => Promise<Ts | null>;
}

const short = (hash: string | undefined): string | undefined => hash?.slice(0, HASH_SHOWN);

export async function checkEngineContract(options: CheckOptions): Promise<ContractReport> {
  const checkedAt = (options.now ?? Date.now)();
  const { snapshot } = options;
  const base = { schema: CONTRACT_SCHEMA as typeof CONTRACT_SCHEMA, checkedAt, changes: [] as SymbolChange[] };
  const notChecked = (reason: NotCheckedReason, extra: Partial<EngineCompatibility> = {}): ContractReport => ({
    ...base, status: "not-checked", reason, action: reason === "partial" || reason === "unstable" ? "recheck" : "none",
    ...(snapshot ? { reviewedHash: short(snapshot.fullHash)!, ...(snapshot.engineVersion ? { reviewedAppVersion: snapshot.engineVersion } : {}) } : {}), ...extra,
  });
  if (!snapshot) return notChecked("snapshot-unavailable");
  const read = await readTypesFile(options.file);
  if (!read.ok) return notChecked(read.reason);
  const identity = { newHash: short(read.hash)!, ...(read.version ? { appVersion: read.version } : {}) };
  if (read.hash === snapshot.fullHash) {
    return { ...base, status: "matches", action: "none", oldHash: short(snapshot.fullHash)!, ...identity,
      ...(snapshot.engineVersion ? { reviewedAppVersion: snapshot.engineVersion } : {}) };
  }
  const ts = await (options.compiler ?? loadCompiler)();
  if (!ts) return notChecked("compiler-unavailable", { oldHash: short(snapshot.fullHash)!, ...identity });
  let after: Surface;
  try { after = extractSurface(ts, read.text, snapshot.consumes); }
  catch (error) {
    if (error instanceof NotParsable) return notChecked("partial", { oldHash: short(snapshot.fullHash)!, ...identity });
    return notChecked("unreadable", { oldHash: short(snapshot.fullHash)!, ...identity });
  }
  const changes = compareSurfaces(snapshot.symbols, after);
  const severity = changes.reduce<EngineCompatibilitySeverity>((all, change) => worse(all, change.severity), "cosmetic");
  const listed = changes.filter(change => change.severity !== "cosmetic" || change.root);
  const kept = [...changes].sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.symbol.localeCompare(b.symbol)).slice(0, REPORT_SYMBOLS)
    .map(change => ({ ...change, added: change.added.slice(0, REPORT_MEMBERS), removed: change.removed.slice(0, REPORT_MEMBERS), changed: change.changed.slice(0, REPORT_MEMBERS) }));
  const truncated = changes.length > REPORT_SYMBOLS || changes.some(change => change.added.length > REPORT_MEMBERS || change.removed.length > REPORT_MEMBERS || change.changed.length > REPORT_MEMBERS);
  return {
    ...base, status: "changed", severity, oldHash: short(snapshot.fullHash)!, ...identity,
    ...(snapshot.engineVersion ? { reviewedAppVersion: snapshot.engineVersion } : {}),
    symbols: (listed.length ? listed : changes).sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.symbol.localeCompare(b.symbol)).slice(0, REPORT_SUMMARY_SYMBOLS).map(change => change.symbol),
    action: severity === "breaking" ? "review" : severity === "additive" ? "review-soon" : "warn-once",
    changes: kept, ...(truncated ? { truncated: true as const } : {}),
  };
}

/** One line for host.log. */
export function reportLine(report: ContractReport): string {
  const version = report.appVersion ? ` Claude Code ${report.appVersion}` : "";
  if (report.status === "matches") return `[engine contract] matches the reviewed snapshot${version}`;
  if (report.status === "not-checked") return `[engine contract] not checked (${report.reason})${version}`;
  const symbols = report.changes.filter(change => change.severity !== "cosmetic").map(change => change.symbol).slice(0, 5);
  return `[engine contract] ${report.severity} change${version}: ${report.oldHash} -> ${report.newHash}${symbols.length ? `; ${symbols.join(", ")}${(report.symbols?.length ?? 0) > symbols.length ? ", …" : ""}` : ""}`;
}

/** The part of a report a phone is shown. */
export function compatibilityOf(report: ContractReport): EngineCompatibility {
  const { schema: _schema, changes: _changes, truncated: _truncated, ...summary } = report;
  return summary;
}

// ---- host wiring -----------------------------------------------------------------------------

export interface MonitorOptions {
  /** the installed engine declarations */
  file: string;
  /** where one diagnostic per hash pair is kept (the host's home, e.g. ~/.clauderipple/remote/engine-compat) */
  dir: string;
  log: (line: string) => void;
  onReport: (info: EngineCompatibility) => void;
  snapshot?: ContractSnapshot | null;
  now?: () => number;
  compiler?: () => Promise<Ts | null>;
  /** wait after the last change event before reading; the engine writes the file in pieces */
  debounceMs?: number;
  /** pauses before each re-read of a half-written file */
  retryMs?: number[];
  /** a quiet re-check by stat, in case the directory watch is lost or never started */
  pollMs?: number;
}
export interface EngineContractMonitor {
  /** the latest outcome of a check */
  current(): ContractReport | null;
  /** runs a check now; resolves with the report */
  check(): Promise<ContractReport>;
  stop(): void;
}

const KEEP_DIAGNOSTICS = 20;

export function startEngineContractMonitor(options: MonitorOptions): EngineContractMonitor {
  const snapshot = options.snapshot === undefined ? loadSnapshot() : options.snapshot;
  const debounceMs = options.debounceMs ?? 1500;
  const retryMs = options.retryMs ?? [2000, 4000, 8000];
  const pollMs = options.pollMs ?? 5 * 60_000;
  let latest: ContractReport | null = null;
  let announced = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let running: Promise<ContractReport> | null = null;
  /** the file moved while a check was reading it: check again once that one is done */
  let again = false;
  let signature = "";
  let watcher: fs.FSWatcher | null = null;

  const stamp = async (): Promise<string> => {
    try { const s = await fsp.stat(options.file); return `${s.size}:${s.mtimeMs}`; } catch { return "none"; }
  };

  const publish = (report: ContractReport): void => {
    latest = report;
    const pair = report.status === "changed" && report.oldHash && report.newHash ? `${report.oldHash}-${report.newHash}` : null;
    // One log line and one stored diagnostic per outcome; a re-check that finds the same thing says nothing.
    const outcome = pair ?? `${report.status}:${report.reason ?? ""}:${report.newHash ?? ""}`;
    const fresh = outcome !== announced;
    announced = outcome;
    if (fresh) options.log(reportLine(report));
    if (pair && fresh) {
      try {
        const file = path.join(options.dir, `${pair}.json`);
        if (!fs.existsSync(file)) {
          fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
          fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
          const stored = fs.readdirSync(options.dir).filter(name => name.endsWith(".json"))
            .map(name => ({ name, at: fs.statSync(path.join(options.dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
          for (const old of stored.slice(KEEP_DIAGNOSTICS)) fs.rmSync(path.join(options.dir, old.name), { force: true });
        }
      } catch (error) { options.log(`[engine contract] could not store the diagnostic: ${error instanceof Error ? error.message : String(error)}`); }
    }
    options.onReport(compatibilityOf(report));
  };

  const run = (): Promise<ContractReport> => {
    running ??= (async () => {
      try {
        let report: ContractReport | undefined;
        for (let attempt = 0; !stopped; attempt++) {
          report = await checkEngineContract({ file: options.file, snapshot, ...(options.now ? { now: options.now } : {}), ...(options.compiler ? { compiler: options.compiler } : {}) });
          const again = report.status === "not-checked" && (report.reason === "partial" || report.reason === "unstable") && attempt < retryMs.length;
          if (!again) break;
          await new Promise(resolve => setTimeout(resolve, retryMs[attempt]));
        }
        if (report && !stopped) { signature = await stamp(); publish(report); }
        return report ?? latest!;
      } catch (error) {
        options.log(`[engine contract] check failed: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      } finally { running = null; if (again && !stopped) { again = false; schedule(); } }
    })();
    return running;
  };

  const schedule = (): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; if (running) again = true; else void run().catch(() => {}); }, debounceMs);
    timer.unref();
  };

  try {
    // The engine may replace the file or the folder; watching the folder and filtering by name sees both.
    watcher = fs.watch(path.dirname(options.file), { persistent: false }, (_event, name) => { if (!name || name === path.basename(options.file)) schedule(); });
    watcher.on("error", () => { watcher?.close(); watcher = null; });
  } catch { /* no folder yet: the poll below picks the file up when it appears */ }
  const poll = setInterval(() => { void stamp().then(now => { if (now !== signature) schedule(); }); }, pollMs);
  poll.unref();

  void run().catch(() => {});
  return {
    current: () => latest,
    check: run,
    stop: () => { stopped = true; if (timer) clearTimeout(timer); clearInterval(poll); watcher?.close(); },
  };
}

// ---- what the mod consumes, found in its source ------------------------------------------------

/** Every `$.noun.method`, `on('event')` and import from 'claude-code' in the mod's TypeScript, read as syntax (comments and strings are not code). */
export function scanConsumedApi(ts: Ts, files: { name: string; text: string }[]): ConsumedApi {
  const calls = new Set<string>();
  const events = new Set<string>();
  const types = new Set<string>();
  for (const file of files) {
    const sf = ts.createSourceFile(file.name, file.text, ts.ScriptTarget.ES2023, true, file.name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: import("typescript").Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === MODULE_NAME) {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) types.add((element.propertyName ?? element.name).text);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "on") {
        const first = node.arguments[0];
        if (first && ts.isStringLiteralLike(first)) events.add(first.text);
      }
      if (ts.isPropertyAccessExpression(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)) {
        // The outermost access of a chain: walk down to its root and keep `noun.method`.
        const chain: string[] = [];
        let current: import("typescript").Expression = node;
        while (ts.isPropertyAccessExpression(current)) { chain.unshift(current.name.text); current = current.expression; }
        if (ts.isIdentifier(current) && current.text === "$" && chain.length) calls.add(chain.slice(0, 2).join("."));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { calls: [...calls].sort(), events: [...events].sort(), types: [...types].sort() };
}

/** Builds the snapshot a reviewer would commit from an installed declarations file and the mod's consumed API. */
export function buildSnapshot(ts: Ts, bytes: Uint8Array, consumes: ConsumedApi): ContractSnapshot {
  const text = Buffer.from(bytes).toString("utf8");
  return {
    schema: CONTRACT_SCHEMA, engineVersion: engineVersionOf(text), fullHash: sha256(bytes), consumes,
    symbols: sortedSurface(extractSurface(ts, text, consumes)),
  };
}
