// The plugin's views: a Radius box card (inspect/provision/verify with a call-only password), a deployment card
// (workspace segmentation + batch provisioning), and a quiet Radius workspace board listing only its own boxes.
import { Button, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	BuildIcon,
	ComputerIcon,
	ErrorLine,
	GroupIcon,
	InputRow,
	type MakeProps,
	RowList,
	type ThingViewProps,
	thingPage,
	useAction,
	useLinks,
	useMakeState,
	useMessages,
	useThings,
	type WorkspaceViewProps,
	workspacePage,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import {
	RadiusBoxKind,
	RadiusBoxView,
	RadiusDeploymentKind,
	RadiusDeploymentView,
	RadiusWorkspace,
	RadiusWorkspaceView,
} from "./contract.ts";
import { messages } from "./messages.ts";

type BoxData = {
	host: string;
	username: string;
	domain: string;
	port: string;
	https: string;
	transport: string;
	label: string;
};

type ResultT = { ok?: boolean; error?: string; [k: string]: unknown };

export default defineFacet((_host, self) => {
	thingPage(self, RadiusBoxKind, {
		title: messages.message("boxKindTitle"),
		icon: ComputerIcon,
		make: { component: BoxMake },
		views: [
			{
				id: RadiusBoxView,
				title: messages.message("boxView"),
				area: "main",
				component: BoxScreen,
				read: ["host", "username", "domain", "port", "https", "transport", "label"],
			},
		],
	});
	thingPage(self, RadiusDeploymentKind, {
		title: messages.message("deployKindTitle"),
		icon: BuildIcon,
		make: { component: DeploymentMake },
		views: [
			{
				id: RadiusDeploymentView,
				title: messages.message("deployView"),
				area: "main",
				component: DeploymentScreen,
				read: ["label"],
			},
		],
	});
	workspacePage(self, RadiusWorkspace, {
		title: messages.message("workspaceTitle"),
		icon: GroupIcon,
		views: [{ id: RadiusWorkspaceView, title: messages.message("workspaceView"), component: WorkspaceBoard }],
	});
	self.contribute(Translations, messages.translations);
});

/** The make form of a Radius box: no password is collected or stored here. */
function BoxMake({
	onState,
	prefill,
}: MakeProps<{
	host: string;
	username: string;
	domain?: string;
	port?: string;
	https?: "true" | "false";
	transport?: "ntlm" | "basic" | "kerberos";
	label?: string;
}>) {
	const { t } = useMessages(messages);
	const [host, setHost] = useState(prefill?.host ?? "");
	const [username, setUsername] = useState(prefill?.username ?? "");
	const [domain, setDomain] = useState(prefill?.domain ?? "");
	const [port, setPort] = useState(prefill?.port ?? "");
	const [https, setHttps] = useState<string>(prefill?.https ?? "");
	const [transport, setTransport] = useState<string>(prefill?.transport ?? "");
	const [label, setLabel] = useState(prefill?.label ?? "");
	const h = host.trim();
	const u = username.trim();
	const httpsTrim = https.trim().toLowerCase();
	const httpsVal = httpsTrim === "true" ? ("true" as const) : httpsTrim === "false" ? ("false" as const) : undefined;
	const transTrim = transport.trim().toLowerCase();
	const transVal =
		transTrim === "ntlm" || transTrim === "basic" || transTrim === "kerberos"
			? (transTrim as "ntlm" | "basic" | "kerberos")
			: undefined;
	useMakeState(
		onState,
		() =>
			h === ""
				? { kind: "missing", line: t("boxMakeMissingHost") }
				: u === ""
					? { kind: "missing", line: t("boxMakeMissingUser") }
					: {
							kind: "ready",
							input: {
								host: h,
								username: u,
								...(domain.trim() !== "" ? { domain: domain.trim() } : {}),
								...(port.trim() !== "" ? { port: port.trim() } : {}),
								...(httpsVal !== undefined ? { https: httpsVal } : {}),
								...(transVal !== undefined ? { transport: transVal } : {}),
								...(label.trim() !== "" ? { label: label.trim() } : {}),
							},
						},
		[h, u, domain, port, label, t, httpsVal, transVal],
	);
	return (
		<RowList>
			<InputRow
				data={{ "data-radius-host": "" }}
				label={t("boxHost")}
				onChange={setHost}
				placeholder={t("boxHostPlaceholder")}
				value={host}
			/>
			<InputRow
				data={{ "data-radius-username": "" }}
				label={t("boxUsername")}
				onChange={setUsername}
				placeholder={t("boxUsernamePlaceholder")}
				value={username}
			/>
			<InputRow
				data={{ "data-radius-domain": "" }}
				label={t("boxDomain")}
				onChange={setDomain}
				placeholder={t("boxDomainPlaceholder")}
				value={domain}
			/>
			<InputRow
				data={{ "data-radius-port": "" }}
				label={t("boxPort")}
				onChange={setPort}
				placeholder={t("boxPortPlaceholder")}
				value={port}
			/>
			<InputRow
				data={{ "data-radius-https": "" }}
				label={t("boxHttps")}
				onChange={setHttps}
				placeholder={t("boxHttpsPlaceholder")}
				value={https}
			/>
			<InputRow
				data={{ "data-radius-transport": "" }}
				label={t("boxTransport")}
				onChange={setTransport}
				placeholder={t("boxTransportPlaceholder")}
				value={transport}
			/>
			<InputRow
				data={{ "data-radius-label": "" }}
				label={t("boxLabel")}
				onChange={setLabel}
				placeholder={t("boxLabelPlaceholder")}
				value={label}
			/>
		</RowList>
	);
}

/** One Radius box card: configuration, call-only password, Inspect / Install Radius / Verify and the last result. */
function BoxScreen({
	held,
}: ThingViewProps<typeof RadiusBoxKind, ["host", "username", "domain", "port", "https", "transport", "label"]>) {
	const d = held.data as unknown as BoxData;
	const operate = held.can.operate as unknown as
		| {
				inspect?: (args: { password: string; timeoutSec?: number }, ctx: unknown) => Promise<unknown>;
				provision?: (
					args: { password: string; serverId?: string; installGit?: string; serviceAccount?: string },
					ctx: unknown,
				) => Promise<unknown>;
				verify?: (args: { password: string }, ctx: unknown) => Promise<unknown>;
		  }
		| undefined;
	const action = useAction(held as never);
	const { t } = useMessages(messages);
	const [password, setPassword] = useState("");
	const [serverId, setServerId] = useState("");
	const [result, setResult] = useState<ResultT | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);

	const run = async (label: string, fn: (ctx: unknown) => Promise<unknown>) => {
		setBusy(label);
		setError(null);
		const r = await action.overlap(fn);
		setBusy(null);
		if (r.kind === "done") setResult((r.value ?? { ok: true }) as ResultT);
		else if (r.kind === "failed") setError(r.error);
	};

	const canOperate = operate !== undefined && password.trim() !== "";
	return (
		<Stack gap="small">
			<Text data-box-label>{d.label || d.host || t("boxUnnamed")}</Text>
			<Text data-box-host>{d.host}</Text>
			<Text data-box-user>{[d.domain, d.username].filter(Boolean).join("\\")}</Text>
			<Text data-box-port>
				{d.https === "true" ? "https" : "http"} · {d.port || (d.https === "true" ? "5986" : "5985")} ·{" "}
				{d.transport || "ntlm"}
			</Text>
			{operate === undefined ? (
				<Text data-box-no-operate>{t("boxNoOperate")}</Text>
			) : (
				<Stack gap="small">
					<input
						data-box-password
						placeholder={t("boxPasswordPlaceholder")}
						type="password"
						value={password}
						onChange={(e) => setPassword(e.currentTarget.value)}
					/>
					<input
						data-box-server-id
						placeholder={t("boxServerIdPlaceholder")}
						value={serverId}
						onChange={(e) => setServerId(e.currentTarget.value)}
					/>
					<Stack direction="row" gap="small">
						<Button
							data-box-inspect
							disabled={!canOperate}
							pending={busy === "inspect"}
							onClick={() =>
								void run("inspect", (ctx) =>
									operate.inspect ? operate.inspect({ password, timeoutSec: 90 }, ctx) : Promise.resolve(null),
								)
							}
						>
							{t("boxInspect")}
						</Button>
						<Button
							data-box-provision
							disabled={!canOperate}
							pending={busy === "provision"}
							onClick={() =>
								void run("provision", (ctx) =>
									operate.provision
										? operate.provision(
												{
													password,
													serverId: serverId.trim() || undefined,
													installGit: "true",
													serviceAccount: "auto",
												},
												ctx,
											)
										: Promise.resolve(null),
								)
							}
						>
							{t("boxProvision")}
						</Button>
						<Button
							data-box-verify
							disabled={!canOperate}
							pending={busy === "verify"}
							onClick={() =>
								void run("verify", (ctx) =>
									operate.verify ? operate.verify({ password }, ctx) : Promise.resolve(null),
								)
							}
						>
							{t("boxVerify")}
						</Button>
					</Stack>
					{busy !== null && <Text data-box-busy>{t("boxBusy")}</Text>}
				</Stack>
			)}
			<ErrorLine text={error ?? action.error} />
			<Text>{t("boxResult")}</Text>
			{result === null ? (
				<Text data-box-no-result>{t("boxNoResult")}</Text>
			) : (
				<pre data-box-result>{JSON.stringify(result, null, 2)}</pre>
			)}
		</Stack>
	);
}

