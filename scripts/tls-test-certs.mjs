#!/usr/bin/env node
/**
 * Throwaway TLS certificates FOR LOCAL TESTS ONLY (made with the `openssl` command; nothing is committed).
 *   makeTestCerts(dir) → { dir, ca1, ca2, serverIp, serverOther, serverWrongCa, serverExpired, clientOk, clientBadCa }
 * Each entry has { cert, key } file paths (CA entries also). Valid for 2 days, except the deliberately expired one.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function openssl(args, cwd) {
  execFileSync("openssl", args, { cwd, stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
}

export function makeTestCerts(dir) {
  mkdirSync(dir, { recursive: true });
  const ca = (name, cn) => {
    openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.crt`, "-days", "2", "-subj", `/CN=${cn}`,
      "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"], dir);
    return { cert: join(dir, `${name}.crt`), key: join(dir, `${name}.key`) };
  };
  const leaf = (name, caName, ext, dates = ["-days", "2"]) => {
    writeFileSync(join(dir, `${name}.ext`), ext);
    openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`], dir);
    openssl(["x509", "-req", "-in", `${name}.csr`, "-CA", `${caName}.crt`, "-CAkey", `${caName}.key`, "-set_serial", String(Date.now() % 1e9 + Math.floor(Math.random() * 1e6)),
      "-out", `${name}.crt`, ...dates, "-extfile", `${name}.ext`], dir);
    return { cert: join(dir, `${name}.crt`), key: join(dir, `${name}.key`) };
  };
  const serverExt = (san) => `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`;
  const clientExt = "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n";
  const ca1 = ca("ca1", "TaleTalk Test CA 1");
  const ca2 = ca("ca2", "Some Other CA");
  return {
    dir,
    ca1,
    ca2,
    serverIp: leaf("server-ip", "ca1", serverExt("IP:127.0.0.1,DNS:proxy.test")),
    serverOther: leaf("server-other", "ca1", serverExt("DNS:other.test")),
    serverWrongCa: leaf("server-wrongca", "ca2", serverExt("IP:127.0.0.1,DNS:proxy.test")),
    serverExpired: leaf("server-expired", "ca1", serverExt("IP:127.0.0.1,DNS:proxy.test"), ["-not_before", "20200101000000Z", "-not_after", "20200102000000Z"]),
    clientOk: leaf("client-ok", "ca1", clientExt),
    clientBadCa: leaf("client-badca", "ca2", clientExt),
  };
}

export const pem = (path) => readFileSync(path, "utf8");
export const b64 = (path) => Buffer.from(readFileSync(path, "utf8")).toString("base64");
