export * as RunSkillScriptTool from "./run-skill-script"

import os from "os"
import path from "path"
import { spawnSync } from "child_process"
import { realpathSync, statSync } from "fs"
import { ToolFailure } from "@redrob-code/llm"
import { Duration, Effect, Layer, Schema } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { makeLocationNode } from "../effect/app-node"
import { Location } from "../location"
import { AppProcess } from "../process"
import { PermissionV2 } from "../permission"
import { MobileProfile } from "../permission/mobile"
import { RunScope } from "../permission/run-scope"
import { PositiveInt } from "../schema"
import { SkillV2 } from "../skill"
import { which } from "../util/which"
import { BashTool } from "./bash"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = MobileProfile.SKILL_SCRIPT_ACTION
export const MAX_ARGS = 32
export const MAX_ARG_CHARS = 1024
/** Runs per session that may go without asking; later runs ask (PLAN-SPEED-v3 S8). */
export const RUN_CAP = 40
/** Flags whose value the script writes: such a value may not point into the skill folder. */
const WRITE_FLAGS = new Set(["--out", "--output", "-o", "--save", "--write"])
/** Default and maximum, in seconds, apart from bash's: a build takes 60-100 s, a cold scan with stress about 600-720 s. */
export const DEFAULT_TIMEOUT_S = 900
export const MAX_TIMEOUT_S = 1_800

export const Input = Schema.Struct({
  skill: Schema.String.annotate({ description: "The name of a skill loaded with the skill tool" }),
  script: Schema.String.annotate({
    description: "The script's path under the skill's scripts/ folder, e.g. build.py or scripts/build.py",
  }),
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_ARG_CHARS)))
    .check(Schema.isMaxLength(MAX_ARGS))
    .pipe(Schema.optional)
    .annotate({ description: `Command-line arguments, at most ${MAX_ARGS}, each at most ${MAX_ARG_CHARS} characters` }),
  // An integer, as in bash: Schema.Number's JSON Schema has string branches, and the model sent "600".
  timeout: PositiveInt.pipe(Schema.optional).annotate({
    description: `Seconds before the run is stopped. Defaults to ${DEFAULT_TIMEOUT_S}; values above ${MAX_TIMEOUT_S} are clamped to it.`,
  }),
})

/** The run's time limit in ms: the default, or the asked seconds clamped to the maximum. */
export function timeoutMs(seconds?: number) {
  return Math.min(seconds ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S) * 1_000
}

/** Variable names a script never sees: the daemon's own password and anything that looks like a secret. */
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)/i

/** The daemon's environment without secrets, plus UTF-8 I/O and no bytecode; nothing the caller supplies. */
export function scriptEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source))
    if (value !== undefined && key !== "REDROB_SERVER_PASSWORD" && !SECRET_NAME.test(key)) env[key] = value
  env.PYTHONUTF8 = "1"
  // Child processes inherit it, so no `__pycache__` lands in the package and the scope check stays ok.
  env.PYTHONDONTWRITEBYTECODE = "1"
  return env
}

const StructuredOutput = Schema.Struct({
  exit: Schema.Number.pipe(Schema.optional),
  truncated: Schema.Boolean,
  timeout: Schema.Boolean.pipe(Schema.optional),
})

const Output = Schema.Struct({
  ...StructuredOutput.fields,
  stdout: Schema.String,
  stderr: Schema.String,
})
type Output = typeof Output.Type

export const description = [
  "Run one Python script that a loaded skill ships under its scripts/ folder, with no shell.",
  "The working folder is the run folder this session was granted (else the active Location); relative paths in args resolve from it.",
  "Every arg that is a path (or the value of --name=path) must stay inside the run folder, or inside the skill folder for reads. Write results into the run folder.",
  `At most ${MAX_ARGS} args of ${MAX_ARG_CHARS} characters each; pass long content in a file you write first. Unlike bash's millisecond timeout, this tool's \`timeout\` is in seconds (default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S}).`,
].join("\n")

const failure = (message: string) => new ToolFailure({ message })

/** What the `py` launcher lists as installed (`py -0p`), or "" when it cannot say. */
function launcherList(py: string): string {
  return spawnSync(py, ["-0p"], { encoding: "utf8", windowsHide: true, timeout: 5_000 }).stdout ?? ""
}

/** Cached interpreter found for real tool runs; a missing interpreter is probed again after installation. */
let chosenInterpreter: { command: string; args: string[] } | undefined

/**
 * The Python to run: on Windows the `py` launcher when installed, as `py -3.12` when it lists 3.12 (the
 * doctor's version), else `py -3` (newest 3.x, so a PC with 3.13 and 3.11 but no 3.12 works), else `python`,
 * else `python3`; POSIX tries `python3` first. On Windows only a real `.exe` counts: a `.cmd`/`.bat` shim
 * would put cmd.exe and its parsing back between us and the args.
 */
