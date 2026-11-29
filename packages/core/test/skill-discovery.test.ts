import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNodePlatform } from "@redrob-code/core/effect/app-node-platform"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { Global } from "@redrob-code/core/global"
import { SkillDiscovery } from "@redrob-code/core/skill/discovery"
import { tmpdir } from "./fixture/tmpdir"

const base = "https://skills.example.test/catalog/"

async function pull(
  skills: unknown[],
  files: Record<string, string> = {},
  cache?: Awaited<ReturnType<typeof tmpdir>>,
  index?: "offline" | "invalid",
) {
  const tmp = cache ?? (await tmpdir())
  const requests: string[] = []
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => requests.push(request.url)).pipe(
        Effect.flatMap(() =>
          index === "offline"
            ? Effect.fail(
                new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) }),
              )
            : Effect.void,
        ),
        Effect.map(() => {
          const body =
            request.url === `${base}index.json`
              ? index === "invalid"
                ? "<html>captive portal</html>"
                : JSON.stringify({ skills })
              : files[request.url]
          return HttpClientResponse.fromWeb(
            request,
            new Response(body ?? "Not Found", { status: body === undefined ? 404 : 200 }),
          )
        }),
      ),
    ),
  )
  const skillDiscoveryLayer = AppNodeBuilder.build(SkillDiscovery.node, [
    [LayerNodePlatform.httpClient, http],
    [Global.node, Global.layerWith({ cache: tmp.path })],
  ])
  const directories = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SkillDiscovery.Service).pull(base)
    }).pipe(Effect.provide(skillDiscoveryLayer)),
  )
  return { tmp, requests, directories }
}

