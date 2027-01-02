import { describe, expect, test } from "bun:test"
import { chooseRunModel, type ModelPrices } from "../../src/desk/run-model"

/** PROGRAM-v6 A4 M1: the price rule. The default is claude-opus-5-5 at 5 / 25 with a 200k tier at 10 / 37.5. */

const DEFAULT = "claude-opus-5-5"
const tier = (input: number, output: number) => ({ input, output, tier: { type: "context", size: 200_000 } })
const listing: ModelPrices = {
  [DEFAULT]: { input: 5, output: 25, tiers: [tier(10, 37.5)] },
  "claude-sonnet-5": { input: 3, output: 15, tiers: [tier(6, 22.5)] },
  "gpt-5.6-sol": { input: 5, output: 30 },
  "free-ish": { input: 0, output: 15 },
  "pricier-tier": { input: 3, output: 15, tiers: [tier(12, 22.5)] },
  "odd-tier": { input: 3, output: 15, tiers: [{ input: 4, output: 20, tier: { type: "context", size: 400_000 } }] },
  "candidate-only-tier-above-base": {
    input: 3,
    output: 15,
    tiers: [{ input: 6, output: 20, tier: { type: "context", size: 400_000 } }],
  },
}

describe("chooseRunModel", () => {
  test("absent, unlisted, pricier and zero-priced models fall back to the default", () => {
    expect(chooseRunModel(undefined, listing)).toBe(DEFAULT)
    expect(chooseRunModel("claude-haiku-9", listing)).toBe(DEFAULT)
    expect(chooseRunModel("gpt-5.6-sol", listing)).toBe(DEFAULT)
    expect(chooseRunModel("free-ish", listing)).toBe(DEFAULT)
    expect(chooseRunModel("pricier-tier", listing)).toBe(DEFAULT)
  })

  test("a model billed below the default at every context size is accepted", () => {
    expect(chooseRunModel("candidate-only-tier-above-base", listing)).toBe("candidate-only-tier-above-base")
  })

  test("an unavailable listing, or a default without prices, falls back", () => {
    expect(chooseRunModel("claude-sonnet-5", undefined)).toBe(DEFAULT)
    expect(chooseRunModel("claude-sonnet-5", { "claude-sonnet-5": listing["claude-sonnet-5"]! })).toBe(DEFAULT)
    expect(
      chooseRunModel("claude-sonnet-5", { ...listing, [DEFAULT]: { input: 0, output: 0 } }),
    ).toBe(DEFAULT)
  })

  test("a listed model at or below the default on every rate is accepted", () => {
    expect(chooseRunModel("claude-sonnet-5", listing)).toBe("claude-sonnet-5")
    // A tier the default does not list is compared with the default's rate at that context size.
    expect(chooseRunModel("odd-tier", listing)).toBe("odd-tier")
    // Equal prices pass; the default itself passes.
    expect(chooseRunModel("same", { ...listing, same: { input: 5, output: 25 } })).toBe("same")
    expect(chooseRunModel(DEFAULT, listing)).toBe(DEFAULT)
  })

  test("a default-only context tier is compared with the candidate's rates at that size", () => {
    const cheapTier: ModelPrices = {
      [DEFAULT]: { input: 5, output: 25, tiers: [tier(2, 10)] },
      tierless: { input: 3, output: 15 },
      "lower-tier": { input: 3, output: 15, tiers: [tier(2, 10)] },
    }
    expect(chooseRunModel("tierless", cheapTier)).toBe(DEFAULT)
    expect(chooseRunModel("lower-tier", cheapTier)).toBe("lower-tier")
  })

  test("cache rates are ignored only when neither model publishes them; a missing rate is never zero", () => {
    const withCache: ModelPrices = {
      [DEFAULT]: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
      cheap: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
      "cache-pricier": { input: 3, output: 15, cache_read: 0.6, cache_write: 3.75 },
      "no-cache-rates": { input: 3, output: 15 },
    }
    expect(chooseRunModel("cheap", withCache)).toBe("cheap")
    expect(chooseRunModel("cache-pricier", withCache)).toBe(DEFAULT)
    expect(chooseRunModel("no-cache-rates", withCache)).toBe(DEFAULT)
    expect(chooseRunModel("cheap", { ...withCache, [DEFAULT]: { input: 5, output: 25 } })).toBe(DEFAULT)
    expect(chooseRunModel("no-cache-rates", { ...withCache, [DEFAULT]: { input: 5, output: 25 } })).toBe(
      "no-cache-rates",
    )
  })
})
