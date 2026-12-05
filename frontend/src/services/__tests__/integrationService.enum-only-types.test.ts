/**
 * CIT-596 / CIT-574: Salesforce and GitHub are not integration types.
 *
 * They once appeared in the GraphQL `IntegrationType` enum without a connector,
 * and `createIntegration` rejected them with `Unknown connector type`. The enum
 * no longer lists them. The static sample list must not present them as
 * integrations a user can pick.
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
