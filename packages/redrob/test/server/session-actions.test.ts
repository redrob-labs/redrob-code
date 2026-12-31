import { afterEach, describe, expect, mock } from "bun:test"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { Effect, Exit, Layer } from "effect"
import { Session as SessionNs } from "@/session/session"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, request, requestInDirectory } from "./httpapi-layer"

const it = testEffect(Layer.mergeAll(LayerNode.compile(SessionNs.node), httpApiLayer))

afterEach(async () => {
  mock.restore()
  await disposeAllInstances()
})

describe("session action routes", () => {
  it.instance(
    "session routes expose metadata on create, update, get, and fork",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "Content-Type": "application/json" }

        const created = yield* requestInDirectory("/session", test.directory, {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "meta-session",
            metadata: { source: "sdk", trace: { id: "abc" } },
          }),
        })
        expect(created.status).toBe(200)

        const session = (yield* created.json) as SessionNs.Info
        expect(session.metadata).toEqual({ source: "sdk", trace: { id: "abc" } })

        const updated = yield* requestInDirectory(`/session/${session.id}`, test.directory, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ metadata: { source: "sdk", trace: { id: "def" }, tags: ["one"] } }),
        })
        expect(updated.status).toBe(200)

        const next = (yield* updated.json) as SessionNs.Info
        expect(next.metadata).toEqual({ source: "sdk", trace: { id: "def" }, tags: ["one"] })

        const fetched = yield* requestInDirectory(`/session/${session.id}`, test.directory)
        expect(fetched.status).toBe(200)
        expect(((yield* fetched.json) as SessionNs.Info).metadata).toEqual(next.metadata)

        const forked = yield* requestInDirectory(`/session/${session.id}/fork`, test.directory, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        })
        expect(forked.status).toBe(200)

        const fork = (yield* forked.json) as SessionNs.Info
        expect(fork.metadata).toEqual(next.metadata)

        const reset = yield* requestInDirectory(`/session/${session.id}`, test.directory, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ metadata: {} }),
        })
        expect(reset.status).toBe(200)
        expect(((yield* reset.json) as SessionNs.Info).metadata).toEqual({})

        yield* SessionNs.Service.use((svc) => svc.remove(fork.id).pipe(Effect.ignore))
        yield* SessionNs.Service.use((svc) => svc.remove(session.id).pipe(Effect.ignore))
      }),
    { git: true },
  )

  it.instance(
    "hand-off run metadata is kept by the desk's create and cannot change",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "Content-Type": "application/json" }
        const redrob = { runId: "run-1", skill: "kbd", effort: "high" }

        // The desk executor's create (desk/executor.ts): the folder in the query, the run fields in the body.
        const created = yield* request(`/session?directory=${encodeURIComponent(test.directory)}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ metadata: { redrob } }),
        })
        expect(created.status).toBe(200)
        const session = (yield* created.json) as SessionNs.Info
        expect(session.metadata).toEqual({ redrob })
        expect(session.directory).toBe(test.directory)

        // Other metadata may change around the run fields.
        const kept = yield* requestInDirectory(`/session/${session.id}`, test.directory, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ metadata: { redrob, tag: "x" } }),
        })
        expect(kept.status).toBe(200)

        // Changing or removing a run field is refused and changes nothing.
        const exit = yield* SessionNs.Service.use((svc) =>
          svc.setMetadata({ sessionID: session.id, metadata: { redrob: { ...redrob, effort: "low" } } }),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain(
          "Session metadata field redrob.effort cannot change",
        )
        for (const next of [
          { ...redrob, effort: "low" },
          { runId: "run-1", skill: "kbd" },
          { ...redrob, skill: "other" },
        ]) {
          const refused = yield* requestInDirectory(`/session/${session.id}`, test.directory, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ title: "renamed", metadata: { redrob: next } }),
          })
          expect(refused.status).toBe(400)
        }
        const fetched = yield* requestInDirectory(`/session/${session.id}`, test.directory)
        const unchanged = (yield* fetched.json) as SessionNs.Info
        expect(unchanged.metadata).toEqual({ redrob, tag: "x" })
        expect(unchanged.title).toBe(session.title)

        yield* SessionNs.Service.use((svc) => svc.remove(session.id).pipe(Effect.ignore))
      }),
    { git: true },
  )

  it.instance(
    "abort route returns success",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* Effect.acquireRelease(SessionNs.use.create({}), (created) =>
          SessionNs.use.remove(created.id).pipe(Effect.ignore),
        )

        const res = yield* requestInDirectory(`/session/${session.id}/abort`, test.directory, { method: "POST" })

        expect(res.status).toBe(200)
        expect(yield* res.json).toBe(true)
      }),
    { git: true },
  )

  it.instance(
    "experimental background route is a no-op without synchronous subagents",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* Effect.acquireRelease(SessionNs.use.create({}), (created) =>
          SessionNs.use.remove(created.id).pipe(Effect.ignore),
        )

        const res = yield* requestInDirectory(`/experimental/session/${session.id}/background`, test.directory, {
          method: "POST",
        })

        expect(res.status).toBe(200)
        expect(yield* res.json).toBe(false)
      }),
    { git: true },
  )
})
