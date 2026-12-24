'use strict'

// Shared synthetic constants and fixtures for R03.6 OSC 7501 tests.
// This file contains no real session data and never reads terminal history.

const PROBE = '\x1b]7501;?\x1b\\'
const REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'
const DA1 = '\x1b[c'
const DA1_REPLY_RE = /\x1b\[\?[0-9;]*c/
const ST = '\x1b\\'
const BEL = '\x07'
const report = (body, end = ST) => '\x1b]7501;' + body + end

// Synthetic foreground process source (compiled as ./codex and ./claude). It
// only writes fixed OSC reports when a runner changes its control byte; it
// never reads stdin, screen or user input.
const REPORT_FIXTURE_C = `
#include <stdio.h>
#include <unistd.h>
#include <fcntl.h>
#include <string.h>
int main(int argc, char **argv) {
  if (argc < 3) return 2;
  const char *control = argv[1];
  const char *own = argv[2];
  int last = 0;
  for (;;) {
    int fd = open(control, O_RDONLY);
    char c = 0;
    if (fd >= 0) {
      if (read(fd, &c, 1) != 1) c = 0;
      close(fd);
    }
    if (c && c != last) {
      last = c;
      if (c == 'e') return 0;
      if (c == 'w') printf("\\033]7501;state=working:app=%s\\033\\\\", own);
      else if (c == 'b') printf("\\033]7501;state=blocked:kind=question:app=%s\\033\\\\", own);
      else if (c == 'f') printf("\\033]7501;state=blocked:kind=question:app=codex\\033\\\\");
      else if (c == 'd') printf("\\033]7501;state=done:app=%s\\033\\\\", own);
      else if (c == 'c') printf("\\033]7501;state=clear\\033\\\\");
      fflush(stdout);
    }
    usleep(50000);
  }
}
`

async function runProbe(args) {
  const resultIndex = args.indexOf('--result')
  const resultPath = resultIndex >= 0 ? args[resultIndex + 1] : null
  if (!resultPath) process.exit(2)
  const timeoutIndex = args.indexOf('--timeout')
  const timeoutMs = timeoutIndex >= 0 ? Number(args[timeoutIndex + 1]) : 3000
  const echo = args.includes('--echo')
  let raw = false
  let settled = false
  let buffer = ''
  let timer = null
  let doneResolve
  const done = new Promise(resolve => { doneResolve = resolve })
  const writeResult = code => {
    try {
      const fs = require('node:fs')
      fs.writeFileSync(resultPath, String(code), { encoding: 'utf8', mode: 0o600 })
    } catch { /* fixed code only */ }
  }
  const finish = code => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    process.removeListener('data', onData)
    writeResult(code)
    doneResolve(code)
  }
  function onData(chunk) {
    if (settled) return
    buffer += chunk.toString('latin1')
    if (buffer.length > 4096) return finish(1)
    const replyIndex = buffer.indexOf(REPLY)
    const daMatch = DA1_REPLY_RE.exec(buffer)
    if (daMatch && (replyIndex === -1 || daMatch.index < replyIndex)) return finish(1)
    if (buffer.length && replyIndex !== 0 && !REPLY.startsWith(buffer.slice(0, Math.min(buffer.length, REPLY.length)))) {
      // Any unrelated input or malformed reply is a protocol failure.
    }
    if (replyIndex === 0 && daMatch && daMatch.index >= REPLY.length) {
      const tail = buffer.slice(REPLY.length + daMatch[0].length)
      if (tail.length) return finish(1)
      if (echo) {
        // Reflected reply-like output must not produce a second terminal reply.
        process.stdout.write(REPLY)
        setTimeout(() => {
          if (buffer.length !== REPLY.length + daMatch[0].length) finish(1)
          else finish(0)
        }, 160)
      } else finish(0)
    }
  }
  try {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
      raw = true
    }
    process.stdin.resume()
    process.stdin.on('data', onData)
    timer = setTimeout(() => finish(1), timeoutMs)
    process.stdout.write(PROBE + DA1)
    await done
  } catch {
    finish(1)
    await done
  } finally {
    if (timer) clearTimeout(timer)
    process.removeListener('data', onData)
    try { if (raw) process.stdin.setRawMode(false) } catch { /* restore best effort */ }
    try { process.stdin.pause() } catch { /* ignore */ }
  }
}

if (require.main === module) {
  runProbe(process.argv.slice(2)).then(code => {
    process.exitCode = code
    process.exit(code)
  })
}

module.exports = { PROBE, REPLY, DA1, ST, BEL, report, REPORT_FIXTURE_C, runProbe }
