import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as kms from "aws-cdk-lib/aws-kms";
import * as iam from "aws-cdk-lib/aws-iam";
import * as chatbot from "aws-cdk-lib/aws-chatbot";
import { isProductionLikeEnvironment } from "./environment-class";

/**
 * Configurable alarm-delivery destination for Citadel's SNS alarm topics.
 *
 * Both platform alarm topics (`citadel-alarms-<env>` in BackendStack and the
 * CMK-encrypted `citadel-governance-escalations-<env>` in ArbiterStack) had
 * ZERO subscriptions repo-wide, so no CloudWatch alarm ever reached a human
 * asynchronously. This module resolves an operator-selected destination from
 * env/CDK-context and subscribes the given topic(s) to it:
 *
 *   - `email`  — an SNS EMAIL subscription on each topic. Delivery from a
 *                CMK-encrypted topic requires the `sns.amazonaws.com`
 *                service principal to hold `kms:Decrypt` + `kms:GenerateDataKey*`
 *                on the topic's CMK, or SNS drops the notification SILENTLY.
 *                This module adds that grant for every encrypted topic,
 *                UNCONDITIONALLY (see below), because SNS must decrypt the
 *                message internally before fanning it out through ANY
 *                protocol, not just email.
 *   - `slack`  — an AWS Chatbot Slack channel configuration (the STABLE
 *                `aws-cdk-lib/aws-chatbot` `SlackChannelConfiguration` L2 —
 *                promoted out of alpha; no `@aws-cdk/aws-chatbot-alpha`
 *                package is required or installed) subscribed to the topic(s).
 *                One-time console prerequisite: the Slack workspace must be
 *                authorised for AWS Chatbot via the AWS console OAuth flow
 *                first (this cannot be done by CDK); the resulting workspace
 *                id is what `ALARM_SLACK_WORKSPACE_ID` carries.
 *   - `none`   — no subscription (alarms stay wired to their topic, but no
 *                external destination). The explicit opt-out for dev/test.
 *                Prod-like environments refuse it unless a dated
 *                acknowledgement is set (ALARM_DELIVERY_NONE_ACK_UNTIL, see
 *                "Unconfigured-case policy" below).
 *
 * ## KMS grants are unconditional, not gated on delivery mode
 *
 * Two distinct KMS grants are required for a CMK-encrypted alarm topic, and
 * BOTH are added unconditionally — for every topic passed in, in every
 * delivery mode, including `none`:
 *
 *   - `cloudwatch.amazonaws.com` (`grantCloudWatchAlarmPublish`, added by the
 *     stack at topic-construction time, alongside the CMK — see
 *     arbiter-stack.ts) needs `kms:GenerateDataKey*` + `kms:Decrypt` to
 *     publish the alarm notification onto the topic AT ALL. Without it the
 *     alarm action fails silently regardless of what (if anything) is
 *     subscribed downstream.
 *   - `sns.amazonaws.com` (`grantSnsDeliveryDecrypt`, added by
 *     `attachAlarmDelivery` below) needs the same actions because SNS must
 *     decrypt a message internally before it can deliver it through ANY
 *     subscription protocol — email, an AWS Chatbot subscription, or a
 *     future PagerDuty/HTTPS bridge. It is not specific to `email` mode.
 *
 * Both are must-fix regardless of `mode`, because CloudWatch's publish (the
 * first grant) is what puts the message on the topic before any downstream
 * mode-specific branching happens.
 *
 * ## Unconfigured-case policy (decision)
 *
 * An unset/placeholder destination is NOT a hard synth failure in
 * dev/test/local, because this OSS dev clone's `backend/.env` holds
 * placeholders and CI has no `.env` at all — both must still `cdk synth`
 * cleanly. It IS a hard synth failure (throw) for prod-like environments
 * (see `isProdLikeEnvironment`), where a muted alarm is an on-call hazard and
 * a mere CDK warning would be ignored.
 *
 * The explicit `ALARM_DELIVERY=none` opt-out is honoured in dev/test. In a
 * prod-like environment it is refused (alarms would reach no human) unless
 * the operator sets a dated acknowledgement:
 * `ALARM_DELIVERY_NONE_ACK_UNTIL=<ISO date>` (or `-c
 * alarmDeliveryNoneAckUntil=...`). The acknowledgement is valid only while the
 * current time is before that date, so an opt-out has to be renewed on
 * purpose instead of lasting forever. Same shape as the legacy cutoffs in
 * `external-id-cutoff.ts`, read from the environment so `deploy.sh` needs no
 * new flag.
 *
 * This mirrors the repo's existing env-scoped `shouldWarnOnPlaceholder`
 * pattern in `frontend-origin.ts`, but ESCALATES warn->throw for prod-like
 * envs: an unrouted alarm fails silently at the worst time, unlike the
 * cosmetic CORS gap, so the gap must be impossible to miss where it matters
 * while keeping dev + CI green.
 */

