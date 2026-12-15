/**
 * integrationServiceBackend must not write credentials to the browser console
 * (CIT-828 related defect): the create path used to log the whole input and the
 * whole response.
 */
const graphql = jest.fn();
jest.mock("aws-amplify/api", () => ({ generateClient: () => ({ graphql }) }));
jest.mock("../server", () => ({ withIdTokenHeader: undefined }));

import { integrationServiceBackend } from "../integrationServiceBackend";

const SECRET = "sk-test-credential-value-0123456789";

function consoleText(spies: jest.SpyInstance[]): string {
  return spies.map((s) => JSON.stringify(s.mock.calls)).join("\n");
}

describe("integrationServiceBackend console output", () => {
  const spies: jest.SpyInstance[] = [];
  beforeEach(() => {
    graphql.mockReset();
    spies.length = 0;
    (["log", "info", "warn", "error", "debug"] as const).forEach((m) => {
      spies.push(jest.spyOn(console, m).mockImplementation(() => {}));
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it("createIntegration does not log the credentials it sends", async () => {
    graphql.mockResolvedValue({
      data: { createIntegration: { integrationId: "int-1" } },
    });
    await integrationServiceBackend.createIntegration({
      name: "Pager",
      integrationType: "PAGERDUTY",
      orgId: "Default",
      config: {},
      credentials: { apiToken: SECRET },
    });
    expect(consoleText(spies)).not.toContain(SECRET);
  });

  it("createIntegration does not log the credentials when the request fails", async () => {
    graphql.mockRejectedValue({
      errors: [{ message: "refused" }],
      variables: {
        input: { credentials: JSON.stringify({ apiToken: SECRET }) },
      },
    });
    await expect(
      integrationServiceBackend.createIntegration({
        name: "Pager",
        integrationType: "PAGERDUTY",
        orgId: "Default",
        config: {},
        credentials: { apiToken: SECRET },
      }),
    ).rejects.toThrow("refused");
    expect(consoleText(spies)).not.toContain(SECRET);
  });
});
