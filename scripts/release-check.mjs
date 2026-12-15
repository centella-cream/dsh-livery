#!/usr/bin/env node
/**
 * Release packaging check.
 *
 * `pnpm release:check` runs the support-matrix / release gates first; this script
 * then builds the real tarball, inspects what npm would publish, verifies that
 * README links resolve inside the package, and prints the sha256 of the exact
 * artifact. It is wired into `prepublishOnly`; with the package marked private and
 * the gates failing, accidental publishing is blocked.
 *
 * Release-order guards learned from 0.2.6:
 * - every formal-matrix entry must already be `released` (not `g6-approved`)
 *   before a release/acceptance candidate is built, because the matrix is
 *   packaged bytes and promoting it later forces a rebuild + full reacceptance;
 * - the worktree must be clean apart from evidence bookkeeping, so docs, matrix,
 *   harness or product edits cannot leak into a candidate or silently invalidate
 *   acceptance;
 * - the accepted tarball must be bound to evidence by `release-evidence` /
 *   `prepublish-check`, and never rebuilt after acceptance.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { matrixEvidence, readMatrix, readPackageJson, tarballName } from './release-lib.mjs'
import { PROOF_PATH, readCommittedProof, validateClientSlotProof } from './client-slots-proof.mjs'
import { verifyProviderGate } from './verify-provider-gate.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const work = join(root, '.tmp', 'release-check')
const rootPackage = readPackageJson()

// ---- release-order guards (0.2.6) ----------------------------------------
// The support matrix is shipped inside the tarball. Promoting a g6-approved
// entry to released after acceptance changes the artifact bytes and invalidates
// every probe. Require final status before building or verifying a candidate.
const formalMatrixEarly = JSON.parse(readFileSync(join(root, 'contracts', 'dsh', 'support-matrix.json'), 'utf8'))
const unreleased = formalMatrixEarly.entries.filter(entry => entry.status !== 'released')
if (unreleased.length > 0) {
  console.error(
    `release-check: formal matrix entries must be released before building the release candidate: ${unreleased.map(entry => `${entry.hostVersion}(${entry.status})`).join(', ')}`,
  )
  process.exit(1)
}
// Docs, matrix, harness and product sources are candidate inputs and are frozen
// by the acceptance run commit. Only evidence bookkeeping may be in flight here
// (`release:prepare` binds newly emitted evidence before committing it).
const gitStatus = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' })
  .trim().split('\n').filter(Boolean)
const dirtyInputs = gitStatus
  .map(line => line.slice(3))
  .filter(file => !file.startsWith('contracts/dsh/evidence/'))
if (dirtyInputs.length > 0) {
  console.error(
    `release-check: worktree is dirty outside evidence bookkeeping; commit docs/matrix/harness/product before building or verifying: ${dirtyInputs.slice(0, 8).join(', ')}`,
  )
  process.exit(1)
}

// Repository-only proof artifacts: the provider gate decides which keyless
// providers may ship, and the client-slot proof must match the consumed-slot
// contract this build actually has.
const gateProblems = verifyProviderGate(root, rootPackage.version)
if (gateProblems.length > 0) {
  for (const problem of gateProblems) console.error(`release-check: ${problem}`)
  process.exit(1)
}
const slotProof = readCommittedProof(root)
if (slotProof === undefined) {
  console.error(`release-check: missing ${PROOF_PATH}; run node scripts/client-slots-proof.mjs`)
  process.exit(1)
}
const slotProofProblems = validateClientSlotProof(slotProof, { root })
if (slotProofProblems.length > 0) {
  for (const problem of slotProofProblems) console.error(`release-check: ${problem}`)
  process.exit(1)
}
const argv = process.argv.slice(2)
const flag = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}
const supplied = flag('--tgz')
mkdirSync(work, { recursive: true })

let tarball
if (supplied !== undefined) {
  // Verify an already-produced candidate artifact: acceptance must refer to the
  // exact bytes that will be published, so never rebuild or delete it when a
  // path is passed (it may itself live under .tmp/release-check).
  tarball = resolve(root, supplied)
} else {
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  execFileSync('pnpm', ['build'], { cwd: root, stdio: 'inherit', env: { ...process.env, LIVERY_STRICT_PROFILE: '1' } })
  const packed = execFileSync('pnpm', ['pack', '--pack-destination', work], { cwd: root, encoding: 'utf8' })
  const tgz = packed.trim().split('\n').at(-1)
  if (tgz === undefined || !tgz.endsWith('.tgz')) throw new Error(`pnpm pack did not report a tarball: ${packed}`)
  tarball = resolve(root, tgz)
}
const listing = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).trim().split('\n')
const files = new Set(listing.map(line => line.replace(/^package\//, '')))
if (!files.has('package.json')) {
  console.error('release-check: tarball has no package.json')
  process.exit(1)
}
const packageJson = JSON.parse(execFileSync('tar', ['-xOzf', tarball, 'package/package.json'], { encoding: 'utf8' }))
if (packageJson.name !== rootPackage.name || packageJson.version !== rootPackage.version) {
  console.error(
    `release-check: candidate package mismatch: expected ${rootPackage.name}@${rootPackage.version}, got ${String(packageJson.name)}@${String(packageJson.version)}`,
  )
  process.exit(1)
}
// Narrow compatibility: engines.dsh must be the exact formal-matrix shipped set.
const formalMatrix = formalMatrixEarly
const shippedVersions = formalMatrix.entries
  .filter(entry => entry.status === 'g6-approved' || entry.status === 'released')
  .map(entry => entry.hostVersion)
  .sort()
const shippedAllowlist = shippedVersions.length > 0 ? (() => { const [major, minor] = shippedVersions[shippedVersions.length - 1].split('.'); return `>=${shippedVersions[0]} <${major}.${Number(minor) + 1}.0` })() : ''
if (shippedAllowlist === '') {
  console.error('release-check: formal support matrix has no g6-approved/released adapter')
  process.exit(1)
}
if (packageJson.engines?.dsh !== shippedAllowlist) {
  console.error(
    `release-check: engines.dsh must be the 0.2 compatibility range "${shippedAllowlist}", got "${String(packageJson.engines?.dsh)}"`,
  )
  process.exit(1)
}

const TGZ_BUDGET_BYTES = 4 * 1024 * 1024
const tgzBytes = readFileSync(tarball).length
if (tgzBytes > TGZ_BUDGET_BYTES) {
  console.error(`release-check: tarball ${tgzBytes}B exceeds ${TGZ_BUDGET_BYTES}B package budget`)
  process.exit(1)
}
const required = [
  'lib/index.js',
  'lib/client.js',
  'README.md',
  'README.zh.md',
  'LICENSE',
  'NOTICE.md',
  'SECURITY.md',
  'SUPPORT.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'CONTRIBUTING.zh-CN.md',
  'CODE_OF_CONDUCT.md',
  'docs/README.md',
  'docs/verification.md',
  'docs/design/interfaces.md',
  'docs/design/multi-version.md',
  'docs/design/style-system.md',
  'docs/research/design-references.md',
  'docs/research/design-table.json',
  'cordis.patch.yml',
]
const missing = required.filter(file => !files.has(file))
if (missing.length > 0) {
  console.error(`release-check: missing packaged files: ${missing.join(', ')}`)
  process.exit(1)
}

const readme = [readFileSync(join(root, 'README.md'), 'utf8'), readFileSync(join(root, 'README.zh.md'), 'utf8')].join('\n')
const broken = []
for (const [, target] of readme.matchAll(/\]\(([^)]+)\)/g)) {
  if (target.startsWith('http') || target.startsWith('#') || target.startsWith('mailto:')) continue
  const clean = target.split('#')[0]
  if (clean !== '' && !files.has(clean) && !files.has(`${clean}/`)) {
    broken.push(target)
  }
}
if (broken.length > 0) {
  console.error(`release-check: README links are not inside the package: ${broken.join(', ')}`)
  process.exit(1)
}

const hash = createHash('sha256').update(readFileSync(tarball)).digest('hex')
const manifest = {
  generatedAt: new Date().toISOString(),
  packageName: rootPackage.name,
  version: rootPackage.version,
  file: tarball.split('/').at(-1),
  expectedTarball: tarballName(rootPackage),
  sha256: hash,
  bytes: tgzBytes,
  budgetBytes: TGZ_BUDGET_BYTES,
  files: files.size,
  required: required.length,
  evidence: matrixEvidence(readMatrix()).filter(file => JSON.parse(readFileSync(resolve(root, file), 'utf8')).packageVersion === rootPackage.version),
  readmeLinks: 'ok',
  mode: supplied === undefined ? 'built' : 'supplied',
}
writeFileSync(join(work, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`release-check: OK ${manifest.mode} ${manifest.packageName}@${manifest.version} ${manifest.sha256} (${manifest.files} files) — manifest: ${join(work, 'release-manifest.json')}`)
