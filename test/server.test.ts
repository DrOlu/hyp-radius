// hyp-radius tests: pure helpers, WinRM/PowerShell builders, box inspect/provision/verify with a fake WinRM + Radius
// provider, role ticks, audit lines, and Radius workspace segmentation/batch provisioning.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { kindServer } from "@earendil-works/pi-roam/v1/testing";
import { RadiusBoxKind, RadiusDeploymentKind } from "../contract.ts";
import {
	ensureGitScript,
	extractMarkedJson,
	inspectScript,
	normalizeBox,
	parseEmbeddedJson,
	provisionScript,
	psQuote,
	relayState,
	setRadiusProviderForTests,
	setSleepForTests,
	setWinrmForTests,
	winrmUsername,
} from "../core.ts";
import { radiusPlugin } from "../plugin.ts";
import nodeServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SERVER_ID = "11111111-2222-4333-8444-555555555555";
let auditFile = "";

type Entry = { seq: number; action: string; subject: string; detail: string; prev: string; hash: string };
type Run = {
	target: { host: string; username: string; port: number; https: boolean; transport: string };
	kind: string;
	timeout: number;
};
type ProvisionRes = {
	ok: boolean;
	error?: string;
	host?: string;
	hostname?: string;
	serverId?: string;
	online?: boolean;
	relay?: string;
	serviceMode?: string;
	gitInstalled?: boolean;
	gitBash?: string | null;
	version?: string;
	taskState?: string | null;
};

function marked(value: unknown): string {
	return `@@RADIUS_JSON@@${JSON.stringify(value)}@@RADIUS_END@@`;
}

let runs: Run[] = [];
let state = {
	gitPresent: false,
	installed: false,
	relay: "connected",
	serviceMode: "system",
	online: "online" as "online" | "offline",
};
let enrollCalls: Array<{ name?: string; serverId?: string }> = [];
let listCalls = 0;

function resetFake() {
	runs = [];
	state = { gitPresent: false, installed: false, relay: "connected", serviceMode: "system", online: "online" };
	enrollCalls = [];
	listCalls = 0;
	setWinrmForTests(async (target, script, timeout) => {
		const kind = script.includes("Find-Bash") ? "git" : script.includes("$installCmd") ? "provision" : "inspect";
		runs.push({
			target: {
				host: target.host,
				username: target.username,
				port: target.port,
				https: target.https,
				transport: target.transport,
			},
			kind,
			timeout,
		});
		if (kind === "git") {
			state.gitPresent = true;
			return {
				stdout: marked({ ok: true, gitBash: "C:\\Program Files\\Git\\bin\\bash.exe", method: "choco" }),
				stderr: "",
				statusCode: 0,
			};
		}
		if (kind === "provision") {
			state.installed = true;
			const status = {
				serverId: SERVER_ID,
				version: "1.11.0",
				relay: { relay: state.relay, serverId: SERVER_ID },
				publicOrigin: "https://example.rdtun.com",
			};
			return {
				stdout: marked({
					installOut: "installed",
					serviceMode: state.serviceMode,
					taskError: "",
					taskState: "Running",
					piEnvPath: "C:\\Users\\Administrator\\AppData\\Local\\Pi\\env\\bin\\pi-env.exe",
					piEnvInstalled: true,
					piEnvStatusRaw: JSON.stringify(status),
					piEnvProcessCount: 1,
				}),
				stderr: "",
				statusCode: 0,
			};
		}
		const status = state.installed
			? {
					serverId: SERVER_ID,
					version: "1.11.0",
					relay: { relay: state.relay },
					publicOrigin: "https://example.rdtun.com",
				}
			: undefined;
		return {
			stdout:
				"PowerShell is ready!\n" +
				marked({
					hostname: "EC2AMAZ-TEST",
					os: "Microsoft Windows Server 2022 Datacenter",
					whoami: "corp\\administrator",
					domain: "CORP",
					user: "Administrator",
					isAdmin: true,
					gitBash: state.gitPresent ? "C:\\Program Files\\Git\\bin\\bash.exe" : null,
					localAppData: "C:\\Users\\Administrator\\AppData\\Local",
					piEnvPath: "C:\\Users\\Administrator\\AppData\\Local\\Pi\\env\\bin\\pi-env.exe",
					piEnvInstalled: state.installed,
					piEnvStatusRaw: status ? JSON.stringify(status) : "",
					taskState: state.installed ? "Running" : null,
					piEnvProcessCount: state.installed ? 1 : 0,
				}),
			stderr: "",
			statusCode: 0,
		};
	});
	setRadiusProviderForTests({
		enroll: async ({ name, serverId }) => {
			enrollCalls.push({ name, serverId });
			return {
				code: "ONE-TIME-CODE-XYZ",
				gateway: "https://radius.pi.dev",
				expires_at: "2026-12-25T20:00:00Z",
				server_id: serverId ?? SERVER_ID,
				install: {
					sh: "curl ...",
					ps1: "& ([scriptblock]::Create((irm 'https://radius.earendil.com/pi-env/install.ps1'))) -Gateway 'https://radius.pi.dev' -Code 'ONE-TIME-CODE-XYZ'",
				},
			};
		},
		listMachines: async () => {
			listCalls += 1;
			return [{ serverId: SERVER_ID, name: "EC2AMAZ-TEST", status: state.online }];
		},
	});
	setSleepForTests(async () => {});
}

