/**
 * Contract snapshot extraction.
 *
 * Reads a real DSH installation and records the six contract classes that
 * decide compatibility. Nothing here trusts a version string: the hashes are
 * computed from the installed bytes.
 *
 * Run as `node lib/cli/contract.js contract:snapshot -- --dsh-install <path>`.
 * The CLI entry is built by scripts/build.mjs.
 */
import { createHash } from 'node:crypto'
import { clientSlotHash } from './client-slots.js'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import postcss from 'postcss'
import type {
  AdapterManifest,
  ClientApiContract,
  ContractCapabilities,
  ContractSnapshot,
  FileHash,
  HostApiContract,
  LayoutContract,
  LoaderAbiContract,
  ProfileSchemaContract,
  ServiceSignature,
  SupportMatrix,
  SupportMatrixEntry,
  TokenContract,
  TokenDeclaration,
} from './types.js'
import { isShippedStatus, readFormalMatrix } from './matrix.js'

const CLIENT_TARGET = 'chrome120'

/**
 * Adapter identity for one exact host version. The revision suffix is bumped
 * whenever the six contract hashes are re-frozen for the same version string.
 * @param version - exact DSH version.
 * @returns the adapter id recorded in adapter.json and the runtime registry.
 */
export function adapterIdFor(version: string): string {
  return `dsh-${version}-r1`
}

export interface ResolvedInstall {
  /** `.../node_modules/@deepseek-ai/dsh`, the CLI package root. */
  readonly dshRoot: string
  /** `.../node_modules/@deepseek-ai`, the sibling package root. */
  readonly packagesRoot: string
  /** Node engine range exactly as declared by the target package. */
  readonly nodeRange: string
  /** Runtime Node version this adapter is certified on (e.g. `v22.23.1`). */
  readonly certifiedNodeVersion: string
}

export interface SnapshotOptions {
  readonly dshInstall: string
  readonly version?: string
  readonly capturedAt?: string
}

/* ------------------------------------------------------------------ *
 * Discovery
 * ------------------------------------------------------------------ */

export async function resolveDshInstall(input: string): Promise<ResolvedInstall> {
  const candidates = [resolve(input), resolve(input, 'node_modules', '@deepseek-ai', 'dsh')]
  for (const candidate of candidates) {
    const pkgPath = join(candidate, 'package.json')
    if (!existsSync(pkgPath)) continue
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { name?: string; engines?: { node?: string } }
    if (pkg.name !== '@deepseek-ai/dsh') continue
    const sibling = join(candidate, 'node_modules', '@deepseek-ai')
    const packagesRoot = existsSync(sibling) ? sibling : dirname(candidate)
    const prepared = readPreparedMarkerSync(candidate)
    const certifiedNodeVersion = prepared?.runtime?.node ?? process.version
    const fallbackRange = `^${certifiedNodeVersion.replace(/^v/u, '')}`
    return {
      dshRoot: candidate,
      packagesRoot,
      nodeRange: pkg.engines?.node ?? fallbackRange,
      certifiedNodeVersion,
    }
  }
  throw new Error(
    `could not resolve an @deepseek-ai/dsh installation from ${input}; pass the dsh package root (the directory containing dsh/package.json)`,
  )
}

/* ------------------------------------------------------------------ *
 * Hashing helpers
 * ------------------------------------------------------------------ */

export function sha256Bytes(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

export async function sha256File(path: string): Promise<FileHash> {
  const bytes = await readFile(path)
  return { path, sha256: sha256Bytes(bytes), bytes: bytes.byteLength }
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) sorted[key] = sortValue(source[key])
    return sorted
  }
  return value
}

export function hashCanonical(value: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(value), 'utf8'))
}

/* ------------------------------------------------------------------ *
 * Token extraction
 * ------------------------------------------------------------------ */

interface CssSheet {
  readonly name: string
  readonly css: string
}

/** Read every inline CSS sheet embedded in the compiled ui-theme client bundle. */
export async function readThemeSheets(packagesRoot: string): Promise<CssSheet[]> {
  const file = join(packagesRoot, 'dsh-client-ui-theme', 'lib', 'client.js')
  const text = await readFile(file, 'utf8')
  const sheets: CssSheet[] = []
  const decodeTemplate = (literal: string): string => literal
    .replace(/\\`/g, '`')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
  // 0.2.x emitted one `var <name>_css_default = "..."` sheet. 0.3.x moved
  // the same theme CSS into a style-module map keyed by source path.
  const legacyPattern = /var\s+([A-Za-z0-9_]+)_css_default\s*=\s*("(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`);/g
  for (const match of text.matchAll(legacyPattern)) {
    const name = match[1]
    const literal = match[2]
    if (name === undefined || literal === undefined) continue
    const css = literal.startsWith('"') ? JSON.parse(literal) as string : decodeTemplate(literal.slice(1, -1))
    sheets.push({ name, css })
  }
  const modulePattern = /"([^"]+\.css)"\s*:\s*\{\s*text\s*:\s*(?:context|[A-Za-z_$][\w$]*)\s*=>\s*(`(?:[^`\\]|\\.)*`)/g
  for (const match of text.matchAll(modulePattern)) {
    const name = match[1]
    const literal = match[2]
    if (name === undefined || literal === undefined) continue
    sheets.push({ name, css: decodeTemplate(literal.slice(1, -1)) })
  }
  if (sheets.length === 0) throw new Error(`no inline CSS sheets found in ${file}`)
  return sheets
}

interface DeclarationRecord {
  readonly name: string
  readonly value: string
  readonly selector: string
  readonly dark: boolean
  readonly platform: string | null
}

function isDarkSelector(selector: string): boolean {
  return selector.includes('[data-ds-dark-theme]')
}

