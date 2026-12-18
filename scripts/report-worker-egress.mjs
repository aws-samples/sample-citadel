#!/usr/bin/env node
/**
 * Read-only report of the network path of the agent runner Lambda (CIT-781).
 *
 * The agent runner function runs agent code in a child process of the same
 * execution environment (arbiter/workerWrapper/agent_runner_host.py,
 * `_spawn_agent_child`; the worker function runs no agent code since CIT-812),
 * so the child has the network the function has. Pass the runner's name
 * (`citadel-agent-runner-tenant-<env>`). This script reads the function's VPC
 * settings and says whether a route to the internet exists. It answers one
 * question for the capability brokers (docs/RISK_REGISTER.md, RR-17): can agent
 * code reach the internet without going through a broker?
 *
 * Every AWS call is a `lambda get-*` or `ec2 describe-*` call through the AWS
 * CLI; anything else is refused before it runs. The output carries no account
 * id and no ARN, and an AWS error prints only its error code, never the CLI text
 * (which carries the caller and function ARNs).
 *
 * Verdicts:
 *   open     a route to the internet exists, or the function is not in a VPC
 *            (Lambda's default network is open outbound).
 *   closed   in a VPC, and on every subnet no route to a public destination exists
 *            or the security groups allow no outbound TCP traffic (any port;
 *            agent code can use any port) beyond the private ranges.
 *   unknown  an answer was missing, or it is one the script does not interpret
 *            (security-group egress to a restricted public range, a prefix list or
 *            another group; a route to a public range that is not the default
 *            route), so no verdict is given. `unknown` is never read as `closed`.
 * Only routes and security groups are checked, and only TCP egress (protocol tcp
 * or -1, whatever the port range) counts. UDP and ICMP egress, network ACLs, a
 * network firewall, a DNS firewall, an egress proxy, VPC endpoint policies and the
 * VPC settings of a published version or alias are not (`notChecked` in the
 * report).
 *
 * Internet gateways: a Lambda interface has no public IPv4 address, so a
 * 0.0.0.0/0 route through an internet gateway gives no internet and is not counted.
 * That rule does not carry over to IPv6. With VpcConfig.Ipv6AllowedForDualStack
 * true, the interface of a dual-stack subnet has a public IPv6 address, and a
 * ::/0 route through an internet gateway does reach the internet; it counts. An
 * IPv6 route through an internet gateway to any other non-private destination
 * (2000::/3, a split ::/1 + 8000::/1) or to a prefix list gives `unknown`; with the
 * flag false or absent, and for IPv4 destinations, such routes are ignored.
 *
 * Usage: node scripts/report-worker-egress.mjs --function <name> [--region <r>]
 *          [--profile <p>] [--json] [--aws-cli <path>]
 * Exit:  0 report written, 1 usage error, 2 an AWS call failed.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FUNCTION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
const READ_ONLY = /^(get|describe)-[a-z-]+$/;
const AWS_SERVICES = new Set(["lambda", "ec2"]);

const NOT_CHECKED = [
  "udp and icmp egress (DNS tunnelling)",
  "the VPC settings of a published version or alias (only $LATEST is read)",
  "network ACLs on the subnets",
  "a network firewall, DNS firewall or egress proxy",
  "VPC endpoint policies",
  "what the agent child can do with the network (it has the function network; no code in the repository restricts it)",
];

class UsageError extends Error {}
class AwsError extends Error {}

function parseArgs(argv) {
  const opts = { json: false, awsCli: "aws" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (
      ["--function", "--region", "--profile", "--aws-cli"].includes(arg)
    ) {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      i += 1;
      opts[
        {
          "--function": "functionName",
          "--region": "region",
          "--profile": "profile",
          "--aws-cli": "awsCli",
        }[arg]
      ] = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (!opts.functionName) throw new UsageError("--function is required");
  if (!FUNCTION_NAME.test(opts.functionName))
    throw new UsageError(
      "--function must be a function name, not an ARN or a path",
    );
  if (opts.region !== undefined && !REGION.test(opts.region))
    throw new UsageError("--region is not a region name");
  if (opts.profile !== undefined && !PROFILE.test(opts.profile))
    throw new UsageError("--profile is not a profile name");
  return opts;
}

/**
 * What may be printed about a failed call: the error code only. The CLI's own text
 * names the caller and the function by ARN, which carries the account id.
 */
