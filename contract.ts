// The Radius provisioning plugin: remote Windows boxes to enroll in Radius over WinRM, a quiet workspace kind to segment them,
// and a deployment batch kind that can create a workspace and provision many boxes.
import {
	arr,
	editor,
	int,
	method,
	obj,
	oneOf,
	opt,
	participant,
	str,
	unknown,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { radiusPlugin } from "./plugin.ts";

/** The box view. */
export const RadiusBoxView = radiusPlugin.view("box");
/** The deployment view. */
export const RadiusDeploymentView = radiusPlugin.view("deployment");
/** The Radius workspace view. */
export const RadiusWorkspaceView = radiusPlugin.view("workspace");

/** A quiet workspace kind for Radius machines: only its own things show (no inherited machines/things). */
export const RadiusWorkspace = radiusPlugin.workspace("workspace", {
	leaf: false,
	make: { atLeast: editor, for: "people" },
	input: obj({ label: opt(str({ max: 120 })) }),
	showsThings: false,
});

/** The non-secret fields shared by box input, segment boxes and batch targets. */
const BoxFields = {
	host: str({ min: 1, max: 253 }),
	username: str({ min: 1, max: 200 }),
	domain: opt(str({ max: 120 })),
	port: opt(str({ pattern: "^[0-9]{2,5}$" })),
	https: opt(oneOf("true", "false")),
	transport: opt(oneOf("ntlm", "basic", "kerberos")),
	label: opt(str({ max: 120 })),
};

/** Input for one box card: no password is stored — passwords are supplied only to methods. */
export const BoxInput = obj(BoxFields);

/** A target for a batch deployment: box fields plus the password and install options. */
export const ProvisionTarget = obj({
	...BoxFields,
	password: str({ min: 1, max: 500 }),
	name: opt(str({ min: 1, max: 120 })),
	serverId: opt(str({ max: 64 })),
	installGit: opt(oneOf("true", "false")),
	serviceAccount: opt(oneOf("auto", "user", "system")),
	verifyTimeoutSec: opt(int({ min: 0, max: 180 })),
	timeoutSec: opt(int({ min: 5, max: 600 })),
});

/** A remote Windows box (card). Its state has no secrets. */
export const RadiusBoxKind = radiusPlugin.thing("box", {
	version: 1,
	make: { atLeast: editor },
	state: {
		host: str(),
		username: str(),
		domain: str(),
		port: str(),
		https: str(),
		transport: str(),
		label: str(),
	},
	input: BoxInput,
	methods: {
		/** Check WinRM reachability, OS, user/domain, admin, Git Bash and pi-env state. Needs the password only for this call. */
		inspect: method(
			obj({ password: str({ min: 1, max: 500 }), timeoutSec: opt(int({ min: 5, max: 600 })) }),
			unknown(),
		),
		/** Ensure Git Bash, mint a Radius enrollment code, install pi-env, make its service persistent (auto/user/system/login-aware) and verify online. */
		provision: method(
			obj({
				password: str({ min: 1, max: 500 }),
				name: opt(str({ min: 1, max: 120 })),
				serverId: opt(str({ max: 64 })),
				installGit: opt(oneOf("true", "false")),
				serviceAccount: opt(oneOf("auto", "user", "system")),
				verifyTimeoutSec: opt(int({ min: 0, max: 180 })),
				timeoutSec: opt(int({ min: 5, max: 600 })),
			}),
			unknown(),
		),
		/** Check the current state of the box and whether its Radius server id (saved or given) is online. */
		verify: method(
			obj({
				password: str({ min: 1, max: 500 }),
				serverId: opt(str({ max: 64 })),
				timeoutSec: opt(int({ min: 5, max: 600 })),
			}),
			unknown(),
		),
		/** The last stored provisioning/inspection result for this box (never includes a password). */
		result: method(obj({}), unknown()),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["host", "username", "domain", "port", "https", "transport", "label", "result"],
			atLeast: viewer,
		},
		operate: {
			label: messages.message("tickOperate"),
			gives: ["read", "inspect", "provision", "verify"],
			atLeast: participant,
		},
	},
});

/** A deployment card: batch provisioning and Radius workspace segmentation. */
export const RadiusDeploymentKind = radiusPlugin.thing("deployment", {
	version: 1,
	make: { atLeast: editor },
	state: { label: str() },
	input: obj({ label: opt(str({ max: 120 })) }),
	methods: {
		/** Make a quiet Radius workspace and put only the given box cards inside it (no inherited things). */
		segment: method(obj({ name: str({ min: 1, max: 100 }), boxes: arr(BoxInput) }), unknown()),
		/** Make a quiet Radius workspace, add a box card per target, then provision every target (passwords are method-only). */
		provision: method(obj({ workspaceName: str({ min: 1, max: 100 }), boxes: arr(ProvisionTarget) }), unknown()),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["label"], atLeast: viewer },
		operate: {
			label: messages.message("tickOperate"),
			gives: ["read", "segment", "provision"],
			atLeast: participant,
		},
	},
});