export type AlarmDeliveryMode = "email" | "slack" | "none";

export type AlarmDeliveryConfig =
  | { readonly mode: "email"; readonly email: string }
  | {
      readonly mode: "slack";
      readonly workspaceId: string;
      readonly channelId: string;
    }
  | { readonly mode: "none" };

/** Environment variable names — the single source of truth for the config. */
export const ALARM_DELIVERY_ENV = {
  MODE: "ALARM_DELIVERY",
  EMAIL: "ALARM_EMAIL",
  SLACK_WORKSPACE_ID: "ALARM_SLACK_WORKSPACE_ID",
  SLACK_CHANNEL_ID: "ALARM_SLACK_CHANNEL_ID",
  /**
   * ISO date until which `ALARM_DELIVERY=none` is acknowledged for a
   * prod-like environment.
   */
  NONE_ACK_UNTIL: "ALARM_DELIVERY_NONE_ACK_UNTIL",
} as const;

/**
 * Environments where an unconfigured/placeholder destination is fatal and
 * `ALARM_DELIVERY=none` needs a dated acknowledgement.
 *
 * Delegates to the shared classifier (`environment-class.ts`): `staging`,
 * `stage`, `preprod`, `pre-prod`, `prod`, `production` and `prd`, alone or
 * followed by `-`, `_`, `.` or a digit, case-insensitively. A name that only
 * starts like one of them (`product-demo`) is ambiguous and throws; set
 * `ENVIRONMENT_CLASS=production|development` to resolve it.
 */
export function isProdLikeEnvironment(environment: string): boolean {
  return isProductionLikeEnvironment(environment);
}

/**
 * RFC 2606-reserved documentation domains. Any of these, or a subdomain of
 * one, is a placeholder — never a real delivery destination.
 */
const RESERVED_EXAMPLE_DOMAINS = ["example.com", "example.net", "example.org"];

/**
 * True when `domain` (already lowercased) IS one of the reserved
 * documentation domains, or is a subdomain of one (e.g. `mail.example.com`).
 * Boundary-anchored: uses equality or a `.`-prefixed suffix match, so
 * `notexample.community` and `example.com.attacker.io` — which merely
 * CONTAIN the reserved token as a substring — are correctly NOT matched.
 */
function isReservedExampleDomain(domain: string): boolean {
  return RESERVED_EXAMPLE_DOMAINS.some(
    (reserved) => domain === reserved || domain.endsWith(`.${reserved}`),
  );
}

/**
 * Heuristic placeholder detector. A value is a placeholder (treated as
 * "unset") when it is empty/whitespace, contains a well-known scaffold
 * token, or — for email-shaped values — has a domain equal to (or a
 * subdomain of) an RFC 2606-reserved documentation domain
 * (example.com/.net/.org). Keeps `backend/.env.example`'s commented sample
 * values and the common `your-...` shapes from being mistaken for a real
 * destination.
 *
 * The domain check is boundary-anchored (equality or `.`-suffix) rather than
 * a raw substring match, so it only matches the reserved domain itself or a
 * genuine subdomain — not a domain that merely contains "example.com" as a
 * substring (e.g. `example.com.attacker.io`, `notexample.community`), which
 * CodeQL rule js/incomplete-url-substring-sanitization flags substring
 * matching for.
 */
export function isPlaceholderValue(value: string | undefined): boolean {
  if (value === undefined) return true;
  const v = value.trim();
  if (v === "") return true;
  const lower = v.toLowerCase();
  if (
    lower.includes("your-") ||
    lower.includes("your_") ||
    lower.includes("changeme") ||
    lower.includes("workspace-id") ||
    lower.includes("channel-id") ||
    lower === "xxxx" ||
    lower === "todo" ||
    lower === "placeholder"
  ) {
    return true;
  }
  const atIndex = lower.lastIndexOf("@");
  if (atIndex !== -1) {
    const domain = lower.slice(atIndex + 1);
    if (isReservedExampleDomain(domain)) return true;
  }
  return false;
}

