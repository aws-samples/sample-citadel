/**
 * deps.ts — what the cap-http broker takes from the account (CIT-785): the
 * system resolver, Secrets Manager and the HTTPS transport. Tests replace each
 * one (see handler.ts); only this file touches DNS and Secrets Manager.
 */
import { lookup } from "node:dns/promises";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { HttpCapabilityDeps } from "./handler";
import type { ResolvedAddress } from "./ip-guard";
import { createHttpsTransport } from "./transport";

const DNS_TIMEOUT_MS = 5_000;

const secrets = new SecretsManagerClient({});

/** Every address of a name, from the system resolver, under a time cap. */
export async function resolveHost(host: string): Promise<ResolvedAddress[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const answers = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("dns timeout")),
          DNS_TIMEOUT_MS,
        );
      }),
    ]);
    return answers.map((a) => ({
      address: a.address,
      family: a.family === 6 ? 6 : 4,
    }));
  } finally {
    clearTimeout(timer);
  }
}

/** The SecretString of a secret, or undefined when the secret does not exist. */
export async function readSecret(
  secretRef: string,
): Promise<string | undefined> {
  try {
    const out = await secrets.send(
      new GetSecretValueCommand({ SecretId: secretRef }),
    );
    return out.SecretString;
  } catch (err) {
    if (err instanceof Error && err.name === "ResourceNotFoundException") {
      return undefined;
    }
    throw err;
  }
}

export function defaultHttpDeps(): HttpCapabilityDeps {
  return { resolveHost, readSecret, transport: createHttpsTransport() };
}