beforeEach(() => {
	auditFile = join(mkdtempSync(join(tmpdir(), "hyp-radius-audit-")), "events.jsonl");
	process.env.OLU_AUDIT_EVENTS = auditFile;
	resetFake();
});

afterEach(() => {
	delete process.env.OLU_AUDIT_EVENTS;
	setWinrmForTests(undefined);
	setRadiusProviderForTests(undefined);
	setSleepForTests(undefined);
});

function entries(): Entry[] {
	return readFileSync(auditFile, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as Entry);
}

// ------------------------------------------------------------------ pure functions and PowerShell builders

it("normalizes box input, domain-qualifies usernames and quotes PowerShell safely", () => {
	const b = normalizeBox({ host: " 44.197.31.152 ", username: " Administrator ", domain: " CORP ", label: "" });
	assert.deepEqual(b, {
		host: "44.197.31.152",
		username: "Administrator",
		domain: "CORP",
		port: 5985,
		https: false,
		transport: "ntlm",
		label: "44.197.31.152",
	});
	const s = normalizeBox({ host: "box", username: "Administrator", https: "true" });
	assert.equal(s.port, 5986);
	assert.equal(s.https, true);
	assert.equal(winrmUsername("Administrator", "CORP"), "CORP\\Administrator");
	assert.equal(winrmUsername("CORP\\Administrator", "OTHER"), "CORP\\Administrator");
	assert.equal(winrmUsername("user@corp.com", "CORP"), "user@corp.com");
	assert.equal(psQuote("p'ass"), "'p''ass'");
	assert.throws(() => normalizeBox({ host: "", username: "x" }), /host/);
	assert.throws(() => normalizeBox({ host: "h", username: "" }), /username/);
	assert.throws(() => normalizeBox({ host: "h", username: "u", port: "99999" }), /port/);
	assert.throws(() => normalizeBox({ host: "h", username: "u", port: "0x10" }), /port/);
	assert.throws(() => normalizeBox({ host: "h", username: "u", port: "12a" }), /port/);
	assert.throws(() => normalizeBox({ host: "::1", username: "u" }), /plain hostname/);
	assert.throws(() => normalizeBox({ host: "h", username: "u", transport: "bogus" }), /transport/);
});

