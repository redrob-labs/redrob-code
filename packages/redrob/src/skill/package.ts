import * as zip from "@zip.js/zip.js"
import { createHash } from "crypto"

/** Hard limits of the archive conformance suite (PROGRAM-v4 P2a). */
export const LIMITS = {
  archiveBytes: 50 * 1024 * 1024,
  fileBytes: 50 * 1024 * 1024,
  totalBytes: 100 * 1024 * 1024,
  files: 2000,
  depth: 12,
  ratio: 20,
  // Per-entry ratio applies only above this size: small, repetitive data files legitimately exceed 20x.
  ratioFloor: 1024 * 1024,
}

/** Name of the generated manifest at the archive root. */
const MANIFEST = ".redrob-package.json"
/** Install metadata written by the engine; never allowed inside an archive. */
export const ENGINE_FILES = [".redrob-version", ".redrob-digest", ".redrob-cert.json", ".redrob-install.json"]
/** Files only a package install writes; the per-file path removes them so no stale record survives. */
export const ARCHIVE_ONLY_FILES = [".redrob-digest", MANIFEST, ".redrob-cert.json", ".redrob-install.json"]

/** Archive rejection; `rule` names the conformance rule that failed. */
export class PackageError extends Error {
  constructor(
    readonly rule: string,
    detail: string,
  ) {
    super(`${rule}: ${detail}`)
  }
}

export interface Expect {
  name: string
  version: string
  digest: string
  bytes: number
}

export interface ManifestFile {
  path: string
  sha256: string
  bytes: number
}

export interface Verified {
  manifest: Record<string, unknown> & { files: ManifestFile[] }
  files: Map<string, Uint8Array>
}

const fail = (rule: string, detail: string): never => {
  throw new PackageError(rule, detail)
}

const HEX = /^[0-9a-f]{64}$/
const RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i

/** Lowercase hex SHA-256 of bytes. */
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** Strips an optional `sha256:` prefix and checks the hex form. */
const hex = (value: unknown, rule: string) => {
  const raw = typeof value === "string" && value.startsWith("sha256:") ? value.slice(7) : value
  if (typeof raw !== "string" || !HEX.test(raw)) return fail(rule, `invalid digest ${String(value)}`)
  return raw
}

