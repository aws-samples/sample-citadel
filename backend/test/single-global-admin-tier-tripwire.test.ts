/**
 * TRIPWIRE — pins the TWO-TIER admin model (CIT-567 slice 2, RR-08 in
 * docs/RISK_REGISTER.md, ADR docs/adr/0003-org-admin-tier.md).
 *
 * HISTORY. Until slice 2 there was exactly one, org-blind admin tier: the
 * Cognito group `admin`. `assignUserRole` / `removeUserRole` and the other
 * user-management mutations performed no org confinement, and every org gate
 * (`assertRowOrg` ...) lets an admin through, so a tenant could not get
 * self-service administration without cross-tenant power. This file used to
 * pin "exactly one global tier" so that an org-scoped tier could not appear by
 * accident. Slice 2 introduces the org-scoped tier on purpose, and this file
 * now pins its shape so it cannot be widened by accident:
 *
 *   - `admin`     PLATFORM admin. `isAdminFromEvent` keeps meaning exactly
 *                 this (exact match on the group "admin"), so every one of the
 *                 ~85 existing bypass sites is unchanged.
 *   - `org-admin` ORGANISATION admin. `isOrgAdminFromEvent` (exact match).
 *                 It is NOT an admin to `isAdminFromEvent`, `assertRowOrg`,
 *                 `canCallerSeeRow`, `resolveScopedOrgFromEvent` or
 *                 `hasPermission`'s bypass; it holds a small, documented
 *                 permission set. Its organisation is the membership-derived
 *                 `custom:organization` claim, and the user-management and
 *                 organisation resolvers confine it to that organisation via
 *                 `assertCallerMayAdministerOrg` (the target's organisation is
 *                 read from the TARGET's UserOrgMembership row, never from
 *                 client input), refuse it any grant or removal of `admin` or
 *                 `org-admin`, any self role change and any cross-organisation
 *                 move, all before the first Cognito or DynamoDB write.
 *
 * `setPromotionPolicy(orgId, ...)` is confined for EVERY caller by
 * `requireCallerOrgMatches` (decision c5c8429a, P6 below); that control does
 * not rely on the tier model and an org-admin cannot reopen it.
 *
 * WHAT TO DO WHEN THIS TEST FAILS
 * Do NOT simply update the pinned expectations. A failure means the tier model
 * changed. Before changing a pin:
 *   (a) re-read docs/adr/0003-org-admin-tier.md and update its call-site table
 *       (a: confined, b: platform-only, c: cross-org bypasses left for
 *       CIT-567 slice 3);
 *   (b) keep the confinement of every user-management mutation and of
 *       updateTagPolicy: own organisation only, nothing at or above org-admin;
 *   (c) keep P6 (promotion-policy confinement).
 *
 * WHAT IS PINNED, AND WHY THESE ARTEFACTS
 *   P1. The set of Cognito groups declared in the CDK (synthesized
 *       CloudFormation template, read from `cdk.out/citadel-backend-<env>
 *       .template.json` rather than instantiating BackendStack in-process
 *       — see the import block below for why — NOT source text, so it is
 *       resilient to renames of construct ids, formatting, refactors). The
 *       declared group set is the entire role-tier universe, because
 *       `AdminAddUserToGroupCommand` can only add users to groups that exist.
 *       Exact set equality: ADDING or RENAMING a group fires. The admin-like
 *       names are exactly {admin, org-admin}.
 *   P2. No runtime group provisioning: no production source references
 *       the Cognito `CreateGroupCommand` SDK symbol. Dynamically minting
 *       per-org groups (e.g. `admin-{orgId}`) is the one way to introduce
 *       further tiers WITHOUT touching the CDK group set.
 *   P3. The two derivations (backend/src/utils/auth-event.ts and
 *       backend/src/utils/auth.ts) are exact-match: only the flat literal
 *       "admin" is a platform admin, only the flat literal "org-admin" is an
 *       org admin; qualified, case-folded or padded variants are neither;
 *       `custom:organization` plays no part in either derivation; an org-admin
 *       gets no row-gate bypass. Asserted behaviourally.
 *   P4. The role vocabulary of `hasPermission` (backend/src/utils/auth.ts),
 *       extracted via TypeScript AST, not regex: keys are exactly
 *       {architect, developer, org-admin, project_manager}; `org-admin` holds
 *       exactly the documented own-organisation subset and no wildcard; the
 *       flat "admin" role remains a bypass for ALL permissions.
 *   P5. The user pool's custom attribute schema is exactly
 *       {role, organization}. A tier modeled as a NEW attribute fires here.
 *   P6. Promotion-policy reads and writes are confined to the caller's org.
 *   P7. The user-management mutations resolve the caller's scope and refuse
 *       an org-admin before their first write (static order check).
 *
 * WHAT THIS TRIPWIRE DOES **NOT** CATCH (known, accepted residual risk)
 *   - Delegating the EXISTING global `admin` group to tenant staff (an
 *     operator adding a customer's employee to `admin`): a cross-tenant power
 *     with zero code change, invisible to any code-level tripwire. That is an
 *     operational control. Use `org-admin` for tenant staff.
 *   - The platform admin's cross-organisation bypasses (the ADR's group (c)),
 *     which stay until CIT-567 slice 3.
 *   - Out-of-band group creation (AWS console, CLI `cognito-idp
 *     create-group`) — no artefact in this repo changes.
 *   - An org-scoped authorization scheme built in a brand-new module that
 *     never touches the pinned artefacts.
 */

