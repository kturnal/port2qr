import {execFile, spawn} from 'node:child_process'
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {fileURLToPath} from 'node:url'
import {
  processGroupIsRunning as posixProcessGroupIsRunning,
  processIsRunning,
} from '../src/process-liveness.mjs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const cliPath = path.join(packageRoot, 'bin', 'port2qr.mjs')
const fakeTunnelPath = fileURLToPath(new URL('./fake-tunnel.cjs', import.meta.url))
const signalRelayUrl = new URL('./signal-relay.mjs', import.meta.url).href
const isWindows = process.platform === 'win32'
// Windows shutdown can await the CLI's 10-second PowerShell orphan lookup.
const defaultExitTimeoutMs = isWindows ? 12_000 : 8_000

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message())), timeoutMs)
    promise.then(
      value => {
        clearTimeout(timeout)
        resolve(value)
      },
      error => {
        clearTimeout(timeout)
        reject(error)
      }
    )
  })
}

async function waitUntil(check, description, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(20)
  }
  throw new Error(`Timed out waiting for ${description}.`)
}

function matches(value, expected) {
  if (typeof expected === 'string') return value.includes(expected)
  return expected.test(value)
}

function processGroupIsRunning(pid) {
  if (process.platform === 'win32') return processIsRunning(pid)
  return posixProcessGroupIsRunning(pid)
}

async function installFakeCloudflared(binDir, cwd) {
  if (isWindows) {
    // Node.js spawns only real executables on PATH without a shell, so the fake is a copy
    // of node.exe. It handles --version itself, and "cloudflared tunnel ..." runs the
    // "tunnel" script from the CLI's working directory, so the tunnel PID is the fake's own.
    const executablePath = path.join(binDir, 'cloudflared.exe')
    try {
      await link(process.execPath, executablePath)
    } catch {
      await copyFile(process.execPath, executablePath)
    }
    await writeFile(path.join(cwd, 'tunnel'), [
      "process.argv.splice(2, 0, 'tunnel')",
      `require(${JSON.stringify(fakeTunnelPath)})`,
      '',
    ].join('\n'))
    return
  }

  // The immediate version response keeps origin/tunnel timeout cases independent of
  // starting a second Node process. The test script handles custom version modes.
  const executablePath = path.join(binDir, 'cloudflared')
  await writeFile(executablePath, [
    '#!/bin/sh',
    'if [ "$1" = --version ] && [ -z "$PORT2QR_FAKE_PREFLIGHT_MODE" ]; then exit 0; fi',
    'exec "$PORT2QR_TEST_NODE_PATH" "$PORT2QR_TEST_FAKE_TUNNEL_PATH" "$@"',
    '',
  ].join('\n'))
  await chmod(executablePath, 0o755)
}

function taskkillTree(pid) {
  return new Promise(resolve => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 2_000,
      killSignal: 'SIGKILL',
    }, () => resolve())
  })
}

function childIsRunning(child) {
  return child.pid && child.exitCode === null && child.signalCode === null
}

async function disposeRun(run) {
  const {child} = run
  try {
    if (isWindows && childIsRunning(child)) await taskkillTree(child.pid)
    if (childIsRunning(child)) child.kill('SIGKILL')
  } finally {
    // A descendant can still hold the inherited pipe open after the CLI has exited.
    child.stdout.destroy()
    child.stderr.destroy()
    child.channel?.unref()
    if (child.connected) child.disconnect()
    child.unref()
  }
  await run.waitForExit(1_000).catch(() => {})
}