export function python(
  platform: NodeJS.Platform = process.platform,
  find: (cmd: string) => string | null = which,
  installed: (py: string) => string = launcherList,
) {
  const candidates: Array<[string, string[]]> =
    platform === "win32"
      ? [
          ["py", ["-3"]],
          ["python", []],
          ["python3", []],
        ]
      : [
          ["python3", []],
          ["python", []],
        ]
  for (const [command, args] of candidates) {
    const found = find(command)
    if (found && (platform !== "win32" || found.toLowerCase().endsWith(".exe")))
      return { command: found, args: command === "py" && /-(V:)?3\.12\b/.test(installed(found)) ? ["-3.12"] : args }
  }
  return { command: platform === "win32" ? "python" : "python3", args: [] }
}

function real(value: string): string | undefined {
  try {
    return realpathSync.native(value)
  } catch {
    return undefined
  }
}

/** The script under `<skill>/scripts/`, canonical, or why it is refused. */
export function scriptPath(skillRoot: string, script: string): { file: string; install: boolean } | string {
  const relative = script
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^scripts\//, "")
  const segments = relative.split("/")
  if (
    script.startsWith("/") ||
    script.startsWith("\\") ||
    script.includes(":") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..") ||
    !relative.endsWith(".py")
  )
    return `${script} is not a script of this skill: give a relative .py path under its scripts/ folder, without "..".`
  const scripts = real(path.join(skillRoot, "scripts"))
  const file = real(path.join(skillRoot, "scripts", ...segments))
  if (scripts === undefined || file === undefined || !statSync(file, { throwIfNoEntry: false })?.isFile())
    return `${script} is not a script of this skill: no such file under its scripts/ folder.`
  if (!MobileProfile.within(scripts, file)) return `${script} leaves the skill's scripts/ folder through a link.`
  const canonicalSegments = path.relative(scripts, file).split(path.sep)
  return { file, install: canonicalSegments[0]?.toLowerCase() === "install" }
}

/** An arg the path rule checks: it has a separator or starts with `.`, `~` or a drive letter. */
const looksLikePath = (value: string) => /[\\/]/.test(value) || /^[.~]/.test(value) || /^[A-Za-z]:/.test(value)

/** The absolute path an arg names, or why it is refused (UNC, device, drive-relative, `~user`, file URL). */
export function argPath(value: string, cwd: string, home = os.homedir()): string | { error: string } {
  if (/^[\\/]{2}/.test(value))
    return { error: "UNC and device paths (\\\\server\\share, \\\\?\\, \\\\.\\) are not allowed" }
  if (/^[A-Za-z]:(?![\\/])/.test(value))
    return { error: "drive-relative paths (C:file) are not allowed; use a full path" }
  if (/^file:/i.test(value)) return { error: "file: URLs are not allowed; pass a path" }
  if (value === "~" || /^~[\\/]/.test(value)) return path.resolve(home, value.slice(2))
  if (value.startsWith("~")) return { error: "~user paths are not allowed" }
  return path.resolve(cwd, value)
}

/**
 * Check every path-like arg (and the value after `--name=`) against the folders it may name: the grant (or
 * `base` without one), or the skill folder for reads. Returns the first refusal the model can act on.
 */
export function checkArgs(
  args: ReadonlyArray<string>,
  input: { readonly cwd: string; readonly skillRoot: string; readonly inside: (canonical: string) => boolean },
): string | undefined {
  for (const [index, arg] of args.entries()) {
    const match = /^(--?[A-Za-z0-9][\w-]*)=([\s\S]*)$/.exec(arg)
    const previous = index > 0 ? args[index - 1]! : ""
    const flag = match?.[1] ?? (previous.startsWith("-") && !previous.includes("=") ? previous : undefined)
    const value = match ? match[2]! : arg
    if (!looksLikePath(value)) continue
    const target = argPath(value, input.cwd)
    if (typeof target !== "string") return `Argument ${index + 1} (${arg}): ${target.error}.`
    const canonical = MobileProfile.canonicalNow(target)
    if (canonical === undefined) return `Argument ${index + 1} (${arg}) is not a usable path.`
    if (input.inside(canonical)) continue
    if (MobileProfile.within(input.skillRoot, canonical)) {
      if (flag !== undefined && WRITE_FLAGS.has(flag))
        return `Argument ${index + 1} (${arg}) writes into the skill folder; write into the run folder ${input.cwd} instead.`
      continue
    }
    return `Argument ${index + 1} (${arg}) is outside the run folder ${input.cwd}; use a path inside it.`
  }
  return undefined
}

const isTimeout = (error: AppProcess.AppProcessError) =>
  error.cause instanceof Error && error.cause.message === "Timed out"

const text = (buffer: Buffer, truncated: boolean) =>
  buffer.toString("utf8") + (truncated ? "\n\n[output capture truncated at the in-memory safety limit]" : "")

