import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { FileMutation } from "@redrob-code/core/file-mutation"
import { FSUtil } from "@redrob-code/core/fs-util"
import { Location } from "@redrob-code/core/location"
import { LocationMutation } from "@redrob-code/core/location-mutation"
import { PermissionV2 } from "@redrob-code/core/permission"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { MutationOrder } from "@redrob-code/core/session/runner/mutation-order"
import { ToolRegistry } from "@redrob-code/core/tool/registry"
import { ToolOutputStore } from "@redrob-code/core/tool-output-store"
import { EditTool } from "@redrob-code/core/tool/edit"
import { WriteTool } from "@redrob-code/core/tool/write"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { settleTool, toolIdentity } from "./lib/tool"

const it = testEffect(Layer.empty)

/** Runs after each file read the edit tool makes, to simulate a change from outside the turn. */
let afterRead = (_target: string, _content: Uint8Array): Effect.Effect<void> => Effect.void

const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: () => Effect.void,
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)

const filesystem = Layer.effect(
  FSUtil.Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    return FSUtil.Service.of({
      ...fs,
      readFile: (target) =>
        fs.readFile(target).pipe(Effect.tap((content) => Effect.suspend(() => afterRead(target, content)))),
    })
  }),
).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))

type Call =
  | { readonly name: "edit"; readonly input: typeof EditTool.Input.Type }
  | { readonly name: "write"; readonly input: typeof WriteTool.Input.Type }

const withTools = <A, E>(directory: string, body: (registry: ToolRegistry.Interface) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* body(yield* ToolRegistry.Service)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([
          ToolRegistry.node,
          ToolRegistry.toolsNode,
          LocationMutation.node,
          FileMutation.node,
          EditTool.node,
          WriteTool.node,
        ]),
        [
          [FSUtil.node, filesystem],
          [
            Location.node,
            Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
          ],
          [PermissionV2.node, permission],
          [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        ],
      ),
    ),
  )

/**
 * What the runner does with one provider turn: every call reserves its place as it arrives, then
 * all calls run at once on their own fibers. Returns each call's model-facing result text.
 */
const turn = (
  registry: ToolRegistry.Interface,
  directory: string,
  calls: ReadonlyArray<Call & { readonly id?: string }>,
  sessionID = SessionV2.ID.make("ses_mutation_order_a"),
) =>
  Effect.gen(function* () {
    const order = MutationOrder.make(directory)
    const fibers: Fiber.Fiber<string, unknown>[] = []
    for (const [index, item] of calls.entries()) {
      const slot = yield* order.reserve(item)
      const settle = settleTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: item.id ?? `call-${index}`, name: item.name, input: item.input },
      }).pipe(Effect.map((settled) => JSON.stringify(settled.result)))
      fibers.push(yield* Effect.forkChild(slot(settle)))
    }
    return yield* Fiber.joinAll(fibers)
  })

const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))