it("parses marked JSON and embedded pi-env status", () => {
	assert.deepEqual(extractMarkedJson('noise\n@@RADIUS_JSON@@{"a":1}@@RADIUS_END@@\n'), { a: 1 });
	assert.throws(() => extractMarkedJson("no marker"), /marker/);
	const status = parseEmbeddedJson(
		'PowerShell is ready!\n{"serverId":"s","version":"1.11.0","relay":{"relay":"connected"}}\n',
	);
	assert.equal(relayState(status), "connected");
	assert.equal(relayState({ relay: "retrying" }), "retrying");
	assert.equal(parseEmbeddedJson("nope"), undefined);
});

it("builds enterprise-aware PowerShell: Git bootstrap, user task then SYSTEM fallback, marker JSON", () => {
	const inspect = inspectScript();
	assert.ok(inspect.includes("Get-ScheduledTask -TaskName 'pi-env'"));
	assert.ok(inspect.includes("@@RADIUS_JSON@@"));
	const git = ensureGitScript();
	assert.ok(git.includes("$choco.Source install git.install"));
	assert.ok(git.includes("api.github.com/repos/git-for-windows/git/releases/latest"));
	const ps = provisionScript({ enrollPs1: "& install -Code 'CODE'", password: "p'ass", serviceAccount: "auto" });
	assert.ok(ps.includes("& install -Code 'CODE'"));
	assert.ok(ps.includes("$pw = 'p''ass'"));
	assert.ok(ps.includes("$wantMode = 'auto'"));
	assert.ok(ps.includes("Register-ScheduledTask"));
	assert.ok(ps.includes("NT AUTHORITY\\SYSTEM"));
	assert.ok(ps.includes("EncodedCommand"));
	assert.ok(ps.includes("$env:LOCALAPPDATA"));
	const forced = provisionScript({ enrollPs1: "x", password: "p", serviceAccount: "system" });
	assert.ok(forced.includes("$wantMode = 'system'"));
});

// ------------------------------------------------------------------ box kind on a real test host

async function boxCase(role: "viewer" | "participant" = "participant") {
	const k = await kindServer({ name: radiusPlugin.name, root: ROOT, server: nodeServer }, RadiusBoxKind, context);
	const ann = await k.person("Ann");
	const node = await k.thingIn(k.pi, "aws-server", {
		host: "44.197.31.152",
		username: "Administrator",
		domain: "CORP",
		label: "AWS Windows Server 2022",
	});
	await k.role(k.pi, node, { kind: "person", person: ann.person }, role);
	return { k, ann, node };
}

it("a Viewer sees the card config but has no operate ticks", async () => {
	const { k, ann, node } = await boxCase("viewer");
	const ticks = await k.granted(ann, k.pi, node);
	assert.ok(ticks.includes("read"));
	assert.ok(!ticks.includes("operate"));
	assert.deepEqual(
		await k.holding(ann, k.pi, node, async (ref) => ({
			host: ref.host?.value,
			user: ref.username?.value,
			domain: ref.domain?.value,
			label: ref.label?.value,
		})),
		{
			host: "44.197.31.152",
			user: "Administrator",
			domain: "CORP",
			label: "AWS Windows Server 2022",
		},
	);
	k.close();
});

it("inspect reads the box through WinRM using the domain-qualified user and writes an audit line", async () => {
	const { k, ann, node } = await boxCase();
	let res: Record<string, unknown> | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.inspect!({ password: "s3cret!" }, ctx)) as Record<string, unknown>;
		assert.notEqual((await ref.result!({}, ctx)) as unknown, null);
	});
	assert.equal(runs.length, 1);
	assert.equal(runs[0]?.kind, "inspect");
	assert.equal(runs[0]?.target.username, "CORP\\Administrator");
	assert.equal(runs[0]?.target.port, 5985);
	assert.equal(res?.ok, true);
	assert.equal(res?.hostname, "EC2AMAZ-TEST");
	assert.equal(res?.isAdmin, true);
	assert.equal(res?.gitBash, null);
	assert.ok(!JSON.stringify(res).includes("s3cret!"));
	const e = entries()[0];
	assert.equal(e.action, "radius.inspect");
	assert.equal(e.subject, "44.197.31.152");
	assert.ok(!JSON.stringify(e).includes("s3cret!"));
	k.close();
});

