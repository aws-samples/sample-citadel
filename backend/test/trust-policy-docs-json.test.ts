/**
 * CIT-650: the customer-side guidance in docs/AGENT_IMPORT.md and
 * docs/DATASTORES_INTEGRATIONS.md carries JSON a customer pastes into IAM.
 * Every JSON block inside the guidance sections must parse, and the guidance
 * must say what it was written to say.
 */
import * as fs from "fs";
import * as path from "path";

const docsDir = path.resolve(__dirname, "..", "..", "docs");

const GUIDANCE_HEADING = "Optional aws:PrincipalOrgID condition";
const POLICY_HEADING = "Recommended customer-side organisation policies";

function read(name: string): string {
  return fs.readFileSync(path.join(docsDir, name), "utf8");
}

/** Text of the section that starts at the heading, up to the next heading of the same or a higher level. */
function section(doc: string, headingText: string): string {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => {
    const m = /^(#{1,6}) (.*)$/.exec(l);
    return m !== null && m[2].trim() === headingText;
  });
  if (start < 0) return "";
  const level = /^(#+)/.exec(lines[start])![1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#{1,6}) /.exec(lines[i]);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function jsonBlocks(text: string): string[] {
  return [...text.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]);
}

describe.each([
  ["AGENT_IMPORT.md", "AGENT_IMPORT.md"],
  ["DATASTORES_INTEGRATIONS.md", "DATASTORES_INTEGRATIONS.md"],
])("%s guidance for aws:PrincipalOrgID", (_label, file) => {
  const doc = read(file);
  const guidance = section(doc, GUIDANCE_HEADING);
  const policies = section(doc, POLICY_HEADING);

  test("has the aws:PrincipalOrgID guidance section", () => {
    expect(guidance).not.toBe("");
    expect(guidance).toMatch(/AWS Organization/);
  });

  test("has the customer-side organisation policy section", () => {
    expect(policies).not.toBe("");
  });

  test("every JSON block in the guidance sections parses", () => {
    const blocks = [...jsonBlocks(guidance), ...jsonBlocks(policies)];
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const block of blocks) {
      expect(() => JSON.parse(block)).not.toThrow();
    }
  });

  test("the trust policy example keeps sts:ExternalId next to aws:PrincipalOrgID", () => {
    const parsed = jsonBlocks(guidance).map((b) => JSON.parse(b));
    const withOrg = parsed.filter((b) =>
      JSON.stringify(b).includes("aws:PrincipalOrgID"),
    );
    expect(withOrg.length).toBeGreaterThanOrEqual(1);
    for (const b of withOrg) {
      expect(JSON.stringify(b)).toContain("sts:ExternalId");
    }
  });

  test("the policy blocks are valid IAM policy documents with a Version and Statement list", () => {
    for (const block of jsonBlocks(policies)) {
      const doc = JSON.parse(block);
      expect(doc.Version).toBe("2012-10-17");
      expect(Array.isArray(doc.Statement)).toBe(true);
      expect(doc.Statement.length).toBeGreaterThan(0);
    }
  });

  test("says the condition applies only when the platform account is a member of the customer's organization", () => {
    expect(guidance).toMatch(/member of the customer's AWS Organization/);
    expect(guidance).toMatch(/every other case|each assume fail/i);
    expect(guidance).toMatch(/in addition to|adds to/i);
  });

  test("is exact about what a service control policy does not do", () => {
    expect(policies).toMatch(/service control policy/i);
    expect(policies).toMatch(/does not evaluate/i);
    expect(policies).toMatch(/resource control polic/i);
  });

  test("the guidance says an SCP applies only to member accounts and not to the management account", () => {
    expect(policies).toMatch(/principals of the member accounts it applies to/);
    expect(policies).toMatch(
      /Neither an SCP nor a resource control policy applies to the organization's management account/,
    );
  });

  test("says an SCP can evaluate the assume call only when the platform account is a member", () => {
    expect(policies).toMatch(
      /Only when the platform account is itself a member of your organization can an SCP that applies to it evaluate that call/,
    );
    expect(policies).not.toMatch(/never match them/);
  });

  test("tells the reader to choose a prefix that does not start with citadel-", () => {
    expect(policies).toMatch(
      /Choose a prefix that does not start with `citadel-`/,
    );
  });

  test("tells GovCloud and China readers to replace the partition in every ARN", () => {
    expect(policies).toMatch(/arn:aws-us-gov:/);
    expect(policies).toMatch(/arn:aws-cn:/);
    expect(policies).toMatch(/match no role and deny nothing/);
  });

  test("warns that customer managed policies on the role are not protected", () => {
    expect(policies).toMatch(/iam:CreatePolicyVersion/);
    expect(policies).toMatch(/iam:SetDefaultPolicyVersion/);
    expect(policies).toMatch(/inline policies or AWS managed policies only/);
  });

  test("cites the import wizard placeholders, not LambdaExecutionRole", () => {
    expect(policies).not.toMatch(/LambdaExecutionRole/);
    expect(policies).toMatch(/<read-only-discovery-role>/);
    expect(policies).toMatch(/<read-only-analysis-role>/);
    expect(policies).toMatch(/<invoke-role>/);
    expect(policies).not.toMatch(/The policies below/);
  });

  test("names the one customer-account role the code fixes, citadel-agent-<invoke role name>, and does not claim no name is fixed", () => {
    expect(policies).toMatch(/`citadel-agent-<invoke role name>`/);
    expect(policies).toMatch(
      /Citadel does not fix the names of the roles you give it/,
    );
    expect(policies).toMatch(/name every role you give Citadel with it/);
    expect(policies).toMatch(/vendImportCredentials/);
    expect(policies).not.toMatch(/does not fix the name of a customer role/);
    expect(policies).not.toMatch(
      /no name pattern in the code can be copied here/,
    );
  });

  test("the BoundCitadelSessions bullet does not claim every IAM verb is covered", () => {
    expect(policies).toMatch(/cover the verb of every non-read IAM action in/);
    expect(policies).not.toMatch(/cover every IAM action verb/);
  });

  test("ProtectCitadelRoles also denies tagging, untagging and changing the description of the role", () => {
    const [scp] = jsonBlocks(policies).map((b) => JSON.parse(b));
    const protect = scp.Statement.find(
      (s: { Sid: string }) => s.Sid === "ProtectCitadelRoles",
    );
    for (const a of [
      "iam:TagRole",
      "iam:UntagRole",
      "iam:UpdateRoleDescription",
    ]) {
      expect(protect.Action).toContain(a);
    }
  });
});

