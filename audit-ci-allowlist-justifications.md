# audit-ci allowlist justifications

Each entry below corresponds to an advisory ID (or module name) added to the
`allowlist` array in `.audit-ci.json`. An entry may only be added to that
array after a justification is written here. Review and either remediate or
renew the justification by the listed `revisitBy` date.

audit-ci rejects any key it does not know (`Unknown argument: _comment`), so the
`.audit-ci.json` files carry no comments. Write the reasoning here instead.

`frontend/.audit-ci.json` is the frontend-scoped gate (finding 9c287884): the frontend
lockfile is audited on its own, with its own allowlist, which is empty today.

`scripts/smoke/release-path/.audit-ci.json` does the same for the release-path smoke harness
lockfile (CIT-843): the Security Scan job audits it with `--directory`, and its allowlist is empty today.

## GHSA-mh99-v99m-4gvg — brace-expansion (HIGH DoS via unbounded expansion) — RESOLVED, entry removed

**Resolved (2026-08-12):** the last remaining blocker — the `aws-cdk-lib` bundled copy
(`node_modules/aws-cdk-lib/node_modules/brace-expansion@5.0.7`) — is fixed by the
`aws-cdk-lib` 2.264.0 bump. mh99's `fixedIn` is `5.0.8`; the bundled subtree now resolves to
`brace-expansion@5.0.8`. `npm audit` no longer reports this advisory. The allowlist entry has
been removed from `.audit-ci.json`. Historical detail retained below for context.

**Affected instances:**
- `node_modules/aws-cdk-lib/node_modules/brace-expansion@5.0.7` (bundled; advisory range <=5.0.7)

**Resolved (2026-08-01):** the backend/root direct-edge copy (previously listed above as
"backend direct copy", `backend/node_modules/brace-expansion@5.0.7`) is fixed — both root
and backend `overrides.brace-expansion` floors were raised to `>=5.0.9 <6` and re-resolved
via `npm update brace-expansion`. It now hoists to a single `node_modules/brace-expansion@5.0.9`
satisfying both workspaces; no separate `backend/node_modules/brace-expansion` entry remains.

