/**
 * transport.test.ts — CIT-785: the one place the HTTP broker opens a
 * connection. `https.request` is replaced by a fake, so no socket is opened.
 */
import { EventEmitter } from "node:events";
import { CapabilityError } from "../../broker";
import {
  createHttpsTransport,
  type RequestFn,
  type TransportRequest,
} from "../transport";

class FakeResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string | string[] | undefined> = {};
  destroyed = false;
  destroy() {
    this.destroyed = true;
    return this;
  }
}

class FakeRequest extends EventEmitter {
  written: Buffer[] = [];
  ended = false;
  destroyed = false;
  write(chunk: Buffer) {
    this.written.push(Buffer.from(chunk));
    return true;
  }
  end(chunk?: Buffer) {
    if (chunk) this.written.push(Buffer.from(chunk));
    this.ended = true;
    return this;
  }
  destroy(err?: Error) {
    this.destroyed = true;
    if (err) queueMicrotask(() => this.emit("error", err));
    return this;
  }
}

interface SeenOptions {
  host: string;
  servername: string;
  port: number;
  method: string;
  path: string;
  agent: unknown;
  rejectUnauthorized?: boolean;
  minVersion: string;
  headers: Record<string, string>;
  lookup: (host: string, options: { all?: boolean }, cb: jest.Mock) => void;
}

function harness(script: (req: FakeRequest, res: FakeResponse) => void) {
  const calls: { options: Record<string, unknown> }[] = [];
  const req = new FakeRequest();
  const res = new FakeResponse();
  const requestFn = ((options: Record<string, unknown>) => {
    calls.push({ options });
    // Run the script once the transport has attached its listeners.
    setImmediate(() => script(req, res));
    return req;
  }) as unknown as RequestFn;
  return { calls, req, res, transport: createHttpsTransport(requestFn) };
}

const BASE: TransportRequest = {
  hostname: "api.example.com",
  address: "93.184.216.34",
  family: 4,
  method: "GET",
  path: "/v1/items?x=1",
  headers: { accept: "application/json" },
  timeoutMs: 200,
  maxResponseBytes: 16,
};

function respond(
  res: FakeResponse,
  req: FakeRequest,
  status: number,
  chunks: string[],
  headers: Record<string, string> = {},
) {
  res.statusCode = status;
  res.headers = headers;
  req.emit("response", res);
  for (const c of chunks) res.emit("data", Buffer.from(c));
  res.emit("end");
}

