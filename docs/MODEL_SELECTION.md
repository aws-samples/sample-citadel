# Configurable Model Selection

Citadel lets operators choose which Bedrock foundation model each part of the
arbiter uses — the Supervisor, the Fabricator, and the intake/extraction
agents — without editing code or redeploying. Model choices are curated in
DynamoDB against a catalog that is discovered from the live Bedrock inventory,
edited through an admin-only UI, and resolved at runtime by a pure,
dependency-free resolver that always falls back to a safe default.

The system is **data-driven**: outside of a single deployment-time seed, no
model id is hardcoded anywhere. The set of valid models lives entirely in the
catalog table, and every runtime decision is validated against it.

## Overview & purpose

- **Per-slot model choice.** Each arbiter role ("slot") — `supervisor`,
  `fabricator`, `intake_agent`, `extraction` — can be pointed at a different
  model, or left on a shared global default.
- **Operator-curated catalog.** A daily sync keeps an inventory of invokable
  foundation models current with what Bedrock exposes in the account/region.
  Operators enable, disable, or deprecate entries; only `enabled` models can be
  selected.
- **Safe by construction.** Resolution is a pure function with a bulletproof
  fallback. A missing config, a malformed catalog row, a disabled model, or any
  read failure returns the caller's previous default rather than raising —
  model configuration can never break agent dispatch. The one exception is
  `strict` data locality in a region the prefix table does not list: there the
  dispatch is refused (see "Unlisted regions").
- **Region-aware.** A chosen model is mapped to a cross-region inference profile
  appropriate to the deployment region, with an optional data-locality policy.

## Architecture & data flow

```
                    ┌───────────────────────────────────────────┐
   Bedrock APIs     │  Catalog sync (model-catalog-sync.ts)     │
   ListFoundation   │  · daily EventBridge schedule (24h)       │
   Models / Infer.  │  · on-demand via syncModelCatalog         │
   Profiles ───────▶│  discover → refresh (preserve status) →   │
                    │  deprecate models Bedrock no longer lists │
                    └───────────────────┬──────────────────────-┘
                                        │ upsert
                                        ▼
                        DynamoDB: citadel-model-catalog-{env}
                                        ▲
                     read (validate)    │    read (list)
                                        │
   Operator UI ─────────────────────────┼─────────────────────────┐
   Model Configuration page             │                         │
   updateModelConfig / setStatus        ▼                         │
                        DynamoDB: citadel-model-config-{env}      │
                                        │                         │
                                        │ read (config + catalog) │
                                        ▼                         ▼
                    Arbiter / Services runtime loaders   ─────────
                    supervisor · fabricator · intake/extraction
                                        │
                                        ▼
                    Pure resolver (model_resolver.py)
                    precedence walk → validate for slot →
                    map to inference-profile id  (else bootstrap fallback)
                                        │
                                        ▼
                    Effective inference-profile id used for Bedrock calls
```

There are three moving parts:

1. **Discovery (write path).** A scheduled Lambda reconciles the catalog table
   against the live Bedrock inventory.
2. **Configuration (write path).** An admin edits resolved defaults and per-slot
   choices through the GraphQL API / UI, which writes the config table after
   validating every referenced model against the catalog.
3. **Resolution (read path).** At runtime each arbiter entry point reads the
   config + catalog, runs the pure resolver, and uses the resulting
   inference-profile id — falling back to its previous default on any miss.

## Data model

Both tables are defined in `backend/lib/backend-stack.ts` with on-demand
billing (`PAY_PER_REQUEST`) and point-in-time recovery enabled.

### `citadel-model-catalog-{env}` — model inventory

Partition key: `modelKey` (a slug derived from the Bedrock model id).

| Field | Type | Notes |
|-------|------|-------|
| `modelKey` | String (PK) | Stable slug, e.g. derived from the base model id |
| `provider` | String | Lowercased provider name (e.g. `anthropic`) |
| `baseModelId` | String | Raw Bedrock model id |
| `status` | String | `enabled` \| `disabled` \| `deprecated` \| `discovered` |
| `modality` | String | `text` \| `embedding` \| `image` \| `other` |
| `invocationMode` | String | `converse` (text) or `invoke_model` |
| `supportsTools` | Boolean | Tool-use capability (from provider overlay) |
| `supportsSystemPrompt` | Boolean | System-prompt capability |
| `supportsStreaming` | Boolean | From the Bedrock API |
| `regionProfiles` | AWSJSON | Map of cross-region prefix → inference-profile id (e.g. `{"us": "...", "global": "..."}`) |
| `discoveredAt` | String | Timestamp first seen by the sync |

### Pricing metadata

