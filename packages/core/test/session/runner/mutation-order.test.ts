import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Deferred, Effect, Fiber } from "effect"
import { MutationOrder } from "../../../src/session/runner/mutation-order"

/** A write that lands after `gate` opens, and a script that reads what it left. */
describe("MutationOrder barrier", () => {
  test("run_skill_script waits for every earlier write and edit in the turn", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mo-"))
    try {
      const file = path.join(dir, "brief.json")
      const seen: string[] = []
      await Effect.runPromise(
        Effect.gen(function* () {
          const order = MutationOrder.make(dir)
          const gate = yield* Deferred.make<void>()
          const write = yield* order.reserve({ name: "write", input: { path: "brief.json" } })
          const edit = yield* order.reserve({ name: "edit", input: { path: "other.txt" } })
          const run = yield* order.reserve({ name: "run_skill_script", input: { skill: "kbd", script: "run.py" } })
          const later = yield* order.reserve({ name: "write", input: { path: "late.txt" } })

          const writing = yield* write(
            Deferred.await(gate).pipe(
              Effect.andThen(Effect.promise(() => Bun.write(file, '{"pages":5}'))),
              Effect.tap(() => Effect.sync(() => seen.push("write"))),
            ),
          ).pipe(Effect.forkScoped)
          const editing = yield* edit(
            Deferred.await(gate).pipe(Effect.tap(() => Effect.sync(() => seen.push("edit")))),
          ).pipe(Effect.forkScoped)
          const running = yield* run(
            Effect.promise(() => readFile(file, "utf8")).pipe(Effect.tap(() => Effect.sync(() => seen.push("run")))),
          ).pipe(Effect.forkScoped)
          // A mutation reserved after the script does not hold it up.
          const late = yield* later(Effect.sync(() => seen.push("late"))).pipe(Effect.forkScoped)
          yield* Fiber.join(late)
          expect(seen).toEqual(["late"])

          yield* Deferred.succeed(gate, undefined)
          const text = yield* Fiber.join(running)
          yield* Fiber.join(writing)
          yield* Fiber.join(editing)
          expect(text).toBe('{"pages":5}')
          expect(seen.indexOf("run")).toBeGreaterThan(seen.indexOf("write"))
          expect(seen.indexOf("run")).toBeGreaterThan(seen.indexOf("edit"))
        }).pipe(Effect.scoped),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("a script with no earlier mutation runs at once", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mo-"))
    try {
      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const order = MutationOrder.make(dir)
          const run = yield* order.reserve({ name: "run_skill_script", input: {} })
          return yield* run(Effect.succeed("ran"))
        }),
      )
      expect(out).toBe("ran")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
