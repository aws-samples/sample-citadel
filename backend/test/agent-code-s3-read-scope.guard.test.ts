/**
 * CIT-759 synth guard: S3 reads of agent code are record-scoped.
 *
 * Agent code lives under `agents/<recordId>/<basename>` in the code bucket.
 * A key directly under `agents/` (the shared flat prefix, `agents/<basename>`)
 * is not owned by any record, and no reader loads code from it (CIT-750). The
 * worker role and the agent-code resolver role used to be able to read the
 * whole `agents/*` prefix, so a record that named a flat key could still read
 * a file another agent owns.
 *
 * Derived from the synthesized templates (not from a list of known
 * statements):
 *   1. The worker and the agent-code resolver can read their own
 *      record-scoped keys, and the resolver can still write them.
 *   2. Neither can read a key directly under `agents/`.
 *   3. The only roles that can read a key directly under `agents/` are the
 *      ones named in FLAT_KEY_READERS, each with the reason it still can.
 *      Any other role that gains such a grant fails here.
 *
 * Scope: every stack, wired as bin/app.ts wires them
 * (test/helpers/synth-all-stacks.ts). The bite proofs at the bottom run the
 * same scanner against hand-built templates.
 */
import {
  scaffoldArbiterStubs,
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/cognito-secret-handler",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
]);
scaffoldServiceDockerfiles();
scaffoldArbiterStubs();

import { ENV, synthAllStacks } from "./helpers/synth-all-stacks";

type Json = Record<string, unknown>;
type CfnTemplate = { Resources?: Record<string, Json> };

const BUCKET_NAME = `citadel-code-test-${ENV.account}-${ENV.region}`;
const BUCKET_ARN = `arn:aws:s3:::${BUCKET_NAME}`;
const UNKNOWN_TOKEN = "\u0001";

const FLAT_PROBE = `${BUCKET_ARN}/agents/probe.py`;
const SCOPED_PROBE = `${BUCKET_ARN}/agents/rec-1/probe.py`;

/**
 * Roles that can still read a key directly under agents/, by role logical id
 * prefix, with the reason. A new entry needs a reason a reviewer accepts.
 */
const FLAT_KEY_READERS: Record<string, string> = {
  FabricatorAgentServiceRole:
    "the fabricator holds a bucket-wide read/write grant (grantReadWrite): " +
    "it writes new agent code and reads tool code under other prefixes",
  SeedAgentConfigFunctionServiceRole:
    "the seeder holds read/write on agents/* (grantRead/grantPut) for the " +
    "demo agent modules it seeds",
};

