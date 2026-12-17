/**
 * Test helper: a throwaway self-signed certificate for `localhost` and small
 * HTTPS servers that count the requests they receive. The key is generated
 * with the openssl binary when the suite runs; nothing is stored in the repo.
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";

export interface LocalCert {
  key: string;
  cert: string;
}

/** Generate a one-day self-signed certificate for `localhost`. */
export function makeLocalCert(): LocalCert {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "citadel-tls-"));
  try {
    const keyFile = path.join(dir, "key.pem");
    const certFile = path.join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyFile,
        "-out",
        certFile,
        "-subj",
        "/CN=localhost",
        "-days",
        "1",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    return {
      key: fs.readFileSync(keyFile, "utf8"),
      cert: fs.readFileSync(certFile, "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export interface RecordingServer {
  port: number;
  /** One `<METHOD> <url>` entry per request that arrived. */
  hits: string[];
  /** Bodies of the requests that arrived, as text (gunzipped when gzipped). */
  bodies: string[];
  close(): Promise<void>;
}

type Responder = (req: http.IncomingMessage, res: http.ServerResponse) => void;

function bodyText(chunks: Buffer[]): string {
  const body = Buffer.concat(chunks);
  const gzipped = body.length > 2 && body[0] === 0x1f && body[1] === 0x8b;
  return (gzipped ? zlib.gunzipSync(body) : body).toString("utf8");
}

/** Start an HTTPS server on 127.0.0.1 that records every request. */
export function startTlsServer(
  cert: LocalCert,
  respond: Responder,
): Promise<RecordingServer> {
  return startServer(
    (handler) =>
      https.createServer({ key: cert.key, cert: cert.cert }, handler),
    respond,
  );
}

/** Start a plain HTTP server on 127.0.0.1 that records every request. */
export function startPlainServer(respond: Responder): Promise<RecordingServer> {
  return startServer((handler) => http.createServer(handler), respond);
}

async function startServer(
  create: (handler: http.RequestListener) => http.Server | https.Server,
  respond: Responder,
): Promise<RecordingServer> {
  const hits: string[] = [];
  const bodies: string[] = [];
  const server = create((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      bodies.push(bodyText(chunks));
      respond(req, res);
    });
  });
  const sockets = new Set<net.Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    hits,
    bodies,
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((s) => s.destroy());
        server.close(() => resolve());
      }),
  };
}
