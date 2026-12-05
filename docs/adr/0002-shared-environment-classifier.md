# ADR 0002: One shared environment classifier

- **Status:** Accepted. Supersedes decision 1 of [ADR 0001](0001-per-environment-alarm-thresholds.md) (which environment names get the `prod` alarm set). Decisions 2 to 5 of 0001 stand.
- **Date:** 2026-12-05
- **Scope:** `backend/lib/environment-class.ts` and its three consumers: alarm delivery (`backend/lib/alarm-delivery.ts`), alarm thresholds (`backend/lib/alarm-thresholds.ts`) and the governance seed mode and approval gate default (`backend/lib/governance-seed-mode.ts`, used by `arbiter-stack.ts`).

## Context

Three modules each decided "is this a production-like environment?" with their own pattern, and the patterns disagreed:

| Name | alarm delivery | governance seed | alarm thresholds |
|---|---|---|---|
| `stage`, `preprod`, `pre-prod` | dev | production | dev |
| `product-demo` | production | production | dev |
| `staging-eu` | production | production | dev |
| `PROD`, ` prod ` | production | dev (case-sensitive, untrimmed) | dev |

One environment could be production for alarm delivery and governance and dev for thresholds, so it paged on dev numbers while being governed as production. A comment in `governance-seed-mode.ts` said its set was wider than alarm delivery's on purpose, but alarm delivery was already prefix-based, so the comment was stale.

## Decision

1. **One classifier**, `classifyEnvironment(name)` in `backend/lib/environment-class.ts`, returning `production` or `development`. `isProductionLikeEnvironment(name)` is the boolean form. The three modules delegate to it and keep their exported names.
2. **The token rule.** Normalise the name with `trim()` and `toLowerCase()`. It is `production` when it starts with one of the tokens `staging`, `stage`, `preprod`, `pre-prod`, `prod`, `production`, `prd` and the token is followed by the end of the name, `-`, `_`, `.` or a digit (`prod`, `prod-eu`, `prod2`, `prd_us`, `staging-eu`, `PROD`). Everything else is `development`: `dev`, `test`, `devprod`, `dev-prod`, `nonprod-sandbox`, `reprod`, `pr-123`, the empty string.
3. **Ambiguous names refuse to synth.** A name that starts with `prod`, `prd`, `stag` or `preprod`/`pre-prod` but is not token-anchored (`product-demo`, `prodeu`, `preproduction`, `stager`) throws `EnvironmentClassError`. The message names the fix. The classifier does not guess because both guesses are unsafe: treating a production environment named `prodeu` as dev leaves it ungoverned and paging on dev numbers, and treating a dev environment named `product-demo` as production forces an alarm destination and a blocking governance default on it.
4. **`ENVIRONMENT_CLASS=production|development` overrides the rule** for any name, including an ambiguous one. It is read on every call, not at import. An empty value is unset, and any other value throws. `ALARM_THRESHOLD_PROFILE` still wins for the alarm thresholds alone.
5. **Not covered.** `deploy.sh` (`dev|test` decides whether the post-deploy smoke may be skipped), the `environment !== "prod"` fixture gates and `setGovernanceMode`'s own `prod*` rule ask different questions ("is this dev-like", "is this literally prod") and keep their rules.

## Consequences

- `stage`, `preprod` and `pre-prod` are production for alarm thresholds, as they already were for governance. Their alarms move to the `prod` set.
- `PROD` and ` prod ` are production for governance and thresholds, as they already were for alarm delivery.
- `product-demo` stops being production for alarm delivery and governance. It now fails the synth until `ENVIRONMENT_CLASS` is set, which makes the change visible instead of silent.
- An existing environment with an ambiguous name needs `ENVIRONMENT_CLASS` before its next synth, in `backend/.env`, the shell or the pipeline. Its previous class was production for delivery and governance and development for thresholds. Setting `production` keeps the first two and raises the thresholds to the `prod` set; setting `development` relaxes delivery and the governance default, and a governance default does not rewrite an existing `/citadel/governance/enforce/<env>` value (create-only seed).
- Adding a production token is a one-place edit with one test table (`backend/test/environment-class.test.ts`). The three consumer tests keep a short table each.

## Alternatives considered

- **Prefix-based predicate** (`^(stag(e|ing)|pre-?prod|prod|prd)`). Rejected: it keeps `product-demo` production for every consumer and moves a dev-looking name onto the paging thresholds.
- **Tri-state result with a per-consumer policy** for ambiguous names. Rejected: the same name would still get different answers from different modules, which is the problem being removed.
- **Silent dev default for ambiguous names.** Rejected: a misspelt production name would be ungoverned with no signal.