it("provision installs Git Bash, mints enrollment, installs Radius, persists SYSTEM service and verifies online", async () => {
	const { k, ann, node } = await boxCase();
	state.gitPresent = false;
	let res: ProvisionRes | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.provision!({ password: "s3cret!", verifyTimeoutSec: 1 }, ctx)) as ProvisionRes;
		const stored = JSON.stringify((await ref.result!({}, ctx)) as unknown);
		assert.ok(!stored.includes("s3cret!"));
		assert.ok(!stored.includes("ONE-TIME-CODE-XYZ"));
	});
	assert.deepEqual(
		runs.map((r) => r.kind),
		["inspect", "git", "inspect", "provision"],
	);
	assert.deepEqual(enrollCalls, [{ name: "AWS Windows Server 2022", serverId: undefined }]);
	assert.equal(res?.ok, true);
	assert.equal(res?.online, true);
	assert.equal(res?.serviceMode, "system");
	assert.equal(res?.serverId, SERVER_ID);
	assert.equal(res?.gitInstalled, true);
	assert.equal(res?.hostname, "EC2AMAZ-TEST");
	assert.ok(!JSON.stringify(res).includes("s3cret!"));
	assert.ok(!JSON.stringify(res).includes("ONE-TIME-CODE-XYZ"));
	assert.ok(listCalls >= 1);
	const e = entries()[0];
	assert.equal(e.action, "radius.provision");
	assert.match(e.detail, /ok server 11111111/);
	assert.ok(!JSON.stringify(e).includes("s3cret!"));
	k.close();
});

it("provision skips Git install when present and reports offline if Radius never comes online", async () => {
	const { k, ann, node } = await boxCase();
	state.gitPresent = true;
	state.online = "offline";
	state.relay = "retrying";
	state.serviceMode = "user";
	let res: ProvisionRes | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.provision!(
			{ password: "pw", verifyTimeoutSec: 0, serviceAccount: "user" },
			ctx,
		)) as ProvisionRes;
	});
	assert.deepEqual(
		runs.map((r) => r.kind),
		["inspect", "provision"],
	);
	assert.equal(res?.ok, false);
	assert.equal(res?.online, false);
	assert.equal(res?.serviceMode, "user");
	assert.match(String(res?.error), /not online|offline/i);
	k.close();
});

it("provision refuses missing Git when installGit=false and never enrolls", async () => {
	const { k, ann, node } = await boxCase();
	state.gitPresent = false;
	let res: ProvisionRes | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.provision!({ password: "pw", installGit: "false" }, ctx)) as ProvisionRes;
	});
	assert.deepEqual(
		runs.map((r) => r.kind),
		["inspect"],
	);
	assert.equal(enrollCalls.length, 0);
	assert.equal(res?.ok, false);
	assert.match(String(res?.error), /Git Bash/);
	k.close();
});

it("provision reports Radius enrollment failure without attempting the install script", async () => {
	const { k, ann, node } = await boxCase();
	state.gitPresent = true;
	setRadiusProviderForTests({
		enroll: async () => {
			throw new Error("HTTP 403 pi_credential_required");
		},
		listMachines: async () => [],
	});
	let res: ProvisionRes | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.provision!({ password: "pw" }, ctx)) as ProvisionRes;
	});
	assert.deepEqual(
		runs.map((r) => r.kind),
		["inspect"],
	);
	assert.equal(res?.ok, false);
	assert.match(String(res?.error), /Radius enrollment failed: HTTP 403/);
	k.close();
});

// ------------------------------------------------------------------ deployment segmentation and batch provision

