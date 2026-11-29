import { execFileSync } from "node:child_process";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  authorizedKeyLine,
  keyComment,
  keyTag,
  parseOpenSshVersion,
  supportsPermitListen,
  supportsRestrict,
} from "../server/authorized-keys";
import { supportsKeyFiles } from "../server/host-registration";
import { parseSshConfigDump } from "../server/ssh";
import { defaultKeyDirectory, generateSshKey, keyFilePath, writeKeyFile } from "../server/ssh-key";

describe("dedicated keys", () => {
  // OpenSSH's own tools are the contract: ssh reads the file the same way ssh-keygen does.
  test("writes a key file OpenSSH reads, private to the account", () => {
    const directory = join(mkdtempSync(join(tmpdir(), "rd-key-")), "keys");
    const key = generateSshKey();
    const file = keyFilePath(directory, "0123456789abcdef");
    writeKeyFile(file, key, keyTag("0123456789abcdef"));

    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(execFileSync("ssh-keygen", ["-y", "-f", file], { encoding: "utf8" }).trim()).toBe(
      `${key.publicLine} paseo-remote-deploy:0123456789abcdef`,
    );
    const listed = execFileSync("ssh-keygen", ["-l", "-f", file], { encoding: "utf8" });
    expect(listed).toContain(key.fingerprint);
    expect(key.seed).toHaveLength(32);
  });

  test("replaces an earlier key for the same deployment", () => {
    const directory = mkdtempSync(join(tmpdir(), "rd-key-"));
    const file = keyFilePath(directory, "0123456789abcdef");
    writeKeyFile(file, generateSshKey(), "first");
    const second = generateSshKey();
    writeKeyFile(file, second, "second");
    expect(execFileSync("ssh-keygen", ["-y", "-f", file], { encoding: "utf8" })).toContain(
      second.publicLine,
    );
  });

  test("keeps keys in the data directory of the daemon's account", () => {
    expect(defaultKeyDirectory({ XDG_DATA_HOME: "/data" })).toBe("/data/paseo/remote-deploy/keys");
  });
});

describe("authorizedKeyLine", () => {
  test("allows forwarding to the daemon's port and nothing else", () => {
    expect(
      authorizedKeyLine({
        publicLine: "ssh-ed25519 AAAA",
        daemonPort: 6767,
        blockListen: true,
        from: "192.0.2.10,198.51.100.0/24",
        comment: "paseo-remote-deploy:0123456789abcdef",
      }),
    ).toBe(
      'restrict,port-forwarding,permitopen="127.0.0.1:6767",permitlisten="127.0.0.1:1",command="false",from="192.0.2.10,198.51.100.0/24" ssh-ed25519 AAAA paseo-remote-deploy:0123456789abcdef',
    );
  });

  test("leaves out what an older sshd would reject the whole line for", () => {
    expect(
      authorizedKeyLine({
        publicLine: "ssh-ed25519 AAAA",
        daemonPort: 7000,
        blockListen: false,
        from: null,
        comment: "tag",
      }),
    ).toBe(
      'restrict,port-forwarding,permitopen="127.0.0.1:7000",command="false" ssh-ed25519 AAAA tag',
    );
  });

  test("names the deployment's machine after the tag, which stays what removal matches", () => {
    expect(keyComment("0123456789abcdef", "lxplus9123.cern.ch")).toBe(
      "paseo-remote-deploy:0123456789abcdef lxplus9123.cern.ch",
    );
    expect(keyComment("0123456789abcdef", "odd host\n$(name)")).toBe(
      "paseo-remote-deploy:0123456789abcdef oddhostname",
    );
    expect(keyComment("0123456789abcdef", "")).toBe(keyTag("0123456789abcdef"));
  });

  test("reads the OpenSSH release from sshd and ssh", () => {
    expect(parseOpenSshVersion("OpenSSH_9.2, OpenSSL 3.0.15 3 Sep 2024")).toEqual({
      major: 9,
      minor: 2,
    });
    const old = parseOpenSshVersion("unknown option -- V\nOpenSSH_7.4p1, OpenSSL 1.0.2k-fips");
    expect(supportsRestrict(old)).toBe(true);
    expect(supportsPermitListen(old)).toBe(false);
    expect(supportsRestrict(parseOpenSshVersion("OpenSSH_6.6.1p1"))).toBe(false);
    expect(supportsPermitListen(parseOpenSshVersion("OpenSSH_7.8p1"))).toBe(true);
    // Unknown: the check after installing tells whether sshd took the line.
    expect(supportsPermitListen(parseOpenSshVersion(""))).toBe(true);
  });
});

describe("parseSshConfigDump", () => {
  test("reads the user, host name and port ssh -G resolved", () => {
    expect(
      parseSshConfigDump(
        "host build\nuser dev\nhostname build.example.com\nport 2222\nproxyjump none\n",
      ),
    ).toEqual({ user: "dev", hostname: "build.example.com", port: 2222, proxy: null });
  });

  test("notes a jump host or proxy command, which a phone cannot use", () => {
    expect(
      parseSshConfigDump("user dev\nhostname node7\nport 22\nproxyjump gateway.example.com\n")
        ?.proxy,
    ).toBe("gateway.example.com");
    expect(
      parseSshConfigDump("user dev\nhostname node7\nport 22\nproxycommand ssh -W %h:%p gw\n")
        ?.proxy,
    ).toBe("ssh -W %h:%p gw");
  });
});

describe("supportsKeyFiles", () => {
  test("asks a daemon's SDK, and takes one without the question for an older daemon", () => {
    expect(supportsKeyFiles({ supportsSshIdentityFile: () => true })).toBe(true);
    expect(supportsKeyFiles({ supportsSshIdentityFile: () => false })).toBe(false);
    expect(supportsKeyFiles({ list: () => undefined })).toBe(false);
  });
});
