// hyp-radius workspace board on page stand-ins: a quiet Radius workspace lists only its own box cards.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { RadiusBoxKind, RadiusWorkspace, RadiusWorkspaceView } from "../contract.ts";
import web from "../web.tsx";

const workspace = ids.workspace("w-aws");
const box = ids.thing("b1", RadiusBoxKind);

function Page() {
	return <PageView current page={usePageView()} />;
}

let page: PageStandIns;
beforeEach(async () => {
	page = await pageStandIns(
		{
			tree: {
				workspace,
				kind: ids.kind(RadiusWorkspace.name),
				name: "AWS-Radius",
				things: [{ thing: box, kind: RadiusBoxKind.name, name: "aws-server", ticks: ["read"] }],
			},
			serve: [],
			builtIns: ["things", "transcript", "mentions", "preferences"],
			facets: [{ name: "hyp.radius", facet: web }],
			address: `/w/${workspace}?view=${RadiusWorkspaceView}`,
		},
		context,
	);
	page.render(<Page />);
});
afterEach(() => page.close(context));

it("lists the workspace's Radius box cards as links", async () => {
	const link = await page.screen.findByRole("link", { name: "aws-server" });
	assert.ok(link.getAttribute("href")?.includes(box));
	assert.deepEqual(page.errors, []);
});

it("shows an empty message when the workspace has no boxes", async () => {
	page.behavior.setThings(workspace, []);
	await page.screen.findByText("No Radius boxes in this workspace yet.");
	assert.deepEqual(page.errors, []);
});
