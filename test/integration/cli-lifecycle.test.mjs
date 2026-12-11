import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import {mkdir, writeFile} from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import qrcode from 'qrcode-terminal'
import {createCliHarness, originFixturePath} from '../../test-fixtures/cli-harness.mjs'

const TEST_TUNNEL_URL = 'https://deterministic-test.trycloudflare.com'
// The CLI escalates to SIGKILL after a 3-second graceful wait, so exiting sooner shows it
// did not keep waiting on stopped descendants (for example zombies left by a non-reaping
// PID 1).
const PROMPT_EXIT_MS = 3_000

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

async function close(server) {
  if (!server.listening) return
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

async function createExistingOrigin(t, {expectedHost, expectedPath} = {}) {
  const requests = []
  const server = http.createServer((request, response) => {
    requests.push(request.url)
    const validHost = !expectedHost || request.headers.host === expectedHost
    const validPath = !expectedPath || request.url === expectedPath
    response.writeHead(validHost && validPath ? 204 : 503)
    response.end()
  })
  const port = await listen(server)
  t.after(() => close(server))
  return {port, server, requests}
}

async function createStallingOrigin(t, {priorResponses = 0, sendHeaders = false} = {}) {
  const started = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let requests = 0
  const server = http.createServer((_request, response) => {
    if (++requests <= priorResponses) {
      response.writeHead(503)
      response.end()
      return
    }
    response.once('close', () => closed.resolve(performance.now()))
    if (sendHeaders) {
      response.writeHead(200, {'Content-Type': 'text/plain'})
      response.flushHeaders()
      const body = setInterval(() => response.write('still sending\n'), 100)
      response.once('close', () => clearInterval(body))
    }
    started.resolve(performance.now())
  })
  const port = await listen(server)
  t.after(() => {
    server.closeAllConnections()
    return close(server)
  })
  return {port, started: started.promise, closed: closed.promise}
}

async function getAvailablePort() {
  const server = net.createServer()
  const port = await listen(server)
  await close(server)
  return port
}

async function originResponds(port) {
  return new Promise(resolve => {
    const request = http.get(`http://127.0.0.1:${port}`, response => {
      response.resume()
      resolve(true)
    })
    request.once('error', () => resolve(false))
  })
}

function assertExit(result, code) {
  assert.equal(result.code, code)
  assert.equal(result.signal, null)
}

test('uses an existing origin without treating it as an owned process', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const origin = await createExistingOrigin(t, {expectedPath: '/'})
  const run = harness.start([String(origin.port), '--timeout', '2'])

  await run.waitForOutput(`\n${TEST_TUNNEL_URL}\n`)
  run.signal('SIGTERM')
  assertExit(await run.waitForExit(), 0)

  assert.match(run.stdout, /Scan the QR code on your phone/)
  assert.match(run.stdout, /Stopping port2qr/)
  assert.equal(run.stderr, '')
  assert.deepEqual(origin.requests, ['/'])
  await harness.assertProcessStopped('tunnel.pid')
  assert.equal(await originResponds(origin.port), true, 'the unowned origin should still be running')
  assert.equal(await harness.stateExists('origin.pid'), false)
})

test('uses the same internationalized Host for the readiness probe and tunnel', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const host = 'xn--r8jz45g.example.test:8443'
  const {port} = await createExistingOrigin(t, {expectedHost: host})
  const run = harness.start([String(port), '--host-header', '例え.example.test:8443', '--timeout', '2'])

  await run.waitForOutput(TEST_TUNNEL_URL)
  run.signal('SIGTERM')
  assertExit(await run.waitForExit(), 0)

  assert.deepEqual(await harness.readStateJson('tunnel-args.json'), [
    'tunnel',
    '--url',
    `http://127.0.0.1:${port}/`,
    '--http-host-header',
    host,
    '--no-autoupdate',
  ])
  await harness.assertProcessStopped('tunnel.pid')
})

