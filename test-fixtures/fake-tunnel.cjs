const {spawn} = require('node:child_process')
const {existsSync, mkdirSync, writeFileSync, writeSync} = require('node:fs')
const path = require('node:path')
const process = require('node:process')

const args = process.argv.slice(2)
const stateDir = process.env.PORT2QR_TEST_STATE_DIR
if (args[0] === '--version') {
  const mode = process.env.PORT2QR_FAKE_PREFLIGHT_MODE
  if (mode === 'hang' || mode === 'helper') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'})
    writeFileSync(path.join(stateDir, 'preflight-child.pid'), `${child.pid}\n`)
    writeFileSync(path.join(stateDir, 'preflight.pid'), `${process.pid}\n`)
    if (mode === 'hang') {
      setInterval(() => {}, 1_000)
      return
    }
  }
  process.stdout.write('cloudflared version test-fixture\n')
  process.exit(0)
}
if (args[0] !== 'tunnel') {
  throw new Error(`Unexpected fake cloudflared command: ${args.join(' ')}`)
}

if (!stateDir) throw new Error('PORT2QR_TEST_STATE_DIR is required')

mkdirSync(stateDir, {recursive: true})
writeFileSync(path.join(stateDir, 'tunnel.pid'), `${process.pid}\n`)
writeFileSync(
  path.join(stateDir, 'tunnel-args.json'),
  `${JSON.stringify(args)}\n`
)

function stop(signal) {
  writeFileSync(path.join(stateDir, 'tunnel-stopped'), `${signal}\n`)
  process.exit(0)
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => stop(signal))
}

const mode = process.env.PORT2QR_FAKE_TUNNEL_MODE ?? 'url'
const delayMs = Number(process.env.PORT2QR_FAKE_TUNNEL_DELAY_MS ?? 25)
const url = process.env.PORT2QR_FAKE_TUNNEL_URL ?? 'https://deterministic-test.trycloudflare.com'

if (mode === 'url' || mode === 'exit') {
  setTimeout(() => {
    if (mode === 'exit') {
      const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: ['ignore', 'inherit', 'inherit'],
      })
      writeFileSync(path.join(stateDir, 'tunnel-child.pid'), `${helper.pid}\n`)
      process.stderr.write(`INF early tunnel output\n${'x'.repeat(12_000)}\n`)
      const exitMarker = path.join(stateDir, 'tunnel-exit')
      setInterval(() => {
        if (!existsSync(exitMarker)) return
        writeSync(1, 'INF simulated late cloudflared stdout\n')
        writeSync(2, `${'y'.repeat(6_000)}\nERR simulated late cloudflared failure\n`)
        process.exit(Number(process.env.PORT2QR_FAKE_TUNNEL_EXIT_CODE ?? 18))
      }, 20)
    }
    process.stderr.write(`INF Your quick Tunnel has been created! ${url}\n`)
  }, delayMs)
} else if (mode === 'gated-url') {
  const readyMarker = path.join(stateDir, 'tunnel-publish-url')
  const publish = setInterval(() => {
    if (!existsSync(readyMarker)) return
    clearInterval(publish)
    process.stderr.write(`INF Your quick Tunnel has been created! ${url}\n`)
  }, 20)
} else if (mode === 'fail') {
  setTimeout(() => {
    process.stderr.write('ERR simulated cloudflared failure\n')
    process.exit(Number(process.env.PORT2QR_FAKE_TUNNEL_EXIT_CODE ?? 17))
  }, delayMs)
} else if (mode !== 'delay') {
  throw new Error(`Unknown fake tunnel mode: ${mode}`)
}

setInterval(() => {}, 1_000)
