/**
 * The model a hand-off run is created with (PROGRAM-v6 A4 M1). A skill may name a Console model in its verified
 * package manifest (`runModel`, the packer's copy of SKILL.md `metadata.run_model`). It is used only when the
 * Console listing this engine holds offers it with non-zero input and output prices, each at or below the
 * default model's, and every context tier priced at or below the default's; anything else is the default.
 */
import { CONSOLE_MODEL_ID } from "@redrob-code/core/plugin/provider/redrob-constants"

/** Per-million-token rates of one model or tier, as the engine's catalog projects the Console listing. */
export type Rates = {
  readonly input: number
  readonly output: number
  /** Cache rates, ignored only when neither model publishes them (the listing has none today). */
  readonly cache_read?: number | undefined
  readonly cache_write?: number | undefined
}

export type ModelPrice = Rates & {
  readonly tiers?: undefined | ReadonlyArray<Rates & { readonly tier: { readonly type: string; readonly size: number } }>
}

/** The Console listing by model id. */
export type ModelPrices = Readonly<Record<string, ModelPrice>>

const priced = (value: number | undefined): value is number => typeof value === "number" && value > 0

/** A candidate rate is acceptable when it is priced and no higher than the default's rate for the same thing. */
const within = (candidate: number | undefined, reference: number | undefined) =>
  priced(candidate) && priced(reference) && candidate <= reference

/** Input and output must both be priced and within; a cache rate either side publishes must be priced and within. */
const cheaper = (candidate: Rates, reference: Rates) =>
  within(candidate.input, reference.input) &&
  within(candidate.output, reference.output) &&
  ((candidate.cache_read === undefined && reference.cache_read === undefined) ||
    within(candidate.cache_read, reference.cache_read)) &&
  ((candidate.cache_write === undefined && reference.cache_write === undefined) ||
    within(candidate.cache_write, reference.cache_write))

/** The rates for `size` tokens of context: the largest context tier below it, else the base rates. */
const at = (model: ModelPrice, size: number): Rates =>
  model.tiers
    ?.filter((row) => row.tier.type === "context" && size > row.tier.size)
    .sort((a, b) => b.tier.size - a.tier.size)[0] ?? model

/**
 * PURE. The model id to create the run's session with. `candidate` is the manifest's `runModel` (undefined when the
 * skill sets none); `listing` the Console models the engine holds (undefined when unavailable).
 */
export function chooseRunModel(
  candidate: string | undefined,
  listing: ModelPrices | undefined,
  fallback: string = CONSOLE_MODEL_ID,
): string {
  if (candidate === undefined || candidate === fallback || listing === undefined) return fallback
  const model = listing[candidate]
  const reference = listing[fallback]
  if (!model || !reference || !cheaper(model, reference)) return fallback
  for (const tier of model.tiers ?? []) {
    // A tier the default also prices is compared with it; one the default lacks is compared with its base rates.
    const other = reference.tiers?.find((row) => row.tier.type === tier.tier.type && row.tier.size === tier.tier.size)
    if (!cheaper(tier, other ?? reference)) return fallback
  }
  // Past every context boundary of either model, the rates that apply there (as session.ts bills) are compared.
  for (const { tier } of [...(model.tiers ?? []), ...(reference.tiers ?? [])])
    if (tier.type === "context" && !cheaper(at(model, tier.size + 1), at(reference, tier.size + 1))) return fallback
  return candidate
}

/** Default listing: the engine's ModelsDev catalog, `redrob` provider; undefined when it cannot be read. */
export async function consoleModels(): Promise<ModelPrices | undefined> {
  const [{ AppRuntime }, { ModelsDev }] = await Promise.all([
    import("@/effect/app-runtime"),
    import("@redrob-code/core/models-dev"),
  ])
  const catalog = await AppRuntime.runPromise(ModelsDev.Service.use((models) => models.get()))
  const models = catalog["redrob"]?.models
  if (!models) return undefined
  // A model without a published cost is left out: it can never pass the price rule.
  return Object.fromEntries(
    Object.entries(models).flatMap(([id, model]): [string, ModelPrice][] => (model.cost ? [[id, model.cost]] : [])),
  )
}
