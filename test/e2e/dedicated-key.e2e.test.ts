import { execFile, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import { KEY_FAILED_TITLE } from "../../server/deploy";
import { decodeQr } from "../qr-decode";
import { deploy, fakeHosts } from "./deploy";
import { buildImage, daemonStatus, sshIdentity, startRemote, tunnel, type Remote } from "./remote";

const exec = promisify(execFile);

let remote: Remote;
let keyDirectory: string;
let knownHosts: string[];

beforeAll(async () => {
  await buildImage();
  remote = await startRemote({ systemd: true });
  keyDirectory = mkdtempSync(join(tmpdir(), "rd-e2e-keys-"));
  // A private known_hosts and no agent, but no key of the account's own: the deploy logs in with
  // dev's password, and only the dedicated key can log in without one.
  knownHosts = [
    `UserKnownHostsFile=${join(mkdtempSync(join(tmpdir(), "rd-e2e-ssh-")), "known_hosts")}`,
    "IdentityAgent=none",
  ];
});

afterAll(async () => {
  await remote?.stop();
});

/** Runs ssh with one key and no other, as Paseo's saved host does. */
async function sshWithKey(
  keyFile: string,
  args: string[],
  input = "",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("ssh", [
      ...knownHosts.flatMap((option) => ["-o", option]),
      "-o",
      "BatchMode=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-i",
      keyFile,
      "-p",
      String(remote.port),
      "-T",
      ...args,
    ]);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("\n")) child.stdin.end();
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (input) child.stdin.write(input);
    else child.stdin.end();
  });
}

/** The public key line, as authorized_keys holds it, of the Ed25519 seed a link carries. */
function publicLineFromSeed(seed: string): string {
  const der = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(seed, "base64url"),
  ]);
  const raw = Buffer.from(
    createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({
      format: "jwk",
    }).x!,
    "base64url",
  );
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    raw,
  ]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

test("a dedicated key: deploys with a password, saves the host with a key that only reaches the daemon, and pairs a device over SSH", async () => {
  const hosts = fakeHosts();
  const { job, asked, sshPairing } = await deploy(
    { sshPort: remote.port, connectVia: "ssh", dedicatedKey: true },
    {
      sshOptions: knownHosts,
      hosts: hosts.api,
      answers: { "Unknown host key": "yes", SSH: "devpass" },
      supportsKeyFiles: true,
      keyDirectory,
    },
  );
  if (job.status !== "succeeded") console.log(job.log.join("\n"));
  expect(job.status, job.error ?? "").toBe("succeeded");
  // Key login is not needed, so a password-only account gets an SSH host.
  expect(asked).toEqual(["Unknown host key", "SSH", "Download and install?"]);
  expect(job.steps.find((step) => step.id === "keyLogin")?.status).toBe("skipped");
  expect(job.steps.find((step) => step.id === "key")).toMatchObject({ status: "done" });

  // The saved host names the key file, which only this account can read.
  const saved = new URL(hosts.calls.at(-1)!.connection);
  const keyFile = saved.searchParams.get("identityFile")!;
  const daemonPort = Number(saved.searchParams.get("daemonPort"));
  const password = saved.searchParams.get("password")!;
  expect(keyFile).toBe(
    join(keyDirectory, job.result!.unit!.replace(/^paseo-remote-deploy-|\.service$/gu, "")),
  );
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  expect(job.result?.dedicatedKey).toEqual({
    file: keyFile,
    fingerprint: expect.stringMatching(/^SHA256:/u),
  });

  // One tagged line, and nothing else in a file that had nothing.
  const lines = (await remote.asDev("cat ~/.ssh/authorized_keys")).trim().split("\n");
  expect(lines).toHaveLength(1);
  const tag = `paseo-remote-deploy:${keyFile.split("/").at(-1)}`;
  const machine = (await remote.asDev("hostname")).trim();
  expect(lines[0]).toMatch(
    new RegExp(
      `^restrict,port-forwarding,permitopen="127\\.0\\.0\\.1:${daemonPort}",permitlisten="127\\.0\\.0\\.1:1",command="false" ssh-ed25519 \\S+ ${tag} ${machine}$`,
      "u",
    ),
  );

  // With the key alone: the daemon answers through the tunnel and takes the saved password...
  const forward = await tunnel(
    remote,
    [...knownHosts, `IdentityFile=${keyFile}`, "IdentitiesOnly=yes"],
    daemonPort,
  );
  try {
    expect(
      await daemonStatus(
        `tcp://127.0.0.1:${forward.port}?password=${encodeURIComponent(password)}`,
      ),
    ).toMatchObject({ connectedDaemon: "reachable" });
  } finally {
    forward.close();
  }
  // ...but runs no command, opens no other port, listens on none, and gets no terminal.
  const command = await sshWithKey(keyFile, ["dev@127.0.0.1", "echo ran"]);
  expect(command.stdout).not.toContain("ran");
  const other = await sshWithKey(keyFile, ["-W", "127.0.0.1:22", "dev@127.0.0.1"]);
  expect(other.stderr).toMatch(/administratively prohibited/u);
  const listen = await sshWithKey(keyFile, [
    "-N",
    "-o",
    "ExitOnForwardFailure=yes",
    "-R",
    "127.0.0.1:47123:127.0.0.1:1",
    "dev@127.0.0.1",
  ]);
  expect(listen.stderr).toMatch(/remote port forwarding failed/u);

  // The SSH pairing link points a device at the machine with its host key, the daemon password and
  // the deployment's own key.
  expect(job.result?.pairings).toEqual(["ssh"]);
  expect(sshPairing).toMatchObject({
    kind: "ssh",
    address: `dev@127.0.0.1:${remote.port}`,
    addressNote: null,
    keyNote: null,
    includesKey: true,
  });
  const link = sshPairing!.link;
  expect(decodeQr(sshPairing!.qr.map((row) => [...row].map((cell) => cell === "1")))).toBe(link);
  const target = new URL(decodeURIComponent(link.slice(link.indexOf("#ssh=") + 5)));
  expect(`${target.username}@${target.hostname}:${target.port}`).toBe(
    `dev@127.0.0.1:${remote.port}`,
  );
  expect(target.searchParams.get("password")).toBe(password);
  expect(target.searchParams.get("daemonPort")).toBe(
    daemonPort === 6767 ? null : String(daemonPort),
  );
  const hostKey = (await remote.asRoot("cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub")).trim();
  expect(target.searchParams.get("hostKey")).toBe(hostKey);
  const seed = /^ssh-ed25519:([A-Za-z0-9_-]{43})$/u.exec(target.searchParams.get("key") ?? "")![1]!;
  const publicLine = publicLineFromSeed(seed);
  const { stdout: savedPublic } = await exec("ssh-keygen", ["-y", "-f", keyFile]);
  expect(savedPublic.startsWith(`${publicLine} `)).toBe(true);
  expect(lines[0]).toContain(publicLine);

  // A redeploy without the key removes the line and the key file, and saves the host with the
  // account's own key login, which now has to work.
  const ownKey = await sshIdentity(remote, true);
  const without = await deploy(
    { sshPort: remote.port, connectVia: "ssh" },
    {
      sshOptions: ownKey,
      hosts: hosts.api,
      answers: { "Unknown host key": "yes", "Restart the running daemon?": "restart" },
      supportsKeyFiles: true,
      keyDirectory,
    },
  );
  expect(without.job.status, without.job.error ?? "").toBe("succeeded");
  expect(without.job.steps.find((step) => step.id === "key")?.status).toBe("skipped");
  expect(new URL(hosts.calls.at(-1)!.connection).searchParams.has("identityFile")).toBe(false);
  expect(await remote.asDev("cat ~/.ssh/authorized_keys")).not.toContain(tag);
  expect(existsSync(keyFile)).toBe(false);
  expect(without.sshPairing).toMatchObject({ includesKey: false });
});

