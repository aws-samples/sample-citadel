/**
 * Guard (CIT-774): every by-id agent mutator applies the creator-only DRAFT
 * rule through the one helper `assertMayWriteRecordById`, so a new write path
 * cannot skip it.
 *
 * The check reads the source of the two resolvers. A function is a by-id
 * mutator when it is on the list below, or when it calls the role gate of
 * agent writes (`assertMayChangeAgent`, or `assertAgentCodeAccess` with the
 * write role). A mutator that is neither on the list nor calls the helper fails
 * this test.
 */
import * as fs from "fs";
import * as path from "path";

const LAMBDA_DIR = path.join(__dirname, "..");

const MUTATORS: Array<{ file: string; fn: string }> = [
  { file: "agent-code-resolver.ts", fn: "updateAgentCode" },
  { file: "agent-config-resolver.ts", fn: "updateAgentConfigRegistry" },
  { file: "agent-config-resolver.ts", fn: "publishAgentManifestRegistry" },
  { file: "agent-config-resolver.ts", fn: "deleteAgentConfigRegistry" },
  { file: "agent-config-resolver.ts", fn: "deleteAgentConfig" },
];

/** Name -> source text of every top-level function in a file. */
function functionBodies(file: string): Map<string, string> {
  const source = fs.readFileSync(path.join(LAMBDA_DIR, file), "utf8");
  const lines = source.split("\n");
  const bodies = new Map<string, string>();
  let name: string | undefined;
  let start = 0;
  lines.forEach((line, i) => {
    const m = /^(?:export )?(?:async )?function (\w+)\(/.exec(line);
    if (m) {
      name = m[1];
      start = i;
    }
    if (name && line === "}") {
      bodies.set(name, lines.slice(start, i + 1).join("\n"));
      name = undefined;
    }
  });
  return bodies;
}

const HELPER_CALL = /\bassertMayWriteRecordById\(/;

describe("by-id agent mutators use assertMayWriteRecordById (CIT-774)", () => {
  test.each(MUTATORS)("$fn in $file calls the helper", ({ file, fn }) => {
    const body = functionBodies(file).get(fn);

    expect(body).toBeDefined();
    expect(body).toMatch(HELPER_CALL);
  });

  test.each(["agent-code-resolver.ts", "agent-config-resolver.ts"])(
    "every function in %s that uses the agent write role gate calls the helper",
    (file) => {
      const offenders: string[] = [];
      for (const [fn, body] of functionBodies(file)) {
        const usesRoleGate =
          /\bassertMayChangeAgent\(/.test(body) ||
          /\bassertAgentCodeAccess\([^)]*REQUIRED_WRITE_ROLE/.test(body);
        // assertMayChangeAgent itself is the gate, not a mutator.
        if (fn === "assertMayChangeAgent") continue;
        if (usesRoleGate && !HELPER_CALL.test(body)) offenders.push(fn);
      }

      expect(offenders).toEqual([]);
    },
  );
});
