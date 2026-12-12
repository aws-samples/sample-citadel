/**
 * Tests for scripts/report-worker-egress.mjs (CIT-781).
 *
 * The script is run as a CLI. Its AWS CLI is replaced by a fake (`--aws-cli`) that
 * answers from a fixture file and logs every call, so no test makes an AWS call.
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.resolve(__dirname, "..", "report-worker-egress.mjs");
const ACCOUNT = "123456789012"; // synthetic id from the live-identifier allowlist
const FUNCTION_NAME = "citadel-worker-wrapper-dev";

const FAKE_AWS = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_AWS_LOG, JSON.stringify(args) + '\\n');
const fixture = JSON.parse(fs.readFileSync(process.env.FAKE_AWS_FIXTURE, 'utf8'));
const key = args[0] + ' ' + args[1];
if (fixture.fail && fixture.fail.includes(key)) {
  process.stderr.write((fixture.failStderr || 'simulated AWS failure') + '\\n');
  process.exit(254);
}
const body = fixture.responses[key];
if (body === undefined) {
  process.stderr.write('no fixture for ' + key + '\\n');
  process.exit(253);
}
process.stdout.write(JSON.stringify(body));
`;

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-report-"));
  fs.writeFileSync(path.join(dir, "fake-aws.js"), FAKE_AWS, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function lambdaConfig(vpc) {
  const cfg = {
    FunctionName: FUNCTION_NAME,
    FunctionArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:${FUNCTION_NAME}`,
    Role: `arn:aws:iam::${ACCOUNT}:role/worker-role`,
  };
  if (vpc) cfg.VpcConfig = vpc;
  return cfg;
}

const ALL_OUT = {
  GroupId: "sg-open",
  IpPermissionsEgress: [
    { IpProtocol: "-1", IpRanges: [{ CidrIp: "0.0.0.0/0" }], Ipv6Ranges: [] },
  ],
};

function run(
  responses,
  { fail = [], failStderr, args = ["--function", FUNCTION_NAME] } = {},
) {
  fs.writeFileSync(
    path.join(dir, "fixture.json"),
    JSON.stringify({ responses, fail, failStderr }),
  );
  const log = path.join(dir, "calls.log");
  const result = spawnSync(
    process.execPath,
    [SCRIPT, ...args, "--aws-cli", path.join(dir, "fake-aws.js"), "--json"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_AWS_LOG: log,
        FAKE_AWS_FIXTURE: path.join(dir, "fixture.json"),
      },
    },
  );
  const calls = fs.existsSync(log)
    ? fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch (_) {
    /* not JSON: usage error or failure */
  }
  return { ...result, calls, report };
}

function vpcResponses({
  routes,
  sg = ALL_OUT,
  explicit = true,
  subnets = ["subnet-a"],
}) {
  return {
    "lambda get-function-configuration": lambdaConfig({
      VpcId: "vpc-1",
      SubnetIds: subnets,
      SecurityGroupIds: [sg.GroupId],
    }),
    "ec2 describe-subnets": {
      Subnets: subnets.map((id) => ({ SubnetId: id, VpcId: "vpc-1" })),
    },
    "ec2 describe-route-tables": {
      RouteTables: [
        {
          RouteTableId: "rtb-1",
          VpcId: "vpc-1",
          Associations: explicit
            ? subnets.map((id) => ({ SubnetId: id, Main: false }))
            : [{ Main: true }],
          Routes: routes,
        },
      ],
    },
    "ec2 describe-security-groups": { SecurityGroups: [sg] },
  };
}

const NAT_DEFAULT = [
  { DestinationCidrBlock: "0.0.0.0/0", NatGatewayId: "nat-1", State: "active" },
];

