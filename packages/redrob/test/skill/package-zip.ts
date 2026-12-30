// Minimal zip writer for package tests: builds well-formed and deliberately malformed archives in memory.
import { createHash } from "crypto"
import { deflateRawSync } from "zlib"

export interface ZipEntry {
  name: string
  data?: Uint8Array | string
  /** 0 stored, 8 deflate, anything else to test unsupported methods. */
  method?: number
  /** Unix mode (type + permissions); default 0o100644. */
  mode?: number
  /** Version-made-by field; default Unix (0x0314). */
  madeBy?: number
  /** Raw external attributes; overrides `mode`. */
  external?: number
  /** General-purpose flags; default 0x0800 (UTF-8). */
  flags?: number
  extra?: Uint8Array
  /** Declared uncompressed size, to forge lying headers. */
  size?: number
  /** Declared compressed size, to forge lying headers. */
  csize?: number
  /** Local-header-only values used to forge central/local mismatches. */
  localName?: string
  localMethod?: number
  localSize?: number
  localCsize?: number
  localSignature?: number
  /** CRC written to both headers; defaults to the actual data CRC. */
  crc?: number
  /** Version needed to extract; 45 marks zip64. */
  versionNeeded?: number
}

export interface ZipOptions {
  comment?: string
  disk?: number
  zip64Locator?: boolean
}

const enc = new TextEncoder()
const bytesOf = (data: Uint8Array | string | undefined) =>
  typeof data === "string" ? enc.encode(data) : (data ?? new Uint8Array())

/** Builds a zip archive from entries in the given order. */
export const makeZip = (entries: ZipEntry[], options: ZipOptions = {}) => {
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const raw = bytesOf(entry.data)
    const method = entry.method ?? 8
    const body = method === 8 ? new Uint8Array(deflateRawSync(raw, { level: 9 })) : raw
    const name = enc.encode(entry.name)
    const localName = enc.encode(entry.localName ?? entry.name)
    const extra = entry.extra ?? new Uint8Array()
    const flags = entry.flags ?? 0x0800
    const crc = entry.crc ?? Number(Bun.hash.crc32(raw))
    const size = entry.size ?? raw.length
    const csize = entry.csize ?? body.length
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, entry.localSignature ?? 0x04034b50, true)
    local.setUint16(4, entry.versionNeeded ?? 20, true)
    local.setUint16(6, flags, true)
    local.setUint16(8, entry.localMethod ?? method, true)
    local.setUint16(12, 0x21, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, entry.localCsize ?? csize, true)
    local.setUint32(22, entry.localSize ?? size, true)
    local.setUint16(26, localName.length, true)
    local.setUint16(28, extra.length, true)
    const head = new Uint8Array(local.buffer)
    chunks.push(head, localName, extra, body)

    const cd = new DataView(new ArrayBuffer(46))
    cd.setUint32(0, 0x02014b50, true)
    cd.setUint16(4, entry.madeBy ?? 0x0314, true)
    cd.setUint16(6, entry.versionNeeded ?? 20, true)
    cd.setUint16(8, flags, true)
    cd.setUint16(10, method, true)
    cd.setUint16(14, 0x21, true)
    cd.setUint32(16, crc, true)
    cd.setUint32(20, csize, true)
    cd.setUint32(24, size, true)
    cd.setUint16(28, name.length, true)
    cd.setUint16(30, extra.length, true)
    cd.setUint32(38, entry.external ?? ((entry.mode ?? 0o100644) << 16) >>> 0, true)
    cd.setUint32(42, offset, true)
    central.push(new Uint8Array(cd.buffer), name, extra)
    offset += head.length + localName.length + extra.length + body.length
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0)
  const tail: Uint8Array[] = []
  if (options.zip64Locator) {
    const loc = new DataView(new ArrayBuffer(20))
    loc.setUint32(0, 0x07064b50, true)
    tail.push(new Uint8Array(loc.buffer))
  }
  const comment = enc.encode(options.comment ?? "")
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(4, options.disk ?? 0, true)
  end.setUint16(6, options.disk ?? 0, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, cdSize, true)
  end.setUint32(16, offset, true)
  end.setUint16(20, comment.length, true)
  return Buffer.concat([...chunks, ...central, ...tail, new Uint8Array(end.buffer), comment])
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

interface Manifest {
  schema: number
  name: string
  version: string
  execution: string
  capabilities: string[]
  files: { path: string; sha256: string; bytes: number }[]
}

export interface PackageOptions {
  /** Edits the generated manifest before it is zipped. */
  manifest?: (manifest: Manifest) => Record<string, unknown>
  /** Extra entries appended after the listed files (not in the manifest). */
  extra?: ZipEntry[]
}

/** Builds a C-PKG package archive with a generated `.redrob-package.json` and returns its index fields. */
export const makePackage = (
  name: string,
  version: string,
  files: Record<string, string | Uint8Array>,
  options: PackageOptions = {},
) => {
  const rows = Object.keys(files)
    .sort()
    .map((path) => {
      const data = bytesOf(files[path])
      return { path, sha256: sha256(data), bytes: data.length }
    })
  const base: Manifest = { schema: 1, name, version, execution: "either", capabilities: [], files: rows }
  const manifest = options.manifest ? options.manifest(base) : base
  const entries: ZipEntry[] = [
    { name: ".redrob-package.json", data: JSON.stringify(manifest) },
    ...rows.map((row) => ({ name: row.path, data: files[row.path] })),
    ...(options.extra ?? []),
  ].sort((a, b) => (a.name < b.name ? -1 : 1))
  const zip = makeZip(entries)
  return { zip, digest: `sha256:${sha256(zip)}`, bytes: zip.length }
}

/** The `expect` argument of verifyPackage for an archive built from raw entries. */
export const expectFor = (zip: Uint8Array, name = "demo", version = "1") => ({
  name,
  version,
  digest: `sha256:${sha256(zip)}`,
  bytes: zip.length,
})