export interface ResolveAlarmDeliveryOptions {
  readonly environment: string;
  /** Defaults to `process.env`. Injected for unit testing. */
  readonly env?: Record<string, string | undefined>;
  /** Optional CDK-context reader (e.g. `app.node.tryGetContext`). */
  readonly context?: (key: string) => unknown;
  /** Clock for the `none` acknowledgement. Defaults to `new Date()`. */
  readonly now?: () => Date;
}

function read(
  opts: ResolveAlarmDeliveryOptions,
  envKey: string,
  contextKey: string,
): string | undefined {
  const env = opts.env ?? process.env;
  const fromEnv = env[envKey];
  if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv.trim();
  const fromCtx = opts.context?.(contextKey);
  return typeof fromCtx === "string" && fromCtx.trim() !== ""
    ? fromCtx.trim()
    : undefined;
}

/** Remediation text surfaced in the thrown error for prod-like envs. */
export function alarmDeliveryRemediation(environment: string): string {
  return (
    `Alarm delivery is not configured for '${environment}'. Set ` +
    `${ALARM_DELIVERY_ENV.MODE} in backend/.env (or -c alarmDelivery=...) to ` +
    `one of: 'email' (+ ${ALARM_DELIVERY_ENV.EMAIL}), 'slack' (+ ` +
    `${ALARM_DELIVERY_ENV.SLACK_WORKSPACE_ID} and ` +
    `${ALARM_DELIVERY_ENV.SLACK_CHANNEL_ID}), or 'none' to explicitly opt ` +
    `out. Refusing to synth a ${environment} deployment whose CloudWatch ` +
    `alarms have a topic but no destination (a muted alarm fails silently).`
  );
}

/** Remediation text for `ALARM_DELIVERY=none` in a prod-like environment. */
export function alarmDeliveryNoneRefusal(environment: string): string {
  return (
    `${ALARM_DELIVERY_ENV.MODE}=none is refused for '${environment}': ` +
    `CloudWatch alarms would reach no human. Set ${ALARM_DELIVERY_ENV.MODE} ` +
    `to 'email' (+ ${ALARM_DELIVERY_ENV.EMAIL}) or 'slack' (+ ` +
    `${ALARM_DELIVERY_ENV.SLACK_WORKSPACE_ID} and ` +
    `${ALARM_DELIVERY_ENV.SLACK_CHANNEL_ID}), or acknowledge the gap for a ` +
    `limited time with ${ALARM_DELIVERY_ENV.NONE_ACK_UNTIL}=<future ISO ` +
    `date, e.g. 2027-03-01T00:00:00Z> (or -c alarmDeliveryNoneAckUntil=...).`
  );
}

/** ISO 8601 date, or date and time with an optional zone. */
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Throw unless `ALARM_DELIVERY_NONE_ACK_UNTIL` holds an ISO date that is
 * still in the future. Called only for `none` in a prod-like environment.
 */
function requireNoneAcknowledgement(
  opts: ResolveAlarmDeliveryOptions,
  environment: string,
): void {
  const raw = read(
    opts,
    ALARM_DELIVERY_ENV.NONE_ACK_UNTIL,
    "alarmDeliveryNoneAckUntil",
  );
  if (raw === undefined) {
    throw new Error(alarmDeliveryNoneRefusal(environment));
  }
  const until = ISO_DATE_RE.test(raw) ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(until)) {
    throw new Error(
      `${ALARM_DELIVERY_ENV.NONE_ACK_UNTIL}='${raw}' is not an ISO date ` +
        `(for example 2027-03-01T00:00:00Z). ` +
        alarmDeliveryNoneRefusal(environment),
    );
  }
  const now = (opts.now ?? (() => new Date()))().getTime();
  if (now >= until) {
    throw new Error(
      `${ALARM_DELIVERY_ENV.NONE_ACK_UNTIL}='${raw}' has expired. ` +
        alarmDeliveryNoneRefusal(environment),
    );
  }
}