describe("SkillDiscovery.pull", () => {
  test("rejects skill name traversal without fetching files", async () => {
    const result = await pull([{ name: "../outside", files: ["SKILL.md"] }])
    try {
      expect(result.directories).toEqual([])
      expect(result.requests).toEqual([`${base}index.json`])
      // Only the copy of the index is written, no skill folder.
      expect(await fs.readdir(result.tmp.path)).toEqual(["skills"])
      expect(await fs.readdir(path.join(result.tmp.path, "skills"))).toEqual([`${Bun.hash(base).toString(16)}.json`])
    } finally {
      await result.tmp[Symbol.asyncDispose]()
    }
  })

  test("rejects file traversal without fetching files", async () => {
    const result = await pull([{ name: "deploy", files: ["SKILL.md", "../outside.md"] }])
    try {
      expect(result.directories).toEqual([])
      expect(result.requests).toEqual([`${base}index.json`])
      // Only the copy of the index is written, no skill folder.
      expect(await fs.readdir(result.tmp.path)).toEqual(["skills"])
      expect(await fs.readdir(path.join(result.tmp.path, "skills"))).toEqual([`${Bun.hash(base).toString(16)}.json`])
    } finally {
      await result.tmp[Symbol.asyncDispose]()
    }
  })

  test("rejects absolute file paths without fetching files", async () => {
    const result = await pull([{ name: "deploy", files: ["SKILL.md", "/tmp/outside.md"] }])
    try {
      expect(result.directories).toEqual([])
      expect(result.requests).toEqual([`${base}index.json`])
      // Only the copy of the index is written, no skill folder.
      expect(await fs.readdir(result.tmp.path)).toEqual(["skills"])
      expect(await fs.readdir(path.join(result.tmp.path, "skills"))).toEqual([`${Bun.hash(base).toString(16)}.json`])
    } finally {
      await result.tmp[Symbol.asyncDispose]()
    }
  })

  test("rejects cross-origin file URLs without fetching files", async () => {
    const result = await pull([{ name: "deploy", files: ["SKILL.md", "https://evil.example.test/outside.md"] }])
    try {
      expect(result.directories).toEqual([])
      expect(result.requests).toEqual([`${base}index.json`])
      // Only the copy of the index is written, no skill folder.
      expect(await fs.readdir(result.tmp.path)).toEqual(["skills"])
      expect(await fs.readdir(path.join(result.tmp.path, "skills"))).toEqual([`${Bun.hash(base).toString(16)}.json`])
    } finally {
      await result.tmp[Symbol.asyncDispose]()
    }
  })

  test("downloads safe nested files under the skill root", async () => {
    const result = await pull([{ name: "deploy", files: ["SKILL.md", "references/guide.md"] }], {
      [`${base}deploy/SKILL.md`]: "# Deploy",
      [`${base}deploy/references/guide.md`]: "# Guide",
    })
    try {
      expect(result.directories).toHaveLength(1)
      expect(result.requests.toSorted()).toEqual(
        [`${base}index.json`, `${base}deploy/SKILL.md`, `${base}deploy/references/guide.md`].toSorted(),
      )
      expect(await fs.readFile(path.join(result.directories[0], "SKILL.md"), "utf8")).toBe("# Deploy")
      expect(await fs.readFile(path.join(result.directories[0], "references", "guide.md"), "utf8")).toBe("# Guide")
    } finally {
      await result.tmp[Symbol.asyncDispose]()
    }
  })

  test("refreshes cached files when the version changes", async () => {
    const tmp = await tmpdir()
    try {
      const first = await pull(
        [{ name: "deploy", version: "1", files: ["SKILL.md"] }],
        {
          [`${base}deploy/SKILL.md`]: "# Old",
        },
        tmp,
      )
      const second = await pull(
        [{ name: "deploy", version: "2", files: ["SKILL.md"] }],
        {
          [`${base}deploy/SKILL.md`]: "# New",
        },
        tmp,
      )

      expect(await fs.readFile(path.join(first.directories[0], "SKILL.md"), "utf8")).toBe("# New")
      expect(second.requests).toContain(`${base}deploy/SKILL.md`)
      const third = await pull(
        [{ name: "deploy", version: "2", files: ["SKILL.md"] }],
        { [`${base}deploy/SKILL.md`]: "# Ignored" },
        tmp,
      )
      expect(third.requests).toEqual([`${base}index.json`])
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  })

  test("publishes complete updates and removes stale files", async () => {
    const tmp = await tmpdir()
    try {
      const first = await pull(
        [{ name: "deploy", version: "1", files: ["SKILL.md", "old.md"] }],
        {
          [`${base}deploy/SKILL.md`]: "# Old",
          [`${base}deploy/old.md`]: "old reference",
        },
        tmp,
      )
      const root = first.directories[0]

      await pull(
        [{ name: "deploy", version: "2", files: ["SKILL.md", "missing.md"] }],
        { [`${base}deploy/SKILL.md`]: "# Partial" },
        tmp,
      )
      expect(await fs.readFile(path.join(root, "SKILL.md"), "utf8")).toBe("# Old")
      expect(await fs.readFile(path.join(root, "old.md"), "utf8")).toBe("old reference")

      await pull([{ name: "deploy", version: "3", files: ["SKILL.md"] }], { [`${base}deploy/SKILL.md`]: "# New" }, tmp)
      expect(await fs.readFile(path.join(root, "SKILL.md"), "utf8")).toBe("# New")
      expect(await Bun.file(path.join(root, "old.md")).exists()).toBe(false)
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  })

  test.each(["offline", "invalid"] as const)("uses the last index when the index is %s", async (index) => {
    const tmp = await tmpdir()
    try {
      const files = { [`${base}deploy/SKILL.md`]: "# Deploy", [`${base}old/SKILL.md`]: "# Old" }
      await pull(
        [
          { name: "deploy", version: "1", files: ["SKILL.md"] },
          { name: "old", files: ["SKILL.md"] },
        ],
        files,
        tmp,
      )
      // The source drops `old`; its folder stays on disk.
      const online = await pull([{ name: "deploy", version: "1", files: ["SKILL.md"] }], files, tmp)
      expect(online.directories).toHaveLength(1)

      const second = await pull([], {}, tmp, index)
      expect(second.directories).toEqual(online.directories)
      expect(second.requests).toContain(`${base}index.json`)
      expect(second.requests.every((url) => url === `${base}index.json`)).toBe(true)
    } finally {
      await tmp[Symbol.asyncDispose]()
    }
  })
})