Additive fields on the same catalog row, read by the cost-ledger writer (`backend/src/lambda/cost-ledger-writer.ts`, see [EVENTBRIDGE_CATALOG.md](./EVENTBRIDGE_CATALOG.md#cost-ledger-events-consumer-cost-ledger-writer)) to compute per-invocation token cost. The Bedrock `ListFoundationModels` API does not expose pricing, so these fields are populated by the daily sync's price step from the AWS Price List API ([Price List API](#price-list-api), preferred), else the sync's `PLACEHOLDER_PRICING_PER_MILLION` overlay (provider-keyed, mirroring `PROVIDER_CAPABILITIES`) or the deployment-time seed — never by the resolver.

| Field | Type | Notes |
|-------|------|-------|
| `inputPer1kTokens` | Number | Price per 1000 input tokens (not per million) |
| `outputPer1kTokens` | Number | Price per 1000 output tokens (not per million) |
| `currency` | String | ISO 4217 code, e.g. `USD` |
| `pricingSource` | String | `aws_price_list` \| `aws_price_list_stale` \| `placeholder` \| `operator`; `seed` and `synced_default` are legacy values the sync corrects (below) |
| `pricingUpdatedAt` | String | ISO 8601 timestamp of the last pricing write; for an `aws_price_list` price, the run of the sync that read it from the API; an `aws_price_list_stale` row keeps the time of its last confirmed price |

**Merge order: operator > AWS Price List > placeholder.** `model-catalog-sync.ts` prices a row that has no pricing yet from the Price List API when the API prices the model uniquely, else from the provider placeholder. A row whose `pricingSource` is `placeholder` is rewritten from the API when the API prices the model uniquely; otherwise it keeps what it has. A row whose source is `aws_price_list` or `aws_price_list_stale` takes the API's current price when the model matches; when the API answered but the model has no match, several matches or a refused item, the row keeps its last price and its source becomes `aws_price_list_stale`; when the price step failed, the row is not touched. A row with any other usable pricing (all three of `inputPer1kTokens`/`outputPer1kTokens`/`currency` present) keeps its values untouched on every sync: an `operator` price, a priced row with no `pricingSource`, a hand-edited legacy row, a row with an unknown source. The one exception is the correction below. Newly-discovered rows and the deployment seed get `pricingSource: 'aws_price_list'` when the API prices the model (the seed never reads the API, so it always gets `'placeholder'`) and `'placeholder'` otherwise.

**Placeholder prices.** No default price has a dated source. The sync overlay lists the figures per million tokens and stores them divided by 1000 in the per-1k fields (3 and 15 USD per million for `anthropic` are stored as 0.003 and 0.015). Every price the sync or the seed writes carries `pricingSource: 'placeholder'`. The cost-ledger writer copies the source onto each priced ledger row, and the cost API reports a priced row whose source is not `operator` or `aws_price_list` (or is missing) as placeholder priced ([COST_QUERY.md](./COST_QUERY.md)). A model the API does not price uniquely keeps its placeholder and stays flagged.

**One-time correction of old rows (CIT-709).** Until CIT-709 the sync and the seed stored those per-million figures in the per-1k fields, so every cost estimate and budget evaluation from them was 1,000 times too high. The next scheduled sync after the deploy rewrites such a row itself: when `pricingSource` is `synced_default` or `seed` and the three pricing fields equal exactly what the old sync stored for the row's provider, it sets the per-1k figures, `pricingSource: 'placeholder'` and a new `pricingUpdatedAt`. When the API prices the row's model, the rewrite sets the API price directly. The rewrite covers rows Bedrock no longer lists (corrected to the placeholder only; the API is not applied to a deprecated row), and it runs once per row because the new source no longer matches. A row with a legacy source and any other value (edited by hand) and every `operator` row are left alone; the first of those is logged and still reported as placeholder priced. Ledger rows already written keep their recorded costs; they are not recomputed.

**No mutation added this story.** `listModelCatalog` passes pricing fields through verbatim (interface passthrough only — `ModelCatalogEntry` in `model-config-resolver.ts` was extended with the five optional fields above). An operator-facing `updateModelPricing` mutation to edit pricing directly through the GraphQL API is a **deferred follow-up**; until it lands, pricing is set by the Price List step, the seed, the sync overlay, or a direct edit of the catalog row.

#### Price List API

The owner decided on 2026-12-14 that model prices come from the AWS Price List Query API, read by the daily catalog sync. The dated table of CIT-779 (`model-prices.json` and its loader) is removed; nothing in the repo holds a price.

**How the sync prices a model** (`backend/src/lambda/utils/aws-price-list.ts`, `model-price-aliases.ts`, `model-price-step.ts`; called from `model-catalog-sync.ts` after the Bedrock list calls and before any catalog write, so the on-demand `syncModelCatalog` run refreshes prices too):

1. **Read.** `pricing:GetProducts` for the function's own region (`regionCode` equal to the Lambda's `AWS_REGION`) under three service codes: `AmazonBedrock`, `AmazonBedrockFoundationModels` and `AmazonBedrockService`. The Price List endpoint is not in the catalog's region: the API answers only from a few regions, so the client is pinned to `us-east-1` in code and the read is a cross-region call. It is bounded: pages of 100 items, at most 30 calls over all service codes, a 15 second timeout on every call, and a 90 second cap on the whole step (the function's own timeout is 5 minutes). Past a cap the step stops and the Bedrock work finishes. The SDK returns each item as its own lazy JSON string object (`typeof` "object"); the reader takes that or a plain string, refuses any other type, logs how many items it skipped for a wrong type, and fails the step (`unreadable_items`) when the API returned items and it skipped every one.
2. **Join.** The model name Bedrock reports (`modelName`) must equal the item's `model` attribute, ignoring case and surrounding spaces. A model whose name differs in the API has an entry in the repo's alias map, `backend/src/data/model-price-aliases.json` (`{ "modelKey", "model", "variant"? }`; it holds no price). Nothing is matched by similarity: a name that is neither equal nor aliased finds no item.
3. **Which items count.** Only plain on-demand input and output token prices: feature `On-demand Inference`, `inferenceType` exactly `Input tokens` or `Output tokens`. Flex, priority, batch, prompt cache, ultrafast, long-context, provisioned-throughput and customisation items are left out, as are items for other regions.
4. **Standard or global.** For some models the API lists a standard price and a price for the global cross-region profile; a catalog row stores one price per model, whatever profile served the call. The default is the standard price. An alias entry with `"variant": "global"` selects the global one.
5. **Exactly one.** A model is priced only when its input kind and its output kind each have exactly one item for the wanted variant. No item, several items, or one refused item gives no price. The same item from two service codes counts as several.
6. **Strict numbers.** An item's price must be a plain decimal string (digits and one optional point: no sign, exponent, spaces, `NaN` or `Infinity`), in USD alone, with one price dimension and one offer term, in the unit `1K tokens` or `1M tokens`. Anything else is a refused item and the model gets no price. Zero is allowed; a negative number is not. The cost reader applies the same rule to a catalog row: a price that is not a finite number of 0 or more is unusable and the call is written unpriced.