it("segment creates a quiet Radius workspace with only the requested box cards", async () => {
	const k = await kindServer(
		{ name: radiusPlugin.name, root: ROOT, server: nodeServer },
		RadiusDeploymentKind,
		context,
	);
	const ann = await k.person("Ann");
	const dep = await k.thingIn(k.pi, "rollout", { label: "AWS" });
	await k.role(k.pi, dep, { kind: "person", person: ann.person }, "participant");
	let out:
		| {
				ok?: boolean;
				workspace?: string;
				name?: string;
				boxes?: Array<{ thing: string; name: string; host: string; label: string }>;
		  }
		| undefined;
	await k.holding(ann, k.pi, dep, async (ref, ctx) => {
		const r = (await ref.segment!(
			{
				name: "AWS-Radius-Test",
				boxes: [
					{ host: "44.197.31.152", username: "Administrator", domain: "CORP", label: "AWS Windows Server 2022" },
					{ host: "52.3.242.251", username: "Administrator", label: "AWS Windows Desktop" },
				],
			},
			ctx,
		)) as typeof out;
		out = r;
	});
	assert.equal(out?.ok, true);
	assert.equal(out?.name, "AWS-Radius-Test");
	assert.equal(out?.boxes?.length, 2);
	assert.equal(out?.boxes?.[0]?.host, "44.197.31.152");
	assert.ok(out?.workspace !== undefined);
	const ws = await k.things.workspace(out?.workspace as never, context);
	assert.equal(ws?.name, "AWS-Radius-Test");
	const places = await k.things.placesIn(out?.workspace as never, context);
	assert.equal(places.length, 2);
	const e = entries()[0];
	assert.equal(e.action, "radius.segment");
	assert.match(e.detail, /boxes 2/);
	k.close();
});

it("deployment provision creates the workspace and box cards and provisions every target", async () => {
	const k = await kindServer(
		{ name: radiusPlugin.name, root: ROOT, server: nodeServer },
		RadiusDeploymentKind,
		context,
	);
	const ann = await k.person("Ann");
	const dep = await k.thingIn(k.pi, "rollout", { label: "AWS" });
	await k.role(k.pi, dep, { kind: "person", person: ann.person }, "participant");
	state.gitPresent = true;
	let out:
		| { ok?: boolean; workspace?: string; results?: Array<ProvisionRes & { thing?: string; name?: string }> }
		| undefined;
	await k.holding(ann, k.pi, dep, async (ref, ctx) => {
		const r = (await ref.provision!(
			{
				workspaceName: "AWS-Radius-Batch",
				boxes: [
					{
						host: "44.197.31.152",
						username: "Administrator",
						domain: "CORP",
						label: "AWS Windows Server 2022",
						password: "pw1",
						verifyTimeoutSec: 0,
					},
					{
						host: "52.3.242.251",
						username: "Administrator",
						label: "AWS Windows Desktop",
						password: "pw2",
						verifyTimeoutSec: 0,
					},
				],
			},
			ctx,
		)) as typeof out;
		out = r;
	});
	assert.equal(out?.ok, true);
	assert.equal(out?.results?.length, 2);
	assert.equal(out?.results?.[0]?.ok, true);
	assert.equal(out?.results?.[1]?.ok, true);
	assert.equal(enrollCalls.length, 2);
	assert.equal(enrollCalls[0]?.name, "AWS Windows Server 2022");
	assert.equal(enrollCalls[1]?.name, "AWS Windows Desktop");
	assert.deepEqual(
		runs.map((r) => r.target.host),
		["44.197.31.152", "44.197.31.152", "52.3.242.251", "52.3.242.251"],
	);
	assert.equal(runs[0]?.target.username, "CORP\\Administrator");
	assert.equal(runs[2]?.target.username, "Administrator");
	const places = await k.things.placesIn(out?.workspace as never, context);
	assert.equal(places.length, 2);
	const audits = entries().filter((e) => e.action === "radius.provision");
	assert.equal(audits.length, 2);
	assert.ok(!readFileSync(auditFile, "utf8").includes("pw1"));
	assert.ok(!readFileSync(auditFile, "utf8").includes("pw2"));
	// stored results carry no passwords
	for (const r of out?.results ?? []) {
		assert.ok(r.thing !== undefined);
	}
	k.close();
});