import * as path from "path";
import * as fs from "fs";
import * as ts from "typescript";
import { loadTemplate } from "../scripts/split-gates/template-utils";
import type { CfnResource } from "../scripts/split-gates/types";
import { guardCdkOutInCi } from "./helpers/cdk-out-guard";

import {
  isAdminFromEvent,
  deriveRoles,
  canCallerSeeRow,
  CrossOrgAccessError,
} from "../src/utils/auth-event";
import { assertRowOrg } from "../src/utils/row-org-access";
import {
  hasPermission,
  createAuthContext,
  isOrgAdminFromEvent,
  assertCallerMayAdministerOrg,
} from "../src/utils/auth";

// P1/P5 read the SYNTHESIZED backend template from cdk.out instead of
// instantiating BackendStack in-process (finding: CannotFindAsset in CI —
// BackendStack's SeedOrganizationsFunction resolves its Lambda asset via
// `resolveBackendSrcDir(__dirname)` in lib/backend-stack.ts; CI's jest cwd
// has no such guarantee and the asset staging step fails before synth ever
// reaches the Cognito resources). This mirrors the established approach in
// schema-resolver-parity-guard.test.ts / duplicate-alarm-name-guard.test.ts:
// read `cdk.out/citadel-backend-<env>.template.json`, produced by the
// Backend Build + Synth CI job and downloaded as an artifact before Backend
// Tests runs. `SPLIT_GATES_ENV` defaults to "dev" for local runs and is set
// to "test" in CI (ci.yml) to match how that artifact was synthesized.
//
// Env-agnosticism: verified by diffing a `citadel-backend-dev` and
// `citadel-backend-test` synth — the Cognito UserPoolGroup set and the user
// pool's custom attribute schema are byte-identical across environments (no
// account/region/env token ever appears in a GroupName or a Schema entry's
// Name), so no normalization is needed for P1/P5, unlike stateful resources
// such as S3 BucketName (see template-utils.ts's ENV_DERIVED_KEYS) which
// legitimately embed env/account/region and DO require it.
const ENV = process.env.SPLIT_GATES_ENV ?? "dev";
const BACKEND_TEMPLATE_PATH = path.resolve(
  __dirname,
  "..",
  "cdk.out",
  `citadel-backend-${ENV}.template.json`,
);
const backendTemplateExists = fs.existsSync(BACKEND_TEMPLATE_PATH);

/**
 * Throws a loud, self-explanatory failure. Jest's `expect` has no message
 * parameter; a future engineer hitting this must get the full story in the
 * failure output, not just a set diff.
 */
function tripwire(condition: boolean, detail: string): void {
  if (!condition) {
    throw new Error(
      `TRIPWIRE FIRED — two-tier admin model changed (CIT-567 / RR-08).\n` +
        `${detail}\n` +
        `The admin tier model is {admin: platform, org-admin: one organisation}. A change to it is a ` +
        `change to who can act across tenants. Before updating this test, you MUST: (1) keep every ` +
        `user-management mutation and updateTagPolicy confined to the caller's own organisation for ` +
        `an org-admin, with nothing granted or removed at or above org-admin (user-management-resolver.ts, ` +
        `organization-resolver.ts); (2) keep the caller-org check on setPromotionPolicy (P6); (3) update ` +
        `docs/adr/0003-org-admin-tier.md's call-site table for any isAdminFromEvent / ` +
        `roles.includes("admin") bypass you add or change. See the header comment of ` +
        `backend/test/single-global-admin-tier-tripwire.test.ts. Do NOT simply update the expected values.`,
    );
  }
}