**What a row shows.**

| API answer for the model | Row without an API price | Row with an API price |
|---|---|---|
| One price per kind | `aws_price_list`, the API's per-1k figures, dated to the run | refreshed, `aws_price_list` |
| No item, several items or a refused item | keeps its placeholder (`placeholder`), flagged by the cost API | keeps its last price, `aws_price_list_stale`, reported by the cost API as placeholder priced until a match returns |
| The price step failed | as above, nothing touched | nothing touched |

A model without a price shows the placeholder flag as before. No model shows a guessed number.

**Failure.** An API error, an empty answer, the call cap, the time cap, or an answer whose every item the reader skips fails the price step as a whole. No price row is touched (a new row gets the flagged placeholder), the run publishes no refresh metric, and the reason (`client_error`, `empty`, `call_cap`, `timeout`, `unreadable_items`, `no_region`) is logged and returned in the run's `pricing` summary. The rest of the sync finishes. Each run that read the API publishes `Citadel/CostReconciler ModelPricesRefreshed` (Count: rows priced from the API, dimension `Environment`) after the catalog writes. The alarm `citadel-model-prices-stale` fires when three one-day periods in a row have no such datapoint with a sum of at least 1 ([RUNBOOKS.md](./RUNBOOKS.md#citadel-model-prices-stale)); because missing data breaches, a new alarm stays in ALARM until the first successful run.

**Grant.** The sync role holds `pricing:GetProducts` on `*` and nothing else from `pricing:`. The Price List actions have no resource-level permission and no condition key, so the resource cannot be narrowed; the action is held to the one read the sync calls, and the endpoint region is fixed in code. The cdk-nag acknowledgement is in `backend/lib/backend-stack.ts` and the row is RR-23 in [RISK_REGISTER.md](./RISK_REGISTER.md). `cloudwatch:PutMetricData` is limited to the `Citadel/CostReconciler` namespace.

**First population after a deploy.** No new invoke path exists. Prices appear on the next run of `ModelCatalogSyncRule` (within 24 hours of the previous run) or when an admin runs the `syncModelCatalog` mutation. Check it in the function's log (`[model-catalog-sync] summary:` carries `"pricing":{"status":"ok","priced":<n>,"stale":<n>}`), in the `ModelPricesRefreshed` datapoint, and in the cost API's `placeholderPricedRows` count falling.

