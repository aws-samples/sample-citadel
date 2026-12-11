// Feature: tool-integration-binding, Property 4: Agent Policies Include Only Datastore Scoped Roles
import * as fc from "fast-check";
import { computeAgentPolicies, AgentPermissions } from "../policy-helpers";
import { PolicyManager } from "../policy-manager";

/**
 * Property 4: Agent Policies Include Only Datastore Scoped Roles
 *
 * For any AgentPermissions object containing `integrations` and `dataStores` arrays,
 * `computeAgentPolicies` should produce `sts:AssumeRole` statements for every
 * `citadel-ds-{dataStoreId}` role and for no other role. Nothing mints a
 * `citadel-int-{integrationId}` role, so no grant names one (CIT-678).
 */

describe("Policy Helpers - Property-Based Tests", () => {
  const accountId = "123456789012";
  const region = "us-west-2";

  // Generator for non-empty alphanumeric IDs (realistic resource IDs)
  const resourceIdArb = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,19}$/);

  function assumeRoleArnsOf(permissions: AgentPermissions): string[] {
    const arns: string[] = [];
    for (const policy of computeAgentPolicies(
      "test-agent",
      permissions,
      accountId,
      region,
    )) {
      if (policy.actions.includes("sts:AssumeRole")) {
        arns.push(...policy.resources);
      }
    }
    return arns;
  }

  describe("Property 4: Agent Policies Include Only Datastore Scoped Roles", () => {
    test("produces sts:AssumeRole for every dataStore ID and for no integration ID", () => {
      fc.assert(
        fc.property(
          fc.array(resourceIdArb, { minLength: 0, maxLength: 10 }),
          fc.array(resourceIdArb, { minLength: 0, maxLength: 10 }),
          (integrationIds, dataStoreIds) => {
            const assumeRoleArns = assumeRoleArnsOf({
              integrations: integrationIds,
              dataStores: dataStoreIds,
            });

            const expectedDataStoreArns = dataStoreIds.map(
              (id) =>
                `arn:aws:iam::${accountId}:role/${PolicyManager.getRoleName(id, "datastore")}`,
            );

            expect(assumeRoleArns.sort()).toEqual(expectedDataStoreArns.sort());
            for (const arn of assumeRoleArns) {
              expect(arn).not.toContain("citadel-int-");
            }
          },
        ),
        { numRuns: 100 },
      );
    });

    test("produces no sts:AssumeRole statement for integrations only when dataStores is empty", () => {
      fc.assert(
        fc.property(
          fc.array(resourceIdArb, { minLength: 1, maxLength: 10 }),
          (integrationIds) => {
            const policies = computeAgentPolicies(
              "test-agent",
              { integrations: integrationIds, dataStores: [] },
              accountId,
              region,
            );

            expect(policies).toEqual([]);
          },
        ),
        { numRuns: 100 },
      );
    });

    test("produces sts:AssumeRole for dataStores only when integrations is empty", () => {
      fc.assert(
        fc.property(
          fc.array(resourceIdArb, { minLength: 1, maxLength: 10 }),
          (dataStoreIds) => {
            const assumeRoleArns = assumeRoleArnsOf({
              integrations: [],
              dataStores: dataStoreIds,
            });

            for (const arn of assumeRoleArns) {
              expect(arn).toContain("citadel-ds-");
            }
            expect(assumeRoleArns).toHaveLength(dataStoreIds.length);
          },
        ),
        { numRuns: 100 },
      );
    });

    test("combining integrations with dataStores adds no integration role to the policy set", () => {
      fc.assert(
        fc.property(
          fc.array(resourceIdArb, { minLength: 1, maxLength: 5 }),
          fc.array(resourceIdArb, { minLength: 1, maxLength: 5 }),
          (integrationIds, dataStoreIds) => {
            const assumeRoleArns = assumeRoleArnsOf({
              integrations: integrationIds,
              dataStores: dataStoreIds,
            });

            expect(
              assumeRoleArns.filter((arn) => arn.includes("citadel-int-")),
            ).toHaveLength(0);
            expect(
              assumeRoleArns.filter((arn) => arn.includes("citadel-ds-")),
            ).toHaveLength(dataStoreIds.length);
          },
        ),
        { numRuns: 100 },
      );
    });

    test("produces no sts:AssumeRole statements when both arrays are empty", () => {
      const permissions: AgentPermissions = {
        integrations: [],
        dataStores: [],
      };

      const policies = computeAgentPolicies(
        "test-agent",
        permissions,
        accountId,
        region,
      );

      const assumeRolePolicies = policies.filter((p) =>
        p.actions.includes("sts:AssumeRole"),
      );
      expect(assumeRolePolicies).toHaveLength(0);
    });
  });
});
