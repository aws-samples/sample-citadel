import {
  PROVISIONER_ROLE_PREFIX,
  TRANSIENT_TAG_KEY,
  TRANSIENT_TAG_VALUE,
  provisionerRoleTags,
} from "../provisioner-role";
import { PolicyManager } from "../policy-manager";

describe("provisioner role contract (CIT-602)", () => {
  it("the sweeper prefix is the name PolicyManager gives a prov-<id> datastore role", () => {
    expect(PolicyManager.getRoleName("prov-ds-1", "datastore")).toBe(
      `${PROVISIONER_ROLE_PREFIX}ds-1`,
    );
  });

  it("adds the transient marker to the tenant's tags", () => {
    expect(provisionerRoleTags({ team: "data" })).toEqual({
      team: "data",
      [TRANSIENT_TAG_KEY]: TRANSIENT_TAG_VALUE,
    });
  });

  it("returns just the marker when the tenant supplied no tags", () => {
    expect(provisionerRoleTags(undefined)).toEqual({
      "citadel:transient": "true",
    });
  });

  it("the marker wins over a tenant-supplied value", () => {
    expect(
      provisionerRoleTags({ "citadel:transient": "false" })[
        "citadel:transient"
      ],
    ).toBe("true");
  });

  it("does not mutate the tenant's tags", () => {
    const tenant = { team: "data" };
    provisionerRoleTags(tenant);
    expect(tenant).toEqual({ team: "data" });
  });
});