async function forceStopProcessGroup(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  const groupRunning = processGroupIsRunning(pid)
  if (!groupRunning && !processIsRunning(pid)) return
  if (isWindows) {
    await taskkillTree(pid)
    return
  }
  try {
    // Also clean up a recorded process if a regression starts it outside its own group.
    process.kill(groupRunning ? -pid : pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

export async function createCliHarness(t, {fakeCloudflared = true} = {}) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'port2qr-lifecycle-'))
  const homeDir = path.join(tempRoot, 'home')
  const binDir = path.join(tempRoot, 'bin')
  const stateDir = path.join(tempRoot, 'state')
  await Promise.all([
    mkdir(homeDir, {recursive: true}),
    mkdir(binDir, {recursive: true}),
    mkdir(stateDir, {recursive: true}),
  ])
  if (fakeCloudflared) await installFakeCloudflared(binDir, tempRoot)

  const runs = new Set()
  const baseEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    PORT2QR_TEST_FAKE_TUNNEL_PATH: fakeTunnelPath,
    PORT2QR_TEST_NODE_PATH: process.execPath,
    PORT2QR_TEST_STATE_DIR: stateDir,
  }

  function start(args, env = {}) {
    const execArgs = isWindows ? ['--import', signalRelayUrl, cliPath, ...args] : [cliPath, ...args]
    const child = spawn(process.execPath, execArgs, {
      cwd: tempRoot,
      env: {...baseEnv, ...env},
      stdio: ['ignore', 'pipe', 'pipe', ...(isWindows ? ['ipc'] : [])],
    })
    const output = {stdout: '', stderr: ''}
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { output.stdout += chunk })
    child.stderr.on('data', chunk => { output.stderr += chunk })

    const completion = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({code, signal}))
    })
    completion.catch(() => {})

    const run = {
      child,
      get stderr() { return output.stderr },
      get stdout() { return output.stdout },
      signal(signal) {
        if (isWindows) child.send({type: 'signal', signal})
        else child.kill(signal)
      },
      waitForExit(timeoutMs = defaultExitTimeoutMs) {
        return withTimeout(
          completion,
          timeoutMs,
          () => `CLI did not exit within ${timeoutMs}ms.\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`
        )
      },
      waitForOutput(expected, timeoutMs = 5_000) {
        return waitUntil(
          () => matches(`${output.stdout}\n${output.stderr}`, expected),
          `CLI output matching ${expected}`,
          timeoutMs
        )
      },
    }
    runs.add(run)
    child.once('close', () => runs.delete(run))
    return run
  }

  async function readState(name) {
    return readFile(path.join(stateDir, name), 'utf8')
  }

  async function readStateJson(name) {
    return JSON.parse(await readState(name))
  }

  async function waitForState(name, timeoutMs = 5_000) {
    const filePath = path.join(stateDir, name)
    await waitUntil(async () => {
      try {
        await stat(filePath)
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
    }, `${name} to be written`, timeoutMs)
    return filePath
  }

  async function stateExists(name) {
    try {
      await stat(path.join(stateDir, name))
      return true
    } catch (error) {
      if (error.code === 'ENOENT') return false
      throw error
    }
  }

  async function assertProcessStopped(pidFile) {
    await waitForState(pidFile)
    const pid = Number((await readState(pidFile)).trim())
    await waitUntil(
      () => !processGroupIsRunning(pid),
      `process group ${pid} from ${pidFile} to stop`
    )
    return pid
  }

  async function assertPidStopped(pidFile) {
    await waitForState(pidFile)
    const pid = Number((await readState(pidFile)).trim())
    await waitUntil(() => !processIsRunning(pid), `process ${pid} from ${pidFile} to stop`)
    return pid
  }

  t.after(async () => {
    try {
      await Promise.all(Array.from(runs, disposeRun))
    } finally {
      try {
        for (const pidFile of [
          'origin.pid', 'origin-child.pid', 'tunnel.pid', 'tunnel-child.pid', 'preflight.pid', 'preflight-child.pid',
        ]) {
          if (!await stateExists(pidFile)) continue
          const pid = Number((await readState(pidFile)).trim())
          await forceStopProcessGroup(pid)
        }
      } finally {
        await rm(tempRoot, {recursive: true, force: true})
      }
    }
  })

  return {
    binDir,
    cwd: tempRoot,
    homeDir,
    readState,
    readStateJson,
    start,
    stateDir,
    stateExists,
    waitForState,
    assertProcessStopped,
    assertPidStopped,
  }
}

export const originFixturePath = fileURLToPath(
  new URL('./origin-server.mjs', import.meta.url)
)
