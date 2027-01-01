export * as MutationOrder from "./mutation-order"

import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect } from "effect"

/**
 * Same-file changes of one provider turn, in stream order (PLAN-CODE-SPEED-v4 E1).
 *
 * The runner starts every tool call of a turn as soon as it streams in, so ten `edit` calls on one
 * file used to read the same bytes in parallel and all but the first failed as stale. A call to one
 * of these tools reserves its place when its tool-call event arrives (before its fiber starts) and
 * runs after the previous `edit` or `write` on the same file has settled, so it reads what that
 * sibling left. The conditional commit in FileMutation still fails on any other change. Calls on
 * other files, and every other tool, stay parallel.
 *
 * A `run_skill_script` call is a barrier (PROGRAM-v5 C1): it runs after every `edit` or `write` that
 * streamed in before it has settled, whatever the file, so a model can write a file and run the
 * script that reads it in one turn. Generic: no skill or file knowledge.
 */
const TOOLS: ReadonlySet<string> = new Set(["edit", "write"])
const BARRIER = "run_skill_script"

/** Runs an effect in its reserved place. */
type Slot = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

const unordered: Slot = (effect) => effect

/** The `path` input of an ordered tool call, else undefined. */
const targetPath = (name: string, input: unknown) => {
  if (!TOOLS.has(name) || typeof input !== "object" || input === null) return undefined
  const value = (input as { readonly path?: unknown }).path
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * Queue key for a target: the real path of the file, else of its folder plus the name, else the
 * absolute path. Lower-cased on Windows, whose paths ignore case.
 */
const key = (directory: string, target: string) =>
  Effect.promise(async () => {
    const absolute = path.resolve(directory, target)
    const real =
      (await fs.realpath(absolute).catch(() => undefined)) ??
      (await fs
        .realpath(path.dirname(absolute))
        .then((folder) => path.join(folder, path.basename(absolute)))
        .catch(() => absolute))
    return process.platform === "win32" ? real.toLowerCase() : real
  })

/** One provider turn's queues. */
export const make = (directory: string) => {
  const tails = new Map<string, Deferred.Deferred<void>>()

  /** Reserve a place for a tool call now, in arrival order; run it later with the returned slot. */
  const reserve = (call: { readonly name: string; readonly input: unknown }) =>
    Effect.gen(function* () {
      if (call.name === BARRIER) {
        // Every mutation reserved so far, settled or not; later ones stay parallel to the script.
        const pending = [...tails.values()].map((tail) => Deferred.await(tail))
        if (pending.length === 0) return unordered
        const waitAll = Effect.all(pending, { discard: true })
        const slot: Slot = (effect) => waitAll.pipe(Effect.andThen(effect))
        return slot
      }
      const target = targetPath(call.name, call.input)
      if (target === undefined) return unordered
      const id = yield* key(directory, target)
      const previous = tails.get(id)
      const done = yield* Deferred.make<void>()
      tails.set(id, done)
      const waitPrevious = previous ? Deferred.await(previous) : Effect.void
      // Settled, failed or interrupted: the next call may start once this one AND everything
      // before it are done, so an interrupted call cannot let a later one overtake a running one.
      const release = Deferred.completeWith(done, waitPrevious)
      const slot: Slot = (effect) => waitPrevious.pipe(Effect.andThen(effect), Effect.ensuring(release))
      return slot
    })

  return { reserve }
}