const inTemp = <A, E>(body: (directory: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => {
      afterRead = () => Effect.void
      return body(tmp.path)
    },
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

describe("MutationOrder", () => {
  it.live("ten edits of one file apply in stream order", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const file = path.join(directory, "a.txt")
        yield* Effect.promise(() => fs.writeFile(file, "step0\n"))
        const results = yield* withTools(directory, (registry) =>
          turn(
            registry,
            directory,
            Array.from({ length: 10 }, (_, index) => ({
              name: "edit" as const,
              input: { path: "a.txt", oldString: `step${index}\n`, newString: `step${index + 1}\n` },
            })),
          ),
        )
        expect(results.every((result) => result.includes("Edited file successfully"))).toBe(true)
        expect(yield* read(file)).toBe("step10\n")
      }),
    ),
  )

  it.live("write then edit on one file", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const file = path.join(directory, "new.txt")
        const results = yield* withTools(directory, (registry) =>
          turn(registry, directory, [
            { name: "write", input: { path: "new.txt", content: "alpha\n" } },
            { name: "edit", input: { path: path.join(directory, "new.txt"), oldString: "alpha", newString: "beta" } },
          ]),
        )
        expect(results[0]).toContain("Created file successfully")
        expect(results[1]).toContain("Edited file successfully")
        expect(yield* read(file)).toBe("beta\n")
      }),
    ),
  )

  it.live("an outside write between read and commit keeps the outside bytes and fails", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const file = path.join(directory, "a.txt")
        yield* Effect.promise(() => fs.writeFile(file, "one two\n"))
        let saved = false
        afterRead = (_target, content) =>
          Effect.suspend(() => {
            // The second edit reads what the first left; someone else saves the file before it commits.
            if (saved || new TextDecoder().decode(content) !== "1 two\n") return Effect.void
            saved = true
            return Effect.promise(() => fs.writeFile(file, "outside\n"))
          })
        const results = yield* withTools(directory, (registry) =>
          turn(registry, directory, [
            { name: "edit", input: { path: "a.txt", oldString: "one", newString: "1" } },
            { name: "edit", input: { path: "a.txt", oldString: "two", newString: "2" } },
          ]),
        )
        expect(results[0]).toContain("Edited file successfully")
        expect(results[1]).toContain("File changed after permission approval")
        expect(yield* read(file)).toBe("outside\n")
      }),
    ),
  )

  it.live("an earlier edit that removes a later edit's oldString fails the later one", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const file = path.join(directory, "a.txt")
        yield* Effect.promise(() => fs.writeFile(file, "x y\n"))
        const results = yield* withTools(directory, (registry) =>
          turn(registry, directory, [
            { name: "edit", input: { path: "a.txt", oldString: "y", newString: "z" } },
            { name: "edit", input: { path: "a.txt", oldString: "y", newString: "w" } },
          ]),
        )
        expect(results[0]).toContain("Edited file successfully")
        expect(results[1]).toContain("Could not find oldString")
        expect(yield* read(file)).toBe("x z\n")
      }),
    ),
  )

  it.live("duplicate or reordered call ids keep arrival order", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const file = path.join(directory, "a.txt")
        yield* Effect.promise(() => fs.writeFile(file, "a\n"))
        yield* withTools(directory, (registry) =>
          turn(registry, directory, [
            { id: "call-9", name: "edit", input: { path: "a.txt", oldString: "a", newString: "b" } },
            { id: "call-1", name: "edit", input: { path: "./a.txt", oldString: "b", newString: "c" } },
            { id: "call-1", name: "edit", input: { path: "a.txt", oldString: "c", newString: "d" } },
          ]),
        )
        expect(yield* read(file)).toBe("d\n")
      }),
    ),
  )

  it.live("different files and other tools stay parallel", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const order = MutationOrder.make(directory)
        const gate = yield* Deferred.make<void>()
        const first = yield* order.reserve({ name: "edit", input: { path: "a.txt" } })
        const other = yield* order.reserve({ name: "write", input: { path: "b.txt" } })
        const read = yield* order.reserve({ name: "read", input: { path: "a.txt" } })
        const blocked = yield* Effect.forkChild(first(Deferred.await(gate)))
        expect(yield* other(Effect.succeed("b"))).toBe("b")
        expect(yield* read(Effect.succeed("read"))).toBe("read")
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(blocked)
      }),
    ),
  )

  it.live("cancellation releases the queue without letting a later call overtake", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const order = MutationOrder.make(directory)
        const target = { name: "edit", input: { path: "a.txt" } }
        const gate = yield* Deferred.make<void>()
        const ran: string[] = []
        const first = yield* order.reserve(target)
        const second = yield* order.reserve(target)
        const third = yield* order.reserve({ name: "write", input: { path: path.join(directory, "a.txt") } })
        const one = yield* Effect.forkChild(
          first(Deferred.await(gate).pipe(Effect.andThen(Effect.sync(() => ran.push("1"))))),
        )
        const two = yield* Effect.forkChild(second(Effect.sync(() => ran.push("2"))))
        const three = yield* Effect.forkChild(third(Effect.sync(() => ran.push("3"))))
        yield* Effect.yieldNow
        // The second call is cancelled while it waits: the third must still wait for the first.
        yield* Fiber.interrupt(two)
        yield* Effect.yieldNow
        expect(ran).toEqual([])
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(one)
        yield* Fiber.join(three)
        expect(ran).toEqual(["1", "3"])

        // A running call that is cancelled lets the next one start.
        const blocked = yield* order.reserve(target)
        const next = yield* order.reserve(target)
        const hung = yield* Effect.forkChild(blocked(Effect.never))
        const after = yield* Effect.forkChild(next(Effect.succeed("next")))
        yield* Effect.yieldNow
        yield* Fiber.interrupt(hung)
        expect(yield* Fiber.join(after)).toBe("next")
      }),
    ),
  )

  it.live("two sessions editing one file never lose an update", () =>
    inTemp((directory) =>
      Effect.gen(function* () {
        const file = path.join(directory, "a.txt")
        yield* Effect.promise(() => fs.writeFile(file, "left right\n"))
        const [left, right] = yield* withTools(directory, (registry) =>
          Effect.all(
            [
              turn(
                registry,
                directory,
                [{ name: "edit", input: { path: "a.txt", oldString: "left", newString: "L" } }],
                SessionV2.ID.make("ses_mutation_order_a"),
              ),
              turn(
                registry,
                directory,
                [{ name: "edit", input: { path: "a.txt", oldString: "right", newString: "R" } }],
                SessionV2.ID.make("ses_mutation_order_b"),
              ),
            ],
            { concurrency: "unbounded" },
          ),
        )
        const content = yield* read(file)
        const outcomes = [
          { result: left![0]!, applied: content.includes("L") },
          { result: right![0]!, applied: content.includes("R") },
        ]
        for (const outcome of outcomes) {
          // Each call either landed in the file or failed as stale; a success is never overwritten.
          if (outcome.result.includes("Edited file successfully")) expect(outcome.applied).toBe(true)
          else expect(outcome.result).toContain("File changed after permission approval")
        }
        expect(outcomes.some((outcome) => outcome.applied)).toBe(true)
      }),
    ),
  )
})
