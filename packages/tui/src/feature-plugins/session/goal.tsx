import type { TuiPlugin, TuiPluginApi } from "@redrob-code/plugin/tui"
import type { SessionGoal } from "@redrob-labs/sdk/v2"
import { createEffect, createSignal, on, onCleanup, Show } from "solid-js"

import type { BuiltinTuiPlugin } from "../builtins"
import { kvTranslator } from "../../i18n"

const id = "internal:goal"

/**
 * The goal `/goal` set on a session, under the prompt (after upstream opencode's prompt/goal.tsx, #59437).
 * Its continuations are hidden from the transcript, so this is where a running goal shows. Fetched when the
 * session changes, kept current from `session.goal.updated`. Selecting it opens pause / resume / clear.
 */
function GoalStatus(props: { api: TuiPluginApi; sessionID: string }) {
  const [goal, setGoal] = createSignal<SessionGoal>()
  // A change that arrives while a fetch is in flight is newer than its reply.
  let turn = 0
  createEffect(
    on(
      () => props.sessionID,
      (sessionID) => {
        setGoal(undefined)
        const current = ++turn
        void props.api.client.session.goal({ sessionID }).then(
          (result) => {
            if (current === turn) setGoal(result.data ?? undefined)
          },
          () => undefined,
        )
      },
    ),
  )
  onCleanup(
    props.api.event.on("session.goal.updated", (event) => {
      if (event.properties.sessionID !== props.sessionID) return
      turn++
      setGoal(event.properties.goal ?? undefined)
    }),
  )

  const t = () => kvTranslator(props.api.kv)
  const theme = () => props.api.theme.current
  const color = (current: SessionGoal) =>
    current.status === "paused" ? theme().warning : current.status === "complete" ? theme().success : theme().textMuted
  const label = (current: SessionGoal) => t().t(`goal.label.${current.status}`)

  const run = (sessionID: string, control: "pause" | "resume" | "clear") =>
    props.api.client.session
      .command({ sessionID, command: "goal", arguments: control }, { throwOnError: true })
      .catch((error: unknown) =>
        props.api.ui.toast({
          title: t().t("goal.failed.title"),
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        }),
      )

  const open = (current: SessionGoal) => {
    const actions = [
      ...(current.status === "active" ? [{ title: t().t("goal.action.pause"), value: "pause" as const }] : []),
      ...(current.status === "paused" ? [{ title: t().t("goal.action.resume"), value: "resume" as const }] : []),
      { title: t().t("goal.action.clear"), value: "clear" as const },
    ]
    props.api.ui.dialog.replace(() => (
      <props.api.ui.DialogSelect
        title={[t().t("goal.dialog.title"), current.objective, current.reason].filter(Boolean).join("\n")}
        options={actions}
        skipFilter
        onSelect={(option) => {
          props.api.ui.dialog.clear()
          void run(props.sessionID, option.value)
        }}
      />
    ))
  }

  return (
    <Show when={goal()}>
      {(current) => (
        <box flexShrink={0} onMouseUp={() => open(current())}>
          <text fg={color(current())} wrapMode="none">
            ◎ {label(current())}
          </text>
        </box>
      )}
    </Show>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 100,
    slots: {
      session_prompt_right(_ctx, props) {
        return <GoalStatus api={api} sessionID={props.session_id} />
      },
    },
  })
}

const plugin: BuiltinTuiPlugin = {
  id,
  tui,
}

export default plugin
