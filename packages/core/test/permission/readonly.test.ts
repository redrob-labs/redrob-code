import { describe, expect, test } from "bun:test"
import { isReadOnlyCommand } from "@redrob-code/core/permission/readonly"

const win = (command: string) => isReadOnlyCommand(command, "win32")
const posix = (command: string) => isReadOnlyCommand(command, "linux")

describe("read-only commands by platform", () => {
  test("win32 for is not read-only", () => {
    for (const command of [
      "for %f in (*) do del /q %f",
      "for /r C:\\kbd %f in (*) do del %f",
      "FOR /F %a IN (list.txt) DO type %a",
      "for f in a b; do wc -l $f; done",
      "dir & for %f in (*) do del %f",
    ])
      expect(win(command)).toBe(false)
    // POSIX keeps checking the loop body as its own command.
    expect(posix("for f in a b; do wc -l $f; done")).toBe(true)
  })

  test("sort and uniq output forms are not read-only", () => {
    for (const check of [win, posix]) {
      for (const command of [
        "sort -o important.txt empty.txt",
        "sort -uo important.txt empty.txt",
        "sort --output=important.txt a",
        "sort --output important.txt a",
        "sort --compress-program=sh a",
        "uniq a.txt important.txt",
        "uniq -c a.txt important.txt",
        "uniq -- a.txt important.txt",
        "tree -o out.txt",
        "rg --pre ./x.sh pattern",
        "git -c core.fsmonitor=./x.sh status",
      ])
        expect(check(command)).toBe(false)
      for (const command of ["sort -u a.txt", "sort -k 2 a | uniq -c", "uniq -f 1 a.txt", "git -C apps log -1"])
        expect(check(command)).toBe(true)
    }
    for (const command of ["sort /o C:\\x\\a.txt b.txt", "SORT /O C:\\x\\a.txt b.txt", "sort.exe /output a b"])
      expect(win(command)).toBe(false)
    // A POSIX path that starts with /o is just an input file.
    expect(posix("sort /opt/list.txt")).toBe(true)
  })

  test("win32 date only with /t", () => {
    expect(win("date /t")).toBe(true)
    expect(win("DATE /T")).toBe(true)
    for (const command of ["date", "date 01-01-2020", "date /t 01-01-2020", "date +%Y"]) expect(win(command)).toBe(false)
    expect(posix("date +%Y")).toBe(true)
  })

  test("win32 readers and separators", () => {
    for (const command of [
      "dir /b C:\\kbd\\run",
      'dir /b "C:\\Program Files\\Redrob" 2>nul',
      'findstr /n /i "murky" C:\\kbd\\run\\brief.md',
      'FINDSTR /N /I "a|b" brief.md',
      "where python3.12",
      "where.exe git",
      "ver",
      "type x 2>nul | more +0",
      "type a.md > nul",
      "type a.md 2> NUL",
      "dir /b references & type references\\a.md & type references\\b.md",
      "cd C:\\kbd && dir /b && findstr x a.md",
      "git status & git diff --stat",
    ])
      expect(win(command)).toBe(true)
    for (const command of [
      "dir & del x",
      "type a.md > out.txt",
      "type a.md >> nul",
      "echo 'a & del x'",
      "echo a ^& del x",
      "dir C:\\x\\& del y",
      'findstr "unterminated a.md',
      "dir | where { Remove-Item $_ }",
      "echo (Remove-Item x)",
      "echo $(Remove-Item x)",
      "echo @(Remove-Item x)",
      'echo %OS:Q="% & mkdir pwned-dir & rem "',
      'echo "x\u201C ; mkdir pwned-ps ; echo \u201C"',
      "Get-ChildItem | Remove-Item",
    ])
      expect(win(command)).toBe(false)
    // POSIX: a lone & is a background job and the Windows readers are unknown.
    expect(posix("ls & rm x")).toBe(false)
    expect(posix("ls & ls")).toBe(false)
    expect(posix("dir /b 2>nul")).toBe(false)
    expect(posix("findstr x a.md")).toBe(false)
  })

  test("win32 set assignment", () => {
    expect(win("set PYTHONUTF8=1&& findstr x a.md")).toBe(true)
    expect(win("set PYTHONUTF8=1 & dir /b")).toBe(true)
    for (const command of [
      "set",
      "set /a x=1+1",
      "set /p x=",
      "set X=1 Y=2",
      "set 1X=1",
      "set PATH=C:\\evil & findstr x a",
      "set PATHEXT=.X & where x",
      "set GIT_EXTERNAL_DIFF=evil & git diff",
      "set HOME=C:\\evil && git status",
      "set PYTHONUTF8=1&& python scripts\\build.py",
    ])
      expect(win(command)).toBe(false)
    expect(posix("set X=1")).toBe(false)
  })
})
