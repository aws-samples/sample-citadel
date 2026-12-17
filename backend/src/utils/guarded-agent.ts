/**
 * An HTTPS agent for the SDKs behind the Databricks and Snowflake connection
 * tests (CIT-859).
 *
 * The destination guard (`destination-guard.ts`) judges the host before the
 * SDK starts, but an SDK resolves the name again when it connects and, in the
 * installed versions, follows redirects. This agent closes both gaps at the
 * one place every request passes: the moment a socket is created.
 *
 *   - It connects to one DNS name only, the host the test validated, on one
 *     port. Any other host (a redirect target, an IP literal, a sibling name)
 *     and any other port is refused before a lookup or a socket.
 *   - For that name it asks the guard again on every new connection, judges
 *     every answer, and opens the socket to the address that was judged. The
 *     socket gets no lookup of its own, so a second DNS answer has nothing to
 *     rebind. TLS still verifies the certificate against the name.
 *   - The plain-HTTP twin refuses every connection: nothing in a connection
 *     test is sent in clear.
 *
 * The caller never sees why a connection was refused: the error text is fixed
 * and the reason goes to the optional `onRefused` hook for the server log.
 */
import * as http from "http";
import * as https from "https";
import * as net from "net";
import type { Duplex } from "stream";
import {
  DestinationRefusedError,
  normaliseHost,
  parsePort,
  validateDestination,
  type DnsLookupFn,
  type EgressAllowlist,
  type ValidatedDestination,
} from "./destination-guard";

const DEFAULT_PORT = 443;

export interface GuardedAgentOptions {
  /** The one DNS name this agent connects to: the host the test validated. */
  allowedHost: string;
  /** The one port it connects to (default 443). */
  port?: number;
  /** Injectable DNS lookup (tests). */
  lookup?: DnsLookupFn;
  /** Injectable allowlist (tests); default is DATASTORE_EGRESS_ALLOWLIST. */
  allowlist?: EgressAllowlist;
  /** Budget for the lookup of one connection, in ms (guard default 5000). */
  timeoutMs?: number;
  /** TLS and pool options for the agent (for example `ca` in tests). */
  agentOptions?: https.AgentOptions;
  /** Called with the reason of every refusal; for server logs only. */
  onRefused?: (reason: string) => void;
}

/** The callback Node's agent code passes to `createConnection`. */
type NodeConnectCallback = (err: Error | null, stream: Duplex) => void;
type ConnectCallback = (err: Error | null, socket?: net.Socket) => void;

type ConnectOptions = https.RequestOptions;

/** A lookup that always fails: the socket is given an address, never a name. */
function refusingLookup(
  _hostname: string,
  _options: unknown,
  callback: (err: Error) => void,
): void {
  callback(new DestinationRefusedError("socket lookup"));
}

/** Node passes a callback; a caller that omits it gets the refusal dropped. */
function asCallback(cb: NodeConnectCallback | undefined): ConnectCallback {
  return (err, socket) => {
    (cb as ConnectCallback | undefined)?.(err, socket);
  };
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new DestinationRefusedError("failed");
}

/**
 * The shared part of an agent's `createConnection`: report a refusal to the
 * hook and answer through the callback, as Node's agent code allows.
 */
function answer(
  work: () => Promise<net.Socket>,
  cb: ConnectCallback,
  onRefused: ((reason: string) => void) | undefined,
): void {
  work().then(
    (socket) => cb(null, socket),
    (err: unknown) => {
      if (err instanceof DestinationRefusedError) {
        try {
          onRefused?.(err.reason);
        } catch (hookError) {
          console.error("onRefused hook failed", hookError);
        }
      }
      cb(asError(err));
    },
  );
}

const httpsCreateConnection = (
  https.Agent.prototype as unknown as {
    createConnection: (options: ConnectOptions) => net.Socket;
  }
).createConnection;

class GuardedHttpsAgent extends https.Agent {
  private readonly allowedName: string;
  private readonly port: number;

