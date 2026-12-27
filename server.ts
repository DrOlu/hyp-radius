// The hyp-radius server facet: a box thing (WinRM provisioning of Radius's pi-env, inspect/verify/result), a quiet
// Radius workspace kind, and a deployment thing that creates a Radius workspace and provisions/segments boxes in it.
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { arr, defineFacet, method, obj, plugin, str } from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things, thingServer, workspaceServer } from "@earendil-works/pi-roam/v1/server";
import { RadiusBoxKind, RadiusDeploymentKind, RadiusWorkspace } from "./contract.ts";
import {
	inspectBox,
	type ListedMachine,
	normalizeBox,
	overriddenProvider,
	provisionBox,
	type RadiusProvider,
	verifyBox,
} from "./core.ts";
import { radiusPlugin } from "./plugin.ts";

type Json = Record<string, unknown>;

const Host = radiusPlugin.thingValue(RadiusBoxKind, "host", { version: 1, schema: str(), empty: "" });
const Username = radiusPlugin.thingValue(RadiusBoxKind, "username", { version: 1, schema: str(), empty: "" });
const Domain = radiusPlugin.thingValue(RadiusBoxKind, "domain", { version: 1, schema: str(), empty: "" });
const Port = radiusPlugin.thingValue(RadiusBoxKind, "port", { version: 1, schema: str(), empty: "" });
const Https = radiusPlugin.thingValue(RadiusBoxKind, "https", { version: 1, schema: str(), empty: "" });
const Transport = radiusPlugin.thingValue(RadiusBoxKind, "transport", { version: 1, schema: str(), empty: "" });
const Label = radiusPlugin.thingValue(RadiusBoxKind, "label", { version: 1, schema: str(), empty: "" });
const DeployLabel = radiusPlugin.thingValue(RadiusDeploymentKind, "deployment-label", {
	version: 1,
	schema: str(),
	empty: "",
});

type RadiusAccessValue = {
	readonly gateway: string;
	readonly principal: string;
	readonly organization: string;
	token(ctx: unknown): Promise<string>;
};

const radiusParent = plugin("pi.radius");
const RadiusAccess = radiusParent.registry<RadiusAccessValue | undefined, RadiusAccessValue | undefined>("access", {
	version: 1,
});

type EnrollmentAnswer = {
	code?: string;
	expires_at?: string;
	gateway?: string;
	server_id?: string;
	install?: { sh?: string; ps1?: string };
};

