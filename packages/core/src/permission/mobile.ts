export * as MobileProfile from "./mobile"

/**
 * The mobile permission profile (redrob-mobile `docs/desk-relay.md`, "Mobile profile").
 *
 * A session created or prompted from a paired device (the phone app or a web browser) is marked
 * here by the desk relay forwarder (`packages/redrob/src/desk/forward.ts`). While a session is
 * marked:
 *
 * - saved "always allow" permissions do not apply to it: the desktop's remembered approvals are not
 *   the phone's;
 * - every dangerous action asks, even where the agent's configured ruleset says allow. Dangerous is
 *   the agent's own shell, file-write and skill-script tools (`bash`, `edit`, `external_directory`,
 *   `run_skill_script`) plus every action the forwarder classified as dangerous from MCP annotations
 *   (`app:*` tools).
 *
 * A configured `deny` still wins. The registry is process state on `globalThis` under a
 * `Symbol.for` key, so the forwarder (same process inside `redrob serve --register`) and this
 * module agree even when the bundler loads two copies. Marks are not persisted: after a restart a
 * session becomes mobile again when the phone prompts it.
 *
 * A session folder grant ("allow this folder for this run", an `always` reply on an `external_directory`
 * request that carries `save`, permission.ts) is kept here too, never in the saved approvals: one
 * existing, canonical folder per session that is not a drive root, UNC or device path, home or an
 * ancestor of home. In `edits` it lets reads and edits inside that folder run; commands still ask. It
 * ends with the daemon or when the session is deleted (`clearGrant`, desk/forward.ts), as do the session's
 * loaded skills and script run count (`skillState`, tool/skill.ts and tool/run-skill-script.ts).
 */

import os from "os"
import path from "path"
import { realpathSync, statSync } from "fs"
import { Effect } from "effect"
import { isReadOnlyCommand, isSandboxDestructive } from "./readonly"
import type { Scope } from "./run-scope"

const KEY = Symbol.for("redrob.mobile.permission-profile")

/**
 * The approval mode the device picked for a session (header `X-Redrob-Approval`):
 *
 * - `ask`: every dangerous action asks (the profile above; also what an old app without the header gets);
 * - `edits`: file edits inside the project folder and read-only commands run right away; other
 *   commands and outside folders ask. In a disposable cloud sandbox (`REDROB_SANDBOX=1`) commands,
 *   edits and outside folders run too, except clearly destructive commands (`isSandboxDestructive`);
 * - `all`: nothing asks except the rules in `KEEP_ASKING`. The forwarder only grants it while the
 *   launcher's switch (`~/.redrob/desk/settings.json` `allowAutoAll`) is not turned off.
 *
 * A configured `deny` wins in every mode.
 */
export type ApprovalMode = "ask" | "edits" | "all"
export const APPROVAL_MODES: readonly ApprovalMode[] = ["ask", "edits", "all"]

/** What a disposable sandbox's `edits` mode lets through. */
const SANDBOX_ACTIONS: readonly string[] = ["bash", "edit", "external_directory", "read", "write"]

/**
 * The engine runs in a disposable cloud sandbox (Redrob's project preview sets `REDROB_SANDBOX=1`
 * on the daemon): the VM is thrown away with the run. Never set on a PC.
 */
export function disposable(): boolean {
  return process.env.REDROB_SANDBOX === "1"
}

/** Rules that ask in every mode, even `all`. */
export const KEEP_ASKING: readonly string[] = ["doom_loop"]

/** A session's folder grant: the canonical root, its volume and its identity when granted. */
type Grant = {
  readonly sessionId: string
  readonly canonicalRoot: string
  readonly volume: string
  readonly dev: number
  readonly ino: number
}

/** Skills a session loaded with the skill tool (tool/skill.ts) and its run_skill_script runs so far. */
type SkillState = { readonly loaded: Set<string>; runs: number }

