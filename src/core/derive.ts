/**
 * DSH Livery — data-driven light/dark token derivation (COMPILE-TIME ONLY).
 *
 * `deriveLivery` turns a manifest's four seed colours per mode into a concrete
 * token overlay for one exact host stock snapshot:
 *
 * 1. Neutral ramp: remap every neutral static step in OKLab from the `surface` /
 *    `text` seed pair, preserving the host's relative lightness structure.
 * 2. Accent ramp: map `deepseek-*` statics (link / primary action / business
 *    state) from `accent`, and `blue-*` statics (selection / secondary emphasis)
 *    from `secondary`. The 500 step anchors the seed itself.
 * 3. Semantic statics (`amber` / `green` / `red`) keep their host hues; only
 *    foreground aliases are contrast-adjusted.
 * 4. Resolve alias / specific tokens through their stock `var()` chain, evaluate
 *    `color-mix()` against the new ramp and re-stop the think-selection gradients.
 * 5. Derive the dark variant independently from its own seeds; it is not an
 *    inversion of the light variant.
 * 6. Run a bounded WCAG repair pass (`auditContrast` + `adjustForContrast`) on
 *    foreground tokens that miss implementation-plan.md §18.2. Explicit
 *    manifest overrides win and are exempt from repair.
 * 7. Merge in this order (docs/design/style-system.md §2): derived colours →
 *    `metrics.tokens` (mode-independent) → `surfaceStyle.<mode>` →
 *    `variants.<mode>.tokens` (explicit wins). `CompiledVariant.tokens` remains
 *    the single emitted map.
 * 8. Emission policy (implementation-plan.md §8.2 A-tier): serialize only
 *    tokens consumed by shipped host packages (every consumed `--dsw-alias-*` /
 *    `--dsw-specific-*` token plus static steps read directly by components)
 *    and the style/metric tokens selected by the manifest (shape / elevation /
 *    material / border and allowed font-ladder overrides). The full palette is
 *    still audited and returned through `contrast`; unconsumed tokens inherit
 *    stock and are reported.
 *
 * Every entry point takes the host `StockSnapshot` explicitly (§2 of
 * docs/design/multi-version.md): a catalog compiled for one host version can
 * never derive against another. This module imports the frozen snapshot types
 * only and must never be reachable from the Client/Host runtime bundles.
 *
 * Output is deterministic: fixed ordering and rounding, no I/O, no clocks.
 */

import type { CompiledVariant, ContrastEntry, LiveryManifest, Mode, Seeds, TokenMap } from './types.js'
import type { Rgb } from './color.js'
import {
  contrastRatio,
  evaluateColorMix,
  formatCssColor,
  formatHex,
  mixOklab,
  parseColor,
  parseColorWithAlpha,
  rgbToOklab,
  substituteVars,
} from './color.js'
import type { StockSnapshot, StockTokenDeclaration } from '../generated/stock.js'
import { CONTRAST_CHECKS, adjustForContrast, auditContrast, resolveCheckColors } from './contrast.js'
import { metricsOf, surfaceStyleOf } from './registry.js'
import { chromeTokens } from './chrome.js'

/** Declaration record of one host stock snapshot (mode-independent metadata). */
export type StockDeclarations = Readonly<Record<string, StockTokenDeclaration>>

/** Brand / on-accent roles always owned by the livery (even when unconsumed). */
const ROLE_TOKEN_NAMES: readonly string[] = [
  '--dsw-alias-brand-primary',
  '--dsw-alias-brand-primary-new-colorprimary-new-color',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-button-primary-hover',
  // Host question cards paint their recommended badge text with this token.
  // Force-emit it so the contrast-repaired value cannot be replaced by a later
  // host alias resolution; the badge pair audit remains the authority.
  '--dsw-alias-button-info-fill',
] as const

/**
 * Tokens left at their stock value by design: public host material contracts,
 * host rebinding points, onboarding brand art and the semantic diff palette
 * (not re-themed).
 */
