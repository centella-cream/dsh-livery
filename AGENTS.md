# AGENTS.md — DSH Livery engineering rules

This file is binding for every agent working in this repository. It records the
rules and pitfalls that produced the current release process. When a rule and a
ticket disagree, ask the Lead before weakening it.

## 1. Sources of truth

- Support policy: `contracts/dsh/support-matrix.json`
- Exact accepted artifact: `contracts/dsh/evidence/*.json` + committed reports
- Current docs index: `docs/README.md`
- Historical material: `docs/archive/` only (never cite as current)
- Generated adapter registry: `src/generated/contract.ts` (never hand-edit)
- Release mechanics: `.github/workflows/release.yml`, `scripts/release-check.mjs`,
  `scripts/release-evidence.mjs`, `scripts/prepublish-check.mjs`
- Release order lessons and freeze checklist: `docs/design/release-process.md`

## 2. DSH version compatibility

### API compatibility + exact evidence (0.1.8 model)

- `engines.dsh` is the reviewed 0.2/0.3 compatibility **installability** range
  (`>=0.2.1-rc.2 <0.4.0`). It does not grant runtime compatibility on its own.
- Runtime prefers an **exact** adapter in `src/generated/contract.ts`. For an
  unknown readable version it may reuse the newest certified adapter in the same
  `major.minor` line only when the observed version is at or above that adapter's
  version (e.g. `0.3.0-rc.3` → the `0.3.0-rc.2` adapter); this records
  `gate.compatibility-fallback` in diagnostics. Older uncertified builds,
  unknown lines and unreadable versions still fail closed.
- **Compatibility fallback is a product invariant.** It existed since 0.1.8, was
  silently dropped in the 0.2.0 catalog rewrite, and 0.2.4/0.2.5 then required an
  adapter release for every DSH rc. Do not delete or bypass the same-minor
  fallback during refactors. Keep tests for: future same-minor rc (`0.3.0-rc.3`),
  future patch (`0.3.1`), older unknown (`0.3.0-rc.0`), and unknown line (`0.4.0`).
- **Do not add an exact adapter for every DSH patch.** Extract the contract and
  run `contract:diff` first. If loader/host/client/token/layout contracts match an
  existing certified profile, reuse the profile through a reviewed override and
  rely on same-minor fallback for later builds; add an exact entry only for the
  new base version (or when the API/contract actually changes).
- Every exact-certified adapter needs a frozen `contracts/dsh/<version>/` snapshot
  and a matching matrix entry. Do not add a version by editing only `engines.dsh`.
- Catalog profiles may be shared across API-compatible builds only through
  `contracts/dsh/catalog-profile-overrides.json` with a reviewed v2 document,
  matching loader/host/client API hashes, recomputed provider profile and a
  structured compatibility diff. Do not add a full profile just because a token
  contract added unused tokens. **Every generator that emits adapter identities
  must consume the same override map** (`contract.ts` and
  `adapter-identities.ts`); a host/client profile mismatch is a broken catalog
  handshake, not a minor cosmetic difference. Keep a parity test.
- Contract extractors are part of the compatibility contract. When a host moves
  a type or slot declaration, update the extractor to verify the canonical
  contract and re-run `contract:diff`; never delete the assertion just to make a
  snapshot pass.
- Stable/preview claims and `contracts/dsh/evidence/` remain bound to exact host
  versions and exact artifact bytes.

### Stable vs preview claims

- **Stable** requires both an official GitHub tag/release and the matching signed
  npm package. Current stable claims: `0.2.1-rc.2` (Web) and `0.2.1-rc.3`
  (Desktop/macOS).
- A version that exists only on npm's `next` channel is **next-channel preview**,
  never "latest stable". It may be withdrawn or changed before promotion. Verify
  the exact signed npm tarball and real host behavior, then document the preview
  boundary in README, matrix notes, CHANGELOG and release notes.
