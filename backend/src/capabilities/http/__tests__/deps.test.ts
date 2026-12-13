/**
 * deps.test.ts — CIT-785: the two account-facing helpers of the cap-http
 * broker. DNS and Secrets Manager are mocked; nothing leaves the process.
 */
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { mockClient } from "aws-sdk-client-mock";

const lookupMock = jest.fn();
jest.mock("node:dns/promises", () => ({
  lookup: (...args: unknown[]) => lookupMock(...args),
}));

import { readSecret, resolveHost } from "../deps";

const smMock = mockClient(SecretsManagerClient);

beforeEach(() => {
  smMock.reset();
  lookupMock.mockReset();
});

describe("resolveHost", () => {
  test("asks for every address and maps the answer", async () => {
    lookupMock.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1::1", family: 6 },
    ]);
    await expect(resolveHost("api.example.com")).resolves.toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1::1", family: 6 },
    ]);
    expect(lookupMock).toHaveBeenCalledWith("api.example.com", {
      all: true,
    });
  });

  test("a lookup that fails rejects", async () => {
    lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(resolveHost("nope.example.com")).rejects.toThrow("ENOTFOUND");
  });

  test("a lookup that never answers rejects after the time cap", async () => {
    jest.useFakeTimers();
    try {
      lookupMock.mockReturnValue(new Promise(() => undefined));
      const pending = resolveHost("slow.example.com");
      const settled = expect(pending).rejects.toThrow("dns timeout");
      await jest.advanceTimersByTimeAsync(5_001);
      await settled;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("readSecret", () => {
  test("returns the SecretString of the named secret", async () => {
    smMock
      .on(GetSecretValueCommand)
      .resolves({ SecretString: '{"value":"x"}' });
    await expect(
      readSecret("arn:aws:secretsmanager:r:1:secret:/a"),
    ).resolves.toBe('{"value":"x"}');
    expect(smMock.commandCalls(GetSecretValueCommand)[0].args[0].input).toEqual(
      {
        SecretId: "arn:aws:secretsmanager:r:1:secret:/a",
      },
    );
  });

  test("a secret that does not exist is undefined", async () => {
    smMock
      .on(GetSecretValueCommand)
      .rejects(
        Object.assign(new Error("nf"), { name: "ResourceNotFoundException" }),
      );
    await expect(
      readSecret("arn:aws:secretsmanager:r:1:secret:/a"),
    ).resolves.toBeUndefined();
  });

  test("any other failure is thrown", async () => {
    smMock
      .on(GetSecretValueCommand)
      .rejects(
        Object.assign(new Error("denied"), { name: "AccessDeniedException" }),
      );
    await expect(
      readSecret("arn:aws:secretsmanager:r:1:secret:/a"),
    ).rejects.toThrow("denied");
  });

  test("a binary secret has no SecretString and is undefined", async () => {
    smMock
      .on(GetSecretValueCommand)
      .resolves({ SecretBinary: new Uint8Array([1]) });
    await expect(
      readSecret("arn:aws:secretsmanager:r:1:secret:/a"),
    ).resolves.toBeUndefined();
  });
});