describe("the connection goes to the address that was checked", () => {
  test("host, port, SNI and agent are fixed; the lookup returns the checked address only", async () => {
    const h = harness((req, res) => respond(res, req, 200, ["ok"]));
    await h.transport(BASE);
    const o = h.calls[0].options as SeenOptions;
    expect(o.host).toBe("api.example.com");
    expect(o.servername).toBe("api.example.com");
    expect(o.port).toBe(443);
    expect(o.method).toBe("GET");
    expect(o.path).toBe("/v1/items?x=1");
    expect(o.agent).toBe(false);
    expect(o.rejectUnauthorized).not.toBe(false);
    expect(o.minVersion).toBe("TLSv1.2");

    const done = jest.fn();
    o.lookup("api.example.com", {}, done);
    expect(done).toHaveBeenCalledWith(null, "93.184.216.34", 4);

    const all = jest.fn();
    o.lookup("api.example.com", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [
      { address: "93.184.216.34", family: 4 },
    ]);
  });

  test("the lookup refuses any other host name", async () => {
    const h = harness((req, res) => respond(res, req, 200, ["ok"]));
    await h.transport(BASE);
    const o = h.calls[0].options as SeenOptions;
    const done = jest.fn();
    o.lookup("evil.example", {}, done);
    expect(done.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  test("an IPv6 address is pinned with family 6", async () => {
    const h = harness((req, res) => respond(res, req, 200, ["ok"]));
    await h.transport({ ...BASE, address: "2606:4700::1111", family: 6 });
    const o = h.calls[0].options as SeenOptions;
    const done = jest.fn();
    o.lookup("api.example.com", {}, done);
    expect(done).toHaveBeenCalledWith(null, "2606:4700::1111", 6);
  });
});

describe("responses", () => {
  test("returns status, headers and body", async () => {
    const h = harness((req, res) =>
      respond(res, req, 201, ["he", "llo"], { "content-type": "text/plain" }),
    );
    const out = await h.transport(BASE);
    expect(out.status).toBe(201);
    expect(out.headers["content-type"]).toBe("text/plain");
    expect(out.body.toString()).toBe("hello");
  });

  test("a redirect is returned as it is and never followed", async () => {
    const h = harness((req, res) =>
      respond(res, req, 302, [], { location: "http://169.254.169.254/" }),
    );
    const out = await h.transport(BASE);
    expect(out.status).toBe(302);
    expect(h.calls).toHaveLength(1);
  });

  test("a body over the cap is refused 502 response_too_large and the socket is destroyed", async () => {
    const h = harness((req, res) => {
      res.statusCode = 200;
      req.emit("response", res);
      res.emit("data", Buffer.from("0123456789"));
      res.emit("data", Buffer.from("0123456789"));
    });
    await expect(h.transport(BASE)).rejects.toMatchObject({
      status: 502,
      code: "response_too_large",
    });
    expect(h.res.destroyed || h.req.destroyed).toBe(true);
  });

  test("a declared length over the cap is refused before any data", async () => {
    const h = harness((req, res) => {
      res.statusCode = 200;
      res.headers = { "content-length": "100000" };
      req.emit("response", res);
    });
    await expect(h.transport(BASE)).rejects.toMatchObject({
      status: 502,
      code: "response_too_large",
    });
  });

  test("a HEAD answer that declares a long body, and sends none, is accepted", async () => {
    const h = harness((req, res) =>
      respond(res, req, 200, [], { "content-length": "100000" }),
    );
    const out = await h.transport({ ...BASE, method: "HEAD" });
    expect(out.status).toBe(200);
    expect(out.body.length).toBe(0);
  });

  test("a body exactly at the cap is accepted", async () => {
    const h = harness((req, res) =>
      respond(res, req, 200, ["0123456789abcdef"]),
    );
    const out = await h.transport(BASE);
    expect(out.body.length).toBe(16);
  });
});

describe("requests", () => {
  test("a body is written and its length declared", async () => {
    const h = harness((req, res) => respond(res, req, 200, ["ok"]));
    await h.transport({
      ...BASE,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.from('{"a":1}'),
    });
    const o = h.calls[0].options as SeenOptions;
    expect(o.headers["content-length"]).toBe("7");
    expect(Buffer.concat(h.req.written).toString()).toBe('{"a":1}');
    expect(h.req.ended).toBe(true);
  });

  test("a request with no body ends without writing", async () => {
    const h = harness((req, res) => respond(res, req, 200, ["ok"]));
    await h.transport(BASE);
    expect(h.req.written).toHaveLength(0);
    expect(h.req.ended).toBe(true);
  });
});

describe("failures", () => {
  test("a connection that never answers is cut off after the time cap: 504 upstream_timeout", async () => {
    const h = harness(() => {
      /* never responds */
    });
    await expect(h.transport({ ...BASE, timeoutMs: 30 })).rejects.toMatchObject(
      { status: 504, code: "upstream_timeout" },
    );
    expect(h.req.destroyed).toBe(true);
  });

  test("a body that stalls half way is cut off by the same time cap", async () => {
    const h = harness((req, res) => {
      res.statusCode = 200;
      req.emit("response", res);
      res.emit("data", Buffer.from("abc"));
    });
    await expect(h.transport({ ...BASE, timeoutMs: 30 })).rejects.toMatchObject(
      { status: 504, code: "upstream_timeout" },
    );
  });

  test("a socket error is 502 upstream_unreachable and its message is not passed on", async () => {
    const h = harness((req) => {
      req.emit("error", new Error("connect ECONNREFUSED 93.184.216.34:443"));
    });
    const err = await h.transport(BASE).catch((e) => e);
    expect(err).toBeInstanceOf(CapabilityError);
    expect(err).toMatchObject({ status: 502, code: "upstream_unreachable" });
    expect(String(err.message)).not.toMatch(/ECONNREFUSED|93\.184/);
  });

  test("a response stream error is 502 upstream_unreachable", async () => {
    const h = harness((req, res) => {
      res.statusCode = 200;
      req.emit("response", res);
      res.emit("error", new Error("aborted"));
    });
    await expect(h.transport(BASE)).rejects.toMatchObject({
      status: 502,
      code: "upstream_unreachable",
    });
  });
});