- `0.2.1-rc.4`, `0.2.1-rc.5` and `0.2.2-rc.1` are currently preview claims
  (npm `next`/prerelease channels). Do not promote them to stable without a
  non-prerelease official release, npm `latest`, and fresh acceptance.

### Adding a new DSH version

Do this in one change set, without dropping an older declared version:

1. Confirm provenance from official GitHub tags/releases and npm dist-tags.
2. Extract the contract (`contract:snapshot`; Desktop uses
   `prepare-desktop-contract.mjs`), review the diff.
3. Add the matrix entry and adapter; keep the 0.2 compatibility range in
   `engines.dsh` and list the exact build in `dsh.compatibility.dshReleases`. If
   API hashes match an existing certified profile, add a reviewed catalog-profile
   override instead of a new full profile.
4. Run `adapter:generate`, `contract:regenerate`, `liveries:compile`, `build`.
5. Re-run acceptance for **all declared hosts** plus the new one on one exact
   candidate; never infer old-version success from a new-version run.
6. Update README/README.zh-CN, CHANGELOG, docs index, workflow evidence lists,
   package `files`, release scripts and filenames.
7. Run `release:check`, every `verify:evidence`, and `prepublish-check` before
   tagging.

“Forward compatibility” means preserving every already-declared version while
adding evidence for the new one. Newer builds in a certified minor line may use
the same-minor fallback; older uncertified builds and unknown lines fail closed.
Installability does not imply runtime support.

## 3. Acceptance must use independent environments

**Never use the developer's real environment as acceptance evidence.**

- Do not use `~/.dsh`, a real user profile, a running Desktop session, a personal
  browser profile, or local installed state as the acceptance target.
- Use a fresh isolated `DSH_HOME` under `.tmp/acceptance/<unique-name>`. The
  harness rejects non-isolated paths on purpose.
- Give every run its own directory and run concurrent suites serially. Parallel
  runs sharing the default DSH_HOME contaminate each other; that failure is a
  harness failure, not a product result.
- Install through the official plugin-manager path, using the **exact built
  tarball** (`--tgz`), never a rebuild and never a registry tag.
- Web runs must boot the declared host version explicitly
  (`--dsh-bin ... --expect-version ...`). Desktop runs must use the real Electron
  app with an isolated app home/user-data dir.
- Record exact sha256/bytes/commit/version/adapter identity in evidence. Reports
  must be sanitized (no absolute home paths, no tokens, no local usernames).
- **Freeze the harness before acceptance.** Commit every probe/harness change
  before the acceptance runs; all runs that feed one evidence set must execute on
  one commit with no later probe/script edits. `release-evidence` rejects evidence
  when anything outside `contracts/dsh/evidence/` changed after the run commit.
  If the harness needs a fix, make the fix first, then rerun the affected scopes
  at the committed baseline.
- **UI overlays and first-run prompts are harness bugs, not product failures.**
  Dismiss onboarding/update modals and retry navigation before recording a skip;
  a required check may never be skipped because a modal mask intercepted a click.
  Similarly, handle known transient screenshot/font/cache waits explicitly, not
  by weakening assertions.
- **Flaky infrastructure is not a passing test.** A Vitest worker RPC timeout
  (`onTaskUpdate`) is an infrastructure failure: rerun and require all tests to
  pass; never bypass the suite or publish from a failed producer run.
- Any change to the packaged artifact, matrix or evidence inputs invalidates all
  previous evidence; rebuild and reaccept. Evidence must bind the final bytes, not
  an earlier candidate.
- **Local install and live UI verification happen before publishing**, not after:
  install the exact candidate into the workstation profile, restart/reload, and
  exercise the changed behavior with real network/UI. Host hot reload is not a
  guarantee; never claim HMR worked unless the acceptance evidence proves the
  in-process transition and the actual app was verified.

## 4. UI behavior and visual verification

- Verify the real rendered UI (screenshots and computed styles) on desktop and
  narrow widths (at least 1440, 1024, 767), light/dark, keyboard focus, and with
  wallpaper effects enabled. A CSS-string assertion alone is not visual evidence.
