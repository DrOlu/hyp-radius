// Core of hyp-radius: validate box configs, build the PowerShell for inspection/Git-Bash bootstrap/Radius install/service
// persistence, run it through WinRM (winrm_helper.py), generate one-time enrollment codes through Radius's owner access,
// verify the machine online, and report results without ever retaining or echoing a password.
import { spawn } from "node:child_process";
import { pluginFile } from "@earendil-works/chord/plugins";

export type BoxTransport = "ntlm" | "basic" | "kerberos";
export type ServiceAccountMode = "auto" | "user" | "system";

export type BoxConfig = {
	host: string;
	username: string;
	domain?: string;
	port?: string | number;
	https?: string | boolean;
	transport?: string;
	label?: string;
};

export type NormalizedBox = {
	host: string;
	username: string;
	domain: string;
	port: number;
	https: boolean;
	transport: BoxTransport;
	label: string;
};

export type WinrmTarget = {
	host: string;
	port: number;
	https: boolean;
	username: string;
	password: string;
	transport: BoxTransport;
};

export type WinrmResult = { stdout: string; stderr: string; statusCode: number };
export type WinrmRunner = (target: WinrmTarget, script: string, timeoutSec: number) => Promise<WinrmResult>;

export type Enrollment = {
	code: string;
	gateway: string;
	expires_at?: string;
	server_id?: string;
	install: { sh?: string; ps1: string };
};

export type ListedMachine = {
	serverId: string;
	name?: string;
	status: "online" | "offline" | "unknown";
	lastSeenAt?: string;
};

export type RadiusProvider = {
	enroll(args: { name?: string; serverId?: string }): Promise<Enrollment>;
	listMachines(): Promise<ListedMachine[]>;
};

export type Inspection = {
	ok: boolean;
	error?: string;
	host: string;
	hostname?: string;
	os?: string;
	whoami?: string;
	domain?: string;
	user?: string;
	isAdmin?: boolean;
	gitBash?: string | null;
	localAppData?: string;
	piEnvPath?: string;
	piEnvInstalled?: boolean;
	piEnvVersion?: string;
	piEnvServerId?: string;
	piEnvRelay?: string;
	piEnvProcessCount?: number;
	taskState?: string | null;
	statusRaw?: string;
};

export type ProvisionResult = {
	ok: boolean;
	host: string;
	hostname?: string;
	serverId?: string;
	online?: boolean;
	relay?: string;
	serviceMode?: string;
	gitInstalled?: boolean;
	gitBash?: string | null;
	version?: string;
	taskState?: string | null;
	taskError?: string;
	error?: string;
};

export type VerifyResult = {
	ok: boolean;
	host: string;
	hostname?: string;
	serverId?: string;
	online?: boolean;
	relay?: string;
	piEnvInstalled?: boolean;
	version?: string;
	taskState?: string | null;
	gitBash?: string | null;
	error?: string;
};

export type ProvisionOptions = {
	name?: string;
	serverId?: string;
	installGit?: boolean;
	serviceAccount?: ServiceAccountMode;
	verifyTimeoutSec?: number;
	timeoutSec?: number;
};

function helperFile(): string {
	return pluginFile("winrm_helper.py");
}
const MARK = "@@RADIUS_JSON@@";
const END = "@@RADIUS_END@@";

let winrmOverride: WinrmRunner | undefined;
let providerOverride: RadiusProvider | undefined;
let sleepOverride: ((ms: number) => Promise<void>) | undefined;

/** Tests: replace the WinRM runner (undefined restores the real helper). */
export function setWinrmForTests(runner: WinrmRunner | undefined): void {
	winrmOverride = runner;
}

/** Tests: replace the Radius access provider (undefined restores the real one). */
export function setRadiusProviderForTests(provider: RadiusProvider | undefined): void {
	providerOverride = provider;
}

/** Tests: replace the poll sleep (undefined restores setTimeout). */
export function setSleepForTests(fn: ((ms: number) => Promise<void>) | undefined): void {
	sleepOverride = fn;
}

/** The Radius provider used by core when the server didn't pass a test override. */
export function overriddenProvider(): RadiusProvider | undefined {
	return providerOverride;
}

/** Tests may preload the WinRM override. */
export function overriddenWinrm(): WinrmRunner | undefined {
	return winrmOverride;
}

