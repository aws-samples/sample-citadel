/**
 * CIT-593: the EXTERNAL_* data store adapters authenticate with credentials
 * kept in Secrets Manager, not an IAM role.
 *
 * They declared IAM_ROLE auth with empty policies, like Snowflake and
 * Databricks did before CIT-572. For an IAM_ROLE adapter the resolver's
 * dispatchCreds() hands the adapter only platform-vended scoped credentials,
 * and an empty policy set vends none, so a MongoDB store whose connection
 * string lives in the stored secret was probed with no credentials.
 */
import { AuthenticationMethod } from "../../../adapters/base";
import { getAdapter } from "../registry";

const CASES = [
  {
    type: "EXTERNAL_POSTGRESQL",
    method: AuthenticationMethod.BASIC_AUTH,
    fields: ["username", "password"],
    required: ["host", "port"],
  },
  {
    type: "EXTERNAL_MYSQL",
    method: AuthenticationMethod.BASIC_AUTH,
    fields: ["username", "password"],
    required: ["host", "port"],
  },
  {
    type: "EXTERNAL_ELASTICSEARCH",
    method: AuthenticationMethod.BASIC_AUTH,
    fields: ["username", "password"],
    required: ["host", "port"],
  },
  {
    type: "EXTERNAL_REDIS",
    method: AuthenticationMethod.BASIC_AUTH,
    fields: ["username", "password"],
    required: ["host", "port"],
  },
  {
    type: "EXTERNAL_MONGODB",
    method: AuthenticationMethod.CONFIGURABLE,
    fields: ["connectionString"],
    required: [],
  },
  {
    type: "EXTERNAL_API",
    method: AuthenticationMethod.API_KEY,
    fields: ["apiKey"],
    required: ["baseUrl"],
  },
];

describe.each(CASES)(
  "$type credential auth (CIT-593)",
  ({ type, method, fields, required }) => {
    const { spec } = getAdapter(type);

    it("is not IAM_ROLE, so the resolver dispatches the stored credentials", () => {
      expect(spec.authentication.method).not.toBe(
        AuthenticationMethod.IAM_ROLE,
      );
      expect(spec.authentication.method).toBe(method);
    });

    it("lists the credential fields and their secret structure", () => {
      expect(spec.authentication.fields).toEqual(fields);
      expect(Object.keys(spec.authentication.secretStructure)).toEqual(fields);
    });

    it("requires exactly the config fields testConnection reads", () => {
      expect(spec.configuration.required).toEqual(required);
    });

    it("still holds no IAM grants", () => {
      expect(
        getAdapter(type).requiredPolicies({}, "123456789012", "us-west-2"),
      ).toEqual({ provision: [], connect: [] });
    });
  },
);
