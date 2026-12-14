/**
 * handler.ts — the cap-mail capability (CIT-786).
 *
 * An agent asks for `{ to, subject, text }`. There is no field for a sender, a
 * reply-to, a cc, a bcc, a header, an attachment or raw MIME: the sender and
 * the SES configuration set come from the function's configuration, and any
 * other key is refused. In this order, each step refusing before the next:
 *
 *   0. the sender is configured (else 503 `not_configured`, before the
 *      handler reads any field of the request; the framework has already
 *      checked the caller, taken the call's slots and parsed the body; this
 *      is the state of an environment with no verified sender identity);
 *   1. the request has only the three keys above;
 *   2. the subject has no control character, CR or LF included, and the body
 *      is plain text of a bounded size;
 *   3. every recipient is one plain address, at most five of them;
 *   4. every recipient's domain, after normalisation (case, trailing dot,
 *      internationalised name), is on the caller's own integration's
 *      allowlist. Nothing configured allows no one;
 *   5. one SES v2 SendEmail, from the configured sender, to the recipients in
 *      the checked form.
 *
 * Steps 0 to 4 make no AWS call. Rate and daily caps per integration are the
 * framework's (broker.ts), set by MAIL_LIMITS. The daily cap counts messages;
 * each carries at most MAX_RECIPIENTS recipients.
 */
import { CapabilityError, type CapabilityHandler } from "../broker";
import { normalizeRecipient, parseAllowedDomains } from "./addresses";
import { MAIL_CAPABILITY } from "./constants";

export { MAIL_CAPABILITY };

/** Per integration, in messages. The framework applies both. */
export const MAIL_LIMITS = { perMinute: 10, perDay: 200 } as const;

export const MAX_RECIPIENTS = 5;
const MAX_SUBJECT_LENGTH = 200;
const MAX_BODY_BYTES = 64 * 1024;

const REQUEST_KEYS: ReadonlySet<string> = new Set(["to", "subject", "text"]);
/** C0 (CR and LF included), DEL, C1, and the Unicode line and paragraph separators. */
// eslint-disable-next-line no-control-regex
const HEADER_FORBIDDEN_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** The body may hold tab, LF and CR; any other control character is refused. */
// eslint-disable-next-line no-control-regex
const BODY_FORBIDDEN_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The fixed sender, from the function's configuration. */
export interface MailSender {
  /** The one address mail is sent from. */
  readonly from: string;
  /** The SES configuration set every message is sent under. */
  readonly configurationSet: string;
}

/** What is handed to SES, all of it checked. */
export interface OutboundMail {
  from: string;
  configurationSet: string;
  to: string[];
  subject: string;
  text: string;
}

/** What the broker takes from the account; replaced by fakes in tests. */
export interface MailCapabilityDeps {
  /** Undefined when no sender is configured. */
  readonly sender: MailSender | undefined;
  send(mail: OutboundMail): Promise<{ messageId?: string }>;
}

const bad = (code = "invalid_request") => new CapabilityError(400, code);

export function createMailHandler(deps: MailCapabilityDeps): CapabilityHandler {
  return async (ctx, request) => {
    // 0. a sender that is configured
    const sender = deps.sender;
    if (sender === undefined) throw new CapabilityError(503, "not_configured");

    // 1. the shape of the request
    for (const key of Object.keys(request)) {
      if (!REQUEST_KEYS.has(key)) throw bad();
    }

    // 2. header and body
    const { subject, text } = request;
    if (
      typeof subject !== "string" ||
      subject.length === 0 ||
      subject.length > MAX_SUBJECT_LENGTH ||
      HEADER_FORBIDDEN_RE.test(subject)
    ) {
      throw bad("invalid_subject");
    }
    if (
      typeof text !== "string" ||
      text.length === 0 ||
      BODY_FORBIDDEN_RE.test(text) ||
      Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES
    ) {
      throw bad("invalid_body");
    }

    // 3. recipients: the list, its size, each address
    const listed = request.to;
    if (!Array.isArray(listed) || listed.length === 0) throw bad();
    if (listed.length > MAX_RECIPIENTS) throw bad("too_many_recipients");
    const recipients = listed.map((raw) => {
      const parsed = normalizeRecipient(raw);
      if (parsed === undefined) throw bad("invalid_recipient");
      return parsed;
    });

    // 4. the caller's own integration decides which domains may receive
    const allowed = parseAllowedDomains(ctx.config);
    for (const r of recipients) {
      if (!allowed.has(r.domain)) {
        throw new CapabilityError(403, "recipient_domain_not_allowed");
      }
    }

    // 5. the send
    const to = [...new Set(recipients.map((r) => r.address))];
    try {
      const out = await deps.send({
        from: sender.from,
        configurationSet: sender.configurationSet,
        to,
        subject,
        text,
      });
      return { messageId: out.messageId };
    } catch {
      throw new CapabilityError(502, "send_failed");
    }
  };
}