/** Deployment make: a label. */
function DeploymentMake({ onState, prefill }: MakeProps<{ label?: string }>) {
	const { t } = useMessages(messages);
	const [label, setLabel] = useState(prefill?.label ?? "");
	const l = label.trim();
	useMakeState(onState, () => ({ kind: "ready", input: l === "" ? {} : { label: l.slice(0, 120) } }), [l]);
	return (
		<RowList>
			<InputRow
				data={{ "data-radius-deploy-label": "" }}
				label={t("deployLabel")}
				onChange={setLabel}
				placeholder={t("deployLabelPlaceholder")}
				value={label}
			/>
		</RowList>
	);
}

type ParsedBox = { host: string; username: string; domain?: string; label?: string };

function parseBoxes(text: string): ParsedBox[] {
	const rows: ParsedBox[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line === "") continue;
		const parts = line.split(/[|,]/).map((p) => p.trim());
		const host = parts[0] ?? "";
		const username = parts[1] ?? "";
		if (host === "" || username === "") continue;
		const row: ParsedBox = { host, username };
		if (parts[2] !== undefined && parts[2] !== "") row.domain = parts[2];
		if (parts[3] !== undefined && parts[3] !== "") row.label = parts[3];
		rows.push(row);
	}
	return rows;
}

/** Deployment card: make a quiet Radius workspace, add box cards and optionally provision them all. */
function DeploymentScreen({ held }: ThingViewProps<typeof RadiusDeploymentKind, ["label"]>) {
	const operate = held.can.operate as unknown as
		| {
				segment?: (args: { name: string; boxes: ParsedBox[] }, ctx: unknown) => Promise<unknown>;
				provision?: (
					args: { workspaceName: string; boxes: Array<ParsedBox & { password: string }> },
					ctx: unknown,
				) => Promise<unknown>;
		  }
		| undefined;
	const action = useAction(held as never);
	const { t } = useMessages(messages);
	const [name, setName] = useState("");
	const [boxesText, setBoxesText] = useState("");
	const [passwordsText, setPasswordsText] = useState("");
	const [result, setResult] = useState<ResultT | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);

	const run = async (label: string, fn: (ctx: unknown) => Promise<unknown>) => {
		setBusy(label);
		setError(null);
		const r = await action.overlap(fn);
		setBusy(null);
		if (r.kind === "done") setResult((r.value ?? { ok: true }) as ResultT);
		else if (r.kind === "failed") setError(r.error);
	};

	if (operate === undefined) {
		return (
			<Stack gap="small">
				<Text data-deploy-label>{held.data.label || t("deployKindTitle")}</Text>
				<Text data-deploy-no-operate>{t("deployNoOperate")}</Text>
			</Stack>
		);
	}
	const boxes = parseBoxes(boxesText);
	const passwords = passwordsText.split("\n").map((p) => p.trim());
	const withPasswords = boxes.map((b, i) => ({ ...b, password: passwords[i] ?? "" }));
	const ready = name.trim() !== "" && boxes.length > 0;
	const provisionReady = ready && withPasswords.every((b) => b.password !== "");
	return (
		<Stack gap="small">
			<Text data-deploy-label>{held.data.label || t("deployKindTitle")}</Text>
			<input
				data-deploy-workspace
				placeholder={t("deployWorkspacePlaceholder")}
				value={name}
				onChange={(e) => setName(e.currentTarget.value)}
			/>
			<textarea
				data-deploy-boxes
				placeholder={t("deployBoxesPlaceholder")}
				rows={3}
				value={boxesText}
				onChange={(e) => setBoxesText(e.currentTarget.value)}
			/>
			<textarea
				data-deploy-passwords
				placeholder={t("deployPasswordsPlaceholder")}
				rows={2}
				value={passwordsText}
				onChange={(e) => setPasswordsText(e.currentTarget.value)}
			/>
			<Stack direction="row" gap="small">
				<Button
					data-deploy-segment
					disabled={!ready}
					pending={busy === "segment"}
					onClick={() =>
						void run("segment", (ctx) =>
							operate.segment ? operate.segment({ name: name.trim(), boxes }, ctx) : Promise.resolve(null),
						)
					}
				>
					{t("deploySegment")}
				</Button>
				<Button
					data-deploy-provision
					disabled={!provisionReady}
					pending={busy === "provision"}
					onClick={() =>
						void run("provision", (ctx) =>
							operate.provision
								? operate.provision({ workspaceName: name.trim(), boxes: withPasswords }, ctx)
								: Promise.resolve(null),
						)
					}
				>
					{t("deployProvision")}
				</Button>
			</Stack>
			{busy !== null && <Text data-deploy-busy>{t("boxBusy")}</Text>}
			<ErrorLine text={error ?? action.error} />
			{result !== null && <pre data-deploy-result>{JSON.stringify(result, null, 2)}</pre>}
		</Stack>
	);
}

/** The quiet Radius workspace's board: only its own box cards, each opening its box page. */
function WorkspaceBoard({ workspace }: WorkspaceViewProps) {
	const { t } = useMessages(messages);
	const boxes = useThings(workspace, { kind: RadiusBoxKind });
	const links = useLinks();
	if (boxes.kind === "unavailable") return <Text data-workspace-unavailable>{t("workspaceUnavailable")}</Text>;
	if (boxes.kind === "failed") return <ErrorLine text={boxes.error} />;
	if (boxes.kind === "loading") return <Text data-workspace-loading>{t("workspaceLoading")}</Text>;
	if (boxes.rows.length === 0) return <Text data-workspace-empty>{t("workspaceEmpty")}</Text>;
	return (
		<Stack gap="small" data-radius-workspace-board="">
			{boxes.rows.map((row) => (
				<a
					data-radius-workspace-box={row.thing}
					href={links.href({ kind: "thing", workspace, thing: row.thing })}
					key={row.thing}
				>
					{row.name}
				</a>
			))}
		</Stack>
	);
}
