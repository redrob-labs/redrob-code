import { describe, expect, test } from "bun:test"
import { SessionEvent } from "@redrob-code/core/session/event"
import { EventManifest as SchemaEventManifest } from "@redrob-code/schema/event-manifest"
import { Todo } from "@/session/todo"
import { EventManifest } from "@/event-manifest"

describe("public event manifest", () => {
  test("contains every latest public wire type once", () => {
    expect(EventManifest.Definitions).toBe(SchemaEventManifest.Definitions)
    expect(EventManifest.Latest).toBe(SchemaEventManifest.Latest)
    expect(EventManifest.Durable).toBe(SchemaEventManifest.Durable)
    expect(EventManifest.Latest.size).toBe(94)
    expect(EventManifest.Latest.has("session.next.attachment")).toBe(true)
    expect(EventManifest.Latest.get("session.next.step.ended")).toBe(SessionEvent.Step.Ended)
    expect(EventManifest.Latest.get("todo.updated")).toBe(Todo.Event.Updated)
    expect(EventManifest.Latest.has("ide.installed")).toBe(false)
    expect(EventManifest.Latest.has("server.connected")).toBe(true)
    expect(EventManifest.Latest.has("global.disposed")).toBe(true)
    // PA-10's three, named rather than merely counted. The size above is a tripwire for an
    // accidental addition, and a bare bump would have satisfied it without saying what
    // arrived -- so the thing that moved the count asserts itself here.
    expect(EventManifest.Latest.has("browser.request.asked")).toBe(true)
    expect(EventManifest.Latest.has("browser.request.answered")).toBe(true)
    expect(EventManifest.Latest.has("browser.request.refused")).toBe(true)
    // The routine engine's one event (40a32d8719).
    expect(EventManifest.Latest.has("routine.updated")).toBe(true)
    // `/goal`'s state (session/goal.ts).
    expect(EventManifest.Latest.has("session.goal.updated")).toBe(true)
  })

  test("contains only the current step settlement versions", () => {
    expect(EventManifest.Durable.has("session.next.step.ended.1")).toBe(false)
    expect(EventManifest.Durable.get("session.next.step.ended.2")).toBe(SessionEvent.Step.Ended)
  })
})
