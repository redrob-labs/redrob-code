/**
 * Shell commands that only read (`grep`, `cat`, `ls`, `git status`, `sed -n`, ...), for the
 * device approval modes (permission/mobile.ts): in `edits` they run without asking, as file reads do.
 *
 * Conservative on purpose: anything this does not understand is not read-only. A command is
 * read-only when every simple command in it (split on `&&`, `||`, `;`, `|`, newlines, and inside
 * `$(...)`) is a known reader with no writing flag, and nothing writes through a redirection
 * (only `>/dev/null`, `2>/dev/null`, `2>&1`, `&>/dev/null` are allowed). Backticks, `<(...)`,
 * here-docs and `eval`-like commands are never read-only.
 *
 * On Windows (`platform === "win32"`, where the shell is cmd.exe, PowerShell or Git Bash) a few cmd
 * readers (`WIN_READERS`), `nul` redirects, a lone `&` separator and `set NAME=value` are also read-only;
 * `for`, quotes other than `"`, and characters PowerShell or cmd treat as code (`WIN_UNSAFE`) never are.
 */

/** Readers that are read-only with any arguments. */
const READERS = new Set([
  "cat", "head", "tail", "wc", "ls", "ll", "tree", "pwd", "echo", "printf", "true", "false", "test", "[",
  "grep", "egrep", "fgrep", "rg", "ag", "file", "stat", "du", "df", "which", "type", "whereis", "basename",
  "dirname", "realpath", "readlink", "sort", "uniq", "cut", "tr", "nl", "column", "diff", "cmp", "jq",
  "whoami", "id", "uname", "printenv", "cd", "pushd", "popd", "seq", "md5sum",
  "sha1sum", "sha256sum", "od", "hexdump", "strings", "comm", "fold", "rev", "tac", "expand", "paste",
  "identify", "xxd", "nproc", "sleep",
  // Redrob's preview browser in a cloud sandbox: looks at the page, writes only its screenshot.
  "redrob-preview",
])

/** git subcommands that only read. */
const GIT_READ = new Set([
  "status", "diff", "log", "show", "blame", "grep", "ls-files", "ls-tree", "rev-parse", "describe",
  "shortlog", "cat-file", "rev-list", "merge-base", "name-rev", "whatchanged", "reflog",
])

const FIND_WRITES = /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/

const SAFE_REDIRECT = /^(?:[012]?>|&>)\/dev\/null$|^[12]>&[12]$/

/** cmd.exe readers, read-only on win32 with any arguments. */
const WIN_READERS = new Set(["dir", "findstr", "where", "more", "ver"])

/** `>nul`, `2>nul`: cmd's null device. */
const WIN_NUL = /^[012]?>nul$/i

/**
 * Never read-only on win32: `'` (literal in cmd, so it hides `&` from this parser), `( ) { } @` (PowerShell runs
 * code in subexpressions, script blocks and `@(...)`), `^` and `%` (cmd escape and variable expansion), typographic
 * quotes (PowerShell string delimiters), and `\` before a quote, operator, `$` or space (an escape in Git Bash,
 * a plain character in cmd).
 */
const WIN_UNSAFE = /['(){}@^%\u2018-\u201E]|\\[\s"&|;<>$]/

/** Variables a `set` must not change on win32: they pick the programs or config a later reader runs. */
const WIN_RISKY_ENV = /^(path|pathext|comspec|home|userprofile|xdg_.*|git_.*|ripgrep_.*|.*pager.*|.*editor.*)$/i

/** Splits on control operators outside quotes; `$(...)` bodies are returned as separate commands. */
function split(command: string, win = false): string[] | null {
  const parts: string[] = []
  let cur = ""
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote === "'") {
      cur += c
      if (c === "'") quote = null
      continue
    }
    if (c === "\\") {
      cur += c + (command[i + 1] ?? "")
      i++
      continue
    }
    if (c === "`") return null
    if (c === "$" && command[i + 1] === "(") {
      if (command[i + 2] === "(") return null // arithmetic: keep it simple
      let depth = 1
      let j = i + 2
      let q: string | null = null
      for (; j < command.length && depth > 0; j++) {
        const d = command[j]!
        if (q) {
          if (d === q) q = null
        } else if (d === "'" || d === '"') q = d
        else if (d === "(") depth++
        else if (d === ")") depth--
      }
      if (depth !== 0) return null
      const inner = split(command.slice(i + 2, j - 1))
      if (!inner) return null
      parts.push(...inner)
      cur += "X"
      i = j - 1
      continue
    }
    if (quote === '"') {
      cur += c
      if (c === '"') quote = null
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      cur += c
      continue
    }
    if (c === "<" && (command[i + 1] === "(" || command[i + 1] === "<")) return null
    if (c === ">" && command[i + 1] === "(") return null
    if (c === "&" && command[i + 1] === "&") {
      parts.push(cur)
      cur = ""
      i++
      continue
    }
    if (c === "|") {
      parts.push(cur)
      cur = ""
      if (command[i + 1] === "|") i++
      continue
    }
    if (c === ";" || c === "\n") {
      parts.push(cur)
      cur = ""
      continue
    }
    if (c === "&" && command[i + 1] !== ">" && command[i - 1] !== ">") {
      if (!win) return null // background job
      // cmd.exe runs `a & b` one after the other: check each part.
      parts.push(cur)
      cur = ""
      continue
    }
    cur += c
  }
  if (quote) return null
  parts.push(cur)
  return parts
}

