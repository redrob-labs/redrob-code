// `redrob serve --register` must write the daemon folder's redrob.json at start (PLAN-CODE-SPEED-v4 E2).
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { cliIt } from "../lib/cli-process"

describe("redrob serve --register (subprocess)", () => {
  cliIt.live(
    "writes snapshots off into the daemon folder at start",
    ({ redrob, home }) =>
      Effect.gen(function* () {
        // A file where the run directory should be makes registration fail, so the daemon exits
        // right after start without writing a record, repairing autostart or starting channels.
        const run = path.join(home, "run-blocked")
        yield* Effect.promise(() => fs.writeFile(run, ""))
        const result = yield* redrob.spawn(["serve", "--register", "--port", "0"], { env: { REDROB_RUN_DIR: run } })
        redrob.expectExit(result, 0, "serve --register")
        const file = path.join(home, ".local/share", "redrob", "daemon", "redrob.json")
        const config = yield* Effect.promise(() => fs.readFile(file, "utf8"))
        expect(JSON.parse(config)).toEqual({ snapshots: false })
      }),
    60_000,
  )
})
