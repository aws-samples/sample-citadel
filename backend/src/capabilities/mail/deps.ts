/**
 * deps.ts — what the cap-mail broker takes from the account (CIT-786): the
 * sender from the function's environment and the SES v2 client. Tests replace
 * both (see handler.ts); only this file touches SES.
 */
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { parseSender } from "./addresses";
import { MAIL_CONFIGURATION_SET_ENV, MAIL_FROM_ENV } from "./constants";
import type { MailCapabilityDeps, MailSender, OutboundMail } from "./handler";

const CONFIGURATION_SET_RE = /^[A-Za-z0-9_-]{1,64}$/;

const ses = new SESv2Client({});

/**
 * The configured sender, or undefined when either setting is missing or
 * invalid. Undefined means the broker answers `not_configured`: it never falls
 * back to any default address.
 */
export function readMailSender(
  env: Readonly<Record<string, string | undefined>>,
): MailSender | undefined {
  const from = parseSender(env[MAIL_FROM_ENV]);
  const configurationSet = env[MAIL_CONFIGURATION_SET_ENV];
  if (from === undefined || configurationSet === undefined) return undefined;
  if (!CONFIGURATION_SET_RE.test(configurationSet)) return undefined;
  return { from, configurationSet };
}

/** One simple, text-only SES v2 message. Nothing else is ever set. */
export async function sendMail(
  mail: OutboundMail,
): Promise<{ messageId?: string }> {
  const out = await ses.send(
    new SendEmailCommand({
      FromEmailAddress: mail.from,
      Destination: { ToAddresses: mail.to },
      Content: {
        Simple: {
          Subject: { Data: mail.subject, Charset: "UTF-8" },
          Body: { Text: { Data: mail.text, Charset: "UTF-8" } },
        },
      },
      ConfigurationSetName: mail.configurationSet,
    }),
  );
  return { messageId: out.MessageId };
}

export function defaultMailDeps(
  env: Readonly<Record<string, string | undefined>> = process.env,
): MailCapabilityDeps {
  return { sender: readMailSender(env), send: sendMail };
}
