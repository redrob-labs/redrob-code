export * as SessionGoal from "./session-goal"

import { Schema } from "effect"
import { define, inventory } from "./event"
import { NonNegativeInt, optional } from "./schema"
import { SessionID } from "./session-id"

/** `/goal`'s state for one session, after upstream opencode's `Goal.State` (#59437). */
export const Status = Schema.Literals(["active", "paused", "complete"]).annotate({ identifier: "SessionGoalStatus" })
export type Status = typeof Status.Type

export const Info = Schema.Struct({
  id: Schema.String,
  sessionID: SessionID,
  objective: Schema.String,
  status: Status,
  /** Why the goal last changed: the reviewer's reason, or what paused it. */
  reason: optional(Schema.String),
  /** Continuations sent since the goal was set or last resumed. */
  rounds: NonNegativeInt,
  maxRounds: NonNegativeInt,
  /** Rounds in a row without progress: no tool calls, or the same reason as the round before. */
  stalls: NonNegativeInt,
  /** The engine process that armed the goal; another one finds it paused. */
  boot: Schema.String,
  time: Schema.Struct({ updated: NonNegativeInt }),
}).annotate({ identifier: "SessionGoal" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

const Updated = define({
  type: "session.goal.updated",
  schema: {
    sessionID: SessionID,
    goal: Schema.NullOr(Info),
  },
})
export const Event = { Updated, Definitions: inventory(Updated) }