function describeFailure(err) {
  const match = /\(([A-Za-z][A-Za-z0-9]{2,63})\)/.exec(
    String(err.stderr || ""),
  );
  if (match) return match[1];
  if (err.code === "ENOENT") return "the AWS CLI could not be started";
  if (typeof err.status === "number")
    return `the AWS CLI exited with status ${err.status}`;
  return "the AWS CLI call failed";
}

/** One read-only AWS CLI call; returns the parsed JSON. */
function awsRead(opts, service, operation, args) {
  if (!AWS_SERVICES.has(service) || !READ_ONLY.test(operation)) {
    throw new AwsError(
      `refused a call that is not a read: ${service} ${operation}`,
    );
  }
  const argv = [service, operation, ...args, "--output", "json"];
  if (opts.region) argv.push("--region", opts.region);
  if (opts.profile) argv.push("--profile", opts.profile);
  try {
    const out = execFileSync(opts.awsCli, argv, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(out);
  } catch (err) {
    throw new AwsError(
      `${service} ${operation} failed: ${describeFailure(err)}`,
    );
  }
}

const IPV4_ANY = "0.0.0.0/0";
const IPV6_ANY = "::/0";

const PRIVATE_V4 = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
];

function v4ToInt(text) {
  const parts = text.split(".");
  if (
    parts.length !== 4 ||
    !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
  )
    return null;
  return parts.reduce((acc, p) => acc * 256 + Number(p), 0);
}

/** True when the CIDR lies wholly inside the private ranges. An unparseable CIDR is not private. */
function isPrivateCidr(cidr) {
  if (typeof cidr !== "string") return false;
  const [addr, lenText, extra] = cidr.split("/");
  if (extra !== undefined || !/^\d{1,3}$/.test(lenText || "")) return false;
  const len = Number(lenText);
  if (addr.includes(":")) {
    if (len > 128) return false;
    const first = parseInt(addr.split(":")[0] || "0", 16);
    if (Number.isNaN(first)) return false;
    return (
      (first >= 0xfc00 && first <= 0xfdff && len >= 7) ||
      (first >= 0xfe80 && first <= 0xfebf && len >= 10)
    );
  }
  const ip = v4ToInt(addr);
  if (ip === null || len > 32) return false;
  return PRIVATE_V4.some(([base, baseLen]) => {
    if (len < baseLen) return false;
    const mask = baseLen === 0 ? 0 : (0xffffffff << (32 - baseLen)) >>> 0;
    return (ip & mask) >>> 0 === (v4ToInt(base) & mask) >>> 0;
  });
}

/**
 * Classifies a route by destination and target:
 *   null      not relevant (local, gateway endpoint, private destination, unusable target)
 *   'default' a default route through a usable target
 *   'partial' a route to some other destination that is not provably private, through a usable target
 * Returns { kind, via } for the last two.
 */
function routeKind(route, ipv6Allowed = false) {
  const isDefault =
    route.DestinationCidrBlock === IPV4_ANY ||
    route.DestinationIpv6CidrBlock === IPV6_ANY;
  if (route.State && route.State !== "active")
    return isDefault ? { kind: "unusable", via: "blackhole route" } : null;
  if (
    route.GatewayId === "local" ||
    (route.GatewayId && route.GatewayId.startsWith("vpce-"))
  )
    return null;
  let via;
  if (route.NatGatewayId) via = "NAT gateway";
  else if (route.GatewayId && route.GatewayId.startsWith("igw-")) {
    if (route.DestinationIpv6CidrBlock === IPV6_ANY && ipv6Allowed)
      return { kind: "default", via: "internet gateway (IPv6)" };
    // Dual-stack: any other IPv6 destination (2000::/3, a split ::/1 + 8000::/1) or a
    // prefix list (it may hold IPv6 ranges) through an internet gateway can reach the
    // internet, so it is not provably closed. An IPv4 destination stays ignored.
    if (
      ipv6Allowed &&
      !route.DestinationCidrBlock &&
      !(
        route.DestinationIpv6CidrBlock &&
        isPrivateCidr(route.DestinationIpv6CidrBlock)
      )
    )
      return { kind: "partial", via: "internet gateway (IPv6)" };
    return isDefault
      ? {
          kind: "unusable",
          via: "internet gateway (a Lambda interface has no public IPv4 address, so it gives no internet)",
        }
      : null;
  } else if (route.EgressOnlyInternetGatewayId)
    via = "egress-only internet gateway";
  else if (route.TransitGatewayId) via = "transit gateway";
  else if (route.VpcPeeringConnectionId) via = "VPC peering connection";
  else if (route.NetworkInterfaceId || route.InstanceId)
    via = "network appliance";
  else if (route.GatewayId && route.GatewayId.startsWith("vgw-"))
    via = "virtual private gateway";
  else via = "unrecognised target";
  if (isDefault) return { kind: "default", via };
  const destination =
    route.DestinationCidrBlock || route.DestinationIpv6CidrBlock;
  if (destination && isPrivateCidr(destination)) return null;
  return { kind: "partial", via };
}