/** The complete, pinned role-tier universe: exactly two entries are admin tiers. */
const PINNED_GROUP_NAMES = [
  "admin",
  "architect",
  "developer",
  "org-admin",
  "project_manager",
];

/** The own-organisation permission subset an org-admin holds, and no more. */
const ORG_ADMIN_PERMISSIONS = [
  "org:approval-settings:write",
  "org:governance:read",
  "org:promotion-policy:write",
  "org:settings:write",
  "org:users:manage",
  "org:users:read",
];

/** Plausible spellings of an org-scoped/per-tenant admin variant. Used as a
 * behavioural battery against the derivation functions — none may be treated
 * as a PLATFORM admin (`isAdminFromEvent`), and none may grant any mapped
 * permission through `custom:role`. Exactly one of them, "org-admin", is the
 * real org-admin tier: it is accepted by `isOrgAdminFromEvent` (below) and by
 * nothing else in this list. */
const ORG_SCOPED_ADMIN_VARIANTS = [
  "org_admin",
  "org-admin",
  "orgAdmin",
  "tenant_admin",
  "tenant-admin",
  "admin:org-123",
  "org-123:admin",
  "admin-org-123",
  "org-123-admin",
  "admin/org-123",
  "admin_org123",
  "ADMIN", // case-loosening of the exact match would also break the pin
  "Admin",
];

/** Representative permissions spanning every mapped role plus admin-only
 * governance actions (admin reaches these only via the global bypass). */
const SAMPLE_PERMISSIONS = [
  "project:create",
  "project:read",
  "project:update",
  "adr:reopen",
  "spec:approve",
  "eval:approve",
  "release:promote",
  "tool:approve",
  "user:role:assign", // unmapped — admin-bypass-only territory
  "promotion-policy:write", // unmapped — admin-bypass-only territory
];

function eventWithGroups(
  groups: string[] | string,
  extra?: Record<string, unknown>,
) {
  return { identity: { "cognito:groups": groups, ...(extra || {}) } };
}

function eventWithClaimRole(role: string, extra?: Record<string, unknown>) {
  return { identity: { "custom:role": role, ...(extra || {}) } };
}

