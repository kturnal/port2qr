import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import test from 'node:test'

const packageRoot = new URL('..', import.meta.url)

function readProjectFile(path) {
  return readFileSync(new URL(path, packageRoot), 'utf8')
}

function section(markdown, heading) {
  const start = markdown.indexOf(`\n${heading}\n`)
  assert.notEqual(start, -1, `missing section ${heading}`)
  const rest = markdown.slice(start + heading.length + 2)
  const end = rest.search(/\n#{1,3} /)
  return end === -1 ? rest : rest.slice(0, end)
}

function job(workflow, name) {
  const start = workflow.indexOf(`\n  ${name}:\n`)
  assert.notEqual(start, -1, `missing job ${name}`)
  const rest = workflow.slice(start + 1)
  const end = rest.slice(1).search(/\n {2}[\w-]+:\n/)
  return end === -1 ? rest : rest.slice(0, end + 1)
}

function trustedPublisherFields(guide) {
  const fields = {}
  for (const [, field, value] of section(guide, '### Trusted publisher (one-time setup)')
    .matchAll(/^\s*\| ([A-Z][\w ]+?)\s+\| `([^`]+)`\s+\|$/gm)) {
    fields[field] = value
  }
  return fields
}

function slug(heading) {
  return heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s/g, '-')
}

test('documents the trusted publisher that release.yml authenticates as', () => {
  const guide = readProjectFile('CONTRIBUTING.md')
  const packageJson = JSON.parse(readProjectFile('package.json'))
  const fields = trustedPublisherFields(guide)
  const [, owner, repository] = packageJson.repository.url.match(/github\.com\/([^/]+)\/([^/.]+)\.git$/)

  assert.equal(fields['Organization or user'], owner)
  assert.equal(fields.Repository, repository)
  assert.equal(fields['Workflow filename'], 'release.yml')
  assert.ok(existsSync(new URL(`.github/workflows/${fields['Workflow filename']}`, packageRoot)))

  const publish = job(readProjectFile('.github/workflows/release.yml'), 'publish')
  assert.equal(publish.match(/^\s+environment: (\S+)$/m)?.[1], fields['Environment name'])
  assert.match(publish, /^\s+id-token: write$/m)
  assert.match(publish, /runs-on: ubuntu-latest/, 'trusted publishing needs a GitHub-hosted runner')
})

test('requires the publish action that release.yml actually uses', () => {
  const guide = section(readProjectFile('CONTRIBUTING.md'), '### Trusted publisher (one-time setup)')
  const publish = job(readProjectFile('.github/workflows/release.yml'), 'publish')

  // New npm trusted publishers allow only `npm stage publish` unless direct publishing is enabled.
  assert.match(publish, /^\s+npm publish "\.\/\$TARBALL"/m)
  assert.doesNotMatch(publish, /npm stage publish/)
  assert.match(guide, /\*\*Allowed actions\*\*, also allow direct `npm publish`/)

  const npmRange = publish.match(/npm install --global npm@\^(\d+)\.(\d+)\.(\d+)/)
  assert.ok(npmRange, 'the publish job must pin a minimum npm version')
  const [major, minor, patch] = npmRange.slice(1).map(Number)
  assert.ok(
    major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))),
    'trusted publishing needs npm 11.5.1 or newer'
  )
})

test('bootstraps the package without consuming the release version', () => {
  const guide = section(readProjectFile('CONTRIBUTING.md'), '### First npm publication (one-time bootstrap)')
  const {version} = JSON.parse(readProjectFile('package.json'))
  const staged = guide.match(/npm version (\S+) --no-git-tag-version/)?.[1]

  assert.ok(staged, 'the bootstrap must set a throwaway version before staging')
  assert.match(staged, /^0\.0\.0-[\w.]+$/, 'the throwaway version must be a 0.0.0 prerelease')
  assert.notEqual(staged, version)
  assert.match(guide, /stage publish --tag \w+/)
  assert.doesNotMatch(guide, /stage approve/, 'the throwaway version must never be approved')
  assert.match(guide, /\*\*Reject\*\*/)
})

test('keeps treating a missing npm version as unpublished once the package exists', () => {
  const verify = job(readProjectFile('.github/workflows/release.yml'), 'verify')

  // After the bootstrap, `npm view port2qr@<missing>` fails with "E404 No match found for version".
  assert.match(verify, /npm view "port2qr@\$VERSION" version/)
  assert.match(verify, /grep -q E404/)
})

test('links only to headings that exist in the contributor guide', () => {
  const guide = readProjectFile('CONTRIBUTING.md')
  const anchors = new Set([...guide.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => slug(heading)))

  for (const [, anchor] of guide.matchAll(/\]\(#([^)]+)\)/g)) {
    assert.ok(anchors.has(anchor), `CONTRIBUTING.md links to a missing heading: #${anchor}`)
  }
})