  constructor(private readonly guard: GuardedAgentOptions) {
    // Close each socket after its request: a connection test makes a handful
    // of requests, and a pooled socket would outlive the test.
    super({ ...guard.agentOptions, keepAlive: false });
    const host = normaliseHost(guard.allowedHost);
    if (host.kind !== "name") {
      throw new DestinationRefusedError("the pinned host must be a DNS name");
    }
    this.allowedName = host.name;
    this.port = guard.port ?? DEFAULT_PORT;
  }

  /**
   * Called by Node for every new socket. Validation is asynchronous, so the
   * socket is delivered through the callback and nothing is returned.
   */
  createConnection(
    options: ConnectOptions,
    cb?: NodeConnectCallback,
  ): undefined {
    answer(() => this.open(options), asCallback(cb), this.guard.onRefused);
    return undefined;
  }

  private async open(options: ConnectOptions): Promise<net.Socket> {
    const requested = options.host ?? options.hostname;
    if (typeof requested !== "string" || requested.length === 0) {
      throw new DestinationRefusedError("no host");
    }
    const host = normaliseHost(requested);
    if (host.kind !== "name" || host.name !== this.allowedName) {
      throw new DestinationRefusedError("a host other than the validated one");
    }
    const port = parsePort(options.port ?? DEFAULT_PORT);
    if (port !== this.port) {
      throw new DestinationRefusedError("a port other than the validated one");
    }

    const dest: ValidatedDestination = await validateDestination(
      this.allowedName,
      port,
      {
        lookup: this.guard.lookup,
        allowlist: this.guard.allowlist,
        timeoutMs: this.guard.timeoutMs,
      },
    );

    return httpsCreateConnection.call(this, {
      ...options,
      host: dest.address,
      hostname: undefined,
      family: dest.family,
      port: dest.port,
      servername:
        typeof options.servername === "string" && options.servername !== ""
          ? options.servername
          : this.allowedName,
      lookup: refusingLookup as unknown as ConnectOptions["lookup"],
    });
  }
}

class RefusingHttpAgent extends http.Agent {
  constructor(private readonly onRefused?: (reason: string) => void) {
    super({ keepAlive: false });
  }

  createConnection(_options: unknown, cb?: NodeConnectCallback): undefined {
    answer(
      () => Promise.reject(new DestinationRefusedError("cleartext http")),
      asCallback(cb),
      this.onRefused,
    );
    return undefined;
  }
}

/** An HTTPS agent that connects to one validated host only. */
export function createGuardedHttpsAgent(
  options: GuardedAgentOptions,
): https.Agent {
  return new GuardedHttpsAgent(options);
}

/** An HTTP agent that refuses every connection. */
export function createRefusingHttpAgent(
  onRefused?: (reason: string) => void,
): http.Agent {
  return new RefusingHttpAgent(onRefused);
}

export interface GuardedAgentFactory {
  /**
   * The shape snowflake-sdk's `agentClass` connection option takes: called
   * with the agent options of one request, returns the agent for its scheme.
   */
  agentClass: (agentOptions: { protocol?: string }) => http.Agent;
  /** How many times the SDK asked for an agent. */
  handedOut(): number;
  /** Destroy the agents this factory created. */
  destroy(): void;
}

/**
 * One guarded HTTPS agent and one refusing HTTP agent, handed out by scheme.
 * The same agent answers every request of a connection.
 */
export function createGuardedAgentFactory(
  options: GuardedAgentOptions,
): GuardedAgentFactory {
  let guarded: https.Agent | undefined;
  let refusing: http.Agent | undefined;
  let count = 0;
  return {
    agentClass: (agentOptions) => {
      count += 1;
      if (agentOptions?.protocol === "https:") {
        guarded ??= createGuardedHttpsAgent(options);
        return guarded;
      }
      refusing ??= createRefusingHttpAgent(options.onRefused);
      return refusing;
    },
    handedOut: () => count,
    destroy: () => {
      guarded?.destroy();
      refusing?.destroy();
    },
  };
}
