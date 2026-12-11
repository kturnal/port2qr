import assert from 'node:assert/strict'
import test from 'node:test'
import {parseArgs} from '../src/options.mjs'

test('accepts a positional port and derives a safe loopback origin', () => {
  const options = parseArgs(['5173'])
  assert.equal(options.action, 'run')
  assert.equal(options.origin.href, 'http://127.0.0.1:5173/')
  assert.equal(options.hostHeader, '127.0.0.1:5173')
  assert.equal(options.readyPath, '/')
  assert.equal(options.urlOnly, false)
  assert.deepEqual(options.command, [])
})

test('keeps command arguments after the separator without invoking a shell', () => {
  const options = parseArgs(['3000', '--', 'npm', 'run', 'dev', '--', '--url-only'])
  assert.deepEqual(options.command, ['npm', 'run', 'dev', '--', '--url-only'])
  assert.equal(options.urlOnly, false)
})

test('accepts --url-only without a value alongside --append and an owned command', () => {
  const options = parseArgs(['--url-only', '3000', '--append', '?demo', '--', 'node', 'server.js'])
  assert.equal(options.urlOnly, true)
  assert.equal(options.urlSuffix, '/?demo')
  assert.deepEqual(options.command, ['node', 'server.js'])
})

test('supports a custom HTTPS origin and timeout', () => {
  const options = parseArgs(['--url', 'https://localhost:8443', '--timeout', '15'])
  assert.equal(options.origin.href, 'https://localhost:8443/')
  assert.equal(options.hostHeader, 'localhost:8443')
  assert.equal(options.timeoutMs, 15_000)
})

test('accepts a local readiness path independently of the origin and public URL suffix', () => {
  const options = parseArgs([
    '--url', 'https://[::1]:8443', '--ready-path', '/café/status%20check%3F%23', '--append', '/dashboard',
  ])
  assert.equal(options.readyPath, '/café/status%20check%3F%23')
  assert.equal(options.origin.href, 'https://[::1]:8443/')
  assert.equal(options.hostHeader, '[::1]:8443')
  assert.equal(options.urlSuffix, '/dashboard')
})

test('rejects missing or invalid readiness paths', () => {
  assert.throws(() => parseArgs(['3000', '--ready-path']), /--ready-path requires a value/)
  for (const value of [
    'healthz', 'https://example.com/', '//example.com/healthz', '/\\example.com/healthz',
    '/healthz?probe=1', '/healthz#status', '/health check', '/health\r\ncheck', '/\u0000healthz',
    '/healthz\u007f', '/healthz\u0085', '/healthz%2', '/healthz/%zz', '/a/../healthz', '/a/%2E./healthz',
  ]) {
    assert.throws(() => parseArgs(['3000', '--ready-path', value]), /--ready-path/, JSON.stringify(value))
  }
})

test('can preserve the public Host header explicitly', () => {
  const options = parseArgs(['8080', '--no-host-header'])
  assert.equal(options.hostHeader, null)
})

test('normalizes internationalized Host headers while preserving their ports', () => {
  const examples = [
    ['bücher.example', 'xn--bcher-kva.example'],
    ['例え.example.:08443', 'xn--r8jz45g.example.:08443'],
    ['例え.１２３', 'xn--r8jz45g.123'],
  ]
  for (const [input, host] of examples) {
    assert.equal(parseArgs(['8080', '--host-header', input]).hostHeader, host)
  }
})

test('preserves ASCII Host values exactly', () => {
  for (const host of ['Preview.Example:08443', '[2001:0DB8::1]:443', 'xn--bcher-kva.example']) {
    assert.equal(parseArgs(['8080', '--host-header', host]).hostHeader, host)
  }
})

test('rejects malformed internationalized Host headers', () => {
  for (const host of ['bücher.example/path', '例え.example?query', '例え.example:api', '例え.example／path', 'a\u200db.example']) {
    assert.throws(() => parseArgs(['8080', '--host-header', host]), /invalid internationalized hostname/)
  }
})

test('accepts a path, query, or fragment to append to the public URL', () => {
  const examples = [
    ['/dashboard?mode=demo#overview', '/dashboard?mode=demo#overview'],
    ['/?myCustomAppend', '/?myCustomAppend'],
    ['?myCustomAppend', '/?myCustomAppend'],
    ['#overview', '/#overview'],
    ['/café?q=../docs', '/caf%C3%A9?q=../docs'],
  ]
  for (const [input, suffix] of examples) {
    const options = parseArgs(['3000', '--append', input])
    assert.equal(options.urlSuffix, suffix)
    assert.equal(options.origin.href, 'http://127.0.0.1:3000/')
  }
})

test('rejects missing or invalid public URL suffixes', () => {
  assert.throws(() => parseArgs(['3000', '--append']), /--append requires a value/)
  assert.throws(() => parseArgs(['3000', '--append', 'https://example.com']), /--append must start with/)
  assert.throws(() => parseArgs(['3000', '--append', '/a b']), /unencoded spaces/)
  assert.throws(() => parseArgs(['3000', '--append', '/\n']), /control characters/)
})

test('rejects paths the URL parser would reroute', () => {
  for (const suffix of ['/docs/./guide', '/docs/../admin', '/docs/.%2E/admin', '/docs/%2e%2e', '/docs\\guide']) {
    assert.throws(() => parseArgs(['3000', '--append', suffix]), /backslashes or dot segments/)
  }
})

test('limits the encoded suffix, including its leading slash, to 400 characters', () => {
  const longestSuffix = `/?${'a'.repeat(398)}`
  assert.equal(parseArgs(['3000', '--append', longestSuffix.slice(1)]).urlSuffix, longestSuffix)
  for (const suffix of [`${longestSuffix.slice(1)}a`, `/${'é'.repeat(67)}`]) {
    assert.throws(() => parseArgs(['3000', '--append', suffix]), /at most 400 characters after URL encoding/)
  }
})

test('rejects credential-bearing origin URLs', () => {
  assert.throws(
    () => parseArgs(['--url', 'http://user:redacted@localhost:8080']),
    /must not contain a username or password/
  )
})

test('rejects non-loopback and token-bearing origin URLs', () => {
  assert.throws(() => parseArgs(['--url', 'http://192.168.1.20:8080']), /must use localhost/)
  assert.throws(() => parseArgs(['--url', 'http://localhost:8080/admin']), /must not contain a path/)
  assert.throws(() => parseArgs(['--url', 'http://localhost:8080/?token=redacted']), /must not contain a path/)
  assert.throws(() => parseArgs(['8080', '--host-header', 'localhost\nX-Test: value']), /control characters/)
})

test('rejects invalid and ambiguous inputs', () => {
  assert.throws(() => parseArgs([]), /Provide a local port/)
  assert.throws(() => parseArgs(['0']), /between 1 and 65535/)
  assert.throws(() => parseArgs(['70000']), /between 1 and 65535/)
  assert.throws(() => parseArgs(['3000', '--port', '4000']), /either positionally/)
  assert.throws(() => parseArgs(['3000', '--url', 'http://localhost:3000']), /either a port or --url/)
  assert.throws(() => parseArgs(['3000', '--']), /Expected a command/)
})

test('returns help and version actions without requiring an origin', () => {
  assert.deepEqual(parseArgs(['--help']), {action: 'help'})
  assert.deepEqual(parseArgs(['--version']), {action: 'version'})
})
