import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import type { TestServer } from "@earendil-works/pi-roam/v1/testing";

export async function relay(server: TestServer, base: string) {
	const dir = join(server.userRoot, "test-address");
	await mkdir(dir);
	await writeFile(
		join(dir, "plugin.json"),
		JSON.stringify({
			name: "test.address",
			title: "Address",
			version: "1",
			description: "Test relay",
			default: "on",
		}),
	);
	await writeFile(
		join(dir, "server.ts"),
		`
 import {defineFacet} from "@earendil-works/pi-roam/v1";
 import {PublicAddresses} from "@earendil-works/pi-roam/v1/server";
 export default defineFacet((_,self)=>self.contribute(PublicAddresses,{kind:"relay",base:${JSON.stringify(base)},joinUrl:"https://invite.invalid"}));`,
	);
	await server.apply(ctx);
}