test('checks the selected readiness path and Host before starting a command', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const host = 'preview.example.test'
  const {port, requests} = await createExistingOrigin(t, {expectedHost: host, expectedPath: '/healthz'})
  const run = harness.start([
    String(port),
    '--host-header',
    host,
    '--ready-path',
    '/healthz',
    '--timeout',
    '2',
    '--',
    process.execPath,
    originFixturePath,
  ], {PORT2QR_ORIGIN_PORT: String(port)})

  assertExit(await run.waitForExit(), 1)
  assert.match(run.stderr, /The origin is already responding .* omit the command after -- to tunnel it/)
  assert.ok(run.stderr.includes(`http://127.0.0.1:${port}/healthz`))
  assert.deepEqual(requests, ['/healthz'])
  assert.equal(await harness.stateExists('origin.pid'), false)
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('probes an existing origin at the readiness path and applies --append to the URL and QR code', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const expectedPath = '/caf%C3%A9/health%20check'
  const {port, requests} = await createExistingOrigin(t, {expectedPath})
  const origin = `http://127.0.0.1:${port}`
  const defaultRun = harness.start(['--url', origin, '--timeout', '1'])
  assertExit(await defaultRun.waitForExit(), 1)
  assert.ok(defaultRun.stderr.includes(`The origin did not become ready at ${origin}/ within`))
  assert.ok(requests.length > 0 && requests.every(request => request === '/'))
  assert.equal(await harness.stateExists('tunnel.pid'), false)
  requests.length = 0

  const run = harness.start([
    '--url', origin, '--ready-path', '/café/health%20check', '--append', '?myCustomAppend',
  ])
  const shareUrl = `${TEST_TUNNEL_URL}/?myCustomAppend`

  await run.waitForOutput('Scan the QR code on your phone')
  run.signal('SIGTERM')
  assertExit(await run.waitForExit(), 0)

  const qr = await new Promise(resolve => qrcode.generate(shareUrl, {small: true}, resolve))
  assert.ok(run.stdout.includes(`\n${shareUrl}\n\n${qr}\n`))
  assert.deepEqual(requests, [expectedPath])
  const tunnelArgs = await harness.readStateJson('tunnel-args.json')
  assert.equal(tunnelArgs[2], `${origin}/`)
  await harness.assertProcessStopped('tunnel.pid')
})

test('rejects an oversized suffix before checking for cloudflared', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t, {fakeCloudflared: false})
  const run = harness.start(['43210', '--append', `/${'a'.repeat(3_000)}`], {PATH: harness.binDir})

  assertExit(await run.waitForExit(), 1)
  assert.match(run.stderr, /--append must be at most 400 characters after URL encoding/)
  assert.equal(run.stdout, '')
})

test('starts an owned origin and passes command arguments without a shell', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const commandArgs = ['space value', '$HOME', '$(exit 91)', ';', 'exit', '92']
  const run = harness.start([
    String(port),
    '--timeout',
    '3',
    '--',
    process.execPath,
    originFixturePath,
    ...commandArgs,
  ], {
    PORT2QR_ORIGIN_PORT: String(port),
    PORT2QR_ORIGIN_SPAWN_CHILD: '1',
  })

  await run.waitForOutput(TEST_TUNNEL_URL)
  run.signal('SIGTERM')
  assertExit(await run.waitForExit(PROMPT_EXIT_MS), 0)

  assert.deepEqual(await harness.readStateJson('origin-args.json'), commandArgs)
  assert.deepEqual(await harness.readStateJson('tunnel-args.json'), [
    'tunnel',
    '--url',
    `http://127.0.0.1:${port}/`,
    '--http-host-header',
    `127.0.0.1:${port}`,
    '--no-autoupdate',
  ])
  await Promise.all([
    harness.assertProcessStopped('origin.pid'),
    harness.assertPidStopped('origin-child.pid'),
    harness.assertProcessStopped('tunnel.pid'),
  ])
})

