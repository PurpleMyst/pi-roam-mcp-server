// Worker facet staged by push.test. The stock faux script emits either text or calls.
// Give it real mixed-content rounds, both kinds of onYield continuation and a tool barrier.
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import {
	CompactionTask,
	defineExtension,
	defineTask,
	fauxText,
	fauxThinking,
	GenerationTask,
	hook,
	hookTask,
	ToolTask,
	type YieldDecision,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

const decide = defineTask<boolean, { phase: "decide" }, YieldDecision>({
	name: "sample.rounds.decide",
	version: 1,
	initial: () => ({ phase: "decide" }),
	phases: {
		decide: (task, api, ctx) =>
			api.commit(
				() => ({
					status: "terminal",
					outcome: { status: "completed", result: task.input ? { continue: "One more step." } : {} },
				}),
				ctx,
			),
	},
	abort: (_task, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

export default defineFacet((_host, self) =>
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: "sample.rounds.model",
			tasks: [decide],
			hooks: [
				hook(CompactionTask, {
					beforeCompact() {
						return { kind: "summary", summary: "Earlier @Reviewer." };
					},
				}),
				hook(GenerationTask, {
					afterResponse(message) {
						const part = message.content[0];
						if (part?.type !== "toolCall") return;
						const { prose } = part.arguments;
						if (Array.isArray(prose))
							message.content.unshift(
								fauxThinking("hidden @Reviewer"),
								...prose.map((text) => fauxText(String(text))),
							);
					},
					onYield(message) {
						const part = message.content[0];
						if (part?.type !== "text") return;
						if (part.text.startsWith("Continuing")) return { kind: "continue", continue: "One more step." };
						return { kind: "tasks", tasks: [hookTask(decide, part.text.startsWith("Deciding"))] };
					},
				}),
				hook(ToolTask, {
					async afterTool(call, result) {
						const { gate } = call.arguments;
						if (typeof gate === "string") writeFileSync(`${gate}.held`, "");
						while (typeof gate === "string" && existsSync(gate)) await delay(20);
						return { ...result, output: [fauxText("private result @Reviewer")] };
					},
				}),
			],
		}),
	]),
);
