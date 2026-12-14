import { describe, expect, it } from 'vitest'
import {
  bootIdentity,
  checkBoot,
  checkCatalog,
  expectedPreviewsBase,
  isDshLocale,
  normalizeLocale,
  readBootPayload,
  STALE_BOOT_VERSIONS,
  validateCatalog,
} from '../../src/client/handshake.js'
import { ADAPTERS, ADAPTER_IDENTITIES } from '../../src/generated/contract.js'
import { LIVERY_VERSION, PREVIEW_ROUTE_PREFIX } from '../../src/core/types.js'
import {
  ADAPTER_020,
  adapterRecordOf,
  makeBootPayload,
  makeCatalog,
  TEST_PROFILE,
} from './fixtures.js'

describe('readBootPayload', () => {
  it('reads the boot global and tolerates a missing one', () => {
    const payload = makeBootPayload()
    expect(readBootPayload({ __DSH_LIVERY_BOOT__: payload })).toBe(payload)
    expect(readBootPayload({})).toBeUndefined()
    expect(readBootPayload(undefined)).toBeUndefined()
    expect(readBootPayload(null)).toBeUndefined()
  })
})

describe('checkBoot — certified adapter whitelist', () => {
  it('accepts every certified adapter triple', () => {
    for (const adapter of ADAPTER_IDENTITIES) {
      const payload = makeBootPayload({
        adapterId: adapter.adapterId,
        hostVersion: adapter.hostVersion,
        contractHash: adapter.contractHash,
        catalogProfile: adapter.catalogProfile,
      })
      const check = checkBoot(payload, ADAPTER_IDENTITIES)
      expect(check.kind, adapter.hostVersion).toBe('valid')
      expect(check.adapter, adapter.hostVersion).toBe(adapter)
      expect(check.reasons).toEqual([])
    }
  })

  it('accepts the shipped certified handshake and reports its build identity', () => {
    const shipped = ADAPTER_IDENTITIES[0]!
    const check = checkBoot(makeBootPayload({
      hostVersion: shipped.hostVersion,
      adapterId: shipped.adapterId,
      contractHash: shipped.contractHash,
      catalogProfile: shipped.catalogProfile,
    }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('valid')
    expect(check.adapter).toBe(shipped)
    expect(check.payload?.hostVersion).toBe(shipped.hostVersion)
    expect(check.payload?.adapterId).toBe(shipped.adapterId)
    expect(ADAPTERS.some(record => record.catalogProfile === shipped.catalogProfile)).toBe(true)
  })

  it('treats a missing payload as absent (client may still use the catalog)', () => {
    const check = checkBoot(undefined, ADAPTER_IDENTITIES)
    expect(check.kind).toBe('absent')
    expect(check.payload).toBeUndefined()
    expect(check.adapter).toBeUndefined()
    expect(check.reasons[0]).toContain('no first-frame payload')
  })

  it('treats a certified gate rejection as absent, not mismatch', () => {
    const check = checkBoot(makeBootPayload({ accepted: false }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('absent')
    expect(check.adapter).toBe(ADAPTER_020)
    expect(check.reasons.join(' ')).toContain('gate')
  })

  it('fails closed on an unknown host version', () => {
    const check = checkBoot(makeBootPayload({ hostVersion: '0.2.2-rc.1' }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.adapter).toBeUndefined()
    expect(check.reasons.join(' ')).toContain('uncertified host build')
  })

  it('fails closed on an unknown adapter id for a certified version', () => {
    const check = checkBoot(makeBootPayload({ adapterId: 'dsh-0.2.1-rc.2-r9' }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.reasons.join(' ')).toContain('uncertified host build')
  })

  it('fails closed on an unknown contract hash', () => {
    const check = checkBoot(makeBootPayload({ contractHash: 'sha256:unknown' }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.reasons.join(' ')).toContain('uncertified host build')
  })

  it('fails closed when the payload profile does not match its adapter', () => {
    const foreignProfile = `sha256:${'0'.repeat(64)}`
    const shipped = ADAPTER_IDENTITIES[0]!
    const check = checkBoot(makeBootPayload({
      hostVersion: shipped.hostVersion,
      adapterId: shipped.adapterId,
      contractHash: shipped.contractHash,
      catalogProfile: foreignProfile,
    }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.reasons.join(' ')).toContain('catalog profile mismatch')
  })

  it('accepts the exact allowlisted previous build as stale with its certified adapter', () => {
    for (const staleVersion of STALE_BOOT_VERSIONS) {
      const check = checkBoot(makeBootPayload({ pluginVersion: staleVersion }), ADAPTER_IDENTITIES)
      expect(check.kind, staleVersion).toBe('stale')
      if (check.kind !== 'stale') throw new Error('unreachable')
      expect(check.staleFrom).toBe(staleVersion)
      expect(check.adapter).toBe(ADAPTER_020)
      expect(check.reloadRequired).toBeUndefined()
      expect(check.reasons.join(' ')).toContain('stale boot payload')
      expect(check.reasons.join(' ')).toContain(staleVersion)
    }
  })

  it('freezes the stale allowlist to an exact previous-build list', () => {
    expect(Object.isFrozen(STALE_BOOT_VERSIONS)).toBe(true)
    expect([...STALE_BOOT_VERSIONS]).toEqual(['0.2.1', '0.2.2', '0.2.3', '0.2.4', '0.2.5'])
    expect(STALE_BOOT_VERSIONS).not.toContain(LIVERY_VERSION)
    expect(() => (STALE_BOOT_VERSIONS as string[]).push('0.2.2')).toThrow(TypeError)
  })

  it('fails closed for any non-current, non-allowlisted plugin version (exact equality only)', () => {
    for (const pluginVersion of ['9.9.9', '0.2.10', '0.2.0', '0.2.1-rc.2', '0.2.2-rc.1', ' 0.2.1', '0.2.2 ']) {
      const check = checkBoot(makeBootPayload({ pluginVersion }), ADAPTER_IDENTITIES)
      expect(check.kind, pluginVersion).toBe('mismatch')
      expect(check.reloadRequired, pluginVersion).toBe(true)
      expect(check.reasons.join(' '), pluginVersion).toContain('plugin version mismatch')
    }
  })

  it('rejects a stale payload whose catalog profile is not the certified one', () => {
    const check = checkBoot(
      makeBootPayload({ pluginVersion: '0.2.1', catalogProfile: `sha256:${'1'.repeat(64)}` }),
      ADAPTER_IDENTITIES,
    )
    expect(check.kind).toBe('mismatch')
    expect(check.reasons.join(' ')).toContain('catalog profile mismatch')
  })

  it('treats a stale payload the host gate rejected as absent', () => {
    const check = checkBoot(makeBootPayload({ pluginVersion: '0.2.1', accepted: false }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('absent')
    expect(check.adapter).toBe(ADAPTER_020)
    expect(check.reasons.join(' ')).toContain('gate')
  })

  it('checks entryId before the plugin version', () => {
    const check = checkBoot(makeBootPayload({ pluginVersion: '0.2.1', entryId: 'other' }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.reasons.join(' ')).toContain('entry mismatch')
    expect(check.reloadRequired).toBeUndefined()
  })

  it('fails closed on an entry id mismatch', () => {
    const check = checkBoot(makeBootPayload({ entryId: 'other' }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.reasons.join(' ')).toContain('entry mismatch')
  })

  it('fails closed on a malformed payload instead of crashing', () => {
    const check = checkBoot({ adapterId: 42, accepted: 'yes' }, ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.payload).toBeUndefined()
    expect(check.reasons.length).toBeGreaterThan(0)
    expect(checkBoot('nope', ADAPTER_IDENTITIES).kind).toBe('mismatch')
  })

  it('requires the catalog profile field (multi-version payload shape)', () => {
    const legacy = makeBootPayload() as unknown as Record<string, unknown>
    const withoutProfile: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(legacy)) if (key !== 'catalogProfile') withoutProfile[key] = value
    const check = checkBoot(withoutProfile, ADAPTER_IDENTITIES)
    expect(check.kind).toBe('mismatch')
    expect(check.reasons.join(' ')).toContain('catalogProfile')
  })
})

describe('bootIdentity', () => {
  const certifiedIdentity = {
    hostVersion: ADAPTER_020.hostVersion,
    adapterId: ADAPTER_020.adapterId,
    contractHash: ADAPTER_020.contractHash,
    catalogProfile: ADAPTER_020.catalogProfile,
  }

  it('derives the certified identity from the matched adapter', () => {
    expect(bootIdentity(checkBoot(makeBootPayload(), ADAPTER_IDENTITIES))).toEqual(certifiedIdentity)
  })

  it('uses the certified adapter profile for a stale boot payload', () => {
    const check = checkBoot(makeBootPayload({ pluginVersion: '0.2.1' }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('stale')
    expect(bootIdentity(check)).toEqual(certifiedIdentity)
  })

  it('derives the certified identity for a gate-rejected (absent) payload', () => {
    const check = checkBoot(makeBootPayload({ accepted: false }), ADAPTER_IDENTITIES)
    expect(check.kind).toBe('absent')
    expect(bootIdentity(check)).toEqual(certifiedIdentity)
  })

  it('is undefined without a certified adapter', () => {
    expect(bootIdentity(checkBoot(undefined, ADAPTER_IDENTITIES))).toBeUndefined()
    const mismatch = checkBoot(makeBootPayload({ pluginVersion: '9.9.9' }), ADAPTER_IDENTITIES)
    expect(mismatch.kind).toBe('mismatch')
    expect(mismatch.adapter).toBe(ADAPTER_020)
    expect(bootIdentity(mismatch)).toBeUndefined()
  })
})

describe('checkCatalog — certified identity + profile', () => {
  it('accepts a catalog for every certified adapter', () => {
    for (const adapter of ADAPTER_IDENTITIES) {
      const catalog = makeCatalog(undefined, adapterRecordOf(adapter).capabilities, adapter)
      const check = checkCatalog(catalog, { adapters: ADAPTER_IDENTITIES })
      expect(check.catalog, adapter.hostVersion).toBe(catalog)
      expect(check.adapter, adapter.hostVersion).toBe(adapter)
      expect(validateCatalog(catalog, { adapters: ADAPTER_IDENTITIES })).toBe(catalog)
    }
  })

  it('rejects a livery without presentation or audit summary', () => {
    const catalog = makeCatalog()
    const withoutPresentation = structuredClone(catalog)
    delete (withoutPresentation.liveries[0] as { presentation?: unknown }).presentation
    expect(checkCatalog(withoutPresentation, { adapters: ADAPTER_IDENTITIES }).catalog).toBeUndefined()
    const withoutSummary = structuredClone(catalog)
    delete (withoutSummary.liveries[0] as { auditSummary?: unknown }).auditSummary
    expect(checkCatalog(withoutSummary, { adapters: ADAPTER_IDENTITIES }).catalog).toBeUndefined()
  })

  it('accepts a catalog that repeats the handshake identity', () => {
    const catalog = makeCatalog()
    const expected = bootIdentity(checkBoot(makeBootPayload(), ADAPTER_IDENTITIES))
    expect(checkCatalog(catalog, { adapters: ADAPTER_IDENTITIES, expected }).catalog).toBe(catalog)
  })

  it('rejects a catalog for a different host identity than the handshake', () => {
    const shipped = ADAPTER_IDENTITIES[0]!
    const catalog = makeCatalog(undefined, adapterRecordOf(shipped).capabilities, shipped)
    // A handshake expected identity that differs only in profile must reject the
    // catalog instead of trusting the envelope.
    const expected = { ...bootIdentity(checkBoot(makeBootPayload({
      hostVersion: shipped.hostVersion,
      adapterId: shipped.adapterId,
      contractHash: shipped.contractHash,
      catalogProfile: shipped.catalogProfile,
    }), ADAPTER_IDENTITIES))!, catalogProfile: `sha256:${'2'.repeat(64)}` }
    const check = checkCatalog(catalog, { adapters: ADAPTER_IDENTITIES, expected })
    expect(check.catalog).toBeUndefined()
    expect(check.reasons.join(' ')).toContain('does not describe the host build')
  })

  it('rejects a catalog with an uncertified triple', () => {
    const catalog = makeCatalog()
    const check = checkCatalog({ ...catalog, contractHash: 'sha256:unknown' }, { adapters: ADAPTER_IDENTITIES })
    expect(check.catalog).toBeUndefined()
    expect(check.reasons.join(' ')).toContain('uncertified catalog identity')
  })

  it('rejects a catalog whose profile does not match its adapter', () => {
    const catalog = makeCatalog()
    const otherProfile = `sha256:${'3'.repeat(64)}`
    const check = checkCatalog(
      { ...catalog, catalogProfile: otherProfile, previewsBase: `${PREVIEW_ROUTE_PREFIX}${otherProfile}/` },
      { adapters: ADAPTER_IDENTITIES },
    )
    expect(check.catalog).toBeUndefined()
    expect(check.reasons.join(' ')).toContain('catalog profile mismatch')
  })

  it('rejects a catalog whose previewsBase is not the certified profile directory', () => {
    const catalog = makeCatalog()
    expect(checkCatalog({ ...catalog, previewsBase: `${PREVIEW_ROUTE_PREFIX}other/` }, { adapters: ADAPTER_IDENTITIES }).catalog)
      .toBeUndefined()
    expect(checkCatalog({ ...catalog, previewsBase: PREVIEW_ROUTE_PREFIX }, { adapters: ADAPTER_IDENTITIES }).catalog)
      .toBeUndefined()
  })

  it('accepts the exact previewsBase the host derives for the profile', () => {
    expect(expectedPreviewsBase(TEST_PROFILE)).toBe(`${PREVIEW_ROUTE_PREFIX}${TEST_PROFILE}/`)
    const catalog = makeCatalog()
    expect(catalog.previewsBase).toBe(expectedPreviewsBase(TEST_PROFILE))
    expect(checkCatalog(catalog, { adapters: ADAPTER_IDENTITIES }).catalog).toBe(catalog)
  })

  it('rejects malformed envelopes', () => {
    const catalog = makeCatalog() as unknown as Record<string, unknown>
    expect(checkCatalog(undefined, { adapters: ADAPTER_IDENTITIES }).catalog).toBeUndefined()
    expect(checkCatalog({ ...catalog, schemaVersion: 3 }, { adapters: ADAPTER_IDENTITIES }).catalog).toBeUndefined()
    expect(checkCatalog({ ...catalog, liveries: 'nope' }, { adapters: ADAPTER_IDENTITIES }).catalog).toBeUndefined()
    expect(checkCatalog({ ...catalog, capabilities: null }, { adapters: ADAPTER_IDENTITIES }).catalog).toBeUndefined()
    expect(checkCatalog({ ...catalog, previewsBase: 42 }, { adapters: ADAPTER_IDENTITIES }).catalog).toBeUndefined()
  })

  it('exposes diagnostic reasons for a rejected catalog', () => {
    const check = checkCatalog(undefined, { adapters: ADAPTER_IDENTITIES })
    expect(check.reasons).toEqual(['catalog envelope is malformed'])
    expect(check.adapter).toBeUndefined()
  })

  it('does not require a handshake identity when no boot payload exists', () => {
    const catalog = makeCatalog()
    expect(checkCatalog(catalog, { adapters: ADAPTER_IDENTITIES }).catalog).toBe(catalog)
    expect(checkCatalog(catalog, { adapters: ADAPTER_IDENTITIES, expected: undefined }).catalog).toBe(catalog)
  })

  it('uses the injected registry rather than a hardcoded version list', () => {
    const check = checkCatalog(makeCatalog(), { adapters: [], expected: undefined })
    expect(check.catalog).toBeUndefined()
    expect(check.reasons.join(' ')).toContain('uncertified catalog identity')
  })
})

describe('locale helpers', () => {
  it('normalizes unknown locales to en (host fallback)', () => {
    expect(isDshLocale('zh')).toBe(true)
    expect(isDshLocale('en')).toBe(true)
    expect(isDshLocale('zh-CN')).toBe(false)
    expect(normalizeLocale('zh')).toBe('zh')
    expect(normalizeLocale('fr')).toBe('en')
    expect(normalizeLocale(undefined)).toBe('en')
  })
})

describe('catalog deep validation (malformed livery rows)', () => {
  const expectation = { adapters: ADAPTER_IDENTITIES, expected: undefined }
  const base = (): Record<string, unknown> => structuredClone(makeCatalog()) as unknown as Record<string, unknown>

  it('accepts the valid fixture catalog', () => {
    expect(checkCatalog(base(), expectation).catalog).toBeDefined()
  })

  it('rejects catalogs whose livery rows are missing or typed wrong', () => {
    const corruptions: Array<(row: Record<string, unknown>) => void> = [
      row => { delete row.id },
      row => { row.id = 42 },
      row => { delete (row.meta as Record<string, unknown>).name },
      row => { (row.meta as Record<string, unknown>).order = 'ten' },
      row => { (row.meta as Record<string, unknown>).tags = 'calm' },
      row => { delete row.light },
      row => { (row.light as Record<string, unknown>).tokens = { '--dsw-alias-bg-base': 7 } },
      row => { (row.css as Record<string, unknown>).tokens = 12 },
      row => { delete row.cssHash },
      row => { row.requiredCapabilities = 'theme-css' },
      row => { (row.audit as Record<string, unknown>).contrastFailures = 'none' },
      row => { (row.audit as Record<string, unknown>).cssSafety = { pass: true } },
      row => { delete ((row.light as Record<string, unknown>).seeds as Record<string, unknown>).accent },
      row => { (((row.audit as Record<string, unknown>).contrast as Array<Record<string, unknown>>)[0]!).ratio = 'high' },
      row => { ((row.audit as Record<string, unknown>).degraded as Array<Record<string, unknown>>).push({ id: 'x', reason: 'y' }) },
    ]
    for (const corrupt of corruptions) {
      const raw = base()
      const liveries = raw.liveries as Array<Record<string, unknown>>
      corrupt(liveries[0]!)
      const check = checkCatalog(raw, expectation)
      expect(check.catalog, 'corruption should be rejected').toBeUndefined()
      expect(check.reasons.join(' ')).toContain('malformed livery entries')
    }
  })

  it('rejects malformed catalog capability maps without throwing', () => {
    for (const capabilities of [
      { 'theme-css': null },
      { 'theme-css': { id: 'theme-css', available: 'yes' } },
      { 'theme-css': { id: 'other', available: true } },
      { 'theme-css': 'available' },
    ]) {
      const raw = base()
      raw.capabilities = capabilities
      expect(() => checkCatalog(raw, expectation)).not.toThrow()
      expect(checkCatalog(raw, expectation).catalog).toBeUndefined()
    }
  })

  it('rejects completely non-array livery payloads without throwing', () => {
    for (const value of [undefined, null, {}, 'rows', 3]) {
      const raw = base()
      raw.liveries = value
      expect(() => checkCatalog(raw, expectation)).not.toThrow()
      expect(checkCatalog(raw, expectation).catalog).toBeUndefined()
    }
  })
})