/** Rejects any path that is not a plain relative POSIX path safe on Windows, macOS and Linux. */
const checkPath = (name: string) => {
  if (name.length === 0) fail("path", "empty name")
  if (/[\u0000-\u001f\u007f]/.test(name)) fail("control", JSON.stringify(name))
  if (name.includes("\\")) fail("backslash", name)
  if (name.startsWith("/")) fail("absolute", name)
  if (/^[A-Za-z]:/.test(name)) fail("drive", name)
  if (/[:<>"|?*]/.test(name)) fail("invalid-char", name)
  const parts = name.split("/")
  if (parts.length > LIMITS.depth) fail("depth", name)
  for (const part of parts) {
    if (part === "" || part === ".") fail("path", name)
    if (part === "..") fail("upward", name)
    if (/[. ]$/.test(part)) fail("trailing", name)
    if (RESERVED.test(part.split(".")[0])) fail("reserved", name)
  }
}

/** Checks the end-of-central-directory record: single disk, no comment, no zip64 locator. */
const checkEnd = (bytes: Uint8Array) => {
  if (bytes.length < 22) fail("format", "too short")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const at = bytes.length - 22
  if (view.getUint32(at, true) !== 0x06054b50)
    fail("format", "end record not at archive end (comment or trailing data)")
  if (view.getUint16(at + 4, true) !== 0 || view.getUint16(at + 6, true) !== 0) fail("multi-disk", "disk number")
  if (view.getUint16(at + 8, true) !== view.getUint16(at + 10, true)) fail("multi-disk", "entry count")
  if (at >= 20 && view.getUint32(at - 20, true) === 0x07064b50) fail("zip64", "zip64 locator")
  // Central directory must end exactly at the end record: no prepended or appended data.
  if (view.getUint32(at + 12, true) + view.getUint32(at + 16, true) !== at) fail("format", "central directory offset")
  return view
}

/** Unix file type from external attributes; 0 when the host is not Unix or no type is set. */
const unixType = (entry: zip.Entry) =>
  entry.versionMadeBy >> 8 === 3 ? (entry.externalFileAttribute >>> 16) & 0o170000 : 0

const checkEntry = (entry: zip.Entry, view: DataView) => {
  const name = entry.filename
  if (entry.zip64) fail("zip64", name)
  if (entry.encrypted) fail("encrypted", name)
  if (entry.diskNumberStart !== 0) fail("multi-disk", name)
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)
    fail("method", `${name} (${entry.compressionMethod})`)
  if (!entry.filenameUTF8 && entry.rawFilename.some((b) => b >= 0x80)) fail("encoding", name)
  if (entry.extraField && entry.extraField.size > 0) fail("extra-field", name)
  const type = unixType(entry)
  if (type === 0o120000) fail("link", name)
  if (entry.directory || name.endsWith("/")) fail("non-regular", `directory ${name}`)
  if (type !== 0 && type !== 0o100000) fail("non-regular", name)
  // DOS attributes: directory (0x10), device (0x40), reparse point (0x400).
  if (entry.versionMadeBy >> 8 === 0 && (entry.externalFileAttribute & 0x450) !== 0) fail("non-regular", name)
  if (entry.offset + 30 > view.byteLength || view.getUint32(entry.offset, true) !== 0x04034b50)
    fail("format", `local header ${name}`)
  const flags = view.getUint16(entry.offset + 6, true)
  if (flags & 0x41) fail("encrypted", name)
  if (flags & 0x08) fail("data-descriptor", name)
  const localNameLength = view.getUint16(entry.offset + 26, true)
  const localExtraLength = view.getUint16(entry.offset + 28, true)
  const localEnd = entry.offset + 30 + localNameLength + localExtraLength
  if (localEnd > view.byteLength) fail("format", `local header ${name}`)
  const localName = new Uint8Array(view.buffer, view.byteOffset + entry.offset + 30, localNameLength)
  if (
    view.getUint16(entry.offset + 8, true) !== entry.compressionMethod ||
    view.getUint32(entry.offset + 18, true) !== entry.compressedSize ||
    view.getUint32(entry.offset + 22, true) !== entry.uncompressedSize ||
    localName.length !== entry.rawFilename.length ||
    localName.some((byte, index) => byte !== entry.rawFilename[index])
  )
    fail("format", `local header mismatch ${name}`)
  if (entry.uncompressedSize > LIMITS.fileBytes) fail("expanded-bytes", name)
  if (entry.uncompressedSize > LIMITS.ratioFloor && entry.uncompressedSize > LIMITS.ratio * entry.compressedSize)
    fail("ratio", name)
}

/** Collects inflated bytes and throws once an entry grows past its declared size. */
class CappedWriter extends zip.Writer<Uint8Array> {
  private chunks: Uint8Array[] = []
  private size = 0
  /** Set once the cap is hit, since zip.js may rewrap the thrown error. */
  exceeded = false
  constructor(private readonly cap: number) {
    super()
  }
  override async writeUint8Array(array: Uint8Array) {
    this.size += array.length
    if (this.size > this.cap) this.exceeded = true
    if (this.exceeded) fail("expanded-bytes", "entry inflates past its declared size")
    this.chunks.push(array)
  }
  override async getData() {
    const out = new Uint8Array(this.size)
    let at = 0
    for (const chunk of this.chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    return out
  }
}

const parseManifest = (bytes: Uint8Array, expect: Expect) => {
  const manifest = (() => {
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>
    } catch {
      return fail("manifest", "not valid UTF-8 JSON")
    }
  })()
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) fail("manifest", "not an object")
  if (manifest.schema !== 1) fail("manifest", `unsupported schema ${String(manifest.schema)}`)
  if (manifest.name !== expect.name) fail("manifest-name", `${String(manifest.name)} != ${expect.name}`)
  if (manifest.version !== expect.version) fail("manifest-version", `${String(manifest.version)} != ${expect.version}`)
  if (!Array.isArray(manifest.files)) fail("manifest", "files is not an array")
  const files = (manifest.files as unknown[]).map((file) => {
    const item = file as Partial<ManifestFile> | null
    if (!item || typeof item.path !== "string" || !Number.isSafeInteger(item.bytes) || (item.bytes as number) < 0)
      return fail("manifest", "invalid file row")
    return { path: item.path, sha256: hex(item.sha256, "manifest"), bytes: item.bytes as number }
  })
  return { ...manifest, files } as Verified["manifest"]
}

