#!/usr/bin/env node

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import qrcode from 'qrcode-terminal'
import {resolveCommand} from '../src/command.mjs'
import {HELP, parseArgs} from '../src/options.mjs'
import {spawnProcessTree, stopProcessTree, stopProcessTreeSync} from '../src/process-tree.mjs'
import {findQuickTunnelUrl} from '../src/tunnel-url.mjs'

const require = createRequire(import.meta.url)
const {version} = require('../package.json')
const TUNNEL_OUTPUT_DRAIN_MS = 250
const children = new Map()
const originCancellation = new AbortController()
let shuttingDown = false
let cancellationReason
let recentTunnelOutput = ''
let rejectUnexpectedExit
let resolveStop

class StopRequestedError extends Error {}

const unexpectedExit = new Promise((_, reject) => {
  rejectUnexpectedExit = reject
})
unexpectedExit.catch(() => {})

const stopRequested = new Promise(resolve => {
  resolveStop = resolve
})

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    shuttingDown = true
    cancellationReason ??= new StopRequestedError()
    resolveStop(signal)
  })
}

function throwIfCancelled() {
  if (cancellationReason) throw cancellationReason
}

async function raceWithStop(promise) {
  const stopped = Symbol('stopped')
  const result = await Promise.race([
    promise,
    unexpectedExit,
    stopRequested.then(() => stopped),
  ])
  if (result === stopped) throw cancellationReason ?? new StopRequestedError()
  return result
}

function describeExit(label, code, signal) {
  const reason = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
  return new Error(`${label} exited unexpectedly (${reason}).`)
}

function monitor(child, label) {
  children.set(child, null)
  child.once('error', error => {
    if (!shuttingDown) {
      cancellationReason ??= new Error(`${label} could not start: ${error.message}`)
      rejectUnexpectedExit(cancellationReason)
    }
  })
  child.once('exit', (code, signal) => {
    if (!shuttingDown) {
      cancellationReason ??= describeExit(label, code, signal)
      rejectUnexpectedExit(cancellationReason)
    }
  })
}

function stopChild(child) {
  const pending = children.get(child)
  if (pending) return pending

  const cleanup = stopProcessTree(child)
  children.set(child, cleanup)
  return cleanup
}

async function verifyCloudflared(timeoutMs) {
  const child = spawnProcessTree('cloudflared', ['--version'], {stdio: 'ignore'})
  children.set(child, null)
  let timeout
  try {
    await raceWithStop(new Promise((resolve, reject) => {
      timeout = setTimeout(() => {
        reject(new Error(`cloudflared --version did not finish within ${timeoutMs / 1_000} seconds.`))
      }, timeoutMs)
      child.once('error', error => {
        if (error.code === 'ENOENT') {
          reject(new Error('cloudflared is not installed or is not on PATH. See: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/'))
        } else {
          reject(new Error(`Could not run cloudflared: ${error.message}`))
        }
      })
      child.once('exit', (code, signal) => {
        if (code === 0) resolve()
        else reject(describeExit('cloudflared --version', code, signal))
      })
    }))
    // Clean up any helpers left by a successful wrapper while startup continues.
    stopChild(child).then(() => children.delete(child), () => {})
  } finally {
    clearTimeout(timeout)
  }
}

function checkCloudflaredConfig() {
  const configNames = ['config.yml', 'config.yaml']
  const configDir = path.join(os.homedir(), '.cloudflared')
  const existingConfig = configNames.find(name => fs.existsSync(path.join(configDir, name)))
  if (existingConfig) {
    throw new Error(
      `Cloudflare Quick Tunnels do not support ~/.cloudflared/${existingConfig}. ` +
      'Temporarily move that file, then run port2qr again.'
    )
  }
}

function requestOrigin(origin, hostHeader, signal) {
  return new Promise(resolve => {
    const client = origin.protocol === 'https:' ? https : http
    const request = client.get(origin, {
      signal,
      headers: {Host: hostHeader ?? origin.host},
      // Keep TLS identity tied to the origin URL. Only localhost needs SNI.
      servername: origin.hostname === 'localhost' ? origin.hostname : '',
    }, response => {
      resolve(response.statusCode >= 200 && response.statusCode < 500)
      response.destroy()
    })
    const timeout = setTimeout(() => request.destroy(), 1_000)
    request.once('close', () => {
      clearTimeout(timeout)
      resolve(false)
    })
    request.once('error', () => resolve(false))
  })
}