type Registry = {
  readonly sessions: Set<string>
  readonly modes: Map<string, ApprovalMode>
  readonly dangerousActions: Set<string>
  readonly grants: Map<string, Grant>
  readonly skills: Map<string, SkillState>
  /** Run scopes of hand-off sessions (permission/run-scope.ts). */
  readonly scopes: Map<string, Scope>
  /** Per-session grant epoch, bumped by every folder grant and scope set. */
  readonly epochs: Map<string, number>
  /** Called with the session id after each epoch bump (the permission service's reply sweep). */
  readonly listeners: Set<(sessionID: string) => void>
}

/** What a folder grant covers in `edits`: reads and edits inside the folder, never `bash`. */
const GRANT_ACTIONS: readonly string[] = ["external_directory", "read", "edit", "write"]

/** A loaded skill's own Python script (tool/run-skill-script.ts): runs without asking only inside a grant. */
export const SKILL_SCRIPT_ACTION = "run_skill_script"

/** Agent tools that are dangerous when the phone is driving, whatever their annotations. */
export const AGENT_DANGEROUS_ACTIONS: readonly string[] = ["bash", "edit", "external_directory", SKILL_SCRIPT_ACTION]

/** The name rule from the design: these verbs make a tool dangerous by name alone. */
export const DANGEROUS_NAME = /(delete|remove|send|share|pay|purchase|transfer|publish)/i

function registry(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>
  let value = holder[KEY]
  if (!value) {
    value = {
      sessions: new Set(),
      modes: new Map(),
      dangerousActions: new Set(),
      grants: new Map(),
      skills: new Map(),
      scopes: new Map(),
      epochs: new Map(),
      listeners: new Set(),
    }
    holder[KEY] = value
  }
  // A registry made by an older copy of this module lacks the newer maps.
  const fill = value as Partial<Record<keyof Registry, unknown>>
  fill.modes ??= new Map()
  fill.grants ??= new Map()
  fill.skills ??= new Map()
  fill.scopes ??= new Map()
  fill.epochs ??= new Map()
  fill.listeners ??= new Set()
  return value
}

/** The session's run scopes registry (permission/run-scope.ts keeps its state here, cleared with the grant). */
export function scopes(): Map<string, Scope> {
  return registry().scopes
}

/** The session's grant epoch: bumped by every folder grant and run scope set. */
export function grantEpoch(sessionID: string): number {
  return registry().epochs.get(sessionID) ?? 0
}

/** Bumps the session's grant epoch and tells the listeners (pending requests the grant now covers go through). */
export function bumpEpoch(sessionID: string): void {
  const value = registry()
  value.epochs.set(sessionID, grantEpoch(sessionID) + 1)
  for (const listener of value.listeners) {
    try {
      listener(sessionID)
    } catch (cause) {
      // A failing listener must not undo the grant, but the sweep failure must remain diagnosable.
      Effect.runFork(Effect.logWarning("permission grant listener failed", { sessionID, cause }))
    }
  }
}

