import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { Package } from "../../src/skill/package"
import { expectFor, makePackage, makeZip, sha256, type ZipEntry } from "./package-zip"

const MiB = 1024 * 1024

const rejects = async (zip: Uint8Array, rule: string, want = expectFor(zip)) => {
  const error = await Package.verifyPackage(zip, want).then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(Package.PackageError)
  expect((error as Package.PackageError).rule).toBe(rule)
}

const one = (entry: Partial<ZipEntry> & { name: string }, rule: string) =>
  rejects(
    makeZip([
      { name: "SKILL.md", data: "# Demo" },
      { data: "x", ...entry },
    ]),
    rule,
  )

describe("Package.verifyPackage", () => {
  test("accepts a conforming package and returns every file", async () => {
    const pkg = makePackage("demo", "1", { "SKILL.md": "# Demo", "references/a.md": "a" })
    const out = await Package.verifyPackage(pkg.zip, {
      name: "demo",
      version: "1",
      digest: pkg.digest,
      bytes: pkg.bytes,
    })
    expect([...out.files.keys()].sort()).toEqual([".redrob-package.json", "SKILL.md", "references/a.md"])
    expect(new TextDecoder().decode(out.files.get("references/a.md"))).toBe("a")
    expect(out.manifest.files.map((f) => f.path)).toEqual(["SKILL.md", "references/a.md"])
  })

  describe("entry types", () => {
    test("symbolic link", () => one({ name: "link.md", mode: 0o120777 }, "link"))
    test("hard link or other extra metadata (extra field)", () =>
      one({ name: "hard.md", extra: new Uint8Array([0x75, 0x78, 0, 0]) }, "extra-field"))
    test("directory entry", () => one({ name: "references/", data: "" }, "non-regular"))
    test("FIFO", () => one({ name: "fifo", mode: 0o010644 }, "non-regular"))
    test("character device", () => one({ name: "dev", mode: 0o020644 }, "non-regular"))
    test("DOS directory attribute", () => one({ name: "dosdir", madeBy: 0x0014, external: 0x10 }, "non-regular"))
    test("DOS reparse point attribute", () => one({ name: "reparse", madeBy: 0x0014, external: 0x400 }, "non-regular"))
    test("DOS device attribute", () => one({ name: "device", madeBy: 0x0014, external: 0x40 }, "non-regular"))
  })

  describe("paths", () => {
    test("absolute", () => one({ name: "/etc/x" }, "absolute"))
    test("UNC", () => one({ name: "//server/share/x" }, "absolute"))
    test("drive-qualified", () => one({ name: "C:/x" }, "drive"))
    test("drive-relative", () => one({ name: "C:x" }, "drive"))
    test("backslash", () => one({ name: "a\\b.md" }, "backslash"))
    test("upward at start", () => one({ name: "../x.md" }, "upward"))
    test("upward inside", () => one({ name: "a/../../x.md" }, "upward"))
    test("empty segment", () => one({ name: "a//b.md" }, "path"))
    test("NUL character", () => one({ name: "a\u0000b.md" }, "control"))
    test("control character", () => one({ name: "a\u001fb.md" }, "control"))
    test("alternate data stream colon", () => one({ name: "a.md:stream" }, "invalid-char"))
    test("reserved name with extension", () => one({ name: "CON.md" }, "reserved"))
    test("reserved name in a folder", () => one({ name: "refs/lpt1" }, "reserved"))
    test("reserved COM port", () => one({ name: "com9.txt" }, "reserved"))
    test("COM0 and LPT0 are not reserved", async () => {
      const pkg = makePackage("demo", "1", { "SKILL.md": "# Demo", "COM0.txt": "c", "refs/lpt0.md": "l" })
      await Package.verifyPackage(pkg.zip, { name: "demo", version: "1", digest: pkg.digest, bytes: pkg.bytes })
    })
    test("trailing dot", () => one({ name: "a." }, "trailing"))
    test("trailing space in folder", () => one({ name: "dir /a.md" }, "trailing"))
    test("depth over 12", () => one({ name: `${"d/".repeat(12)}x.md` }, "depth"))
    test("non-UTF-8 name bytes", () => one({ name: "caf\u00e9.md", flags: 0 }, "encoding"))
    test("engine metadata file", () => one({ name: ".redrob-version" }, "reserved"))
  })

  describe("names", () => {
    test("duplicate", () => one({ name: "SKILL.md" }, "duplicate"))
    test("case-fold collision", () => one({ name: "skill.md" }, "collision"))
    test("NFC collision", () =>
      rejects(
        makeZip([
          { name: "SKILL.md", data: "# Demo" },
          { name: "caf\u00e9.md", data: "a" },
          { name: "cafe\u0301.md", data: "b" },
        ]),
        "collision",
      ))
    const pair = (a: string, b: string) =>
      rejects(
        makeZip([
          { name: "SKILL.md", data: "# Demo" },
          { name: a, data: "a" },
          { name: b, data: "b" },
        ]),
        "collision",
      )
    test("full case-fold collision: sharp s", () => pair("Stra\u00dfe.md", "STRASSE.md"))
    test("full case-fold collision: capital and final sigma", () => pair("\u03a3.md", "\u03c2.md"))
    test("full case-fold collision: final sigma and sigma", () => pair("\u03c2.md", "\u03c3.md"))
    test("full case-fold collision: long s", () => pair("\u017f.md", "s.md"))
  })

  describe("format", () => {
    test("zip64 locator", () => rejects(makeZip([{ name: "SKILL.md", data: "x" }], { zip64Locator: true }), "zip64"))
    test("zip64 entry", () => {
      const extra = new Uint8Array(20)
      const view = new DataView(extra.buffer)
      view.setUint16(0, 1, true)
      view.setUint16(2, 16, true)
      view.setBigUint64(4, 1n, true)
      view.setBigUint64(12, 3n, true)
      return one({ name: "zip64.bin", data: "x", versionNeeded: 45, size: 0xffffffff, csize: 0xffffffff, extra }, "zip64")
    })
    test("multi-disk", () => rejects(makeZip([{ name: "SKILL.md", data: "x" }], { disk: 1 }), "multi-disk"))
    test("archive comment", () => rejects(makeZip([{ name: "SKILL.md", data: "x" }], { comment: "hi" }), "format"))
    test("prepended data changes the central directory offset", () => {
      const zip = makeZip([{ name: "SKILL.md", data: "x" }])
      return rejects(Buffer.concat([new Uint8Array([0]), zip]), "format")
    })
    test("bad local-header signature", () => one({ name: "bad.md", localSignature: 0 }, "format"))
    test("local-header name mismatch", () => one({ name: "central.md", localName: "local.md" }, "format"))
    test("local-header method mismatch", () => one({ name: "method.md", localMethod: 0 }, "format"))
    test("encryption flag", () => one({ name: "a.md", flags: 0x0801 }, "encrypted"))
    test("data descriptor flag", () => one({ name: "a.md", flags: 0x0808 }, "data-descriptor"))
    test("unsupported method", () => one({ name: "a.md", method: 12 }, "method"))
    test("garbage", () => rejects(new Uint8Array(64), "format"))
  })

  describe("limits", () => {
    test("compressed bytes", async () => {
      const big = new Uint8Array(Package.LIMITS.archiveBytes + 1)
      await rejects(big, "compressed-bytes", {
        name: "demo",
        version: "1",
        digest: `sha256:${"0".repeat(64)}`,
        bytes: big.length,
      })
    })
    test("expanded bytes per file (declared)", () =>
      one(
        { name: "big.bin", method: 0, size: Package.LIMITS.fileBytes + 1, csize: Package.LIMITS.fileBytes + 1 },
        "expanded-bytes",
      ))
    test("expanded bytes in total (declared)", () => {
      const size = 40 * MiB
      return rejects(
        makeZip([
          { name: "SKILL.md", data: "# Demo" },
          ...["a", "b", "c"].map((name) => ({ name, data: "x", method: 0, size, csize: size })),
        ]),
        "expanded-bytes",
      )
    })
    test("entry inflating past its declared size", () =>
      one({ name: "bomb.txt", data: "a".repeat(100_000), size: 10, localSize: 10 }, "expanded-bytes"))
    test("entry inflating to fewer bytes than declared", () =>
      one({ name: "short.txt", data: "a", size: 2, localSize: 2 }, "size"))
    test("CRC mismatch", () => one({ name: "crc.txt", data: "a", crc: 0 }, "format"))
    test("file count over 2000", () =>
      rejects(
        makeZip([
          { name: "SKILL.md", data: "# Demo" },
          ...Array.from({ length: 2000 }, (_, i) => ({ name: `f/${i}.md`, data: "x", method: 0 })),
        ]),
        "file-count",
      ))
    test("per-entry ratio over 20 on a large entry while the archive total stays under 20", () =>
      rejects(
        makeZip([
          { name: "SKILL.md", data: "# Demo" },
          { name: "zeros.bin", data: new Uint8Array(2 * MiB) },
          { name: "random.bin", data: crypto.getRandomValues(new Uint8Array(256 * 1024)) },
        ]),
        "ratio",
      ))
    test("total ratio over 20", () =>
      rejects(
        makeZip([
          { name: "SKILL.md", data: "# Demo" },
          ...Array.from({ length: 5 }, (_, i) => ({ name: `r${i}.txt`, data: "a".repeat(200_000) })),
        ]),
        "ratio",
      ))
    test("small repetitive data file under the ratio floor is allowed", async () => {
      const pkg = makePackage("demo", "1", {
        "SKILL.md": "# Demo",
        "calib.json": `${"[0,0,0,0],".repeat(3000)}`,
        "pad.bin": crypto.getRandomValues(new Uint8Array(20_000)),
      })
      await Package.verifyPackage(pkg.zip, { name: "demo", version: "1", digest: pkg.digest, bytes: pkg.bytes })
    })
  })

  describe("index and manifest", () => {
    const pkg = makePackage("demo", "1", { "SKILL.md": "# Demo", "a.md": "a" })
    test("size mismatch", () =>
      rejects(pkg.zip, "size", { name: "demo", version: "1", digest: pkg.digest, bytes: pkg.bytes + 1 }))
    test("SHA-256 mismatch", () =>
      rejects(pkg.zip, "digest", {
        name: "demo",
        version: "1",
        digest: `sha256:${sha256(new Uint8Array([1]))}`,
        bytes: pkg.bytes,
      }))
    test("malformed index digest", () =>
      rejects(pkg.zip, "digest", { name: "demo", version: "1", digest: "md5:abc", bytes: pkg.bytes }))
    test("manifest name mismatch", () => rejects(pkg.zip, "manifest-name", { ...expectFor(pkg.zip, "other", "1") }))
    test("manifest version mismatch", () =>
      rejects(pkg.zip, "manifest-version", { ...expectFor(pkg.zip, "demo", "2") }))
    test("manifest file hash mismatch", () => {
      const bad = makePackage(
        "demo",
        "1",
        { "SKILL.md": "# Demo", "a.md": "a" },
        {
          manifest: (m) => ({
            ...m,
            files: m.files.map((f) => (f.path === "a.md" ? { ...f, sha256: sha256(new Uint8Array([9])) } : f)),
          }),
        },
      )
      return rejects(bad.zip, "file-hash")
    })
    test("manifest file size mismatch", () => {
      const bad = makePackage(
        "demo",
        "1",
        { "SKILL.md": "# Demo", "a.md": "a" },
        {
          manifest: (m) => ({ ...m, files: m.files.map((f) => (f.path === "a.md" ? { ...f, bytes: 2 } : f)) }),
        },
      )
      return rejects(bad.zip, "file-size")
    })
    test("file present that the manifest does not list", () => {
      const bad = makePackage("demo", "1", { "SKILL.md": "# Demo" }, { extra: [{ name: "stray.md", data: "s" }] })
      return rejects(bad.zip, "unlisted-file")
    })
    test("file listed that the archive does not contain", () => {
      const bad = makePackage(
        "demo",
        "1",
        { "SKILL.md": "# Demo" },
        {
          manifest: (m) => ({
            ...m,
            files: [...m.files, { path: "gone.md", sha256: sha256(new Uint8Array()), bytes: 0 }],
          }),
        },
      )
      return rejects(bad.zip, "missing-file")
    })
    test("duplicate manifest row", () => {
      const bad = makePackage("demo", "1", { "SKILL.md": "# Demo" }, {
        manifest: (m) => ({ ...m, files: [...m.files, m.files[0]] }),
      })
      return rejects(bad.zip, "manifest")
    })
    test("valid manifest without SKILL.md", () => {
      const bad = makePackage("demo", "1", { "a.md": "a" })
      return rejects(bad.zip, "missing-file")
    })
    test("missing manifest", () => rejects(makeZip([{ name: "SKILL.md", data: "# Demo" }]), "manifest"))
    test("unknown manifest field is kept and ignored", async () => {
      const shelled = makePackage("demo", "1", { "SKILL.md": "# Demo", "scripts/run.py": "print(1)" }, {
        manifest: (m) => ({ ...m, shell: "none" }),
      })
      const out = await Package.verifyPackage(shelled.zip, expectFor(shelled.zip, "demo", "1"))
      expect((out.manifest as Record<string, unknown>).shell).toBe("none")

      // Installed as discovery.ts leaves it: the session keeps bash until a run scope is set from it.
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-shell-"))
      for (const [name, bytes] of out.files) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
        fs.writeFileSync(path.join(root, name), bytes)
      }
      const digest = shelled.digest.replace(/^sha256:/, "")
      fs.writeFileSync(path.join(root, ".redrob-version"), "1")
      fs.writeFileSync(path.join(root, ".redrob-digest"), `sha256:${digest}`)
      fs.writeFileSync(path.join(root, ".redrob-cert.json"), "{}")
      const record: Record<string, string> = {}
      for (const name of RunScope.INSTALL_ENTRIES) record[name] = RunScope.sha256(fs.readFileSync(path.join(root, name)))
      fs.mkdirSync(path.dirname(RunScope.recordPath("demo", digest)), { recursive: true })
      fs.writeFileSync(RunScope.recordPath("demo", digest), JSON.stringify({ schema: 1, digest, files: record }))
      try {
        const sessionId = "ses_pkg_shell"
        expect(RunScope.get(sessionId)).toBeUndefined()
        const scope = RunScope.fromPackage({
          sessionId,
          skill: "demo",
          version: "1",
          digest,
          root: fs.realpathSync.native(root),
          entries: ["scripts/run.py"],
          maxScriptRuns: 60,
        })
        expect(scope?.shell).toBe("none")
        expect(RunScope.get(sessionId)).toBeUndefined()
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
        fs.rmSync(RunScope.recordPath("demo", digest), { force: true })
      }
    })
    test("unsupported manifest schema", () => {
      const bad = makePackage("demo", "1", { "SKILL.md": "# Demo" }, { manifest: (m) => ({ ...m, schema: 2 }) })
      return rejects(bad.zip, "manifest")
    })
  })
})
