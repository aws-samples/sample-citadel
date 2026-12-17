/**
 * CIT-860: the external evaluator's HTTP_ENDPOINT path sends its request
 * through the destination guard.
 *
 * The evaluator target is registered by an organisation, so it is
 * caller-supplied, and the request carries the case, the artifact and (with a
 * secret-backed auth mode) a credential. None of these tests injects `fetchFn`:
 * they exercise the default path. The global fetch is spied on and must never
 * be called, and a refused target must not read its secret.
 */
import { createExternalEvaluator } from "../eval-external-evaluator-adapter";
import type { SafeFetchTransport } from "../../../utils/url-safety";
import type {
  EvalCaseForScoring,
  EvalCaseRowForScoring,
  ScoringArtifact,
} from "../eval-scoring";

const mockHttpsRequest = jest.fn();
jest.mock("https", () => ({
  ...jest.requireActual("https"),
  request: (...args: unknown[]) => mockHttpsRequest(...args),
}));

const caseRow: EvalCaseRowForScoring = {
  evalRunId: "run-1",
  caseId: "case-1",
  orgId: "org-1",
  caseKind: "CONVERSATION",
  targetAdapter: "conversation",
  status: "COMPLETED",
};
const artifact: ScoringArtifact = {
  kind: "conversation",
  finalAnswerText: "hello",
  executionNodeOutputs: [],
  findings: [],
  costRows: [],
};
const evalCase: EvalCaseForScoring = {
  suiteId: "suite-1",
  caseId: "case-1",
  requiredTools: [],
  forbiddenTools: [],
};

const PUBLIC_IP = "93.184.216.34";
const SCORE = {
  dimension: "org.acme.tone",
  status: "SCORED",
  basis: "DETERMINISTIC",
  verdict: { kind: "score", score: 0.8 },
  detail: "ok",
};

function evaluatorFor(
  target: string,
  extra: {
    dnsLookup?: (host: string) => Promise<string[]>;
    transport?: SafeFetchTransport;
    resolveSecret?: (ref: string) => Promise<string>;
  } = {},
) {
  return createExternalEvaluator({
    id: "org.acme.tone-evaluator",
    dimensions: ["org.acme.tone"],
    invocation: {
      protocol: "HTTP_ENDPOINT",
      target,
      auth: {
        mode: "API_KEY",
        secretRef: "arn:aws:secretsmanager:x:y:secret:z",
      },
      mode: "sync",
    },
    ...extra,
  });
}

let globalFetch: jest.SpyInstance;

beforeEach(() => {
  globalFetch = jest
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("global fetch must not be used"));
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  mockHttpsRequest.mockReset();
  mockHttpsRequest.mockImplementation(() => {
    throw new Error("no socket may be opened in this test");
  });
});

afterEach(() => {
  globalFetch.mockRestore();
  jest.restoreAllMocks();
});

const REFUSED_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ["loopback literal", "https://127.0.0.1/score"],
  ["IPv6 loopback", "https://[::1]/score"],
  ["cloud metadata address", "https://169.254.169.254/latest/meta-data/"],
  ["RFC 1918 literal", "https://10.0.0.5/score"],
  ["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]/score"],
  ["decimal IPv4 spelling of loopback", "https://2130706433/score"],
  ["plain http to a public name", "http://evaluator.example.com/score"],
  [
    "userinfo that hides a private host",
    "https://evaluator.example.com@127.0.0.1/",
  ],
];

describe("createExternalEvaluator HTTP_ENDPOINT egress (CIT-860)", () => {
  it.each(REFUSED_TARGETS)(
    "refuses %s: no request, no secret read, no contribution",
    async (_label, target) => {
      const resolveSecret = jest.fn(async () => "s3cret");

      const out = await evaluatorFor(target, {
        dnsLookup: async () => [PUBLIC_IP],
        resolveSecret,
      }).score(caseRow, artifact, evalCase);

      expect(out).toEqual([]);
      expect(globalFetch).not.toHaveBeenCalled();
      expect(mockHttpsRequest).not.toHaveBeenCalled();
      expect(resolveSecret).not.toHaveBeenCalled();
    },
  );

  it("refuses a name that resolves to a private address, and sends no credential", async () => {
    const out = await evaluatorFor("https://evaluator.example.com/score", {
      dnsLookup: async () => ["10.0.0.7"],
      resolveSecret: async () => "s3cret",
    }).score(caseRow, artifact, evalCase);

    expect(out).toEqual([]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(mockHttpsRequest).not.toHaveBeenCalled();
  });

  it("refuses a name when any one DNS answer is private (rebinding mix)", async () => {
    const out = await evaluatorFor("https://evaluator.example.com/score", {
      dnsLookup: async () => [PUBLIC_IP, "169.254.169.254"],
    }).score(caseRow, artifact, evalCase);

    expect(out).toEqual([]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(mockHttpsRequest).not.toHaveBeenCalled();
  });

  it("posts to a public https target through safeFetch, with the credential, not the global fetch", async () => {
    const transport = jest.fn(async () => ({
      status: 200,
      headers: {},
      body: Buffer.from(JSON.stringify([SCORE])),
    }));

    const out = await evaluatorFor("https://evaluator.example.com/score", {
      dnsLookup: async () => [PUBLIC_IP],
      transport: transport as unknown as SafeFetchTransport,
      resolveSecret: async () => "s3cret",
    }).score(caseRow, artifact, evalCase);

    expect(out).toEqual([SCORE]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0] as unknown as [
      string,
      { method: string; headers: Record<string, string>; body: string },
    ];
    expect(url).toBe("https://evaluator.example.com/score");
    expect(init.method).toBe("POST");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ caseRow, artifact, evalCase });
  });

  it("connects to the address that was judged, never to the name", async () => {
    const seen: Array<{ hostname?: string; servername?: string }> = [];
    mockHttpsRequest.mockImplementation(
      (opts: { hostname?: string; servername?: string }) => {
        seen.push({ hostname: opts.hostname, servername: opts.servername });
        throw new Error("stop before the network");
      },
    );

    const out = await evaluatorFor("https://evaluator.example.com/score", {
      dnsLookup: async () => [PUBLIC_IP],
    }).score(caseRow, artifact, evalCase);

    expect(out).toEqual([]);
    expect(seen).toEqual([
      { hostname: PUBLIC_IP, servername: "evaluator.example.com" },
    ]);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("keeps the module off the global fetch", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("fs") as typeof import("fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("path") as typeof import("path");
    const text = fs.readFileSync(
      path.join(__dirname, "..", "eval-external-evaluator-adapter.ts"),
      "utf8",
    );
    const code = text
      .split("\n")
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .join("\n");
    expect(code).not.toMatch(/globalThis\.fetch/);
  });
});