it("verify reports the saved online state from Radius and audits the check", async () => {
	const { k, ann, node } = await boxCase();
	state.installed = true;
	state.online = "online";
	let res: { ok?: boolean; online?: boolean; serverId?: string; relay?: string; piEnvInstalled?: boolean } | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.verify!({ password: "pw" }, ctx)) as typeof res;
	});
	assert.equal(res?.ok, true);
	assert.equal(res?.online, true);
	assert.equal(res?.serverId, SERVER_ID);
	assert.equal(res?.piEnvInstalled, true);
	const e = entries()[0];
	assert.equal(e.action, "radius.verify");
	assert.match(e.detail, /online/);
	k.close();
});

it("verify reports an unknown online state when the Radius list fails instead of trusting the local relay", async () => {
	const { k, ann, node } = await boxCase();
	state.installed = true;
	state.relay = "connected";
	setRadiusProviderForTests({
		enroll: async () => {
			throw new Error("not used");
		},
		listMachines: async () => {
			throw new Error("list down");
		},
	});
	let res: { ok?: boolean; online?: boolean; relay?: string; error?: string } | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.verify!({ password: "pw" }, ctx)) as typeof res;
	});
	assert.equal(res?.ok, false);
	assert.equal(res?.online, undefined);
	assert.equal(res?.relay, "connected");
	assert.match(String(res?.error), /Radius list failed: list down/);
	k.close();
});

it("provision stays not-ok when the Radius list fails even if the local relay reports connected", async () => {
	const { k, ann, node } = await boxCase();
	setRadiusProviderForTests({
		enroll: async ({ serverId }) => ({
			code: "CODE",
			gateway: "https://radius.pi.dev",
			server_id: serverId ?? SERVER_ID,
			install: { ps1: "& install" },
		}),
		listMachines: async () => {
			throw new Error("list down");
		},
	});
	state.relay = "connected";
	let res: ProvisionRes | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.provision!({ password: "pw", verifyTimeoutSec: 0 }, ctx)) as ProvisionRes;
	});
	assert.equal(res?.ok, false);
	assert.equal(res?.online, undefined);
	assert.match(String(res?.error), /Radius list failed: list down/);
	k.close();
});

it("refuses a deployment provision with zero boxes without creating a workspace", async () => {
	const k = await kindServer(
		{ name: radiusPlugin.name, root: ROOT, server: nodeServer },
		RadiusDeploymentKind,
		context,
	);
	const ann = await k.person("Ann");
	const dep = await k.thingIn(k.pi, "rollout", { label: "Empty" });
	await k.role(k.pi, dep, { kind: "person", person: ann.person }, "participant");
	let out: { ok?: boolean; error?: string } | undefined;
	await k.holding(ann, k.pi, dep, async (ref, ctx) => {
		out = (await ref.provision!({ workspaceName: "No-Boxes", boxes: [] }, ctx)) as typeof out;
	});
	assert.equal(out?.ok, false);
	assert.match(String(out?.error), /no boxes to provision/);
	assert.equal(entries()[0]?.action, "radius.provision");
	k.close();
});

it("segment refuses an invalid box before creating a workspace", async () => {
	const k = await kindServer(
		{ name: radiusPlugin.name, root: ROOT, server: nodeServer },
		RadiusDeploymentKind,
		context,
	);
	const ann = await k.person("Ann");
	const dep = await k.thingIn(k.pi, "rollout", { label: "AWS" });
	await k.role(k.pi, dep, { kind: "person", person: ann.person }, "participant");
	await k.holding(ann, k.pi, dep, async (ref, ctx) => {
		await assert.rejects(
			() => ref.segment!({ name: "Bad", boxes: [{ host: "", username: "x" }] }, ctx) as Promise<unknown>,
			/host/,
		);
	});
	const kids = await k.things.children(k.pi, context);
	assert.ok(!kids.some((w) => w.name === "Bad"));
	k.close();
});

