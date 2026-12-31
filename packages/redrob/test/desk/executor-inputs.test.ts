import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rename, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { importInputs, safeName, type Fetch } from "../../src/desk/executor"
import { IMPORT_LIMITS, type RunInput } from "../../src/desk/executor-contract"
import { makeRunFolder, runLeaf, runRoot } from "../../src/desk/run-root"

const limits = { ...IMPORT_LIMITS, maxFileBytes: 100, maxRunBytes: 150, idleReadTimeoutMs: 200 }
const PDF = new TextEncoder().encode("%PDF-1.7 hello")
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])

let base = ""
afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true })
})

async function folder() {
  base = await mkdtemp(path.join(tmpdir(), "inputs-"))
  return makeRunFolder("0b3c9f4e-1a2b", base, new Date(2026, 11, 31, 6, 5, 9))
}

/** Serves each url's chunks; `onChunk` runs before each chunk is handed out. */
function server(
  files: Record<string, { chunks: Uint8Array[]; length?: string }>,
  onChunk?: () => Promise<void>,
): Fetch {
  return async (url) => {
    const file = files[url]
    if (!file) return new Response(null, { status: 404 })
    const chunks = [...file.chunks]
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await onChunk?.()
        const next = chunks.shift()
        if (next) controller.enqueue(next)
        else controller.close()
      },
    })
    return new Response(body, { headers: file.length ? { "content-length": file.length } : {} })
  }
}

const input = (id: string, name: string, size: number): RunInput => ({
  id,
  name,
  size,
  mime: "application/octet-stream",
})

const leftovers = async (dir: string) => (await readdir(dir)).filter((n) => n.endsWith(".part"))

describe("desk executor inputs", () => {
  test("import rules", async () => {
    const { folder: run, assets } = await folder()
    expect(path.basename(run)).toBe("20261231-060509-0b3c9f4e")
    const big = new Uint8Array(120).fill(65)
    const fetch = server({
      ok: { chunks: [PDF] },
      // No header, body past the per-file cap.
      oversize: { chunks: [big.subarray(0, 60), big.subarray(60)] },
      // The header says 10 and so does the card; the body is 60.
      lying: { chunks: [new Uint8Array(60).fill(66)], length: "10" },
      header: { chunks: [PDF], length: "500" },
      zipAsPdf: { chunks: [ZIP] },
      pdfAsText: { chunks: [PDF] },
    })
    const result = await importInputs({
      inputs: [
        input("ok", "brief.pdf", PDF.byteLength),
        input("oversize", "big.txt", 90),
        input("lying", "small.txt", 10),
        input("header", "header.pdf", PDF.byteLength),
        input("zipAsPdf", "fake.pdf", ZIP.byteLength),
        input("pdfAsText", "notes.txt", PDF.byteLength),
        input("ok", "evil.exe", PDF.byteLength),
      ],
      folder: run,
      assets,
      url: async (id) => id,
      fetch,
      limits,
    })
    expect(result.imported).toEqual(["brief.pdf"])
    expect(result.failed).toEqual([
      { name: "big.txt", reason: "over 25 MB" },
      { name: "small.txt", reason: "bigger than it said" },
      { name: "header.pdf", reason: "over 25 MB" },
      { name: "fake.pdf", reason: "the file is not what its name says" },
      { name: "notes.txt", reason: "the file is not what its name says" },
      { name: "evil.exe", reason: "this file type is not imported" },
    ])
    expect(await leftovers(assets)).toEqual([])

    // A retry finds the same name with the same size and SHA-256 and keeps it.
    const again = await importInputs({
      inputs: [input("ok", "brief.pdf", PDF.byteLength)],
      folder: run,
      assets,
      url: async (id) => id,
      fetch,
      limits,
    })
    expect(again.imported).toEqual(["brief.pdf"])
    expect((await readdir(assets)).sort()).toEqual(["brief.pdf"])

    // Past the run cap: the next file is refused before it is fetched.
    const capped = await importInputs({
      inputs: [input("a", "a.txt", 80), input("b", "b.txt", 80)],
      folder: run,
      assets,
      url: async (id) => id,
      fetch: server({ a: { chunks: [new Uint8Array(80).fill(67)] }, b: { chunks: [new Uint8Array(80).fill(68)] } }),
      limits,
    })
    expect(capped.imported).toEqual(["a.txt"])
    expect(capped.failed).toEqual([{ name: "b.txt", reason: "the run's files are over 100 MB" }])

    // A junction swapped in between the checks: after the open-time check passed and the file closed
    // (Windows refuses the move while it is open), before the rename-time check.
    const second = await makeRunFolder("1c4d0a5f-2b3c", base)
    const elsewhere = path.join(base, "elsewhere")
    await mkdir(elsewhere)
    const swapped = await importInputs({
      inputs: [input("ok", "brief.pdf", PDF.byteLength)],
      folder: second.folder,
      assets: second.assets,
      url: async (id) => id,
      fetch,
      limits,
      beforeRename: async () => {
        await rename(second.assets, `${second.assets}-moved`)
        await symlink(elsewhere, second.assets, process.platform === "win32" ? "junction" : "dir")
      },
    })
    expect(swapped).toEqual({ imported: [], failed: [{ name: "brief.pdf", reason: "the run folder changed" }] })
    expect(await readdir(elsewhere)).toEqual([])
  })

  test("names and the run root", () => {
    const taken = new Set<string>()
    expect(safeName("CON.txt", taken)).toBe("_CON.txt")
    expect(safeName('a<b>:"c|?*.pdf. ', taken)).toBe("abc.pdf")
    expect(safeName("ABC.pdf", taken)).toBe("ABC (2).pdf")
    expect(safeName("x".repeat(200) + ".pdf", taken).length).toBe(120)
    const emoji = safeName("a" + "😀".repeat(160) + ".pdf", new Set())
    expect([...emoji].length).toBe(120)
    expect(emoji.isWellFormed()).toBe(true)
    expect(runRoot("C:\\Users\\f\\OneDrive\\문서", { SystemDrive: "D:" }, "win32")).toBe("D:\\Redrob")
    expect(runRoot("C:\\Users\\f\\Documents", { OneDrive: "C:\\Users\\f\\Docs" }, "win32")).toBe(
      "C:\\Users\\f\\Documents\\Redrob",
    )
    expect(runRoot("/home/f/Documents", {}, "linux")).toBe("/home/f/Documents/Redrob")
    expect(runLeaf("ab-cd_ef12345", new Date(2026, 0, 2, 3, 4, 5))).toBe("20260102-030405-ab-cdef1")
  })
})
