import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import process from 'node:process'

// The Windows fake executable is node.exe, which handles --version itself. For the
// version fixtures that start a helper, send that invocation to the same test script as on POSIX.
if (process.env.PORT2QR_FAKE_PREFLIGHT_MODE) {
  const spawn = childProcess.spawn
  childProcess.spawn = (file, args, options) => {
    if (file === 'cloudflared' && args[0] === '--version') {
      return spawn(process.execPath, [process.env.PORT2QR_TEST_FAKE_TUNNEL_PATH, ...args], options)
    }
    return spawn(file, args, options)
  }
  syncBuiltinESMExports()
}

// Windows cannot deliver SIGINT or SIGTERM to another process: child.kill() terminates it
// outright. The lifecycle harness preloads this module on Windows and sends the signal
// name over IPC, so the CLI runs the same handlers that Ctrl+C would trigger.
process.on('message', message => {
  if (message?.type === 'signal') process.emit(message.signal, message.signal)
})
// The IPC channel must not keep the CLI alive after it finishes.
process.channel?.unref()
