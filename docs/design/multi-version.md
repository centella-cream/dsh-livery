# Multi-version policy

**Status (0.2.6):** current policy for the released DSH Livery `0.2.6`
artifact. The previous baselines are `dsh-livery@0.2.3` and `0.2.1`. This page replaces the earlier compatibility-range/compat-mode proposal, which
was removed and is archived under
[`docs/archive/`](https://github.com/centella-cream/dsh-livery/tree/main/docs/archive).

## 1. Exact certified builds + same-minor forward compatibility

The plugin ships one exact adapter per formally certified DSH build; the current
matrix declares **ten** host adapters (`0.2.1-rc.2` through `0.3.0-rc.2`). The
exact builds and their acceptance evidence are in
`contracts/dsh/support-matrix.json`. `0.2.6` adds `0.3.0-rc.2` and drops none, so
every previously declared host stays exact-certified. `engines.dsh` is the
reviewed installability range:

```text
>=0.2.1-rc.2 <0.4.0
```

Runtime resolution checks exact adapters first. For an unknown newer build in a
certified `major.minor` line, it reuses that line's newest certified adapter and
records `gate.compatibility-fallback` (for example a future `0.3.0-rc.3` uses the
`0.3.0-rc.2` adapter). Older uncertified builds, unknown lines and unreadable
versions fail closed. Exact certification is still proven by a frozen contract
snapshot and real host acceptance, not inferred from a version string alone.

## 2. Stable vs next-channel preview

| DSH version | Source | Claim |
|---|---|---|
| `0.2.1-rc.2` | npm `latest` + official GitHub release | Stable certified (Web) |
| `0.2.1-rc.3` | GitHub-tagged Desktop app | Stable certified (Desktop/macOS renderer) |
| `0.2.1-rc.4` | npm `next` package + GitHub prerelease tag | Next-channel preview (Web) |
| `0.2.1-rc.5` | npm `latest` | Preview (Web + Desktop) |
| `0.2.2-rc.1` | npm `latest` | Preview (Web + Desktop) |
| `0.2.2-rc.2` | npm `next` / prerelease | Preview (Web + Desktop) |
| `0.2.2-rc.3` | npm `next` / prerelease | Preview (Web + Desktop) |
| `0.2.2-rc.5` | npm `latest` | Preview (Web + Desktop) |
| `0.3.0-rc.1` | npm `next` / GitHub prerelease | Preview (Web + Desktop) |
| `0.3.0-rc.2` | npm `latest` / GitHub prerelease | Preview (Web + Desktop) |

This is the full ten-host matrix declared in `contracts/dsh/support-matrix.json`;
`docs/verification.md` records which scopes are accepted for which Livery
artifact. The distribution channel above is certification metadata for the exact
build, not a promise that a prerelease version is the current channel head.

Matrix entries also carry the exact certification fields:

- `claimTier` — `stable` or `preview`.
- `distributionChannel` — `latest`, `next` or `desktop-app`.
- `certifiedBrowserVersions` — full versions (for example `156.0.8078.48`),
  not an ambiguous minimum.
- `certifiedRuntimeVersions` — exact Node versions; Electron/Chromium details stay
  in the Desktop report and notes.
- `upstream` — `githubTag` (nullable) and `npmVersion`.

A `stable` claim is invalid without an upstream GitHub tag and must not use the
`next` channel. A tagless npm `next` build is `preview`. The adapter's
`verifiedBrowsers` is generated from these exact versions; acceptance fails if
the observed Chrome version is not in `certifiedBrowserVersions`.

Stable support requires a **non-prerelease** official GitHub release and the matching
signed npm package. A version that exists only on npm's `next` channel cannot be
called stable; it may be withdrawn or changed before promotion. Preview support
is still real acceptance work: it must bind the exact signed npm tarball, extract
its contract, and pass real host acceptance. If upstream later tags or withdraws
the build, re-certify or remove the preview entry and say so in the release notes.

**Update boundary (0.2.2).** Host/preview acceptance is not a hot-update
claim. The 0.2.2 client accepts a boot payload from exactly one previous build
(`STALE_BOOT_VERSIONS = ['0.2.1']`), requires strict catalog-profile equality and
never adopts the stale boot CSS; extending that allowlist is a reviewed release
change tied to an accepted transition, not a compatibility range. DSH client HMR
is a Web-profile mechanism: the `0.2.1 → 0.2.2` in-process update claim is Web
only, and Desktop requires a renderer reload/app restart. `0.2.1` itself has no
stale path and fails closed on any plugin-version difference.

## 3. Adding a new DSH release

Do not remove or narrow an existing version while adding the newest one. The
minimum sequence is:

1. **Confirm provenance.** Check the official GitHub tags/releases and npm
   `dist-tags`. Record whether the release is stable (GitHub-tagged) or
   next-channel preview. Do not infer official status from a version string
   alone.
2. **Freeze the contract.** Extract the host tree and run
   `pnpm contract:snapshot -- --dsh-install <tree> --version <version>`; for a
   Desktop app use `scripts/prepare-desktop-contract.mjs` first. Review the
   contract diff before accepting it.
3. **Add the adapter and matrix entry.** Generate `contracts/dsh/<version>/`,
   add the exact matrix entry with its in-scope profiles, update
   `engines.dsh` and `dsh.compatibility.dshReleases`, then run
   `pnpm adapter:generate`, `pnpm contract:regenerate` and
   `pnpm liveries:compile`.
4. **Prove catalog identity.** Check whether the new adapter shares a catalog
   profile with existing adapters. A new render-affecting token contract needs
   its own profile, previews and tests; a matching contract should stay in the
   shared profile.
5. **Run all declared scopes.** The release gate must re-run every previously
   declared scope plus the new one on the same exact candidate tarball (the
   current matrix is 17 scopes: 9 Web + 8 Desktop across ten host adapters).
   Preserve the old evidence rather than replacing it with an unbound report;
   changing the adapter/matrix/package bytes invalidates every earlier acceptance
   run.
6. **Update release surfaces.** README/README.zh.md, CHANGELOG, docs index,
   support table, workflow filenames/evidence lists, release scripts and evidence
   paths. Package `files` must include every shipped contract directory and no
   removed/unsupported one.
7. **Gate and tag.** Run `pnpm release:check`, all `verify:evidence` entries,
   `prepublish-check` and the real acceptance matrix. Only then tag and publish;
   pushing and publishing require explicit human approval.

## 4. Generated registry and catalog profiles

`contracts/dsh/<version>/contract.json` is the frozen source of truth for each
shipped adapter's contract class hashes and capability facts; the current
registry contains **ten** adapters. `src/generated/contract.ts` is regenerated
from the formal matrix and snapshots; tests assert that it is byte-reproducible.

Adapters that share the same render-affecting token contract share a
`catalogProfile`. A profile is compiled once; every adapter in the group renders
identical CSS bytes and serves the same preview set. Do not force a new profile
for a version-only metadata change, and do not merge adapters with different
token contracts.

## 5. Forward compatibility, declared precisely

“Forward compatibility” here means two things: preserving every version already
declared in the matrix while adding a new one, and allowing an unknown newer
build inside a certified `major.minor` line to reuse that line's newest certified
adapter (`gate.compatibility-fallback`). Exact certified builds remain the
evidence authority and always take precedence. Older uncertified builds and
unknown lines fail closed. The single reviewed in-process transition is the Web
stale-boot allowlist described in §2 — an exact previous-build entry, not a
range or a fallback.

A new **major/minor** line (for example `0.4.x`) or a contract/API change still
requires a new adapter, snapshot and evidence. A small upgrade inside a certified
line does not. If a
new release is only on npm `next`, ship it as preview compatibility with the
channel caveat; promote it to stable only after the upstream GitHub tag and a
fresh acceptance run.