test("a dedicated key that sshd refuses is removed again, and the host can fall back to the account's own login", async () => {
  const hosts = fakeHosts();
  const ownKey = await sshIdentity(remote, true);
  const before = await remote.asDev("cat ~/.ssh/authorized_keys");
  const { job, asked, messages } = await deploy(
    // 203.0.113.0/24 is for documentation, so no connection comes from there.
    { sshPort: remote.port, connectVia: "ssh", dedicatedKey: true, keyFrom: "203.0.113.1" },
    {
      sshOptions: ownKey,
      hosts: hosts.api,
      answers: {
        "Unknown host key": "yes",
        "Restart the running daemon?": "restart",
        [KEY_FAILED_TITLE]: "own",
      },
      supportsKeyFiles: true,
      keyDirectory,
    },
  );
  expect(job.status, job.error ?? "").toBe("succeeded");
  expect(asked).toContain(KEY_FAILED_TITLE);
  // sshd refused the key from this address, and ssh logged in with the account's own key instead.
  expect(messages[KEY_FAILED_TITLE]).toMatch(/sshd refused the dedicated key/u);
  expect(job.steps.find((step) => step.id === "key")?.status).toBe("warning");
  expect(job.result?.dedicatedKey).toBeNull();
  expect(new URL(hosts.calls.at(-1)!.connection).searchParams.has("identityFile")).toBe(false);
  expect(await remote.asDev("cat ~/.ssh/authorized_keys")).toBe(before);
  expect(await exec("ls", ["-A", keyDirectory]).then((result) => result.stdout.trim())).toBe("");
});

test("a daemon that cannot save key files refuses the option before connecting", async () => {
  const { job } = await deploy(
    { sshPort: remote.port, connectVia: "ssh", dedicatedKey: true },
    { sshOptions: knownHosts, hosts: fakeHosts().api, answers: {}, supportsKeyFiles: false },
  );
  expect(job.status).toBe("failed");
  expect(job.error).toMatch(/Update Paseo here/u);
  expect(job.steps.find((step) => step.id === "connect")?.status).toBe("failed");
});
