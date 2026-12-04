/**
 * CIT-596: Salesforce and GitHub are enum-only integration types.
 *
 * The GraphQL `IntegrationType` enum lists them, but no connector exists, so
 * `createIntegration` rejects them with `Unknown connector type`. The static
 * sample list must not present them as integrations a user can pick.
 */
import { integrationService } from "../integrationService";

const ENUM_ONLY = ["salesforce", "github"];

describe("integrationService static samples (CIT-596)", () => {
  test.each(ENUM_ONLY)("listIntegrations has no %s sample", async (type) => {
    const integrations = await integrationService.listIntegrations();
    const offenders = integrations.filter(
      (i) => i.name.toLowerCase() === type || i.provider.toLowerCase() === type,
    );
    expect(offenders).toEqual([]);
  });

  test("sample ids are unique", async () => {
    const integrations = await integrationService.listIntegrations();
    const ids = integrations.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
