/**
 * CIT-504 / CIT-716: the agent-import surface takes no client-supplied STS
 * external id, and the agent-source adapters carry no unused
 * `vendCredentials` method.
 *
 * The external id is minted by the platform, one per organisation, and
 * presented at every hop (docs/AGENT_IMPORT.md, "Organisation external id").
 * The GraphQL fields that used to accept a tenant-chosen value were refused by
 * the resolvers for every value, so they carried nothing but a misleading
 * contract. They are removed from the schema: a client that still sends one
 * now gets a GraphQL validation error from AppSync before any resolver runs.
 *
 * What stays, on purpose: the stored-record legacy read
 * (`invocation.externalIdRef`, utils/invocation-external-id.ts) and the
 * organisation-level external id operations (`organizationExternalId`,
 * `issueOrganizationExternalId`), which return the platform's id to an admin
 * and take no id as input.
 */
import * as fs from "fs";
import * as path from "path";
import {
  parse,
  type DefinitionNode,
  type InputValueDefinitionNode,
} from "graphql";
import { buildDefaultAgentSourceRegistry } from "../../adapters/agent-source/registry-factory";
import * as invokeSupport from "../../adapters/agent-source/invoke-support";

const SCHEMA_PATH = path.resolve(__dirname, "../../schema/schema.graphql");
const ADAPTER_DIR = path.resolve(__dirname, "../../adapters/agent-source");

const EXTERNAL_ID = /external[_-]?id/i;

interface InputSite {
  where: string;
  name: string;
}

/** Every GraphQL input-object field and every field/directive argument. */
function collectInputSites(
  definitions: readonly DefinitionNode[],
): InputSite[] {
  const sites: InputSite[] = [];
  const pushValues = (
    where: string,
    values: readonly InputValueDefinitionNode[] | undefined,
  ) => {
    for (const v of values ?? []) sites.push({ where, name: v.name.value });
  };
  for (const def of definitions) {
    if (
      def.kind === "InputObjectTypeDefinition" ||
      def.kind === "InputObjectTypeExtension"
    ) {
      pushValues(def.name.value, def.fields);
    } else if (
      def.kind === "ObjectTypeDefinition" ||
      def.kind === "ObjectTypeExtension" ||
      def.kind === "InterfaceTypeDefinition"
    ) {
      for (const f of def.fields ?? []) {
        pushValues(`${def.name.value}.${f.name.value}`, f.arguments);
      }
    }
  }
  return sites;
}

describe("schema.graphql: no client-supplied external id (CIT-504)", () => {
  let sites: InputSite[];

  beforeAll(() => {
    const doc = parse(fs.readFileSync(SCHEMA_PATH, "utf8"));
    sites = collectInputSites(doc.definitions);
  });

  it("finds the input fields it is meant to guard (the scan is not vacuous)", () => {
    const wheres = sites.map((s) => s.where);
    expect(wheres).toContain("ImportAgentInput");
    expect(wheres).toContain("TestImportedAgentInput");
    expect(wheres).toContain("Query.describeAgentCandidate");
    expect(wheres).toContain("Mutation.proposeAgentManifestTier3");
  });

  it.each([
    ["ImportAgentInput", "invocationExternalId"],
    ["TestImportedAgentInput", "invocationExternalId"],
    ["Query.describeAgentCandidate", "discoveryExternalId"],
    ["Mutation.proposeAgentManifestTier3", "discoveryExternalId"],
  ])("%s has no %s", (where, name) => {
    expect(sites.filter((s) => s.where === where && s.name === name)).toEqual(
      [],
    );
  });

  it("no input object field and no field argument accepts an external id", () => {
    expect(sites.filter((s) => EXTERNAL_ID.test(s.name))).toEqual([]);
  });
});

describe("agent-source adapters: no unused vendCredentials (CIT-716)", () => {
  const sources = (): string[] =>
    fs
      .readdirSync(ADAPTER_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => path.join(ADAPTER_DIR, f));

  it("scans the adapter sources (the scan is not vacuous)", () => {
    const names = sources().map((f) => path.basename(f));
    expect(names).toEqual(
      expect.arrayContaining([
        "base.ts",
        "invoke-support.ts",
        "mcp-adapter.ts",
      ]),
    );
  });

  it("no non-test adapter source declares or implements vendCredentials", () => {
    const hits = sources().filter((f) =>
      /\bvendCredentials\b/.test(fs.readFileSync(f, "utf8")),
    );
    expect(hits.map((f) => path.basename(f))).toEqual([]);
  });

  it("the shared vend helper the invoke paths use is still exported", () => {
    expect(typeof invokeSupport.vendImportCredentials).toBe("function");
  });

  it("no default-registry adapter instance exposes vendCredentials", () => {
    const registry = buildDefaultAgentSourceRegistry();
    for (const protocol of [
      "AGENTCORE_RUNTIME",
      "LAMBDA_INVOKE",
      "HTTP_ENDPOINT",
      "BEDROCK_AGENT",
      "MCP",
    ]) {
      const adapter = registry.resolve(protocol) as Record<string, unknown>;
      expect(typeof adapter.vendCredentials).toBe("undefined");
    }
  });
});