/** Any TCP rule counts, whatever the port range: agent code can connect to any port. */
function coversTcp(rule) {
  return rule.IpProtocol === "-1" || rule.IpProtocol === "tcp";
}

/**
 * What a group lets out over TCP:
 *   'any'   to 0.0.0.0/0 or ::/0
 *   'other' to a range, prefix list or group the script does not interpret
 *           (anything that is not wholly private and not the group itself)
 *   'none'  nowhere beyond the private ranges
 */
function groupTcpEgress(group) {
  let result = "none";
  for (const rule of group.IpPermissionsEgress || []) {
    if (!coversTcp(rule)) continue;
    const v4 = (rule.IpRanges || []).map((r) => r.CidrIp);
    const v6 = (rule.Ipv6Ranges || []).map((r) => r.CidrIpv6);
    if (v4.includes(IPV4_ANY) || v6.includes(IPV6_ANY)) return "any";
    if (
      [...v4, ...v6].some((cidr) => !isPrivateCidr(cidr)) ||
      (rule.PrefixListIds || []).length > 0 ||
      (rule.UserIdGroupPairs || []).some(
        (pair) =>
          pair.GroupId !== group.GroupId ||
          pair.UserId ||
          pair.VpcPeeringConnectionId,
      )
    ) {
      result = "other";
    }
  }
  return result;
}

/**
 * Pure classification. `data` holds the answers of the read calls:
 * { config, subnets, routeTables, mainRouteTables, securityGroups }.
 */
export function classify(data) {
  const vpc = data.config.VpcConfig || {};
  const subnetIds = vpc.SubnetIds || [];
  if (subnetIds.length === 0) {
    return {
      verdict: "open",
      reason:
        "The function is not attached to a VPC, so it has the default Lambda network with outbound internet access.",
      subnets: [],
    };
  }

  const ipv6Allowed = vpc.Ipv6AllowedForDualStack === true;
  const groupIds = vpc.SecurityGroupIds || [];
  const groups = groupIds.map((id) =>
    (data.securityGroups || []).find((g) => g.GroupId === id),
  );
  const groupsKnown = groupIds.length > 0 && groups.every(Boolean);
  const egress = !groupsKnown
    ? null
    : groups.some((g) => groupTcpEgress(g) === "any")
      ? "any"
      : groups.some((g) => groupTcpEgress(g) === "other")
        ? "other"
        : "none";

  const subnets = subnetIds.map((subnetId) => {
    const subnet = (data.subnets || []).find((s) => s.SubnetId === subnetId);
    if (!subnet)
      return {
        subnetId,
        state: "unknown",
        note: "the subnet was not returned",
      };
    const explicit = (data.routeTables || []).find((rt) =>
      (rt.Associations || []).some((a) => a.SubnetId === subnetId),
    );
    const table =
      explicit ||
      (data.mainRouteTables || []).find(
        (rt) =>
          rt.VpcId === subnet.VpcId &&
          (rt.Associations || []).some((a) => a.Main),
      );
    if (!table)
      return {
        subnetId,
        state: "unknown",
        note: "no route table was returned",
      };
    const kinds = (table.Routes || [])
      .map((route) => routeKind(route, ipv6Allowed))
      .filter(Boolean);
    const usable = kinds.find((k) => k.kind === "default");
    if (usable)
      return {
        subnetId,
        state: "route",
        note: `default route through a ${usable.via}`,
      };
    const partial = kinds.find((k) => k.kind === "partial");
    if (partial) {
      return {
        subnetId,
        state: "partial",
        note: `a route to a public or unrecognised range through ${/^[aeiou]/.test(partial.via) ? "an" : "a"} ${partial.via}; check by hand`,
      };
    }
    const unusable = kinds.find((k) => k.kind === "unusable");
    if (unusable)
      return {
        subnetId,
        state: "no-route",
        note: `default route is not usable: ${unusable.via}`,
      };
    return { subnetId, state: "no-route", note: "no default route" };
  });

  const routed = subnets.filter((s) => s.state === "route");
  const partial = subnets.filter((s) => s.state === "partial");
  const reachable = [...routed, ...partial];
  if (reachable.length > 0 && egress === null) {
    return {
      verdict: "unknown",
      reason:
        "A subnet has a route and the security group rules were not returned.",
      subnets,
    };
  }
  if (routed.length > 0 && egress === "any") {
    return {
      verdict: "open",
      reason: `Subnet ${routed[0].subnetId} has a ${routed[0].note} and a security group allows outbound TCP traffic to any address.`,
      subnets,
    };
  }
  if (subnets.some((s) => s.state === "unknown")) {
    return {
      verdict: "unknown",
      reason: "The route of at least one subnet could not be determined.",
      subnets,
    };
  }
  if (reachable.length > 0 && egress !== "none") {
    return {
      verdict: "unknown",
      reason:
        egress === "other"
          ? "Egress to a restricted range or group, with a route out of the VPC; check by hand."
          : `Subnet ${partial[0].subnetId} has ${partial[0].note}, and a security group allows outbound TCP traffic to any address.`,
      subnets,
    };
  }
  if (reachable.length > 0) {
    return {
      verdict: "closed",
      reason:
        "A route exists, but no security group of the function allows outbound TCP traffic beyond the private ranges.",
      subnets,
    };
  }
  return {
    verdict: "closed",
    reason: "No subnet of the function has a route to a public destination.",
    subnets,
  };
}