/** Registers a listener for epoch bumps; returns its removal. */
export function onGrant(listener: (sessionID: string) => void): () => void {
  const listeners = registry().listeners
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Mark a session as driven from a device, in the mode it asked for (each prompt updates it). */
export function mark(sessionID: string, mode: ApprovalMode = "ask"): void {
  const value = registry()
  value.sessions.add(sessionID)
  value.modes.set(sessionID, mode)
}

export function unmark(sessionID: string): void {
  const value = registry()
  value.sessions.delete(sessionID)
  value.modes.delete(sessionID)
  value.grants.delete(sessionID)
}

const pathFor = (platform: NodeJS.Platform) => (platform === "win32" ? path.win32 : path.posix)

/** For comparison: native separators, no trailing separator, lower-case on Windows. */
function normal(value: string, platform: NodeJS.Platform): string {
  const lib = pathFor(platform)
  const normalized = lib.normalize(platform === "win32" ? value.replaceAll("/", "\\") : value)
  const root = lib.parse(normalized).root
  const trimmed = normalized.length > root.length ? normalized.replace(/[\\/]+$/, "") : normalized
  return platform === "win32" ? trimmed.toLowerCase() : trimmed
}

/** `target` is `root` or below it, compared by path segment on the same volume. */
export function within(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const lib = pathFor(platform)
  const r = normal(root, platform)
  const t = normal(target, platform)
  if (lib.parse(r).root !== lib.parse(t).root) return false
  return t === r || t.startsWith(r.endsWith(lib.sep) ? r : r + lib.sep)
}

/**
 * A folder a whole-folder grant may cover: absolute (a drive letter on Windows), not a drive root, not a
 * UNC or device path (`\\server\share`, `\\?\`, `\\.\`), and neither home nor an ancestor of home.
 */
export function grantable(
  directory: string,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  const lib = pathFor(platform)
  if (platform === "win32" ? !/^[A-Za-z]:[\\/]/.test(directory) : !lib.isAbsolute(directory)) return false
  const value = normal(directory, platform)
  if (value === normal(lib.parse(value).root, platform)) return false
  return !within(value, home, platform)
}

function real(value: string): string | undefined {
  try {
    return realpathSync.native(value)
  } catch {
    return undefined
  }
}

/** The path as the filesystem resolves it now: the nearest existing ancestor made canonical, plus the rest. */
export function canonicalNow(value: string): string | undefined {
  let anchor = path.resolve(value)
  const rest: string[] = []
  for (;;) {
    const canonical = real(anchor)
    if (canonical !== undefined) return path.join(canonical, ...rest)
    const parent = path.dirname(anchor)
    if (parent === anchor) return undefined
    rest.unshift(path.basename(anchor))
    anchor = parent
  }
}

/**
 * Grant a session one existing folder for the rest of its run (replacing an earlier grant). Refused
 * (false) when the folder is missing, is not a folder, or is not `grantable` once made canonical.
 */
export function grant(sessionID: string, directory: string): boolean {
  const canonicalRoot = real(directory)
  if (canonicalRoot === undefined || !grantable(canonicalRoot)) return false
  const info = statSync(canonicalRoot, { throwIfNoEntry: false })
  if (!info?.isDirectory()) return false
  const volume = path.parse(canonicalRoot).root.toLowerCase()
  registry().grants.set(sessionID, { sessionId: sessionID, canonicalRoot, volume, dev: info.dev, ino: info.ino })
  bumpEpoch(sessionID)
  return true
}

/** The session's granted folder (canonical), while it still is the same folder at the same place. */
export function grantRoot(sessionID: string): string | undefined {
  const grants = registry().grants
  const value = grants.get(sessionID)
  if (!value) return undefined
  const now = real(value.canonicalRoot)
  const info = now === undefined ? undefined : statSync(now, { throwIfNoEntry: false })
  const same =
    now !== undefined &&
    normal(now, process.platform) === normal(value.canonicalRoot, process.platform) &&
    info?.isDirectory() === true &&
    info.dev === value.dev &&
    info.ino === value.ino
  // The folder was replaced or moved (a junction swapped in, say): the grant is gone for good.
  if (!same) grants.delete(sessionID)
  return same ? value.canonicalRoot : undefined
}

/**
 * Is a canonical path inside the session's granted folder? The path must still resolve to itself (no
 * link or junction between the folder and it) and stay inside the folder, on the same volume.
 */
export function insideGrant(sessionID: string, canonicalPath: string): boolean {
  if (!path.isAbsolute(canonicalPath)) return false
  const root = grantRoot(sessionID)
  if (root === undefined) return false
  const now = canonicalNow(canonicalPath)
  if (now === undefined || normal(now, process.platform) !== normal(canonicalPath, process.platform)) return false
  return within(root, now)
}

/** The session's loaded skills and script run count; process state like the grant, for any session. */
export function skillState(sessionID: string): SkillState {
  const skills = registry().skills
  const value = skills.get(sessionID) ?? { loaded: new Set<string>(), runs: 0 }
  skills.set(sessionID, value)
  return value
}

/** The session was deleted: drop its grant, run scope, loaded skills, script run count and grant epoch. */
export function clearGrant(sessionID: string): void {
  const value = registry()
  value.grants.delete(sessionID)
  value.skills.delete(sessionID)
  value.scopes.delete(sessionID)
  value.epochs.delete(sessionID)
}

export function mode(sessionID: string): ApprovalMode {
  return registry().modes.get(sessionID) ?? "ask"
}

/** A permission resource inside the project: edit resources are Location-relative there, canonical outside. */
function insideProject(resource: string): boolean {
  if (resource === "" || resource === "*") return false
  if (resource.startsWith("/") || resource.startsWith("\\") || /^[A-Za-z]:/.test(resource)) return false
  return !resource.split(/[\\/]/).includes("..")
}

/**
 * The effect for one resource of a marked session, after the configured `deny` check.
 * `configured` is what the agent's own ruleset says for it (saved approvals are not used here).
 */
export function decide(
  sessionID: string,
  action: string,
  resource: string,
  configured: "allow" | "ask" | "deny",
  /** The request's metadata; `intent: "read"` marks an outside-folder check made for a read (tool/read.ts). */
  metadata?: Readonly<Record<string, unknown>>,
): "allow" | "ask" | "deny" {
  if (configured === "deny") return "deny"
  if (KEEP_ASKING.includes(action)) return "ask"
  const current = mode(sessionID)
  if (current === "all") return "allow"
  if (current === "edits" && action === "edit" && insideProject(resource)) return "allow"
  // The session's folder grant: reads and edits inside it run (an outside-folder resource is `<dir>/*`).
  if (
    current === "edits" &&
    GRANT_ACTIONS.includes(action) &&
    insideGrant(sessionID, action === "external_directory" ? resource.replace(/[\\/]\*$/, "") : resource)
  )
    return "allow"
  // The run scope (permission/run-scope.ts): the tool found the script an entry of the approved package and
  // the installed package unchanged, so it runs inside the run folder grant without asking.
  if (
    current === "edits" &&
    action === SKILL_SCRIPT_ACTION &&
    metadata?.scope === true &&
    typeof metadata.cwd === "string" &&
    insideGrant(sessionID, metadata.cwd)
  )
    return "allow"
  // A skill script the tool cleared for this grant (every path arg inside it, not an install script, under
  // the per-session cap: tool/run-skill-script.ts) runs; with no grant, or anything else, it asks below.
  if (
    current === "edits" &&
    action === SKILL_SCRIPT_ACTION &&
    metadata?.auto === true &&
    typeof metadata.cwd === "string" &&
    insideGrant(sessionID, metadata.cwd)
  )
    return "allow"
  // A configured allow for an outside folder (the skill roots, plugin/agent.ts) counts for reads only.
  if (current === "edits" && action === "external_directory" && configured === "allow" && metadata?.intent === "read")
    return "allow"
  // A disposable cloud sandbox (REDROB_SANDBOX=1): nothing in it outlives the run and only the
  // reviewed changes leave it, so edits, commands and outside folders run; clear wreckage still asks.
  if (current === "edits" && disposable() && SANDBOX_ACTIONS.includes(action))
    return action === "bash" && isSandboxDestructive(resource) ? "ask" : "allow"
  // Commands that only read (grep, cat, git status, ...) run as reads do (permission/readonly.ts).
  if (current === "edits" && action === "bash" && isReadOnlyCommand(resource)) return "allow"
  if (isDangerous(action)) return "ask"
  return configured
}

export function isMobile(sessionID: string): boolean {
  return registry().sessions.has(sessionID)
}

/** Replace the set of actions the transport classified as dangerous (from `GET /v1/apps` + MCP annotations). */
export function setDangerousActions(actions: Iterable<string>): void {
  const set = registry().dangerousActions
  set.clear()
  for (const action of actions) set.add(action)
}

export function isDangerous(action: string): boolean {
  if (AGENT_DANGEROUS_ACTIONS.includes(action)) return true
  if (registry().dangerousActions.has(action)) return true
  // An app tool the transport has not classified yet has no annotations as far as we know.
  if (action.startsWith("app:") || action.startsWith("app_")) return true
  return DANGEROUS_NAME.test(action)
}