**Resolved (2026-08-02):** the five minimatch@3.1.5-chain 1.x copies (previously listed here as
`@eslint/eslintrc`, `@humanwhocodes/config-array`, `eslint`, `glob`, `test-exclude` — all
`brace-expansion@1.1.16`) are fixed. The prior blocker ("no fix without a major bump") is now
false: brace-expansion **1.1.17** patched this GHSA within the 1.x line (registry latest on 1.x
is 1.1.18), so minimatch@3.1.5's `^1.1.7` dependency range can be satisfied by a patched version
without touching minimatch or eslint majors. Fix applied: the five nested overrides
(`eslint.minimatch.brace-expansion`, `jest.minimatch.brace-expansion`, `glob.minimatch.brace-expansion`,
`test-exclude.minimatch.brace-expansion` — `@eslint/eslintrc` and `@humanwhocodes/config-array` are
covered transitively via the `eslint` override cascading through eslint's own subtree) were changed
from `>=5.0.9 <6` (a floor that could never be satisfied by minimatch@3's 1.x-only requirement, so
npm silently left 1.1.16 in place — confirmed via `npm ls` showing `invalid: ">=5.0.9 <6"` against all
five) to `>=1.1.18 <2`, then re-resolved via `npm update brace-expansion`. All five now resolve to
`brace-expansion@1.1.18` with zero invalid edges. `aws-cdk-lib`'s `minimatch.brace-expansion` override
was deliberately left at `>=5.0.9 <6` (unaffected chain, untouched).

Residual allowlist scope is now exactly the one category below (bundled aws-cdk-lib copy) — the only
remaining instance not reachable by npm `overrides`.

**Verified (2026-11-22):** re-ran the `test-exclude`-chain repro against the current lockfile.
`node_modules/test-exclude/node_modules/minimatch` no longer exists as a standalone path — the
chain is now `test-exclude@7.0.2 → glob@10.5.0 → minimatch@9.0.9 → brace-expansion@1.1.21`
(hoisted to `node_modules/test-exclude/node_modules/brace-expansion@1.1.21`, already above the
GHSA-mh99 fix line and satisfying the `jest`/`glob` nested `brace-expansion` overrides below). No
throw reproduces. The `eslint.minimatch.brace-expansion` and `test-exclude.minimatch.brace-expansion`
nested overrides named in the 2026-08-02 entry above are historical — eslint and aws-cdk-lib have
since moved to minimatch 10.x/11.x (which depend on brace-expansion 5.x directly), and neither
override exists in the current root `package.json`; only `jest.minimatch.brace-expansion` and
`glob.minimatch.brace-expansion` (both `>=1.1.21 <2`) remain, scoped to the surviving minimatch@9
chain. No package.json or lockfile change was needed.

**Why remediation is blocked:**
1. **aws-cdk-lib bundled copy**: npm `overrides` cannot rewrite `bundleDependencies` entries. Only an upstream `aws-cdk-lib` release bumping its bundled `brace-expansion` to >=5.0.8 will fix this.

**Exposure & Risk Acceptance:**
- The bundled instance is in a root devDependency-adjacent package (aws-cdk-lib), build-time only, not deployed.
- The DoS requires unbounded brace-expansion syntax: `{a,b,c,...}` with extremely large iteration counts. Production code and CI templates do not use such patterns.
- Acceptance: risk is minimal in this context; no immediate remediation path exists for the bundled copy.

**Recommended follow-ups (revisitBy: 2026-10-22):**
1. Check for aws-cdk-lib releases >=2.263 with brace-expansion >=5.0.8
2. Re-run `npm audit` to confirm no new unallowlisted advisories land

**Historical note — do not repeat this mistake:** an earlier retest (2026-07-27) correctly found
that *forcing 5.x* onto the minimatch@3.1.5 chain breaks it at runtime
(`TypeError: expand is not a function` — minimatch@3.1.5 calls `require('brace-expansion')` expecting
a callable CJS default, which the 5.x ESM line does not provide). That constraint is still true and
is why `aws-cdk-lib`'s override stays at `>=5.0.9 <6`. It does **not** apply to the 2026-08-02 fix,
which pins the same chains to a patched **1.x** version (`>=1.1.18 <2`) — same major line minimatch@3
already expects, no API-shape change. Do not widen the minimatch@3 chains to 5.x.

## GHSA-rgw5-rvv9-x895 — brace-expansion (HIGH DoS via unbounded intermediate arrays; bypasses GHSA-mh99-v99m-4gvg mitigation) — STALE, entry removed

**Resolved (2026-10-28):** npm audit no longer reports this advisory against the current root
lockfile. The allowlist entry has been removed from `.audit-ci.json` (audit-ci was warning
"Consider not allowlisting" because the advisory was absent). Historical detail retained below.

**Affected instances (historical):**
- `node_modules/aws-cdk-lib/node_modules/brace-expansion@5.0.8` (`inBundle: true`; advisory range `>=4.0.0 <5.0.9`)

This is the same bundled copy as GHSA-mh99-v99m-4gvg above — rgw5 is its unallowlisted
bypass-successor (mh99's mitigation covers `<5.0.8`; rgw5 extends the vulnerable range to `<5.0.9`).

**Why remediation is blocked:**
1. **Bundled, not reachable by `overrides`.** npm `overrides` cannot rewrite `bundleDependencies`
   content. The existing nested override `aws-cdk-lib.minimatch.brace-expansion: ">=5.0.9 <6"` is
   structurally ineffective against this copy — confirmed the installed tree still resolves
   `brace-expansion@5.0.8` inside `node_modules/aws-cdk-lib/node_modules/`.
2. **No upstream fix available yet.** Installed `aws-cdk-lib` is `2.264.0` (bumped 2026-08-12);
   its bundled `brace-expansion` is `5.0.8` — patched against mh99 (`<5.0.8`) but still inside
   rgw5's vulnerable range (fix is `5.0.9`, i.e. `<5.0.9` remains vulnerable). No newer
   `aws-cdk-lib` release exists yet that bundles `>=5.0.9`.

**Exposure & Risk Acceptance:**
- Same bundled, build-time-only, non-deployed instance as GHSA-mh99-v99m-4gvg above.
- DoS-only, requires attacker-controlled unbounded brace-expansion syntax at CDK synth time; not
  exposed to runtime/production traffic.
- Acceptance: risk is minimal in this context; no remediation path exists until aws-cdk-lib ships
  a release bundling brace-expansion >=5.0.9.

**Recommended follow-ups (revisitBy: 2026-10-22):**
1. Check for aws-cdk-lib releases with bundled brace-expansion >=5.0.9 (as of 2.264.0, still on 5.0.8).
2. When available, bump aws-cdk-lib and confirm rgw5 clears; remove the entry from the allowlist.
3. Re-run `npm audit` to confirm no new unallowlisted advisories land.


## GHSA-qwww-vcr4-c8h2 — react-router (RESOLVED 2026-08-11; root allowlist entry removed 2026-08-12)

**Prior claim (now false):** this entry previously asserted no fix version was published for the
7.x line and that `react-router-dom@latest` topped out at `7.18.1`.

**Resolution:** `react-router`/`react-router-dom` **7.18.2** landed via merged PR #67 and is the
advisory's documented `first_patched_version` for the `>=7.12.0, <7.18.2` vulnerable range
(GHSA record vulnerable ranges: `>=7.12.0 <7.18.2` and `>=8.0.0 <8.3.0`; first patched `7.18.2`
and `8.3.0` respectively). `frontend/package.json` declares `"react-router-dom": "^7.18.2"`, and
`frontend/package-lock.json` already resolved `react-router-dom@7.18.2` / `react-router@7.18.2`.
`npm audit --audit-level=low --prefix frontend` reports 0 vulnerabilities from react-router.

**Allowlist status (accurate as of this edit):** `GHSA-qwww-vcr4-c8h2` was never added to
`frontend/.audit-ci.json`. PR #70 deferred the root-scoped cleanup of the vestigial root
`.audit-ci.json` entry to keep that change's diff scoped to the frontend gate; PR #70 is now
merged into main with no conflicts, so that deferred cleanup is applied here: the entry and its
stale `_comment` claim have been removed from the root `.audit-ci.json` allowlist. The advisory
is fully resolved with no remaining allowlist entries anywhere in the repo.


## GHSA-6j4f-fj2g-mc7p — brace-expansion (HIGH DoS via uncontrolled recursion in parseCommaParts) — STALE, entry removed

**Resolved (2026-10-28):** npm audit no longer reports this advisory against the current root
lockfile. The allowlist entry has been removed from `.audit-ci.json`. Historical detail retained below.

**Added: 2026-09-30** | **revisitBy: 2026-11-30**

**Affected instances (historical):**
- `node_modules/aws-cdk-lib/node_modules/brace-expansion@5.0.8` (`inBundle: true`; advisory range `4.0.0 - 5.0.11`, fix `5.0.12`)

**Why remediation is blocked:**
Same bundled `aws-cdk-lib@2.264.0` copy as GHSA-rgw5-rvv9-x895. npm `overrides` cannot
rewrite `bundleDependencies` content. The override `aws-cdk-lib.minimatch.brace-expansion:
">=5.0.12 <6"` is structurally ineffective against this bundled copy.

**Exposure & Risk Acceptance:**
- Build-time-only, non-deployed devDependency (CDK synth). DoS-only; requires attacker-controlled
  unbounded brace-expansion syntax. Not exposed to runtime/production traffic.
- Acceptance: risk is minimal; no remediation path until aws-cdk-lib ships >=5.0.12.

## GHSA-q2hr-2g5m-vwhr — brace-expansion (MODERATE Quadratic-time expansion of `{a},b}` rewrite) — STALE, entry removed

**Resolved (2026-10-28):** npm audit no longer reports this advisory against the current root
lockfile. The allowlist entry has been removed from `.audit-ci.json`. Historical detail retained below.

**Added: 2026-09-30** | **revisitBy: 2026-11-30**

**Affected instances (historical):**
- `node_modules/aws-cdk-lib/node_modules/brace-expansion@5.0.8` (`inBundle: true`; advisory range `4.0.0 - 5.0.11`, fix `5.0.12`)

**Why remediation is blocked:**
Same bundled aws-cdk-lib copy. See GHSA-6j4f-fj2g-mc7p justification above.

**Exposure & Risk Acceptance:** Same as GHSA-6j4f-fj2g-mc7p — build-time-only, DoS-only, minimal risk.

## GHSA-qhr7-859c-m2p7 — brace-expansion (HIGH DoS via uncontrolled recursion on nested brace groups) — STALE, entry removed

**Resolved (2026-10-28):** npm audit no longer reports this advisory against the current root
lockfile. The allowlist entry has been removed from `.audit-ci.json`. Historical detail retained below.

**Added: 2026-09-30** | **revisitBy: 2026-11-30**

**Affected instances (historical):**
- `node_modules/aws-cdk-lib/node_modules/brace-expansion@5.0.8` (`inBundle: true`; advisory range `4.0.0 - 5.0.11`, fix `5.0.12`)

**Why remediation is blocked:**
Same bundled aws-cdk-lib copy. See GHSA-6j4f-fj2g-mc7p justification above.

**Exposure & Risk Acceptance:** Same as GHSA-6j4f-fj2g-mc7p — build-time-only, DoS-only, minimal risk.

## GHSA-gcqx-w48m-w2h4 — deepmerge (LOW prototype poisoning via mergeObject) — RESOLVED, entry removed

**Resolved (2026-11-17):** commit 639b2065 removed the entry from both `.audit-ci.json` and `frontend/.audit-ci.json`, and audit-ci no longer reports this advisory. The text below is historical.

**Added: 2026-10-28** | **revisitBy: 2027-01-28**

**Affected instances:**
- `node_modules/deepmerge@4.3.1` (transitive via `jest-config@30.5.2`)
- `frontend/node_modules/deepmerge@4.3.1` (same chain, frontend lockfile)

**Advisory:** `deepmerge >=4.2.0 <=4.3.1` — `mergeObject()` allows prototype poisoning of returned objects. LOW severity (CVSS 5.3).

**Why remediation is blocked:**
`deepmerge@4.3.1` is the latest release in the 4.x line. The advisory covers all versions `>=4.2.0 <=4.3.1` with no fixed version published. `jest-config@30.5.2` (bundled with jest@30.5.2) depends on `deepmerge@^4.2.0`. `npm audit fix` (without `--force`) cannot resolve it; `--force` would downgrade jest to 25.1.0, a semver-major breaking change that would break all test suites.

**Exposure & Risk Acceptance:**
- `deepmerge` is a **devDependency-only** transitive via `jest-config`. It is never deployed to production runtime and is only exercised during test execution.
- The prototype-poisoning attack vector requires crafted JSON input to `mergeObject()`, which in jest-config is only called internally to merge jest configuration objects authored by developers — not exposed to untrusted external input.
- Acceptance: risk is minimal; no remediation path until upstream jest drops deepmerge or a patched version is published.

**Recommended follow-ups:**
1. Check for a jest release that removes or upgrades deepmerge past the vulnerable range.
2. Check for a deepmerge release beyond 4.3.1 that patches the advisory.
3. When resolved, remove this entry from both `.audit-ci.json` and `frontend/.audit-ci.json`.

## GHSA-rj75-hqrm-r3gf — postcss-selector-parser (MODERATE quadratic complexity in flat selector parsing) — RESOLVED, entry removed

**Resolved (2026-12-01):** `frontend/package-lock.json` resolves `postcss-selector-parser@6.1.6` through the existing `overrides.postcss-selector-parser` floor (`>=6.1.5 <7`), at or above the advisory's fixed version 6.1.5. `audit-ci` no longer reports it. The entry is removed from `frontend/.audit-ci.json`. The text below is historical.

**Added: 2026-10-06** | **revisitBy: 2026-12-06**

**Affected instances:**
- `frontend/node_modules/postcss-selector-parser@6.0.10` (transitive via `@tailwindcss/typography@0.5.19`)

**Why remediation is blocked:**
`@tailwindcss/typography@0.5.19` pins `postcss-selector-parser` to exactly `6.0.10`. The
advisory fix requires `>=7.1.6` — a semver-major jump. The only `npm audit fix --force`
resolution downgrades `@tailwindcss/typography` to `0.5.4` (a breaking change that removes
features used in the project). No 0.5.x release of `@tailwindcss/typography` ships a patched
`postcss-selector-parser`.

**Exposure & Risk Acceptance:**
- Build-time only dependency (Tailwind CSS typography plugin, used during `vite build`). Not
  deployed to production runtime.
- DoS-only (CPU exhaustion via crafted flat selectors). Requires attacker-controlled CSS input
  at build time, which is not an applicable threat in this project's build pipeline.
- Acceptance: risk is minimal; no remediation path until `@tailwindcss/typography` releases a
  version depending on `postcss-selector-parser >=7.1.6`.

**Recommended follow-ups:**
1. Check for `@tailwindcss/typography` releases with `postcss-selector-parser >=7.1.6`.
2. When available, bump `@tailwindcss/typography` and remove this allowlist entry.

## GHSA-3g3m-2fjr-6pw4 — glob (MODERATE ReDoS via pattern compilation) — RESOLVED, entry removed

**Resolved (2026-12-01):** a global `overrides.glob` floor of `>=14.0.6 <15` was added to the root `package.json` (key `"."` inside the existing `glob` object override) and to `frontend/package.json`. Both lockfiles resolve `glob@14.0.7` everywhere, including the `test-exclude` chain that previously held `glob@10.5.0`. `npm update glob` alone could not do this because `jest` (`glob@^13.0.6`) and `test-exclude@7.0.2` (`glob@^10.4.1`) cap the range; the override replaces those ranges. The entry is removed from `.audit-ci.json` and `frontend/.audit-ci.json`. The text below is historical, including its claim that an override risks breaking jest.

**Added: 2026-10-31** | **revisitBy: 2027-01-31**

**Affected instances:**
- Root lockfile: `glob@13.0.6` (transitive via jest@30.5.2 → @jest/reporters, jest-config, jest-runtime) and `glob@10.5.0` (transitive via ts-jest → @jest/transform → babel-plugin-istanbul → test-exclude)
- Frontend lockfile: same chains

**Advisory:** `glob >=9.0.0, <=14.0.1` — ReDoS via pattern compilation. Fix: `14.0.2`.

**Why remediation is blocked:**
- `@jest/reporters@30.5.2` depends on `glob@^13.0.6`; cannot satisfy `>=14.0.2`.
- `test-exclude@7.0.2` depends on `glob@^10.4.1`; cannot satisfy `>=14.0.2`.
- An npm `overrides` entry forcing `glob@>=14.0.2` would inject a semver-major version into packages expecting ^10 or ^13, risking runtime breakage in jest's file-matching internals.

**Exposure & Risk Acceptance:**
- Dev/build-time only dependency (jest test runner, Istanbul code coverage). Not deployed to production runtime.
- ReDoS requires attacker-controlled glob patterns at test-execution time, which is not an applicable threat.
- Acceptance: risk is minimal; no remediation path until jest and test-exclude release versions depending on glob >=14.0.2.

**Recommended follow-ups:**
1. Check for jest and test-exclude releases with `glob >=14.0.2`.
2. When available, bump and remove this allowlist entry from `.audit-ci.json` and `frontend/.audit-ci.json`.

## GHSA-g3hv-75wg-m249 — minimatch (MODERATE ReDoS via bracket expression parsing) — RESOLVED, entry removed

**Resolved (2026-12-01):** both lockfiles resolve `minimatch@11.0.9` through the existing `overrides.minimatch` floor (`>=11.0.1 <12`), above the fixed version 11.0.1. `audit-ci` no longer reports it. The entry is removed from `.audit-ci.json` and `frontend/.audit-ci.json`. The text below is historical.

**Added: 2026-10-31** | **revisitBy: 2027-01-31**

**Affected instances:**
- Root lockfile: `minimatch@10.2.6` (transitive via aws-cdk-lib@2.274.0, eslint@10.13.0, @typescript-eslint/typescript-estree, jest via glob@13, test-exclude) and `minimatch@9.0.9` (transitive via glob@10.5.0 in test-exclude chain)
- Frontend lockfile: `minimatch@10.2.6` and `minimatch@9.0.9` (same jest/test-exclude chains)

**Advisory:** `minimatch <11.0.1` — ReDoS via bracket expression parsing. Fix: `11.0.1`.

**Why remediation is blocked:**
- `aws-cdk-lib@2.274.0` depends on `minimatch@^10.2.6`; cannot satisfy `>=11.0.1`.
- `eslint@10.13.0` depends on `minimatch@^10.2.5`; cannot satisfy `>=11.0.1`.
- `@typescript-eslint/typescript-estree` depends on `minimatch@^10.0.0`; cannot satisfy `>=11.0.1`.
- `glob@13.0.6` depends on `minimatch@^10.0.0`; cannot satisfy `>=11.0.1`.
- `glob@10.5.0` depends on `minimatch@^9.0.4`; cannot satisfy `>=11.0.1`.
- An npm `overrides` entry forcing `minimatch@>=11.0.1` would inject a semver-major version into packages expecting ^9 or ^10, risking runtime breakage in aws-cdk-lib CDK synth, eslint linting, and jest file-matching.

**Exposure & Risk Acceptance:**
- All affected instances are dev/build-time only dependencies (CDK synth, eslint, jest). Not deployed to production runtime.
- ReDoS requires attacker-controlled minimatch patterns at build/lint/test time, which is not an applicable threat.
- Acceptance: risk is minimal; no remediation path until upstream packages release versions depending on minimatch >=11.0.1.

**Recommended follow-ups:**
1. Check for aws-cdk-lib, eslint, jest, and test-exclude releases with `minimatch >=11.0.1`.
2. When available, bump and remove this allowlist entry from `.audit-ci.json` and `frontend/.audit-ci.json`.
## GHSA-fc5q-39xc-vjpf — picomatch (HIGH ReDoS via single-branch repeated extglobs) — WITHDRAWN, entry removed

**Resolved (2026-12-01):** the advisory was withdrawn upstream on 2026-11-18, so `audit-ci` no longer reports it. The entry is removed from `.audit-ci.json` and `frontend/.audit-ci.json`. The text below is historical.

**Added: 2026-11-17** | **revisitBy: 2027-02-17**

**Affected instances:**
- Root lockfile: `picomatch@4.0.7` (transitive via jest@30.5.2 → jest-haste-map, @parcel/watcher, tinyglobby; also lint-staged@17.6.0) and `picomatch@2.3.2` (transitive via jest@30.5.2 → jest-haste-map → anymatch@3.1.3)
- Frontend lockfile: same chains (`picomatch@4.0.7` ×7, `picomatch@2.3.2` ×1)

**Advisory:** `picomatch <= 4.0.7` — ReDoS through single-branch repeated extglobs. No patched version published upstream (4.0.7 is `latest` as of 2026-11-17).

**Why remediation is blocked:**
- `picomatch@4.0.7` is the latest release in the 4.x line. The advisory covers all versions `<= 4.0.7` with no `first_patched_version` in the GitHub advisory record.
- `picomatch@2.3.2` is the latest release in the 2.x line, also within the advisory range.
- No `overrides` can resolve this — there is no patched version to pin to in either major line.

**Exposure & Risk Acceptance:**
- All picomatch instances are **dev-only** transitive dependencies via jest, @typescript-eslint, anymatch, and lint-staged. No production bundle contains picomatch.
- The ReDoS attack vector requires attacker-controlled glob patterns. In this project, all glob patterns are developer-authored configuration (jest `testMatch`, lint-staged globs, tsconfig `include`/`exclude`), never user input.
- Acceptance: risk is minimal in this context; no remediation path exists until a patched picomatch release appears.

**Recommended follow-ups:**
1. Check for a picomatch release beyond 4.0.7 that patches the advisory.
2. When available, bump (or add `overrides`) and remove this allowlist entry from `.audit-ci.json` and `frontend/.audit-ci.json`.
3. Dependabot will propose the upgrade when a patched version is published.

## GHSA-3924-r96c-gp9w — minimatch (LOW cache-key weighting bypass via `__proto__` key in the shared matcher cache)

**Added: 2026-12-05** | **revisitBy: 2027-03-05**

**Allowlist entry:** `GHSA-3924-r96c-gp9w|aws-cdk-lib>minimatch` (path-scoped, so the same advisory on any other path still fails the audit). Present in `.audit-ci.json` only; the frontend lockfile resolves `minimatch@11.0.10` and needs no entry.

**Affected instances:**
- Root lockfile: `node_modules/aws-cdk-lib/node_modules/minimatch@11.0.9` (bundled inside `aws-cdk-lib@2.278.0`; advisory range `>=11.0.6 <=11.0.9`, fixed in `11.0.10`, CVSS 3.7).

**Resolved elsewhere:** the hoisted `node_modules/minimatch` is fixed. `overrides.minimatch` was raised from `>=11.0.1 <12` to `>=11.0.10 <12` and the lockfile re-resolved to `minimatch@11.0.10`.

**Why remediation is blocked:** `aws-cdk-lib` lists `minimatch` in `bundleDependencies`, so npm `overrides` do not replace the bundled copy. `aws-cdk-lib@2.278.0` is the latest release (`npm view aws-cdk-lib dist-tags.latest`, 2026-12-05) and still bundles `minimatch@11.0.9`.

**Exposure & Risk Acceptance:**
- `aws-cdk-lib` runs at CDK synth time only and is not part of any deployed Lambda or runtime bundle.
- The advisory affects the shared matcher cache keyed on caller-supplied patterns; CDK passes developer-authored globs, never user input.
- Acceptance: risk is minimal; the entry is removed as soon as an `aws-cdk-lib` release bundles `minimatch >=11.0.10`.

**Recommended follow-ups:**
1. Check each `aws-cdk-lib` release for a bundled `minimatch >=11.0.10`.
2. When available, bump `aws-cdk-lib` and remove this allowlist entry from `.audit-ci.json`.