**To price a model whose API name differs:** add an alias entry (`modelKey`, the API's `model` value, optionally `variant`) to `backend/src/data/model-price-aliases.json`, run the backend tests, and merge. The file is validated when the sync loads it; an invalid file is logged and read as empty, and the unit test `model-price-aliases.test.ts` fails on an invalid shipped file. To fix a price by hand, set `pricingSource: 'operator'` on the catalog row; the sync never changes an operator price. The map holds 35 entries. 14 are for a catalog name that differs from the API's name only in case, spacing, punctuation or a provider prefix (DeepSeek-R1, DeepSeek-V3.1, Pixtral Large (25.02), GPT 5.4 and 5.5, and the GPT 5.6, 6, 6.1, 6.2 and 6.3 models); `model-price-alias-entries.test.ts` prices each one from that model's real items. 21 are for a model whose API name differs by more (Bedrock's `Llama 3.1 70B Instruct` is `Llama 3.1 70B` in the API), and each has proof in an attribute of the API's items, never in the look of a name: the `usagetype` of the model's one plain on-demand input item and one output item, without the region prefix and the `-input-tokens` or `-output-tokens` ending, is the model id without its provider prefix and its `-vN:N` ending (family, version and size), apart from case and separators; the usagetype may also leave out a trailing `instruct` or `it` of the id (the Llama, Mistral 7B and Mixtral ids: `USW2-Llama3-1-70B-input-tokens`), and the Gemma 3 and Ministral usagetypes keep it (`USW2-Gemma-3-12B-IT-input-tokens`), and the item's `provider` attribute is the id's provider. Those are the Llama 3, 3.1, 3.3 and 4 models, the Gemma 3 models, Magistral Small 2509, Ministral 3B and 8B, Mistral 7B, Mistral Large 2407, Mixtral 8x7B, Voxtral Mini 3B, Nemotron Nano 9B, Qwen3 32B and the two Qwen3 Coder models. `model-price-second-pass.test.ts` prices each from its real items and checks that proof in the items. Eleven models stay without an alias because no attribute of the on-demand items proves them: the three `:128k` Llama ids (no usagetype holds 128k; Bedrock lists two of them as provisioned only and the third with no inference type), Nova 2 Lite (the items say `Nova2.0Lite` and have no provider), Nova 2 Sonic, Mistral Large 2402 (no usagetype holds 2402), Voxtral Small 24B (its on-demand items say `Voxtral-Mini-24B-2507`), Nemotron Nano 12B (the items add the qualifiers VL and BF16), GPT-6 Luna and GPT-6 Sol (their on-demand usagetype names no model) and GLM 5.3. They keep the flagged placeholder price, as do the models with no item at all. A new alias needs the same proof.