function sleep(ms: number): Promise<void> {
	if (sleepOverride !== undefined) return sleepOverride(ms);
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripControls(value: string): string {
	let out = "";
	for (const ch of value) {
		const code = ch.charCodeAt(0);
		out += code < 32 || code === 127 ? " " : ch;
	}
	return out;
}

/** Normalize and validate a box config (non-secret). */
export function normalizeBox(input: BoxConfig): NormalizedBox {
	const host = stripControls(String(input.host ?? "")).trim();
	const username = stripControls(String(input.username ?? "")).trim();
	if (host === "") throw new Error("host is required");
	if (/[\s/\\?#@:]/.test(host)) throw new Error("host must be a plain hostname or IPv4 address");
	if (username === "") throw new Error("username is required");
	const https =
		String(input.https ?? "false")
			.trim()
			.toLowerCase() === "true";
	const rawPort = String(input.port ?? "").trim();
	if (rawPort !== "" && !/^[0-9]+$/.test(rawPort)) throw new Error("port must be an integer 1-65535");
	const port = rawPort === "" ? (https ? 5986 : 5985) : Number(rawPort);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be 1-65535");
	const rawTransport = String(input.transport ?? "ntlm")
		.trim()
		.toLowerCase();
	if (rawTransport !== "ntlm" && rawTransport !== "basic" && rawTransport !== "kerberos") {
		throw new Error("transport must be ntlm, basic or kerberos");
	}
	if (rawTransport === "basic" && !https) {
		throw new Error("basic transport requires https=true (credentials must not cross plain HTTP)");
	}
	return {
		host,
		username,
		domain: stripControls(String(input.domain ?? "")).trim(),
		port,
		https,
		transport: rawTransport,
		label: stripControls(String(input.label ?? "")).trim() || host,
	};
}

/** Qualify a username with a NetBIOS domain when it is not already domain-qualified or a UPN. */
export function winrmUsername(username: string, domain: string): string {
	const u = username.trim();
	const d = domain.trim();
	if (d === "" || u.includes("\\") || u.includes("@")) return u;
	return `${d}\\${u}`;
}

/** Quote a value for a single-quoted PowerShell string literal. */
export function psQuote(value: string): string {
	return `'${String(value).replaceAll("'", "''")}'`;
}

/** Extract a marked JSON object printed as its own output line from PowerShell (ignores marker text echoed inside errors). */
export function extractMarkedJson(stdout: string): unknown {
	const lines = String(stdout ?? "").split(/\r?\n/);
	let at = -1;
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		if ((lines[i] ?? "").trimStart().startsWith(MARK)) {
			at = i;
			break;
		}
	}
	if (at < 0) throw new Error("WinRM output did not contain a result marker");
	let text = (lines[at] ?? "").trimStart().slice(MARK.length);
	const endOnLine = text.indexOf(END);
	if (endOnLine >= 0) {
		text = text.slice(0, endOnLine);
	} else {
		const rest: string[] = [text];
		let closed = false;
		for (let j = at + 1; j < lines.length; j += 1) {
			const line = lines[j] ?? "";
			const end = line.indexOf(END);
			if (end >= 0) {
				rest.push(line.slice(0, end));
				closed = true;
				break;
			}
			rest.push(line);
		}
		if (!closed) throw new Error("WinRM output did not contain an end marker");
		text = rest.join("\n");
	}
	try {
		return JSON.parse(text.trim()) as unknown;
	} catch (e) {
		throw new Error(`could not parse WinRM JSON result: ${e instanceof Error ? e.message : String(e)}`);
	}
}

/** Parse the last JSON object embedded in text (e.g. pi-env status, which may have profile noise before it). */
export function parseEmbeddedJson(text: string | undefined): Record<string, unknown> | undefined {
	if (text === undefined) return undefined;
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	try {
		const v = JSON.parse(text.slice(start, end + 1)) as unknown;
		return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function marked(value: unknown): string {
	return `Write-Output ('${MARK}' + (${value} | ConvertTo-Json -Depth 8 -Compress) + '${END}')`;
}

/** PowerShell: inspect a Windows box (OS, user/domain, admin, Git Bash, pi-env and its scheduled task). */
export function inspectScript(): string {
	return [
		"$ErrorActionPreference = 'SilentlyContinue'",
		"$isAdmin = $false",
		"try {",
		"  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
		"  $isAdmin = $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
		"} catch {}",
		"$bash = $null",
		"foreach ($candidate in @('C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe')) {",
		"  if (Test-Path $candidate) { $bash = $candidate; break }",
		"}",
		"$exe = Join-Path $env:LOCALAPPDATA 'Pi\\env\\bin\\pi-env.exe'",
		"$installed = Test-Path $exe",
		"$statusRaw = ''",
		"if ($installed) { $statusRaw = (& $exe status 2>$null | Out-String) }",
		"$task = Get-ScheduledTask -TaskName 'pi-env' -ErrorAction SilentlyContinue",
		"$taskState = $null",
		"if ($task) { $taskState = [string]$task.State }",
		"$os = ''",
		"try { $os = [string](Get-CimInstance Win32_OperatingSystem).Caption } catch {}",
		"$procCount = @(Get-Process -Name 'pi-env' -ErrorAction SilentlyContinue).Count",
		"$out = @{",
		"  hostname = [string]$env:COMPUTERNAME",
		"  os = $os",
		"  whoami = [string](whoami)",
		"  domain = [string]$env:USERDOMAIN",
		"  user = [string]$env:USERNAME",
		"  isAdmin = [bool]$isAdmin",
		"  gitBash = $bash",
		"  localAppData = [string]$env:LOCALAPPDATA",
		"  piEnvPath = [string]$exe",
		"  piEnvInstalled = [bool]$installed",
		"  piEnvStatusRaw = [string]$statusRaw",
		"  taskState = $taskState",
		"  piEnvProcessCount = [int]$procCount",
		"  powershell = [string]$PSVersionTable.PSVersion.ToString()",
		"}",
		marked("$out"),
	].join("\n");
}

/** PowerShell: ensure Git Bash exists, using Chocolatey if present, else the official Git for Windows installer. */
export function ensureGitScript(): string {
	return [
		"$ErrorActionPreference = 'SilentlyContinue'",
		"function Find-Bash {",
		"  foreach ($candidate in @('C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe')) {",
		"    if (Test-Path $candidate) { return $candidate }",
		"  }",
		"  return $null",
		"}",
		"$bash = Find-Bash",
		"$method = 'already'",
		"if ($null -eq $bash) {",
		"  $choco = Get-Command choco.exe -ErrorAction SilentlyContinue",
		"  if ($choco) {",
		"    try {",
		"      & $choco.Source install git.install -y --force --no-progress 2>&1 | Out-Null",
		"      $method = 'choco'",
		"    } catch { $method = 'choco-failed' }",
		"    $bash = Find-Bash",
		"  }",
		"}",
		"if ($null -eq $bash) {",
		"  try {",
		"    $rel = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest' -Headers @{ 'User-Agent' = 'hyp-radius' }",
		"    $asset = $rel.assets | Where-Object { $_.name -match '^Git-.*-64-bit\\.exe$' } | Select-Object -First 1",
		"    if ($asset) {",
		"      $tmp = Join-Path $env:TEMP 'hyp-radius-git-installer.exe'",
		"      Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $tmp",
		"      $verify = Get-AuthenticodeSignature $tmp",
		"      if ($verify.Status -ne 'Valid') { throw ('Git installer signature is not valid: ' + $verify.Status) }",
		"      $proc = Start-Process -FilePath $tmp -ArgumentList '/VERYSILENT', '/NORESTART', '/NOCANCEL', '/SP-', '/CLOSEAPPLICATIONS', '/RESTARTAPPLICATIONS' -Wait -PassThru",
		"      if ($proc.ExitCode -ne 0) { throw ('Git installer exited ' + $proc.ExitCode) }",
		"      Remove-Item $tmp -Force -ErrorAction SilentlyContinue",
		"      $method = 'direct'",
		"    }",
		"  } catch { $method = 'direct-failed'; Remove-Item $tmp -Force -ErrorAction SilentlyContinue }",
		"  $bash = Find-Bash",
		"}",
		"$out = @{ ok = ($null -ne $bash); gitBash = $bash; method = $method }",
		marked("$out"),
	].join("\n");
}

export type ProvisionScriptArgs = {
	enrollPs1: string;
	password: string;
	serviceAccount: ServiceAccountMode;
};

/** PowerShell: run the Radius enrollment installer, make pi-env persistent (user task, falling back to a SYSTEM wrapper), start it and report state. */
export function provisionScript(args: ProvisionScriptArgs): string {
	const mode = args.serviceAccount;
	const pw = psQuote(args.password);
	const safeEnroll = args.enrollPs1.replaceAll("'@", "'@ ");
	return [
		"$ErrorActionPreference = 'Continue'",
		"$installCmd = @'",
		safeEnroll,
		"'@",
		"$installOut = (& ([scriptblock]::Create($installCmd)) 2>&1 | Out-String)",
		"$exe = Join-Path $env:LOCALAPPDATA 'Pi\\env\\bin\\pi-env.exe'",
		"$localAppData = [string]$env:LOCALAPPDATA",
		"$taskName = 'pi-env'",
		"$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew",
		"$serviceMode = 'none'",
		"$taskError = ''",
		"try { Get-Process -Name 'pi-env' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1 } catch {}",
		"function Test-PiRunning { return (@(Get-Process -Name 'pi-env' -ErrorAction SilentlyContinue).Count -gt 0) }",
		"if (Test-Path $exe) {",
		`  $wantMode = '${mode}'`,
		"  if ($wantMode -ne 'system') {",
		"    try {",
		`      $pw = ${pw}`,
		'      $user = "$env:USERDOMAIN\\$env:USERNAME"',
		"      Register-ScheduledTask -TaskName $taskName -Action (New-ScheduledTaskAction -Execute $exe -Argument 'agent') -Trigger (New-ScheduledTaskTrigger -AtStartup) -User $user -Password $pw -RunLevel Highest -Settings $settings -Force -ErrorAction Stop | Out-Null",
		"      Start-Sleep -Seconds 1",
		"      Start-ScheduledTask -TaskName $taskName -ErrorAction Stop",
		"      Start-Sleep -Seconds 4",
		"      if (Test-PiRunning) { $serviceMode = 'user' } else { $taskError += 'user task did not start; ' }",
		"    } catch { $taskError += ('user task: ' + $_.Exception.Message + '; ') }",
		"  }",
		"  if ((-not (Test-PiRunning)) -and ($wantMode -ne 'user')) {",
		"    try {",
		"      $inner = '$env:LOCALAPPDATA = \"' + $localAppData + '\"; & \"' + $exe + '\" agent'",
		"      $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))",
		"      $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $enc)",
		"      $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
		"      Register-ScheduledTask -TaskName $taskName -Action $action -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null",
		"      Start-Sleep -Seconds 1",
		"      Start-ScheduledTask -TaskName $taskName -ErrorAction Stop",
		"      Start-Sleep -Seconds 5",
		"      if (Test-PiRunning) { $serviceMode = 'system' } else { $taskError += 'system task did not start; ' }",
		"    } catch { $taskError += ('system task: ' + $_.Exception.Message + '; ') }",
		"  }",
		"}",
		"$statusRaw = ''",
		"if (Test-Path $exe) { $statusRaw = (& $exe status 2>$null | Out-String) }",
		"$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
		"$taskState = $null",
		"if ($task) { $taskState = [string]$task.State }",
		"$tail = $installOut",
		"if ($tail.Length -gt 900) { $tail = $tail.Substring($tail.Length - 900) }",
		"$out = @{",
		"  installOut = [string]$tail",
		"  serviceMode = [string]$serviceMode",
		"  taskError = [string]$taskError",
		"  taskState = $taskState",
		"  piEnvPath = [string]$exe",
		"  piEnvInstalled = [bool](Test-Path $exe)",
		"  piEnvStatusRaw = [string]$statusRaw",
		"  piEnvProcessCount = [int]@(Get-Process -Name 'pi-env' -ErrorAction SilentlyContinue).Count",
		"}",
		marked("$out"),
	].join("\n");
}

function safeErrorText(text: string): string {
	const t = String(text ?? "")
		.replaceAll(/\r/g, "")
		.trim();
	return t.length > 300 ? t.slice(t.length - 300) : t;
}

function scrubSecret(text: string, secret: string): string {
	return secret === "" ? text : text.split(secret).join("[redacted]");
}

/** Run PowerShell on the Windows box via the Python WinRM helper (or the test override). */
export async function runWinrm(target: WinrmTarget, script: string, timeoutSec: number): Promise<WinrmResult> {
	const runner = winrmOverride;
	if (runner !== undefined) return runner(target, script, timeoutSec);
	const python = process.env.HYP_RADIUS_PYTHON ?? "python3";
	const payload = JSON.stringify({
		host: target.host,
		port: target.port,
		https: target.https,
		username: target.username,
		password: target.password,
		transport: target.transport,
		script,
		timeoutSec,
	});
	return new Promise<WinrmResult>((resolve, reject) => {
		const child = spawn(python, [helperFile()], { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			fn();
		};
		const scrub = (text: string) => scrubSecret(text, target.password);
		// The helper enforces the WinRM read timeout, but a wedged child process must not hold the call forever.
		const waitSec = Math.max(10, Math.min(900, Number.isFinite(timeoutSec) ? timeoutSec : 60));
		timer = setTimeout(
			() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// already gone
				}
				finish(() => reject(new Error(`WinRM helper timed out after ${String(waitSec)}s`)));
			},
			(waitSec + 30) * 1000,
		);
		child.stdout.on("data", (b: Buffer) => {
			out += b.toString("utf8");
		});
		child.stderr.on("data", (b: Buffer) => {
			err += b.toString("utf8");
		});
		child.on("error", (e) => finish(() => reject(new Error(`could not start WinRM helper: ${e.message}`))));
		child.on("close", () => {
			const text = out.trim();
			const start = text.indexOf("{");
			if (start < 0) {
				finish(() => reject(new Error(`WinRM helper failed: ${scrub(safeErrorText(err) || "no output")}`)));
				return;
			}
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(text.slice(start)) as Record<string, unknown>;
			} catch {
				finish(() => reject(new Error(`WinRM helper returned invalid JSON: ${scrub(safeErrorText(text))}`)));
				return;
			}
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				finish(() => reject(new Error("WinRM helper returned an unexpected result")));
				return;
			}
			if (parsed.ok !== true) {
				finish(() => reject(new Error(`WinRM failed: ${scrub(String(parsed.error ?? "unknown error"))}`)));
				return;
			}
			finish(() =>
				resolve({
					stdout: String(parsed.stdout ?? ""),
					stderr: String(parsed.stderr ?? ""),
					statusCode: Number(parsed.statusCode ?? 0),
				}),
			);
		});
		child.stdin.end(payload);
	});
}

function winrmTarget(box: NormalizedBox, password: string): WinrmTarget {
	return {
		host: box.host,
		port: box.port,
		https: box.https,
		username: winrmUsername(box.username, box.domain),
		password,
		transport: box.transport,
	};
}

/** Extract the relay state ("connected" etc.) from pi-env status JSON, string or object. */
export function relayState(status: Record<string, unknown> | undefined): string | undefined {
	if (!status) return undefined;
	const r = status.relay;
	if (typeof r === "string") return r;
	if (r !== null && typeof r === "object" && !Array.isArray(r)) {
		const s = (r as Record<string, unknown>).relay;
		if (typeof s === "string") return s;
	}
	return undefined;
}

/** Inspect a box (WinRM + PowerShell); never includes the password in the result. */
export async function inspectBox(boxInput: BoxConfig, password: string, timeoutSec = 60): Promise<Inspection> {
	let box: NormalizedBox;
	try {
		box = normalizeBox(boxInput);
	} catch (e) {
		return { ok: false, host: String(boxInput.host ?? ""), error: e instanceof Error ? e.message : String(e) };
	}
	try {
		const res = await runWinrm(winrmTarget(box, password), inspectScript(), timeoutSec);
		const raw = extractMarkedJson(res.stdout) as Record<string, unknown>;
		const statusRaw = String(raw.piEnvStatusRaw ?? "");
		const status = parseEmbeddedJson(statusRaw);
		const relay = relayState(status);
		return {
			ok: true,
			host: box.host,
			hostname: typeof raw.hostname === "string" ? raw.hostname : undefined,
			os: typeof raw.os === "string" ? raw.os : undefined,
			whoami: typeof raw.whoami === "string" ? raw.whoami : undefined,
			domain: typeof raw.domain === "string" ? raw.domain : undefined,
			user: typeof raw.user === "string" ? raw.user : undefined,
			isAdmin: raw.isAdmin === true,
			gitBash: typeof raw.gitBash === "string" && raw.gitBash !== "" ? raw.gitBash : null,
			localAppData: typeof raw.localAppData === "string" ? raw.localAppData : undefined,
			piEnvPath: typeof raw.piEnvPath === "string" ? raw.piEnvPath : undefined,
			piEnvInstalled: raw.piEnvInstalled === true,
			piEnvVersion: typeof status?.version === "string" ? status.version : undefined,
			piEnvServerId: typeof status?.serverId === "string" ? status.serverId : undefined,
			piEnvRelay: relay,
			piEnvProcessCount: typeof raw.piEnvProcessCount === "number" ? raw.piEnvProcessCount : 0,
			taskState: typeof raw.taskState === "string" ? raw.taskState : null,
			statusRaw,
		};
	} catch (e) {
		return { ok: false, host: box.host, error: e instanceof Error ? e.message : String(e) };
	}
}

/** Ensure Git Bash is installed on the box; answers the resulting bash path. */
export async function ensureGitBash(
	boxInput: BoxConfig,
	password: string,
	timeoutSec = 300,
): Promise<{ ok: boolean; gitBash?: string | null; method?: string; error?: string }> {
	let box: NormalizedBox;
	try {
		box = normalizeBox(boxInput);
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
	try {
		const res = await runWinrm(winrmTarget(box, password), ensureGitScript(), timeoutSec);
		const raw = extractMarkedJson(res.stdout) as Record<string, unknown>;
		return {
			ok: raw.ok === true,
			gitBash: typeof raw.gitBash === "string" && raw.gitBash !== "" ? raw.gitBash : null,
			method: typeof raw.method === "string" ? raw.method : undefined,
		};
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/** Verify a box: inspect it and, where possible, check its Radius machine status via the provider. */
export async function verifyBox(
	boxInput: BoxConfig,
	password: string,
	opts: { serverId?: string; timeoutSec?: number } = {},
	provider?: RadiusProvider,
): Promise<VerifyResult> {
	const insp = await inspectBox(boxInput, password, opts.timeoutSec ?? 60);
	if (!insp.ok) return { ok: false, host: insp.host, error: insp.error };
	const requestedServerId = String(opts.serverId ?? "").trim();
	const serverId = requestedServerId !== "" ? requestedServerId : insp.piEnvServerId || "";
	let online: boolean | undefined;
	let listError: string | undefined;
	const p = provider ?? providerOverride;
	if (p !== undefined) {
		try {
			const machines = await p.listMachines();
			const hit = serverId === "" ? undefined : machines.find((m) => m.serverId === serverId);
			if (hit !== undefined) online = hit.status === "online";
			else if (serverId !== "") online = false;
		} catch (e) {
			listError = e instanceof Error ? e.message : String(e);
		}
	}
	// A failed Radius list is an unknown online state, not the local relay's optimistic guess.
	if (online === undefined && listError === undefined) online = insp.piEnvRelay === "connected";
	const ok = insp.piEnvInstalled === true && online === true && listError === undefined;
	return {
		ok,
		host: insp.host,
		hostname: insp.hostname,
		serverId: serverId || undefined,
		online,
		relay: insp.piEnvRelay,
		piEnvInstalled: insp.piEnvInstalled,
		version: insp.piEnvVersion,
		taskState: insp.taskState,
		gitBash: insp.gitBash,
		error:
			listError !== undefined
				? `Radius list failed: ${listError}`
				: insp.piEnvInstalled !== true
					? "pi-env is not installed on the box"
					: online !== true
						? "pi-env is installed but not online"
						: undefined,
	};
}

/** Full provisioning: inspect, Git Bash if missing, Radius enrollment, install, persistent service (enterprise-aware) and online verification. */
export async function provisionBox(
	boxInput: BoxConfig,
	password: string,
	opts: ProvisionOptions = {},
	provider?: RadiusProvider,
): Promise<ProvisionResult> {
	let box: NormalizedBox;
	try {
		box = normalizeBox(boxInput);
	} catch (e) {
		return { ok: false, host: String(boxInput.host ?? ""), error: e instanceof Error ? e.message : String(e) };
	}
	const inspectTimeout = opts.timeoutSec ?? 60;
	let insp = await inspectBox(box, password, inspectTimeout);
	if (!insp.ok) return { ok: false, host: box.host, error: insp.error };
	let gitInstalled = false;
	if (insp.gitBash === null || insp.gitBash === undefined) {
		if (opts.installGit === false) {
			return {
				ok: false,
				host: box.host,
				hostname: insp.hostname,
				error: "Git Bash is missing on the box (or set installGit=true)",
			};
		}
		const git = await ensureGitBash(box, password, opts.timeoutSec ?? 300);
		if (!git.ok)
			return {
				ok: false,
				host: box.host,
				hostname: insp.hostname,
				error: `Git Bash install failed: ${git.error ?? "unknown error"}`,
			};
		gitInstalled = true;
		insp = await inspectBox(box, password, inspectTimeout);
		if (!insp.ok) return { ok: false, host: box.host, hostname: insp.hostname, error: insp.error };
		if (insp.gitBash === null || insp.gitBash === undefined) {
			return { ok: false, host: box.host, hostname: insp.hostname, error: "Git Bash still missing after install" };
		}
	}
	const p = provider ?? providerOverride;
	if (p === undefined) {
		return {
			ok: false,
			host: box.host,
			hostname: insp.hostname,
			error: "Radius is not available to this Pi (sign in at Global → Radius)",
		};
	}
	let enrollment: Enrollment;
	try {
		enrollment = await p.enroll({ name: opts.name ?? box.label ?? box.host, serverId: opts.serverId });
	} catch (e) {
		return {
			ok: false,
			host: box.host,
			hostname: insp.hostname,
			error: `Radius enrollment failed: ${e instanceof Error ? e.message : String(e)}`,
		};
	}
	if (
		enrollment === undefined ||
		enrollment.install === undefined ||
		typeof enrollment.install.ps1 !== "string" ||
		enrollment.install.ps1 === ""
	) {
		return {
			ok: false,
			host: box.host,
			hostname: insp.hostname,
			error: "Radius enrollment answer had no install.ps1",
		};
	}
	const script = provisionScript({
		enrollPs1: enrollment.install.ps1,
		password,
		serviceAccount: opts.serviceAccount ?? "auto",
	});
	let installRaw: Record<string, unknown>;
	try {
		const res = await runWinrm(winrmTarget(box, password), script, opts.timeoutSec ?? 300);
		installRaw = extractMarkedJson(res.stdout) as Record<string, unknown>;
	} catch (e) {
		return {
			ok: false,
			host: box.host,
			hostname: insp.hostname,
			error: `Radius install failed: ${e instanceof Error ? e.message : String(e)}`,
			gitInstalled,
			gitBash: insp.gitBash,
		};
	}
	const statusRaw = String(installRaw.piEnvStatusRaw ?? "");
	const status = parseEmbeddedJson(statusRaw);
	const relay = relayState(status);
	const serverId =
		(typeof status?.serverId === "string" && status.serverId) || enrollment.server_id || opts.serverId || undefined;
	const version = typeof status?.version === "string" ? status.version : undefined;
	const serviceMode = typeof installRaw.serviceMode === "string" ? installRaw.serviceMode : undefined;
	const taskState = typeof installRaw.taskState === "string" ? installRaw.taskState : null;
	const taskError =
		typeof installRaw.taskError === "string" && installRaw.taskError !== "" ? installRaw.taskError : undefined;
	const installed = installRaw.piEnvInstalled === true;
	let machineOnline: boolean | undefined;
	let radiusListError: string | undefined;
	if (installed && p !== undefined) {
		const deadline = Date.now() + Math.max(0, (opts.verifyTimeoutSec ?? 20) * 1000);
		do {
			try {
				const machines = await p.listMachines();
				if (serverId !== undefined) {
					const hit = machines.find((m) => m.serverId === serverId);
					machineOnline = hit !== undefined ? hit.status === "online" : false;
				} else if (status?.publicOrigin !== undefined) {
					machineOnline = relay === "connected";
				}
				radiusListError = undefined;
				if (machineOnline === true) break;
			} catch (e) {
				radiusListError = e instanceof Error ? e.message : String(e);
			}
			if (Date.now() >= deadline) break;
			await sleep(Math.min(2000, Math.max(250, deadline - Date.now())));
		} while (Date.now() <= deadline + 250);
	}
	const online = machineOnline ?? (radiusListError === undefined ? relay === "connected" : undefined);
	const ok = installed && online === true && radiusListError === undefined;
	return {
		ok,
		host: box.host,
		hostname: insp.hostname,
		serverId,
		online,
		relay,
		serviceMode,
		gitInstalled,
		gitBash: insp.gitBash,
		version,
		taskState,
		taskError,
		error:
			radiusListError !== undefined
				? `Radius list failed: ${radiusListError}`
				: ok === true
					? undefined
					: installed === false
						? "pi-env was not installed on the box"
						: "pi-env installed but not online yet",
	};
}
