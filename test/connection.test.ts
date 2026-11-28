import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { describe, expect, test } from "vitest";
import { parseRelayConnectionUri } from "@getpaseo/protocol/daemon-endpoints";
import {
  deploymentSourceKey,
  pairingLink,
  relayConnection,
  sshConnection,
  sshLink,
} from "../server/connection";

describe("sshConnection", () => {
  // Paseo's own parser is the contract: the saved connection must round-trip through it.
  test("produces a target Paseo parses with the daemon port and password", () => {
    const connection = sshConnection({
      destination: "dev@box",
      sshPort: 2222,
      daemonPort: 41234,
      password: "p+a/s=s",
    });
    expect(parseHostTarget(connection)).toEqual({
      kind: "ssh",
      ssh: { host: "dev@box", sshPort: 2222, daemonPort: 41234 },
      password: "p+a/s=s",
      description: expect.any(String),
    });
  });

  test("keeps an ssh config alias and an IPv6 host", () => {
    expect(
      parseHostTarget(
        sshConnection({ destination: "build", sshPort: null, daemonPort: 6767, password: "x" }),
      ),
    ).toMatchObject({ ssh: { host: "build", daemonPort: 6767 } });
    expect(
      parseHostTarget(
        sshConnection({
          destination: "me@[fe80::1]",
          sshPort: null,
          daemonPort: 6767,
          password: "x",
        }),
      ),
    ).toMatchObject({ ssh: { host: "me@fe80::1" } });
  });

  // The plugin's pinned Paseo predates key files, so this compares with the text a Paseo that has
  // them parses as { host: "dev@box", sshPort: 2222, daemonPort: 41234, identityFile: KEY_FILE }.
  test("names the dedicated key file in an option Paseo reads", () => {
    const KEY_FILE = "/home/dev/.local/share/paseo/remote-deploy/keys/0123456789abcdef";
    expect(
      sshConnection({
        destination: "dev@box",
        sshPort: 2222,
        daemonPort: 41234,
        password: "p+a/s=s",
        identityFile: KEY_FILE,
      }),
    ).toBe(
      "ssh://dev@box:2222?daemonPort=41234&password=p%2Ba%2Fs%3Ds&identityFile=%2Fhome%2Fdev%2F.local%2Fshare%2Fpaseo%2Fremote-deploy%2Fkeys%2F0123456789abcdef",
    );
  });

  test("never puts the password in the description", () => {
    const target = parseHostTarget(
      sshConnection({
        destination: "dev@box",
        sshPort: null,
        daemonPort: 6767,
        password: "hunter2",
      }),
    );
    expect(target.description).not.toContain("hunter2");
  });
});

test("relayConnection adds the password to a pairing URI Paseo accepts", () => {
  const uri = "relay://relay.paseo.sh:443/srv_abc?key=AAAA&ssl=true";
  const target = parseHostTarget(relayConnection(uri, "s3cret"));
  expect(target).toMatchObject({
    kind: "socket",
    password: "s3cret",
    offer: { serverId: "srv_abc" },
  });
});

test("deploymentSourceKey stays within the 256-character limit", () => {
  expect(
    deploymentSourceKey({ destination: "dev@box", sshPort: null, paseoHome: "/home/dev/.paseo" }),
  ).toBe("deploy:dev@box:22:/home/dev/.paseo");
  const long = deploymentSourceKey({
    destination: "dev@box",
    sshPort: 22,
    paseoHome: `/${"x".repeat(400)}`,
  });
  expect(long).toMatch(/^deploy:[0-9a-f]{64}$/u);
});

describe("pairingLink", () => {
  const connection = relayConnection(
    "relay://relay.paseo.sh:443/srv_abc?key=k%2Bey%3D&ssl=true",
    "Zx_9-password",
  );

  // The app reads #connect= links with this parser, password included.
  test("carries the relay connection and password in the app's #connect= fragment", () => {
    const link = pairingLink(connection, "https://app.paseo.sh/#offer=eyJ2IjoyfQ");
    expect(link.startsWith("https://app.paseo.sh/#connect=relay%3A%2F%2F")).toBe(true);
    expect(parseRelayConnectionUri(link)).toEqual({
      offer: {
        v: 2,
        serverId: "srv_abc",
        daemonPublicKeyB64: "k+ey=",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      },
      password: "Zx_9-password",
    });
  });

  test("uses the app address of the remote daemon's own pairing link, or Paseo's web app", () => {
    expect(pairingLink(connection, "https://paseo.example.com/app/#offer=x")).toMatch(
      /^https:\/\/paseo\.example\.com\/app\/#connect=/u,
    );
    expect(pairingLink(connection, null)).toMatch(/^https:\/\/app\.paseo\.sh\/#connect=/u);
    expect(pairingLink(connection, "not a url")).toMatch(/^https:\/\/app\.paseo\.sh\/#connect=/u);
    expect(pairingLink(connection, "javascript:alert(1)")).toMatch(
      /^https:\/\/app\.paseo\.sh\/#connect=/u,
    );
  });
});

describe("sshLink", () => {
  // Both links come from buildSshConnectionLink in Paseo's protocol package, whose parser the app
  // reads #ssh= links with; the plugin's pinned Paseo predates them.
  const seed = Buffer.from(Array.from({ length: 32 }, (_, index) => index * 7 + 1));

  test("matches Paseo's link with a port, a daemon port, a password and a login key", () => {
    expect(
      sshLink({
        user: "dev",
        host: "build.example.com",
        port: 2222,
        daemonPort: 41234,
        hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
        password: "Zx_9-pass+/=",
        loginKeySeed: seed,
      }),
    ).toBe(
      "https://app.paseo.sh/#ssh=ssh%3A%2F%2Fdev%40build.example.com%3A2222%3FdaemonPort%3D41234%26hostKey%3Dssh-ed25519%2BAAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl%26password%3DZx_9-pass%252B%252F%253D%26key%3Dssh-ed25519%253AAQgPFh0kKzI5QEdOVVxjanF4f4aNlJuiqbC3vsXM09o",
    );
  });

  test("brackets IPv6, and leaves out port 22, the default daemon port and a missing key", () => {
    expect(
      sshLink({
        user: "me",
        host: "fe80::1",
        port: 22,
        daemonPort: 6767,
        hostKey: "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY=",
        password: "pw",
        loginKeySeed: null,
      }),
    ).toBe(
      "https://app.paseo.sh/#ssh=ssh%3A%2F%2Fme%40%5Bfe80%3A%3A1%5D%3FhostKey%3Decdsa-sha2-nistp256%2BAAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY%253D%26password%3Dpw",
    );
  });
});
