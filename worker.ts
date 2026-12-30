// Human sends carry typed chips. Agent answers store only Markdown (pi:target-api §18).
import {
	AssistantEntry,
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
	type CommitPublication,
	type Conversation,
	type Cursor,
	defineExtension,
	type EntryId,
	type EntryRecord,
	GenerationTask,
	hook,
	LiveDoc,
	type LiveState,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { answerText, MentionFeed, type Report, toolRound } from "./mentions.ts";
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

// Only keep input metadata for one main run, never its text, tool rounds or results.
function inputsFor(first: EntryId) {
	return { first, known: new Map<string, PersonId | undefined>(), senders: new Set<PersonId>(), loaded: false };
}
type Inputs = ReturnType<typeof inputsFor>;

function record(inputs: Inputs, entry: EntryRecord, older = false) {
	const author = inputAuthor(entry);
	if (entry.id >= inputs.first && author?.kind === "person") inputs.senders.add(author.person);
	const mentions = inputMentions(entry);
	for (const mention of older ? mentions.toReversed() : mentions) {
		if (!older || !inputs.known.has(mention.label)) inputs.known.set(mention.label, personOf(mention));
	}
}

// Read the transcript's recent labels once. Only an attachment partway through a run
// needs to recover older prompts/steers. Never report any of those historical entries.
async function loadInputs(
	api: Pick<Conversation, "entries">,
	entry: EntryId,
	inputs: Inputs,
	observedStart: boolean,
	context: Context,
) {
	let cursor: Cursor | undefined;
	do {
		const page = await api.entries({ maxEntryId: entry }, 50, cursor, context);
		for (const item of page.items) record(inputs, item, true);
		cursor = observedStart || (page.items.at(-1)?.id ?? 0) <= inputs.first ? undefined : page.next;
	} while (cursor);
	inputs.loaded = true;
}

async function answerReport(
	{ host, session }: WorkerRuntime,
	{ conversationId, id }: EntryRecord,
	answer: string,
	{ known, senders }: Inputs,
	context: Context,
): Promise<Report | undefined> {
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
		return { answer, labels, conversation: conversationKey(conversationId), entry: String(id) };
}

// Use the very same commit, not a later snapshot that might already have ended or switched runs.
function committedMain(changes: CommitPublication["changes"], main: string) {
	for (const change of changes) {
		if (
			change.type === "document" &&
			change.kind === "change" &&
			change.record.kind === LiveDoc.definition.kind &&
			change.conversationId !== undefined &&
			conversationKey(change.conversationId) === main
		)
			return change.value as LiveState;
	}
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

		// Commit observers run on Durable's publication line. Sequence only committed
		// inputs and candidate mentions off-line; never wait for delivery on the run.
		let inputs: Inputs | undefined;
		let pending = Promise.resolve();
		function enqueue(work: () => void | Promise<void>) {
			pending = pending.then(work).catch(() => {
				inputs = undefined;
				console.warn("Pi Roam MCP Server: mention could not be reported.");
			});
			return pending;
		}

		function main() {
			const now = settings.value;
			return now?.known && !now.ended ? now.main : undefined;
		}

		async function report(entry: EntryRecord, first: EntryId) {
			const reply = entry.model?.[0];
			if (reply?.role !== "assistant" || conversationKey(entry.conversationId) !== main()) return;
			const answer = answerText(reply);
			if (!answer.includes("@")) return;
			const context = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
			const active = inputs?.first === first ? inputs : inputsFor(first);
			if (!active.loaded) {
				const api = await harness.value?.durable.conversation(entry.conversationId, context);
				if (!api) return;
				await loadInputs(api, entry.id, active, active === inputs, context);
				inputs = active;
			}
			const result = await answerReport(runtime.value, entry, answer, active, context);
			if (result) await publish(result);
		}

		let observation: CommitObservation | undefined;
		self.open(
			async () => null,
			() => observation?.detach(),
		);
		self.on(harness, ({ value }) => {
			observation?.detach();
			inputs = undefined;
			let deciding: { first: EntryId; entry: EntryRecord } | undefined;
			observation = value?.durable.observeCommits({
				advance: ({ changes }) => {
					if (!deciding && !changes.some((c) => c.type === "entry")) return;
					const conversation = main();
					const live = conversation && committedMain(changes, conversation);
					const run = live?.run;
					const first = run?.first;
					// Async onYield tasks can hold a stop. Only a continuation keeps the
					// same run open without after-run work; a standing answer uses onRunEnd.
					if (deciding && live && !run?.yield) {
						const held = deciding;
						deciding = undefined;
						if (first === held.first && !run?.afterRun) enqueue(() => report(held.entry, held.first));
					}
					for (const change of changes) {
						if (change.type !== "entry") continue;
						const entry = change.value;
						const human = message(entry);
						if (human) queueMicrotask(() => void publish(human));
						if (!first || entry.id < first || conversationKey(entry.conversationId) !== conversation) continue;
						if (inputAuthor(entry)) {
							enqueue(() => {
								if (first === entry.id) inputs = inputsFor(first);
								if (inputs?.first === first) record(inputs, entry);
							});
							continue;
						}
						if (!AssistantEntry.is(entry)) continue;
						const reply = entry.model?.[0];
						if (
							reply?.role !== "assistant" ||
							!reply.content.some((p) => p.type === "text" && p.text.includes("@"))
						)
							continue;
						// Durable commits the whole utterance before any tool settles.
						if (toolRound(reply) && entry.byTaskId === run.taskId) enqueue(() => report(entry, first));
						else if (
							reply.stopReason === "stop" &&
							!run.afterRun &&
							!reply.content.some((p) => p.type === "toolCall")
						) {
							if (run.yield?.answer === entry.id) deciding = { first, entry };
							else if (!run.yield) enqueue(() => report(entry, first));
						}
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
						onRunEnd(end, api, context) {
							if (
								conversationKey(api.conversationId) !== main() ||
								end.kind !== "answered" ||
								end.reason !== "answer" ||
								end.cut
							)
								return;
							return enqueue(async () => {
								const entry = await api.entry(AssistantEntry, end.answer, context);
								const reply = entry?.model?.[0];
								if (
									entry &&
									reply?.role === "assistant" &&
									reply.stopReason === "stop" &&
									!reply.content.some((p) => p.type === "toolCall")
								)
									await report(entry, end.first);
							});
						},
					}),
				],
			}),
		]);
	});
});