/**
 * Host-read surface tokens Livery owns explicitly even though the frozen
 * contract may not declare them or may treat the public menu material as
 * inherited. The derive step and the compiler's emission/safety gate share this
 * list so a token cannot be emitted but rejected (or vice versa).
 */
export const FORCED_HOST_READ_TOKENS: readonly string[] = Object.freeze([
  '--dsw-menu-surface-fill',
  '--dsw-alias-fill-l1',
  '--dsw-alias-fill-l2',
])

export const DELIBERATELY_INHERITED_TOKENS: readonly string[] = [
  '--dsw-focus-ring-color',
  '--dsw-elevation-stroke-color',
  '--dsw-gradient-onboarding-violet-stops',
  '--dsw-gradient-onboarding-blue-stops',
  '--dsw-gradient-onboarding-cyan-stops',
  '--dsw-alias-onboarding-accent',
  '--dsw-alias-file-diff-added-bg',
  '--dsw-alias-file-diff-added-gutter',
  '--dsw-alias-file-diff-added-marker',
  '--dsw-alias-file-diff-deleted-bg',
  '--dsw-alias-file-diff-deleted-gutter',
  '--dsw-alias-file-diff-deleted-marker',
  // Host think-selection fades are not consumed by any shipped package in the
  // frozen snapshots (referencedBy empty), so they stay at the host values.
  '--dsw-linear-gradient-think',
  '--dsw-linear-think-select',
  // 0.2.2 added semantic host palette steps and an alpha hover accent. These are
  // semantic/alpha values owned by the host; inheriting stock is correct for
  // every palette, so do not repaint them.
  '--dsw-alias-interactive-bg-hover-accent',
  '--dsw-static-amber-500',
  '--dsw-static-green-500',
  '--dsw-static-red-400',
  '--dsw-static-violet-400',
  // 0.2.2-rc.2 file-upload progress track: pure alpha black, hue-free.
  '--dsw-specific-file-upload-track',
  // 0.3.0 host primitives: neutral toolbar/group-header overlays and semantic
  // JSON-tree syntax colours are host-owned, hue-stable surfaces. Inheriting the
  // stock values keeps the host's semantic palette and its alpha compositing;
  // repainting them from a livery seed would break those meanings.
  '--dsw-alias-button-tool-bar-fill',
  '--dsw-alias-button-tool-bar-hover',
  '--dsw-alias-menu-group-header-fill',
  '--dsw-alias-json-tree-hover',
  '--dsw-alias-json-tree-icon',
  '--dsw-alias-json-tree-keyword',
  '--dsw-alias-json-tree-number',
  '--dsw-alias-json-tree-property',
  '--dsw-alias-json-tree-punctuation',
  '--dsw-alias-json-tree-string',
  '--dsw-static-amber-400',
  '--dsw-static-red-600',
] as const

/** Stock declaration record for one snapshot (shared helper). */
export function declarationsOf(stock: StockSnapshot): StockDeclarations {
  return stock.tokens
}

/**
 * A-tier required tokens for one snapshot (§8.2): every alias/specific token a
 * shipped DSH package actually consumes in that host's frozen contract.
 */
export function requiredColorTokenNames(stock: StockSnapshot): readonly string[] {
  return Object.entries(stock.tokens)
    .filter(
      ([name, declaration]) =>
        /^--dsw-(alias|specific)-[a-z0-9-]+$/.test(name) && declaration.referencedBy.length > 0,
    )
    .map(([name]) => name)
    .sort()
}

/**
 * Raw palette steps consumed directly by a shipped package other than the theme
 * package for one snapshot. The theme package references every static step while
 * defining the alias layer, so those references are already covered by the
 * emitted aliases; these steps are read by components straight from CSS.
 */
export function directConsumedStaticTokenNames(stock: StockSnapshot): readonly string[] {
  return Object.entries(stock.tokens)
    .filter(
      ([name, declaration]) =>
        name.startsWith('--dsw-static-') &&
        declaration.referencedBy.some((pkg) => pkg !== 'dsh-client-ui-theme'),
    )
    .map(([name]) => name)
    .sort()
}

