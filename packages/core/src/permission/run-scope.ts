export * as RunScope from "./run-scope"

/**
 * The run scope of one hand-off session (SPEC-P1-P5 v4, section 6.5): what the single grant on the
 * Chat card allows. A `run_skill_script` call runs without asking only when its script is an entry
 * of the scope and the installed package still matches the scope byte for byte: the complete file
 * set under the package root equals `files` (the manifest files plus the install-time entries
 * `.redrob-package.json`, `.redrob-version` and `.redrob-cert.json`), every file is a regular file
 * with its recorded SHA-256, and no entry is a link, junction or reparse point. Anything else asks.
 * Process state like the folder grant (permission/mobile.ts); cleared with it. Stubs only.
 */

/** Generated package files the install records with hashes of their installed bytes. */
export const INSTALL_ENTRIES: readonly string[] = [".redrob-package.json", ".redrob-version", ".redrob-cert.json"]

export type Scope = {
  readonly sessionId: string
  readonly skill: string
  readonly version: string
  /** Bare 64-hex archive digest the user approved. */
  readonly digest: string
  /** Canonical installed package root. */
  readonly root: string
  /** Entry points (package-relative, `/` separators) that run without asking. */
  readonly entries: ReadonlySet<string>
  /** Package-relative path (NFC, `/`, case-folded on Windows) to SHA-256 hex. */
  readonly files: ReadonlyMap<string, string>
}

/** Why a scoped run was refused; the call then asks as today. */
export type Mismatch =
  | { readonly reason: "no-scope" }
  | { readonly reason: "other-skill" }
  | { readonly reason: "install-script" }
  | { readonly reason: "not-entry"; readonly path: string }
  | { readonly reason: "missing"; readonly path: string }
  | { readonly reason: "extra"; readonly path: string }
  | { readonly reason: "hash"; readonly path: string }
  | { readonly reason: "type"; readonly path: string }

export type Check = { readonly ok: true } | { readonly ok: false; readonly mismatch: Mismatch }

const notImplemented = (name: string): never => {
  throw new Error(`RunScope.${name} is not implemented`)
}

/** Sets the session's scope (replacing an earlier one) and bumps its grant epoch. */
export function set(_scope: Scope): void {
  notImplemented("set")
}

/** The session's scope, if any. */
export function get(_sessionId: string): Scope | undefined {
  return notImplemented("get")
}

/** Drops the session's scope (with the folder grant). */
export function clear(_sessionId: string): void {
  notImplemented("clear")
}

/** The session's grant epoch: bumped by every folder grant and scope set. */
export function epoch(_sessionId: string): number {
  return notImplemented("epoch")
}

/** Re-reads the installed package and checks one script against the scope, just before a spawn. */
export function check(_sessionId: string, _skill: string, _script: string, _install: boolean): Check {
  return notImplemented("check")
}