- Token-only styling: no host component selectors, no hashed class selectors, no
  `!important`, no remote assets or fonts.
- Host floating surfaces stay legible. Frost must not rewrite Modal/Input/Tooltip
  surface tokens; plugin cards use the private card surface token.
- The atmosphere layer must stay below host floating layers (Menu/Tooltip/
  HoverCard, Modal, Toast). It is page tint only; do not claim visible coverage on
  opaque third-party pages. This safe-layering boundary is documented and tested.
- Respect `forced-colors: active` and `prefers-reduced-transparency: reduce`:
  no frost overrides, no translucent private card surface, no card backdrop blur.
- Error states need stable IDs plus `aria-invalid`, `aria-describedby` and
  `aria-errormessage`; custom dropzones need role, tabindex and Enter/Space.
- Selected tabs/swatches need visible state; light thumbnails need a contrast
  treatment. Fix the cause, not only the screenshot.

## 5. Build and release chain

- Build deterministically from a clean commit. Do not embed local runtime
  versions, timestamps, absolute paths or environment details in shipped bytes.
  `.github/workflows/release.yml` pins Node for artifact reproducibility.
- **Candidate freeze order (0.2.6 lesson).** Finalize code, docs, matrix and
  harness before building the candidate:
  1. Add new matrix entries as **`released`** with the planned evidence paths;
     `g6-approved` is only an intermediate adapter-generation state and must never
     be used to build a release/acceptance candidate. `release-check` blocks it.
  2. Freeze README/CHANGELOG/SECURITY/docs, matrix, generated files and all
     harness/probe scripts in one clean commit; build the acceptance candidate
     from that commit and record its sha256/bytes.
  3. Run every declared scope plus the update transition at that exact commit and
     harness; emit evidence; commit evidence; run producer at the evidence commit
     and verify its built sha256 equals the accepted candidate. The release tag
     may follow with evidence bookkeeping commits only.
  4. After acceptance, only `contracts/dsh/evidence/` may change until tagging.
     Any docs/matrix/probe/script/product edit invalidates the candidate: rebuild,
     rerun **all** scopes, and regenerate evidence. Never patch a candidate or
     probe to make a gate pass.
  5. `release-check` refuses a dirty worktree outside evidence bookkeeping and any
     non-`released` matrix entry; `release-evidence` refuses harness drift;
     `prepublish-check` requires full evidence coverage.
- **Post-release lessons/docs commits are separate.** Do not fold post-release
  process documentation into the published artifact or evidence. If an already
  published release is affected, a new version is required; otherwise commit the
  lesson separately without bumping/publishing.
- The release workflow must download and publish the exact accepted tarball; it
  must not rebuild between acceptance and publish.
- Verify the exact npm artifact bytes after publish. The npm tarball sha256 must
  equal the accepted candidate sha256.
- Package `files` must match the matrix: include every shipped
  `contracts/dsh/<version>/` and remove unsupported metadata. Runtime code must
  not depend on files omitted from the package.
- A version bump touches all release surfaces:
  `package.json`, `src/core/types.ts`, `src/contract/snapshot.ts`,
  generated files, README/README.zh-CN, CHANGELOG, docs, release workflow/scripts,
  acceptance fallback filenames, support matrix and evidence.
- Run at minimum: `pnpm verify`, `pnpm lint`, `pnpm test:loader-abi`,
  `pnpm adapter:check`, `pnpm gate:support-matrix -- --all`,
  `pnpm gate:release -- --all`, `pnpm audit --prod`,
  `pnpm release:check`, all `verify:evidence` runs and `prepublish-check`.
- Commit final evidence before tagging. Tag locally only when asked; **do not
  push or publish without explicit human approval**. Do not rewrite a published
  tag or npm version.

## 6. Known pitfalls (keep these fixed)

- DSH updates with new loader/host/client APIs still require a new adapter and
  full evidence. Token/layout-only additions can share a reviewed catalog profile;
  never relax the API compatibility gate or claim compatibility without a probe.