/**
 * The deterministic emitted-token set for one snapshot (A-tier emission policy,
 * §8.2): every alias/specific token a shipped package consumes plus the static
 * steps read directly by components; brand roles and material tokens are always
 * owned by the livery. Everything else inherits stock and is reported by the
 * compiler as a non-blocking diagnostic. No host version string is involved.
 */
export function emittedTokenNames(stock: StockSnapshot): ReadonlySet<string> {
  return new Set([
    ...requiredColorTokenNames(stock),
    ...directConsumedStaticTokenNames(stock),
    ...ROLE_TOKEN_NAMES,
  ])
}

// ---------------------------------------------------------------------------
// Derivation helpers
// ---------------------------------------------------------------------------

type MutableTokens = Record<string, string>

type StaticFamily = 'neutral' | 'accent' | 'secondary' | 'semantic'

function staticFamilyOf(name: string): StaticFamily {
  if (name.startsWith('--dsw-static-neutral-bluish-') || name.startsWith('--dsw-static-neutral-')) {
    return 'neutral'
  }
  if (name.startsWith('--dsw-static-deepseek-')) return 'accent'
  if (name.startsWith('--dsw-static-blue-')) return 'secondary'
  return 'semantic'
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

interface RampMapping {
  readonly name: string
  readonly map: (rgb: Rgb) => Rgb
}

type RawOf = (name: string) => string

function buildNeutralMapping(mode: Mode, seeds: Seeds, rawOf: RawOf): RampMapping {
  const luminanceOf = (name: string): number => rgbToOklab(parseColor(rawOf(name))).l
  const surface = parseColor(seeds.surface)
  const text = parseColor(seeds.text)
  const darkPole =
    mode === 'light'
      ? luminanceOf('--dsw-static-neutral-bluish-1000')
      : luminanceOf('--dsw-static-neutral-bluish-950')
  const lightPole =
    mode === 'light'
      ? luminanceOf('--dsw-static-neutral-bluish-00')
      : luminanceOf('--dsw-static-neutral-bluish-50')
  const darkTarget = mode === 'light' ? text : surface
  const lightTarget = mode === 'light' ? surface : text
  const span = Math.max(1e-6, lightPole - darkPole)
  return {
    name: 'neutral',
    map: (rgb: Rgb): Rgb => {
      const position = clamp01((rgbToOklab(rgb).l - darkPole) / span)
      return mixOklab(darkTarget, lightTarget, position)
    },
  }
}

function buildSeedMapping(
  name: string,
  mode: Mode,
  seed: Rgb,
  surface: Rgb,
  text: Rgb,
  declarations: StockDeclarations,
  rawOf: RawOf,
): RampMapping {
  const familyNames = Object.keys(declarations).filter((tokenName) =>
    tokenName.startsWith(`--dsw-static-${name}-`),
  )
  let lightPole = Number.NEGATIVE_INFINITY
  let darkPole = Number.POSITIVE_INFINITY
  for (const familyName of familyNames) {
    const lightness = rgbToOklab(parseColor(rawOf(familyName))).l
    if (lightness > lightPole) lightPole = lightness
    if (lightness < darkPole) darkPole = lightness
  }
  const midLightness = rgbToOklab(parseColor(rawOf(`--dsw-static-${name}-500`))).l
  const lightTarget = mode === 'light' ? mixOklab(seed, surface, 0.88) : mixOklab(seed, text, 0.55)
  const darkTarget = mode === 'light' ? mixOklab(seed, text, 0.72) : mixOklab(seed, surface, 0.72)
  const lightSpan = Math.max(1e-6, lightPole - midLightness)
  const darkSpan = Math.max(1e-6, midLightness - darkPole)
  return {
    name,
    map: (rgb: Rgb): Rgb => {
      const lightness = rgbToOklab(rgb).l
      if (lightness >= midLightness) {
        const position = clamp01((lightness - midLightness) / lightSpan)
        return mixOklab(seed, lightTarget, position)
      }
      const position = clamp01((midLightness - lightness) / darkSpan)
      return mixOklab(seed, darkTarget, position)
    },
  }
}

function canonicalColor(value: string): string | null {
  try {
    const parsed = parseColorWithAlpha(value)
    return formatCssColor(parsed.rgb, parsed.alpha)
  } catch {
    return null
  }
}

function rgbaEqual(a: { rgb: Rgb; alpha: number }, b: { rgb: Rgb; alpha: number }): boolean {
  const round = (value: number): number => Math.round(value * 1000) / 1000
  return (
    round(a.rgb.r) === round(b.rgb.r) &&
    round(a.rgb.g) === round(b.rgb.g) &&
    round(a.rgb.b) === round(b.rgb.b) &&
    round(a.alpha) === round(b.alpha)
  )
}

function rawStockValue(declaration: StockTokenDeclaration, mode: Mode): string {
  return mode === 'light' ? declaration.light : declaration.dark
}

function sameAsStock(name: string, value: string, declarations: StockDeclarations, mode: Mode): boolean {
  const declaration = declarations[name]
  if (declaration === undefined) return false
  const raw = rawStockValue(declaration, mode)
  if (value === raw) return true
  try {
    return rgbaEqual(parseColorWithAlpha(value), parseColorWithAlpha(raw))
  } catch {
    return false
  }
}

function sortedTokens(source: MutableTokens): TokenMap {
  const result: Record<string, string> = {}
  for (const name of Object.keys(source).sort()) {
    const value = source[name]
    if (value !== undefined) result[name] = value
  }
  return result
}

/**
 * Mode-independent metric font-token overrides for one manifest.
 *
 * The manifest picks one metrics profile per locale. Both profiles merge in
 * deterministic locale order (`zh-CN`, then `en-US`, so `en-US` wins on a
 * collision). Only consumed host font tokens are allowed, so the user's
 * content/code font-size setting stays authoritative.
 */
function metricTokenOverrides(manifest: LiveryManifest): TokenMap {
  const merged: Record<string, string> = {}
  for (const locale of ['zh-CN', 'en-US'] as const) {
    const metrics = metricsOf(manifest.typography.metrics[locale])
    for (const [name, value] of Object.entries(metrics.tokens)) merged[name] = value
  }
  return merged
}

// ---------------------------------------------------------------------------
// Per-mode derivation
// ---------------------------------------------------------------------------

function deriveVariant(
  manifest: LiveryManifest,
  mode: Mode,
  stock: StockSnapshot,
  lightEmitted?: TokenMap,
): CompiledVariant {
  const seeds = manifest.variants[mode].seeds
  const overrides: TokenMap = manifest.variants[mode].tokens ?? {}
  const overridden = new Set<string>(Object.keys(overrides))
  const declarations = stock.tokens
  const surface = parseColor(seeds.surface)
  const text = parseColor(seeds.text)
  const accent = parseColor(seeds.accent)
  const secondary = parseColor(seeds.secondary)

  const rawOf: RawOf = (name: string): string => {
    const declaration = declarations[name]
    if (declaration === undefined) return ''
    return rawStockValue(declaration, mode)
  }

  const full: MutableTokens = {}
  const neutralMapping = buildNeutralMapping(mode, seeds, rawOf)
  const accentMapping = buildSeedMapping('deepseek', mode, accent, surface, text, declarations, rawOf)
  const secondaryMapping = buildSeedMapping('blue', mode, secondary, surface, text, declarations, rawOf)
  const mappings: Readonly<Record<StaticFamily, RampMapping | null>> = {
    neutral: neutralMapping,
    accent: accentMapping,
    secondary: secondaryMapping,
    semantic: null,
  }

  // 1. Static palette steps.
  for (const [name, declaration] of Object.entries(declarations)) {
    if (declaration.category !== 'static') continue
    const raw = rawStockValue(declaration, mode)
    if (raw.length === 0) continue
    const parsed = parseColorWithAlpha(raw)
    const mapping = mappings[staticFamilyOf(name)]
    const mapped = mapping === null ? parsed.rgb : mapping.map(parsed.rgb)
    full[name] = formatCssColor(mapped, parsed.alpha)
  }

  // 2. Brand / on-accent roles computed from the seeds before alias resolution.
  const neutralLightPole = full['--dsw-static-neutral-bluish-00'] as string
  const neutralDarkPole = full['--dsw-static-neutral-bluish-1000'] as string
  const basePole =
    mode === 'light'
      ? (full['--dsw-static-neutral-bluish-00'] as string)
      : (full['--dsw-static-neutral-bluish-950'] as string)
  const onAccentCandidates = mode === 'light' ? [neutralLightPole, '#ffffff'] : [neutralDarkPole, '#0b0b0c']
  let brandFill = formatHex(accent)
  let onAccent = onAccentCandidates[0] as string
  for (const candidate of onAccentCandidates) {
    const candidateRatio = contrastRatio(parseColor(candidate), parseColor(brandFill))
    if (candidateRatio > contrastRatio(parseColor(onAccent), parseColor(brandFill))) onAccent = candidate
  }
  for (let pass = 0; pass < 4; pass += 1) {
    const onAccentRatio = contrastRatio(parseColor(brandFill), parseColor(onAccent))
    const baseRatio = contrastRatio(parseColor(brandFill), parseColor(basePole))
    if (onAccentRatio >= 4.55 && baseRatio >= 3.05) break
    if (onAccentRatio < 4.55) brandFill = adjustForContrast(brandFill, onAccent, 4.5)
    else brandFill = adjustForContrast(brandFill, basePole, 3)
  }
  const secondaryLabel = formatHex(mixOklab(text, surface, 0.3))
  const tertiaryLabel = formatHex(mixOklab(text, surface, 0.46))
  const roleOverrides: MutableTokens = {
    '--dsw-alias-brand-primary': brandFill,
    '--dsw-alias-brand-primary-new-colorprimary-new-color': brandFill,
    '--dsw-alias-label-primary-foreground': onAccent,
    '--dsw-alias-label-secondary': secondaryLabel,
    '--dsw-alias-label-tertiary': tertiaryLabel,
  }
  const hover = formatHex(mixOklab(parseColor(brandFill), text, 0.14))
  roleOverrides['--dsw-alias-button-primary-hover'] =
    contrastRatio(parseColor(hover), parseColor(onAccent)) >= 4.55
      ? hover
      : adjustForContrast(hover, onAccent, 4.5)
  const pinned = new Set<string>([...Object.keys(overrides), ...Object.keys(roleOverrides)])
  for (const [name, value] of Object.entries(roleOverrides)) full[name] = value

  // 3. Manifest overrides win over derived values (and are exempt from repair).
  for (const [name, value] of Object.entries(overrides)) full[name] = value

  // 4. Alias / specific tokens resolved through their stock var()/color-mix chain.
  const resolvedCache = new Map<string, string | null>()
  const visiting = new Set<string>()
  const resolveRef = (name: string): string | null => {
    const direct = full[name]
    if (direct !== undefined) return direct
    const declaration = declarations[name]
    if (declaration === undefined) return null
    return resolveToken(name)
  }
  const resolveExpression = (raw: string): string | null => {
    const substituted = substituteVars(raw.trim(), resolveRef)
    if (substituted === null) return null
    const value = substituted.trim()
    const literal = canonicalColor(value)
    if (literal !== null) return literal
    if (value.startsWith('color-mix(')) return evaluateColorMix(value)
    return null
  }
  function resolveToken(name: string): string | null {
    if (resolvedCache.has(name)) return resolvedCache.get(name) ?? null
    if (visiting.has(name)) return null
    const declaration = declarations[name]
    if (declaration === undefined) return null
    visiting.add(name)
    const value = resolveExpression(rawStockValue(declaration, mode))
    visiting.delete(name)
    resolvedCache.set(name, value)
    return value
  }
  for (const [name, declaration] of Object.entries(declarations)) {
    if (declaration.category !== 'alias' && declaration.category !== 'specific') continue
    if (pinned.has(name)) continue
    const value = resolveToken(name)
    if (value !== null) full[name] = value
  }
  // 5. Style system v2 merge order: metrics.tokens -> surfaceStyle[mode] ->
  //    explicit manifest overrides (explicit wins). CompiledVariant.tokens stays
  //    the single emitted map; the renderer body is unchanged.
  const metricTokens = metricTokenOverrides(manifest)
  const surfaceStyle = manifest.layout.surfaceStyle
  const styleTokens = surfaceStyleOf(surfaceStyle)[mode]
  const chrome = chromeTokens(manifest.layout.chrome ?? 'plain', mode, seeds)
  for (const [name, value] of Object.entries(metricTokens)) full[name] = value
  for (const [name, value] of Object.entries(styleTokens)) full[name] = value
  for (const [name, value] of Object.entries(manifest.layout.surfaceTokens?.[mode] ?? {})) full[name] = value
  for (const [name, value] of Object.entries(chrome)) full[name] = value
  // Re-apply explicit overrides last so they always win over style/metric tokens.
  for (const [name, value] of Object.entries(overrides)) full[name] = value

  // 5b. Host plugin surfaces use the same layer ladder as the style page, but
  // the stock light theme resolves layers 1/2/3 to one white step. Give every
  // livery a small, hue-preserving elevation ramp so plugin cards, tables and
  // overlays remain visibly layered on top of the page base instead of
  // dissolving into it. Explicit manifest overrides still win.
  const white = parseColor('#ffffff')
  const lift = (value: string | undefined, amount: number): string | undefined =>
    value === undefined ? undefined : formatHex(mixOklab(parseColor(value), white, amount))
  const layer1Source = full['--dsw-alias-bg-layer-1'] ?? full['--dsw-alias-bg-base'] ?? seeds.surface
  const layer1 = overridden.has('--dsw-alias-bg-layer-1') ? layer1Source : lift(layer1Source, mode === 'light' ? 0.06 : 0.10)
  if (layer1 !== undefined) full['--dsw-alias-bg-layer-1'] = layer1
  const layer2 = overridden.has('--dsw-alias-bg-layer-2') ? full['--dsw-alias-bg-layer-2'] : lift(layer1, mode === 'light' ? 0.06 : 0.09)
  if (layer2 !== undefined) full['--dsw-alias-bg-layer-2'] = layer2
  const layer3 = overridden.has('--dsw-alias-bg-layer-3') ? full['--dsw-alias-bg-layer-3'] : lift(layer2, mode === 'light' ? 0.055 : 0.08)
  if (layer3 !== undefined) full['--dsw-alias-bg-layer-3'] = layer3

  // Floating menus must never show page text through them. Host stock uses a
  // translucent menu surface plus a backdrop blur; nested popovers/detail cards
  // do not reliably receive that blur, so every Livery style owns the real
  // MenuSurface token as an opaque layer-1 surface. `--dsw-specific-menu` stays
  // synchronized for the older Livery consumers that read the alias.
  const menuSurface = layer1 ?? layer2
  if (menuSurface !== undefined) {
    if (!overridden.has('--dsw-menu-surface-fill')) full['--dsw-menu-surface-fill'] = menuSurface
    if (!overridden.has('--dsw-specific-menu')) full['--dsw-specific-menu'] = menuSurface
  }
  // Host components also read fill-l1/l2 directly (for example the jobs live
  // row) even though the frozen contract lists them as undeclaredButRead. Give
  // them the same opaque layer ladder so those surfaces cannot be transparent.
  if (layer1 !== undefined && !overridden.has('--dsw-alias-fill-l1')) full['--dsw-alias-fill-l1'] = layer1
  if (layer2 !== undefined && !overridden.has('--dsw-alias-fill-l2')) full['--dsw-alias-fill-l2'] = layer2

  // 6. Bounded WCAG repair pass over the foreground tokens of the audit matrix.
  let contrast: readonly ContrastEntry[] = []
  for (let pass = 0; pass < 6; pass += 1) {
    const variant: CompiledVariant = { seeds, tokens: sortedTokens({ ...full }), contrast: [] }
    contrast = auditContrast(variant, mode, stock)
    let changed = false
    for (const spec of CONTRAST_CHECKS) {
      if (!spec.adjustable) continue
      if (overridden.has(spec.foregroundToken)) continue
      const resolved = resolveCheckColors(full, spec, mode, stock)
      if (resolved === null) continue
      const ratio = contrastRatio(resolved.foreground, resolved.background)
      if (ratio >= spec.min) continue
      const current = formatHex(resolved.foreground)
      const repaired = adjustForContrast(current, formatHex(resolved.background), spec.min)
      if (repaired !== current) {
        full[spec.foregroundToken] = repaired
        changed = true
      }
    }
    if (!changed) break
  }
  const finalVariant: CompiledVariant = { seeds, tokens: sortedTokens({ ...full }), contrast: [] }
  contrast = auditContrast(finalVariant, mode, stock)

  // 7. Emission policy (§8.2): consumed tokens only; everything else inherits
  //    stock and is reported by the compiler as a non-blocking diagnostic.
  const emittedNames = emittedTokenNames(stock)
  const forced = new Set<string>([
    ...overridden,
    ...Object.keys(roleOverrides),
    // Host-read surfaces Livery now owns explicitly; their stock declarations
    // may be absent (undeclaredButRead), so force emission instead of relying
    // on the consumed-token set.
    ...FORCED_HOST_READ_TOKENS,
  ])
  // Style/metric tokens are emitted when they differ from stock (surface `solid`
  // and legacy metric profiles keep empty maps, so they add no bytes).
  const extraAllowed = new Set<string>([...Object.keys(metricTokens), ...Object.keys(styleTokens), ...Object.keys(manifest.layout.surfaceTokens?.[mode] ?? {}), ...Object.keys(chrome)])
  const emitted: MutableTokens = {}
  for (const name of Object.keys(full)) {
    const value = full[name]
    if (value === undefined) continue
    if (DELIBERATELY_INHERITED_TOKENS.includes(name)) continue
    const isForced = forced.has(name)
    if (!isForced && !extraAllowed.has(name) && !emittedNames.has(name)) continue
    if (!isForced && sameAsStock(name, value, declarations, mode)) continue
    // Compact dark block: a non-forced token with no host dark-scoped
    // declaration and the same emitted light value is already covered by the
    // body-scoped light declaration in both modes.
    if (
      mode === 'dark' &&
      !isForced &&
      lightEmitted !== undefined &&
      declarations[name]?.darkSelector === null &&
      lightEmitted[name] === value
    ) {
      continue
    }
    emitted[name] = value
  }

  return { seeds, tokens: sortedTokens(emitted), contrast }
}

/**
 * Derive the complete light/dark token sets for one manifest against one exact
 * host stock snapshot. The snapshot is required: a catalog compiled for one host
 * version must never derive against another version's token values.
 *
 * Deterministic and side-effect free; compile-time only (never reachable from
 * the runtime bundles).
 */
export function deriveLivery(
  manifest: LiveryManifest,
  stock: StockSnapshot,
): { readonly light: CompiledVariant; readonly dark: CompiledVariant } {
  const light = deriveVariant(manifest, 'light', stock)
  return {
    light,
    dark: deriveVariant(manifest, 'dark', stock, light.tokens),
  }
}

/** True when a token may be emitted (alias / specific / static / approved). */
export function isTokenWhitelisted(name: string): boolean {
  return name.startsWith('--dsw-alias-') || name.startsWith('--dsw-specific-') || name.startsWith('--dsw-static-')
}