/** Radius HTTP provider using the Pi's owner sign-in (Radius plugin's access registry) — no MCP/API key needed. */
function providerFromAccess(access: RadiusAccessValue | undefined, ctx: unknown): RadiusProvider | undefined {
	if (access === undefined) return undefined;
	const gateway = access.gateway.replace(/\/+$/, "");
	const authHeader = async (): Promise<string> => `Bearer ${await access.token(ctx)}`;
	return {
		async enroll({ name, serverId }: { name?: string; serverId?: string }) {
			const body: Record<string, string> = {};
			if (name !== undefined && name !== "") body.name = name;
			if (serverId !== undefined && serverId !== "") body.server_id = serverId;
			const res = await fetch(`${gateway}/v1/pi/servers/enrollments`, {
				method: "POST",
				headers: { Authorization: await authHeader(), "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(60000),
			});
			if (!res.ok) {
				const text = (await res.text()).slice(0, 200);
				throw new Error(`HTTP ${String(res.status)} ${text}`);
			}
			const data = (await res.json()) as EnrollmentAnswer;
			return {
				code: String(data.code ?? ""),
				gateway: String(data.gateway ?? gateway),
				expires_at: data.expires_at,
				server_id: data.server_id,
				install: { sh: data.install?.sh, ps1: String(data.install?.ps1 ?? "") },
			};
		},
		async listMachines(): Promise<ListedMachine[]> {
			const res = await fetch(`${gateway}/v1/pi/servers?kind=env`, {
				headers: { Authorization: await authHeader() },
				signal: AbortSignal.timeout(60000),
			});
			if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
			const data = (await res.json()) as { servers?: Array<Record<string, unknown>> };
			return (data.servers ?? []).map((s) => {
				const status = String(s.status ?? "unknown");
				return {
					serverId: String(s.serverId ?? s.server_id ?? ""),
					name: typeof s.name === "string" ? s.name : undefined,
					status: status === "online" ? "online" : status === "offline" ? "offline" : "unknown",
					lastSeenAt: typeof s.lastSeenAt === "string" ? s.lastSeenAt : undefined,
				};
			});
		},
	};
}

// ------------------------------------------------------------------ the shared audit trail (hash-chained JSONL)

const GENESIS = "0".repeat(64);

function auditPath(): string {
	return process.env.OLU_AUDIT_EVENTS ?? join(homedir(), ".config", "pi", "hyp-audit", "events.jsonl");
}

function hashOf(
	prev: string,
	e: { seq: number; at: number; actor: string; action: string; subject: string; detail: string },
): string {
	return createHash("sha256")
		.update([prev, e.seq, e.at, e.actor, e.action, e.subject, e.detail].join("\n"))
		.digest("hex");
}

/** One-line audit text: control characters become spaces, runs collapse, and the text is capped. */
function auditText(value: string, max = 300): string {
	let out = "";
	for (const ch of String(value ?? "")) {
		const code = ch.charCodeAt(0);
		out += code < 32 || code === 127 ? " " : ch;
	}
	return out.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Serialize audit appends across calls/processes with a lock file; stale locks older than 10s are cleared. */
function withAuditLock<T>(path: string, fn: () => T): T | undefined {
	const lock = `${path}.lock`;
	let fd: number | undefined;
	const deadline = Date.now() + 2000;
	while (fd === undefined && Date.now() < deadline) {
		try {
			fd = openSync(lock, "wx");
		} catch {
			try {
				if (Date.now() - statSync(lock).mtimeMs > 10000) unlinkSync(lock);
			} catch {
				// another writer may have released it
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	if (fd === undefined) return undefined;
	try {
		return fn();
	} finally {
		try {
			closeSync(fd);
		} catch {
			// ignore
		}
		try {
			unlinkSync(lock);
		} catch {
			// ignore
		}
	}
}

function appendAudit(action: string, subject: string, detail: string, actor: string): void {
	try {
		const path = auditPath();
		mkdirSync(dirname(path), { recursive: true });
		withAuditLock(path, () => {
			let prev = GENESIS;
			let seq = 0;
			if (existsSync(path)) {
				const lines = readFileSync(path, "utf8")
					.split("\n")
					.filter((l) => l.trim() !== "");
				const last = lines[lines.length - 1];
				if (last !== undefined) {
					try {
						const j = JSON.parse(last) as Json;
						seq = Number(j.seq ?? 0);
						prev = String(j.hash ?? GENESIS);
					} catch {
						// continue numbering
					}
				}
			}
			const e = {
				seq: seq + 1,
				at: Date.now(),
				actor: auditText(actor, 120),
				action: auditText(action, 200),
				subject: auditText(subject, 200),
				detail: auditText(detail, 300),
			};
			appendFileSync(path, `${JSON.stringify({ ...e, prev, hash: hashOf(prev, e) })}\n`);
		});
	} catch {
		// best effort
	}
}

// ------------------------------------------------------------------ stored box results (never passwords)

const ResultsDoc = radiusPlugin.document("results", {
	schema: obj({ entries: arr(obj({ thing: str(), entry: str() })) }),
	version: 1,
	initial: () => ({ entries: [] }),
	persist: true,
	checkpointWhen: () => true,
});

const Results = radiusPlugin.local("results", {
	version: 1,
	params: {},
	members: {
		get: method(obj({ thing: str() }), obj({ entry: str() })),
		put: method(obj({ thing: str(), entry: str() })),
		remove: method(obj({ thing: str() })),
	},
});

function actorOf(caller: unknown): string {
	const p = caller as { name?: unknown; kind?: unknown } | undefined;
	if (p === undefined) return "agent";
	return (typeof p.name === "string" && p.name !== "" ? p.name : String(p.kind ?? "agent")) || "agent";
}

function boxInputOf(v: {
	host: { value: { value: unknown } };
	username: { value: { value: unknown } };
	domain: { value: { value: unknown } };
	port: { value: { value: unknown } };
	https: { value: { value: unknown } };
	transport: { value: { value: unknown } };
	label: { value: { value: unknown } };
}) {
	return {
		host: String(v.host.value.value ?? ""),
		username: String(v.username.value.value ?? ""),
		domain: String(v.domain.value.value ?? ""),
		port: String(v.port.value.value ?? ""),
		https: String(v.https.value.value ?? "false"),
		transport: String(v.transport.value.value ?? "ntlm"),
		label: String(v.label.value.value ?? ""),
	};
}

function uniqueName(base: string, used: Set<string>): string {
	const clean = (base.trim() || "box").slice(0, 90);
	let name = clean;
	let n = 2;
	while (used.has(name.toLowerCase())) {
		name = `${clean}-${String(n)}`;
		n += 1;
	}
	used.add(name.toLowerCase());
	return name;
}

function normalizeForCard(input: Record<string, unknown>) {
	return normalizeBox({
		host: String(input.host ?? ""),
		username: String(input.username ?? ""),
		domain: typeof input.domain === "string" ? input.domain : "",
		port: typeof input.port === "string" ? input.port : "",
		https: typeof input.https === "string" ? input.https : "false",
		transport: typeof input.transport === "string" ? input.transport : "ntlm",
		label: typeof input.label === "string" ? input.label : "",
	});
}

export default defineFacet((host) => {
	host.serve(Results, (_params, self) => {
		const doc = self.document(ResultsDoc);
		return {
			get: async ({ thing }: { thing: string }) => {
				const found = (doc.value.entries as Array<{ thing: string; entry: string }>).find((e) => e.thing === thing);
				return { entry: found?.entry ?? "" };
			},
			put: async ({ thing, entry }: { thing: string; entry: string }, ctx: unknown) => {
				await doc.change((draft) => {
					const list = draft.entries as Array<{ thing: string; entry: string }>;
					const existing = list.find((e) => e.thing === thing);
					if (existing !== undefined) existing.entry = entry;
					else list.push({ thing, entry });
				}, ctx as never);
				return null;
			},
			remove: async ({ thing }: { thing: string }, ctx: unknown) => {
				await doc.change((draft) => {
					draft.entries = (draft.entries as Array<{ thing: string; entry: string }>).filter(
						(e) => e.thing !== thing,
					);
				}, ctx as never);
				return null;
			},
		};
	});

	workspaceServer(host, RadiusWorkspace, {
		making: async () => ({ showsThings: false }),
	});

	thingServer(host, RadiusBoxKind, {
		values: [Host, Username, Domain, Port, Https, Transport, Label],
		making: async ({ thing, input }, ctx) => {
			const n = normalizeBox(input as never);
			await Host.start(thing, n.host, ctx);
			await Username.start(thing, n.username, ctx);
			await Domain.start(thing, n.domain, ctx);
			await Port.start(thing, String(n.port), ctx);
			await Https.start(thing, n.https ? "true" : "false", ctx);
			await Transport.start(thing, n.transport, ctx);
			await Label.start(thing, n.label, ctx);
		},
		implement: ({ thing, self, caller }) => {
			const hostV = Host.at(self, thing);
			const usernameV = Username.at(self, thing);
			const domainV = Domain.at(self, thing);
			const portV = Port.at(self, thing);
			const httpsV = Https.at(self, thing);
			const transportV = Transport.at(self, thing);
			const labelV = Label.at(self, thing);
			const _things = self.get(Things, {});
			const accessWatch = overriddenProvider() === undefined ? self.registry(RadiusAccess) : undefined;
			const providerFor = (ctx: unknown): RadiusProvider | undefined =>
				overriddenProvider() ?? providerFromAccess(accessWatch?.value, ctx);
			const config = () =>
				boxInputOf({
					host: hostV,
					username: usernameV,
					domain: domainV,
					port: portV,
					https: httpsV,
					transport: transportV,
					label: labelV,
				});
			const save = async (ctx: unknown, value: unknown) => {
				try {
					const c = ctx as {
						get: (
							r: unknown,
							p: object,
						) => Promise<{ put: (a: { thing: string; entry: string }, x: unknown) => Promise<unknown> }>;
					};
					const reg = await c.get(Results, {});
					await reg.put({ thing, entry: JSON.stringify(value) }, ctx);
				} catch {
					// result persistence is best effort
				}
			};
			const _subject = () => String(labelV.value.value || hostV.value.value || "box");
			const actor = () => actorOf(caller);
			return {
				host: () => hostV.value,
				username: () => usernameV.value,
				domain: () => domainV.value,
				port: () => portV.value,
				https: () => httpsV.value,
				transport: () => transportV.value,
				label: () => labelV.value,
				inspect: async ({ password, timeoutSec }: { password: string; timeoutSec?: number }, ctx: unknown) => {
					const cfg = config();
					const res = await inspectBox(cfg, password, timeoutSec ?? 60);
					await save(ctx, { kind: "inspect", at: new Date().toISOString(), ...res });
					appendAudit(
						"radius.inspect",
						cfg.host,
						res.ok ? "ok" : `error: ${String(res.error ?? "").slice(0, 120)}`,
						actor(),
					);
					return res;
				},
				provision: async (
					args: {
						password: string;
						name?: string;
						serverId?: string;
						installGit?: string;
						serviceAccount?: string;
						verifyTimeoutSec?: number;
						timeoutSec?: number;
					},
					ctx: unknown,
				) => {
					const cfg = config();
					const provider = providerFor(ctx);
					if (provider === undefined) {
						const failed = {
							ok: false,
							host: cfg.host,
							error: "Radius access is unavailable; sign this Pi in to Radius first",
						};
						await save(ctx, { kind: "provision", at: new Date().toISOString(), ...failed });
						appendAudit("radius.provision", cfg.host, `error: ${failed.error}`, actor());
						return failed;
					}
					const mode =
						args.serviceAccount === "user" || args.serviceAccount === "system" ? args.serviceAccount : "auto";
					const res = await provisionBox(
						cfg,
						args.password,
						{
							name: args.name,
							serverId: args.serverId,
							installGit: args.installGit !== "false",
							serviceAccount: mode,
							verifyTimeoutSec: args.verifyTimeoutSec ?? 20,
							timeoutSec: args.timeoutSec ?? 300,
						},
						provider,
					);
					await save(ctx, { kind: "provision", at: new Date().toISOString(), ...res });
					appendAudit(
						"radius.provision",
						cfg.host,
						(res.ok ? "ok" : "failed") +
							" server " +
							String(res.serverId ?? "-") +
							" service " +
							String(res.serviceMode ?? "-"),
						actor(),
					);
					return res;
				},
				verify: async (
					{ password, serverId, timeoutSec }: { password: string; serverId?: string; timeoutSec?: number },
					ctx: unknown,
				) => {
					const cfg = config();
					const res = await verifyBox(cfg, password, { serverId, timeoutSec: timeoutSec ?? 60 }, providerFor(ctx));
					await save(ctx, { kind: "verify", at: new Date().toISOString(), ...res });
					appendAudit("radius.verify", cfg.host, res.ok ? (res.online ? "online" : "offline") : "error", actor());
					return res;
				},
				result: async (_args: Record<string, never>, ctx: unknown) => {
					try {
						const c = ctx as {
							get: (
								r: unknown,
								p: object,
							) => Promise<{ get: (a: { thing: string }, x: unknown) => Promise<{ entry: string }> }>;
						};
						const reg = await c.get(Results, {});
						const got = await reg.get({ thing }, ctx);
						if (got.entry === "") return null;
						return JSON.parse(got.entry) as unknown;
					} catch {
						return null;
					}
				},
			};
		},
		deleted: async (thing, ctx) => {
			try {
				await (await ctx.get(Results, {})).remove({ thing }, ctx);
			} catch {
				// stored result cleanup is best effort
			}
		},
	});

	thingServer(host, RadiusDeploymentKind, {
		values: [DeployLabel],
		making: async ({ thing, input }, ctx) => {
			const label =
				typeof (input as { label?: unknown }).label === "string" ? String((input as { label?: string }).label) : "";
			await DeployLabel.start(thing, label, ctx);
		},
		implement: ({ thing, self, caller }) => {
			const labelV = DeployLabel.at(self, thing);
			const things = self.get(Things, {});
			const accessWatch = overriddenProvider() === undefined ? self.registry(RadiusAccess) : undefined;
			const providerFor = (ctx: unknown): RadiusProvider | undefined =>
				overriddenProvider() ?? providerFromAccess(accessWatch?.value, ctx);
			const actor = () => actorOf(caller);
			const makeWorkspaceAndBoxes = async (ctx: unknown, workspaceName: string, boxes: unknown[]) => {
				const pi = await things.pi({}, ctx as never);
				const owner = await things.owner({}, ctx as never);
				const by = { kind: "person", person: owner } as const;
				const normalized = boxes.map((b) => normalizeForCard(b as Record<string, unknown>));
				const { workspace } = await makeWorkspace(
					things,
					RadiusWorkspace,
					{ workspace: pi, name: workspaceName, input: { label: workspaceName }, by },
					ctx as never,
				);
				const used = new Set<string>();
				const rows: Array<{
					thing: string;
					name: string;
					label: string;
					host: string;
					normalized: ReturnType<typeof normalizeForCard>;
				}> = [];
				for (const n of normalized) {
					const name = uniqueName(n.label || n.host, used);
					const { thing: boxThing } = await makeThing(
						things,
						RadiusBoxKind,
						{
							workspace,
							name,
							input: {
								host: n.host,
								username: n.username,
								domain: n.domain,
								port: String(n.port),
								https: n.https ? "true" : "false",
								transport: n.transport,
								label: n.label,
							},
							by,
						},
						ctx as never,
					);
					rows.push({ thing: boxThing as string, name, label: n.label, host: n.host, normalized: n });
				}
				return { workspace, rows, ctx };
			};
			return {
				label: () => labelV.value,
				segment: async ({ name, boxes }: { name: string; boxes: Array<Record<string, unknown>> }, ctx: unknown) => {
					const made = await makeWorkspaceAndBoxes(ctx, name, boxes);
					appendAudit(
						"radius.segment",
						name,
						`boxes ${String(made.rows.length)} workspace ${made.workspace}`,
						actor(),
					);
					return {
						ok: true,
						workspace: made.workspace,
						name,
						boxes: made.rows.map((r) => ({ thing: r.thing, name: r.name, label: r.label, host: r.host })),
					};
				},
				provision: async (
					{ workspaceName, boxes }: { workspaceName: string; boxes: Array<Record<string, unknown>> },
					ctx: unknown,
				) => {
					if (boxes.length === 0) {
						appendAudit("radius.provision", workspaceName, "error: no boxes to provision", actor());
						return { ok: false, error: "no boxes to provision" };
					}
					const provider = providerFor(ctx);
					if (provider === undefined) {
						const error = "Radius access is unavailable; sign this Pi in to Radius first";
						appendAudit("radius.provision", workspaceName, `error: ${error}`, actor());
						return { ok: false, error };
					}
					const made = await makeWorkspaceAndBoxes(ctx, workspaceName, boxes);
					const results: Array<Record<string, unknown>> = [];
					let allOk = true;
					for (let i = 0; i < boxes.length; i += 1) {
						const target = boxes[i] as Record<string, unknown>;
						const row = made.rows[i];
						const password = String(target.password ?? "");
						const modeRaw = String(target.serviceAccount ?? "auto");
						const mode = modeRaw === "user" || modeRaw === "system" ? modeRaw : "auto";
						const res = await provisionBox(
							row.normalized,
							password,
							{
								name:
									typeof target.name === "string" && target.name !== "" ? target.name : row.normalized.label,
								serverId:
									typeof target.serverId === "string" && target.serverId !== "" ? target.serverId : undefined,
								installGit: String(target.installGit ?? "true") !== "false",
								serviceAccount: mode,
								verifyTimeoutSec: typeof target.verifyTimeoutSec === "number" ? target.verifyTimeoutSec : 20,
								timeoutSec: typeof target.timeoutSec === "number" ? target.timeoutSec : 300,
							},
							provider,
						);
						if (!res.ok) allOk = false;
						try {
							const reg = await (
								ctx as {
									get: (
										r: unknown,
										p: unknown,
									) => Promise<{ put: (a: { thing: string; entry: string }, c: unknown) => Promise<unknown> }>;
								}
							).get(Results, {});
							await reg.put(
								{
									thing: row.thing,
									entry: JSON.stringify({ kind: "provision", at: new Date().toISOString(), ...res }),
								},
								ctx,
							);
						} catch {
							// best effort
						}
						appendAudit(
							"radius.provision",
							row.host,
							(res.ok ? "ok" : "failed") +
								" server " +
								String(res.serverId ?? "-") +
								" workspace " +
								workspaceName,
							actor(),
						);
						results.push({ ...res, thing: row.thing, name: row.name, label: row.label });
					}
					return { ok: allOk, workspace: made.workspace, name: workspaceName, results };
				},
			};
		},
	});
});
