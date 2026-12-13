/**
 * transport.ts — the one place the HTTP broker opens a connection (CIT-785).
 *
 * The caller has already resolved the host and judged every address in the
 * answer (ip-guard.ts). The connection is made to that address and no other:
 * the socket's `lookup` returns the checked address and refuses any other
 * name, so a second DNS answer cannot move the request somewhere else. TLS
 * still verifies the certificate against the registered host name (`host` and
 * `servername`), and the port is always 443.
 *
 * No redirect is followed: `https.request` never does, and a 3xx answer is
 * handed back for the caller to refuse. The response is read up to a byte cap
 * and the whole exchange (connect, send, read) runs under one time cap. A
 * network error is reported by a short code only; the message of the error
 * (it names an address and a port) is not passed on.
 */
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { CapabilityError } from "../broker";

export type RequestFn = (
  options: RequestOptions,
  callback?: (res: IncomingMessage) => void,
) => ClientRequest;

export interface TransportRequest {
  /** The registered host: used for the Host header, SNI and certificate check. */
  hostname: string;
  /** The checked address to connect to. */
  address: string;
  family: 4 | 6;
  method: string;
  /** Path and query, already validated. */
  path: string;
  headers: Readonly<Record<string, string>>;
  body?: Buffer;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface TransportResponse {
  status: number;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  body: Buffer;
}

export type HttpTransport = (
  req: TransportRequest,
) => Promise<TransportResponse>;

export function createHttpsTransport(
  requestFn: RequestFn = httpsRequest,
): HttpTransport {
  return (req) =>
    new Promise<TransportResponse>((resolve, reject) => {
      let settled = false;
      let clientRequest: ClientRequest | undefined;
      let response: IncomingMessage | undefined;

      const finish = (
        err: CapabilityError | undefined,
        out?: TransportResponse,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          response?.destroy();
          clientRequest?.destroy();
          reject(err);
        } else {
          resolve(out as TransportResponse);
        }
      };

      const timer = setTimeout(
        () => finish(new CapabilityError(504, "upstream_timeout")),
        req.timeoutMs,
      );

      const headers: Record<string, string> = { ...req.headers };
      if (req.body !== undefined) {
        headers["content-length"] = String(req.body.length);
      }

      const pinned = (
        hostname: string,
        options: { all?: boolean },
        callback: (...args: unknown[]) => void,
      ) => {
        if (hostname !== req.hostname) {
          callback(new Error("lookup refused"));
          return;
        }
        if (options?.all) {
          callback(null, [{ address: req.address, family: req.family }]);
        } else {
          callback(null, req.address, req.family);
        }
      };

      try {
        clientRequest = requestFn({
          host: req.hostname,
          servername: req.hostname,
          port: 443,
          method: req.method,
          path: req.path,
          headers,
          agent: false,
          minVersion: "TLSv1.2",
          lookup: pinned as unknown as RequestOptions["lookup"],
        });
      } catch {
        finish(new CapabilityError(502, "upstream_unreachable"));
        return;
      }

      clientRequest.on("error", () =>
        finish(new CapabilityError(502, "upstream_unreachable")),
      );
      clientRequest.on("response", (res: IncomingMessage) => {
        response = res;
        // A HEAD answer declares the length of a body it does not send.
        const declared = Number(res.headers?.["content-length"]);
        if (
          req.method !== "HEAD" &&
          Number.isFinite(declared) &&
          declared > req.maxResponseBytes
        ) {
          finish(new CapabilityError(502, "response_too_large"));
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > req.maxResponseBytes) {
            finish(new CapabilityError(502, "response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          finish(undefined, {
            status: res.statusCode ?? 502,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", () =>
          finish(new CapabilityError(502, "upstream_unreachable")),
        );
      });

      if (req.body !== undefined) clientRequest.write(req.body);
      clientRequest.end();
    });
}
