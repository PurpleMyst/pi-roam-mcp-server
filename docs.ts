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

// Match the native Docs heading and first paragraph, not a list, code block or second heading.
const block = /^\s*(#|[-*+]\s|\d+[.)]\s|\||>|```|~~~|<)|^ {4}/;
function words(text: string, doc: string) {
	const lines = text.split(/\r\n|\n|\r/);
	let i = 0;
	while (i < lines.length && !lines[i].trim()) i++;
	const title = /^ {0,3}#[ \t]+(.*)$/
		.exec(lines[i] ?? "")?.[1]
		.replace(/(?:^|[ \t]+)#+[ \t]*$/, "")
		.trim();
	if (title) i++;
	while (i < lines.length && !lines[i].trim()) i++;
	const paragraph: string[] = [];
	while (i < lines.length && lines[i].trim() && !block.test(lines[i])) paragraph.push(lines[i++].trim());
	let summary = paragraph.join(" ");
	if (summary.length > 600) {
		const space = summary.lastIndexOf(" ", 599);
		let end = space > 0 ? space : 599;
		if ((summary.codePointAt(end - 1) ?? 0) > 0xffff) end--;
		summary = `${summary.slice(0, end).trimEnd()}…`;
	}
	return { title: title || doc, summary };
}

// Re-resolve the allowlist and check each file on every call. Cache only derived metadata,
// never caller contexts, unverified paths or the full Markdown body.
type Cached = {
	stat: Extract<FileStat, { kind: "file" }>;
	about?: ReturnType<typeof words>;
	sections?: ReturnType<typeof sections>;
};
const caches = new WeakMap<Call["runtime"], Map<string, Cached>>();
async function metadata({ runtime }: Call, guide: Guide) {
	const stat = await guide.stat();
	if (stat.kind !== "file") return;
	let cache = caches.get(runtime);
	if (!cache) {
		cache = new Map();
		caches.set(runtime, cache);
	}
	const prior = cache.get(guide.doc);
	if (prior && prior.stat.path === stat.path && prior.stat.size === stat.size && prior.stat.mtimeMs === stat.mtimeMs)
		return prior;
	const fresh: Cached = { stat };
	cache.set(guide.doc, fresh);
	return fresh;
}

async function list(call: Call, prefix?: string) {
	const guides = await catalog(call, (name) => name.startsWith(prefix ?? ""));
	const base: Array<{ doc: string; title: string; summary: string; whole: boolean; tokens: number }> = [];
	const groups = new Map<string, typeof base>();
	// Native stat opens a file descriptor. Overlap small batches, not the whole catalog.
	const files = [];
	for (let i = 0; i < guides.length; i += 8)
		files.push(...(await Promise.all(guides.slice(i, i + 8).map((guide) => metadata(call, guide)))));
	for (const [i, guide] of guides.entries()) {
		const cached = files[i];
		if (!cached) continue;
		if (!guide.words && !cached.about) {
			const head = await guide.read(8192);
			if (head.kind !== "text") continue;
			cached.about = words(head.text, guide.doc);
		}
		const about = guide.words ?? cached.about;
		if (!about) continue;
		const row = { doc: guide.doc, ...about, whole: guide.whole, tokens: Math.ceil(cached.stat.size / 3.5) };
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
		description: "Find installed guides and MCP help. prefix filters plugins only. Pass doc ID to roam.docs.read.",
		input: obj({ prefix: opt(id) }),
		readOnly: true,
		run: ({ prefix }, call) => list(call, prefix),
	}),
	tool({
		name: "roam.docs.read",
		description:
			"MCP: purplemyst.mcp:tools. Pi: pi:pi-roam (pi__* tools are worker-only). References: outline then section by key or heading. Parts ≤30,000 chars.",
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
			const cached = await metadata(call, guide);
			if (!cached) throw new ToolError("Doc unavailable. Check roam.docs.list.");
			let text = "";
			if (!outline || !cached.sections) {
				const read = await guide.read();
				if (read.kind !== "text") throw new ToolError("Doc unavailable. Check roam.docs.list.");
				text = read.text;
			}
			cached.about ??= guide.words ?? words(text.slice(0, 8192), doc);
			const title = guide.words?.title ?? cached.about.title;
			let key: string | undefined;
			if (outline || section) {
				cached.sections ??= sections(text, guide.whole);
				const rows = cached.sections;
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
