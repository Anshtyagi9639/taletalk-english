import net from "node:net";
import tls from "node:tls";

/**
 * In-process TLS bridge for the MongoDB SOCKS5 proxy (Node built-ins only; no app imports, so the
 * diagnostics script and the tests load the very same code).
 *
 * Why: the MongoDB driver talks SOCKS5 over a PLAIN TCP socket that it creates itself (the `socks`
 * package has no TLS support and the driver offers no socket hook). Over the internet that would send
 * the proxy user name + password in clear text. So the driver connects to this bridge on 127.0.0.1
 * (inside the same process — never leaves the machine), and the bridge forwards the bytes to the remote
 * proxy over TLS with full certificate validation (our own CA, name / IP check, TLS ≥ 1.2, optional client
 * certificate). The database traffic inside stays TLS-encrypted end to end to Atlas, as before.
 *
 * The bridge also READS the SOCKS5 handshake on its way out and enforces, on our side:
 *   - the proxy must ask for a user name + password (an open proxy is refused);
 *   - the destination must be one of the EXACT Atlas servers of our cluster, port 27017 (from DNS),
 *     sent as a host NAME (IP-address destinations are refused).
 * It never logs host names, IPs or credentials; `lastProblem` holds a safe category + text for the app's logs.
 */

export type BridgeCategory = "proxy_tls" | "proxy_unreachable" | "proxy_refused" | "proxy_auth_failed" | "proxy_config";
export type BridgeProblem = { category: BridgeCategory; detail: string; at: number };

/** The TLS settings could not be loaded (malformed / encrypted PEM, certificate and key do not match). Safe message. */
export class BridgeConfigError extends Error {}

export type BridgeUpstream = {
  host: string;
  port: number;
  /** null = plain TCP (only allowed off Vercel; the config layer enforces that). */
  tls: { ca: string; servername: string; cert: string | null; key: string | null } | null;
};

export type BridgeOptions = {
  upstream: BridgeUpstream;
  /** Allowed destinations as "host:port", lower case (e.g. "ac-…-shard-00-00.….mongodb.net:27017"). */
  allowed: Set<string>;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxConnections?: number;
};

export type Bridge = {
  port: number;
  stats: { connections: number; active: number; blocked: number; upstreamFailures: number; tlsFailures: number };
  lastProblem: BridgeProblem | null;
  /** Replaces the allowed destinations (after a fresh DNS lookup). Open connections are not affected. */
  setAllowed(next: Set<string>): void;
  close(): Promise<void>;
};

/** Bytes the driver may queue before the upstream TLS connection is ready (the SOCKS5 handshake is far smaller). */
const MAX_EARLY_BYTES = 64 * 1024;

const IP_V4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const isIp = (h: string) => IP_V4.test(h) || h.includes(":");

/** Turns a TLS / socket error of the UPSTREAM connection into a safe category + text (no host names). */
export function describeUpstreamError(err: unknown, timedOut = false): { category: BridgeCategory; detail: string } {
  const e = err as { code?: string; message?: string };
  const code = String(e?.code ?? "");
  const msg = String(e?.message ?? "");
  if (timedOut) return { category: "proxy_unreachable", detail: "connecting to the proxy timed out" };
  if (/CERT_HAS_EXPIRED/.test(code)) return { category: "proxy_tls", detail: "the proxy's certificate has expired" };
  if (/CERT_NOT_YET_VALID/.test(code)) return { category: "proxy_tls", detail: "the proxy's certificate is not valid yet" };
  if (/ERR_TLS_CERT_ALTNAME_INVALID/.test(code) || /does not match certificate|altnames/i.test(msg)) {
    return { category: "proxy_tls", detail: "the proxy's certificate is for a different name / IP (check MONGODB_PROXY_TLS_SERVERNAME)" };
  }
  if (/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|CERT_UNTRUSTED|CERT_SIGNATURE_FAILURE|CERT_REJECTED/.test(code) || /self[- ]signed|unable to verify/i.test(msg)) {
    return { category: "proxy_tls", detail: "the proxy's certificate is not signed by MONGODB_PROXY_TLS_CA" };
  }
  if (/alert (certificate required|bad certificate|unknown ca|certificate unknown|access denied)/i.test(msg)) {
    return { category: "proxy_auth_failed", detail: "the proxy refused our client certificate (MONGODB_PROXY_TLS_CERT / _KEY)" };
  }
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|EPIPE/.test(code)) {
    return { category: "proxy_unreachable", detail: `the proxy cannot be reached (${code})` };
  }
  if (/EPROTO|ERR_SSL|SSL|TLS|handshake|wrong version number/i.test(code + " " + msg)) {
    return { category: "proxy_tls", detail: "TLS to the proxy failed (is the proxy port really TLS, e.g. stunnel?)" };
  }
  return { category: "proxy_unreachable", detail: "the proxy connection failed" };
}