test('prints only the appended URL while running and cleans up owned processes', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const suffix = '/dashboard?mode=demo#overview'
  const urlLine = `${TEST_TUNNEL_URL}${suffix}\n`
  const run = harness.start([
    String(port), '--url-only', '--append', suffix, '--timeout', '10', '--', process.execPath, originFixturePath,
  ], {
    PORT2QR_FAKE_TUNNEL_MODE: 'gated-url',
    PORT2QR_ORIGIN_LOG_OUTPUT: '1',
    PORT2QR_ORIGIN_PORT: String(port),
    PORT2QR_ORIGIN_SPAWN_CHILD: '1',
  })

  await Promise.all([
    run.waitForOutput('origin fixture stdout'),
    run.waitForOutput('origin fixture stderr'),
    run.waitForOutput('Starting a temporary Cloudflare Quick Tunnel'),
  ])
  assert.equal(run.stdout, '')
  assert.match(run.stderr, /Starting local command/)
  assert.match(run.stderr, /origin fixture stdout/)
  assert.match(run.stderr, /origin fixture stderr/)

  await writeFile(path.join(harness.stateDir, 'tunnel-publish-url'), '')
  await run.waitForOutput(urlLine)
  assert.equal(run.stdout, urlLine)
  assert.equal(await originResponds(port), true)

  run.signal('SIGINT')
  assertExit(await run.waitForExit(), 0)
  assert.equal(run.stdout, urlLine)
  assert.match(run.stderr, /WARNING: This URL is public/)
  assert.match(run.stderr, /Stopping port2qr/)
  assert.doesNotMatch(run.stderr, /Scan the QR code/)
  await Promise.all([
    harness.assertProcessStopped('origin.pid'),
    harness.assertPidStopped('origin-child.pid'),
    harness.assertProcessStopped('tunnel.pid'),
  ])
})

test('starts a tunnel when an owned origin answers at its readiness path', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const run = harness.start([
    String(port), '--ready-path', '/healthz', '--timeout', '3', '--', process.execPath, originFixturePath,
  ], {
    PORT2QR_ORIGIN_PORT: String(port),
    PORT2QR_ORIGIN_READY_PATH: '/healthz',
  })

  await run.waitForOutput(`\n${TEST_TUNNEL_URL}\n`)
  run.signal('SIGTERM')
  assertExit(await run.waitForExit(), 0)

  assert.equal(run.stderr, '')
  const tunnelArgs = await harness.readStateJson('tunnel-args.json')
  assert.equal(tunnelArgs[2], `http://127.0.0.1:${port}/`)
  await Promise.all([
    harness.assertProcessStopped('origin.pid'),
    harness.assertProcessStopped('tunnel.pid'),
  ])
})

test('reports a missing cloudflared executable', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t, {fakeCloudflared: false})
  const run = harness.start(['43210'], {PATH: harness.binDir})

  const result = await run.waitForExit()

  assertExit(result, 1)
  assert.match(run.stderr, /cloudflared is not installed or is not on PATH/)
  assert.equal(await harness.stateExists('origin.pid'), false)
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('times out a hanging cloudflared version check and stops its entire tree', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const run = harness.start(['43210', '--timeout', '1'], {PORT2QR_FAKE_PREFLIGHT_MODE: 'hang'})

  assertExit(await run.waitForExit(PROMPT_EXIT_MS), 1)
  assert.match(run.stderr, /cloudflared --version did not finish within 1 seconds/)
  await Promise.all([
    harness.assertProcessStopped('preflight.pid'),
    harness.assertPidStopped('preflight-child.pid'),
  ])
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`handles ${signal} during the cloudflared version check`, {timeout: 15_000}, async t => {
    const harness = await createCliHarness(t)
    const run = harness.start(['43210', '--timeout', '10'], {PORT2QR_FAKE_PREFLIGHT_MODE: 'hang'})

    await harness.waitForState('preflight.pid')
    run.signal(signal)
    assertExit(await run.waitForExit(PROMPT_EXIT_MS), 0)

    assert.match(run.stdout, /Stopping port2qr/)
    assert.equal(run.stderr, '')
    await Promise.all([
      harness.assertProcessStopped('preflight.pid'),
      harness.assertPidStopped('preflight-child.pid'),
    ])
    assert.equal(await harness.stateExists('tunnel.pid'), false)
  })
}

