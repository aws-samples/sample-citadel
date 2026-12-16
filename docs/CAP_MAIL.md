# The mail broker (`cap-mail`, CIT-786)

> **Last verified against code:** 2026-12-13. `scripts/verify-doc-claims.js` checks in CI that every repository path this document cites exists.

`citadel-cap-mail-{env}` (`backend/src/lambda/cap-mail-broker.ts`; logic in `backend/src/capabilities/mail/`) lets an agent send a plain-text e-mail through Amazon SES v2. It is built on the capability broker framework in [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#capability-brokers): the caller is the signed `citadel-int-{integrationId}` role, the organisation comes from that integration, and every call takes a minute slot and a day slot and leaves one `capability-call` ledger row before anything runs.

## What an agent can ask for

```json
{ "to": ["jane@example.com"], "subject": "Order shipped", "text": "Your order is on its way." }
```

Those three keys are the whole request. There is no field for a sender, a reply-to, a cc, a bcc, a header, an attachment, HTML or raw MIME, and any other key is refused with 400 `invalid_request`. The answer is `{ "messageId": "<SES message id>" }`.

## Where the sender comes from

The sender is stack configuration, never request input and never a default in code:

- `CAP_MAIL_FROM_ADDRESS` in `backend/.env` (or the environment of the deploy) names the one address mail is sent from. The arbiter stack validates it at synth time, rewrites the domain in lower case, and passes it to the function together with the configuration set `citadel-cap-mail-{env}`. A value that is not one plain address (a display name, a list, CR or LF) fails the synth.
- The function role holds one SES grant: `ses:SendEmail` on the identity of that address, the identity of its domain and the configuration set, and only when the From address equals the sender (condition `ses:FromAddress`). It holds no other SES action.
- When the setting is not set, nothing SES-related is deployed (no grant, no configuration set, no alarm), and every call that has passed the framework's checks is answered **503 `not_configured`** before the handler reads any field of the request. A body that is not JSON or is over the size limit gets 400 or 413 first, and an unconfigured call still takes a minute slot and a day slot and leaves a `capability-call` ledger row. No SES call is made. An agent that simulates sending when mail is not set up can use that answer as its signal. This is the state of an environment with no verified sender identity.

The stack never creates or verifies an SES identity. The one-time operator steps (verified domain with DKIM, production access, the bounce topic) are in [RUNBOOKS.md](RUNBOOKS.md#cap-mail-sender-setup).

## Who may receive

Each integration decides, in its own configuration, which recipient domains its agents may write to:

```json
{ "allowedRecipientDomains": ["example.com", "partner.example.net"] }
```

Recipient domains are denied by default: with no list, or an empty one, every recipient is refused (403 `recipient_domain_not_allowed`). Entries are exact domains. A subdomain is a different domain, and a wildcard or a bare label is invalid. One invalid entry (or a list over 100 entries) refuses the whole policy with 403 `recipient_policy_invalid`, so a typo cannot widen it. The list is read from the caller's own integration, so another organisation's list cannot be used.

## Checks, in order

Each refusal happens before the next step, and steps 0 to 4 make no SES call (the handler makes no AWS call in them; the framework's DynamoDB calls come before the handler).

0. **Sender configured** (above).
1. **Request**: only `to`, `subject`, `text`.
2. **Header and body**: the subject is 1 to 200 characters with no control character (C0, which includes CR and LF, DEL, C1, U+2028 and U+2029); the body is 1 byte to 64 KiB of text, with no control character other than tab, LF and CR.
3. **Recipients**: a list of 1 to 5 (counted before duplicates are merged). Each is one plain address: exactly one `@`, a local part of 1 to 64 characters from `A-Z a-z 0-9 . _ + = -` (no quote, comment, space, `%`, `!` or `/` route, and no leading, trailing or doubled dot), and a domain that is a public DNS name. CR and LF are refused in every recipient.
4. **Allowlist**: the recipient's domain after normalisation must be on the integration's list. Normalisation lower-cases, drops one trailing dot, and converts an internationalised name to its ASCII (punycode) form, with the same function for the recipient and for the list entries; the address that is sent is the normalised one, so the text that was checked is the text that goes to SES. Duplicates after normalisation are sent once.
5. **Send**: one SES v2 `SendEmail` with simple text content, the configured sender and the configuration set, and nothing else (no raw content, template, attachment, reply-to, cc, bcc or tag). Any SES failure is a 502 `send_failed`; the cause is logged by name only and not shown to the agent.

## Caps

The framework applies the caps per integration: 10 messages a minute and 200 a day (`MAIL_LIMITS`), and each message has at most 5 recipients, so one integration sends at most 1000 recipient addresses a day. One agent is held to half of each cap, 5 messages a minute and 100 a day (at most 500 recipient addresses a day), with one counter across all its integrations of this broker; an integration with one agent can therefore use only that half, and one agent cannot use up the day cap of an integration that other agents share. A call signed by the integration's own role names no agent and gets the whole cap. A call over an agent's half is answered 429 `rate_limited` or `daily_cap` with the ledger reason `agent_rate_limited` or `agent_daily_cap`. The request body is limited to 128 KiB. A call over either cap is answered 429 `rate_limited` or `daily_cap` with no SES call. A bounce alarm watches the SES bounce rate (below).

## The bounce alarm

When a sender is configured the arbiter stack creates the configuration set (reputation metrics on) and the alarm `citadel-cap-mail-bounce-rate-{env}` on the account's `Reputation.BounceRate` metric (namespace `AWS/SES`, hourly maximum, threshold 0.05), which notifies the platform alarm topic. The metric is the whole account's, because SES publishes it per account. Triage is in [RUNBOOKS.md](RUNBOOKS.md#citadel-cap-mail-bounce-rate).

## Limits to know

- Whoever can update an integration can change its recipient list, as with any configuration. The broker holds each call to what is configured at that moment.
- The allowlist limits where mail can go, not what it says. The sender address, the subject and the text are the agent's words from a verified sender of the platform.
- The broker does not stop agent code from opening its own connections: `requests` is still on the code validator's allowlist and whether the worker has direct internet egress is the open question of CIT-781. An agent that holds SMTP credentials is not stopped by this broker.
- The role's one SES grant has no condition on the recipient or on the content form. The allowlist, the recipient limit and the caps are code in the handler, so a compromised broker (code running as its role) could send mail from the sender to any address; this is RR-20 in [RISK_REGISTER.md](RISK_REGISTER.md).
- Agent code calls this broker through `common.capabilities` ([AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#calling-a-broker-from-agent-code-cit-784)). It can do so only for an integration whose Lambda Function ARN names `citadel-cap-mail-<environment>`.

## Files

| Path | Role |
| --- | --- |
| `backend/src/lambda/cap-mail-broker.ts` | Entry of the broker |
| `backend/src/capabilities/mail/handler.ts` | The capability: the checks above, `MAIL_LIMITS` |
| `backend/src/capabilities/mail/addresses.ts` | Address and domain normalisation, the allowlist |
| `backend/src/capabilities/mail/deps.ts` | The sender from the environment, the SES v2 client |
| `backend/lib/cap-mail-broker.ts` | CDK construct: function, grant, configuration set, alarm |
| `backend/src/capabilities/mail/__tests__/`, `backend/src/lambda/__tests__/cap-mail-broker.test.ts`, `backend/src/lambda/__tests__/cap-mail-broker-unconfigured.test.ts`, `backend/test/cap-mail-broker-construct.test.ts`, `backend/test/cap-mail-broker-stack.test.ts` and `backend/test/cap-mail-broker-configured-stack.test.ts` | Unit, end-to-end (faked) and template tests |