async function prepareOrigin({origin, readyPath, hostHeader, timeoutMs, command, urlOnly}, log) {
  const probeUrl = new URL(origin)
  probeUrl.pathname = readyPath
  const deadline = new AbortController()
  const signal = AbortSignal.any([deadline.signal, originCancellation.signal])
  const timeout = setTimeout(() => {
    deadline.abort(new Error(`The origin did not become ready at ${probeUrl.href} within ${timeoutMs / 1_000} seconds.`))
  }, timeoutMs)

  try {
    if (command.length > 0) {
      const alreadyResponding = await requestOrigin(probeUrl, hostHeader, signal)
      signal.throwIfAborted()
      if (alreadyResponding) {
        throw new Error(`The origin is already responding at ${probeUrl.href}; omit the command after -- to tunnel it.`)
      }
      startCommand(command, urlOnly, log)
    }

    for (;;) {
      const ready = await requestOrigin(probeUrl, hostHeader, signal)
      signal.throwIfAborted()
      if (ready) return
      await delay(250, undefined, {signal})
    }
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

function startCommand(command, urlOnly, log) {
  const {file, args} = resolveCommand(command)
  log(`Starting local command: ${command[0]} (${command.length - 1} argument(s))`)
  const stdio = urlOnly ? ['inherit', process.stderr, 'inherit'] : 'inherit'
  const child = spawnProcessTree(file, args, {stdio})
  monitor(child, 'Local command')
}

function startTunnel(origin, hostHeader, log) {
  const args = ['tunnel', '--url', origin.href]
  if (hostHeader) args.push('--http-host-header', hostHeader)
  args.push('--no-autoupdate')

  log('Starting a temporary Cloudflare Quick Tunnel ...')
  const child = spawnProcessTree('cloudflared', args, {stdio: ['ignore', 'pipe', 'pipe']})
  monitor(child, 'Cloudflare Tunnel')
  return child
}

function waitForTunnelUrl(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`Cloudflare did not provide a Quick Tunnel URL within ${timeoutMs / 1_000} seconds.`))
    }, timeoutMs)
    timeout.unref()

    const inspect = chunk => {
      recentTunnelOutput = `${recentTunnelOutput}${chunk}`.slice(-16_000)
      if (settled) return
      const url = findQuickTunnelUrl(recentTunnelOutput)
      if (!url) return
      settled = true
      clearTimeout(timeout)
      resolve(url)
    }

    child.stdout.setEncoding('utf8').on('data', inspect)
    child.stderr.setEncoding('utf8').on('data', inspect)
  })
}

function renderQr(url) {
  console.log(`\n${url}\n`)
  qrcode.generate(url, {small: true}, qr => process.stdout.write(`${qr}\n`))
  console.log('Scan the QR code on your phone. Press Ctrl+C to stop the tunnel and expire the URL.')
}

function stopChildrenSynchronously() {
  shuttingDown = true
  for (const child of children.keys()) {
    try {
      stopProcessTreeSync(child)
    } catch {
      // Best effort during process exit; async cleanup handles normal exits.
    }
  }
}

process.once('exit', stopChildrenSynchronously)

async function run(options) {
  const log = options.urlOnly ? console.error : console.log
  let failed = false
  let tunnelProcess
  let tunnelClosed
  try {
    await verifyCloudflared(options.timeoutMs)
    throwIfCancelled()
    checkCloudflaredConfig()

    await raceWithStop(prepareOrigin(options, log))
    throwIfCancelled()

    tunnelProcess = startTunnel(options.origin, options.hostHeader, log)
    tunnelClosed = new Promise(resolve => tunnelProcess.once('close', resolve))
    const url = await raceWithStop(waitForTunnelUrl(tunnelProcess, options.timeoutMs))
    const shareUrl = `${url}${options.urlSuffix ?? ''}`
    log('\nWARNING: This URL is public to anyone who has it while port2qr is running.')
    if (options.urlOnly) console.log(shareUrl)
    else renderQr(shareUrl)

    await Promise.race([stopRequested, unexpectedExit])
  } catch (error) {
    if (!(error instanceof StopRequestedError)) {
      failed = true
      console.error(`\nport2qr: ${error.message}`)
    }
  } finally {
    shuttingDown = true
    originCancellation.abort(cancellationReason)
    if (!failed) log('\nStopping port2qr ...')
    try {
      await Promise.all(Array.from(children.keys(), stopChild))
    } finally {
      if (failed && tunnelProcess) {
        // Start cleanup before draining logs because descendants can keep the pipes open.
        await Promise.race([tunnelClosed, delay(TUNNEL_OUTPUT_DRAIN_MS, undefined, {ref: false})])
        tunnelProcess.stdout.destroy()
        tunnelProcess.stderr.destroy()
        const output = recentTunnelOutput.trim()
        if (output) {
          console.error('\nRecent cloudflared output:')
          console.error(output)
        }
      }
    }
    process.exitCode = failed ? 1 : 0
  }
}

let options
try {
  options = parseArgs(process.argv.slice(2))
} catch (error) {
  console.error(`port2qr: ${error.message}`)
  console.error('Run port2qr --help for usage.')
  process.exitCode = 1
}

if (options?.action === 'help') console.log(HELP)
else if (options?.action === 'version') console.log(version)
else if (options?.action === 'run') await run(options)
