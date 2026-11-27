#!/usr/bin/env node
/**
 * A tiny SOCKS5 proxy FOR LOCAL TESTS ONLY (RFC 1928 CONNECT + RFC 1929 username/password).
 * It listens on 127.0.0.1 only, so nothing outside this computer can use it.
 * Real deployments use a hardened proxy (e.g. Dante) on the fixed-IP VM — see docs/DEPLOYMENT.md.
 *
 * As a module: createSocks5Proxy({ username, password, allow, mode, port }) → { port, stats, close() }
 * As a command (for app tests):
 *   SOCKS_USER=… SOCKS_PASS=… SOCKS_PORT=11080 node scripts/socks5-test-proxy.mjs
 *
 * allow(host, port): which destinations are allowed (default: *.mongodb.net:27017 by NAME only).
 * mode: "normal" | "refuse-target" (answers "connection refused" for every destination).
 * stats: connects, granted, refused, authFailures, and `firstClientBytes` (to check that only TLS passes).
 */
import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { pathToFileURL } from "node:url";

const defaultAllow = (host, port) => port === 27017 && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.mongodb\.net$/i.test(host);

export function createSocks5Proxy({ username, password, allow = defaultAllow, mode = "normal", port = 0, keepBytes = 65536 } = {}) {
  const stats = { connects: 0, granted: 0, refused: 0, notAllowed: 0, authFailures: 0, firstClientBytes: [], clientBytes: Buffer.alloc(0) };
  const sockets = new Set();

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => {});
    let buf = Buffer.alloc(0);
    let stage = "greeting";
    let upstream = null;

    const reply = (code) => client.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));

    client.on("data", (chunk) => {
      if (stage === "pipe") return; // handled by pipe
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return;
        if (buf[0] !== 5) return client.destroy();
        const methods = [...buf.subarray(2, 2 + buf[1])];
        buf = buf.subarray(2 + buf[1]);
        if (!methods.includes(2)) return client.end(Buffer.from([5, 0xff])); // only username/password
        client.write(Buffer.from([5, 2]));
        stage = "auth";
      }
      if (stage === "auth") {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 3 + ulen) return;
        const plen = buf[2 + ulen];
        if (buf.length < 3 + ulen + plen) return;
        const u = buf.subarray(2, 2 + ulen).toString();
        const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
        buf = buf.subarray(3 + ulen + plen);
        if (u !== username || p !== password) {
          stats.authFailures++;
          return client.end(Buffer.from([1, 1]));
        }
        client.write(Buffer.from([1, 0]));
        stage = "request";
      }
      if (stage === "request") {
        if (buf.length < 5) return;
        const atyp = buf[3];
        let host;
        let off;
        if (atyp === 3) {
          const l = buf[4];
          if (buf.length < 5 + l + 2) return;
          host = buf.subarray(5, 5 + l).toString();
          off = 5 + l;
        } else if (atyp === 1) {
          if (buf.length < 10) return;
          host = [...buf.subarray(4, 8)].join(".");
          off = 8;
        } else {
          reply(8); // address type not supported
          return client.end();
        }
        const dport = buf.readUInt16BE(off);
        buf = buf.subarray(off + 2);
        stats.connects++;
        if (!allow(host, dport)) {
          stats.notAllowed++;
          reply(2); // NotAllowed by ruleset
          return client.end();
        }
        if (mode === "refuse-target") {
          stats.refused++;
          reply(5); // ConnectionRefused
          return client.end();
        }
        stage = "connecting";
        upstream = net.connect(dport, host, () => {
          stats.granted++;
          reply(0);
          stage = "pipe";
          client.on("data", (d) => {
            if (stats.firstClientBytes.length < 20) stats.firstClientBytes.push([...d.subarray(0, 3)]);
            if (stats.clientBytes.length < keepBytes) stats.clientBytes = Buffer.concat([stats.clientBytes, d]).subarray(0, keepBytes);
          });
          if (buf.length) upstream.write(buf);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => {
          if (stage === "connecting") {
            stats.refused++;
            reply(5);
            client.end();
          } else client.destroy();
        });
        upstream.on("close", () => client.destroy());
        client.on("close", () => upstream?.destroy());
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        stats,
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
      });
    });
  });
}

/**
 * A TLS front for the test proxy (like stunnel on the real VM): TLS on 127.0.0.1:<port> → plain SOCKS5 on targetPort.
 * requireClientCert: only clients with a certificate signed by `clientCa` may connect (mutual TLS).
 */
export function createTlsFront({ cert, key, clientCa = null, requireClientCert = false, targetPort, port = 0 }) {
  const stats = { connections: 0, tlsErrors: 0 };
  const sockets = new Set();
  const server = tls.createServer(
    { cert, key, minVersion: "TLSv1.2", ...(requireClientCert ? { ca: clientCa, requestCert: true, rejectUnauthorized: true } : {}) },
    (client) => {
      stats.connections++;
      sockets.add(client);
      const up = net.connect(targetPort, "127.0.0.1");
      sockets.add(up);
      client.pipe(up);
      up.pipe(client);
      const done = () => {
        client.destroy();
        up.destroy();
      };
      client.on("error", done);
      up.on("error", done);
      client.on("close", done);
      up.on("close", done);
    },
  );
  server.on("tlsClientError", () => stats.tlsErrors++);
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () =>
      resolve({
        port: server.address().port,
        stats,
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
      }),
    );
  });
}

// Command-line use (for running the whole app through the proxy in tests).
// Optional TLS front: SOCKS_TLS_CERT + SOCKS_TLS_KEY (files), SOCKS_TLS_PORT, SOCKS_TLS_CLIENT_CA (→ mutual TLS).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const username = process.env.SOCKS_USER;
  const password = process.env.SOCKS_PASS;
  if (!username || !password) {
    console.error("Set SOCKS_USER and SOCKS_PASS.");
    process.exit(1);
  }
  const p = await createSocks5Proxy({ username, password, port: Number(process.env.SOCKS_PORT || 11080) });
  console.log(`test SOCKS5 proxy on 127.0.0.1:${p.port} (destinations: *.mongodb.net:27017 only)`);
  if (process.env.SOCKS_TLS_CERT && process.env.SOCKS_TLS_KEY) {
    const clientCa = process.env.SOCKS_TLS_CLIENT_CA ? readFileSync(process.env.SOCKS_TLS_CLIENT_CA) : null;
    const front = await createTlsFront({
      cert: readFileSync(process.env.SOCKS_TLS_CERT),
      key: readFileSync(process.env.SOCKS_TLS_KEY),
      clientCa,
      requireClientCert: Boolean(clientCa),
      targetPort: p.port,
      port: Number(process.env.SOCKS_TLS_PORT || 0),
    });
    console.log(`TLS front on 127.0.0.1:${front.port}${clientCa ? " (client certificate required)" : ""} → SOCKS5`);
    setInterval(() => console.log(`[tls] connections=${front.stats.connections} tlsErrors=${front.stats.tlsErrors}`), 30_000).unref?.();
  }
  setInterval(() => console.log(`[proxy] connects=${p.stats.connects} granted=${p.stats.granted} notAllowed=${p.stats.notAllowed} authFailures=${p.stats.authFailures}`), 30_000).unref?.();
  process.on("SIGINT", () => p.close().then(() => process.exit(0)));
}
