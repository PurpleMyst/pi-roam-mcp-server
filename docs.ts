import { bool, described, int, MANIFEST_BOUNDS, obj, opt, type PluginText, str } from "@earendil-works/pi-roam/v1";
import {
	type FileStat,
	listPluginTopics,
	Marked,
	type PluginFile,
	readPluginFile,
	readShippedDoc,
	SHIPPED_DOCS,
	statPluginFile,
	statShippedDoc,
	type Tokens,
} from "@earendil-works/pi-roam/v1/server";
import { roamMcp } from "./plugin.ts";
import { type Call, ToolError, tool } from "./tools.ts";

// The Docs object is worker-only. Publish the installed reference, built-ins and this plugin’s
// documentation, not the owner’s other plugins, control state or any file locations. Both
// discovery and reads resolve IDs from the same public catalog. Never interpret an ID as a path.
type Guide = {
	doc: string;
	plugin?: string;
	whole: boolean;
	words?: { title: string; summary: string };
	stat: () => Promise<FileStat>;
	read: (head?: number) => Promise<PluginText>;
};

async function catalog({ ctx, runtime }: Call, include: (plugin: string) => boolean) {
	const guides: Guide[] = SHIPPED_DOCS.map(({ topic, whole }) => ({
		doc: `pi:${topic}`,
		whole,
		stat: () => statShippedDoc(topic, ctx),
		read: (head) => readShippedDoc(topic, ctx, head),
	}));
	const rows = runtime.plugins.rows();
	for (const row of rows.all) {
		const manifest = row.manifest;
		if (!manifest || row.verdict.kind !== "chosen") continue;
		const plugin = manifest.name;
		if (row.origin !== "earendil" && plugin !== roamMcp.name) continue;
		if (!include(plugin)) continue;
		const location = rows.location(row.plugin, row.root);
		if (!location) continue;
		const guide = (doc: string, file: PluginFile): Guide => ({
			plugin,
			doc,
			whole: true,
			stat: () => statPluginFile(location, file, ctx),
			read: (head) => readPluginFile(location, file, ctx, head),
		});
		guides.push({
			...guide(plugin, { kind: "readme" }),
			words: { title: manifest.title, summary: manifest.description },
		});
		for (const { topic, stat } of await listPluginTopics(location, ctx)) {
			guides.push({ ...guide(`${plugin}:${topic}`, { kind: "topic", topic }), stat: async () => stat });
		}
	}
	return guides;
}