/** Words of one simple command with quotes removed; redirections kept as their own words. */
function words(part: string): string[] {
  const out: string[] = []
  let token: string | null = null
  let quote: string | null = null
  for (let i = 0; i < part.length; i++) {
    const c = part[i]!
    if (quote) {
      if (c === quote) quote = null
      else if (c === "\\" && quote === '"') token += part[++i] ?? ""
      else token += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      token ??= ""
      continue
    }
    if (c === "\\") {
      token = (token ?? "") + (part[++i] ?? "")
      continue
    }
    if (/\s/.test(c)) {
      if (token !== null) out.push(token)
      token = null
      continue
    }
    token = (token ?? "") + c
  }
  if (token !== null) out.push(token)
  return out
}

function simpleReadOnly(part: string, win: boolean): boolean {
  const list = words(part.trim())
  // Redirections: only to /dev/null (or nul on win32) or between stdout/stderr.
  const args: string[] = []
  for (let i = 0; i < list.length; i++) {
    const w = list[i]!
    if (/^(?:[012]?>>?|&>>?)/.test(w) || w.includes(">")) {
      const joined = /^(?:[012]?>|&>)$/.test(w) ? w + (list[++i] ?? "") : w
      if (!SAFE_REDIRECT.test(joined) && !(win && WIN_NUL.test(joined))) return false
      continue
    }
    if (/^[012]?</.test(w)) {
      if (w === "<" || /^[012]?<$/.test(w)) i++
      continue
    }
    args.push(w)
  }
  return argsReadOnly(args, win)
}

/** `sort` writes with `-o`/`--output`/`/o` and runs a program with `--compress-program`. */
function sortWrites(rest: string[], win: boolean): boolean {
  return rest.some((a) => /^-[^-]*o/.test(a) || /^--(o|c)/.test(a) || (win && /^\/o/i.test(a)))
}

/** `uniq [OPTION]... [INPUT [OUTPUT]]`: a second positional is the file it writes. */
function uniqWrites(rest: string[]): boolean {
  let positional = 0
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (a === "--") {
      positional += rest.length - i - 1
      break
    }
    if (/^-[fsw]$/.test(a)) i++
    else if (a === "-" || !a.startsWith("-")) positional++
  }
  return positional > 1
}

/** Shell keywords around a loop or test body: they run nothing themselves. */
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}", "(", ")"])
const ENDS = new Set(["done", "fi", "esac"])

