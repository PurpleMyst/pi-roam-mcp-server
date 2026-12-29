// Human sends carry typed chips. Agent answers store only Markdown (pi:target-api §18).
import {
	BACKGROUND_CONTEXT,
	type Context,
	checkValue,
	contribute,
	defineFacet,
	NO_THING,
	type PersonId,
	ShareList,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { conversationKey, inputAuthor, inputMentions } from "@earendil-works/pi-roam/v1/harness";
import { PartyMention, type PartySubject } from "@earendil-works/pi-roam/v1/mentions";
import { ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import {
	type CommitObservation,
	type Cursor,
	defineExtension,
	type EntryRecord,
	GenerationTask,
	hook,
	type RunEndApi,
	type RunSummary,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { answerText, MentionFeed, type Report } from "./mentions.ts";
import { roamMcp } from "./plugin.ts";

function personOf({ type, subject }: { type: string; subject: unknown }) {
	// Chat chips, unlike expanded inputs, can still contain unchecked wire subjects.
	if (type !== PartyMention.name || checkValue(PartyMention.subject, subject) !== undefined) return;
	const party = subject as PartySubject;
	return party.kind === "person" ? party.person : undefined;
}

function message(entry: EntryRecord): Report | undefined {
	const chat = ChatEntry.is(entry) ? entry.data : undefined;
	const mentions = chat?.mentions ?? inputMentions(entry);
	if (!mentions.length) return;
	const author = chat?.author ?? inputAuthor(entry);
	if (author?.kind !== "person") return;
	const people = new Set<PersonId>();
	for (const mention of mentions) {
		const person = personOf(mention);
		if (person && person !== author.person) people.add(person);
	}
	if (!people.size) return;
	return {
		people: [...people],
		actor: author.person,
		conversation: conversationKey(entry.conversationId),
		entry: String(entry.id),
	};
}

async function answerReport(
	{ host, session }: WorkerRuntime,
	end: RunSummary,
	api: RunEndApi,
	context: Context,
): Promise<Report | undefined> {
	const reply = (await api.entry(end.answer, context))?.model?.[0];
	if (reply?.role !== "assistant" || reply.stopReason !== "stop") return;
	const answer = answerText(reply);
	if (!answer.includes("@")) return;

	// The transcript resolves the newest matching input label first, then the session’s ShareList.
	// Read its initial window plus this run, including any steers, not the entire conversation.
	const known = new Map<string, PersonId | undefined>();
	const senders = new Set<PersonId>();
	let cursor: Cursor | undefined;
	do {
		const page = await api.entries({ maxEntryId: end.answer }, 50, cursor, context);
		for (const entry of page.items) {
			const author = inputAuthor(entry);
			if (entry.id >= end.first && author?.kind === "person") senders.add(author.person);
			for (const mention of inputMentions(entry).toReversed()) {
				if (!known.has(mention.label)) known.set(mention.label, personOf(mention));
			}
		}
		cursor = (page.items.at(-1)?.id ?? 0) <= end.first ? undefined : page.next;
	} while (cursor);
	const rows = await host.root(
		async (ctx) => {
			const { list } = await ctx.get(ShareList, { workspace: session, thing: NO_THING });
			const watch = await list.watch(ctx);
			const rows = watch.value.rows;
			await watch.stop();
			return rows;
		},
		withAbortSignal(AbortSignal.timeout(10_000), context),
	);
	// Ambiguous names, other kinds and this run’s senders still mask shorter labels.
	const names = new Map<string, PersonId | undefined>();
	for (const { party, name } of rows) {
		if (party.kind === "person" && name && !known.has(name))
			names.set(name, names.has(name) ? undefined : party.person);
	}
	const labels = [];
	for (const [label, person] of [...known, ...names]) {
		if (answer.includes(`@${label}`)) labels.push(person && !senders.has(person) ? { label, person } : { label });
	}
	if (labels.some((row) => row.person))
		return { answer, labels, conversation: conversationKey(api.conversationId), entry: String(end.answer) };
}

export default defineFacet((host) => {
	contribute(host, roamMcp.id("pings"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		// Don't make session startup depend on a working MCP bridge. Only report possible mentions.
		async function publish(report: Report) {
			try {
				await runtime.value.host.root(
					async (ctx) => {
						await (await ctx.get(MentionFeed, {})).publish(report, ctx);
					},
					withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT),
				);
			} catch {
				console.warn("Pi Roam MCP Server: mention could not be reported.");
			}
		}

		let observation: CommitObservation | undefined;
		self.open(
			async () => null,
			() => observation?.detach(),
		);
		self.on(harness, ({ value }) => {
			observation?.detach();
			observation = value?.durable.observeCommits({
				advance: ({ changes }) => {
					for (const change of changes) {
						if (change.type !== "entry") continue;
						const report = message(change.value);
						if (report) queueMicrotask(() => void publish(report));
					}
				},
				end: () => {},
			});
		});

		self.contribute(HarnessPlugins, [
			defineExtension({
				name: roamMcp.id("mentions"),
				hooks: [
					hook(GenerationTask, {
						async onRunEnd(end, api, context) {
							const conversation = conversationKey(api.conversationId);
							const now = settings.value;
							if (!now?.known || now.ended || now.main !== conversation) return;
							if (end.kind !== "answered" || end.reason !== "answer" || end.cut) return;
							const report = await answerReport(runtime.value, end, api, context);
							if (report) await publish(report);
						},
					}),
				],
			}),
		]);
	});
});