function platformOf(selector: string): string | null {
  const match = /\[data-platform=(["']?)([a-z0-9-]+)\1\]/.exec(selector)
  return match?.[2] ?? null
}

/** Parse declarations out of every sheet; later declarations win per (name, context). */
export function parseCssDeclarations(sheets: readonly CssSheet[]): {
  tokens: Map<string, { light?: DeclarationRecord; dark?: DeclarationRecord; variables: Map<string, string> }>
  dshVariables: Map<string, { values: string[]; selectors: string[] }>
} {
  const tokens = new Map<
    string,
    { light?: DeclarationRecord; dark?: DeclarationRecord; variables: Map<string, string> }
  >()
  const dshVariables = new Map<string, { values: string[]; selectors: string[] }>()

  for (const sheet of sheets) {
    let root: postcss.Root
    try {
      root = postcss.parse(sheet.css)
    } catch (error) {
      throw new Error(`failed to parse sheet ${sheet.name}: ${(error as Error).message}`)
    }
    root.walkRules((rule) => {
      const selector = rule.selector
      const platform = platformOf(selector)
      const dark = isDarkSelector(selector)
      rule.walkDecls((decl) => {
        const name = decl.prop
        if (name.startsWith('--dsh-')) {
          const record = dshVariables.get(name) ?? { values: [], selectors: [] }
          record.values.push(decl.value.trim())
          record.selectors.push(selector)
          dshVariables.set(name, record)
          return
        }
        if (!name.startsWith('--dsw-')) return
        // Platform-specific rebinds are recorded on the token but never treated
        // as the base light/dark pair.
        if (platform !== null) return
        const record = tokens.get(name) ?? { variables: new Map<string, string>() }
        const declaration: DeclarationRecord = {
          name,
          value: decl.value.trim(),
          selector,
          dark,
          platform: null,
        }
        if (!dark) record.light = declaration
        else record.dark = declaration
        tokens.set(name, record)
      })
    })
  }
  return { tokens, dshVariables }
}

function categoryOf(name: string): string {
  if (name.startsWith('--dsw-static-')) return 'static'
  if (name.startsWith('--dsw-alias-')) return 'alias'
  if (name.startsWith('--dsw-specific-')) return 'specific'
  if (name.startsWith('--dsw-font-')) return 'font'
  if (name.startsWith('--dsw-radius-')) return 'radius'
  if (name.startsWith('--dsw-shadow-')) return 'shadow'
  if (name.startsWith('--dsw-elevation-')) return 'elevation'
  if (name.startsWith('--dsw-focus-ring-')) return 'focus'
  if (name === '--dsw-corner-shape') return 'radius'
  return 'other'
}

/** Resolve `var(--name[, fallback])` chains against the recorded declaration set. */
export function resolveTokenValue(
  value: string,
  values: ReadonlyMap<string, string>,
  depth = 0,
): string | null {
  if (depth > 12) return null
  let output = ''
  let index = 0
  while (index < value.length) {
    const start = value.indexOf('var(', index)
    if (start < 0) {
      output += value.slice(index)
      break
    }
    output += value.slice(index, start)
    let cursor = start + 4
    let parens = 1
    while (cursor < value.length && parens > 0) {
      if (value[cursor] === '(') parens += 1
      else if (value[cursor] === ')') parens -= 1
      cursor += 1
    }
    const inner = value.slice(start + 4, cursor - 1)
    const comma = splitTopLevelComma(inner)
    const name = (comma.name ?? '').trim()
    const fallback = comma.rest?.trim()
    const resolved = values.get(name)
    if (resolved !== undefined) {
      const nested = resolveTokenValue(resolved, values, depth + 1)
      if (nested === null) return null
      output += nested
    } else if (fallback !== undefined && fallback !== '') {
      const nested = resolveTokenValue(fallback, values, depth + 1)
      if (nested === null) return null
      output += nested
    } else {
      return null
    }
    index = cursor
  }
  return output
}

function splitTopLevelComma(inner: string): { name?: string; rest?: string } {
  let depth = 0
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i]
    if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    else if (char === ',' && depth === 0) return { name: inner.slice(0, i), rest: inner.slice(i + 1) }
  }
  return { name: inner }
}

/** Scan every installed package bundle for `--dsw-*` consumers (A-tier promise). */
export async function scanTokenConsumers(packagesRoot: string): Promise<Map<string, string[]>> {
  const consumers = new Map<string, Set<string>>()
  const packageNames = (await readdir(packagesRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  // Only var(--dsw-*) reads count as consumption; a declaration alone is not a consumer.
  const readPattern = /var\(\s*(--dsw-[a-z0-9-]+)/g
  for (const packageName of packageNames) {
    const packageRoot = join(packagesRoot, packageName)
    for (const file of ['lib/client.js', 'lib/index.js']) {
      const path = join(packageRoot, file)
      let text: string
      try {
        text = await readFile(path, 'utf8')
      } catch {
        continue
      }
      if (!text.includes('var(--dsw-')) continue
      for (const match of text.matchAll(readPattern)) {
        const token = match[1]
        if (token === undefined) continue
        const record = consumers.get(token) ?? new Set<string>()
        record.add(packageName)
        consumers.set(token, record)
      }
    }
  }
  const sorted = new Map<string, string[]>()
  for (const token of [...consumers.keys()].sort()) {
    sorted.set(token, [...(consumers.get(token) ?? [])].sort())
  }
  return sorted
}

export async function extractTokenContract(packagesRoot: string): Promise<TokenContract> {
  const sheets = await readThemeSheets(packagesRoot)
  const { tokens: declared } = parseCssDeclarations(sheets)
  const consumers = await scanTokenConsumers(packagesRoot)

  const values = new Map<string, string>()
  for (const [name, record] of declared) {
    const value = record.light?.value ?? record.dark?.value
    if (value !== undefined) values.set(name, value)
  }

  const tokens: TokenDeclaration[] = []
  const undeclaredButRead: string[] = []
  for (const [name, record] of declared) {
    const light = record.light?.value
    const dark = record.dark?.value ?? light
    if (light === undefined) continue
    tokens.push({
      name,
      category: categoryOf(name),
      light,
      dark: dark ?? light,
      selector: record.light?.selector ?? '',
      darkSelector: record.dark?.selector ?? null,
      referencedBy: consumers.get(name) ?? [],
    })
  }
  tokens.sort((a, b) => a.name.localeCompare(b.name))

  const declaredNames = new Set(tokens.map((token) => token.name))
  for (const token of consumers.keys()) {
    if (!declaredNames.has(token)) undeclaredButRead.push(token)
  }

  const consumed = tokens.filter((token) => token.referencedBy.length > 0).map((token) => token.name)

  const hash = hashCanonical({ tokens, undeclaredButRead })

  return {
    hash,
    count: tokens.length,
    consumed,
    tokens,
    undeclaredButRead,
  }
}

/* ------------------------------------------------------------------ *
 * Shell / loader / client surface extraction
 * ------------------------------------------------------------------ */

async function findFrontendIndexJs(packagesRoot: string): Promise<{ path: string; text: string }> {
  const assetsDir = join(packagesRoot, 'dsh-web-frontend', 'dist', 'assets')
  const files = await readdir(assetsDir)
  const candidates = files.filter((file) => /^index-.*\.js$/u.test(file)).sort()
  if (candidates.length === 0) throw new Error(`no index-*.js under ${assetsDir}`)
  const file = candidates[0]!
  return { path: join(assetsDir, file), text: await readFile(join(assetsDir, file), 'utf8') }
}

/** Extract the shell's static module seed table (the only require-able words). */
function objectKeys(source: string): string[] {
  const modules: string[] = []
  const keyPattern = /(?:^|,)\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))\s*:/gu
  for (const match of source.matchAll(keyPattern)) {
    const name = match[1] ?? match[2] ?? match[3]
    if (name !== undefined) modules.push(name)
  }
  return modules
}

function extractObjectKeysAfter(text: string, marker: string): string[] | null {
  const anchor = text.indexOf(marker)
  if (anchor < 0) return null
  const start = text.indexOf('{', anchor)
  if (start < 0) return null
  let depth = 0
  let end = start
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  return objectKeys(text.slice(start + 1, end))
}

export async function extractPlatformModules(shellJs: string, packagesRoot: string): Promise<string[]> {
  const oldAnchor = shellJs.indexOf('return{react:')
  if (oldAnchor >= 0) {
    const start = shellJs.indexOf('{', oldAnchor)
    let depth = 0
    let end = start
    for (let i = start; i < shellJs.length; i += 1) {
      const char = shellJs[i]
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    return objectKeys(shellJs.slice(start + 1, end))
  }
  // 0.3.x moved the React baseline into the immediately-provided ui-react
  // row; the shell keeps only cordis/zod/store in its frozen table.
  const staticAnchor = shellJs.indexOf('function rw(){return Object.values({')
  if (staticAnchor < 0) throw new Error('platform module seed table not found in shell bundle')
  const start = shellJs.indexOf('{', shellJs.indexOf('Object.values(', staticAnchor))
  let depth = 0
  let end = start
  for (let i = start; i < shellJs.length; i += 1) {
    const char = shellJs[i]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const modules = objectKeys(shellJs.slice(start + 1, end))
  const reactClient = await readFile(join(packagesRoot, 'dsh-client-ui-react', 'lib', 'client.js'), 'utf8')
  const provides = extractObjectKeysAfter(reactClient, 'provides:')
  if (provides === null) throw new Error('ui-react provides table not found')
  modules.push(...provides)
  for (const packageName of ['dsh-client-ui-slots', 'dsh-client-ui-primitives', 'dsh-client-ui-dockkit']) {
    const manifestPath = join(packagesRoot, packageName, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { name?: string; dsh?: { client?: { immediately?: boolean } } }
    if (manifest.dsh?.client?.immediately === true) modules.push(manifest.name ?? `@deepseek-ai/${packageName}`)
  }
  return [...new Set(modules)]
}

async function collectLoaderAbi(packagesRoot: string): Promise<LoaderAbiContract> {
  const modulesClient = join(packagesRoot, 'dsh-client-modules', 'lib', 'client.js')
  const modulesIndex = join(packagesRoot, 'dsh-client-modules', 'lib', 'index.js')
  const [clientText, indexText] = await Promise.all([readFile(modulesClient, 'utf8'), readFile(modulesIndex, 'utf8')])
  const hostWebServerText = await readFile(join(packagesRoot, 'dsh-host-webserver', 'lib', 'index.js'), 'utf8')
  const shell = await findFrontendIndexJs(packagesRoot)
  const globals = ['__ModuleLoader__', '__DSH_BOOT__', '__DSH_BOOT_READY__', '__DSH_TRANSPORT__']
  const markerSources: Record<string, string> = {
    __ModuleLoader__: `${clientText}\n${shell.text}`,
    __DSH_BOOT__: `${clientText}\n${indexText}`,
    __DSH_BOOT_READY__: `${hostWebServerText}\n${shell.text}`,
    __DSH_TRANSPORT__: shell.text,
  }
  for (const globalName of globals) {
    if (!(markerSources[globalName] ?? '').includes(globalName)) {
      throw new Error(`loader ABI marker ${globalName} missing from the installed host build`)
    }
  }
  const call = '__ModuleLoader__.load({ id, factory })'
  if (!clientText.includes('__ModuleLoader__')) throw new Error('__ModuleLoader__ missing from client-modules client bundle')
  const envelope = {
    call,
    moduleFormat: 'cjs-factory' as const,
    idEqualsPackageName: true,
    singleFile: true,
  }
  const platformModules = await extractPlatformModules(shell.text, packagesRoot)
  const platformHash = hashCanonical(platformModules)
  const evidence = [
    await sha256File(modulesClient),
    await sha256File(modulesIndex),
    await sha256File(shell.path),
  ]
  const hash = hashCanonical({ envelope, globals, platformModulesHash: platformHash, platformModules })
  return {
    hash,
    globals,
    envelope,
    servePath: '/plugins/<package>/client.js?rev=<rev>',
    platformModules: {
      hash: platformHash,
      modules: platformModules,
      chunkProtocol: 'require.async("./client.<name>.js")',
      evidence: [await sha256File(modulesIndex)],
    },
    evidence,
  }
}

async function fileContains(packagesRoot: string, relativePath: string, needle: string): Promise<boolean> {
  try {
    const text = await readFile(join(packagesRoot, relativePath), 'utf8')
    return text.includes(needle)
  } catch {
    return false
  }
}

async function verifyMembers(
  packagesRoot: string,
  service: string,
  from: string,
  members: readonly string[],
): Promise<ServiceSignature> {
  const missing: string[] = []
  for (const member of members) {
    if (!(await fileContains(packagesRoot, from, member))) missing.push(member)
  }
  if (missing.length > 0) {
    throw new Error(`host API ${service} is missing expected members in ${from}: ${missing.join(', ')}`)
  }
  return { service, members, from }
}

async function collectHostApi(packagesRoot: string): Promise<HostApiContract> {
  const webServerTypes = 'dsh-host-webserver/lib/types/index.d.ts'
  const settingsTypes = 'dsh-settings/lib/types/index.d.ts'
  const configEditorTypes = 'dsh-config-editor/lib/types/index.d.ts'
  const webServerText = await readFile(join(packagesRoot, webServerTypes), 'utf8').catch(() => '')
  // 0.2.2 scopes index injection/rendering to the requesting Peer and widens
  // route registration to resource routes. Older 0.2.1 builds use the peerless
  // signatures. The contract records the exact members the live host exports.
  const peerScoped = webServerText.includes('collectIndexInjections(peer: PeerScope)')
  const webServerMembers = peerScoped
    ? [
        'register(route: WebRoute | WebResourceRoute): () => void',
        'collectIndexInjections(peer: PeerScope): IndexInjection[]',
        'renderIndex(html: string, peer: PeerScope): string',
        'tapIndex(transform: (html: string) => string): () => void',
      ]
    : [
        'register(route: WebRoute): () => void',
        'collectIndexInjections(): IndexInjection[]',
        'renderIndex(html: string): string',
        'tapIndex(transform: (html: string) => string): () => void',
      ]
  const services = [
    await verifyMembers(packagesRoot, 'webServer', webServerTypes, webServerMembers),
    await verifyMembers(packagesRoot, 'settings', settingsTypes, [
      'configure(presentation:',
      'describe(options?: SettingsDescribeOptions): SettingsDescriptor[]',
      'update(ns: string, patch: object, expectedRevision?: number): Promise<void>',
      'mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>',
    ]),
    await verifyMembers(packagesRoot, 'configEditor', configEditorTypes, ['entries():', 'edit(']),
  ]
  const eventNeedle = peerScoped
    ? "'webserver/index-inject'(table: IndexInjection[], peer: PeerScope): void"
    : "'webserver/index-inject'(table: IndexInjection[]): void"
  if (!(await fileContains(packagesRoot, webServerTypes, eventNeedle))) {
    throw new Error('webserver/index-inject event signature changed')
  }
  const events = { 'webserver/index-inject': eventNeedle }
  const evidence = [
    await sha256File(join(packagesRoot, webServerTypes.replace(/\.d\.ts$/u, '.js').replace('lib/types/index.js', 'lib/index.js'))).catch(async () =>
      sha256File(join(packagesRoot, 'dsh-host-webserver', 'lib', 'index.js')),
    ),
    await sha256File(join(packagesRoot, 'dsh-settings', 'lib', 'index.js')),
    await sha256File(join(packagesRoot, 'dsh-config-editor', 'lib', 'index.js')),
  ]
  return { hash: hashCanonical({ services, events }), services, events, evidence }
}

async function collectClientApi(packagesRoot: string): Promise<ClientApiContract> {
  const configFormTypes = 'dsh-client-ui-settings/lib/types/client/config-form.d.ts'
  const settingsSlots = 'dsh-client-ui-settings/lib/types/client/contract/slots.d.ts'
  const localeTypes = 'dsh-client-locale/lib/types/client/index.d.ts'
  const themeTypes = 'dsh-client-ui-theme/lib/types/client/index.d.ts'
  const layoutTypes = 'dsh-client-ui-layout/lib/types/client/theme-presenter.d.ts'

  // `ctx.slots` is a shell-seeded module. Up to 0.2.0-rc.2 its type contract
  // ships as the slots package; from 0.2.1 the package is no longer part of the
  // install and the SlotRegistry contract in the renderer package is canonical.
  // Registration and declaration-injection are verified independently because
  // 0.2.1 split them: `register` still lives on SlotCore (slots package types),
  // while `inject` moved onto the renderer-owned SlotRegistry.
  const registerSources = [
    { file: 'dsh-client-ui-slots/lib/types/index.d.ts', needle: 'register<K extends keyof SlotMap' },
    { file: 'dsh-client-ui-renderer/lib/types/client/registry.d.ts', needle: "readonly register: SlotCore['register']" },
  ]
  const injectSources = [
    { file: 'dsh-client-ui-renderer/lib/types/client/registry.d.ts', needle: 'inject(key: keyof SlotMap & string' },
    { file: 'dsh-client-ui-slots/lib/types/index.d.ts', needle: 'inject(' },
  ]
  const slotContractSources: string[] = []
  for (const source of [...registerSources, ...injectSources]) {
    if (await fileContains(packagesRoot, source.file, source.needle)) slotContractSources.push(source.file)
  }
  const registerOk = slotContractSources.some((file) => registerSources.some((source) => source.file === file))
  const injectOk = slotContractSources.some((file) => injectSources.some((source) => source.file === file))
  if (!registerOk || !injectOk) {
    throw new Error(
      `client contract check failed: slots register=${String(registerOk)} inject=${String(injectOk)} types missing`,
    )
  }
  const checks: Array<[string, string]> = [
    [configFormTypes, 'get<T>(entryId: string): ConfigForm<T>'],
    [configFormTypes, 'whileServed('],
    [configFormTypes, 'configForms: ConfigForms'],
    [settingsSlots, "'settings.section'"],
    [localeTypes, "'locale/change'"],
    [themeTypes, "'theme/change'"],
    [layoutTypes, 'DARK_ATTRIBUTE'],
    [layoutTypes, 'THEME_SOURCE_ATTRIBUTE'],
  ]
  for (const [file, needle] of checks) {
    if (!(await fileContains(packagesRoot, file, needle))) {
      throw new Error(`client contract check failed: ${needle} missing from ${file}`)
    }
  }
  const localeText = await readFile(join(packagesRoot, 'dsh-client-locale', 'lib', 'client.js'), 'utf8')
  if (!localeText.includes('document.documentElement.lang')) {
    throw new Error('locale runtime no longer projects the active locale onto document.documentElement.lang')
  }
  const localeMatch = /LOCALE_IDS\s*=\s*\[([^\]]*)\]/u.exec(localeText)
  if (localeMatch === null) throw new Error('built-in locale id list (LOCALE_IDS) not found')
  const localeIds = [...localeMatch[1]!.matchAll(/["'`]([a-z-]+)["'`]/gu)].map((match) => match[1]!)
  if (localeIds.length !== 2 || !localeIds.includes('zh') || !localeIds.includes('en')) {
    throw new Error(`unexpected built-in locale ids: ${localeIds.join(',')}`)
  }
  const darkAttribute = 'data-ds-dark-theme'
  const themeSourceAttribute = 'data-ds-theme-source'

  const readType = async (relative: string): Promise<string | undefined> => {
    const path = join(packagesRoot, relative)
    return existsSync(path) ? readFile(path, 'utf8') : undefined
  }
  const layoutSlotTypes = await readType('dsh-client-ui-layout/lib/types/client/index.d.ts')
  const sidebarSlotTypes = await readType('dsh-client-ui-sidebar/lib/types/client/contract/slots.d.ts')
  const settingsTypes = await readType('dsh-client-ui-settings-general/lib/types/client/shell-contract.d.ts')
  const declared = (text: string | undefined, name: string): { kind: string; scope: string } | undefined => {
    if (text === undefined) return undefined
    const match = new RegExp(`'${name.replaceAll('.', '\\.')}':\\s*\\{\\s*kind:\\s*'([^']+)';?\\s*scope:\\s*'([^']+)'`).exec(text)
    return match === null ? undefined : { kind: match[1]!, scope: match[2]! }
  }
  const mainSlot = declared(layoutSlotTypes, 'main')
  const sidebarSlot = declared(sidebarSlotTypes, 'sidebar.panellist')
  if (mainSlot !== undefined && (mainSlot.kind !== 'keyed' || mainSlot.scope !== 'root')) throw new Error('host main slot declaration changed')
  if (sidebarSlot !== undefined && (sidebarSlot.kind !== 'list' || sidebarSlot.scope !== 'root')) throw new Error('host sidebar.panellist declaration changed')
  if (settingsTypes !== undefined && !settingsTypes.includes(`'settings.section'`)) throw new Error('host settings.section declaration missing')
  const payload = {
    services: ['configForms', 'slots', 'locale', 'theme'],
    slots: {
      main: mainSlot ?? { kind: 'keyed', scope: 'root' },
      sidebarPanellist: sidebarSlot ?? { kind: 'list', scope: 'root' },
      settingsSection: { kind: 'list', scope: 'root' },
      localeNamespace: 'dsh-livery',
    },
    theme: { darkAttribute, themeSourceAttribute, observer: "ctx.on('theme/change')" },
    locale: { ids: localeIds, langAttribute: 'html[lang]' },
    configForms: { entryKey: 'entry id = settings namespace', sharedForm: 'configForms.get(entryId)' },
  }
  const evidenceCandidates = [
    ['dsh-client-ui-settings/lib/client.js', 'dsh-client-ui-settings/lib/index.js'],
    ['dsh-client-slots-never/lib/client.js', 'dsh-client-ui-slots/lib/client.js', 'dsh-client-ui-slots/lib/index.js'],
    ['dsh-client-ui-renderer/lib/client.js', 'dsh-client-ui-renderer/lib/index.js'],
    ['dsh-client-locale/lib/client.js', 'dsh-client-locale/lib/index.js'],
    ['dsh-client-ui-theme/lib/client.js', 'dsh-client-ui-theme/lib/index.js'],
    ['dsh-client-ui-layout/lib/client.js', 'dsh-client-ui-layout/lib/index.js'],
  ]
  for (const file of slotContractSources) {
    evidenceCandidates.push([file])
  }
  const evidence: FileHash[] = []
  for (const candidates of evidenceCandidates) {
    for (const candidate of candidates) {
      const path = join(packagesRoot, candidate)
      if (!existsSync(path)) continue
      evidence.push(await sha256File(path))
      break
    }
  }
  return { hash: hashCanonical(payload), ...payload, evidence }
}

function readmeSetDocumentedAttributes(readmeTexts: readonly string[]): string[] {
  const attributes = new Set<string>()
  for (const text of readmeTexts) {
    for (const match of text.matchAll(/\bdata-[a-z][a-z0-9-]*/gu)) attributes.add(match[0])
  }
  return [...attributes].sort()
}

async function collectLayoutContract(
  packagesRoot: string,
  tokenContract: TokenContract,
  dshVariables: Map<string, { values: string[]; selectors: string[] }>,
): Promise<LayoutContract> {
  const readmePaths = [
    'dsh-client-ui-layout/README.md',
    'dsh-client-ui-theme/README.md',
    'dsh-client-locale/README.md',
    'dsh-client-ui-sidebar/README.md',
    'dsh-client-ui-sidebar-right/README.md',
    'dsh-client-ui-slots/README.md',
  ]
  const readmes: string[] = []
  const missingReadmes: string[] = []
  for (const path of readmePaths) {
    try {
      readmes.push(await readFile(join(packagesRoot, path), 'utf8'))
    } catch {
      missingReadmes.push(path)
    }
  }
  if (readmes.length === 0) throw new Error('layout contract check failed: no client READMEs available in the install')
  const documentedAttributes = readmeSetDocumentedAttributes(readmes)
  const allReadmes = readmes.join('\n')
  const rootVariables = [...dshVariables.keys()].sort()
  const tokenNames = new Set(tokenContract.tokens.map((token) => token.name))
  const capabilityFacts = {
    themeCss: tokenContract.count > 0,
    hostFontFamily: tokenNames.has('--dsw-font-family'),
    // 0.2.1 moved the public font override points to two documented role hooks;
    // their default-stack variables appear at document level in the layout contract.
    fontRoleHooks:
      [...dshVariables.keys()].some((name) => name === '--dsh-font-family-text-default') ||
      allReadmes.includes('--dsh-font-family-text'),
    hostCodeFontHooks:
      [...dshVariables.keys()].some((name) => name === '--dsh-font-family-code-default'),
    surfaceMaterial: tokenNames.has('--dsw-elevation-panel') && tokenNames.has('--dsw-alias-bg-layer-1'),
    hostDensityTokens:
      allReadmes.includes('--dsh-density') ||
      allReadmes.includes('--dsh-chat-flow-gap') ||
      allReadmes.includes('--dsh-control-height'),
    hostTranscriptWidth: allReadmes.includes('--dsh-chat-content-width') || allReadmes.includes('--dsh-chat-user-width'),
    hostMessageFlow: allReadmes.includes('--dsh-chat-flow-gap'),
    documentedDarkAttribute: documentedAttributes.includes('data-ds-dark-theme'),
    themeSourceAttribute: documentedAttributes.includes('data-ds-theme-source'),
  }
  const evidence: FileHash[] = []
  for (const path of readmePaths) {
    try {
      evidence.push(await sha256File(join(packagesRoot, path)))
    } catch {
      // README absent in this packaging (e.g. Electron app.asar); recorded in payload.
    }
  }
  const payload = { documentedAttributes, rootVariables, capabilityFacts, missingReadmes }
  return {
    hash: hashCanonical(payload),
    darkAttribute: 'data-ds-dark-theme',
    documentedAttributes,
    rootVariables,
    capabilityFacts,
    evidence,
  }
}

async function collectProfileSchema(packagesRoot: string): Promise<ProfileSchemaContract> {
  const appBootReadme = await readFile(join(packagesRoot, 'dsh-app-boot', 'README.md'), 'utf8')
  let loaderReadme = ''
  try {
    loaderReadme = await readFile(join(packagesRoot, 'cordis-plugin-loader', 'README.md'), 'utf8')
  } catch {
    loaderReadme = ''
  }
  const manifestTypes = await readFile(join(packagesRoot, 'dsh-package-manifest', 'lib', 'types', 'types.d.ts'), 'utf8')
  const patchKeys = ['insert', 'id', 'name', 'config', 'disabled', 'group', 'inject']
  const documentedPatchText = `${appBootReadme}\n${loaderReadme}\n${manifestTypes}`
  for (const key of patchKeys) {
    if (!new RegExp(`\\b${key}\\b`, 'u').test(documentedPatchText)) {
      throw new Error(`profile patch key ${key} is no longer documented by the installed host packages`)
    }
  }
  const bundleFields = ['bundle', 'patch']
  for (const field of bundleFields) {
    if (!manifestTypes.includes(field)) throw new Error(`manifest field ${field} missing from package-manifest types`)
  }
  const peerGate = 'peerDependencies checked against the running DSH version before import'
  const evidence = [
    await sha256File(join(packagesRoot, 'dsh-app-boot', 'lib', 'index.js')),
    await sha256File(join(packagesRoot, 'dsh-package-manifest', 'lib', 'types', 'types.d.ts')),
  ]
  return {
    hash: hashCanonical({ patchKeys, bundleFields, peerGate }),
    patchKeys,
    bundleFields,
    peerGate,
    evidence,
  }
}

/* ------------------------------------------------------------------ *
 * Snapshot assembly
 * ------------------------------------------------------------------ */

export async function buildContractSnapshot(options: SnapshotOptions): Promise<ContractSnapshot> {
  const install = await resolveDshInstall(options.dshInstall)
  const dshPkg = JSON.parse(await readFile(join(install.dshRoot, 'package.json'), 'utf8')) as {
    version: string
  }
  const version = options.version ?? dshPkg.version
  if (options.version !== undefined && options.version !== dshPkg.version) {
    throw new Error(`snapshot target mismatch: requested ${options.version}, installed package is ${dshPkg.version}`)
  }

  const sheets = await readThemeSheets(install.packagesRoot)
  // Layout root variables are part of the layout contract; re-derive from the same sheets.
  const { dshVariables } = parseCssDeclarations(sheets)
  const tokens = await extractTokenContract(install.packagesRoot)
  const relativize = (files: readonly FileHash[]): FileHash[] =>
    files.map((file) => ({ ...file, path: relative(install.packagesRoot, file.path).split(sep).join('/') }))
  const rawLoaderAbi = await collectLoaderAbi(install.packagesRoot)
  const loaderAbi: LoaderAbiContract = {
    ...rawLoaderAbi,
    evidence: relativize(rawLoaderAbi.evidence),
    platformModules: { ...rawLoaderAbi.platformModules, evidence: relativize(rawLoaderAbi.platformModules.evidence) },
  }
  const rawHostApi = await collectHostApi(install.packagesRoot)
  const hostApi: HostApiContract = { ...rawHostApi, evidence: relativize(rawHostApi.evidence) }
  const rawClientApi = await collectClientApi(install.packagesRoot)
  const clientApi: ClientApiContract = { ...rawClientApi, evidence: relativize(rawClientApi.evidence) }
  const rawLayout = await collectLayoutContract(install.packagesRoot, tokens, dshVariables)
  const layout: LayoutContract = { ...rawLayout, evidence: relativize(rawLayout.evidence) }
  const rawProfileSchema = await collectProfileSchema(install.packagesRoot)
  const profileSchema: ProfileSchemaContract = { ...rawProfileSchema, evidence: relativize(rawProfileSchema.evidence) }

  const capabilities: ContractCapabilities = {
    themeCss: layout.capabilityFacts.themeCss === true,
    hostFontFamily: layout.capabilityFacts.hostFontFamily === true,
    surfaceMaterial: layout.capabilityFacts.surfaceMaterial === true,
    hostDensityTokens: layout.capabilityFacts.hostDensityTokens === true,
    hostTranscriptWidth: layout.capabilityFacts.hostTranscriptWidth === true,
    hostMessageFlow: layout.capabilityFacts.hostMessageFlow === true,
    fontRoleHooks: layout.capabilityFacts.fontRoleHooks === true,
  }

  const hashes = {
    loaderAbi: loaderAbi.hash,
    hostApi: hostApi.hash,
    clientApi: clientApi.hash,
    token: tokens.hash,
    layout: layout.hash,
    profileSchema: profileSchema.hash,
  }
  const contractHash = hashCanonical({
    version,
    hashes,
    nodeRange: install.nodeRange,
    clientTarget: CLIENT_TARGET,
  })

  const prepared = await readPreparedSource(install)

  return {
    schemaVersion: 1,
    adapterId: adapterIdFor(version),
    hostVersion: version,
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    source: {
      kind: prepared?.kind === 'packaged-app' ? 'packaged-app' : 'installed-package',
      dshPackage: `@deepseek-ai/dsh@${version}`,
      nodeRange: install.nodeRange,
      nodeRangeSource:
        (await readFile(join(install.dshRoot, 'package.json'), 'utf8')).includes('"engines"')
          ? 'declared'
          : `target-declares-none; certified on node ${install.certifiedNodeVersion}`,
      clientTarget: CLIENT_TARGET,
      ...(prepared === undefined ? {} : { prepared: prepared.source }),
    },
    loaderAbi,
    hostApi,
    clientApi,
    tokens,
    layout,
    profileSchema,
    capabilities,
    hashes,
    contractHash,
  }
}

/* ------------------------------------------------------------------ *
 * Prepared (packaged-app) source metadata
 * ------------------------------------------------------------------ */

interface PreparedSource {
  readonly kind: 'packaged-app' | 'installed-package'
  readonly source: {
    readonly archiveSha256?: string
    readonly extractor: string
    readonly supplements: readonly string[]
    readonly notes: string
  }
  readonly runtime?: {
    readonly node?: string
    readonly electron?: string
    readonly chromium?: string
  }
}

/** Synchronous prepared-marker read used during install discovery. */
function readPreparedMarkerSync(dshRoot: string): PreparedSource | undefined {
  const marker = join(dshRoot, '..', '..', 'dsh-livery-prepared.json')
  if (!existsSync(marker)) return undefined
  try {
    return JSON.parse(readFileSync(marker, 'utf8')) as PreparedSource
  } catch {
    return undefined
  }
}

/**
 * Desktop DSH ships inside Electron's `app.asar`, which strips `.d.ts` files and
 * some READMEs. `scripts/prepare-desktop-contract.mjs` extracts the runtime bytes
 * and supplements the missing type documents from the same published version,
 * writing this marker into the prepared tree. Snapshots record the mixture so the
 * evidence never pretends the packaged app contains type declarations.
 */
async function readPreparedSource(install: ResolvedInstall): Promise<PreparedSource | undefined> {
  const marker = join(install.dshRoot, '..', '..', 'dsh-livery-prepared.json')
  if (!existsSync(marker)) return undefined
  const parsed = JSON.parse(await readFile(marker, 'utf8')) as PreparedSource
  return { kind: parsed.kind, source: parsed.source }
}

/* ------------------------------------------------------------------ *
 * Writers
 * ------------------------------------------------------------------ */

interface MatrixMergeResult {
  readonly matrix: SupportMatrix
  readonly path: string
}

async function writeMatrixEntry(workspace: string, snapshot: ContractSnapshot, adapter: AdapterManifest): Promise<MatrixMergeResult> {
  const path = join(workspace, 'contracts', 'dsh', 'support-matrix.proposed.json')
  let matrix: SupportMatrix = {
    schemaVersion: 2,
    updatedAt: snapshot.capturedAt,
    entries: [],
  }
  if (existsSync(path)) {
    try {
      matrix = JSON.parse(await readFile(path, 'utf8')) as SupportMatrix
    } catch {
      // A corrupt matrix is rebuilt from the committed contracts below.
    }
  }
  const previous = matrix.entries.find((entry) => entry.hostVersion === snapshot.hostVersion)
  // Schema-2 defaults for a freshly frozen snapshot: a draft candidate with no
  // certification claims and no upstream provenance yet. The release tier and
  // exact versions are recorded only when evidence is reviewed.
  const entry: SupportMatrixEntry = {
    hostVersion: snapshot.hostVersion,
    adapterId: snapshot.adapterId,
    contractHash: snapshot.contractHash,
    status: previous?.status ?? ('draft' as const),
    profiles: previous?.profiles ?? {
      desktop: { macos: 'pending' as const, win32: 'pending' as const },
      web: { chrome: 'pending' as const, edge: 'pending' as const },
    },
    claimTier: previous?.claimTier ?? 'preview',
    distributionChannel: previous?.distributionChannel ?? 'next',
    certifiedBrowserVersions: previous?.certifiedBrowserVersions ?? [],
    certifiedRuntimeVersions: previous?.certifiedRuntimeVersions ?? [],
    upstream: previous?.upstream ?? { githubTag: null, npmVersion: snapshot.hostVersion },
    clientTarget: adapter.clientTarget,
    evidence: previous?.evidence ?? [],
    notes: previous?.notes ?? ['Contract snapshot frozen; waiting for certification evidence.'],
  }
  const others = matrix.entries.filter((candidate) => candidate.hostVersion !== snapshot.hostVersion)
  const entries = [...others, entry].sort((a, b) => compareVersions(a.hostVersion, b.hostVersion))
  const merged: SupportMatrix = { schemaVersion: 2, updatedAt: snapshot.capturedAt, entries }
  await writeFile(path, `${JSON.stringify(merged, null, 2)}\n`)
  return { matrix: merged, path }
}

/** One generated adapter-registry record (shape rendered into contract.ts). */
export interface GeneratedAdapterRecord {
  readonly hostVersion: string
  readonly adapterId: string
  readonly contractHash: string
  readonly loaderAbiHash: string
  readonly hostApiHash: string
  readonly clientApiHash: string
  readonly tokenHash: string
  readonly layoutHash: string
  readonly profileSchemaHash: string
  readonly nodeRange: string
  readonly nodeRangeSource: string
  readonly clientTarget: string
  readonly platformModules: readonly string[]
  readonly capabilities: Record<string, unknown>
  readonly catalogProfile: string
  readonly sourceKind: 'installed-package' | 'packaged-app'
  readonly sourceEvidence: readonly string[]
  readonly capturedAt: string
}

/**
 * Build the shipped adapter record for one frozen contract snapshot.
 * Deterministic and version-independent; the renderer only serializes this.
 */
export function adapterRecordFrom(snapshot: ContractSnapshot, catalogProfileOverride?: string): GeneratedAdapterRecord {
  return {
    hostVersion: snapshot.hostVersion,
    adapterId: snapshot.adapterId,
    contractHash: snapshot.contractHash,
    loaderAbiHash: snapshot.hashes.loaderAbi,
    hostApiHash: snapshot.hashes.hostApi,
    clientApiHash: snapshot.hashes.clientApi,
    tokenHash: snapshot.hashes.token,
    layoutHash: snapshot.hashes.layout,
    profileSchemaHash: snapshot.hashes.profileSchema,
    nodeRange: snapshot.source.nodeRange,
    nodeRangeSource: snapshot.source.nodeRangeSource,
    clientTarget: snapshot.source.clientTarget,
    platformModules: snapshot.loaderAbi.platformModules.modules,
    capabilities: buildCapabilityMap(snapshot),
    catalogProfile: catalogProfileOverride ?? catalogProfileId(snapshot),
    ...(catalogProfileOverride === undefined ? {} : { sharedProfile: true }),
    sourceKind: snapshot.source.kind,
    sourceEvidence: snapshot.loaderAbi.evidence.map((file) => file.path),
    capturedAt: snapshot.capturedAt,
  }
}

/** One generated stock-token snapshot record (shape rendered into stock.ts). */
export interface GeneratedStockSnapshot {
  readonly version: string
  readonly tokenContractHash: string
  readonly tokens: Record<string, unknown>
  readonly dshVariables: Record<string, unknown>
}

/** Build the shipped stock snapshot for one frozen contract snapshot. */
export function stockSnapshotFrom(snapshot: ContractSnapshot): GeneratedStockSnapshot {
  const values = new Map<string, string>()
  for (const token of snapshot.tokens.tokens) values.set(token.name, token.light)
  const tokens: Record<string, unknown> = {}
  for (const token of snapshot.tokens.tokens) {
    tokens[token.name] = {
      category: token.category,
      light: token.light,
      dark: token.dark,
      resolvedLight: resolveTokenValue(token.light, values),
      resolvedDark: resolveTokenValue(token.dark, values),
      selector: token.selector,
      darkSelector: token.darkSelector,
      themeInvariant: token.dark === token.light,
      referencedBy: token.referencedBy,
    }
  }
  const dshVariables: Record<string, unknown> = {}
  for (const name of snapshot.layout.rootVariables) {
    dshVariables[name] = { light: null, dark: null, notes: 'declared by host sheets', declared: true }
  }
  return {
    version: snapshot.hostVersion,
    tokenContractHash: snapshot.hashes.token,
    tokens,
    dshVariables,
  }
}

/**
 * Build one adapter manifest with certification claims derived strictly from the
 * support-matrix entry (missing entry = no verified profile claimed).
 *
 * Browser claims are the EXACT certified versions from the matrix; there is no
 * minVersion fallback. The family names the certified rendering engine: Web
 * profiles certify `chrome`/`edge`, while a Desktop Electron renderer certifies
 * the embedded `chromium` version.
 */
export function adapterManifestFrom(snapshot: ContractSnapshot, entry?: SupportMatrixEntry): AdapterManifest {
  const webChromePassed = entry?.profiles.web.chrome === 'passed'
  const webEdgePassed = entry?.profiles.web.edge === 'passed'
  const desktopPassed = entry?.profiles.desktop.macos === 'passed' || entry?.profiles.desktop.win32 === 'passed'
  const verifiedProfiles: string[] = []
  if (webChromePassed || webEdgePassed) verifiedProfiles.push('web')
  if (desktopPassed) verifiedProfiles.push('desktop')
  const verifiedPlatforms: string[] = []
  if (webChromePassed || webEdgePassed) verifiedPlatforms.push('web')
  if (entry?.profiles.desktop.macos === 'passed') verifiedPlatforms.push('darwin')
  if (entry?.profiles.desktop.win32 === 'passed') verifiedPlatforms.push('win32')
  const scoped = (entry as { scopeCertification?: Record<string, Record<string, { browserVersions?: string[] }>> } | undefined)?.scopeCertification
  const verifiedBrowsers: Array<{ family: string; versions: string[] }> = []
  if (webChromePassed) verifiedBrowsers.push({ family: 'chrome', versions: [...(scoped?.web?.chrome?.browserVersions ?? entry?.certifiedBrowserVersions ?? [])] })
  if (webEdgePassed) verifiedBrowsers.push({ family: 'edge', versions: [...(scoped?.web?.edge?.browserVersions ?? entry?.certifiedBrowserVersions ?? [])] })
  if (desktopPassed) verifiedBrowsers.push({ family: 'chromium', versions: [...(scoped?.desktop?.macos?.browserVersions ?? scoped?.desktop?.win32?.browserVersions ?? entry?.certifiedBrowserVersions ?? [])] })
  return {
    hostVersion: snapshot.hostVersion,
    adapterId: snapshot.adapterId,
    loaderAbi: snapshot.hashes.loaderAbi,
    hostApiContract: snapshot.hashes.hostApi,
    clientApiContract: snapshot.hashes.clientApi,
    tokenContract: snapshot.hashes.token,
    layoutContract: snapshot.hashes.layout,
    profileSchema: snapshot.hashes.profileSchema,
    contractHash: snapshot.contractHash,
    nodeRange: snapshot.source.nodeRange,
    clientTarget: snapshot.source.clientTarget,
    verifiedProfiles,
    verifiedPlatforms,
    verifiedBrowsers,
  }
}

/**
 * Frozen contract snapshots that the formal support matrix allows this build to
 * generate and ship. Historical snapshots stay on disk for audit/diff, but only
 * `g6-approved`/`released` entries reach the generated registry, the stock table
 * and therefore the packaged plugin.
 */
export async function shippedSnapshots(workspace: string): Promise<ContractSnapshot[]> {
  const [snapshots, matrix] = await Promise.all([readCommittedSnapshots(workspace), readFormalMatrix(workspace)])
  const shipped = snapshots.filter((snapshot) => {
    const entry = matrix.entries.find((candidate) => candidate.hostVersion === snapshot.hostVersion)
    return entry !== undefined && isShippedStatus(entry.status)
  })
  if (shipped.length === 0) {
    throw new Error('formal support-matrix has no g6-approved/released entry; refusing to generate an empty adapter registry')
  }
  return shipped
}

/** Ascending version order for display and registry stability. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/u.exec(value)
    if (match === null) return [0, 0, 0, 0]
    return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 0)]
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return left[i]! - right[i]!
    void i
  }
  return 0
}

export async function writeSnapshotArtifacts(
  workspace: string,
  snapshot: ContractSnapshot,
  install: ResolvedInstall,
): Promise<{ contractPath: string; adapterPath: string; matrixPath: string; generatedPath: string; generatedStockPath: string }> {
  const version = snapshot.hostVersion
  const contractDir = join(workspace, 'contracts', 'dsh', version)
  const artifactsDir = join(workspace, 'artifacts', 'contracts', version)
  await mkdir(contractDir, { recursive: true })
  await mkdir(artifactsDir, { recursive: true })

  const contractPath = join(contractDir, 'contract.json')
  await writeFile(contractPath, `${JSON.stringify(snapshot, null, 2)}\n`)

  const prepared = await readPreparedSource(install)
  const provisionalAdapter = adapterManifestFrom(snapshot)
  const { matrix, path: matrixPath } = await writeMatrixEntry(workspace, snapshot, provisionalAdapter)
  // Certification claims come strictly from the merged matrix entry: a fresh
  // snapshot starts with no verified profiles until evidence is recorded.
  const entry = matrix.entries.find((candidate) => candidate.hostVersion === version)
  const adapter = adapterManifestFrom(snapshot, entry)
  const adapterPath = join(contractDir, 'adapter.json')
  await writeFile(adapterPath, `${JSON.stringify(adapter, null, 2)}\n`)

  // Evidence artifacts may record the local install path; they are never packaged.
  await writeFile(
    join(artifactsDir, 'provenance.json'),
    `${JSON.stringify(
      {
        capturedAt: snapshot.capturedAt,
        dshInstall: install.dshRoot,
        packagesRoot: install.packagesRoot,
        hostVersion: snapshot.hostVersion,
        nodeRange: snapshot.source.nodeRange,
        source: snapshot.source,
        prepared: prepared === undefined ? null : { kind: prepared.kind, ...prepared.source },
        files: [
          ...snapshot.loaderAbi.evidence,
          ...snapshot.hostApi.evidence,
          ...snapshot.clientApi.evidence,
          ...snapshot.layout.evidence,
          ...snapshot.profileSchema.evidence,
        ],
      },
      null,
      2,
    )}\n`,
  )
  await writeFile(
    join(artifactsDir, 'hashes.json'),
    `${JSON.stringify({ hashes: snapshot.hashes, contractHash: snapshot.contractHash }, null, 2)}\n`,
  )
  await writeFile(
    join(artifactsDir, 'summary.json'),
    `${JSON.stringify(
      {
        hostVersion: snapshot.hostVersion,
        adapterId: snapshot.adapterId,
        tokenCount: snapshot.tokens.count,
        consumedTokenCount: snapshot.tokens.consumed.length,
        platformModules: snapshot.loaderAbi.platformModules.modules,
        capabilities: snapshot.capabilities,
        documentedAttributes: snapshot.layout.documentedAttributes,
        defaultState: matrix.entries.find((entry) => entry.hostVersion === version)?.status ?? 'missing',
      },
      null,
      2,
    )}\n`,
  )

  const generated = await regenerateGeneratedContracts(workspace)
  return {
    contractPath,
    adapterPath,
    matrixPath,
    generatedPath: generated.contractPath,
    generatedStockPath: generated.stockPath,
  }
}

/* ------------------------------------------------------------------ *
 * Generated multi-version registry
 * ------------------------------------------------------------------ */

export interface GeneratedRegistryPaths {
  readonly contractPath: string
  readonly stockPath: string
  readonly versions: readonly string[]
}

/** Load every committed contract snapshot, ascending by version. */
export async function readCommittedSnapshots(workspace: string): Promise<ContractSnapshot[]> {
  const root = join(workspace, 'contracts', 'dsh')
  if (!existsSync(root)) return []
  const snapshots: ContractSnapshot[] = []
  for (const name of await readdir(root, { withFileTypes: true })) {
    if (!name.isDirectory()) continue
    const path = join(root, name.name, 'contract.json')
    if (!existsSync(path)) continue
    snapshots.push(JSON.parse(await readFile(path, 'utf8')) as ContractSnapshot)
  }
  return snapshots.sort((a, b) => compareVersions(a.hostVersion, b.hostVersion))
}

/**
 * Regenerate `src/generated/contract.ts` (adapter registry) and
 * `src/generated/stock.ts` (per-version stock token snapshots) from the committed
 * contract files. Deterministic: no wall clock, stable key order.
 */
function renderAdapterIdentities(snapshots: readonly ContractSnapshot[]): string {
  const identities = snapshots.map((snapshot) => ({
    hostVersion: snapshot.hostVersion,
    adapterId: snapshot.adapterId,
    contractHash: snapshot.contractHash,
    catalogProfile: catalogProfileId(snapshot),
  }))
  return `/** Client-safe certified adapter identities; generated, do not edit. */
export interface AdapterIdentity {
  readonly hostVersion: string
  readonly adapterId: string
  readonly contractHash: string
  readonly catalogProfile: string
}

export const ADAPTER_IDENTITIES: readonly AdapterIdentity[] = ${JSON.stringify(identities, null, 2)}
`
}

export async function regenerateGeneratedContracts(workspace: string): Promise<GeneratedRegistryPaths> {
  // Shipped adapters only: the formal support matrix decides which frozen
  // contracts become runtime adapters. Historical snapshots remain on disk for
  // audit/diff but never reach the generated registry or stock table.
  const snapshots = await shippedSnapshots(workspace)
  const overrides = await readCatalogProfileOverrides(workspace)
  const generatedDir = join(workspace, 'src', 'generated')
  await mkdir(generatedDir, { recursive: true })
  const contractPath = join(generatedDir, 'contract.ts')
  const stockPath = join(generatedDir, 'stock.ts')
  const identitiesPath = join(generatedDir, 'adapter-identities.ts')
  await writeFile(contractPath, renderGeneratedRegistry(snapshots, overrides))
  await writeFile(stockPath, renderGeneratedStockRegistry(snapshots))
  await writeFile(identitiesPath, renderAdapterIdentities(snapshots))
  return { contractPath, stockPath, versions: snapshots.map((snapshot) => snapshot.hostVersion) }
}

/** Detection format of a compiled catalog profile; bump with schema/compiler changes. */
const CATALOG_COMPILER_VERSION = '0.2.1'

/**
 * Render-affecting contract facts. Two host versions with the same profile can
 * share one compiled catalog (they render byte-identical stylesheets); the
 * node/loader differences alone do not fork the catalog.
 */
export function catalogProfileId(snapshot: ContractSnapshot): string {
  return hashCanonical({
    schemaVersion: 1,
    compilerVersion: CATALOG_COMPILER_VERSION,
    hostVersion: snapshot.hostVersion,
    tokenHash: snapshot.hashes.token,
    capabilities: {
      themeCss: snapshot.capabilities.themeCss === true,
      hostFontFamily: snapshot.capabilities.hostFontFamily === true,
      fontRoleHooks: snapshot.capabilities.fontRoleHooks === true,
      surfaceMaterial: snapshot.capabilities.surfaceMaterial === true,
      hostDensityTokens: snapshot.capabilities.hostDensityTokens === true,
      hostTranscriptWidth: snapshot.capabilities.hostTranscriptWidth === true,
      hostMessageFlow: snapshot.capabilities.hostMessageFlow === true,
      reducedTransparency: true,
      forcedColors: true,
      reducedMotion: true,
    },
  })
}

export async function readCatalogProfileOverrides(workspace: string): Promise<ReadonlyMap<string, string>> {
  const path = join(workspace, 'contracts', 'dsh', 'catalog-profile-overrides.json')
  if (!existsSync(path)) return new Map()
  const document = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  if (document['schemaVersion'] !== 2) throw new Error('catalog-profile-overrides: schemaVersion must be 2')
  const entries = document['overrides']
  if (!Array.isArray(entries)) throw new Error('catalog-profile-overrides: overrides must be an array')
  const overrides = new Map<string, string>()
  const grammar = { catalog: 2, presentation: 2, decoration: 1, preview: 1, parameterSchema: 1 }
  const isIdentity = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null) return false
    const identity = value as Record<string, unknown>
    if (identity['profileIdentityVersion'] !== 2) return false
    for (const field of ['hostVersion', 'loaderAbiHash', 'hostApiHash', 'clientApiHash', 'tokenHash', 'layoutHash', 'compilerVersion', 'clientSlotHash', 'catalogProfile'] as const) {
      if (typeof identity[field] !== 'string' || identity[field] === '') return false
    }
    if (typeof identity['grammar'] !== 'object' || JSON.stringify(identity['grammar']) !== JSON.stringify(grammar)) return false
    if (!Array.isArray(identity['capabilityVector'])) return false
    return true
  }
  for (const raw of entries) {
    if (typeof raw !== 'object' || raw === null) throw new Error('catalog-profile-overrides: invalid entry')
    const entry = raw as Record<string, unknown>
    if (entry['schemaVersion'] !== 2) throw new Error('catalog-profile-overrides: entry schemaVersion must be 2')
    if (!isIdentity(entry['target']) || !isIdentity(entry['provider'])) throw new Error('catalog-profile-overrides: target/provider identity is incomplete')
    const target = entry['target'] as Record<string, unknown>
    const provider = entry['provider'] as Record<string, unknown>
    const effective = entry['effectiveCatalogProfile']
    if (typeof effective !== 'string' || effective !== provider['catalogProfile']) {
      throw new Error('catalog-profile-overrides: effectiveCatalogProfile must equal provider.catalogProfile')
    }
    for (const hash of ['loaderAbiHash', 'hostApiHash', 'clientApiHash', 'clientSlotHash'] as const) {
      if (target[hash] !== provider[hash]) throw new Error(`catalog-profile-overrides: ${hash} mismatch`)
    }
    if (target['clientSlotHash'] !== clientSlotHash()) throw new Error('catalog-profile-overrides: clientSlotHash is stale')
    const targetSnapshot = JSON.parse(readFileSync(join(workspace, 'contracts', 'dsh', String(target['hostVersion']), 'contract.json'), 'utf8')) as ContractSnapshot
    for (const [field, hashKey] of [['loaderAbiHash', 'loaderAbi'], ['hostApiHash', 'hostApi'], ['clientApiHash', 'clientApi'], ['tokenHash', 'token'], ['layoutHash', 'layout']] as const) {
      if (target[field] !== targetSnapshot.hashes[hashKey]) throw new Error(`catalog-profile-overrides: target ${field} does not match snapshot`)
    }
    if (target['compilerVersion'] !== CATALOG_COMPILER_VERSION) throw new Error('catalog-profile-overrides: target compilerVersion is stale')
    if (target['catalogProfile'] !== catalogProfileId(targetSnapshot)) throw new Error('catalog-profile-overrides: target catalogProfile is not intrinsic')
    const available = Object.entries(targetSnapshot.capabilities).filter(([, value]) => value === true).map(([key]) => key).sort()
    if (JSON.stringify(target['capabilityVector']) !== JSON.stringify(available)) throw new Error('catalog-profile-overrides: target capabilityVector is stale')
    const providerSnapshot = JSON.parse(readFileSync(join(workspace, 'contracts', 'dsh', String(provider['hostVersion']), 'contract.json'), 'utf8')) as ContractSnapshot
    for (const [field, hashKey] of [['loaderAbiHash', 'loaderAbi'], ['hostApiHash', 'hostApi'], ['clientApiHash', 'clientApi'], ['tokenHash', 'token'], ['layoutHash', 'layout']] as const) {
      if (provider[field] !== providerSnapshot.hashes[hashKey]) throw new Error(`catalog-profile-overrides: provider ${field} does not match snapshot`)
    }
    if (provider['compilerVersion'] !== CATALOG_COMPILER_VERSION) throw new Error('catalog-profile-overrides: provider compilerVersion is stale')
    const providerAvailable = Object.entries(providerSnapshot.capabilities).filter(([, value]) => value === true).map(([key]) => key).sort()
    if (JSON.stringify(provider['capabilityVector']) !== JSON.stringify(providerAvailable)) throw new Error('catalog-profile-overrides: provider capabilityVector is stale')
    const compatibility = entry['compatibility'] as Record<string, unknown> | undefined
    if (compatibility === undefined) throw new Error('catalog-profile-overrides: compatibility is required')
    const tokenNames = (snapshot: ContractSnapshot): Set<string> => {
      const names = new Set<string>()
      for (const key of ['consumed', 'undeclaredButRead'] as const) for (const name of snapshot.tokens[key] ?? []) names.add(name)
      for (const token of snapshot.tokens.tokens) names.add(typeof token === 'string' ? token : token.name)
      return names
    }
    const targetTokens = tokenNames(targetSnapshot)
    const providerTokens = tokenNames(providerSnapshot)
    const tokenChanges: Array<{ kind: 'additive' | 'removed'; name: string }> = []
    for (const name of providerTokens) if (!targetTokens.has(name)) tokenChanges.push({ kind: 'removed', name })
    for (const name of targetTokens) if (!providerTokens.has(name)) tokenChanges.push({ kind: 'additive', name })
    tokenChanges.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    const layoutKeys = new Set([...Object.keys(targetSnapshot.layout ?? {}), ...Object.keys(providerSnapshot.layout ?? {})])
    const layoutChanges = [...layoutKeys]
      .filter((key) => JSON.stringify((targetSnapshot.layout as unknown as Record<string, unknown>)[key]) !== JSON.stringify((providerSnapshot.layout as unknown as Record<string, unknown>)[key]))
      .sort()
      .map((name) => ({ kind: 'value-only' as const, name }))
    const targetCaps = new Set(Object.entries(targetSnapshot.capabilities).filter(([, value]) => value === true).map(([key]) => key))
    const providerCaps = new Set(Object.entries(providerSnapshot.capabilities).filter(([, value]) => value === true).map(([key]) => key))
    const addedCapabilities = [...targetCaps].filter((id) => !providerCaps.has(id)).sort()
    const removedCapabilities = [...providerCaps].filter((id) => !targetCaps.has(id)).sort()
    const expectedDiff = { tokenChanges, layoutChanges, addedCapabilities, removedCapabilities }
    if (JSON.stringify(compatibility['tokenChanges']) !== JSON.stringify(tokenChanges)) throw new Error('catalog-profile-overrides: tokenChanges do not match snapshots')
    if (JSON.stringify(compatibility['layoutChanges']) !== JSON.stringify(layoutChanges)) throw new Error('catalog-profile-overrides: layoutChanges do not match snapshots')
    if (JSON.stringify(compatibility['addedCapabilities']) !== JSON.stringify(addedCapabilities)) throw new Error('catalog-profile-overrides: addedCapabilities do not match snapshots')
    if (JSON.stringify(compatibility['removedCapabilities']) !== JSON.stringify(removedCapabilities)) throw new Error('catalog-profile-overrides: removedCapabilities do not match snapshots')
    if (compatibility['diffHash'] !== hashCanonical(expectedDiff)) throw new Error('catalog-profile-overrides: diffHash does not match snapshots')
    const host = target['hostVersion'] as string
    if (overrides.has(host)) throw new Error(`catalog-profile-overrides: duplicate hostVersion ${host}`)
    overrides.set(host, effective)
  }
  return overrides
}

export function renderGeneratedRegistry(
  snapshots: readonly ContractSnapshot[],
  catalogProfileOverrides: ReadonlyMap<string, string> = new Map(),
): string {
  const adapters = snapshots.map((snapshot) => adapterRecordFrom(snapshot, catalogProfileOverrides.get(snapshot.hostVersion)))
  const lines: string[] = []
  lines.push('/**')
  lines.push(' * GENERATED — do not edit by hand.')
  lines.push(' *')
  lines.push(' * Shipped adapter registry: only host builds whose FORMAL support-matrix')
  lines.push(' * (`contracts/dsh/support-matrix.json`) entry is `g6-approved` or `released`')
  lines.push(' * are generated here. Historical contract snapshots stay on disk for audit')
  lines.push(' * and diff, but they never become runtime adapters. Compatibility is exact')
  lines.push(' * version + adapter id + contract hash; unknown versions fail closed to')
  lines.push(' * stock. Regenerate with `pnpm contract:regenerate`.')
  lines.push(' */')
  lines.push("import type { CapabilityMap } from '../core/types.js'")
  lines.push('')
  lines.push('/** One certified host build. */')
  lines.push('export interface AdapterRecord {')
  lines.push('  /** Exact DSH version (no range, no wildcard). */')
  lines.push('  readonly hostVersion: string')
  lines.push('  /** Adapter identity: `dsh-<version>-r<rev>`. */')
  lines.push('  readonly adapterId: string')
  lines.push('  /** sha256 over the six class hashes + node range + client target. */')
  lines.push('  readonly contractHash: string')
  lines.push('  readonly loaderAbiHash: string')
  lines.push('  readonly hostApiHash: string')
  lines.push('  readonly clientApiHash: string')
  lines.push('  readonly tokenHash: string')
  lines.push('  readonly layoutHash: string')
  lines.push('  readonly profileSchemaHash: string')
  lines.push('  readonly nodeRange: string')
  lines.push('  readonly nodeRangeSource: string')
  lines.push('  readonly clientTarget: string')
  lines.push('  /** Exact module table seeded by this host build. */')
  lines.push('  readonly platformModules: readonly string[]')
  lines.push('  /** Capability facts for this host build. */')
  lines.push('  readonly capabilities: CapabilityMap')
  lines.push('  /** Catalog profile id: versions sharing it render byte-identical CSS. */')
  lines.push('  readonly catalogProfile: string')
  lines.push('  /** True for a reviewed cross-token-contract profile reuse (compatibility mode). */')
  lines.push('  readonly sharedProfile?: boolean')
  lines.push('  /** `installed-package` (npm/CLI) or `packaged-app` (Electron app.asar). */')
  lines.push('  readonly sourceKind: \'installed-package\' | \'packaged-app\'')
  lines.push('  readonly sourceEvidence: readonly string[]')
  lines.push('  readonly capturedAt: string')
  lines.push('}')
  lines.push('')
  lines.push('/** Every shipped host build (formal matrix approved/released), ascending. */')
  lines.push(`export const ADAPTERS: readonly AdapterRecord[] = ${JSON.stringify(adapters, null, 2)}`)
  lines.push('')
  lines.push('/**')
  lines.push(' * Client-safe identity subset: the only four fields a browser bundle needs to')
  lines.push(' * whitelist a boot payload/catalog. Kept separate so the client does not ship')
  lines.push(' * capability prose, source evidence or class hashes.')
  lines.push(' */')
  lines.push('export interface AdapterIdentity {')
  lines.push('  readonly hostVersion: string')
  lines.push('  readonly adapterId: string')
  lines.push('  readonly contractHash: string')
  lines.push('  readonly catalogProfile: string')
  lines.push('  /** True for a reviewed cross-token-contract profile reuse (compatibility mode). */')
  lines.push('  readonly sharedProfile?: boolean')
  lines.push('}')
  lines.push('')
  // Standalone literal (not derived from ADAPTERS) so a browser bundle importing
  // only the identities never pulls capability prose/source evidence/hashes into
  // the initializer graph and the full records can be tree-shaken away.
  const identities = adapters.map((adapter) => ({
    hostVersion: adapter.hostVersion,
    adapterId: adapter.adapterId,
    contractHash: adapter.contractHash,
    catalogProfile: adapter.catalogProfile,
  }))
  lines.push(`export const ADAPTER_IDENTITIES: readonly AdapterIdentity[] = ${JSON.stringify(identities, null, 2)}`)
  lines.push('')
  lines.push('/** Exact allowlist of shipped host versions (lite form). */')
  lines.push(`export const SUPPORTED_HOST_VERSIONS_LITE: readonly string[] = ${JSON.stringify(identities.map((identity) => identity.hostVersion))}`)
  lines.push('')
  lines.push('/** Registry by exact host version. */')
  lines.push('export const ADAPTER_BY_VERSION: Readonly<Record<string, AdapterRecord>> = Object.fromEntries(')
  lines.push('  ADAPTERS.map((adapter) => [adapter.hostVersion, adapter]),')
  lines.push(')')
  lines.push('')
  lines.push('/** Registry by certified contract hash. */')
  lines.push('export const ADAPTER_BY_CONTRACT_HASH: Readonly<Record<string, AdapterRecord>> = Object.fromEntries(')
  lines.push('  ADAPTERS.map((adapter) => [adapter.contractHash, adapter]),')
  lines.push(')')
  lines.push('')
  lines.push('/** Exact allowlist of host versions this build may style (shipped only). */')
  lines.push('export const SUPPORTED_HOST_VERSIONS: readonly string[] = ADAPTERS.map((adapter) => adapter.hostVersion)')
  lines.push('')
  lines.push('/** Newest shipped adapter (used by build-time tooling defaults only). */')
  lines.push('export const DEFAULT_ADAPTER: AdapterRecord = ADAPTERS[ADAPTERS.length - 1]!')
  lines.push('')
  lines.push('/** Resolve an exact host version, or undefined when uncertified. */')
  lines.push('export function adapterForVersion(version: string | undefined): AdapterRecord | undefined {')
  lines.push('  return version === undefined ? undefined : ADAPTER_BY_VERSION[version]')
  lines.push('}')
  lines.push('')
  lines.push('/** Resolve a certified contract hash, or undefined when uncertified. */')
  lines.push('export function adapterForContractHash(hash: string | undefined): AdapterRecord | undefined {')
  lines.push('  return hash === undefined ? undefined : ADAPTER_BY_CONTRACT_HASH[hash]')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

export function renderGeneratedStockRegistry(snapshots: readonly ContractSnapshot[]): string {
  const byVersion: Record<string, unknown> = {}
  for (const snapshot of snapshots) byVersion[snapshot.hostVersion] = stockSnapshotFrom(snapshot)
  return `/**
 * GENERATED — do not edit by hand.
 *
 * Per-host-version stock token snapshots for the SHIPPED adapters only (formal
 * support-matrix g6-approved/released entries). Each Livery catalog is compiled
 * against the stock tokens of the exact host version it targets, so a token
 * added or changed by the host can never silently inherit a different palette.
 * Regenerate with \`pnpm contract:regenerate\`.
 */
import type { TokenMap } from "../core/types.js";

export interface StockTokenDeclaration {
  readonly category: string;
  /** Raw light-mode declaration value. */
  readonly light: string;
  /** Raw dark-mode declaration value (theme-invariant tokens repeat light). */
  readonly dark: string;
  /** Value after resolving \`var()\` chains, when resolvable. */
  readonly resolvedLight: string | null;
  readonly resolvedDark: string | null;
  readonly selector: string | null;
  readonly darkSelector: string | null;
  readonly themeInvariant: boolean;
  readonly referencedBy: readonly string[];
}

export interface StockSnapshot {
  readonly version: string;
  readonly tokenContractHash: string;
  readonly tokens: Readonly<Record<string, StockTokenDeclaration>>;
  readonly dshVariables: Readonly<Record<string, Readonly<{ light: string | null; dark: string | null; notes: string | null; declared: boolean }>>>;
}

/** Stock token snapshots keyed by exact host version, ascending. */
export const STOCK_BY_VERSION: Readonly<Record<string, StockSnapshot>> = ${JSON.stringify(byVersion, null, 2)};

/** Exact host versions with a stock snapshot, ascending. */
export const STOCK_VERSIONS: readonly string[] = Object.keys(STOCK_BY_VERSION);

/** Resolve the stock snapshot for an exact host version. */
export function stockForVersion(version: string): StockSnapshot | undefined {
  return STOCK_BY_VERSION[version];
}

/** Light-mode raw token map for one host version. */
export function stockLightFor(version: string): TokenMap {
  const snapshot = STOCK_BY_VERSION[version];
  if (snapshot === undefined) return {};
  return Object.fromEntries(Object.entries(snapshot.tokens).map(([name, token]) => [name, token.light]));
}

/** Dark-mode raw token map for one host version. */
export function stockDarkFor(version: string): TokenMap {
  const snapshot = STOCK_BY_VERSION[version];
  if (snapshot === undefined) return {};
  return Object.fromEntries(Object.entries(snapshot.tokens).map(([name, token]) => [name, token.dark]));
}
`
}

function buildCapabilityMap(snapshot: ContractSnapshot): Record<string, unknown> {
  const flag = (value: boolean): 'documented' | 'absent' => (value ? 'documented' : 'absent')
  return {
    'theme-css': {
      id: 'theme-css',
      available: snapshot.tokens.count > 0,
      provenance: flag(snapshot.tokens.count > 0),
      required: true,
      detail: `Host token sheets declare ${snapshot.tokens.count} --dsw-* tokens over ${snapshot.tokens.consumed.length} consumed by shipped packages; scoped overrides on body[data-dsh-livery] win by specificity.`,
    },
    'host-font-family': {
      id: 'host-font-family',
      available: snapshot.capabilities.hostFontFamily,
      provenance: flag(snapshot.capabilities.hostFontFamily),
      required: true,
      detail: 'Host design tokens expose --dsw-font-family and the --dsw-font-markdown-* ladder; body-scoped declarations override stock.',
    },
    'host-font-role-hooks': {
      id: 'host-font-role-hooks',
      available: snapshot.capabilities.fontRoleHooks === true,
      provenance: flag(snapshot.capabilities.fontRoleHooks === true),
      required: false,
      detail: snapshot.capabilities.fontRoleHooks
        ? 'Documented host font role hooks (--dsh-font-family-text, --dsh-font-family-code) are present; themes set the hook, never the composite ladder.'
        : 'No documented font role hooks; host fonts are changed through the --dsw-font-family token pair.',
    },
    'surface-material': {
      id: 'surface-material',
      available: snapshot.capabilities.surfaceMaterial,
      provenance: flag(snapshot.capabilities.surfaceMaterial),
      required: false,
      detail: 'Alias surface, border, elevation and shadow tokens are documented design tokens.',
    },
    'host-density-tokens': {
      id: 'host-density-tokens',
      available: snapshot.capabilities.hostDensityTokens,
      provenance: flag(snapshot.capabilities.hostDensityTokens),
      required: false,
      detail: snapshot.capabilities.hostDensityTokens
        ? 'A documented document-level spacing/control hook was found.'
        : 'No documented spacing/control token settable at document level; density falls back to host.',
    },
    'host-transcript-width': {
      id: 'host-transcript-width',
      available: snapshot.capabilities.hostTranscriptWidth,
      provenance: flag(snapshot.capabilities.hostTranscriptWidth),
      required: false,
      detail: snapshot.capabilities.hostTranscriptWidth
        ? 'A documented transcript-width hook was found.'
        : 'Conversation width is a host-owned user-dragged preference published on component-local custom properties; no public document-level hook. Falls back to host.',
    },
    'host-message-flow': {
      id: 'host-message-flow',
      available: snapshot.capabilities.hostMessageFlow,
      provenance: flag(snapshot.capabilities.hostMessageFlow),
      required: false,
      detail: snapshot.capabilities.hostMessageFlow
        ? 'A documented message-flow hook was found.'
        : 'Flow gaps are declared on internal component containers; no documented public hook. Falls back to stock.',
    },
    'reduced-transparency': {
      id: 'reduced-transparency',
      available: true,
      provenance: 'documented',
      required: false,
      detail: 'CSS media query supported by the certified browser set.',
    },
    'forced-colors': {
      id: 'forced-colors',
      available: true,
      provenance: 'documented',
      required: false,
      detail: 'CSS media query supported by the certified browser set.',
    },
    'reduced-motion': {
      id: 'reduced-motion',
      available: true,
      provenance: 'documented',
      required: false,
      detail: 'CSS media query supported by the certified browser set.',
    },
  }
}