/** One simple command's words (redirections already checked and taken out). */
function argsReadOnly(input: string[], win: boolean): boolean {
  const args = [...input]
  // Leading VAR=value assignments and loop/test keywords.
  for (;;) {
    if (args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0]!)) args.shift()
    else if (args.length && KEYWORDS.has(args[0]!)) args.shift()
    else break
  }
  if (!args.length) return true
  // cmd.exe runs a `for` body inside the same simple command, so on win32 no `for` is read-only.
  if (win && args[0]!.toLowerCase() === "for") return false
  // `for f in a b`: the list only names things (substitutions in it are checked on their own).
  if (args[0] === "for") return true
  if (ENDS.has(args[0]!)) return args.length === 1
  const [cmd, ...rest] = args
  let name = cmd!.split("/").pop()!
  if (win) name = name.toLowerCase().replace(/\.exe$/, "")
  if (name === "sort") return !sortWrites(rest, win)
  if (name === "uniq") return !uniqWrites(rest)
  // `date` sets the clock on win32 unless it is `date /t`.
  if (name === "date") return !win || (rest.length === 1 && rest[0]!.toLowerCase() === "/t")
  // `tree -o FILE` writes; `rg --pre CMD` runs CMD on every file.
  if (name === "tree" && rest.some((a) => /^-[^-]*o/.test(a))) return false
  if (name === "rg" && rest.some((a) => a.startsWith("--pre"))) return false
  if (READERS.has(name)) return true
  if (win && WIN_READERS.has(name)) return true
  // `set NAME=value`: one assignment for the rest of the line, never one that changes which program or config runs.
  if (win && name === "set") {
    const [assignment, ...extra] = rest
    const variable = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(assignment ?? "")?.[1]
    return extra.length === 0 && variable !== undefined && !WIN_RISKY_ENV.test(variable)
  }
  if (name === "xargs") {
    let i = 0
    while (i < rest.length && rest[i]!.startsWith("-")) i += /^-(n|I|L|P|d|s|E)$/.test(rest[i]!) ? 2 : 1
    return i < rest.length && argsReadOnly(rest.slice(i), win)
  }
  // awk that only prints: no system(), pipes, redirections or getline in its program.
  if (name === "awk" || name === "gawk" || name === "mawk")
    return !rest.some((a) => /system\s*\(|getline|[|>]|\bfflush\b/.test(a))
  if (name === "find") return !rest.some((a) => FIND_WRITES.test(a))
  if (name === "sed") {
    if (rest.some((a) => a === "-i" || a.startsWith("-i") || a.startsWith("--in-place"))) return false
    if (!rest.some((a) => a === "-n" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) return false
    // Script commands that write a file or run one.
    return !rest.some((a) => /(^|[;}\s])[wWe]\s|(^|[;}\s])[wW]$/.test(a))
  }
  if (name === "git") {
    let i = 0
    while (i < rest.length && rest[i]!.startsWith("-")) {
      // `-c core.fsmonitor=CMD` and friends make a read run a program.
      if (rest[i] === "-c" || rest[i]!.startsWith("--config-env")) return false
      i += rest[i] === "-C" ? 2 : 1
    }
    const sub = rest[i]
    if (!sub) return false
    if (GIT_READ.has(sub)) return !rest.slice(i + 1).some((a) => a === "--output" || a.startsWith("--output="))
    if (sub === "branch" || sub === "tag" || sub === "remote" || sub === "stash")
      return rest.slice(i + 1).every((a) => ["-a", "-r", "-v", "-vv", "--list", "-l", "list", "show", "--show-current"].includes(a))
    return false
  }
  return false
}

export function isReadOnlyCommand(command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!command.trim() || command.length > 4000) return false
  const win = platform === "win32"
  if (win && WIN_UNSAFE.test(command)) return false
  const parts = split(command, win)
  if (!parts) return false
  const simple = parts.map((p) => p.trim()).filter(Boolean)
  return simple.length > 0 && simple.every((part) => simpleReadOnly(part, win))
}

/** System folders a sandbox command must not delete from. */
const SYSTEM_DIRS = /^\/(bin|boot|dev|etc|lib|lib64|opt|proc|root|sbin|sys|usr|var|home)(\/|$)/

/** Is one delete target the machine, home, a system folder or the sandbox's own tools? */
function wreckTarget(raw: string): boolean {
  const t = raw.replace(/^["']|["']$/g, "")
  if (t === "/" || t === "/*" || t === "~" || t === "~/" || t === "$HOME" || t === "$HOME/" || t === "/." || t === "/..") return true
  if (SYSTEM_DIRS.test(t)) return true
  if (t.startsWith("/vercel/sandbox") && !t.startsWith("/vercel/sandbox/repo")) return true
  return /(^|\/)\.redrob(\/|$)/.test(t)
}

/**
 * In a disposable sandbox almost anything may run; these still ask: deleting the machine, home,
 * system folders or the sandbox's own tools (outside the repository), piping a download into a
 * shell, disk and power commands, and killing everything or the engine.
 */
export function isSandboxDestructive(command: string): boolean {
  const c = command.replace(/\s+/g, " ")
  for (const m of c.matchAll(/(?:^|[;&|(\s])(?:sudo\s+)?rm\s+([^;&|]*)/g)) {
    if ((m[1] ?? "").split(" ").some((t) => t && !t.startsWith("-") && wreckTarget(t))) return true
  }
  if (/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(c)) return true
  if (/\b(mkfs(\.\w+)?|fdisk|parted|shutdown|reboot|poweroff|halt)\b/.test(c)) return true
  if (/\bdd\b[^;&|]*\bof=\/dev\//.test(c)) return true
  if (/\bkill\s+(-9\s+)?-1\b|\bpkill\b[^;&|]*\bredrob\b|\bkillall\b/.test(c)) return true
  return false
}