/**
 * Resolve the alarm-delivery config from env/context.
 *
 * Throws for prod-like environments when the destination is unset/placeholder
 * or incomplete or when `none` has no unexpired dated acknowledgement, or
 * for ANY environment when the value is a recognised-but-invalid mode (a typo, which should never pass silently). Returns
 * `{ mode: 'none' }` for a dev/test/local unset/placeholder destination so
 * the OSS dev clone and CI both synth cleanly.
 */
export function resolveAlarmDeliveryConfig(
  opts: ResolveAlarmDeliveryOptions,
): AlarmDeliveryConfig {
  const environment = opts.environment;
  const rawMode = read(opts, ALARM_DELIVERY_ENV.MODE, "alarmDelivery");

  const unconfigured = (): AlarmDeliveryConfig => {
    if (isProdLikeEnvironment(environment)) {
      throw new Error(alarmDeliveryRemediation(environment));
    }
    return { mode: "none" };
  };

  if (rawMode === undefined || isPlaceholderValue(rawMode)) {
    return unconfigured();
  }

  const mode = rawMode.toLowerCase();

  if (mode === "none") {
    if (isProdLikeEnvironment(environment)) {
      requireNoneAcknowledgement(opts, environment);
    }
    return { mode: "none" };
  }

  if (mode === "email") {
    const email = read(opts, ALARM_DELIVERY_ENV.EMAIL, "alarmEmail");
    if (email === undefined || isPlaceholderValue(email)) {
      return unconfigured();
    }
    return { mode: "email", email };
  }

  if (mode === "slack") {
    const workspaceId = read(
      opts,
      ALARM_DELIVERY_ENV.SLACK_WORKSPACE_ID,
      "alarmSlackWorkspaceId",
    );
    const channelId = read(
      opts,
      ALARM_DELIVERY_ENV.SLACK_CHANNEL_ID,
      "alarmSlackChannelId",
    );
    if (
      workspaceId === undefined ||
      isPlaceholderValue(workspaceId) ||
      channelId === undefined ||
      isPlaceholderValue(channelId)
    ) {
      return unconfigured();
    }
    return { mode: "slack", workspaceId, channelId };
  }

  // Recognised-but-invalid value: a typo is always fatal, in every env, so it
  // never silently degrades to no-delivery.
  throw new Error(
    `Invalid ${ALARM_DELIVERY_ENV.MODE}='${rawMode}'. Expected one of: ` +
      `email, slack, none.`,
  );
}

/** A topic to wire a destination onto, plus its CMK if it is encrypted. */
export interface AlarmTopicRef {
  readonly topic: sns.ITopic;
  /**
   * A short, unique, DNS/name-safe hint used to name the per-topic Slack
   * channel configuration (e.g. `backend`, `escalation`). Chatbot
   * configuration names must be unique per account.
   */
  readonly nameHint: string;
  /**
   * The topic's customer-managed KMS key, present IFF the topic is
   * CMK-encrypted. When present, the `sns.amazonaws.com` service principal is
   * granted decrypt on it so email delivery does not fail silently.
   */
  readonly encryptionKey?: kms.IKey;
}

/**
 * Grant the SNS service principal decrypt on a topic CMK so SNS-native
 * delivery (email) can read the encrypted message. Missing this grant makes
 * delivery from a CMK-encrypted topic fail SILENTLY — hence the dedicated
 * assertion in the alarm-delivery tests.
 */
export function grantSnsDeliveryDecrypt(key: kms.IKey): void {
  key.addToResourcePolicy(
    new iam.PolicyStatement({
      sid: "AllowSnsDeliveryDecrypt",
      effect: iam.Effect.ALLOW,
      principals: [new iam.ServicePrincipal("sns.amazonaws.com")],
      actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
      resources: ["*"],
      // CIT-689: without a source condition any account's SNS topic could use
      // this key through the service principal. The topic ARN is not named
      // because the topic is created after the key and names it as its master
      // key, so the key policy cannot reference the topic without a cycle.
      conditions: {
        StringEquals: { "aws:SourceAccount": cdk.Stack.of(key).account },
      },
    }),
    /* allowNoOp */ true,
  );
}

