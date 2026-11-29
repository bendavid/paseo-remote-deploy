import { randomUUID } from "node:crypto";
import { connect as netConnect, isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { defaultLabel, formatDeviceAddress, parseDeviceAddress } from "../shared/form";
import type {
  ConnectVia,
  DeployRequest,
  Job,
  JobResult,
  Pairing,
  JobStatus,
  JobSummary,
  PairingKind,
  Prompt,
  PromptChoice,
  RelayRequest,
  Step,
  StepId,
} from "../shared/rpc";
import { AskpassBroker, type AskpassRequest } from "./askpass";
import {
  authorizedKeyLine,
  keyComment,
  keyTag,
  parseOpenSshVersion,
  supportsPermitListen,
  supportsRestrict,
  type OpenSshVersion,
} from "./authorized-keys";
import {
  deploymentSourceKey,
  pairingLink,
  relayConnection,
  sshConnection,
  sshLink,
} from "./connection";
import { encodeQr } from "./qr";
import { type NodeRelease, type RemotePlatform } from "./node-release";
import { planIdentity, type IdentityPlan } from "./deployment-identity";
import { DEPLOYMENT_METADATA, deploymentKey, planRegistration } from "./host-registration";
import {
  newDeploymentId,
  readUnit,
  renderLauncher,
  renderUnit,
  type DeploymentRecord,
  type UnitFacts,
} from "./remote-files";
import {
  AWAIT_DAEMON,
  CHECK_RELAY,
  CONFIGURE,
  INSPECT,
  INSTALL_NODE,
  INSTALL_PASEO,
  PROBE,
  PRUNE_NODE,
  RESOLVE_PASEO,
  PREPARE_SYSTEMD,
  SET_AUTHORIZED_KEYS,
  SET_CRONTAB,
  START_DETACHED,
  START_SYSTEMD,
  STOP_DAEMON,
  TERMINAL_SOCKETS,
} from "./remote-scripts";
import {
  describeInstall,
  describeNodeChange,
  describeNodeInstall,
  describeVersionChange,
  planNodeVersion,
  planPaseoVersion,
  type NodeVersionPlan,
  type PaseoVersionPlan,
  type VersionRelation,
} from "./version-plan";
import {
  cronTag,
  describePlan,
  planService,
  readServiceFacts,
  renderCronLines,
  type ServiceFacts,
  type ServicePlan,
} from "./service-plan";
import {
  confirmsWorktreesRoot,
  describeWorktreesChange,
  planWorktreesRoot,
  type WorktreesRootPlan,
} from "./worktrees-root";
import {
  checkRestrictedKey,
  probeKeyLogin,
  RemoteSession,
  resolveSshDestination,
  SshError,
  StepFailedError,
  type ResolvedSshDestination,
  type SshOptions,
  type SshTarget,
} from "./ssh";
import {
  defaultKeyDirectory,
  generateSshKey,
  keyFilePath,
  removeKeyFile,
  writeKeyFile,
  type SshKeyPair,
} from "./ssh-key";

// Host types come through the plugin SDK: @getpaseo/client is not a module plugins can import.
export type HostsApi = Pick<
  PluginHandlerContext["paseo"]["hosts"],
  "list" | "add" | "update" | "remove"
>;
type HostSummary = Awaited<ReturnType<HostsApi["list"]>>["hosts"][number];

export interface DeployDependencies {
  hosts: HostsApi;
  resolveNode(platform: RemotePlatform): Promise<NodeRelease>;
  /** Extra ssh `-o` options; tests use them for a private known_hosts. */
  sshOptions?: SshOptions;
  /** Checks this daemon reaches a relay: null when it does, else why not. */
  checkEndpoint?: (endpoint: string, useTls: boolean) => Promise<string | null>;
  /** How long to wait for the saved host to come online before reporting its status. */
  hostOnlineTimeoutMs?: number;
  /** Whether this daemon saves SSH hosts with a key file; absent means it does not. */
  supportsKeyFiles?: () => boolean;
  /** Where dedicated keys are written on this daemon's machine. */
  keyDirectory?: string;
}

const STEP_TITLES: Record<StepId, string> = {
  connect: "Connect over SSH",
  keyLogin: "Check SSH key login",
  inspect: "Inspect the machine",
  node: "Install Node.js",
  paseo: "Install Paseo",
  configure: "Configure the daemon",
  service: "Start the daemon",
  key: "Install the dedicated key",
  host: "Add the host",
};

const LOG_LIMIT = 400;
const MINUTE = 60_000;

class CancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "CancelledError";
  }
}

class DeployFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeployFailedError";
  }
}

interface Inspection {
  platform: RemotePlatform;
  user: string;
  hostname: string;
  homeDirectory: string;
  installDir: string;
  paseoHome: string;
  systemd: boolean;
  facts: ServiceFacts;
  currentNode: string | null;
  currentNodeVersion: string | null;
  currentPaseoVersion: string | null;
  managedInstall: boolean;
  managedHome: boolean;
  homeConfigured: boolean;
  /** The home's config.json; null when there is none or it could not be parsed. */
  homeConfig: HomeConfig | null;
  homeAgents: number;
  /** The home's paseo.pid, left by the last daemon that ran there. */
  lock: DaemonLock | null;
  previous: Partial<DeploymentRecord> | null;
  /** Whether the lock's process is alive, which PROBE reports once the lock is parsed. */
  daemonRunning: boolean;
  /** /etc/machine-id, what ConditionHost= compares; null when missing or malformed. */
  machineId: string | null;
  /** The machine ID is mounted over /etc/machine-id at boot, so it changes at every boot. */
  machineIdTransient: boolean;
  /** This plugin's units in the user's unit directory, from any deploy and any machine. */
  units: UnitFacts[];
  /** $PASEO_HOME/server-id: the daemon's identity, kept across restarts; null for a new home. */
  homeServerId: string | null;
  /** The host's public key, `<type> <base64>`, for SSH pairing links; null when unreadable. */
  hostKey: string | null;
  /** The remote OpenSSH release, which decides the authorized_keys options; null when unknown. */
  sshVersion: OpenSshVersion | null;
  /** The address the remote sees this daemon's machine connect from. */
  sshClient: string | null;
}

interface HomeConfig {
  listen: string | null;
  password: boolean;
  /** worktrees.root as written; "" when unset. */
  worktreesRoot: string;
}

interface DaemonLock {
  pid: number | null;
  hostname: string | null;
  startedAt: string | null;
  desktopManaged: boolean;
}

// Only the fields the plugin reads, each optional: any other content in these files is ignored.
const homeConfigSchema = z.object({
  daemon: z
    .object({
      listen: z.string().optional(),
      auth: z.object({ password: z.string().optional() }).optional(),
    })
    .optional(),
  worktrees: z.object({ root: z.string().optional() }).optional(),
});

const lockSchema = z.object({
  pid: z.number().int().positive().optional(),
  hostname: z.string().optional(),
  startedAt: z.string().optional(),
  desktopManaged: z.boolean().optional(),
});

