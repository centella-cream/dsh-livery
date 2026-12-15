# Release order, candidate freeze and DSH compatibility — lessons recorded

Status: current release-process note (2026-12-15), written after `dsh-livery@0.2.6`.
This note records how to release without rebuilding after acceptance, and the
compatibility/pipeline traps that cost repeated 0.2.4–0.2.6 attempts. It is
normative alongside `AGENTS.md` §2/§3/§5 and `docs/design/multi-version.md`.

## 1. DSH upgrade decision tree

Do **not** begin by adding an exact adapter for every DSH patch.

1. Confirm provenance from the official DSH GitHub tag/release and npm dist-tag.
2. Install the exact DSH build in an isolated host tree; extract the contract and
   run `contract:diff` against the newest certified snapshot.
3. Compare loader ABI, host API, client API, token, layout, profile-schema hashes
   and capability facts:
   - **All render/API contracts match:** add the new version as the current exact
     base, share the existing catalog profile through a reviewed
     `catalog-profile-overrides.json` entry, and rely on the same-minor fallback
     for later builds. Do not compile a duplicate catalog.
   - **API/contract changed:** add a new adapter/profile, new extent tests, and
     full evidence. A new `major.minor` line always needs this.
4. The runtime resolves exact adapters first. An unknown newer build in a
   certified `major.minor` line reuses that line's newest certified adapter
   (`gate.compatibility-fallback`); older uncertified builds and unknown lines
   fail closed.
5. Fix contract extractors for host type/slot moves (for example 0.3.0-rc.2 moved
   `settings.section` to the settings-domain slots package). Never delete a
   contract assertion just to make a snapshot extract.
6. Profile overrides must be applied by **every** identity generator
   (`src/generated/contract.ts` and `src/generated/adapter-identities.ts`). A
   host/client profile mismatch is a broken handshake; keep the parity test.

### Why this rule exists

Compatibility fallback was introduced in 0.1.8, then silently removed by the 0.2.0
catalog rewrite. `0.2.4` and `0.2.5` were therefore exact-only and `0.3.0-rc.2`
was rejected despite having identical loader/host/client/token/layout contracts
to `0.3.0-rc.1`. `0.2.6` restored the same-minor fallback, certified rc.2 as the
new base, and reused the `0.3.0-rc.1` catalog profile through an override.

## 2. Candidate freeze order

The release candidate is the exact tarball the evidence binds. Follow this order
strictly:

1. **Finalize inputs.** Code, generated files, README/README.zh, SECURITY,
   CHANGELOG, docs, support matrix and all acceptance harness/probe scripts.
   Add new matrix entries as **`released`** with planned evidence paths;
   `g6-approved` is only an adapter-generation state. Promote before building.
2. **Commit the frozen tree.** Build the acceptance candidate from that commit
   (locally `pnpm build` + `pnpm pack`, or `pnpm pack:candidate` after evidence
   exists) and record its sha256/bytes and commit.
3. **Run acceptance at that commit.** Run every declared scope plus the update
   transition serially with isolated homes and the exact candidate. The probe's
   `environment.commit` must be the frozen commit.
4. **Emit and commit evidence.** Emit probes/reports/JSON under
   `contracts/dsh/evidence/<version>/`, run `pnpm release:prepare -- --tgz ...`
   and `prepublish-check`, commit the evidence. Do not change any other file.
5. **Produce the artifact.** Dispatch `acceptance-artifact.yml` at the evidence
   commit with `expected_sha` equal to the accepted candidate. Record the run id
   in `LIVERY_ACCEPTANCE_RUN_ID`; the producer rebuild must reproduce the same
   sha256.
6. **Tag and release.** Rebind evidence `commit` to the producer commit if that
   is the established workflow, commit the rebind, push the tag, and let
   `release.yml` download and publish the exact accepted tarball (never rebuild).
7. **Verify published bytes.** Download the npm tarball and GitHub release and
   compare sha256 with the accepted candidate; confirm postpublish-verify.

After step 3, only `contracts/dsh/evidence/` may change until tagging. Any edit to
docs, matrix, harness, probes or product sources invalidates the candidate and
requires rebuilding and rerunning **all** scopes.

## 3. Enforced gates (what now catches the 0.2.6 mistakes)

| Mistake seen | Guard now |
|---|---|
| Built candidate while matrix entry was `g6-approved`; promoting later changed packaged bytes | `release-check` blocks any non-`released` formal-matrix entry before build/verify |
| Uncommitted docs/probe/harness edits before candidate build | `release-check` blocks a dirty worktree outside `contracts/dsh/evidence/` |
| Probe edited after acceptance; evidence run commit no longer matched harness | `release-evidence` requires all changes after the run commit to be under `contracts/dsh/evidence/` |
| Required plugin-detail checks skipped because a first-run/update modal intercepted the click | Probe dismisses dialogs with retries; skipped required checks fail evidence |
| Client identity generator ignored catalog-profile override; rc.2 UI rejected the host catalog | Parity unit test compares `adapter-identities.ts` with the registry; override applied in both generators |
| Contract extractor asserted a moved host declaration | Canonical slot contract check + `contract:diff` review |
| Candidate built before evidence existed; evidence reused/wrong bytes | `prepublish-check` + `release-evidence` bind exact sha256, scopes, run commit and probes |
| Producer `pnpm verify` flaked on Vitest worker RPC timeout | Infrastructure failure is not success: rerun until all tests pass; never bypass |
| HMR was claimed but the actual app required restart | Claim boundary: only evidence-proved Web in-process transitions; local manual verification before publish |

## 4. Acceptance harness rules

- Freeze and commit harness changes before runs. If a probe change is needed,
  commit it first and rerun the affected scopes on that commit (prefer a fresh
  worktree at the candidate commit rather than dirty-tree reruns).
- First-run/onboarding/update modals in DSH can appear after boot and intercept
  sidebar clicks. The harness must dismiss and retry; a required check may never
  be reported `skip` because a mask was present.
- Do not edit probes or evidence to turn a failure into a pass. Rerun after fixing
  the harness at a committed baseline, or fix the product and rerun all scopes.
- Treat transient screenshot/font/cache timeouts as harness defects to address
  with explicit waits; do not delete the check.
- Keep exact-version acceptance evidence separate from same-minor fallback tests:
  evidence is exact; fallback is covered by host unit/contract tests.

## 5. Local verification before publishing

Install the exact candidate into a workstation profile, restart/reload the app,
and exercise the changed behavior with real network/UI before publishing. DSH
client hot reload has not been reliable for plugin package updates; do not claim
it works unless the in-process transition is both probed and observed. Local
install is verification, not evidence — evidence stays in isolated homes.

## 6. Post-release changes

Lessons, process docs and harness hardening discovered after a release belong in
a separate post-release commit and must not be folded into that release's artifact
or evidence. If the product/artifact must change, publish a new version; never
rewrite a published tag or npm version.