function collect(opts) {
  const config = awsRead(opts, "lambda", "get-function-configuration", [
    "--function-name",
    opts.functionName,
  ]);
  const vpc = config.VpcConfig || {};
  const subnetIds = vpc.SubnetIds || [];
  const data = {
    config,
    subnets: [],
    routeTables: [],
    mainRouteTables: [],
    securityGroups: [],
  };
  if (subnetIds.length === 0) return data;
  data.subnets =
    awsRead(opts, "ec2", "describe-subnets", ["--subnet-ids", ...subnetIds])
      .Subnets || [];
  data.routeTables =
    awsRead(opts, "ec2", "describe-route-tables", [
      "--filters",
      `Name=association.subnet-id,Values=${subnetIds.join(",")}`,
    ]).RouteTables || [];
  const vpcIds = [...new Set(data.subnets.map((s) => s.VpcId).filter(Boolean))];
  for (const vpcId of vpcIds) {
    const result = awsRead(opts, "ec2", "describe-route-tables", [
      "--filters",
      `Name=vpc-id,Values=${vpcId}`,
      "Name=association.main,Values=true",
    ]);
    data.mainRouteTables.push(...(result.RouteTables || []));
  }
  if ((vpc.SecurityGroupIds || []).length > 0) {
    data.securityGroups =
      awsRead(opts, "ec2", "describe-security-groups", [
        "--group-ids",
        ...vpc.SecurityGroupIds,
      ]).SecurityGroups || [];
  }
  return data;
}

function renderText(report) {
  const lines = [
    `Worker egress: ${report.verdict.toUpperCase()}`,
    "",
    `Function: ${report.function}`,
    `Reason: ${report.reason}`,
  ];
  if (report.subnets.length > 0) {
    lines.push("", "Subnets:");
    for (const s of report.subnets) lines.push(`  ${s.subnetId}: ${s.note}`);
  }
  lines.push("", "Not checked:", ...report.notChecked.map((n) => `  ${n}`));
  return `${lines.join("\n")}\n`;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`report-worker-egress: ${err.message}\n`);
    process.exit(1);
  }
  let report;
  try {
    report = {
      function: opts.functionName,
      ...classify(collect(opts)),
      notChecked: NOT_CHECKED,
    };
  } catch (err) {
    process.stderr.write(`report-worker-egress: ${err.message}\n`);
    process.exit(2);
  }
  process.stdout.write(
    opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