- A newly published npm version can be blocked by the Desktop plugin manager's
  minimum-release-age/supply-chain window. The documented fallback is
  `npm pack` the exact version, verify its sha256, then install the local `.tgz`
  through the app-bundled CLI and restart the app. Do not disable security
  checks or publish an untested tarball.
- Parallel acceptance runs sharing one `DSH_HOME` produce false failures. Use
  unique isolated homes and run suites serially.
- Matrix/adapter/package metadata changes alter the tarball. Reaccept after them;
  never reuse evidence from an earlier candidate.
- `g6-approved` is not a release-candidate state. Promoting it after acceptance
  changes the packaged matrix bytes and forces a rebuild plus full reacceptance.
- Do not fix a failing scope by editing probes/evidence or by clearing only the
  failed output; fix the harness at a committed baseline and rerun, or fix the
  product and rerun all scopes.
- When a new DSH version moves a slot/type declaration, fix the extractor's
  canonical check, not the assertion; verify `contract:diff` and client identity
  parity before accepting.
- A modal/onboarding overlay that blocks a sidebar click is a harness regression
  to fix with dismissal/retry; if a required detail check is skipped, the evidence
  is invalid even when `fail=0`.
- `layer-2` is used by host Modal/Settings surfaces. Keeping it out of frost is
  an accepted boundary; plugin cards retain glass through their private token.
- Do not use the user's `dsh-charter` project as the product subject; it is only a
  third-party rendering example in screenshots and must be linked as such.
- Keep published release docs/CHANGELOG frozen for that version. Post-release
  doc cleanup belongs in a separate docs commit and must not be silently folded
  into the published artifact's evidence.

## 7. Commits and documentation

- Use concise conventional commit messages (`fix:`, `docs:`, `release:`,
  `test:`). If a ticket asks for a one-line commit, make exactly one commit.
- Current docs must describe the current release. Stale design proposals,
  compatibility-mode history and old host contracts live in `docs/archive/` and
  must be marked historical. Update `docs/README.md` and root README links when
  moving docs.
- Never commit secrets, absolute local paths in evidence/reports, browser
  caches, or generated acceptance artifacts.

## 8. Documentation discipline

Documentation is part of the product, not an afterthought.

- **Release docs move with the release.** A version bump, host adaptation,
  user-visible style/UX change, layout change or new capability must update
  `README.md`, `README.zh.md`, `SECURITY.md` (when scope changes),
  `CHANGELOG.md` and `docs/verification.md` in the same change set, before the
  candidate artifact is frozen. Do not discover stale install/status text during
  the pre-release audit.
- **Design-critical changes get a design note.** Add or update
  `docs/design/<topic>.md` for changes that alter module boundaries, responsive
  layout rules, host/client contracts, state models, security boundaries or
  public interaction semantics. The note must name the target version, explain
  the problem/decision, record exact breakpoints or invariants, and link the
  acceptance evidence. A small fix does not need a standalone design note, but it
  still needs a CHANGELOG entry.
- **CHANGELOG is mandatory.** Every user-visible change and every released doc
  claim change goes under the target version with an Added/Fixed/Changed entry.
  A change with no CHANGELOG entry is incomplete.
- **README is the product front page, not a changelog.** Keep it ordered:
  release status and stable/preview boundary → what's new → features → styles/
  wallpaper showcase → exact supported DSH builds → install → verification →
  docs. Keep version support and capability claims current; move long rationale
  and historical detail into `docs/design/` or `docs/archive/`.
- **One docs index.** Every current design/verification document is linked from
  `docs/README.md`; stale proposals and superseded contracts belong in
  `docs/archive/` and must say they are historical. Do not leave a second
  authoritative-looking table in an old README section.
- **Packaged docs invalidate evidence.** README/SECURITY/CHANGELOG/docs shipped in
  the npm tarball are artifact bytes. Any post-acceptance change to them requires
  rebuilding and reaccepting the final candidate on all declared hosts; do not
  reuse evidence from a candidate with different packaged docs.