/**
 * Grant the CloudWatch service principal `kms:GenerateDataKey*` +
 * `kms:Decrypt` on a topic CMK so a CloudWatch alarm action can publish to
 * the encrypted topic at all.
 *
 * Unlike {@link grantSnsDeliveryDecrypt} (which only matters for the
 * SNS-native `email` delivery path), this grant is required
 * UNCONDITIONALLY, for every alarm-delivery mode (including `slack` and
 * `none`) — CloudWatch's own publish to the topic is what puts the
 * notification ON the topic in the first place; every downstream
 * subscriber (email, Chatbot, a future PagerDuty bridge) depends on that
 * publish having succeeded. Missing this grant makes the alarm action fail
 * SILENTLY: the alarm state still transitions in the console, but no
 * message is ever delivered to the topic, so no subscriber — present or
 * future — ever sees it.
 *
 * Must be called for every CMK-encrypted SNS topic that any CloudWatch
 * alarm targets, regardless of whether an external destination is
 * currently configured.
 */
export function grantCloudWatchAlarmPublish(key: kms.IKey): void {
  key.addToResourcePolicy(
    new iam.PolicyStatement({
      sid: "AllowCloudWatchAlarmPublish",
      effect: iam.Effect.ALLOW,
      principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
      actions: ["kms:GenerateDataKey*", "kms:Decrypt"],
      resources: ["*"],
      // CIT-689: only this account's alarms in this region. The alarm ARN
      // cannot be named exactly: each alarm points at the topic, which names
      // this key, so the key policy cannot reference the alarms without a cycle.
      conditions: {
        StringEquals: { "aws:SourceAccount": cdk.Stack.of(key).account },
        ArnLike: {
          "aws:SourceArn": `arn:aws:cloudwatch:${cdk.Stack.of(key).region}:${cdk.Stack.of(key).account}:alarm:*`,
        },
      },
    }),
    /* allowNoOp */ true,
  );
}

export interface AttachAlarmDeliveryOptions {
  readonly config: AlarmDeliveryConfig;
  readonly environment: string;
  readonly topics: AlarmTopicRef[];
}

/**
 * Subscribe the given topic(s) to the resolved destination. No-op for
 * `mode: 'none'` (alarms remain actioned to their topic; there is simply no
 * external subscriber).
 */
export function attachAlarmDelivery(
  scope: Construct,
  opts: AttachAlarmDeliveryOptions,
): void {
  const { config, environment, topics } = opts;

  // The sns.amazonaws.com decrypt grant is required for EVERY encrypted
  // topic regardless of delivery mode: SNS must decrypt the published
  // message internally before it can fan it out through ANY protocol —
  // email, an AWS Chatbot subscription, or a future PagerDuty/HTTPS
  // bridge. It is not specific to the `email` branch below (a prior
  // version of this function only added it there, which meant Slack mode
  // and any topic reachable only through `mode: 'none'`'s no-op path never
  // got the grant even though CloudWatch's own publish — see
  // grantCloudWatchAlarmPublish — deposits messages on the topic in every
  // mode). Grant it here, unconditionally, before branching on mode.
  for (const t of topics) {
    if (t.encryptionKey) {
      grantSnsDeliveryDecrypt(t.encryptionKey);
    }
  }

  if (config.mode === "none") {
    return;
  }

  if (config.mode === "email") {
    for (const t of topics) {
      t.topic.addSubscription(
        new subscriptions.EmailSubscription(config.email),
      );
    }
    return;
  }

  // config.mode === "slack"
  for (const t of topics) {
    const cfg = new chatbot.SlackChannelConfiguration(
      scope,
      `AlarmSlack${pascalCase(t.nameHint)}`,
      {
        slackChannelConfigurationName: `citadel-alarms-${t.nameHint}-${environment}`,
        slackWorkspaceId: config.workspaceId,
        slackChannelId: config.channelId,
        notificationTopics: [t.topic],
        loggingLevel: chatbot.LoggingLevel.ERROR,
      },
    );
    // Chatbot delivery from a CMK-encrypted topic needs the configuration's
    // own role to decrypt. (The sns.amazonaws.com grant covers SNS-native
    // email delivery; this covers the Chatbot path.)
    if (t.encryptionKey) {
      t.encryptionKey.grantDecrypt(cfg.grantPrincipal);
    }
    // The Chatbot L2 role carries no managed policy and no wildcard grant, so
    // cdk-nag raises no IAM4 or IAM5 finding for it and nothing is suppressed
    // here (CIT-571: the blanket IAM4/IAM5 suppressions that used to sit here
    // were removed; test/alarm-delivery-nag.test.ts pins that none is needed).
  }
}

function pascalCase(s: string): string {
  return s
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");
}
