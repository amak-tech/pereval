import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { validatePair } from "../dedicated-cert";

it("accepts only the server's own TLS key and exact host/wildcard SAN pair", () => {
  const dir = mkdtempSync(join(tmpdir(), "family-cert-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  try {
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "4",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
      "-subj",
      "/CN=Test CA",
    );
    openssl(
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "server.key",
      "-out",
      "server.csr",
      "-subj",
      "/CN=home.example.net",
    );
    writeFileSync(join(dir, "ext"), "subjectAltName=DNS:home.example.net,DNS:*.home.example.net\n");
    openssl(
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      "cert",
      "-days",
      "3",
      "-extfile",
      "ext",
    );
    expect(validatePair("home.example.net", read("cert"), read("server.key")).names).toHaveLength(2);
    expect(() => validatePair("other.example.net", read("cert"), read("server.key"))).toThrow();
    expect(() => validatePair("home.example.net", read("cert"), read("ca.key"))).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