describe("report-worker-egress", () => {
  test("a function with no VpcConfig is reported open to the internet", () => {
    const r = run({ "lambda get-function-configuration": lambdaConfig(null) });
    expect(r.status).toBe(0);
    expect(r.report.verdict).toBe("open");
    expect(r.report.reason).toMatch(/not attached to a VPC/);
    expect(r.calls).toHaveLength(1);
  });

  test("an empty VpcConfig (no subnets) is also open", () => {
    const r = run({
      "lambda get-function-configuration": lambdaConfig({
        SubnetIds: [],
        SecurityGroupIds: [],
        VpcId: "",
      }),
    });
    expect(r.report.verdict).toBe("open");
  });

  test("a default route to a NAT gateway with open security-group egress is open", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("open");
    expect(r.report.reason).toMatch(/NAT gateway/);
  });

  test("a subnet with no explicit association uses the main route table", () => {
    const r = run(
      vpcResponses({
        explicit: false,
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("open");
  });

  test("a route table with only local routes is closed", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "10.0.0.0/16",
            GatewayId: "local",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("closed");
  });

  test("a default route to an internet gateway is not counted: Lambda interfaces have no public address", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            GatewayId: "igw-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("closed");
    expect(JSON.stringify(r.report)).toMatch(/internet gateway/);
  });

  test("a blackholed default route is closed", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            NatGatewayId: "nat-1",
            State: "blackhole",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("closed");
  });

  test("a default route through a transit gateway is open, not assumed closed", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            TransitGatewayId: "tgw-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("open");
  });

  test("a NAT route with security-group egress limited to a private range is closed", () => {
    const sg = {
      GroupId: "sg-private",
      IpPermissionsEgress: [
        {
          IpProtocol: "tcp",
          FromPort: 443,
          ToPort: 443,
          IpRanges: [{ CidrIp: "10.0.0.0/16" }],
          Ipv6Ranges: [],
        },
      ],
    };
    const r = run(
      vpcResponses({
        sg,
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("closed");
  });

  test("a NAT route with egress open on a non-web TCP port (8443, 22) is open", () => {
    for (const port of [8443, 22]) {
      const sg = {
        GroupId: "sg-port",
        IpPermissionsEgress: [
          {
            IpProtocol: "tcp",
            FromPort: port,
            ToPort: port,
            IpRanges: [{ CidrIp: "0.0.0.0/0" }],
            Ipv6Ranges: [],
          },
        ],
      };
      const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
      expect(r.report.verdict).toBe("open");
      expect(r.report.reason).toMatch(/outbound TCP traffic/);
    }
  });

  test("tcp egress on a non-web port to a public /8 is unknown", () => {
    const sg = {
      GroupId: "sg-8443-slash8",
      IpPermissionsEgress: [
        {
          IpProtocol: "tcp",
          FromPort: 8443,
          ToPort: 8443,
          IpRanges: [{ CidrIp: "52.0.0.0/8" }],
          Ipv6Ranges: [],
        },
      ],
    };
    const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
    expect(r.report.verdict).toBe("unknown");
  });

  test("udp-only and icmp-only egress to 0.0.0.0/0 is closed", () => {
    for (const rule of [
      { IpProtocol: "udp", FromPort: 53, ToPort: 53 },
      { IpProtocol: "icmp", FromPort: -1, ToPort: -1 },
    ]) {
      const sg = {
        GroupId: "sg-nontcp",
        IpPermissionsEgress: [
          { ...rule, IpRanges: [{ CidrIp: "0.0.0.0/0" }], Ipv6Ranges: [] },
        ],
      };
      const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
      expect(r.report.verdict).toBe("closed");
    }
  });

  test("the report says udp and icmp egress and published versions are not checked", () => {
    const r = run({ "lambda get-function-configuration": lambdaConfig(null) });
    const text = r.report.notChecked.join(" ");
    expect(text).toMatch(/udp and icmp/i);
    expect(text).toMatch(/published version or alias/);
  });

  describe("IPv6 default route through an internet gateway", () => {
    const V6_IGW = [
      {
        DestinationIpv6CidrBlock: "::/0",
        GatewayId: "igw-1",
        State: "active",
      },
    ];
    const V4_IGW = [
      {
        DestinationCidrBlock: "0.0.0.0/0",
        GatewayId: "igw-1",
        State: "active",
      },
    ];
    const sgAny = {
      GroupId: "sg-v6",
      IpPermissionsEgress: [
        {
          IpProtocol: "-1",
          IpRanges: [{ CidrIp: "0.0.0.0/0" }],
          Ipv6Ranges: [{ CidrIpv6: "::/0" }],
        },
      ],
    };
    function withVpc(routes, extra) {
      const responses = vpcResponses({ routes, sg: sgAny });
      const cfg = responses["lambda get-function-configuration"];
      cfg.VpcConfig = { ...cfg.VpcConfig, ...extra };
      return responses;
    }

    test("::/0 via an internet gateway with Ipv6AllowedForDualStack true is open", () => {
      const r = run(withVpc(V6_IGW, { Ipv6AllowedForDualStack: true }));
      expect(r.report.verdict).toBe("open");
      expect(r.report.reason).toMatch(/internet gateway \(IPv6\)/);
    });

    test("::/0 via an internet gateway with the flag false or absent is closed", () => {
      for (const extra of [{ Ipv6AllowedForDualStack: false }, {}]) {
        const r = run(withVpc(V6_IGW, extra));
        expect(r.report.verdict).toBe("closed");
      }
    });

    const igw6 = (extra) => ({ GatewayId: "igw-1", State: "active", ...extra });
    const NON_DEFAULT_V6_VIA_IGW = {
      "2000::/3 (all global unicast)": [
        igw6({ DestinationIpv6CidrBlock: "2000::/3" }),
      ],
      "split ::/1 and 8000::/1": [
        igw6({ DestinationIpv6CidrBlock: "::/1" }),
        igw6({ DestinationIpv6CidrBlock: "8000::/1" }),
      ],
      "a prefix list": [igw6({ DestinationPrefixListId: "pl-1" })],
    };

    test.each(Object.entries(NON_DEFAULT_V6_VIA_IGW))(
      "dual-stack true, egress to ::/0, %s via an internet gateway is unknown",
      (_name, routes) => {
        const r = run(withVpc(routes, { Ipv6AllowedForDualStack: true }));
        expect(r.report.verdict).toBe("unknown");
      },
    );

    test.each(Object.entries(NON_DEFAULT_V6_VIA_IGW))(
      "the same routes (%s) with the flag false or absent are closed",
      (_name, routes) => {
        for (const extra of [{ Ipv6AllowedForDualStack: false }, {}]) {
          const r = run(withVpc(routes, extra));
          expect(r.report.verdict).toBe("closed");
        }
      },
    );

    test("fc00::/7 via an internet gateway with the flag true is closed", () => {
      const r = run(
        withVpc([igw6({ DestinationIpv6CidrBlock: "fc00::/7" })], {
          Ipv6AllowedForDualStack: true,
        }),
      );
      expect(r.report.verdict).toBe("closed");
    });

    test("a public IPv4 range via an internet gateway stays closed with the flag true", () => {
      const r = run(
        withVpc([igw6({ DestinationCidrBlock: "8.0.0.0/8" })], {
          Ipv6AllowedForDualStack: true,
        }),
      );
      expect(r.report.verdict).toBe("closed");
    });

    test("0.0.0.0/0 via an internet gateway is closed whatever the dual-stack flag", () => {
      for (const extra of [{ Ipv6AllowedForDualStack: true }, {}]) {
        const r = run(withVpc(V4_IGW, extra));
        expect(r.report.verdict).toBe("closed");
      }
    });

    test("a dual-stack ::/0 igw route with no security-group egress to the internet is closed", () => {
      const responses = withVpc(V6_IGW, { Ipv6AllowedForDualStack: true });
      responses["ec2 describe-security-groups"] = {
        SecurityGroups: [
          {
            GroupId: "sg-v6",
            IpPermissionsEgress: [
              {
                IpProtocol: "tcp",
                FromPort: 443,
                ToPort: 443,
                IpRanges: [{ CidrIp: "10.0.0.0/16" }],
                Ipv6Ranges: [],
              },
            ],
          },
        ],
      };
      const r = run(responses);
      expect(r.report.verdict).toBe("closed");
    });
  });

  test("missing route table data gives unknown, never closed", () => {
    const responses = vpcResponses({ routes: [] });
    responses["ec2 describe-route-tables"] = { RouteTables: [] };
    const r = run(responses);
    expect(r.report.verdict).toBe("unknown");
  });

  test("a subnet the describe call did not return gives unknown, never closed", () => {
    const responses = vpcResponses({
      routes: [
        {
          DestinationCidrBlock: "10.0.0.0/16",
          GatewayId: "local",
          State: "active",
        },
      ],
    });
    responses["ec2 describe-subnets"] = { Subnets: [] };
    const r = run(responses);
    expect(r.report.verdict).toBe("unknown");
  });

  test("one open subnet among several makes the function open", () => {
    const responses = vpcResponses({
      subnets: ["subnet-a", "subnet-b"],
      routes: [
        {
          DestinationCidrBlock: "0.0.0.0/0",
          NatGatewayId: "nat-1",
          State: "active",
        },
      ],
    });
    responses["ec2 describe-route-tables"].RouteTables.push({
      RouteTableId: "rtb-2",
      VpcId: "vpc-1",
      Associations: [{ SubnetId: "subnet-b", Main: false }],
      Routes: [
        {
          DestinationCidrBlock: "10.0.0.0/16",
          GatewayId: "local",
          State: "active",
        },
      ],
    });
    responses["ec2 describe-route-tables"].RouteTables[0].Associations = [
      { SubnetId: "subnet-a", Main: false },
    ];
    const r = run(responses);
    expect(r.report.verdict).toBe("open");
  });

  test("the report states what it did not check", () => {
    const r = run({ "lambda get-function-configuration": lambdaConfig(null) });
    expect(r.report.notChecked.join(" ")).toMatch(/network ACL/i);
    expect(r.report.notChecked.join(" ")).toMatch(/firewall/i);
  });

  test("every AWS call is a read: a lambda or ec2 get-/describe- operation", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.calls.length).toBeGreaterThan(1);
    for (const call of r.calls) {
      expect(["lambda", "ec2"]).toContain(call[0]);
      expect(call[1]).toMatch(/^(get|describe)-/);
    }
  });

  test("the output never carries the account id, a role ARN or the function ARN", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/0",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.stdout).not.toContain(ACCOUNT);
    expect(r.stdout).not.toMatch(/arn:aws/);
  });

  test("a function name with shell or option characters is refused before any AWS call", () => {
    for (const bad of ["x; touch y", "--region", "a b", "$(id)", ""]) {
      const r = run({}, { args: ["--function", bad] });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/--function|function name/);
      expect(r.calls).toHaveLength(0);
    }
  });

  test("a missing --function is a usage error", () => {
    const r = run({}, { args: [] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--function is required/);
    expect(r.calls).toHaveLength(0);
  });

  test("an AWS failure exits 2 and prints no verdict", () => {
    const r = run(
      { "lambda get-function-configuration": lambdaConfig(null) },
      { fail: ["lambda get-function-configuration"] },
    );
    expect(r.status).toBe(2);
    expect(r.report).toBeNull();
  });

  test("a failure in a later describe call exits 2 and does not report closed", () => {
    const responses = vpcResponses({ routes: [] });
    const r = run(responses, { fail: ["ec2 describe-security-groups"] });
    expect(r.status).toBe(2);
    expect(r.report).toBeNull();
  });

  test("an AWS error message carrying a caller ARN, a function ARN and the account id is never printed", () => {
    const stderr =
      `An error occurred (AccessDeniedException) when calling the GetFunctionConfiguration operation: ` +
      `User: arn:aws:sts::${ACCOUNT}:assumed-role/x/y is not authorized to perform: lambda:GetFunctionConfiguration ` +
      `on resource: arn:aws:lambda:us-east-1:${ACCOUNT}:function:${FUNCTION_NAME}`;
    const r = run(
      { "lambda get-function-configuration": lambdaConfig(null) },
      { fail: ["lambda get-function-configuration"], failStderr: stderr },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/AccessDeniedException/);
    for (const out of [r.stderr, r.stdout]) {
      expect(out).not.toContain(ACCOUNT);
      expect(out).not.toMatch(/arn:/);
    }
  });

  test("an AWS error without a recognisable code prints no raw CLI text", () => {
    const r = run(
      { "lambda get-function-configuration": lambdaConfig(null) },
      {
        fail: ["lambda get-function-configuration"],
        failStderr: `odd failure for ${ACCOUNT} arn:aws:iam::${ACCOUNT}:role/r`,
      },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).not.toContain(ACCOUNT);
    expect(r.stderr).not.toMatch(/arn:/);
    expect(r.stderr).not.toMatch(/odd failure/);
  });

  test("security-group egress to the internet split in two halves is unknown, not closed", () => {
    const sg = {
      GroupId: "sg-halves",
      IpPermissionsEgress: [
        {
          IpProtocol: "tcp",
          FromPort: 443,
          ToPort: 443,
          IpRanges: [{ CidrIp: "0.0.0.0/1" }, { CidrIp: "128.0.0.0/1" }],
          Ipv6Ranges: [],
        },
      ],
    };
    const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
    expect(r.report.verdict).toBe("unknown");
    expect(r.report.reason).toMatch(/check by hand/);
  });

  test("security-group egress to a public /8 is unknown", () => {
    const sg = {
      GroupId: "sg-slash8",
      IpPermissionsEgress: [
        {
          IpProtocol: "-1",
          IpRanges: [{ CidrIp: "52.0.0.0/8" }],
          Ipv6Ranges: [],
        },
      ],
    };
    const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
    expect(r.report.verdict).toBe("unknown");
  });

  test("security-group egress to a prefix list is unknown", () => {
    const sg = {
      GroupId: "sg-pl",
      IpPermissionsEgress: [
        {
          IpProtocol: "tcp",
          FromPort: 443,
          ToPort: 443,
          IpRanges: [],
          Ipv6Ranges: [],
          PrefixListIds: [{ PrefixListId: "pl-1" }],
        },
      ],
    };
    const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
    expect(r.report.verdict).toBe("unknown");
  });

  test("security-group egress to another security group (a proxy) is unknown", () => {
    const sg = {
      GroupId: "sg-ref",
      IpPermissionsEgress: [
        {
          IpProtocol: "tcp",
          FromPort: 443,
          ToPort: 443,
          IpRanges: [],
          Ipv6Ranges: [],
          UserIdGroupPairs: [{ GroupId: "sg-proxy" }],
        },
      ],
    };
    const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
    expect(r.report.verdict).toBe("unknown");
  });

  test("egress to the group itself and to private ranges only stays closed", () => {
    const sg = {
      GroupId: "sg-self",
      IpPermissionsEgress: [
        {
          IpProtocol: "tcp",
          FromPort: 443,
          ToPort: 443,
          IpRanges: [
            { CidrIp: "10.1.0.0/16" },
            { CidrIp: "172.16.0.0/12" },
            { CidrIp: "192.168.4.0/24" },
            { CidrIp: "100.64.0.0/10" },
            { CidrIp: "169.254.0.0/16" },
          ],
          Ipv6Ranges: [{ CidrIpv6: "fd00::/8" }],
          UserIdGroupPairs: [{ GroupId: "sg-self" }],
        },
      ],
    };
    const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
    expect(r.report.verdict).toBe("closed");
  });

  test("a private range that only looks private (172.0.0.0/8, 10.0.0.0/7) is unknown", () => {
    for (const cidr of ["172.0.0.0/8", "10.0.0.0/7", "not-a-cidr"]) {
      const sg = {
        GroupId: "sg-fake-private",
        IpPermissionsEgress: [
          {
            IpProtocol: "tcp",
            FromPort: 443,
            ToPort: 443,
            IpRanges: [{ CidrIp: cidr }],
            Ipv6Ranges: [],
          },
        ],
      };
      const r = run(vpcResponses({ sg, routes: NAT_DEFAULT }));
      expect(r.report.verdict).toBe("unknown");
    }
  });

  test("a split default route through a NAT gateway is unknown, not closed", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/1",
            NatGatewayId: "nat-1",
            State: "active",
          },
          {
            DestinationCidrBlock: "128.0.0.0/1",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("unknown");
    expect(r.report.reason).toMatch(/check by hand/);
  });

  test("a route to a public range through a transit gateway, peering or appliance is unknown", () => {
    for (const target of [
      { TransitGatewayId: "tgw-1" },
      { VpcPeeringConnectionId: "pcx-1" },
      { NetworkInterfaceId: "eni-1" },
    ]) {
      const r = run(
        vpcResponses({
          routes: [
            { DestinationCidrBlock: "52.0.0.0/8", State: "active", ...target },
          ],
        }),
      );
      expect(r.report.verdict).toBe("unknown");
    }
  });

  test("a prefix-list route through a NAT gateway is unknown", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationPrefixListId: "pl-1",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("unknown");
  });

  test("local, gateway-endpoint and private-range routes do not turn closed into unknown", () => {
    const r = run(
      vpcResponses({
        routes: [
          {
            DestinationCidrBlock: "10.0.0.0/16",
            GatewayId: "local",
            State: "active",
          },
          {
            DestinationPrefixListId: "pl-s3",
            GatewayId: "vpce-1",
            State: "active",
          },
          {
            DestinationCidrBlock: "10.9.0.0/16",
            TransitGatewayId: "tgw-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("closed");
  });

  test("a split route with security-group egress that allows no TCP traffic is closed", () => {
    const sg = {
      GroupId: "sg-none",
      IpPermissionsEgress: [
        {
          IpProtocol: "udp",
          FromPort: 53,
          ToPort: 53,
          IpRanges: [{ CidrIp: "0.0.0.0/0" }],
          Ipv6Ranges: [],
        },
      ],
    };
    const r = run(
      vpcResponses({
        sg,
        routes: [
          {
            DestinationCidrBlock: "0.0.0.0/1",
            NatGatewayId: "nat-1",
            State: "active",
          },
        ],
      }),
    );
    expect(r.report.verdict).toBe("closed");
  });

  test("split security-group egress without any route is closed", () => {
    const sg = {
      GroupId: "sg-halves",
      IpPermissionsEgress: [
        {
          IpProtocol: "-1",
          IpRanges: [{ CidrIp: "0.0.0.0/1" }],
          Ipv6Ranges: [],
        },
      ],
    };
    const r = run(vpcResponses({ sg, routes: [] }));
    expect(r.report.verdict).toBe("closed");
  });

  test("the default output is readable text with the verdict on the first line", () => {
    fs.writeFileSync(
      path.join(dir, "fixture.json"),
      JSON.stringify({
        responses: { "lambda get-function-configuration": lambdaConfig(null) },
      }),
    );
    const r = spawnSync(
      process.execPath,
      [
        SCRIPT,
        "--function",
        FUNCTION_NAME,
        "--aws-cli",
        path.join(dir, "fake-aws.js"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          FAKE_AWS_LOG: path.join(dir, "calls.log"),
          FAKE_AWS_FIXTURE: path.join(dir, "fixture.json"),
        },
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n")[0]).toMatch(/^Worker egress: OPEN/);
  });
});