describe("the two docs carry the same customer-side policies", () => {
  test("the SCP and the RCP are identical in both docs", () => {
    const [a, b] = ["AGENT_IMPORT.md", "DATASTORES_INTEGRATIONS.md"].map((f) =>
      jsonBlocks(section(read(f), POLICY_HEADING)).map((x) => JSON.parse(x)),
    );
    expect(a).toHaveLength(2);
    expect(b).toEqual(a);
  });

  test("the SCP leaves sts:AssumeRole and IAM reads alone", () => {
    const [scp] = jsonBlocks(
      section(read("AGENT_IMPORT.md"), POLICY_HEADING),
    ).map((x) => JSON.parse(x));
    const denied: string[] = scp.Statement.flatMap(
      (s: { Action: string | string[] }) => [s.Action].flat(),
    );
    expect(
      denied.some((a) =>
        /^(sts:|iam:Get|iam:List|iam:Generate|iam:Simulate|\*$|iam:\*$)/.test(a),
      ),
    ).toBe(false);
  });

  test("the RCP denies sts:AssumeRole to callers outside the organization and the platform account", () => {
    const [, rcp] = jsonBlocks(
      section(read("AGENT_IMPORT.md"), POLICY_HEADING),
    ).map((x) => JSON.parse(x));
    const stmt = rcp.Statement[0];
    expect(stmt.Effect).toBe("Deny");
    expect(stmt.Action).toBe("sts:AssumeRole");
    expect(Object.keys(stmt.Condition.StringNotEquals).sort()).toEqual([
      "aws:PrincipalAccount",
      "aws:PrincipalOrgID",
    ]);
  });

  test("BoundCitadelSessions covers every non-read IAM action checked, including PassRole", () => {
    const [scp] = jsonBlocks(
      section(read("AGENT_IMPORT.md"), POLICY_HEADING),
    ).map((x) => JSON.parse(x));
    const bound = scp.Statement.find(
      (s: { Sid: string }) => s.Sid === "BoundCitadelSessions",
    );
    const patterns: string[] = [bound.Action].flat();
    const covers = (action: string): boolean =>
      patterns.some((p) => {
        const re = new RegExp(
          "^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$",
        );
        return re.test(action);
      });
    for (const a of [
      "iam:PassRole",
      "iam:PassWorkloadIdentityTemplate",
      "iam:AddUserToGroup",
      "iam:SetDefaultPolicyVersion",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:UploadSSHPublicKey",
      "iam:CreatePolicyVersion",
      "iam:DeleteRole",
    ]) {
      expect([a, covers(a)]).toEqual([a, true]);
    }
    for (const a of [
      "iam:GetRole",
      "iam:ListRoles",
      "iam:GenerateServiceLastAccessedDetails",
      "iam:SimulatePrincipalPolicy",
    ]) {
      expect([a, covers(a)]).toEqual([a, false]);
    }
  });
});
