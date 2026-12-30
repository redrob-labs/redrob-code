export * as SkillActivation from "./activation"

import path from "path"
import { DateTime, Effect, Schema } from "effect"
import { AgentV2 } from "../agent"
import { EventV2 } from "../event"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { PermissionV2 } from "../permission"
import { MobileProfile } from "../permission/mobile"
import { PermissionSaved } from "../permission/saved"
import { SessionV2 } from "../session"
import { SessionEvent } from "../session/event"
import { SessionMessage } from "../session/message"
import { SessionStore } from "../session/store"
import { SkillV2 } from "../skill"

/**
 * Loading a skill into a session, shared by the skill tool (tool/skill.ts) and the hand-off preload
 * (SPEC-P1-P5 v4, section 6.6): find it, check the `skill` permission, record it as loaded for
 * run_skill_script, sample its files and build the model-facing text.
 */

const FILE_LIMIT = 10

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("SkillActivation.NotFoundError", {
  name: Schema.String,
}) {}

export const toModelOutput = (skill: SkillV2.Info, files: ReadonlyArray<string>) => {
  const directory = path.dirname(skill.location)
  return [
    `<skill_content name="${skill.name}">`,
    `# Skill: ${skill.name}`,
    "",
    skill.content.trim(),
    "",
    `Base directory for this skill: ${directory}`,
    "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
    "Note: file list is sampled.",
    "",
    "<skill_files>",
    ...files.map((file) => `<file>${file}</file>`),
    "</skill_files>",
    "</skill_content>",
  ].join("\n")
}

export type Loaded = { readonly name: string; readonly directory: string; readonly output: string }

type Input = {
  readonly name: string
  readonly sessionID: SessionV2.ID
  readonly agent?: PermissionV2.AssertInput["agent"]
  readonly source?: PermissionV2.AssertInput["source"]
}

/** The permission request a skill load makes. */
const request = (skill: SkillV2.Info, input: Input): PermissionV2.AssertInput => ({
  action: "skill",
  resources: [skill.name],
  save: [skill.name],
  sessionID: input.sessionID,
  agent: input.agent,
  source: input.source,
})

/** After the permission passed: mark the skill loaded and build its model text. */
const load = Effect.fnUntraced(function* (fs: FSUtil.Interface, skill: SkillV2.Info, sessionID: SessionV2.ID) {
  // run_skill_script runs only scripts of skills this session loaded (tool/run-skill-script.ts).
  MobileProfile.skillState(sessionID).loaded.add(skill.name)
  const directory = path.dirname(skill.location)
  const files =
    path.basename(skill.location) === "SKILL.md"
      ? (yield* fs.glob("**/*", { cwd: directory, absolute: true, include: "file", dot: true }))
          .filter((file) => path.basename(file) !== "SKILL.md")
          .toSorted()
          .slice(0, FILE_LIMIT)
      : []
  return { name: skill.name, directory, output: toModelOutput(skill, files) } satisfies Loaded
})

/** The skill tool's load: asks for the `skill` permission when the rules say so. */
export const activate = Effect.fn("SkillActivation.activate")(function* (
  services: {
    readonly skills: SkillV2.Interface
    readonly permission: PermissionV2.Interface
    readonly fs: FSUtil.Interface
  },
  input: Input,
) {
  const skill = (yield* services.skills.list()).find((item) => item.name === input.name)
  if (!skill) return yield* new NotFoundError({ name: input.name })
  yield* services.permission.assert(request(skill, input))
  return yield* load(services.fs, skill, input.sessionID)
})

/**
 * The hand-off preload: loads the skill without ever raising an ask, and on `allow` adds its model text to
 * the session as one synthetic message. An ask, a deny, a missing skill or any failure does nothing.
 * Returns whether the skill was loaded.
 */
export const preload = Effect.fn("SkillActivation.preload")(function* (input: {
  readonly sessionID: SessionV2.ID
  readonly name: string
}) {
  const skills = yield* SkillV2.Service
  const fs = yield* FSUtil.Service
  const events = yield* EventV2.Service
  const { evaluateInput } = PermissionV2.evaluateWith({
    location: yield* Location.Service,
    agents: yield* AgentV2.Service,
    sessions: yield* SessionStore.Service,
    saved: yield* PermissionSaved.Service,
  })
  return yield* Effect.gen(function* () {
    const skill = (yield* skills.list()).find((item) => item.name === input.name)
    if (!skill) return false
    if ((yield* evaluateInput(request(skill, input))).effect !== "allow") return false
    const loaded = yield* load(fs, skill, input.sessionID)
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID: input.sessionID,
      timestamp: yield* DateTime.now,
      messageID: SessionMessage.ID.create(),
      text: loaded.output,
    })
    return true
  }).pipe(Effect.catchCause(() => Effect.succeed(false)))
})

type Preloader = (input: { readonly sessionID: string; readonly name: string }) => Promise<boolean>

const KEY = Symbol.for("redrob.skill.preload")

/** Preloaders by location folder, registered by each location's skill tool (process state, like the grant). */
function preloaders(): Map<string, Preloader> {
  const holder = globalThis as unknown as Record<symbol, Map<string, Preloader> | undefined>
  return (holder[KEY] ??= new Map())
}

const folderKey = (directory: string) =>
  process.platform === "win32" ? path.resolve(directory).toLowerCase() : path.resolve(directory)

/** Registers the preload of one location folder; returns its removal. */
export function register(directory: string, preloader: Preloader): () => void {
  const map = preloaders()
  const id = folderKey(directory)
  map.set(id, preloader)
  return () => {
    if (map.get(id) === preloader) map.delete(id)
  }
}

/**
 * For plain-async callers in the daemon (the desk executor): runs `preload` in the location of `directory`
 * (the session's folder). False when that location has no skill tool yet or the preload did nothing.
 */
export function preloadAt(directory: string, input: { readonly sessionID: string; readonly name: string }) {
  const preloader = preloaders().get(folderKey(directory))
  return preloader ? preloader(input).catch(() => false) : Promise.resolve(false)
}