function parseJson<T>(raw: string | undefined, schema: z.ZodType<T>): T | null {
  if (!raw) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function nonEmpty(value: string | undefined): string | null {
  return value && value.trim() ? value.trim() : null;
}

export function readInspection(values: Map<string, string>): Inspection {
  const os = values.get("os");
  const arch = values.get("arch");
  if ((os !== "linux" && os !== "darwin") || (arch !== "x64" && arch !== "arm64")) {
    throw new DeployFailedError("The remote machine reported an unexpected platform.");
  }
  const libc = values.get("libc");
  const installDir = nonEmpty(values.get("installDir"));
  const paseoHome = nonEmpty(values.get("paseoHome"));
  if (!installDir || !paseoHome) throw new DeployFailedError("Could not resolve the remote paths.");
  let previous: Partial<DeploymentRecord> | null = null;
  try {
    const raw = nonEmpty(values.get("deployment"));
    previous = raw ? (JSON.parse(raw) as Partial<DeploymentRecord>) : null;
  } catch {
    previous = null;
  }
  const config = parseJson(values.get("config"), homeConfigSchema);
  const lock = parseJson(values.get("lock"), lockSchema);
  return {
    platform: {
      os,
      arch,
      libc: libc === "glibc" || libc === "musl" ? libc : null,
      glibcVersion: nonEmpty(values.get("glibc")),
      macosVersion: nonEmpty(values.get("macosVersion")),
    },
    user: values.get("user") ?? "",
    hostname: values.get("hostname") ?? "",
    homeDirectory: values.get("home") ?? paseoHome.replace(/\/\.paseo$/u, ""),
    installDir,
    paseoHome,
    systemd: values.get("systemd") === "yes",
    facts: readServiceFacts(values),
    currentNode: nonEmpty(values.get("currentNode")),
    currentNodeVersion: nonEmpty(values.get("currentNodeVersion")),
    currentPaseoVersion: nonEmpty(values.get("currentPaseoVersion")),
    managedInstall: values.get("managedInstall") === "yes",
    managedHome: values.get("managedHome") === "yes",
    homeConfigured: values.get("homeConfigured") === "yes",
    homeConfig: config && {
      listen: nonEmpty(config.daemon?.listen),
      password: !!config.daemon?.auth?.password,
      worktreesRoot: config.worktrees?.root?.trim() ?? "",
    },
    homeAgents: Number(values.get("homeAgents") ?? 0) || 0,
    lock: lock && {
      pid: lock.pid ?? null,
      hostname: nonEmpty(lock.hostname),
      startedAt: nonEmpty(lock.startedAt),
      desktopManaged: lock.desktopManaged === true,
    },
    previous,
    daemonRunning: false,
    machineId: /^[0-9a-f]{32}$/u.test(values.get("machineId") ?? "")
      ? values.get("machineId")!
      : null,
    machineIdTransient: values.get("machineIdTransient") === "yes",
    homeServerId: /^srv_[A-Za-z0-9_-]+$/u.test(values.get("serverId") ?? "")
      ? values.get("serverId")!
      : null,
    hostKey: HOST_KEY.test(values.get("hostKey") ?? "") ? values.get("hostKey")! : null,
    sshVersion: parseOpenSshVersion(values.get("sshVersion")),
    sshClient: nonEmpty(values.get("sshClient")),
    units: (values.get("units") ?? "")
      .split("\u001e")
      .filter((entry) => entry.includes("\u001f"))
      .map((entry) => {
        const [name = "", ...lines] = entry.split("\u001f");
        return readUnit(name, lines.join("\n"));
      }),
  };
}

/** The host key types Paseo's app verifies, as an OpenSSH .pub line starts. */
const HOST_KEY = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/u;

/** What an SSH pairing link needs, kept in memory like the relay link. */
interface SshPairing {
  resolved: ResolvedSshDestination;
  hostKey: string;
  daemonPort: number;
  password: string;
  /** The dedicated key, which the link carries for the device to log in with. */
  loginKey: SshKeyPair | null;
  /** The dedicated key's `from=` patterns. */
  keyFrom: string | null;
}

/** The dedicated key, once installed and checked. */
interface InstalledKey {
  file: string;
  key: SshKeyPair;
  /** The key's `from=` patterns, which apply to a device using it too. */
  from: string | null;
}

function errorCode(error: unknown): string | null {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

/** The HTTP(S) URL a relay `host:port` answers on; WebSockets start as a request to it. */
export function relayUrl(endpoint: string, useTls: boolean): string {
  return `${useTls ? "https" : "http"}://${endpoint}/`;
}

/**
 * Opens a TCP connection to a relay `host:port`, with a TLS handshake when it uses TLS: what the
 * daemon's WebSocket needs before anything else. Not fetch(), which refuses some ports outright.
 * Null when it connects, else the error code or message.
 */
export function checkEndpoint(endpoint: string, useTls: boolean): Promise<string | null> {
  const separator = endpoint.lastIndexOf(":");
  const host = endpoint.slice(0, separator).replace(/^\[(.*)\]$/u, "$1");
  const port = Number(endpoint.slice(separator + 1));
  return new Promise((resolve) => {
    const socket = useTls
      ? tlsConnect({ host, port, servername: isIP(host) ? undefined : host })
      : netConnect({ host, port });
    const finish = (result: string | null) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(10_000, () => finish("timed out"));
    socket.once(useTls ? "secureConnect" : "connect", () => finish(null));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code ?? error.message));
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One deployment: an SSH session, the remote steps, and the host registration on this daemon. */
export class DeployJob {
  readonly id = randomUUID();
  private readonly abort = new AbortController();
  private readonly startedAt = new Date().toISOString();
  private finishedAt: string | null = null;
  private status: JobStatus = "running";
  private readonly steps: Step[];
  private prompt: Prompt | null = null;
  private promptAnswer: ((value: string | null) => void) | null = null;
  private readonly warnings: string[] = [];
  private error: string | null = null;
  private result: JobResult | null = null;
  /**
   * The relay connection with the daemon password, as a pairing link. Kept only in memory, for as
   * long as the job is, and left out of snapshots: it is sent only when someone asks for it.
   */
  private pairingLink: string | null = null;
  /** What the SSH pairing link is built from, with the daemon password and the dedicated key. */
  private sshPairing: SshPairing | null = null;
  /** Registrations made outside this plugin that the user agreed to replace. */
  private readonly replaceApproved = new Set<string>();
  private readonly log: string[] = [];
  private connectVia: ConnectVia;

  /** A relay deploy, or an SSH deploy that also turns the relay on for directly paired devices. */
  private get relayEnabled(): boolean {
    return this.connectVia === "relay" || this.request.enableRelay === true;
  }

  /** SSH deploys that make a key for this host alone. */
  private get usesDedicatedKey(): boolean {
    return this.connectVia === "ssh" && this.request.dedicatedKey === true;
  }

  constructor(
    private readonly request: DeployRequest,
    private readonly deps: DeployDependencies,
  ) {
    this.connectVia = request.connectVia;
    this.steps = (Object.keys(STEP_TITLES) as StepId[]).map((id) => ({
      id,
      title: STEP_TITLES[id],
      status: "pending",
      detail: null,
    }));
  }

  get finished(): boolean {
    return this.finishedAt !== null;
  }

  summary(): JobSummary {
    return {
      id: this.id,
      destination: this.request.destination,
      connectVia: this.connectVia,
      status: this.status,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  /** The pairing links this deploy can show; the first is shown unless another is asked for. */
  private pairingKinds(): PairingKind[] {
    return [
      ...(this.pairingLink ? (["relay"] as const) : []),
      ...(this.sshPairing ? (["ssh"] as const) : []),
    ];
  }

  /**
   * Builds a pairing link when asked. An SSH link goes to the address this daemon resolved for
   * the destination, or `address` when the device reaches the machine another way.
   */
  pairing(kind?: PairingKind, address?: string | null): Pairing | null {
    const chosen = kind ?? this.pairingKinds()[0];
    if (chosen === "relay" && this.pairingLink) {
      return {
        kind: "relay",
        link: this.pairingLink,
        qr: qrRows(this.pairingLink),
        address: null,
        addressNote: null,
        keyNote: null,
        includesKey: false,
      };
    }
    if (chosen !== "ssh" || !this.sshPairing) return null;
    const pairing = this.sshPairing;
    const override = address?.trim() ? parseDeviceAddress(address) : null;
    if (typeof override === "string") throw new Error(override);
    const target = override ?? {
      user: pairing.resolved.user,
      host: pairing.resolved.hostname,
      port: pairing.resolved.port,
    };
    const link = sshLink({
      user: target.user,
      host: target.host,
      port: target.port,
      daemonPort: pairing.daemonPort,
      hostKey: pairing.hostKey,
      password: pairing.password,
      loginKeySeed: pairing.loginKey?.seed ?? null,
    });
    return {
      kind: "ssh",
      link,
      qr: qrRows(link),
      address: formatDeviceAddress(target),
      addressNote:
        override || !pairing.resolved.proxy
          ? null
          : `This daemon reaches ${pairing.resolved.hostname} through ${pairing.resolved.proxy}, which a device cannot use. Enter an address the device reaches directly.`,
      keyNote: pairing.keyFrom
        ? `The key only works from ${pairing.keyFrom}, so the device has to connect from there too.`
        : null,
      includesKey: pairing.loginKey !== null,
    };
  }

  snapshot(): Job {
    return {
      ...this.summary(),
      steps: this.steps.map((step) => ({ ...step })),
      prompt: this.prompt,
      warnings: [...this.warnings],
      error: this.error,
      result: this.result,
      log: [...this.log],
    };
  }

  answer(promptId: string, value: string | null): boolean {
    if (!this.prompt || this.prompt.id !== promptId || !this.promptAnswer) return false;
    const resolve = this.promptAnswer;
    this.prompt = null;
    this.promptAnswer = null;
    if (this.status === "waiting") this.status = "running";
    resolve(value);
    return true;
  }

  cancel(): boolean {
    if (this.finished) return false;
    this.abort.abort();
    this.promptAnswer?.(null);
    return true;
  }

  async run(): Promise<void> {
    let broker: AskpassBroker | null = null;
    let session: RemoteSession | null = null;
    let current: StepId = "connect";
    const begin = (id: StepId) => {
      this.throwIfCancelled();
      current = id;
      this.setStep(id, "running", null);
    };
    try {
      const target: SshTarget = {
        destination: this.request.destination,
        port: this.request.sshPort,
      };
      const options = this.deps.sshOptions ?? [];

      begin("connect");
      if (this.usesDedicatedKey && !this.deps.supportsKeyFiles?.()) {
        throw new DeployFailedError(
          "Paseo on this daemon cannot save a host with its own key. Update Paseo here, or deploy without a dedicated key.",
        );
      }
      broker = await AskpassBroker.create((request) => this.askSsh(request));
      session = await RemoteSession.open({
        target,
        options,
        env: broker.env(),
        onOutput: (line) => this.appendLog(line),
        signal: this.abort.signal,
      });
      this.setStep("connect", "done", `Connected to ${this.request.destination}.`);
      // What a device's SSH link points at, as this daemon's ssh would resolve it.
      const resolved = await resolveSshDestination(target, options);

      begin("keyLogin");
      await this.checkKeyLogin(target, options);

      begin("inspect");
      const inspected = readInspection(
        (
          await session.run(
            INSPECT,
            {
              REQ_INSTALL_DIR: this.request.installDir ?? "",
              REQ_PASEO_HOME: this.request.paseoHome ?? "",
            },
            MINUTE,
          )
        ).values,
      );
      const worktrees = planWorktreesRoot({
        requested: this.request.worktreesRoot ?? null,
        // A config.json that could not be parsed leaves the earlier setting unknown.
        previous: inspected.homeConfig
          ? inspected.homeConfig.worktreesRoot
          : inspected.homeConfigured
            ? null
            : "",
        homeDirectory: inspected.homeDirectory,
        paseoHome: inspected.paseoHome,
      });
      const unitHomes = inspected.units.map((candidate) => candidate.home ?? "");
      const probe = await session.run(
        PROBE,
        {
          PID: inspected.lock?.pid ? String(inspected.lock.pid) : "",
          WORKTREES_ROOT: worktrees.moves && worktrees.from ? worktrees.from : "",
          PASEO_HOME: inspected.paseoHome,
          UNIT_HOMES: unitHomes.join("\n"),
        },
        MINUTE,
      );
      // Real paths, so a unit written for another spelling of this home still counts as its own.
      const realHome = nonEmpty(probe.values.get("realPaseoHome")) ?? inspected.paseoHome;
      const identity = planIdentity({
        previous: inspected.previous,
        machineId: inspected.machineId,
        machineIdTransient: inspected.machineIdTransient,
        units: inspected.units.map((candidate, index) => ({
          ...candidate,
          sameHome:
            candidate.home !== null &&
            (nonEmpty(probe.values.get(`realHome${index}`)) ?? candidate.home) === realHome,
        })),
        newId: newDeploymentId,
      });
      const inspection: Inspection = {
        ...inspected,
        daemonRunning: probe.values.get("daemonRunning") === "yes",
      };
      if (inspection.sshClient) {
        this.appendLog(
          `${inspection.hostname} sees this daemon's machine connect from ${inspection.sshClient}.`,
        );
      }
      if (this.usesDedicatedKey && !supportsRestrict(inspection.sshVersion)) {
        throw new DeployFailedError(
          `${inspection.hostname} runs OpenSSH ${inspection.sshVersion?.major}.${inspection.sshVersion?.minor}, which cannot limit a key to forwarding; that needs 7.2 or later. Deploy without a dedicated key.`,
        );
      }
      const stranded = probe.values.has("worktreesInRoot")
        ? Number(probe.values.get("worktreesInRoot")) || 0
        : null;
      // Both versions are settled before anything is asked or installed.
      const nodeRelease = await this.deps.resolveNode(inspection.platform);
      const nodePlan = planNodeVersion({
        installed:
          inspection.managedInstall && inspection.currentNode
            ? inspection.currentNodeVersion
            : null,
        target: nodeRelease.version,
      });
      const versionPlan = await this.planVersion(session, inspection);
      // Before anything is downloaded: a registration this plugin did not make is replaced only if
      // the user agrees.
      await this.checkRegistrations(inspection, identity.id);
      await this.checkExistingDaemon(
        inspection,
        versionPlan,
        nodePlan,
        worktrees,
        stranded,
        describeDownloads(inspection, nodeRelease, nodePlan, versionPlan),
      );
      if (identity.movedFrom) await this.confirmMove(inspection, identity.movedFrom);
      if (this.request.service === "systemd" && !inspection.systemd) {
        throw new DeployFailedError(
          "This machine does not run systemd. Choose Automatic or Background process.",
        );
      }
      let plan = planService(inspection.facts, this.request.service);
      const unit = identity.unit;
      this.setStep(
        "inspect",
        "done",
        `${describeInspection(inspection)} The daemon will run as: ${describePlan(plan, unit)}.`,
      );
      if (plan.caveats.length > 0) await this.confirmPlan(plan, "Install anyway");
      const relay = this.relayEnabled ? (this.request.relay ?? null) : null;
      if (relay) await this.checkRelay(session, relay);

      begin("node");
      const { nodeDir, nodeVersion } = await this.installNode(
        session,
        inspection,
        nodeRelease,
        nodePlan,
      );

      begin("paseo");
      const paseo = await session.run(
        INSTALL_PASEO,
        {
          INSTALL_DIR: inspection.installDir,
          NODE_DIR: nodeDir,
          TARGET: versionPlan.target,
          LAUNCHER: renderLauncher(inspection.installDir),
        },
        15 * MINUTE,
      );
      const paseoVersion = paseo.values.get("paseoVersion") ?? null;
      const reinstalled =
        !paseo.values.get("reused") &&
        (versionPlan.change === "same" || versionPlan.change === "keep-newer");
      this.setStep(
        "paseo",
        "done",
        reinstalled
          ? `Reinstalled Paseo ${paseoVersion} for Node.js ${nodeVersion}.`
          : describeInstall(versionPlan, paseoVersion),
      );

      begin("configure");
      if (inspection.daemonRunning || inspection.managedHome || identity.retire.length > 0) {
        const stopped = await session.run(
          STOP_DAEMON,
          {
            INSTALL_DIR: inspection.installDir,
            PASEO_HOME: inspection.paseoHome,
            UNIT: unit,
            CRON_TAG: cronTag(unit),
            RETIRE: identity.retire.join(" "),
          },
          2 * MINUTE,
        );
        const retired = nonEmpty(stopped.values.get("retired"));
        if (retired) this.appendLog(`Replaced the earlier units of this home: ${retired}.`);
      }
      const deployment: DeploymentRecord = {
        id: identity.id,
        installDir: inspection.installDir,
        unit,
        connectVia: this.connectVia,
        deployedAt: new Date().toISOString(),
        machineId: identity.pinnedMachine,
        hostname: inspection.hostname,
      };
      const configured = await session.run(
        CONFIGURE,
        {
          INSTALL_DIR: inspection.installDir,
          PASEO_HOME: inspection.paseoHome,
          RELAY_ENABLED: this.relayEnabled ? "true" : "false",
          RELAY_ENDPOINT: relay?.endpoint ?? "",
          RELAY_USE_TLS: relay?.useTls ? "true" : "false",
          RELAY_PUBLIC_ENDPOINT: relay?.publicEndpoint ?? "",
          RELAY_PUBLIC_USE_TLS: relay?.publicUseTls ? "true" : "false",
          REQ_PORT: this.request.daemonPort ? String(this.request.daemonPort) : "",
          WORKTREES_ROOT_ACTION: worktrees.action ?? "",
          WORKTREES_ROOT: worktrees.setting,
          DEPLOYMENT: JSON.stringify(deployment),
        },
        2 * MINUTE,
      );
      // Generated and hashed on the remote; it reaches this process only as a step result,
      // which never enters the job log or snapshot.
      const password = configured.values.get("password") ?? "";
      if (!/^[A-Za-z0-9_-]{32}$/u.test(password)) {
        throw new DeployFailedError("The remote machine did not report a daemon password.");
      }
      const sockets = await session.run(
        TERMINAL_SOCKETS,
        { INSTALL_DIR: inspection.installDir, PASEO_HOME: inspection.paseoHome },
        MINUTE,
      );
      const socketSupport = sockets.values.get("terminalSockets") ?? "unknown";
      const socketWorkaround = sockets.values.get("terminalSocketWorkaround");
      if (socketSupport === "unknown") {
        this.appendLog(
          `Could not tell whether ${inspection.paseoHome} can hold Unix sockets: ${sockets.values.get("terminalSocketError") ?? "no answer"}.`,
        );
      } else if (socketWorkaround === "applied") {
        this.appendLog(
          `${inspection.paseoHome} cannot hold Unix sockets (${socketSupport}), so terminal-worker/sock is an empty file and Paseo puts its terminal socket in $TMPDIR (getpaseo/paseo#9213).`,
        );
      } else if (socketWorkaround === "removed") {
        this.appendLog(
          `${inspection.paseoHome} holds Unix sockets now, so the terminal socket goes back to terminal-worker/sock.`,
        );
      }
      const daemonPort = Number(configured.values.get("port"));
      if (!Number.isInteger(daemonPort) || daemonPort < 1) {
        throw new DeployFailedError("The remote machine did not report a daemon port.");
      }
      this.setStep(
        "configure",
        "done",
        `Listens on 127.0.0.1:${daemonPort} with a new random password${
          !this.relayEnabled
            ? ""
            : relay
              ? `, relay ${relay.endpoint}${relay.publicEndpoint ? ` (clients use ${relay.publicEndpoint})` : ""}`
              : ", Paseo's relay"
        }. Worktrees go in ${worktrees.root}.${
          socketWorkaround === "applied"
            ? ` Terminal sockets go in $TMPDIR, as this filesystem refuses Unix sockets (${socketSupport}).`
            : ""
        }`,
      );

      begin("service");
      const started = await this.startDaemon(session, inspection, plan, identity);
      plan = started.plan;
      if (plan.runAs === "cron") {
        this.setStep("service", "running", "Waiting for cron to start the daemon, up to a minute.");
      }
      const ready = await session.run(
        AWAIT_DAEMON,
        {
          INSTALL_DIR: inspection.installDir,
          PASEO_HOME: inspection.paseoHome,
          RELAY: this.relayEnabled ? "true" : "false",
        },
        5 * MINUTE,
      );
      const serverId = nonEmpty(ready.values.get("serverId"));
      const sessionBound = this.checkSessionBound(plan, inspection, ready.values.get("cgroup"));
      this.setStep(
        "service",
        plan.caveats.length > 0 || started.linger === "failed" || sessionBound ? "warning" : "done",
        `${describePlan(plan, unit)}. Paseo ${ready.values.get("daemonVersion") ?? paseoVersion} running${serverId ? ` as ${serverId}` : ""}.`,
      );

      begin("key");
      const installed = await this.installKey({
        session,
        target,
        options,
        inspection,
        deploymentId: identity.id,
        daemonPort,
      });

      begin("host");
      const label = this.request.label ?? defaultLabel(this.request.destination);
      // With the relay on, its connection is also what a paired device uses.
      const relayTarget = this.relayEnabled
        ? relayConnection(requireValue(ready.values, "connectionUri"), password)
        : null;
      const connection =
        this.connectVia === "ssh"
          ? sshConnection({
              destination: this.request.destination,
              sshPort: this.request.sshPort,
              daemonPort,
              password,
              identityFile: installed?.file ?? null,
            })
          : relayTarget!;
      const saved = await this.saveHost({
        connection,
        label,
        inspection,
        serverId,
        plan,
        unit,
        deploymentId: identity.id,
      });
      if (relayTarget) {
        this.pairingLink = pairingLink(relayTarget, nonEmpty(ready.values.get("pairingUrl")));
      }
      if (this.connectVia === "ssh" && resolved && inspection.hostKey) {
        this.sshPairing = {
          resolved,
          hostKey: inspection.hostKey,
          daemonPort,
          password,
          loginKey: installed?.key ?? null,
          keyFrom: installed?.from ?? null,
        };
      } else if (this.connectVia === "ssh") {
        this.appendLog(
          `No SSH pairing link: ${resolved ? `could not read a host key of ${inspection.hostname} in /etc/ssh` : `ssh -G could not resolve ${this.request.destination}`}.`,
        );
      }
      const status = await this.waitForHost(saved.registrationId);
      // Housekeeping comes last, once the host is saved with the new password: however it ends,
      // the deployment works.
      await this.pruneNode(session, inspection, nodeDir);
      session.close();
      session = null;
      this.result = {
        connectVia: this.connectVia,
        label,
        serverId,
        paseoHome: inspection.paseoHome,
        installDir: inspection.installDir,
        worktreesRoot: worktrees.root,
        paseoVersion: ready.values.get("daemonVersion") ?? paseoVersion,
        nodeVersion,
        service: plan.runAs,
        unit: plan.runAs === "systemd" ? unit : null,
        cron: plan.cron,
        linger: started.linger,
        survivesLogout: plan.survivesLogout,
        startsAtBoot: plan.startsAtBoot,
        hostStatus: status.status,
        pairings: this.pairingKinds(),
        dedicatedKey: installed && { file: installed.file, fingerprint: installed.key.fingerprint },
      };
      this.finish("succeeded");
    } catch (error) {
      if (error instanceof CancelledError || this.abort.signal.aborted) {
        this.setStep(current, "skipped", "Cancelled.");
        this.finish("cancelled");
      } else {
        const message = messageOf(error);
        this.setStep(current, "failed", message);
        this.error = message;
        if (error instanceof SshError && error.detail) this.appendLog(error.detail);
        this.finish("failed");
      }
    } finally {
      session?.close();
      await broker?.close();
      this.prompt = null;
      this.promptAnswer = null;
    }
  }

  private async checkKeyLogin(target: SshTarget, options: SshOptions): Promise<void> {
    if (this.connectVia === "relay") {
      this.setStep("keyLogin", "skipped", "Not needed: the host is added through the relay.");
      return;
    }
    if (this.usesDedicatedKey) {
      this.setStep("keyLogin", "skipped", "Not needed: the host logs in with its dedicated key.");
      return;
    }
    const probe = await probeKeyLogin(target, options);
    if (probe.ok) {
      this.setStep("keyLogin", "done", "Key login works, so Paseo can keep its SSH link open.");
      return;
    }
    if (probe.detail) this.appendLog(`ssh (BatchMode): ${probe.detail}`);
    this.setStep("keyLogin", "warning", "Key login failed.");
    const choice = await this.ask({
      kind: "choice",
      title: "SSH key login is not set up",
      message:
        `Paseo keeps its link to a saved SSH host with \`ssh -o BatchMode=yes\`, which cannot ask ` +
        `for a password. Logging in to ${this.request.destination} without one failed, so an SSH ` +
        `host would stay offline.\n\nInstall the daemon and add the host through the relay ` +
        `instead, or cancel and set up an SSH key first.`,
      choices: [
        { value: "relay", label: "Use relay", tone: "primary" },
        { value: "cancel", label: "Cancel deploy", tone: "default" },
      ],
    });
    if (choice !== "relay") throw new CancelledError();
    this.connectVia = "relay";
    this.warnings.push(
      `Key login to ${this.request.destination} failed, so the host is added through the relay.`,
    );
    this.setStep(
      "keyLogin",
      "warning",
      "Key login failed; the host will be added through the relay.",
    );
  }

  /**
   * With a dedicated key: writes it on this machine, adds its line to authorized_keys, and checks
   * the key does what its line says. The SSH pairing link carries the same key. Without a
   * dedicated key, removes the line and the file an earlier deploy with one left. Null when the
   * host logs in with the user's own SSH login.
   */
  private async installKey(input: {
    session: RemoteSession;
    target: SshTarget;
    options: SshOptions;
    inspection: Inspection;
    deploymentId: string;
    daemonPort: number;
  }): Promise<InstalledKey | null> {
    const { session, inspection } = input;
    const tag = keyTag(input.deploymentId);
    const file = keyFilePath(this.deps.keyDirectory ?? defaultKeyDirectory(), input.deploymentId);
    if (!this.usesDedicatedKey) {
      // Housekeeping for deploys that never used the option: it never fails the deploy.
      try {
        const removed = await session.run(
          SET_AUTHORIZED_KEYS,
          { KEY_TAG: tag, KEY_LINES: "" },
          MINUTE,
        );
        const from = nonEmpty(removed.values.get("authorizedKeys"));
        if (from) this.appendLog(`Removed an earlier deploy's dedicated key from ${from}.`);
      } catch (error) {
        if (!(error instanceof StepFailedError)) throw error;
        this.appendLog(
          `Could not check authorized_keys for an earlier dedicated key: ${error.message}`,
        );
      }
      removeKeyFile(file);
      this.setStep(
        "key",
        "skipped",
        this.connectVia === "relay"
          ? "Not used: the host is added through the relay."
          : "Not used: the host logs in with your SSH login.",
      );
      return null;
    }
    const key = generateSshKey();
    const blockListen = supportsPermitListen(inspection.sshVersion);
    const from = this.request.keyFrom ?? null;
    const comment = keyComment(input.deploymentId, inspection.hostname);
    const line = authorizedKeyLine({
      publicLine: key.publicLine,
      daemonPort: input.daemonPort,
      blockListen,
      from,
      comment,
    });
    writeKeyFile(file, key, comment);
    let authorizedKeys = "~/.ssh/authorized_keys";
    let problem: string | null;
    try {
      const written = await session.run(
        SET_AUTHORIZED_KEYS,
        { KEY_TAG: tag, KEY_LINES: line },
        MINUTE,
      );
      authorizedKeys = written.values.get("authorizedKeys") ?? authorizedKeys;
      problem = await checkRestrictedKey({
        target: input.target,
        options: input.options,
        keyFile: file,
        daemonPort: input.daemonPort,
      });
    } catch (error) {
      if (!(error instanceof StepFailedError)) {
        removeKeyFile(file);
        throw error;
      }
      problem = error.message;
    }
    if (problem) {
      await session
        .run(SET_AUTHORIZED_KEYS, { KEY_TAG: tag, KEY_LINES: "" }, MINUTE)
        .catch((error: unknown) =>
          this.warnings.push(
            `Could not remove the dedicated key from ${authorizedKeys} again: ${messageOf(error)} Remove the line with ${tag} yourself.`,
          ),
        );
      removeKeyFile(file);
      await this.fallBackToOwnLogin(input.target, input.options, problem);
      return null;
    }
    if (!blockListen) {
      this.warnings.push(
        `${inspection.hostname} runs OpenSSH ${inspection.sshVersion?.major}.${inspection.sshVersion?.minor}, which cannot stop a key from listening on ports (permitlisten needs 7.8), so the dedicated key can also open ports on the machine's loopback address.`,
      );
    }
    this.setStep(
      "key",
      blockListen ? "done" : "warning",
      `Added a key for this host alone to ${authorizedKeys}: it only forwards to 127.0.0.1:${input.daemonPort}${
        from ? `, from ${from}` : ""
      }. ${key.fingerprint}, in ${file}.`,
    );
    return { file, key, from };
  }

  /** The dedicated key failed its check: the host can still use the user's own key login. */
  private async fallBackToOwnLogin(
    target: SshTarget,
    options: SshOptions,
    problem: string,
  ): Promise<void> {
    this.setStep("key", "warning", problem);
    const probe = await probeKeyLogin(target, options);
    if (!probe.ok) {
      throw new DeployFailedError(
        `${problem} The keys were removed again. The daemon runs, but no host was saved: without the dedicated key Paseo needs your SSH key login, which failed too. Deploy again through the relay, or once the key can work.`,
      );
    }
    const choice = await this.ask({
      kind: "choice",
      title: KEY_FAILED_TITLE,
      message: `${problem}\n\nThe keys were removed again. Save the host with your own SSH login instead, as without a dedicated key? Cancelling leaves the daemon running without a saved host.`,
      choices: [
        { value: "own", label: "Use my SSH login", tone: "primary" },
        { value: "cancel", label: "Cancel", tone: "default" },
      ],
    });
    if (choice !== "own") {
      throw new DeployFailedError(
        "The daemon runs, but no host was saved, because its dedicated key does not work.",
      );
    }
    this.warnings.push(
      `The dedicated key did not work, so the host logs in with your own SSH login: ${problem}`,
    );
    this.setStep("key", "warning", "The dedicated key did not work; the host uses your SSH login.");
  }

  /**
   * On a redeploy, resolves the requested version (or latest) against what this plugin installed
   * earlier, using the installed npm. A fresh install needs no comparison.
   */
  private async planVersion(
    session: RemoteSession,
    inspection: Inspection,
  ): Promise<PaseoVersionPlan> {
    const installed = inspection.managedInstall ? inspection.currentPaseoVersion : null;
    if (!installed || !inspection.currentNode) {
      return planPaseoVersion({
        installed: null,
        requested: this.request.paseoVersion,
        resolved: null,
        relation: null,
      });
    }
    const resolved = await session.run(
      RESOLVE_PASEO,
      {
        INSTALL_DIR: inspection.installDir,
        SPEC: this.request.paseoVersion ?? "latest",
        CURRENT: installed,
      },
      2 * MINUTE,
    );
    const relation = resolved.values.get("relation");
    const plan = planPaseoVersion({
      installed,
      requested: this.request.paseoVersion,
      resolved: nonEmpty(resolved.values.get("resolvedVersion")),
      relation:
        relation === "newer" ||
        relation === "older" ||
        relation === "same" ||
        relation === "unknown"
          ? (relation satisfies VersionRelation)
          : null,
    });
    this.appendLog(
      `Paseo ${installed} is installed; ${this.request.paseoVersion ?? "latest"} resolves to ${plan.to ?? "?"}.`,
    );
    return plan;
  }

  private async checkExistingDaemon(
    inspection: Inspection,
    versionPlan: PaseoVersionPlan,
    nodePlan: NodeVersionPlan,
    worktrees: WorktreesRootPlan,
    stranded: number | null,
    downloads: string | null,
  ): Promise<void> {
    const changes = [
      describeVersionChange(versionPlan),
      describeNodeChange(nodePlan),
      describeWorktreesChange(worktrees, stranded),
    ].filter((part): part is string => part !== null);
    // Every path below includes the worktree change in what it asks, so this is recorded once.
    const leftBehind =
      worktrees.moves && (stranded ?? 0) > 0
        ? `Worktrees in ${worktrees.from} were left there; Paseo no longer deletes them when their workspaces are archived.`
        : null;
    const downgrades = [
      versionPlan.change === "downgrade" ? "Paseo" : null,
      nodePlan.change === "downgrade" ? "Node.js" : null,
    ].filter((part): part is string => part !== null);
    const lockHostname = inspection.lock?.hostname;
    if (lockHostname && inspection.hostname && lockHostname !== inspection.hostname) {
      throw new DeployFailedError(
        `${inspection.paseoHome} belongs to a daemon on ${lockHostname}; the home ` +
          `directory is probably shared between machines. Choose a Paseo home on this machine's ` +
          `own disk, or one per machine.`,
      );
    }
    if (!inspection.daemonRunning) {
      if (inspection.homeConfigured && !inspection.managedHome) {
        await this.confirmTakeover(inspection);
      }
      if (downgrades.length > 0) {
        const choice = await this.ask({
          kind: "choice",
          title: `Downgrade ${downgrades.join(" and ")}?`,
          message: [...changes, downloads]
            .filter((part): part is string => part !== null)
            .join("\n\n"),
          choices: [
            { value: "downgrade", label: "Downgrade", tone: "danger" },
            { value: "cancel", label: "Cancel", tone: "default" },
          ],
        });
        if (choice !== "downgrade") throw new CancelledError();
      } else if (downloads) {
        // Nothing is downloaded or installed without this answer.
        const choice = await this.ask({
          kind: "choice",
          title: DOWNLOAD_TITLE,
          message: [...changes, downloads].join("\n\n"),
          choices: [
            { value: "install", label: "Download and install", tone: "primary" },
            { value: "cancel", label: "Cancel", tone: "default" },
          ],
        });
        if (choice !== "install") throw new CancelledError();
      } else if (confirmsWorktreesRoot(worktrees, stranded)) {
        const choice = await this.ask({
          kind: "choice",
          title: WORKTREES_TITLE,
          message: changes.join("\n\n"),
          choices: [
            { value: "change", label: "Change it", tone: "danger" },
            { value: "cancel", label: "Cancel", tone: "default" },
          ],
        });
        if (choice !== "change") throw new CancelledError();
      }
      if (leftBehind) this.warnings.push(leftBehind);
      return;
    }
    if (!inspection.managedHome) {
      throw new DeployFailedError(
        `A Paseo daemon that this plugin did not install is running in ${inspection.paseoHome}. ` +
          `Choose a different Paseo home, or stop that daemon first.`,
      );
    }
    const downgrade = downgrades.length > 0;
    const choice = await this.ask({
      kind: "choice",
      title: downgrade
        ? "Downgrade and restart the running daemon?"
        : "Restart the running daemon?",
      message: [
        `A daemon deployed by this plugin is already running in ${inspection.paseoHome}. ` +
          `Redeploying gives it a new password and restarts it, which stops its running agents.`,
        ...changes,
        ...(downloads ? [downloads] : []),
      ].join("\n\n"),
      choices: [
        {
          value: "restart",
          label: downgrade ? "Downgrade and restart" : "Redeploy and restart",
          tone: "danger",
        },
        { value: "cancel", label: "Cancel", tone: "default" },
      ],
    });
    if (choice !== "restart") throw new CancelledError();
    if (leftBehind) this.warnings.push(leftBehind);
  }

  /**
   * The remote daemon connects to `endpoint`; this daemon, and apps connecting directly, use the
   * public address. Asks before installing when either cannot reach it.
   */
  private async checkRelay(session: RemoteSession, relay: RelayRequest): Promise<void> {
    const remoteUrl = relayUrl(relay.endpoint, relay.useTls);
    const publicUrl = relay.publicEndpoint
      ? relayUrl(relay.publicEndpoint, relay.publicUseTls)
      : remoteUrl;
    const problems: string[] = [];
    const remote = await session.run(CHECK_RELAY, { RELAY_URL: remoteUrl }, MINUTE);
    if (remote.values.get("relayCheck") === "failed") {
      problems.push(
        `The remote machine could not reach ${remoteUrl}: ${remote.values.get("relayError") || "no answer"}.`,
      );
    }
    const origin = await (this.deps.checkEndpoint ?? checkEndpoint)(
      relay.publicEndpoint ?? relay.endpoint,
      relay.publicEndpoint ? relay.publicUseTls : relay.useTls,
    );
    if (origin) problems.push(`This daemon could not reach ${publicUrl}: ${origin}.`);
    if (problems.length === 0) {
      this.appendLog(
        `The relay answers from both machines (${remoteUrl}${publicUrl === remoteUrl ? "" : `, ${publicUrl}`}).`,
      );
      return;
    }
    const choice = await this.ask({
      kind: "choice",
      title: "The relay is not reachable",
      message: [
        ...problems,
        this.connectVia === "relay"
          ? "The host stays offline until both machines can reach the relay. Check the address, the port and the TLS setting."
          : "The host is added over SSH, but devices paired through the relay cannot connect until both machines can reach it. Check the address, the port and the TLS setting.",
      ].join("\n\n"),
      choices: [
        { value: "continue", label: "Install anyway", tone: "default" },
        { value: "cancel", label: "Cancel deploy", tone: "primary" },
      ],
    });
    if (choice !== "continue") throw new CancelledError();
    this.warnings.push(...problems);
  }

  /**
   * The home's record names another machine, so the home is shared with it: one daemon at a time
   * can use a home, and moving the deployment here stops the other machine from starting it.
   */
  private async confirmMove(
    inspection: Inspection,
    from: NonNullable<IdentityPlan["movedFrom"]>,
  ): Promise<void> {
    const there = from.hostname ?? `the machine with ID ${from.machineId}`;
    const choice = await this.ask({
      kind: "choice",
      title: "Move this deployment here?",
      message:
        `${inspection.paseoHome} was deployed on ${there}, and ${inspection.hostname} shares it. ` +
        `Only one daemon can use a Paseo home. Moving the deployment to ${inspection.hostname} ` +
        `stops ${there} from starting it.\n\nTo run a daemon on both machines, cancel and ` +
        `choose a different Paseo home for this one.`,
      choices: [
        { value: "move", label: "Move it here", tone: "danger" },
        { value: "cancel", label: "Cancel", tone: "default" },
      ],
    });
    if (choice !== "move") throw new CancelledError();
    this.warnings.push(`${inspection.paseoHome} was moved here from ${there}.`);
  }

  /**
   * A home some other setup uses: its own launcher (a desktop app, a unit, a script) would start a
   * daemon there with settings this deploy replaces, and clients using its old password stop working.
   */
  private async confirmTakeover(inspection: Inspection): Promise<void> {
    const config = inspection.homeConfig;
    const found = [
      !config ? "has a config.json that could not be read" : null,
      config?.listen ? `listens on ${config.listen}` : null,
      config ? (config.password ? "has a daemon password" : "has no daemon password") : null,
      inspection.homeAgents > 0
        ? `holds ${inspection.homeAgents} agent record${inspection.homeAgents === 1 ? "" : "s"}`
        : null,
      inspection.lock?.startedAt ? `last started ${inspection.lock.startedAt}` : null,
    ].filter((part): part is string => part !== null);
    const message = [
      `${inspection.paseoHome} already belongs to a Paseo setup this plugin did not create. It ${found.join(", ")}.`,
      inspection.lock?.desktopManaged
        ? "Its last daemon was started by the Paseo desktop app, which starts it again when the app opens."
        : null,
      "Continuing keeps its agents, projects and saved hosts, but replaces its listen address, " +
        "password and relay setting, and runs its daemon from this plugin's installation. Anything " +
        "else that starts a daemon in this home, or connects to it with its old password, stops working.",
      "To leave that setup alone, cancel and choose a different Paseo home.",
    ]
      .filter((part): part is string => part !== null)
      .join("\n\n");
    const choice = await this.ask({
      kind: "choice",
      title: "Take over an existing Paseo home?",
      message,
      choices: [
        { value: "continue", label: "Take it over", tone: "danger" },
        { value: "cancel", label: "Cancel deploy", tone: "default" },
      ],
    });
    if (choice !== "continue") throw new CancelledError();
    this.warnings.push(
      `${inspection.paseoHome} was set up outside this plugin; its listen address, password and relay setting were replaced.`,
    );
  }

  /**
   * Unpacks the planned Node.js next to any earlier one; INSTALL_PASEO then reinstalls Paseo into
   * it and switches `current`. Earlier folders stay until the host is saved (pruneNode).
   */
  private async installNode(
    session: RemoteSession,
    inspection: Inspection,
    release: NodeRelease,
    plan: NodeVersionPlan,
  ): Promise<{ nodeDir: string; nodeVersion: string | null }> {
    if (plan.change === "same" && inspection.currentNode) {
      this.setStep("node", "done", describeNodeInstall(plan, inspection.currentNode));
      return { nodeDir: inspection.currentNode, nodeVersion: inspection.currentNodeVersion };
    }
    this.throwIfCancelled();
    const installed = await session.run(
      INSTALL_NODE,
      {
        INSTALL_DIR: inspection.installDir,
        NODE_URL: release.url,
        NODE_SHA256: release.sha256,
        NODE_DIR: release.directory,
      },
      15 * MINUTE,
    );
    const nodeVersion = installed.values.get("nodeVersion") ?? release.version;
    this.setStep("node", "done", describeNodeInstall(plan, release.directory));
    return { nodeDir: release.directory, nodeVersion };
  }

  /**
   * Removes the Node.js folders the daemon no longer runs from. On AFS this can take minutes; a
   * folder that will not go, a timeout or a dropped connection only leaves a warning.
   */
  private async pruneNode(
    session: RemoteSession,
    inspection: Inspection,
    keep: string,
  ): Promise<void> {
    const later = "They only take up space, and the next deploy tries again.";
    try {
      const pruned = await session.run(
        PRUNE_NODE,
        { INSTALL_DIR: inspection.installDir, KEEP: keep },
        5 * MINUTE,
      );
      const failed = nonEmpty(pruned.values.get("pruneFailed"));
      if (failed) {
        this.warnings.push(
          `Could not remove the previous Node.js folders in ${inspection.installDir}: ${failed}. ${later}`,
        );
      }
    } catch (error) {
      if (this.abort.signal.aborted) return;
      this.warnings.push(
        `Removing the previous Node.js folders in ${inspection.installDir} did not finish: ${messageOf(error)} ${later}`,
      );
    }
  }

  /**
   * Starts the daemon as planned. A systemd plan whose linger attempt fails, or whose user manager
   * is unreachable, is planned again from what the machine just showed, and asks again when the
   * new plan has consequences.
   */
  private async startDaemon(
    session: RemoteSession,
    inspection: Inspection,
    initial: ServicePlan,
    identity: IdentityPlan,
  ): Promise<{ plan: ServicePlan; linger: string | null }> {
    const { unit } = identity;
    let plan = initial;
    let linger: string | null = null;
    if (plan.runAs === "systemd") {
      const prepared = await session.run(
        PREPARE_SYSTEMD,
        { ENABLE_LINGER: plan.enableLinger ? "yes" : "no" },
        MINUTE,
      );
      linger = prepared.values.get("linger") ?? null;
      const userManager = prepared.values.get("userManager") === "yes";
      const lingerError = nonEmpty(prepared.values.get("lingerError"));
      const systemdError = nonEmpty(prepared.values.get("systemdError"));
      if (linger === "failed") this.appendLog(`loginctl enable-linger: ${lingerError ?? "failed"}`);
      if (!userManager) this.appendLog(`systemctl --user: ${systemdError ?? "not reachable"}`);
      if (!userManager && this.request.service === "systemd") {
        throw new DeployFailedError(
          `The systemd user manager is not reachable${systemdError ? `: ${systemdError}` : "."}`,
        );
      }
      if (this.request.service === "systemd" && linger === "failed") {
        plan = {
          ...plan,
          survivesLogout: false,
          startsAtBoot: false,
          caveats: [
            `Linger could not be enabled${lingerError ? ` (${lingerError})` : ""}, so ${unit} stops when your last session on ${inspection.hostname} ends and starts again at your next login. Ask an administrator to run \`loginctl enable-linger ${inspection.user}\`.`,
          ],
        };
      } else if (!userManager || linger === "failed") {
        plan = planService(
          {
            ...inspection.facts,
            systemd: inspection.facts.systemd && userManager,
            linger: "no",
            lingerAllowed: "no",
          },
          this.request.service,
        );
        this.appendLog(`Planned again: ${describePlan(plan, unit)}.`);
        if (plan.caveats.length > 0) await this.confirmPlan(plan, "Continue");
      }
    }
    // The crontab goes first: with a keep-alive line, cron is what starts the daemon.
    await session.run(
      SET_CRONTAB,
      {
        CRON_TAG: cronTag(unit),
        CRON_LINES: renderCronLines({
          schedule: plan.cron,
          installDir: inspection.installDir,
          paseoHome: inspection.paseoHome,
          tag: cronTag(unit),
        }),
      },
      MINUTE,
    );
    if (plan.runAs === "systemd") {
      await session.run(
        START_SYSTEMD,
        {
          UNIT: unit,
          UNIT_CONTENT: renderUnit({
            installDir: inspection.installDir,
            paseoHome: inspection.paseoHome,
            machineId: identity.pinnedMachine,
          }),
        },
        3 * MINUTE,
      );
    } else {
      await session.run(
        START_DETACHED,
        {
          INSTALL_DIR: inspection.installDir,
          PASEO_HOME: inspection.paseoHome,
          UNIT: unit,
          START_NOW: plan.runAs === "background" ? "yes" : "no",
        },
        3 * MINUTE,
      );
    }
    this.warnings.push(...plan.caveats);
    if (plan.runAs === "systemd" && !identity.pinnedMachine) {
      this.warnings.push(
        `${unit} is not pinned to ${inspection.hostname}: ${
          inspection.machineIdTransient
            ? "its machine ID is created anew at every boot"
            : "it has no machine ID"
        }. If other machines share ${inspection.homeDirectory}, they start this daemon too.`,
      );
    }
    for (const other of identity.unpinned) {
      this.warnings.push(
        `${other} also runs ${inspection.paseoHome} and is not pinned to a machine, so every machine sharing your systemd user units starts it. Redeploy it from the machine it belongs to, or remove it.`,
      );
    }
    return { plan, linger };
  }

  /** Asks before installing (or continuing) when the daemon would not stay up on its own. */
  private async confirmPlan(plan: ServicePlan, proceed: string): Promise<void> {
    const choice = await this.ask({
      kind: "choice",
      title: plan.survivesLogout
        ? "The daemon will not start after a reboot"
        : "The daemon will stop when you log out",
      message: plan.caveats.join("\n\n"),
      choices: [
        { value: "continue", label: proceed, tone: "primary" },
        { value: "cancel", label: "Cancel deploy", tone: "default" },
      ],
    });
    if (choice !== "continue") throw new CancelledError();
  }

  /**
   * Some machines run cron jobs inside a login session. When logind kills sessions' processes at
   * logout, a daemon started there dies with the job's session.
   */
  private checkSessionBound(
    plan: ServicePlan,
    inspection: Inspection,
    cgroup: string | undefined,
  ): boolean {
    if (plan.runAs !== "cron" || inspection.facts.killOnLogout !== "yes") return false;
    if (!cgroup || !/\/session-[^/]+\.scope/u.test(cgroup)) return false;
    this.warnings.push(
      "Cron runs jobs inside a login session on this machine, so logind stops the daemon when each job ends and cron starts it again a minute later. Ask an administrator to run `loginctl enable-linger " +
        `${inspection.user}\` to keep it running.`,
    );
    return true;
  }

  /** The source key of registrations from before deployment IDs. */
  private legacyKey(inspection: Inspection): string {
    return deploymentSourceKey({
      destination: this.request.destination,
      sshPort: this.request.sshPort,
      paseoHome: inspection.paseoHome,
    });
  }

  private async checkRegistrations(inspection: Inspection, deploymentId: string): Promise<void> {
    if (!inspection.homeServerId) return;
    const directory = await this.deps.hosts.list();
    const plan = planRegistration({
      hosts: directory.hosts,
      deploymentId,
      legacyKey: this.legacyKey(inspection),
      serverId: inspection.homeServerId,
    });
    if (plan.conflicts.length > 0) await this.confirmReplace(inspection, plan.conflicts, "before");
  }

  /**
   * One registration per daemon: a registration this plugin did not make, for the same daemon, is
   * replaced only after asking. Asked before deploying when the home already has a server ID, and
   * again at saving for any the first check could not see.
   */
  private async confirmReplace(
    inspection: Inspection,
    conflicts: readonly HostSummary[],
    when: "before" | "after",
  ): Promise<void> {
    const names = conflicts
      .map((host) => `"${host.label ?? host.targetDescription}" (${host.targetDescription})`)
      .join(", ");
    const choice = await this.ask({
      kind: "choice",
      title: "This daemon is already saved",
      message: [
        `The daemon in ${inspection.paseoHome} on ${inspection.hostname} is already saved on this daemon as ${names}, which this plugin did not create. Only one registration can use a daemon.`,
        `This deploy gives the daemon a new password, so that registration stops working either way.`,
        when === "before"
          ? "Replacing removes it when the deploy saves this deployment's host. Cancelling leaves the machine and the registration as they are."
          : "Replacing removes it and saves this deployment's host. Otherwise the daemon keeps running, but no host is saved for it.",
      ].join("\n\n"),
      choices: [
        { value: "replace", label: "Replace it", tone: "danger" },
        { value: "cancel", label: "Cancel", tone: "default" },
      ],
    });
    if (choice !== "replace") {
      if (when === "before") throw new CancelledError();
      throw new DeployFailedError(
        `The daemon runs, but its host was not saved: ${names} already has it. Remove that registration and deploy again.`,
      );
    }
    for (const host of conflicts) this.replaceApproved.add(host.registrationId);
  }

  private async saveHost(input: {
    connection: string;
    label: string;
    inspection: Inspection;
    serverId: string | null;
    plan: ServicePlan;
    unit: string;
    deploymentId: string;
  }): Promise<HostSummary> {
    const metadata = {
      [DEPLOYMENT_METADATA]: input.deploymentId,
      "remote-deploy.destination": this.request.destination,
      "remote-deploy.paseoHome": input.inspection.paseoHome,
      "remote-deploy.installDir": input.inspection.installDir,
      "remote-deploy.service": input.plan.runAs === "systemd" ? input.unit : input.plan.runAs,
      ...(this.relayEnabled && this.request.relay
        ? {
            "remote-deploy.relay": this.request.relay.publicEndpoint ?? this.request.relay.endpoint,
          }
        : {}),
    };
    const directory = await this.deps.hosts.list();
    const plan = planRegistration({
      hosts: directory.hosts,
      deploymentId: input.deploymentId,
      legacyKey: this.legacyKey(input.inspection),
      serverId: input.serverId ?? input.inspection.homeServerId,
    });
    const unapproved = plan.conflicts.filter(
      (host) => !this.replaceApproved.has(host.registrationId),
    );
    if (unapproved.length > 0) await this.confirmReplace(input.inspection, unapproved, "after");
    // Removed first: the registration this deploy keeps cannot take a daemon another one owns.
    for (const host of [...plan.removeOwn, ...plan.conflicts]) {
      await this.deps.hosts.remove(host.registrationId);
      this.appendLog(
        `Removed the registration "${host.label ?? host.targetDescription}" (${host.targetDescription})${
          plan.removeOwn.includes(host) ? ", an earlier one of this deployment" : ""
        }.`,
      );
    }
    const existing = plan.update;
    try {
      if (existing) {
        const saved = await this.deps.hosts.update(existing.registrationId, {
          connection: input.connection,
          label: input.label,
          metadata,
          enabled: true,
          // This deploy just created the daemon, so a new identity in a recreated home is expected.
          replaceIdentity:
            existing.serverId !== null &&
            input.serverId !== null &&
            existing.serverId !== input.serverId,
        });
        this.appendLog(`Updated the saved host ${saved.label ?? input.label}.`);
        return saved;
      }
      const saved = await this.deps.hosts.add({
        connection: input.connection,
        label: input.label,
        metadata,
        sourceKey: deploymentKey(input.deploymentId),
      });
      this.appendLog(`Saved the host ${saved.label ?? input.label}.`);
      return saved;
    } catch (error) {
      if (errorCode(error) === "duplicate_host") {
        const other = (await this.deps.hosts.list()).hosts.find(
          (host) => host.serverId === input.serverId,
        );
        throw new DeployFailedError(
          `This daemon is already saved${other ? ` as "${other.label ?? other.targetDescription}"` : ""}. ` +
            `Remove that host, then deploy again.`,
        );
      }
      if (errorCode(error) === "self_host") {
        throw new DeployFailedError("That machine is this daemon's own host.");
      }
      throw error;
    }
  }

  private async waitForHost(registrationId: string): Promise<HostSummary> {
    const deadline = Date.now() + (this.deps.hostOnlineTimeoutMs ?? 60_000);
    let latest: HostSummary | null = null;
    while (Date.now() < deadline) {
      this.throwIfCancelled();
      latest =
        (await this.deps.hosts.list()).hosts.find(
          (host) => host.registrationId === registrationId,
        ) ?? null;
      if (!latest) throw new DeployFailedError("The saved host disappeared.");
      if (latest.status === "online") {
        this.setStep(
          "host",
          "done",
          `"${latest.label}" is online through ${describeTarget(latest)}.`,
        );
        return latest;
      }
      if (latest.status === "error" && latest.error && latest.error.code !== "host_offline") break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!latest) throw new DeployFailedError("The saved host disappeared.");
    const reason = latest.error ? `${latest.error.message} (${latest.error.code})` : latest.status;
    this.warnings.push(`The host was saved but is not online yet: ${reason}.`);
    this.setStep("host", "warning", `Saved "${latest.label}", but it is ${latest.status}.`);
    return latest;
  }

  private askSsh(request: AskpassRequest): Promise<string | null> {
    const prompt = request.prompt.trim();
    switch (request.kind) {
      case "secret":
        return this.ask({ kind: "secret", title: "SSH", message: prompt, choices: [] });
      case "text":
        return this.ask({
          kind: "choice",
          title: "Unknown host key",
          message: prompt.replace(/\s*Are you sure you want to continue connecting.*$/su, ""),
          choices: [
            { value: "yes", label: "Trust and connect", tone: "primary" },
            { value: "no", label: "Reject", tone: "default" },
          ],
        });
      case "confirm":
        return this.ask({
          kind: "choice",
          title: "SSH",
          message: prompt,
          choices: [
            { value: "", label: "Yes", tone: "primary" },
            { value: "__no__", label: "No", tone: "default" },
          ],
        }).then((value) => (value === "__no__" ? null : value));
      case "notice":
        return this.ask({
          kind: "choice",
          title: "SSH",
          message: prompt,
          choices: [{ value: "", label: "OK", tone: "primary" }],
        });
    }
  }

  private ask(prompt: Omit<Prompt, "id"> & { choices: PromptChoice[] }): Promise<string | null> {
    if (this.abort.signal.aborted) return Promise.resolve(null);
    // Only one question at a time: answer an earlier one as declined.
    this.promptAnswer?.(null);
    return new Promise((resolve) => {
      this.prompt = { ...prompt, id: randomUUID() };
      this.status = "waiting";
      this.promptAnswer = resolve;
    });
  }

  private setStep(id: StepId, status: Step["status"], detail: string | null): void {
    const step = this.steps.find((candidate) => candidate.id === id);
    if (!step) return;
    step.status = status;
    if (detail !== null || status === "running") step.detail = detail;
  }

  private appendLog(line: string): void {
    // Strip terminal escapes so the log renders as plain text.
    const clean = line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "");
    this.log.push(clean);
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
  }

  private throwIfCancelled(): void {
    if (this.abort.signal.aborted) throw new CancelledError();
  }

  private finish(status: JobStatus): void {
    this.status = status;
    this.finishedAt = new Date().toISOString();
  }
}

export const DOWNLOAD_TITLE = "Download and install?";

export const KEY_FAILED_TITLE = "The dedicated key does not work";

/** Asked when the worktree root changes and no other question already says so. */
export const WORKTREES_TITLE = "Change the worktree root?";

/**
 * What this deploy fetches and from where, shown before anything is downloaded; null when it
 * reuses what is installed. Paseo is fetched again whenever Node.js changes.
 */
export function describeDownloads(
  inspection: Pick<Inspection, "installDir" | "hostname">,
  release: NodeRelease,
  nodePlan: NodeVersionPlan,
  versionPlan: PaseoVersionPlan,
): string | null {
  const items: string[] = [];
  if (nodePlan.change !== "same") {
    items.push(
      `• Node.js ${release.version} from ${new URL(release.url).host}, checked against its published SHA-256`,
    );
  }
  const paseoChanges =
    versionPlan.change === "fresh" ||
    versionPlan.change === "upgrade" ||
    versionPlan.change === "downgrade";
  if (paseoChanges || nodePlan.change !== "same") {
    items.push(
      `• @getpaseo/cli@${versionPlan.target} and its dependencies from the npm registry configured for your account there`,
    );
  }
  if (items.length === 0) return null;
  return [
    `This deploy downloads and installs into ${inspection.installDir} on ${inspection.hostname || "the remote machine"}:`,
    ...items,
    "Cancelling leaves that machine as it is.",
  ].join("\n");
}

function qrRows(text: string): string[] {
  return encodeQr(text).map((row) => row.map((dark) => (dark ? "1" : "0")).join(""));
}

function requireValue(values: Map<string, string>, key: string): string {
  const value = nonEmpty(values.get(key));
  if (!value) throw new DeployFailedError(`The remote machine did not report ${key}.`);
  return value;
}

function describeTarget(host: HostSummary): string {
  return host.targetDescription.replace(/\?.*$/u, "");
}

function describeInspection(inspection: Inspection): string {
  const { platform } = inspection;
  const libc =
    platform.os === "linux" && platform.glibcVersion ? `, glibc ${platform.glibcVersion}` : "";
  return (
    `${platform.os}-${platform.arch}${libc}${inspection.systemd ? ", systemd" : ""}. ` +
    `Paseo home ${inspection.paseoHome}, install directory ${inspection.installDir}.`
  );
}