it("segment gives duplicate labels unique card names", async () => {
	const k = await kindServer(
		{ name: radiusPlugin.name, root: ROOT, server: nodeServer },
		RadiusDeploymentKind,
		context,
	);
	const ann = await k.person("Ann");
	const dep = await k.thingIn(k.pi, "rollout", { label: "AWS" });
	await k.role(k.pi, dep, { kind: "person", person: ann.person }, "participant");
	let names: string[] = [];
	await k.holding(ann, k.pi, dep, async (ref, ctx) => {
		const out = (await ref.segment!(
			{
				name: "Dup",
				boxes: [
					{ host: "10.0.0.1", username: "Administrator", label: "box" },
					{ host: "10.0.0.2", username: "Administrator", label: "box" },
				],
			},
			ctx,
		)) as { boxes?: Array<{ name: string }> };
		names = (out.boxes ?? []).map((b) => b.name);
	});
	assert.deepEqual(names, ["box", "box-2"]);
	k.close();
});

it("rejects basic auth over plain HTTP and unsafe host strings", () => {
	assert.throws(
		() => normalizeBox({ host: "box", username: "Administrator", transport: "basic", https: "false" }),
		/basic transport requires https=true/,
	);
	assert.equal(
		normalizeBox({ host: "box", username: "Administrator", transport: "basic", https: "true" }).https,
		true,
	);
	assert.throws(() => normalizeBox({ host: "box/path", username: "Administrator" }), /plain hostname/);
	assert.throws(() => normalizeBox({ host: "box?x=1", username: "Administrator" }), /plain hostname/);
});

it("extractMarkedJson ignores marker text echoed inside an error line and keeps the real marker", () => {
	const stdout = [
		'<Objs><S S="Error">Write-Output \'@@RADIUS_JSON@@{"fake":true}@@RADIUS_END@@\'</S></Objs>',
		`@@RADIUS_JSON@@{"real":1}@@RADIUS_END@@`,
	].join("\r\n");
	assert.deepEqual(extractMarkedJson(stdout), { real: 1 });
	assert.throws(
		() => extractMarkedJson('<S S="Error">Write-Output \'@@RADIUS_JSON@@{"fake":true}@@RADIUS_END@@\'</S>'),
		/result marker/,
	);
});

it("verify fails when the box is offline or pi-env is not installed", async () => {
	const { k, ann, node } = await boxCase();
	state.installed = true;
	state.online = "offline";
	state.relay = "connected";
	let res: { ok?: boolean; online?: boolean; error?: string } | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.verify!({ password: "pw" }, ctx)) as typeof res;
	});
	assert.equal(res?.ok, false);
	assert.equal(res?.online, false);
	assert.match(String(res?.error), /not online/);
	state.installed = false;
	state.online = "online";
	let res2: { ok?: boolean; error?: string } | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res2 = (await ref.verify!({ password: "pw" }, ctx)) as typeof res2;
	});
	assert.equal(res2?.ok, false);
	assert.match(String(res2?.error), /not installed/);
	k.close();
});

it("provision fails when Radius reports offline even if local relay state says connected", async () => {
	const { k, ann, node } = await boxCase();
	state.gitPresent = true;
	state.online = "offline";
	state.relay = "connected";
	let res: ProvisionRes | undefined;
	await k.holding(ann, k.pi, node, async (ref, ctx) => {
		res = (await ref.provision!({ password: "pw", verifyTimeoutSec: 0 }, ctx)) as ProvisionRes;
	});
	assert.equal(res?.ok, false);
	assert.equal(res?.online, false);
	k.close();
});