function words(text: string, doc: string) {
	const [heading, paragraph = ""] = text.trimStart().split(/\r?\n\s*\r?\n/, 2);
	const title = heading?.match(/^# (.+)$/)?.[1]?.trim() || doc;
	return { title, summary: paragraph.replace(/\s+/g, " ").slice(0, 600) };
}

async function list(call: Call, prefix?: string) {
	const guides = await catalog(call, (name) => name.startsWith(prefix ?? ""));
	const base: Array<{ doc: string; title: string; summary: string; whole: boolean; tokens: number }> = [];
	const groups = new Map<string, typeof base>();
	for (const guide of guides) {
		const stat = await guide.stat();
		if (stat.kind !== "file") continue;
		let about = guide.words;
		if (!about) {
			const head = await guide.read(8192);
			if (head.kind !== "text") continue;
			about = words(head.text, guide.doc);
		}
		const row = { doc: guide.doc, ...about, whole: guide.whole, tokens: Math.ceil(stat.size / 3.5) };
		if (!guide.plugin) base.push(row);
		else {
			const docs = groups.get(guide.plugin) ?? [];
			docs.push(row);
			groups.set(guide.plugin, docs);
		}
	}
	const plugins = [...groups.keys()].sort().map((plugin) => ({ plugin, docs: groups.get(plugin) }));
	return { base, plugins };
}

// Use the same Markdown lexer as the native outline. Only top-level headings count, never
// examples inside code. Offsets in the original text retain CRLFs normalized by the lexer.
function sections(text: string, whole: boolean) {
	const rows = [{ key: "h0", title: "", level: 0, start: 0 }];
	let start = 0;
	const breaks = text.matchAll(/\r\n/g);
	let next = breaks.next();
	for (const token of new Marked().lexer(text)) {
		if (token.type === "heading") {
			const heading = token as Tokens.Heading;
			rows.push({ key: `h${rows.length}`, title: heading.text, level: heading.depth, start });
		}
		start += token.raw.length;
		while (!next.done && next.value.index < start) {
			start++;
			next = breaks.next();
		}
	}
	return rows
		.map(({ key, title, level, start }, i) => {
			const own = (rows[i + 1]?.start ?? text.length) - start;
			let end = i + 1;
			while (level && end < rows.length && rows[end].level > level) end++;
			const span = !whole && i === 1 && end === rows.length ? own : (rows[end]?.start ?? text.length) - start;
			return { key, title, level, own, span, start };
		})
		.filter((r) => r.level || r.own);
}

function partsOf(text: string) {
	const pieces: string[] = [];
	let start = 0;
	while (text.length - start > 30000) {
		let end = start + 30000;
		const newline = text.lastIndexOf("\n", end - 1);
		if (newline >= start) end = newline + 1;
		else if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
		pieces.push(text.slice(start, end));
		start = end;
	}
	pieces.push(text.slice(start));
	return pieces;
}

const id = str({ min: 1, max: MANIFEST_BOUNDS.name + 256 });
export const docsTools = [
	tool({
		name: "roam.docs.list",
		description:
			"Find Pi Roam guides, references, built-in plugin docs and MCP help. Optional prefix filters plugins. Read a doc ID with roam.docs.read.",
		input: obj({ prefix: opt(id) }),
		readOnly: true,
		run: ({ prefix }, call) => list(call, prefix),
	}),
	tool({
		name: "roam.docs.read",
		description:
			"Read installed Markdown by doc ID. Start pi:pi-roam; MCP: purplemyst.mcp:tools. For references get outline, then section by key or exact heading. Part 1 first (≤30,000 chars).",
		input: obj({
			doc: id,
			section: opt(str({ min: 1, max: 1000 })),
			part: opt(int({ min: 1 })),
			outline: opt(bool()),
			page: opt(described(int({ min: 1 }), "Outline page, starting at 1.")),
		}),
		readOnly: true,
		run: async ({ doc, section, part, outline, page }, call) => {
			if (outline && (section !== undefined || part !== undefined))
				throw new ToolError("Omit section and part for an outline.");
			if (!outline && page !== undefined) throw new ToolError("Use page with outline: true.");
			const [plugin] = doc.split(":");
			const guides = await catalog(call, (name) => name === plugin);
			const guide = guides.find((g) => g.doc === doc);
			if (!guide) throw new ToolError("Unknown doc. Use an ID from roam.docs.list.");
			if (!outline && !section && !guide.whole)
				throw new ToolError("This reference requires a section. Use outline: true for keys.");
			const read = await guide.read();
			if (read.kind !== "text") throw new ToolError("Doc unavailable. Check roam.docs.list.");
			const title = guide.words?.title ?? words(read.text.slice(0, 8192), doc).title;
			let text = read.text;
			let key: string | undefined;
			if (outline || section) {
				const rows = sections(text, guide.whole);
				if (outline) {
					const size = 64;
					const pages = Math.max(1, Math.ceil(rows.length / size));
					const current = page ?? 1;
					if (current > pages) throw new ToolError("No such outline page.");
					const headings = rows
						.slice((current - 1) * size, current * size)
						.map(({ key, title, level, own, span }) => ({ key, title: title.slice(0, 200), level, own, span }));
					return { kind: "outline", doc, title, page: current, pages, headings };
				}
				const byKey = rows.find((r) => r.key === section);
				const found = byKey ? [byKey] : rows.filter((r) => r.title === section);
				if (found.length !== 1) throw new ToolError("Unknown or ambiguous section. Use a key from outline: true.");
				const selected = found[0];
				key = selected.key;
				text = text.slice(selected.start, selected.start + selected.span);
			}
			const pieces = partsOf(text);
			const n = part ?? 1;
			if (n > pieces.length) throw new ToolError("No such part. Read part 1 for the count.");
			return {
				kind: "text",
				doc,
				title,
				section: key,
				chars: text.length,
				part: n,
				parts: pieces.length,
				text: pieces[n - 1],
			};
		},
	}),
];