**Unpriced policy.** The cost-ledger writer never fabricates a price: a model absent from the catalog, or present without a complete pricing set, produces `priced:false` with null cost fields rather than a guessed value — see [EVENTBRIDGE_CATALOG.md](./EVENTBRIDGE_CATALOG.md#pricing-resolution-per-row) for the full policy.

### `citadel-model-config-{env}` — resolved defaults & overrides

Partition key: `scope` (the platform-wide row uses `scope = "platform"`).

| Field | Type | Notes |
|-------|------|-------|
| `scope` | String (PK) | Defaults to `platform` |
| `globalDefaultKey` | String \| null | Catalog `modelKey` used when no more specific default applies |
| `slotDefaults` | AWSJSON | Map of slot → `modelKey` |
| `orgDefaults` | AWSJSON | Map of slot → `modelKey` (part of the resolution precedence and data model; not editable through the current UI) |
| `agentOverrides` | AWSJSON | Map of agent id → `modelKey` (see [Per-agent scope](#per-agent-and-per-slot-scope)) |
| `localityMode` | String | `off` \| `regional_preferred` \| `strict` |
| `updatedAt` / `updatedBy` | String | Stamped by the resolver on each update |

## Resolution core

The resolution logic is a set of pure, I/O-free modules shared across arbiter
Lambdas via the bundled layer (`arbiter/common/`, mirrored in
`service/agent_intake_single/`): `model_types.py` (value types),
`model_resolver.py` (the selection walk), `model_mapping.py` (item → type
mapping), and `region.py` (prefix helper).

**Precedence.** For a given slot the resolver walks configured layers in order
and takes the first candidate that exists in the catalog, is valid for the
slot, and resolves to a profile:

1. Agent override (when an agent id is supplied) — `agentOverrides[agentId]`
2. Org default for the slot — `orgDefaults[slot]`
3. Slot default — `slotDefaults[slot]`
4. Global default — `globalDefaultKey`
5. **Bootstrap fallback** — the caller-supplied default id (never fails, except under `strict` in an unlisted region, where resolution raises `StrictLocalityUnavailableError`; see "Unlisted regions")

**Validity for a slot.** A candidate must be `enabled`, match the slot's
required `modality`, support tools if the slot requires them, and use the
`converse` invocation mode if required. The `supervisor`, `fabricator`, and
`intake_agent` slots require tools; `extraction` does not; all four require
text + converse.

**Profile mapping & data locality.** The chosen entry is mapped to a concrete
inference-profile id from its `regionProfiles`, keyed by the deployment
region's cross-region prefix:

| `localityMode` | Behavior |
|----------------|----------|
| `off` | Prefer the regional profile, else the `global` profile, else construct `{prefix}.{baseModelId}` by Bedrock convention |
| `regional_preferred` | Same as `off`, but attaches a warning when it has to fall back to global/constructed |
| `strict` | Only a known regional profile is acceptable; if none exists the candidate is rejected and resolution moves on. In a region the table does not list, every candidate is rejected and the dispatch is refused (see "Unlisted regions") |

Cross-region prefixes (`arbiter/common/region.py`, mirrored by `crossRegionPrefix` in `backend/lib/services-stack.ts`; both are tested against `arbiter/common/__tests__/region-prefix-cases.json`):

| Region | Inference-profile prefix |
|--------|--------------------------|
| `us-east-1`, `us-east-2`, `us-west-1`, `us-west-2` | `us` |
| `eu-*` | `eu` |
| `ap-southeast-2` | `au` |
| other `ap-*` | `apac` |
| `me-*` | `me` |
| `ca-*` | `ca` |
| `sa-*` | `sa` |
| `af-*` | `af` |
| anything else, including `us-gov-*`, `us-iso*` and `cn-*` | none (see below) |

**Unlisted regions.** A region the table does not list has no prefix and is never mapped to `us`. Outside `strict`, the resolver uses the catalog entry's `global` profile (scope `global`) and counts a warning; an entry without a `global` profile is rejected, so resolution moves on to the next candidate, and finally to the bootstrap fallback. No `{prefix}.{baseModelId}` id is constructed for such a region. Under `strict` the region is rejected, and so is the bootstrap fallback: a `global.` id can route a prompt out of the region, which `strict` promises not to do, so `resolve_model` counts the refusal and raises `StrictLocalityUnavailableError` (a `RuntimeError`) instead of returning the bootstrap id. This holds for `us-gov-*`, `cn-*` and any other unlisted region, and only when a model-config item exists and sets `strict`; with no config item, or when the config or catalog cannot be read, the mode is unknown and the bootstrap id applies. The refusal is counted as `StrictLocalityRefusal` (same namespace and dimension, `Component` = `resolver`); the supervisor, fabricator, intake and extraction loaders and the eval judge re-raise it instead of returning their fallback, so the supervisor and fabricator Lambdas and the extraction tool fail at import with the error, the intake agent fails on first model use, and the judge fails the invocation. Listed regions, and `off` and `regional_preferred` everywhere, behave as before. The warning is a log line plus one CloudWatch EMF metric, `UnlistedRegionWarning` in namespace `Citadel/Arbiter` with dimension `Component` (`resolver` or `bootstrap_fallback`). `cdk synth` also prints the warning `citadel:unlisted-region-no-inference-prefix` when the stack region is unlisted. `global` profiles can route a prompt to another geography, so a tenant in an unlisted region that must keep prompts in the region should set `strict`.

**Deployment region.** The deployment region (`AWS_REGION`, else `AWS_DEFAULT_REGION`, read by `deployment_region()` in `region.py`) is the only region Citadel calls Bedrock in. Every Bedrock and boto3 client is built from it, no code carries a literal region or a literal default, and a runtime with neither variable set fails with `RegionUnresolvedError` instead of guessing. Under `strict` a region whose prefix is not in the table above is rejected (it is not treated as `us`) and the dispatch is refused; outside `strict` it uses a global profile with a counted warning, as described under "Unlisted regions". `strict` is a geography-level guarantee: `eu.` and `apac.` inference profiles can route to any region in that geography, so strict keeps data inside the geography, not inside the single deployment region. A tenant that needs a different region gets its own deployment in that region.

## GraphQL API

The API is served by `backend/src/lambda/model-config-resolver.ts`, which
dispatches on `event.info.fieldName`. Query fields are open to authenticated
callers; every mutation is admin-gated in the resolver.

```graphql
type Query {
  # Operator-facing model catalog + resolved model-selection config.
  listModelCatalog: [ModelCatalogEntry!]!
  getModelConfig(scope: String): ModelConfig
}

type Mutation {
  # Admin-gated + validated in the resolver.
  updateModelConfig(input: UpdateModelConfigInput!): ModelConfig
  setModelCatalogEntryStatus(modelKey: String!, status: String!): ModelCatalogEntry
  # On-demand catalog sync trigger (admin-gated).
  syncModelCatalog: ModelCatalogSyncResult!
}
```

- **`listModelCatalog`** returns every catalog row.
- **`getModelConfig(scope)`** returns the resolved config for a scope (defaults
  to `platform`); when no row exists it returns a well-formed empty skeleton
  (`localityMode: "off"`, empty maps) rather than null.
- **`updateModelConfig`** accepts `UpdateModelConfigInput` — `scope`,
  `globalDefaultKey`, `slotDefaults` (AWSJSON), and `localityMode`. It merges
  the partial input onto the existing row, and **validates** that every
  referenced `modelKey` exists in the catalog *and* is `enabled` (rejecting
  unknown/disabled models) and that `localityMode` is one of the three allowed
  values. It stamps `updatedAt`/`updatedBy` and emits a model-config-changed
  event.
- **`setModelCatalogEntryStatus`** changes one catalog entry's lifecycle status
  (validated against `enabled`/`disabled`/`deprecated`/`discovered`).
- **`syncModelCatalog`** publishes a `model.catalog.sync_requested` event onto
  the custom agent bus (source `citadel.backend`) and returns
  `{ triggered, message }`. It never invokes the sync Lambda directly — an
  event-pattern rule routes the event (see [Catalog sync](#catalog-sync)).

Admin gating uses `isAdminFromEvent`; non-admin callers receive an error.
Mutations emit EventBridge events for auditability (a model-config-changed
event on config/status changes, and a catalog-synced summary from the sync
Lambda).

## Operator UI

The **Model Configuration** page (`frontend/src/pages/ModelConfiguration.tsx`)
is admin-only — non-admins see an "Administrator access required" notice. Data
is loaded by the `useModelConfig` hook (catalog + `platform` config on mount,
with an explicit `refresh`), and mutations go through
`frontend/src/services/modelConfigService.ts`, which parses the AWSJSON map
fields on read and stringifies `slotDefaults` on write.

The page has two areas:

- **Defaults** — a **Global default** dropdown (populated only with `enabled`
  entries), **Per-slot defaults** for `intake_agent`, `extraction`,
  `supervisor`, `fabricator`, and `fabricated_agent_default` (each with a "Use
  global default" option that clears the slot), and a **Data locality** selector
  (`off` / `regional_preferred` / `strict`).
- **Model Catalog** — a table of every entry (model, provider, capabilities,
  region count, status) with a per-row **Status** dropdown
  (`enabled`/`disabled`/`deprecated`).

Two header actions: **Model Sync** triggers `syncModelCatalog` (new models
appear after the sync completes — use Refresh a few seconds later), and
**Refresh** re-fetches the catalog and config. Each mutation shows a success or
error toast.

A separate catalog-backed control, `ModelOverrideSelect.tsx`, edits a
per-agent-binding model override (see below). It stores a catalog `modelKey` or
an empty value meaning "use the platform default", and preserves any legacy
free-text value as a "Current: …" option so editing a binding never silently
drops it.

## Per-agent and per-slot scope

Each arbiter entry point resolves its slot at cold start via a small,
non-pure I/O loader (`model_config_loader.py`) that reads the
`MODEL_CONFIG_TABLE` and `MODEL_CATALOG_TABLE` env vars, fetches the `platform`
config row plus the catalog, and delegates to the pure resolver:

| Slot | Where | Requires tools |
|------|-------|----------------|
| `supervisor` | `arbiter/supervisor/index.py` (`MODEL_ID`) | yes |
| `fabricator` | `arbiter/fabricator/index.py` (`FABRICATOR_MODEL_ID`) | yes |
| `intake_agent` | `service/agent_intake_single` (`load_intake_model_id`) | yes |
| `extraction` | `service/agent_intake_single` (`load_extraction_model_id`) | no |

Each loader is handed a **bootstrap fallback** model id by its caller (a
default built at the call site by `bootstrap_model_id(region, baseModelId)`)
and returns that fallback on any failure, logging a warning — it does not raise
for an I/O or data failure. For a listed region the id is `{prefix}.{baseModelId}`. For an unlisted region
it is `global.{baseModelId}` with a counted warning, never `us.`. The callers
build the id at import, before they read the data-locality mode, so the builder
cannot refuse. The refusal sits where the id would be used: under `strict` in an
unlisted region the loaders raise `StrictLocalityUnavailableError` and count
`StrictLocalityRefusal`, and the `global.` id is returned only outside `strict`
(or when no config item says `strict`).

The supervisor and fabricator loaders read the catalog through the bounded
shared paginator (`common.dynamo_pagination.paginate_pages`), so they see every
row however many 1 MB scan pages the table spans. A failure on any page, or a
scan that does not end within the page cap, returns the fallback; a partial
catalog is never resolved against. The supervisor's per-agent override read
(`resolve_agent_override`) follows every page the same way and returns `None`
on a failed page or a hit page cap.

The intake runtime loaders (`load_intake_model_id`, `load_extraction_model_id`)
follow every scan page with the same rule: identical scan arguments on each
page, and a failure on any page or a hit page cap returns the fallback. The
intake container image is built from `service/agent_intake_single/` alone, so
`common.dynamo_pagination` is not in it and the loader carries its own short
loop (`_scan_all_items` in `service/agent_intake_single/model_config_loader.py`).

**Per-agent binding override.** In addition to slot defaults, the Supervisor
reads a per-binding `modelOverride` (a `String` on the agent binding — see
`UpdateRegistryAgentBindingInput` in the schema, edited via
`ModelOverrideSelect`). At dispatch it resolves that catalog key to a concrete
inference-profile id (`resolve_agent_override`) and forwards it in the worker
dispatch payload. This path is a no-op unless a binding actually sets
`modelOverride` and the key resolves against an `enabled` catalog entry, and any
resolution failure is swallowed so a bad override can never break dispatch.

**Per-node workflow override.** A workflow node's
`configuration.modelOverride` gets the same enabled-catalog check as a binding
override (`backend/src/utils/model-catalog.ts`). `createWorkflow` and
`updateWorkflow` reject a new or changed node override that is unknown or not
`enabled` (unchanged stored values are grandfathered), `publishWorkflow`
checks every node, and each error names the node. At dispatch the worker
(`arbiter/workerWrapper/index.py`) looks the override up in the catalog (by
`modelKey` or inference-profile id) and refuses an unknown or non-`enabled`
model fail-closed with a `CredentialRefusal` (`MODEL_NOT_ENABLED`, or
`MODEL_CATALOG_UNAVAILABLE` when the catalog cannot be read), before any
credential vend or subprocess spawn. Both checks are skipped when
`MODEL_CATALOG_TABLE` is not configured.

**Vend-time check for declared models.** An agent's `requiredPermissions.models`
is checked against the catalog again each time the credential vender mints its
role (`backend/src/lambda/agent-credential-vender.ts`), because a model can be
disabled after the agent was approved. Each declared id must match a strict
pattern (letters, digits, `.`, `_`, `:` and `-`; no `*`, `?`, `/` or ARN), and
its catalog row (keyed by `modelKey`) must exist, carry the same `baseModelId`,
and have status `enabled`. The Bedrock resource ARNs (foundation-model and the
row's inference profiles) are built from that row only. A caller-supplied
`modelResources` list is discarded. The vend fails closed with
`{credentials: null, error}`:

| Condition | Result |
| --- | --- |
| Invalid or wildcard model id | Refused, not retryable |
| Missing, non-`enabled` or mismatched catalog row | Refused with `MODEL_NOT_ENABLED`, not retryable |
| `MODEL_CATALOG_TABLE` unset on the vender | Refused, not retryable |
| Catalog read error | Refused with `retryable: true` |

Unlike the workflow `modelOverride` check above, an unset `MODEL_CATALOG_TABLE`
does not skip the check for the vender. The worker turns any vender error into
a `CredentialRefusal`, so the agent subprocess is never spawned.

> Note: the config table's `agentOverrides` map and `orgDefaults` map are part
> of the resolver's precedence chain and data model, but the current per-slot
> loaders resolve without passing an agent id and the operator UI's update path
> does not edit those two maps — so the active override mechanism today is the
> per-binding `modelOverride` field described above.

## Catalog sync

The sync Lambda (`backend/src/lambda/model-catalog-sync.ts`) keeps the catalog
current with the live Bedrock inventory. It is entirely data-driven — it
contains no model-id or model-family literals — and layers tool/system-prompt/
Converse capability onto the API-derived fields via a small overlay keyed by
**provider name** with a conservative default.

Each run:

1. Lists foundation models (`ListFoundationModels`) and inference profiles
   (`ListInferenceProfiles`, paginated) and builds a `baseModelId → {prefix →
   inferenceProfileId}` map.
2. **Upserts** each live model: brand-new entries are written with status
   `discovered`; known entries have their API-derived metadata refreshed while
   **preserving the operator-owned `status`**.
3. **Deprecates** catalog entries Bedrock no longer returns (status →
   `deprecated`).
4. Emits a summary event (`{ discovered, updated, deprecated, total, syncedAt }`).

**Triggers** (wired in `backend/lib/backend-stack.ts`):

- **Scheduled** — `ModelCatalogSyncRule`, a daily EventBridge schedule
  (`rate(24 hours)`).
- **On-demand** — the `syncModelCatalog` mutation publishes
  `model.catalog.sync_requested` onto the `citadel-agents-{env}` bus;
  `ModelCatalogSyncRequestRule` (an event-pattern rule) routes it to the *same*
  Lambda. EventBridge invokes the target via the rule's managed permission — the
  resolver holds no `lambda:InvokeFunction` grant.

**Permissions.** The sync function is granted read-only Bedrock discovery
(`ListFoundationModels`, `ListInferenceProfiles`, `GetFoundationModel`,
`GetInferenceProfile`), read/write on the catalog table, put-events on the
bus, `pricing:GetProducts` and `cloudwatch:PutMetricData` limited to the
`Citadel/CostReconciler` namespace. The Bedrock and pricing actions are on `*`
(account/region-level enumeration and public price reads, with a documented
cdk-nag suppression) and are strictly read-only — the sync never mutates
Bedrock.

**Seed baseline.** A CloudFormation custom resource
(`backend/src/lambda/seed-model-catalog/index.ts`) writes one baseline catalog
entry (the seed `modelKey` `anthropic-claude-sonnet-5`, `enabled`) and one
`platform` config row on deploy. Both writes are conditional
(`attribute_not_exists`), so a redeploy never clobbers operator edits. This
seed file is the single sanctioned place a concrete model id appears.

## Operational notes

- **Fallback is total.** If the tables are empty, unreachable, or misconfigured,
  every arbiter slot keeps running on its caller-supplied bootstrap default.
  Nothing about model configuration is on the critical path for dispatch.
- **Cold-start reads.** Each loader performs one config `GetItem` + one catalog
  `Scan` per Lambda container (the supervisor, fabricator and intake loaders
  follow every scan page); TTL caching can be layered on later without changing the
  contract.
- **Least privilege.** The Supervisor (`arbiter-stack.ts`) and the intake
  runtime (`services-stack.ts`) receive **read-only** grants on both tables; only
  the resolver and the sync Lambda write.
- **IAM scope of model invoke.** The roles that call a model (the Supervisor,
  Fabricator, worker and eval judge in `arbiter-stack.ts`, and the intake runtime
  in `services-stack.ts`) hold `bedrock:InvokeModel` and
  `InvokeModelWithResponseStream` only on `anthropic.claude-*` and `amazon.*`
  foundation models (any region, because a cross-region inference profile routes
  to the model in other regions) and on this account's inference profiles. None
  holds `Resource: *` (CIT-689). A model of another vendor that is `enabled` in
  the catalog is refused by IAM until its prefix is added to those statements.
- **Only `enabled` models are selectable.** The UI populates dropdowns from
  `enabled` entries and the resolver rejects non-`enabled` candidates; the
  `discovered` status is applied by the sync and is not offered in the UI status
  dropdown.
- **Regions.** Choose `localityMode: strict` to guarantee an in-region
  inference profile (candidates without one are rejected); `off` /
  `regional_preferred` allow global or constructed profiles. In a region the
  prefix table does not list, `strict` rejects every candidate and refuses the dispatch (the bootstrap
  fallback is not used, so no prompt leaves the region), and the other modes use
  the entry's global profile with a counted warning.

## Source map

| Concern | File(s) |
|---------|---------|
| GraphQL resolver | `backend/src/lambda/model-config-resolver.ts` |
| Catalog sync | `backend/src/lambda/model-catalog-sync.ts` |
| Seed baseline | `backend/src/lambda/seed-model-catalog/index.ts` |
| Tables, sync schedule/rules | `backend/lib/backend-stack.ts` |
| Supervisor grants | `backend/lib/arbiter-stack.ts` |
| Intake grants | `backend/lib/services-stack.ts` |
| Resolution core (pure) | `arbiter/common/model_resolver.py`, `model_types.py`, `model_mapping.py`, `region.py` |
| Runtime loaders | `arbiter/supervisor/model_config_loader.py`, `arbiter/fabricator/model_config_loader.py`, `service/agent_intake_single/model_config_loader.py` |
| Operator UI | `frontend/src/pages/ModelConfiguration.tsx`, `frontend/src/components/ModelOverrideSelect.tsx`, `frontend/src/hooks/useModelConfig.ts`, `frontend/src/services/modelConfigService.ts` |