describe("single-global-admin tripwire (finding 59e5a79c)", () => {
  // ————————————————————————————————————————————————————————————————————
  // P1 + P5 — CDK: the Cognito group universe and custom attribute schema
  // ————————————————————————————————————————————————————————————————————
  describe("P1/P5 — CDK-declared Cognito role universe", () => {
    if (!backendTemplateExists) {
      guardCdkOutInCi(
        `citadel-backend-${ENV}.template.json`,
        `cd backend && npm run build:lambda && npx cdk synth citadel-backend-${ENV} --quiet`,
      );
      it.skip(`skipped: cdk.out/citadel-backend-${ENV}.template.json missing (run cdk synth first)`, () => {});
      return;
    }

    const template = loadTemplate(BACKEND_TEMPLATE_PATH);

    function resourcesOfType(type: string): Record<string, CfnResource> {
      const out: Record<string, CfnResource> = {};
      for (const [logicalId, res] of Object.entries(template.Resources)) {
        if (res.Type === type) out[logicalId] = res;
      }
      return out;
    }

    test("P1: declared Cognito groups are EXACTLY {admin, architect, developer, org-admin, project_manager}", () => {
      const groups = resourcesOfType("AWS::Cognito::UserPoolGroup");
      const names = Object.values(groups)
        .map((g) => g.Properties?.GroupName as string)
        .sort();

      const added = names.filter((n) => !PINNED_GROUP_NAMES.includes(n));
      const removed = PINNED_GROUP_NAMES.filter((n) => !names.includes(n));

      tripwire(
        added.length === 0,
        `New Cognito group(s) declared in the CDK: ${JSON.stringify(added)}. ` +
          `The declared group set is the entire role-tier universe (admin tiers are derived solely from ` +
          `membership in the groups "admin" and "org-admin", and AdminAddUserToGroup can only target ` +
          `existing groups). A new group — especially an org-qualified admin variant — means the tier ` +
          `model is changing again.`,
      );
      tripwire(
        removed.length === 0,
        `Pinned Cognito group(s) disappeared or were renamed: ${JSON.stringify(removed)}. ` +
          `Renaming does not satisfy this pin by design — a rename of the admin tier must force ` +
          `re-evaluation of the org-confinement gaps listed in the header comment.`,
      );
      expect(names).toEqual(PINNED_GROUP_NAMES);
    });

    test("P1: exactly TWO admin-like groups, the flat literals 'admin' (platform) and 'org-admin' (organisation)", () => {
      const groups = resourcesOfType("AWS::Cognito::UserPoolGroup");
      const names = Object.values(groups).map(
        (g) => g.Properties?.GroupName as string,
      );

      const adminLike = names.filter((n) => /admin/i.test(n)).sort();
      tripwire(
        JSON.stringify(adminLike) === JSON.stringify(["admin", "org-admin"]),
        `Admin-like Cognito group names found: ${JSON.stringify(adminLike)} — expected exactly ` +
          `["admin","org-admin"]. A per-tenant admin group (e.g. "admin:{orgId}") or a third tier ` +
          `means the tier model is changing again.`,
      );
    });

    test("P1: org-admin has a lower precedence (higher number) than admin, so admin outranks it", () => {
      const groups = Object.values(
        resourcesOfType("AWS::Cognito::UserPoolGroup"),
      );
      const precedence = (name: string): number | undefined =>
        groups.find((g) => g.Properties?.GroupName === name)?.Properties
          ?.Precedence as number | undefined;
      const admin = precedence("admin");
      const orgAdmin = precedence("org-admin");
      tripwire(
        typeof admin === "number" &&
          typeof orgAdmin === "number" &&
          admin < orgAdmin,
        `Group precedence must rank admin (${admin}) ahead of org-admin (${orgAdmin}): lower number wins.`,
      );
    });

    test("P5: user pool custom attributes are EXACTLY {role, organization} — no new org/tier dimension", () => {
      const pools = resourcesOfType("AWS::Cognito::UserPool");
      const ids = Object.keys(pools);
      expect(ids.length).toBe(1);

      type SchemaEntry = { Name: string; AttributeDataType?: string };
      const schema: SchemaEntry[] =
        (pools[ids[0]].Properties?.Schema as SchemaEntry[]) || [];
      // Custom attributes are the schema entries that are not standard
      // Cognito attribute names (standard ones: email, given_name, ...).
      const STANDARD = new Set([
        "address",
        "birthdate",
        "email",
        "family_name",
        "gender",
        "given_name",
        "locale",
        "middle_name",
        "name",
        "nickname",
        "phone_number",
        "picture",
        "preferred_username",
        "profile",
        "updated_at",
        "website",
        "zoneinfo",
        "sub",
      ]);
      const customNames = schema
        .map((s) => s.Name)
        .filter((n) => !STANDARD.has(n))
        .sort();

      tripwire(
        JSON.stringify(customNames) ===
          JSON.stringify(["organization", "role"]),
        `User pool custom attributes changed: ${JSON.stringify(customNames)} — expected exactly ` +
          `["organization","role"]. A new custom attribute (e.g. "org_role", "admin_orgs") is the ` +
          `attribute-shaped way an org-scoped admin tier could be smuggled in. NOTE: per finding ` +
          `7aa877f8, custom attributes are client-writable and must NEVER carry authorization anyway.`,
      );
    });
  });

  // ————————————————————————————————————————————————————————————————————
  // P2 — no runtime group provisioning anywhere in production source
  // ————————————————————————————————————————————————————————————————————
  describe("P2 — no dynamic Cognito group creation in production code", () => {
    test("no production source references CreateGroupCommand (per-org groups cannot be minted at runtime)", () => {
      const roots = [
        path.resolve(__dirname, "../src"),
        path.resolve(__dirname, "../lib"),
      ];
      const offenders: string[] = [];

      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (
              entry.name === "node_modules" ||
              entry.name === "__tests__" ||
              entry.name === "dist" ||
              entry.name === "cdk.out"
            ) {
              continue;
            }
            walk(full);
          } else if (
            entry.isFile() &&
            entry.name.endsWith(".ts") &&
            !entry.name.endsWith(".d.ts") &&
            !entry.name.endsWith(".test.ts") &&
            !entry.name.endsWith(".spec.ts")
          ) {
            const content = fs.readFileSync(full, "utf8");
            if (/\bCreateGroupCommand\b/.test(content)) {
              offenders.push(
                path.relative(path.resolve(__dirname, ".."), full),
              );
            }
          }
        }
      };
      roots.forEach(walk);

      tripwire(
        offenders.length === 0,
        `Production source now references the Cognito CreateGroupCommand SDK symbol: ` +
          `${JSON.stringify(offenders)}. Runtime group creation is the way per-org admin groups ` +
          `(e.g. "admin-{orgId}") appear WITHOUT changing the CDK-declared group set — the P1 pin ` +
          `cannot see it, which is exactly why this scan exists.`,
      );
    });
  });

  // ————————————————————————————————————————————————————————————————————
  // P3 — both derivations are exact-match; the org-admin gets no row bypass
  // ————————————————————————————————————————————————————————————————————
  describe("P3 — admin derivations are exact-match on the flat 'admin' and 'org-admin' groups", () => {
    test("exact group 'admin' IS a platform admin, in both array and comma-separated claim shapes", () => {
      expect(isAdminFromEvent(eventWithGroups(["admin"]))).toBe(true);
      expect(isAdminFromEvent(eventWithGroups("developer, admin"))).toBe(true);
      expect(
        isAdminFromEvent({
          identity: { claims: { "cognito:groups": ["admin"] } },
        }),
      ).toBe(true);
    });

    test("exact group 'org-admin' IS an org admin, in both array and comma-separated claim shapes", () => {
      expect(isOrgAdminFromEvent(eventWithGroups(["org-admin"]))).toBe(true);
      expect(isOrgAdminFromEvent(eventWithGroups("developer, org-admin"))).toBe(
        true,
      );
      expect(
        isOrgAdminFromEvent({
          identity: { claims: { "cognito:groups": ["org-admin"] } },
        }),
      ).toBe(true);
    });

    test("an org-admin is NOT a platform admin, and a platform admin is not (by group) an org-admin", () => {
      tripwire(
        isAdminFromEvent(eventWithGroups(["org-admin"])) === false,
        "isAdminFromEvent now treats the group 'org-admin' as a platform admin: every cross-org bypass site opens to tenant staff.",
      );
      expect(isOrgAdminFromEvent(eventWithGroups(["admin"]))).toBe(false);
      expect(deriveRoles(eventWithGroups(["org-admin"]))).toEqual([
        "org-admin",
      ]);
    });

    test("the caller's custom:organization plays NO part in either derivation (the organisation is applied by the confinement helper, not the derivation)", () => {
      expect(
        isAdminFromEvent(
          eventWithGroups(["admin"], { "custom:organization": "org-1" }),
        ),
      ).toBe(true);
      expect(
        isOrgAdminFromEvent(
          eventWithGroups(["org-admin"], { "custom:organization": "org-1" }),
        ),
      ).toBe(true);
      // An org attribute alone (or with a forged custom:role) grants nothing.
      for (const role of ["admin", "org-admin"]) {
        const e = eventWithClaimRole(role, { "custom:organization": "org-1" });
        expect(isAdminFromEvent(e)).toBe(false);
        expect(isOrgAdminFromEvent(e)).toBe(false);
      }
    });

    test.each(ORG_SCOPED_ADMIN_VARIANTS)(
      "variant %j in cognito:groups is NOT a platform admin and derives no 'admin' role",
      (variant) => {
        tripwire(
          isAdminFromEvent(eventWithGroups([variant])) === false,
          `isAdminFromEvent now treats the group ${JSON.stringify(variant)} as platform admin. The derivation ` +
            `is exact-match on the single flat literal "admin"; recognising an org-qualified or ` +
            `loosened variant opens every cross-org bypass to it.`,
        );
        tripwire(
          isAdminFromEvent(eventWithGroups(`developer, ${variant}`)) === false,
          `isAdminFromEvent (comma-separated shape) now treats ${JSON.stringify(variant)} as platform admin.`,
        );
        tripwire(
          !deriveRoles(eventWithGroups([variant])).includes("admin"),
          `deriveRoles now folds the group ${JSON.stringify(variant)} into the 'admin' role.`,
        );
      },
    );

    test.each(ORG_SCOPED_ADMIN_VARIANTS.filter((v) => v !== "org-admin"))(
      "variant %j in cognito:groups is NOT an org-admin either (exact match, accepted only as the literal 'org-admin')",
      (variant) => {
        tripwire(
          isOrgAdminFromEvent(eventWithGroups([variant])) === false,
          `isOrgAdminFromEvent now treats the group ${JSON.stringify(variant)} as org-admin.`,
        );
        tripwire(
          isOrgAdminFromEvent(eventWithGroups(`developer, ${variant}`)) ===
            false,
          `isOrgAdminFromEvent (comma-separated shape) now treats ${JSON.stringify(variant)} as org-admin.`,
        );
      },
    );

    test.each([
      "Org-Admin",
      "ORG-ADMIN",
      " org-admin",
      "org-admin ",
      "org-admin:org-123",
      "org-admin-org-123",
    ])("near-miss %j of the org-admin literal is neither tier", (variant) => {
      // Padding inside a comma-separated claim is trimmed by readGroups by
      // design, so only the array shape is asserted for padded variants.
      expect(isOrgAdminFromEvent(eventWithGroups([variant]))).toBe(false);
      expect(isAdminFromEvent(eventWithGroups([variant]))).toBe(false);
    });

    test.each(ORG_SCOPED_ADMIN_VARIANTS)(
      "custom:role claim %j derives no role and grants ZERO mapped permissions (custom:role is never authorization)",
      (variant) => {
        const roles = deriveRoles(eventWithClaimRole(variant));
        tripwire(
          !roles.includes("admin") && !roles.includes("org-admin"),
          `deriveRoles now maps custom:role=${JSON.stringify(variant)} to an admin tier.`,
        );
        const ctx = createAuthContext(eventWithClaimRole(variant));
        for (const permission of [
          ...SAMPLE_PERMISSIONS,
          ...ORG_ADMIN_PERMISSIONS,
        ]) {
          tripwire(
            hasPermission(ctx, permission) === false,
            `hasPermission grants ${JSON.stringify(permission)} to custom:role ${JSON.stringify(variant)}.`,
          );
        }
      },
    );

    test("the flat 'admin' role bypasses ALL permissions — the platform tier", () => {
      const ctx = { userId: "u-1", groups: ["admin"], roles: ["admin"] };
      for (const permission of SAMPLE_PERMISSIONS) {
        expect(hasPermission(ctx, permission)).toBe(true);
      }
    });

    test("an org-admin gets NO admin bypass: not the sample admin-only permissions, only the documented own-organisation set", () => {
      const ctx = {
        userId: "u-2",
        groups: ["org-admin"],
        roles: ["org-admin"],
      };
      for (const permission of SAMPLE_PERMISSIONS) {
        tripwire(
          hasPermission(ctx, permission) === false,
          `hasPermission grants ${JSON.stringify(permission)} to an org-admin: the platform bypass leaked.`,
        );
      }
      for (const permission of ORG_ADMIN_PERMISSIONS) {
        expect(hasPermission(ctx, permission)).toBe(true);
      }
    });

    describe("the org gates give an org-admin NO bypass (assertRowOrg is for platform admin only)", () => {
      const orgAdminOf = (org: string) =>
        eventWithGroups(["org-admin"], { "custom:organization": org });

      test("assertRowOrg refuses an org-admin on another organisation's row and on a row with no org", async () => {
        await expect(
          assertRowOrg({ orgId: "org-B" }, orgAdminOf("org-A"), "write"),
        ).rejects.toBeInstanceOf(CrossOrgAccessError);
        await expect(
          assertRowOrg({}, orgAdminOf("org-A"), "write"),
        ).rejects.toBeInstanceOf(CrossOrgAccessError);
        await expect(
          assertRowOrg({ orgId: "org-A" }, orgAdminOf("org-A"), "write"),
        ).resolves.toBeUndefined();
      });

      test("canCallerSeeRow refuses an org-admin on another organisation's row", async () => {
        await expect(
          canCallerSeeRow({ orgId: "org-B" }, orgAdminOf("org-A")),
        ).resolves.toBe(false);
        await expect(
          canCallerSeeRow({ orgId: "org-A" }, orgAdminOf("org-A")),
        ).resolves.toBe(true);
      });

      test("assertCallerMayAdministerOrg: platform admin passes; org-admin only for its own organisation; everyone else is refused", async () => {
        await expect(
          assertCallerMayAdministerOrg(eventWithGroups(["admin"]), "org-B"),
        ).resolves.toBeUndefined();
        await expect(
          assertCallerMayAdministerOrg(orgAdminOf("org-A"), "org-A"),
        ).resolves.toBeUndefined();
        for (const target of ["org-B", "", null, undefined]) {
          await expect(
            assertCallerMayAdministerOrg(orgAdminOf("org-A"), target),
          ).rejects.toBeInstanceOf(CrossOrgAccessError);
        }
        // an org-admin with no organisation claim
        await expect(
          assertCallerMayAdministerOrg(eventWithGroups(["org-admin"]), "org-A"),
        ).rejects.toBeInstanceOf(CrossOrgAccessError);
        for (const role of ["architect", "developer", "project_manager"]) {
          await expect(
            assertCallerMayAdministerOrg(
              eventWithGroups([role], { "custom:organization": "org-A" }),
              "org-A",
            ),
          ).rejects.toBeInstanceOf(CrossOrgAccessError);
        }
      });
    });
  });

  // ————————————————————————————————————————————————————————————————————
  // P4 — the hasPermission role vocabulary (TypeScript AST, not regex)
  // ————————————————————————————————————————————————————————————————————
  describe("P4 — hasPermission role vocabulary (auth.ts, extracted via AST)", () => {
    test("rolePermissions keys are EXACTLY {architect, developer, org-admin, project_manager}, statically enumerable; org-admin holds exactly the documented subset", () => {
      const authPath = path.resolve(__dirname, "../src/utils/auth.ts");
      const source = fs.readFileSync(authPath, "utf8");
      const sf = ts.createSourceFile(
        "auth.ts",
        source,
        ts.ScriptTarget.Latest,
        true,
      );

      let found = false;
      let keys: string[] = [];
      let allStatic = true;
      let orgAdminPerms: string[] | undefined;

      const visit = (node: ts.Node): void => {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "rolePermissions" &&
          node.initializer &&
          ts.isObjectLiteralExpression(node.initializer)
        ) {
          found = true;
          for (const prop of node.initializer.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const n = prop.name;
              if (ts.isIdentifier(n) || ts.isStringLiteral(n)) {
                keys.push(n.text);
                if (
                  n.text === "org-admin" &&
                  ts.isArrayLiteralExpression(prop.initializer)
                ) {
                  orgAdminPerms = prop.initializer.elements.map((e) =>
                    ts.isStringLiteral(e) ? e.text : "<non-literal>",
                  );
                }
              } else {
                allStatic = false; // computed property name — not enumerable
              }
            } else {
              allStatic = false; // spread / shorthand / method — could hide roles
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);

      tripwire(
        found,
        `The 'rolePermissions' object literal was not found in backend/src/utils/auth.ts. The role ` +
          `vocabulary has moved or been restructured — re-locate it, re-verify it carries no org ` +
          `dimension beyond org-admin, and re-point this pin.`,
      );
      tripwire(
        allStatic,
        `rolePermissions in auth.ts now contains a spread, computed key, or non-literal member — ` +
          `the role vocabulary is no longer statically enumerable, so another admin-like role could hide ` +
          `inside it.`,
      );

      keys = keys.sort();
      const expected = [
        "architect",
        "developer",
        "org-admin",
        "project_manager",
      ];
      const added = keys.filter((k) => !expected.includes(k));
      tripwire(
        added.length === 0,
        `New role key(s) in hasPermission's rolePermissions map: ${JSON.stringify(added)}. A new ` +
          `role — especially an admin-like or org-qualified one — changes the tier model.`,
      );
      expect(keys).toEqual(expected);

      for (const k of keys) {
        tripwire(
          k === "org-admin" || (!/admin/i.test(k) && !/[:/\\]/.test(k)),
          `Role key ${JSON.stringify(k)} looks admin-like or org-qualified; only the literal "org-admin" is allowed.`,
        );
      }

      tripwire(
        JSON.stringify([...(orgAdminPerms ?? [])].sort()) ===
          JSON.stringify(ORG_ADMIN_PERMISSIONS),
        `The org-admin permission subset changed: ${JSON.stringify(orgAdminPerms)}. It must stay the ` +
          `documented own-organisation set ${JSON.stringify(ORG_ADMIN_PERMISSIONS)}, with no "*" and no ` +
          `platform permission.`,
      );
    });
  });

  // ————————————————————————————————————————————————————————————————————
  // P6 — promotion-policy reads and writes are confined to the caller's org
  // ————————————————————————————————————————————————————————————————————
  describe("P6 — promotion-policy resolver confines every caller to their own organisation (decision c5c8429a)", () => {
    const RESOLVER_PATH = path.resolve(
      __dirname,
      "../src/lambda/promotion-policy-resolver.ts",
    );

    /** Ordered names of the relevant calls made inside `handler`. */
    function handlerCallOrder(): string[] {
      const sf = ts.createSourceFile(
        RESOLVER_PATH,
        fs.readFileSync(RESOLVER_PATH, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const interesting = new Set([
        "requireCallerOrgMatches",
        "setPromotionPolicy",
        "getPromotionPolicy",
      ]);
      const order: string[] = [];
      let found = false;
      const visitHandler = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          interesting.has(node.expression.text)
        ) {
          order.push(node.expression.text);
        }
        ts.forEachChild(node, visitHandler);
      };
      const find = (node: ts.Node): void => {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "handler" &&
          node.initializer
        ) {
          found = true;
          visitHandler(node.initializer);
          return;
        }
        ts.forEachChild(node, find);
      };
      find(sf);
      tripwire(
        found,
        `The exported 'handler' was not found in promotion-policy-resolver.ts; re-locate it and re-point P6.`,
      );
      return order;
    }

    test("the handler reconciles orgId with the caller's org before each delegate, for the write and the read", () => {
      tripwire(
        JSON.stringify(handlerCallOrder()) ===
          JSON.stringify([
            "requireCallerOrgMatches",
            "setPromotionPolicy",
            "requireCallerOrgMatches",
            "getPromotionPolicy",
          ]),
        `promotion-policy-resolver.ts handler no longer calls requireCallerOrgMatches immediately before ` +
          `setPromotionPolicy and getPromotionPolicy (saw ${JSON.stringify(handlerCallOrder())}). A ` +
          `client-supplied orgId would reach the policy table unreconciled: with an org-scoped admin tier ` +
          `that is a cross-tenant policy write.`,
      );
    });

    test("requireCallerOrgMatches has no admin bypass (an admin of one org cannot name another)", () => {
      const src = fs.readFileSync(RESOLVER_PATH, "utf8");
      const start = src.indexOf("async function requireCallerOrgMatches");
      const end = src.indexOf("export interface PromotionPolicyConfig");
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const body = src.slice(start, end);
      tripwire(
        !/isAdminFromEvent|roles\??\.includes\(["']admin["']\)|hasRoleFromEvent/.test(
          body,
        ),
        `requireCallerOrgMatches in promotion-policy-resolver.ts now consults the caller's admin role. ` +
          `It must confine every caller, admin included, to their own organisation.`,
      );
    });
  });

  // ————————————————————————————————————————————————————————————————————
  // P7 — user-management mutations resolve the scope before their first write
  // ————————————————————————————————————————————————————————————————————
  describe("P7 — user-management mutations are scope-resolved and confined before any write (CIT-567 slice 2)", () => {
    const UM_PATH = path.resolve(
      __dirname,
      "../src/lambda/user-management-resolver.ts",
    );
    const src = fs.readFileSync(UM_PATH, "utf8");

    function fnBody(name: string): string {
      const at = src.indexOf(`async function ${name}(`);
      expect(at).toBeGreaterThan(-1);
      const next = src.indexOf("\nasync function ", at + 10);
      return src.slice(at, next === -1 ? undefined : next);
    }

    test.each([
      "adminCreateUser",
      "assignUserRole",
      "removeUserRole",
      "adminResetUserPassword",
      "adminResendInvitation",
    ])(
      "%s resolves requireUserAdminScope and no longer gates on isAdminFromEvent alone",
      (name) => {
        const body = fnBody(name);
        tripwire(
          body.includes("requireUserAdminScope("),
          `${name} no longer resolves the caller's scope through requireUserAdminScope.`,
        );
        tripwire(
          !/isAdminFromEvent\(event\)/.test(body),
          `${name} gates on isAdminFromEvent directly again: an org-admin would be locked out or, worse, ` +
            `a later edit could grant it platform scope without confinement.`,
        );
      },
    );

    test.each([
      "assignUserRole",
      "removeUserRole",
      "adminResetUserPassword",
      "adminResendInvitation",
    ])(
      "%s runs authoriseOrgAdminTarget (target organisation from its membership row) before any write",
      (name) => {
        const body = fnBody(name);
        const check = body.indexOf("authoriseOrgAdminTarget(");
        tripwire(check > -1, `${name} does not call authoriseOrgAdminTarget.`);
        const firstWrite = Math.min(
          ...[
            "new AdminAddUserToGroupCommand",
            "new AdminRemoveUserFromGroupCommand",
            "new AdminUpdateUserAttributesCommand",
            "new AdminSetUserPasswordCommand",
            "new PutCommand",
            "writeAuditRow(",
            "revokeTargetSessions(",
          ]
            .map((t) => body.indexOf(t))
            .filter((i) => i >= 0),
        );
        tripwire(
          check < firstWrite,
          `${name} reaches a Cognito or DynamoDB write before the org-admin confinement check.`,
        );
      },
    );

    test("authoriseOrgAdminTarget reads the target's organisation from its membership row, not from client input or the display attribute", () => {
      const body = fnBody("authoriseOrgAdminTarget");
      expect(body).toContain("readTargetMembershipOrg(");
      expect(body).toContain("assertCallerMayAdministerOrg(");
      expect(body).not.toMatch(/\.organization\b/);
    });
  });
});