export function startProxyBridge(opts: BridgeOptions): Promise<Bridge> {
  const connectTimeoutMs = opts.connectTimeoutMs ?? 8_000;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 300_000;
  const maxConnections = opts.maxConnections ?? 64;
  const up = opts.upstream;
  const sockets = new Set<net.Socket>();
  let allowed = new Set(opts.allowed);

  // Load the TLS material ONCE, before we accept any connection: a malformed / encrypted key or a certificate that
  // does not match its key fails here with a safe error (never a crash on the first database connection).
  let secureContext: tls.SecureContext | null = null;
  if (up.tls) {
    try {
      secureContext = tls.createSecureContext({
        ca: up.tls.ca, // ONLY our CA (replaces the default public roots)
        ...(up.tls.cert && up.tls.key ? { cert: up.tls.cert, key: up.tls.key } : {}),
        minVersion: "TLSv1.2",
      });
    } catch {
      return Promise.reject(
        new BridgeConfigError("MONGODB_PROXY_TLS_CA / _CERT / _KEY could not be loaded (malformed or encrypted PEM, or the certificate and key do not match)"),
      );
    }
  }

  const bridge: Bridge = {
    port: 0,
    stats: { connections: 0, active: 0, blocked: 0, upstreamFailures: 0, tlsFailures: 0 },
    lastProblem: null,
    setAllowed: (next) => {
      allowed = new Set(next);
    },
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  const problem = (category: BridgeCategory, detail: string) => {
    bridge.lastProblem = { category, detail, at: Date.now() };
  };

  const connectUpstream = (): net.Socket => {
    if (!up.tls || !secureContext) return net.connect({ host: up.host, port: up.port });
    const expected = up.tls.servername;
    return tls.connect({
      host: up.host,
      port: up.port,
      secureContext,
      // SNI only for names (RFC 6066 forbids IPs); the certificate is ALWAYS checked against `expected`.
      ...(isIp(expected) ? {} : { servername: expected }),
      checkServerIdentity: (_host, cert) => tls.checkServerIdentity(expected, cert),
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });
  };

  /** Backpressure: stop reading `src` until `dst` has written its buffer (no unbounded memory per connection). */
  const throttle = (src: net.Socket, dst: net.Socket, state: { waiting: boolean }) => {
    if (state.waiting || dst.destroyed) return;
    state.waiting = true;
    src.pause();
    dst.once("drain", () => {
      state.waiting = false;
      if (!src.destroyed) src.resume();
    });
  };

  const server = net.createServer((client) => {
    bridge.stats.connections++;
    if (bridge.stats.active >= maxConnections) {
      client.destroy();
      return;
    }
    let upstream: net.Socket;
    try {
      upstream = connectUpstream();
    } catch {
      // e.g. an invalid port or TLS option: refuse this connection safely instead of crashing the process.
      bridge.stats.upstreamFailures++;
      problem("proxy_config", "the connection to the proxy could not be started (check the MONGODB_PROXY_* settings)");
      client.destroy();
      return;
    }
    bridge.stats.active++;
    sockets.add(client);
    sockets.add(upstream);
    client.setNoDelay(true);
    client.setTimeout(idleTimeoutMs, () => client.destroy());

    let tcpUp = false; // the TCP part is connected (for TLS: the handshake is still running)
    upstream.once("connect", () => (tcpUp = true));
    let established = false;
    let timedOut = false;
    let ended = false;
    const connectTimer = setTimeout(() => {
      timedOut = true;
      upstream.destroy(new Error("timeout"));
    }, connectTimeoutMs);
    connectTimer.unref(); // never keeps a serverless function / test process alive on its own
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(connectTimer);
      bridge.stats.active--;
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    upstream.setTimeout(idleTimeoutMs, () => upstream.destroy());

    upstream.once(up.tls ? "secureConnect" : "connect", () => {
      clearTimeout(connectTimer);
      established = true;
      flushToUpstream();
    });
    upstream.on("error", (err) => {
      clearTimeout(connectTimer);
      if (!established || timedOut) {
        bridge.stats.upstreamFailures++;
        let d = describeUpstreamError(err, timedOut);
        // TCP worked, but the peer hung up during the TLS handshake: not TLS on that port, or it refused us.
        if (up.tls && tcpUp && !timedOut && d.category === "proxy_unreachable") {
          d = { category: "proxy_tls", detail: "the proxy closed the connection during the TLS handshake (is the port really TLS, e.g. stunnel?)" };
        }
        if (d.category === "proxy_tls") bridge.stats.tlsFailures++;
        problem(d.category, d.detail);
      } else {
        // TLS 1.3 reports a refused client certificate only after the handshake.
        const d = describeUpstreamError(err);
        if (d.category === "proxy_auth_failed") problem(d.category, d.detail);
      }
      end();
    });
    upstream.on("close", end);
    client.on("error", end);
    client.on("close", end);

    // ---- upstream → client: check the proxy's method choice, then pass everything through --------
    const upWait = { waiting: false };
    let methodReply: Buffer | null = Buffer.alloc(0); // null once checked
    const toClient = (b: Buffer) => {
      if (!client.write(b)) throttle(upstream, client, upWait);
    };
    upstream.on("data", (chunk: Buffer) => {
      if (methodReply) {
        // The 2-byte method reply may arrive split over several TCP / TLS chunks: collect it first.
        methodReply = Buffer.concat([methodReply, chunk]);
        if (methodReply.length < 2) return;
        const reply = methodReply;
        methodReply = null;
        if (reply[0] !== 5 || reply[1] !== 2) {
          // 0x00 = the proxy accepts anyone (open proxy) — refused; 0xFF = no acceptable method.
          problem(reply[1] === 0xff ? "proxy_auth_failed" : "proxy_refused", reply[1] === 0 ? "the proxy does not ask for a password (open proxy refused)" : "the proxy refused the login method");
          client.write(Buffer.from([5, 0xff]));
          end();
          return;
        }
        toClient(reply);
        return;
      }
      toClient(chunk);
    });

    // ---- client (driver) → upstream: read greeting, auth and CONNECT request; enforce the rules ----
    let stage: "greeting" | "auth" | "request" | "pipe" = "greeting";
    let pending = Buffer.alloc(0);
    let forward: Buffer[] = [];
    let forwardBytes = 0;
    const clientWait = { waiting: false };

    const flushToUpstream = () => {
      if (!established || ended) return;
      let ok = true;
      for (const b of forward) ok = upstream.write(b);
      forward = [];
      forwardBytes = 0;
      if (!ok) throttle(client, upstream, clientWait);
      else if (!clientWait.waiting && client.isPaused()) client.resume(); // paused while waiting for the connection
    };
    const send = (b: Buffer) => {
      if (!established) {
        forward.push(b);
        forwardBytes += b.length;
        if (forwardBytes > MAX_EARLY_BYTES) client.pause(); // resumed by flushToUpstream()
        return;
      }
      if (!upstream.write(b)) throttle(client, upstream, clientWait);
    };
    const refuse = (detail: string) => {
      bridge.stats.blocked++;
      problem("proxy_refused", detail);
      client.write(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0])); // SOCKS5 "not allowed by ruleset"
      end();
    };

    client.on("data", (chunk: Buffer) => {
      if (stage === "pipe") {
        send(chunk);
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (stage === "greeting") {
          if (pending.length < 2 || pending.length < 2 + pending[1]) return;
          if (pending[0] !== 5) return end();
          const methods = [...pending.subarray(2, 2 + pending[1])];
          if (!methods.includes(2)) {
            problem("proxy_auth_failed", "no proxy user name / password configured");
            client.write(Buffer.from([5, 0xff]));
            return end();
          }
          send(pending.subarray(0, 2 + pending[1]));
          pending = pending.subarray(2 + pending[1]);
          stage = "auth";
        } else if (stage === "auth") {
          if (pending.length < 2) return;
          const ulen = pending[1];
          if (pending.length < 3 + ulen) return;
          const plen = pending[2 + ulen];
          if (pending.length < 3 + ulen + plen) return;
          send(pending.subarray(0, 3 + ulen + plen));
          pending = pending.subarray(3 + ulen + plen);
          stage = "request";
        } else if (stage === "request") {
          if (pending.length < 5) return;
          const atyp = pending[3];
          if (pending[0] !== 5 || pending[1] !== 1) return refuse("only CONNECT requests are allowed");
          if (atyp !== 3) return refuse("destinations must be Atlas host NAMES, not IP addresses");
          const len = pending[4];
          if (pending.length < 5 + len + 2) return;
          const host = pending.subarray(5, 5 + len).toString("latin1").toLowerCase();
          const port = pending.readUInt16BE(5 + len);
          if (!allowed.has(`${host}:${port}`)) return refuse("the destination is not one of this cluster's Atlas servers on port 27017");
          send(pending.subarray(0, 5 + len + 2));
          const rest = pending.subarray(5 + len + 2);
          pending = Buffer.alloc(0);
          stage = "pipe";
          if (rest.length) send(rest);
          return;
        } else return;
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      bridge.port = (server.address() as net.AddressInfo).port;
      server.off("error", reject);
      // Later server errors (e.g. too many open files) are recorded, never thrown (an unhandled 'error' would crash).
      server.on("error", () => problem("proxy_unreachable", "the local proxy bridge had a socket error"));
      server.unref(); // never keeps a serverless function / test process alive on its own
      resolve(bridge);
    });
  });
}