const modelOutput = (output: Output) =>
  [
    output.stdout && `stdout:\n${output.stdout}`,
    output.stderr && `stderr:\n${output.stderr}`,
    output.timeout ? "Script timed out before completion." : `Script exited with code ${output.exit}.`,
  ]
    .filter(Boolean)
    .join("\n\n")

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const location = yield* Location.Service
    const skills = yield* SkillV2.Service
    const appProcess = yield* AppProcess.Service
    const permission = yield* PermissionV2.Service

    yield* tools
      .register({
        [name]: Tool.make({
          description,
          input: Input,
          output: Output,
          structured: StructuredOutput,
          toStructuredOutput: ({ output }) => ({
            truncated: output.truncated,
            ...(output.exit === undefined ? {} : { exit: output.exit }),
            ...(output.timeout === undefined ? {} : { timeout: output.timeout }),
          }),
          toModelOutput: ({ output }) => [{ type: "text", text: modelOutput(output) }],
          execute: (input, context) =>
            Effect.gen(function* () {
              // A hand-off session's run scope (permission/run-scope.ts) names the installed package root the
              // scripts run from, whatever folder the skill list resolved the name to (PROGRAM-v6 H1 item 4).
              const runScope = RunScope.get(context.sessionID)
              const scopeRoot = runScope?.skill === input.skill ? runScope.root : undefined
              const listed = (yield* skills.list()).find((item) => item.name === input.skill)
              const located = scopeRoot === undefined ? listed?.location : path.join(scopeRoot, "SKILL.md")
              // Runs and loaded skills last as long as the daemon or the session, like the grant.
              const state = MobileProfile.skillState(context.sessionID)
              if (located === undefined || path.basename(located) !== "SKILL.md" || !state.loaded.has(input.skill))
                return yield* failure(
                  `${input.skill} is not a loaded skill with scripts. Load it with the skill tool first.`,
                )
              const skillRoot = real(path.dirname(located))
              if (skillRoot === undefined) return yield* failure(`The folder of skill ${input.skill} is missing.`)
              const script = scriptPath(skillRoot, input.script)
              if (typeof script === "string") return yield* failure(script)

              const grant = MobileProfile.grantRoot(context.sessionID)
              const cwd = grant ?? real(location.directory) ?? location.directory
              const args = input.args ?? []
              const refused = checkArgs(args, {
                cwd,
                skillRoot,
                inside: (canonical) =>
                  grant
                    ? MobileProfile.insideGrant(context.sessionID, canonical)
                    : MobileProfile.within(cwd, canonical),
              })
              if (refused) return yield* failure(refused)

              const count = state.runs++
              const resource = `${input.skill}/scripts/${path.relative(path.join(skillRoot, "scripts"), script.file).replaceAll("\\", "/")}`
              // A hand-off session's run scope replaces the run cap: only an entry of the approved package,
              // installed unchanged at the scope's root, runs without asking; anything else in that session
              // asks. The package is re-read here, just before the spawn.
              const scoped =
                runScope !== undefined &&
                count < runScope.maxScriptRuns &&
                RunScope.key(runScope.root) === RunScope.key(skillRoot) &&
                RunScope.check(
                  context.sessionID,
                  input.skill,
                  path.relative(skillRoot, script.file).replaceAll("\\", "/"),
                  script.install,
                ).ok
              yield* permission
                .assert({
                  action: name,
                  resources: [resource],
                  save: [resource],
                  metadata: {
                    skill: input.skill,
                    args,
                    cwd,
                    install: script.install,
                    auto: runScope === undefined && !script.install && count < RUN_CAP,
                    scope: scoped,
                  },
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                })
                .pipe(
                  Effect.onError(() => Effect.sync(() => state.runs--)),
                  Effect.mapError(() => failure(`Permission to run ${resource} was not given.`)),
                )

              const resolvedInterpreter = chosenInterpreter ?? python()
              if (path.isAbsolute(resolvedInterpreter.command)) chosenInterpreter = resolvedInterpreter
              const interpreter = resolvedInterpreter
              const command = ChildProcess.make(
                interpreter.command,
                [...interpreter.args, "-B", script.file, ...args],
                {
                  cwd,
                  env: scriptEnv(),
                  extendEnv: false,
                  stdin: "ignore",
                  detached: process.platform !== "win32",
                  forceKillAfter: Duration.seconds(3),
                },
              )
              const result = yield* appProcess
                .run(command, {
                  timeout: Duration.millis(timeoutMs(input.timeout)),
                  maxOutputBytes: BashTool.MAX_CAPTURE_BYTES,
                  maxErrorBytes: BashTool.MAX_CAPTURE_BYTES,
                })
                .pipe(
                  Effect.catchTag("AppProcessError", (error) =>
                    isTimeout(error)
                      ? Effect.succeed({ timedOut: error })
                      : Effect.fail(failure(`Unable to run ${resource}: ${error.message}`)),
                  ),
                )
              if ("timedOut" in result)
                return {
                  stdout: result.timedOut.stdout ?? "",
                  stderr: result.timedOut.stderr ?? "",
                  truncated: false,
                  timeout: true,
                } satisfies Output
              return {
                exit: result.exitCode,
                stdout: text(result.stdout, result.stdoutTruncated),
                stderr: text(result.stderr, result.stderrTruncated),
                truncated: result.stdoutTruncated || result.stderrTruncated,
              } satisfies Output
            }),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/run-skill-script",
  layer,
  deps: () => [ToolRegistry.node, Location.node, SkillV2.node, AppProcess.node, PermissionV2.node],
})