/**
 * Verifies a downloaded skill archive against its index entry and the conformance suite.
 * Returns every file's bytes keyed by its archive path; throws PackageError on the first violation.
 */
export const verifyPackage = async (bytes: Uint8Array, expect: Expect): Promise<Verified> => {
  if (bytes.length > LIMITS.archiveBytes) fail("compressed-bytes", `${bytes.length}`)
  if (bytes.length !== expect.bytes) fail("size", `${bytes.length} != ${expect.bytes}`)
  if (sha256(bytes) !== hex(expect.digest, "digest")) fail("digest", "archive SHA-256 does not match the index")
  const view = checkEnd(bytes)

  // zip.js misreads Node Buffers and views into larger buffers, so anything but a plain whole Uint8Array is copied.
  const plain = Object.getPrototypeOf(bytes) === Uint8Array.prototype
  const whole =
    plain && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes)
  const reader = new zip.ZipReader(new zip.Uint8ArrayReader(whole), { useWebWorkers: false })
  try {
    const entries = await reader.getEntries().catch((error: unknown) => fail("format", String(error)))
    if (entries.length > LIMITS.files) fail("file-count", `${entries.length}`)
    const seen = new Set<string>()
    const folded = new Set<string>()
    let total = 0
    let compressed = 0
    for (const entry of entries) {
      checkEntry(entry, view)
      checkPath(entry.filename)
      if (seen.has(entry.filename)) fail("duplicate", entry.filename)
      seen.add(entry.filename)
      // Same fold as the Console packer (apps/web/scripts/lib/skill-package.mjs): upper then lower folds ß, ς and ſ.
      const key = entry.filename.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC")
      if (folded.has(key)) fail("collision", entry.filename)
      folded.add(key)
      if (ENGINE_FILES.includes(key)) fail("reserved", entry.filename)
      total += entry.uncompressedSize
      compressed += entry.compressedSize
    }
    if (total > LIMITS.totalBytes) fail("expanded-bytes", `total ${total}`)
    if (total > LIMITS.ratio * Math.max(compressed, 1)) fail("ratio", `total ${total}/${compressed}`)

    const files = new Map<string, Uint8Array>()
    for (const entry of entries) {
      const writer = new CappedWriter(entry.uncompressedSize)
      const data = await entry.getData!(writer, { checkSignature: true, useWebWorkers: false }).catch(
        (error: unknown) =>
          writer.exceeded
            ? fail("expanded-bytes", entry.filename)
            : fail("format", `${entry.filename}: ${String(error)}`),
      )
      if (data.length !== entry.uncompressedSize) fail("size", entry.filename)
      files.set(entry.filename, data)
    }

    const raw = files.get(MANIFEST) ?? fail("manifest", `missing ${MANIFEST}`)
    const manifest = parseManifest(raw, expect)
    const listed = new Set<string>()
    for (const file of manifest.files) {
      if (listed.has(file.path)) fail("manifest", `duplicate row ${file.path}`)
      listed.add(file.path)
      const data = files.get(file.path) ?? fail("missing-file", file.path)
      if (data.length !== file.bytes) fail("file-size", file.path)
      if (sha256(data) !== file.sha256) fail("file-hash", file.path)
    }
    for (const name of files.keys()) if (name !== MANIFEST && !listed.has(name)) fail("unlisted-file", name)
    if (!files.has("SKILL.md")) fail("missing-file", "SKILL.md")
    return { manifest, files }
  } finally {
    await reader.close().catch(() => undefined)
  }
}

export * as Package from "./package"
