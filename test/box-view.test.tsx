// hyp-radius box view on page stand-ins: shows config, password stays in the form only, Inspect / Install Radius / Verify
// call the tick methods and render results; Read alone hides the action controls.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { RadiusBoxKind, RadiusBoxView } from "../contract.ts";
import web, { parseBoxesDetailed, passwordLines } from "../web.tsx";

const pi = ids.workspace("pi");
const box = ids.thing("b1", RadiusBoxKind);
const seen: Array<{ method: string; password: string }> = [];

function Page() {
	return <PageView current page={usePageView()} />;
}

let page: PageStandIns;
beforeEach(async () => {
	seen.length = 0;
	const host = standInValue<string>("44.197.31.152");
	const username = standInValue<string>("Administrator");
	const domain = standInValue<string>("CORP");
	const port = standInValue<string>("5985");
	const https = standInValue<string>("false");
	const transport = standInValue<string>("ntlm");
	const label = standInValue<string>("AWS Windows Server 2022");
	page = await pageStandIns(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				things: [
					{ thing: box, kind: RadiusBoxKind.name, name: "AWS Windows Server 2022", ticks: ["read", "operate"] },
				],
			},
			serve: [
				standIn(RadiusBoxKind, ({ self }) => ({
					host: () => host.watch(self),
					username: () => username.watch(self),
					domain: () => domain.watch(self),
					port: () => port.watch(self),
					https: () => https.watch(self),
					transport: () => transport.watch(self),
					label: () => label.watch(self),
					inspect: async ({ password }: { password: string }) => {
						seen.push({ method: "inspect", password });
						return { ok: true, host: "44.197.31.152", hostname: "EC2AMAZ-TEST", gitBash: null };
					},
					provision: async ({ password }: { password: string }) => {
						seen.push({ method: "provision", password });
						return { ok: true, host: "44.197.31.152", online: true, serverId: "s-1", serviceMode: "system" };
					},
					verify: async ({ password }: { password: string }) => {
						seen.push({ method: "verify", password });
						return { ok: true, host: "44.197.31.152", online: true, serverId: "s-1" };
					},
					result: async () => ({ kind: "inspect", ok: true, hostname: "EC2AMAZ-TEST" }),
				})),
			],
			builtIns: ["things", "transcript", "mentions", "preferences"],
			facets: [{ name: "hyp.radius", facet: web }],
			address: `/w/${pi}/t/${box}?view=${RadiusBoxView}`,
		},
		context,
	);
	page.render(<Page />);
});
afterEach(() => page.close(context));

it("loads the stored result on open", async () => {
	await page.screen.findByText(/EC2AMAZ-TEST/);
	assert.equal((await page.screen.findByText("Last result")) !== null, true);
	assert.deepEqual(page.errors, []);
});

it("shows the box configuration and last result; actions require a password", async () => {
	await page.screen.findByText("AWS Windows Server 2022");
	await page.screen.findByText("44.197.31.152");
	await page.screen.findByText("CORP\\Administrator");
	await page.screen.findByText("http · 5985 · ntlm");
	await page.screen.findByText(/EC2AMAZ-TEST/);
	const inspect = (await page.screen.findByRole("button", { name: "Inspect" })) as HTMLButtonElement;
	const provision = (await page.screen.findByRole("button", { name: "Install Radius" })) as HTMLButtonElement;
	assert.equal(inspect.disabled, true);
	assert.equal(provision.disabled, true);
	const password = await page.screen.findByPlaceholderText("used for this call only; never stored");
	await page.user.type(password, "s3cret!");
	await waitFor(() => assert.equal(inspect.disabled, false));
	await page.user.click(inspect);
	await waitFor(() => assert.equal(seen.length, 1));
	assert.deepEqual(seen, [{ method: "inspect", password: "s3cret!" }]);
	await page.user.click(provision);
	await page.screen.findByText(/"serverId": "s-1"/);
	assert.deepEqual(seen[1], { method: "provision", password: "s3cret!" });
	await page.user.click(await page.screen.findByRole("button", { name: "Verify" }));
	await waitFor(() => assert.equal(seen.length, 3));
	assert.deepEqual(seen[2], { method: "verify", password: "s3cret!" });
	assert.deepEqual(page.errors, []);
});

it("reports malformed deployment lines and preserves password spaces when pairing", () => {
	const parsed = parseBoxesDetailed("h1,u1,corp,one\n\nmissing-user\nh2,u2");
	assert.deepEqual(parsed.boxes, [
		{ host: "h1", username: "u1", domain: "corp", label: "one" },
		{ host: "h2", username: "u2" },
	]);
	assert.deepEqual(parsed.invalidLines, [3]);
	assert.deepEqual(passwordLines(" p w \n\nsecond\n"), [" p w ", "second"]);
});

it("with Read alone, shows the box but hides inspect/provision/verify and the password field", async () => {
	page.behavior.setTicks(box, ["read"]);
	await page.screen.findByText("You can see this box but not operate on it.");
	await waitFor(() => assert.ok(page.screen.queryByPlaceholderText("used for this call only; never stored") === null));
	assert.equal(page.screen.queryByRole("button", { name: "Inspect" }), null);
	assert.equal(page.screen.queryByRole("button", { name: "Install Radius" }), null);
	assert.deepEqual(page.errors, []);
});