const toArray = (v: unknown): unknown[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

/** Renders a policy resource (string or intrinsic) as a string. */
function flatten(v: unknown): string {
  if (typeof v === "string") return v;
  if (!v || typeof v !== "object") return UNKNOWN_TOKEN;
  const o = v as Json;
  if (o["Fn::Join"]) {
    const [sep, parts] = o["Fn::Join"] as [string, unknown[]];
    return parts.map(flatten).join(sep);
  }
  if (o["Fn::GetAtt"]) {
    const [id, attr] = o["Fn::GetAtt"] as [string, string];
    return id.startsWith("CodeBucket") && attr === "Arn"
      ? BUCKET_ARN
      : UNKNOWN_TOKEN;
  }
  if (o["Fn::ImportValue"]) {
    const iv = JSON.stringify(o["Fn::ImportValue"]);
    return iv.includes("CodeBucket")
      ? iv.includes("Arn")
        ? BUCKET_ARN
        : BUCKET_NAME
      : UNKNOWN_TOKEN;
  }
  if (typeof o.Ref === "string") {
    return o.Ref.startsWith("CodeBucket") ? BUCKET_NAME : UNKNOWN_TOKEN;
  }
  return UNKNOWN_TOKEN;
}

/** IAM glob (`*`, `?`) to a case-sensitive regexp. */
function globToRegExp(glob: string, caseInsensitive = false): RegExp {
  const src = glob
    .split("")
    .map((ch) =>
      ch === "*"
        ? ".*"
        : ch === "?"
          ? "."
          : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${src}$`, caseInsensitive ? "i" : "");
}

const allows = (st: Json, action: string, resourceArn: string): boolean => {
  if (st.Effect !== "Allow") return false;
  const actions = toArray(st.Action).filter(
    (a): a is string => typeof a === "string",
  );
  if (!actions.some((a) => globToRegExp(a, true).test(action))) return false;
  return toArray(st.Resource).some((r) =>
    globToRegExp(flatten(r)).test(resourceArn),
  );
};

/**
 * Principals (role, user and group logical ids) a policy resource is attached
 * to. A managed policy attached to none grants nothing: the permissions
 * boundaries of the runtime-minted role families are such policies.
 */
function policyRoles(res: Json): string[] {
  const props = (res.Properties ?? {}) as Json;
  return [props.Roles, props.Users, props.Groups]
    .flatMap((list) => toArray(list) as Json[])
    .map((r) => (typeof r?.Ref === "string" ? r.Ref : ""))
    .filter(Boolean);
}

/**
 * Every role (`<stackKey>/<roleLogicalId>`) with an Allow statement that
 * permits `action` on `resourceArn`.
 */
function rolesAllowing(
  templates: Record<string, CfnTemplate>,
  action: string,
  resourceArn: string,
): string[] {
  const out = new Set<string>();
  for (const [stackKey, template] of Object.entries(templates)) {
    for (const [id, res] of Object.entries(template.Resources ?? {})) {
      const props = (res.Properties ?? {}) as Json;
      const docs: Array<{ owners: string[]; doc: Json }> = [];
      if (
        res.Type === "AWS::IAM::Policy" ||
        res.Type === "AWS::IAM::ManagedPolicy"
      ) {
        const owners = policyRoles(res);
        if (props.PolicyDocument && owners.length > 0) {
          docs.push({ owners, doc: props.PolicyDocument as Json });
        }
      }
      if (res.Type === "AWS::IAM::Role") {
        for (const p of toArray(props.Policies) as Json[]) {
          if (p.PolicyDocument) {
            docs.push({ owners: [id], doc: p.PolicyDocument as Json });
          }
        }
      }
      if (res.Type === "AWS::S3::BucketPolicy" && props.PolicyDocument) {
        docs.push({
          owners: [`bucketPolicy:${id}`],
          doc: props.PolicyDocument as Json,
        });
      }
      for (const { owners, doc } of docs) {
        for (const st of toArray(doc.Statement) as Json[]) {
          if (allows(st, action, resourceArn)) {
            for (const owner of owners) out.add(`${stackKey}/${owner}`);
          }
        }
      }
    }
  }
  return [...out].sort();
}

const READ_ACTIONS = ["s3:GetObject", "s3:GetObjectVersion"];

function flatKeyReaders(templates: Record<string, CfnTemplate>): string[] {
  const out = new Set<string>();
  for (const action of READ_ACTIONS) {
    for (const r of rolesAllowing(templates, action, FLAT_PROBE)) out.add(r);
  }
  return [...out].sort();
}

const roleIdOf = (entry: string): string => entry.split("/")[1];
const isNamed = (entry: string): boolean =>
  Object.keys(FLAT_KEY_READERS).some((p) => roleIdOf(entry).startsWith(p));

describe("CIT-759 synth guard: agent code S3 reads are record-scoped", () => {
  let all: Record<string, CfnTemplate>;

  beforeAll(() => {
    const { templates, backend } = synthAllStacks();
    all = { backend: backend.toJSON() as CfnTemplate };
    for (const [key, t] of Object.entries(templates)) {
      all[key] = t.toJSON() as CfnTemplate;
    }
  });

  const startsWith = (list: string[], prefix: string): boolean =>
    list.some((e) => roleIdOf(e).startsWith(prefix));

  it("the worker role can read a record-scoped agent code key", () => {
    const readers = rolesAllowing(all, "s3:GetObject", SCOPED_PROBE);
    expect(startsWith(readers, "WorkerAgentWrapperServiceRole")).toBe(true);
  });

  it("the agent-code resolver role can read, version-read and write a record-scoped key", () => {
    for (const action of [
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:PutObject",
    ]) {
      const roles = rolesAllowing(all, action, SCOPED_PROBE);
      expect({
        action,
        ok: startsWith(roles, "AgentCodeResolverFunctionServiceRole"),
      }).toEqual({ action, ok: true });
    }
  });

  it("the worker role cannot read a key directly under agents/", () => {
    expect(
      startsWith(flatKeyReaders(all), "WorkerAgentWrapperServiceRole"),
    ).toBe(false);
  });

  it("the agent-code resolver role cannot read a key directly under agents/", () => {
    expect(
      startsWith(flatKeyReaders(all), "AgentCodeResolverFunctionServiceRole"),
    ).toBe(false);
  });

  it("the agent-code resolver role cannot write a key directly under agents/", () => {
    const writers = rolesAllowing(all, "s3:PutObject", FLAT_PROBE);
    expect(startsWith(writers, "AgentCodeResolverFunctionServiceRole")).toBe(
      false,
    );
  });

  it("no role other than the named ones can read a key directly under agents/", () => {
    const unnamed = flatKeyReaders(all).filter((e) => !isNamed(e));
    expect(unnamed).toEqual([]);
  });

  it("every named flat-key reader still exists (the list does not go stale)", () => {
    const readers = flatKeyReaders(all);
    const missing = Object.keys(FLAT_KEY_READERS).filter(
      (p) => !startsWith(readers, p),
    );
    expect(missing).toEqual([]);
  });
});

describe("CIT-759 scanner bite proofs", () => {
  const role = (id: string, stmt: Json): CfnTemplate => ({
    Resources: {
      [`${id}Policy`]: {
        Type: "AWS::IAM::Policy",
        Properties: {
          Roles: [{ Ref: id }],
          PolicyDocument: { Statement: [stmt] },
        },
      },
    },
  });
  const get = (resource: unknown, extra: Json = {}): Json => ({
    Effect: "Allow",
    Action: "s3:GetObject*",
    Resource: resource,
    ...extra,
  });

  it("flags a role whose grant covers agents/*", () => {
    const t = role("R1", get(`${BUCKET_ARN}/agents/*`));
    expect(flatKeyReaders({ t })).toEqual(["t/R1"]);
  });

  it("flags a bucket-wide grant, a Resource * grant and an s3:* action", () => {
    expect(flatKeyReaders({ t: role("R1", get(`${BUCKET_ARN}/*`)) })).toEqual([
      "t/R1",
    ]);
    expect(flatKeyReaders({ t: role("R2", get("*")) })).toEqual(["t/R2"]);
    expect(
      flatKeyReaders({
        t: role("R3", get(`${BUCKET_ARN}/*`, { Action: "s3:*" })),
      }),
    ).toEqual(["t/R3"]);
  });

  it("flags a grant written as a token reference to the code bucket", () => {
    const token = {
      "Fn::Join": [
        "",
        [{ "Fn::GetAtt": ["CodeBucketABC", "Arn"] }, "/agents/*"],
      ],
    };
    expect(flatKeyReaders({ t: role("R1", get(token)) })).toEqual([
      "t/R1",
    ]);
  });

  it("does not flag a grant limited to record-scoped keys", () => {
    const t = role("R1", get(`${BUCKET_ARN}/agents/*/*`));
    expect(flatKeyReaders({ t })).toEqual([]);
    expect(rolesAllowing({ t }, "s3:GetObject", SCOPED_PROBE)).toEqual([
      "t/R1",
    ]);
  });

  it("does not flag a grant on another prefix, another bucket or a Deny", () => {
    expect(
      flatKeyReaders({ t: role("R1", get(`${BUCKET_ARN}/tools/*`)) }),
    ).toEqual([]);
    expect(
      flatKeyReaders({ t: role("R2", get("arn:aws:s3:::other/agents/*")) }),
    ).toEqual([]);
    expect(
      flatKeyReaders({
        t: role("R3", get(`${BUCKET_ARN}/agents/*`, { Effect: "Deny" })),
      }),
    ).toEqual([]);
  });

  it("does not flag a managed policy attached to no principal (a permissions boundary)", () => {
    const t: CfnTemplate = {
      Resources: {
        Boundary: {
          Type: "AWS::IAM::ManagedPolicy",
          Properties: {
            PolicyDocument: { Statement: [get("arn:aws:s3:::*/*")] },
          },
        },
      },
    };
    expect(flatKeyReaders({ t })).toEqual([]);
  });
});