test('cleans up helpers left by a successful cloudflared version check', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const {port} = await createExistingOrigin(t)
  const run = harness.start([String(port)], {PORT2QR_FAKE_PREFLIGHT_MODE: 'helper'})

  await run.waitForOutput(TEST_TUNNEL_URL)
  run.signal('SIGTERM')
  assertExit(await run.waitForExit(), 0)

  await Promise.all([
    harness.assertProcessStopped('preflight.pid'),
    harness.assertPidStopped('preflight-child.pid'),
    harness.assertProcessStopped('tunnel.pid'),
  ])
})

test('rejects a conflicting standard Cloudflare configuration file', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const configDir = path.join(harness.homeDir, '.cloudflared')
  await mkdir(configDir, {recursive: true})
  await writeFile(path.join(configDir, 'config.yml'), 'tunnel: intentionally-conflicting\n')
  const run = harness.start(['43210'])

  const result = await run.waitForExit()

  assertExit(result, 1)
  assert.match(run.stderr, /Quick Tunnels do not support ~\/\.cloudflared\/config\.yml/)
  assert.equal(await harness.stateExists('origin.pid'), false)
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('times out waiting for an owned origin and stops its process', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const run = harness.start([
    String(port),
    '--timeout',
    '1',
    '--',
    process.execPath,
    originFixturePath,
  ], {
    PORT2QR_ORIGIN_DELAY_MS: '5000',
    PORT2QR_ORIGIN_PORT: String(port),
  })

  const result = await run.waitForExit()

  assertExit(result, 1)
  assert.match(run.stderr, new RegExp(`origin did not become ready at http://127\\.0\\.0\\.1:${port}/ within 1 seconds`))
  await harness.assertProcessStopped('origin.pid')
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('bounds a probe that receives no headers by the remaining origin timeout', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const origin = await createStallingOrigin(t, {priorResponses: 2})
  const run = harness.start([String(origin.port), '--timeout', '1'])

  const startedAt = await origin.started
  const [closedAt, result] = await Promise.all([origin.closed, run.waitForExit()])
  assertExit(result, 1)

  assert.ok(closedAt - startedAt < 950, 'the probe should close before its own one-second timeout')
  assert.match(run.stderr, /The origin did not become ready/)
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('counts a stalled collision probe against the origin timeout before launching a command', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const origin = await createStallingOrigin(t)
  const run = harness.start([String(origin.port), '--timeout', '1', '--', process.execPath, originFixturePath], {
    PORT2QR_ORIGIN_PORT: String(origin.port),
  })

  await origin.started
  assertExit(await run.waitForExit(), 1)

  assert.match(run.stderr, /The origin did not become ready/)
  assert.doesNotMatch(run.stdout, /Starting local command/)
  await origin.closed
  assert.equal(await harness.stateExists('origin.pid'), false)
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('cancels a stalled collision probe on SIGINT without launching a command', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const origin = await createStallingOrigin(t)
  const run = harness.start([String(origin.port), '--timeout', '10', '--', process.execPath, originFixturePath], {
    PORT2QR_ORIGIN_PORT: String(origin.port),
  })

  await origin.started
  const sentAt = performance.now()
  run.signal('SIGINT')
  const [closedAt, result] = await Promise.all([origin.closed, run.waitForExit()])
  assertExit(result, 0)

  assert.ok(closedAt - sentAt < 900, 'the signal should close the probe before its own timeout')
  assert.doesNotMatch(run.stdout, /Starting local command/)
  assert.equal(run.stderr, '')
  assert.equal(await harness.stateExists('origin.pid'), false)
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('closes the readiness connection when an origin sends headers without ending its response', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const origin = await createStallingOrigin(t, {sendHeaders: true})
  const run = harness.start([String(origin.port), '--timeout', '2'])

  await run.waitForOutput(TEST_TUNNEL_URL)
  await origin.closed
  run.signal('SIGTERM')
  assertExit(await run.waitForExit(PROMPT_EXIT_MS), 0)
  await harness.assertProcessStopped('tunnel.pid')
})

test('retries an unsolicited HTTP upgrade until the origin startup timeout', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  let requests = 0
  const server = http.createServer(request => {
    requests++
    request.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n')
  })
  const port = await listen(server)
  t.after(() => {
    server.closeAllConnections()
    return close(server)
  })
  const run = harness.start([String(port), '--timeout', '1'])

  assertExit(await run.waitForExit(), 1)
  assert.match(run.stderr, /The origin did not become ready/)
  assert.ok(requests > 1)
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('times out waiting for a tunnel URL and stops the tunnel', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const origin = await createExistingOrigin(t)
  const run = harness.start([String(origin.port), '--timeout', '1'], {
    PORT2QR_FAKE_TUNNEL_MODE: 'delay',
  })

  const result = await run.waitForExit()

  assertExit(result, 1)
  assert.match(run.stderr, /Cloudflare did not provide a Quick Tunnel URL within 1 seconds/)
  await harness.assertProcessStopped('tunnel.pid')
  assert.equal(await originResponds(origin.port), true, 'the unowned origin should still be running')
})

test('reports a local command that exits before the origin is ready', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const run = harness.start([
    String(port),
    '--timeout',
    '2',
    '--',
    process.execPath,
    originFixturePath,
  ], {
    PORT2QR_ORIGIN_EXIT_CODE: '23',
    PORT2QR_ORIGIN_PORT: String(port),
    PORT2QR_ORIGIN_SPAWN_CHILD: '1',
  })

  const result = await run.waitForExit()

  assertExit(result, 1)
  assert.match(run.stderr, /Local command exited unexpectedly \(code 23\)/)
  await Promise.all([
    harness.assertProcessStopped('origin.pid'),
    harness.assertPidStopped('origin-child.pid'),
  ])
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('reports a tunnel that exits before publishing a URL with empty stdout in URL-only mode', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const origin = await createExistingOrigin(t)
  const run = harness.start([String(origin.port), '--url-only', '--timeout', '2'], {
    PORT2QR_FAKE_TUNNEL_EXIT_CODE: '17',
    PORT2QR_FAKE_TUNNEL_MODE: 'fail',
  })

  const result = await run.waitForExit()

  assertExit(result, 1)
  assert.equal(run.stdout, '')
  assert.match(run.stderr, /Cloudflare Tunnel exited unexpectedly \(code 17\)/)
  assert.match(run.stderr, /simulated cloudflared failure/)
  await harness.assertProcessStopped('tunnel.pid')
})

test('reports late diagnostics after printing the QR and stops both process trees', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const run = harness.start([
    String(port),
    '--timeout',
    '3',
    '--',
    process.execPath,
    originFixturePath,
  ], {
    PORT2QR_FAKE_TUNNEL_EXIT_CODE: '18',
    PORT2QR_FAKE_TUNNEL_MODE: 'exit',
    PORT2QR_ORIGIN_PORT: String(port),
    PORT2QR_ORIGIN_SPAWN_CHILD: '1',
  })

  await run.waitForOutput('Scan the QR code on your phone')
  assert.equal(run.stderr, '')
  await writeFile(path.join(harness.stateDir, 'tunnel-exit'), '')
  const result = await run.waitForExit()

  assertExit(result, 1)
  assert.ok(run.stdout.includes(TEST_TUNNEL_URL))
  assert.match(run.stderr, /Cloudflare Tunnel exited unexpectedly \(code 18\)/)
  assert.ok(run.stderr.includes('Recent cloudflared output:'))
  assert.ok(run.stderr.includes('INF simulated late cloudflared stdout'))
  assert.ok(run.stderr.includes('ERR simulated late cloudflared failure'))
  assert.ok(!run.stderr.includes('INF early tunnel output'))
  await Promise.all([
    harness.assertProcessStopped('origin.pid'),
    harness.assertPidStopped('origin-child.pid'),
    harness.assertProcessStopped('tunnel.pid'),
    harness.assertPidStopped('tunnel-child.pid'),
  ])
})

test('handles SIGINT while the owned origin is starting', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const run = harness.start([
    String(port),
    '--timeout',
    '10',
    '--',
    process.execPath,
    originFixturePath,
  ], {
    PORT2QR_ORIGIN_DELAY_MS: '5000',
    PORT2QR_ORIGIN_PORT: String(port),
  })

  await harness.waitForState('origin.pid')
  run.signal('SIGINT')
  assertExit(await run.waitForExit(), 0)

  assert.match(run.stdout, /Stopping port2qr/)
  assert.doesNotMatch(run.stderr, /port2qr:/)
  await harness.assertProcessStopped('origin.pid')
  assert.equal(await harness.stateExists('tunnel.pid'), false)
})

test('handles SIGINT while waiting for the tunnel URL', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const run = harness.start([
    String(port),
    '--timeout',
    '10',
    '--',
    process.execPath,
    originFixturePath,
  ], {
    PORT2QR_FAKE_TUNNEL_MODE: 'delay',
    PORT2QR_ORIGIN_PORT: String(port),
    PORT2QR_ORIGIN_SPAWN_CHILD: '1',
  })

  await harness.waitForState('tunnel.pid')
  run.signal('SIGINT')
  assertExit(await run.waitForExit(PROMPT_EXIT_MS), 0)

  assert.match(run.stdout, /Stopping port2qr/)
  assert.doesNotMatch(run.stderr, /port2qr:/)
  await Promise.all([
    harness.assertProcessStopped('origin.pid'),
    harness.assertPidStopped('origin-child.pid'),
    harness.assertProcessStopped('tunnel.pid'),
  ])
})

test('handles SIGINT after printing the QR URL and stops both owned processes', {timeout: 15_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  const run = harness.start([
    String(port),
    '--timeout',
    '3',
    '--',
    process.execPath,
    originFixturePath,
  ], {PORT2QR_ORIGIN_PORT: String(port)})

  await run.waitForOutput(/Scan the QR code on your phone/)
  run.signal('SIGINT')
  assertExit(await run.waitForExit(), 0)

  assert.ok(run.stdout.includes(TEST_TUNNEL_URL))
  assert.match(run.stdout, /Stopping port2qr/)
  await Promise.all([
    harness.assertProcessStopped('origin.pid'),
    harness.assertProcessStopped('tunnel.pid'),
  ])
})

test('runs npm without a shell and stops the whole script tree', {timeout: 30_000}, async t => {
  const harness = await createCliHarness(t)
  const port = await getAvailablePort()
  // npm runs the script through an intermediate shell, so the origin is a grandchild of the
  // owned command (on Windows: node npm-cli.js, then cmd.exe, then the origin).
  await writeFile(path.join(harness.cwd, 'package.json'), `${JSON.stringify({
    private: true,
    scripts: {start: `node ${JSON.stringify(originFixturePath)}`},
  })}\n`)
  const run = harness.start([String(port), '--timeout', '20', '--', 'npm', 'run', 'start'], {
    PORT2QR_ORIGIN_PORT: String(port),
    PORT2QR_ORIGIN_SPAWN_CHILD: '1',
  })

  await run.waitForOutput(/Scan the QR code on your phone/, 20_000)
  run.signal('SIGINT')
  assertExit(await run.waitForExit(), 0)

  assert.doesNotMatch(run.stderr, /port2qr:/)
  await Promise.all([
    harness.assertPidStopped('origin.pid'),
    harness.assertPidStopped('origin-child.pid'),
    harness.assertProcessStopped('tunnel.pid'),
  ])
})
