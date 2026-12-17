// dsh-fact-memory — 长期记忆读写工具（一个工具，命令路由）。
//
// 为什么只有一个工具：工具表本身就是上下文成本，这些命令共享同一个后端与
// 参数族，拆成多个工具只会让目录变长。新增命令不改工具表。
//
// 存储是进程内 SQLite（node:sqlite，单文件 + WAL）：读写都是本地调用，没有
// 网络往返、没有外部进程。markdown 只是 export 生成的可读快照，不是权威。
//

import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { credentialRef, resolveCredentialRef } from "@deepseek-ai/dsh-credentials";
import { decorateHits, createMemClient } from "./core.mjs";

const Config = z.object({
	// 全部字段 .volatile()：在插件页改完立即生效、不重启插件（DSH 的配置表单
	// 只暴露 volatile 字段）。插件不探测、不回退到第二套实现：连不上就报错，
	// 静默降级会让"查不到"看起来像"没有"。
	dbPath: z.string().default("").description("SQLite 库文件路径；留空用 ~/.dsh/fact-memory/facts.db").volatile(),
	namespace: z.string().default("dsh-memory").description("记忆库标识：参与内容 hash id 的计算，换一个等于换一套 id").volatile(),
	memoryRoot: z.string().default("").description("markdown 权威目录：store 先写这里再同步索引；留空则只写索引（仅测试）").volatile(),
	timeoutMs: z.number().default(5000).description("单次 embedding 请求超时（毫秒）；纯本地读写不受它影响").volatile(),
	maxOutputChars: z.number().default(8000).description("工具返回的最大字符数").volatile(),
	// 可选向量依赖：填了 url 就用真语义（本端算向量存 SQLite），留空则纯字面。
	// 拆成扁平标量是刻意的：配置页按字段 set(field, value) 提交，嵌套对象没有标量语法。
	embeddingUrl: z.string().default("").description("OpenAI-compatible /v1/embeddings endpoint; empty = lexical only").volatile(),
	embeddingModel: z.string().default("qwen3-emb-4b").description("embedding 请求里的 model 名").volatile(),
	// key 绝不进配置：这里只写 DSH 凭据引用名（POSIX 标识符，如 MEM_API_KEY），
	// 值由 @deepseek-ai/dsh-credentials 统一托管（凭据库优先，其次启动环境变量）。
	// 明文写进 profile 的 cordis.patch.yml 等于泄漏——该文件会被备份、同步、渲染成配置页。
	embeddingApiKeyRef: z.string().default("").description("凭据引用名（DSH 凭据库/环境变量里的名字，如 MEM_API_KEY）；留空则不发送 Authorization").volatile(),
	embeddingTimeoutMs: z.number().default(60000).description("embedding 调用超时（毫秒），CPU 推理较慢").volatile(),
	// 自动召回：每轮开始前用本轮用户消息查一次记忆，命中则以一条 user 消息注入请求。
	// 相关性由本地字面加权分判断（不依赖 embedding）；embedding 只影响候选捞得多宽。
	autoRecall: z.boolean().default(true).description("每轮开始前自动查一次记忆并注入命中标题；没有 embeddingUrl 也能用（候选改走词法召回）").volatile(),
	autoRecallK: z.number().default(3).description("自动召回最多注入几条（1-10）").volatile(),
	autoRecallMinLiteral: z.number().default(1.4).description("字面相关分阈值，低于它不注入。实测：无关命中落在 0.00-0.64，相关命中落在 1.5-6.4，1.4 在空档里").volatile(),
	autoRecallTimeoutMs: z.number().default(800).description("自动召回总预算（毫秒）；超时静默放弃，绝不拖慢回复").volatile(),
	autoRecallMaxBytes: z.number().default(1600).description("注入内容的字节上限（UTF-8）").volatile(),
	// 分层：scope=project 的记忆只在该根下可见。留空则退回宿主进程 cwd——
	// 由 systemd 启动时 cwd 未必是用户工作区，所以要用分层就显式配置。
	projectRoot: z.string().default("").description("项目根路径；scope=project 的记忆只在该根（含子目录）下可见。留空用宿主 cwd").volatile(),
});

const name = "dsh-fact-memory";
// agents：`agent/pre-step` 是 agent-scoped 派发的事件，声明它才能在该 scope 收到
// （宿主自带的 time-context 同样声明 agents）。tools / webServer 是工具与浏览路由。
const inject = ["tools", "webServer", "agents"];


function renderJson(_args, value) {
	return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

function text(value, maxChars) {
	const out = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	if (out.length <= maxChars) return out;
	if (typeof value === "string") return out.slice(0, maxChars) + "\n… (truncated at " + maxChars + " chars)";
	// 对象绝不能从中间切：切出来是坏 JSON，模型要么解析失败、要么把半条数据当真。
	// 逐步减少条数直到装得下；仍装不下就只留一句提示。
	for (const cap of [10, 5, 3, 1, 0]) {
		const downgraded = { ...value };
		if (Array.isArray(value.hits)) downgraded.hits = value.hits.slice(0, cap);
		if (Array.isArray(value.entries)) downgraded.entries = value.entries.slice(0, cap);
		if (Array.isArray(value.groups)) downgraded.groups = value.groups.slice(0, cap);
		downgraded.notes = [
			...(Array.isArray(value.notes) ? value.notes : []),
			"输出超过 " + maxChars + " 字符，已结构化降级到 " + cap + " 条；需要完整内容请收窄查询或调大 maxOutputChars",
		];
		const s = JSON.stringify(downgraded, null, 2);
		if (s.length <= maxChars) return s;
	}
	return JSON.stringify({ error: "output too large", hint: "收窄查询，或调大 maxOutputChars" }, null, 2);
}

/**
 * recall 专用截断：预算不够时从尾部整条丢命中，绝不半切。
 * 半条记忆比没有更危险——agent 可能把残缺事实当完整结论。
 * 丢掉的条数写进 notes，提示收窄查询或调大 maxOutputChars。
 */
function textRecall(result, maxChars) {
	const full = JSON.stringify(result, null, 2);
	if (full.length <= maxChars) return full;
	const kept = { ...result, hits: [] };
	const notes = Array.isArray(result.notes) ? result.notes.slice() : [];
	let dropped = 0;
	for (const h of result.hits) {
		const attempt = JSON.stringify({ ...kept, hits: [...kept.hits, h] }, null, 2);
		if (attempt.length > maxChars) { dropped++; continue; }
		kept.hits.push(h);
	}
	// 一条都装不下时不能返回 hits:[] 而 count 不变：模型会以为查到了 N 条却看不到内容。
	// 此时把最高分那条降级成摘要（标题 + 前 200 字），保证 count 与 hits 自洽。
	if (!kept.hits.length && result.hits.length) {
		const h = result.hits[0];
		kept.hits = [{
			id: h.id,
			literal: h.literal,
			vector: h.vector,
			excerpt: String(h.text || "").slice(0, 200),
			metadata: { title: h.metadata && h.metadata.title, truncated: true },
		}];
		notes.push("单条过长无法完整返回，已改为摘要（前 200 字）；需要全文请收窄查询或调大 maxOutputChars");
		dropped = Math.max(0, result.hits.length - 1);
	}
	if (dropped > 0) {
		notes.push("输出超预算：已从尾部整条丢弃 " + dropped + " 条命中（未半切）；收窄查询、减小 k，或调大 maxOutputChars 后重查");
	}
	kept.notes = notes;
	kept.count = kept.hits.length;
	return JSON.stringify(kept, null, 2);
}

/** withTimeout 的超时哨兵：用来区分「超时」和「真的没有结果」，两者都要能被报告。 */
const TIMED_OUT = Symbol("auto-recall timeout");

/**
 * 竞速一个 promise 与超时，超时返回 fallback 并清理定时器。
 * 定时器 unref：一个卡住的自动召回不该拖住宿主进程退出。
 */
function withTimeout(promise, ms, fallback) {
	let timer;
	const guard = new Promise((resolve) => {
		timer = setTimeout(() => resolve(fallback), ms);
		if (typeof timer?.unref === "function") timer.unref();
	});
	return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/**
 * 本轮真实用户输入的文本。
 *
 * 只认 source.kind === "user"。同一个 step 的 messages 里同时混着宿主动手写进去的
 * user 角色消息：AGENTS.md 是 agent-instructions、skill 目录是 skill-catalog、时间
 * 采样是 time-context。按「最后一条 role=user」取，拿到的往往是整份工作手册，
 * 于是召回全是「和手册沾边、和本轮任务无关」的记忆——这正是最初实测里那几条
 * 莫名其妙命中的来源。按 kind 过滤同时也就排除了本插件自己的注入。
 */
function lastUserTexts(messages, n = 1) {
	if (!Array.isArray(messages)) return [];
	const out = [];
	for (let i = messages.length - 1; i >= 0 && out.length < n; i--) {
		const m = messages[i];
		if (!m || m.role !== "user") continue;
		if (!m.source || m.source.kind !== "user") continue;
		const parts = Array.isArray(m.content) ? m.content : [];
		const text = parts
			.filter((p) => p && p.type === "text" && typeof p.text === "string")
			.map((p) => p.text)
			.join(" ")
			.trim();
		if (text) out.push(text);
	}
	return out;
}

function lastUserText(messages) {
	return lastUserTexts(messages, 1)[0] || "";
}

function apply(ctx, rawConfig) {
	// volatile 字段是引用：每次读都要 .get()，这样插件页改完立即生效。
	const pick = (ref, fallback) => (ref && typeof ref.get === "function" ? ref.get() : ref) ?? fallback;

	// 自动召回的可观测状态。挂在 `memory health` 里返回：监听到底有没有被调用、
	// 最后一次为什么没注入，是这套机制唯一的现场证据——静默跳过是设计的一部分，
	// 没有计数就分不清「安静地不相关」和「根本没跑」。
	const autoRecallStats = {
		calls: 0,
		injected: 0,
		skippedShort: 0,
		skippedDuplicateTurn: 0,
		skippedBelowFloor: 0,
		// lexicalOnly：本次没配 embedding、候选走词法召回。计数不涨说明向量腿在用。
		lexicalOnly: 0,
		lastMode: null,
		lastError: null,
		lastHits: 0,
		lastMs: 0,
	};

	// ---- 连接复用：按配置指纹缓存 client ----
	// 早期每次工具调用都 createMemClient：每次 new DatabaseSync + 3 条 PRAGMA +
	// 4 条建表语句，句柄从不关闭。auto-recall 每轮一次、web 浏览每请求一次，
	// 句柄随会话时长线性增长。配置变了（volatile）就整体重建并关掉旧连接。
	const clientCache = new Map();
	function getClient(cfg) {
		const key = JSON.stringify(cfg);
		const hit = clientCache.get(key);
		if (hit) return hit;
		for (const [k, c] of [...clientCache]) {
			try { c?.close?.(); } catch { /* 旧连接关不掉不影响新连接 */ }
			clientCache.delete(k);
		}
		const c = createMemClient(cfg);
		clientCache.set(key, c);
		return c;
	}

	/** key 只通过官方凭据缝读取：绝不打印、绝不写回配置。 */
	async function resolveApiKey() {
		const name = pick(rawConfig?.embeddingApiKeyRef, "");
		if (!name) return "";
		let ref;
		try {
			ref = credentialRef(name);
		} catch {
			throw new Error(
				"dsh-fact-memory: embeddingApiKeyRef \"" + name + "\" 不是合法凭据名（要求 POSIX 标识符，如 MEM_API_KEY）",
			);
		}
		// 有凭据服务走凭据库，没有则读启动环境；空值视为未配置。
		const value = await resolveCredentialRef(ctx, ref);
		return typeof value === "string" ? value : "";
	}

	async function readConfig() {
		const url = pick(rawConfig?.embeddingUrl, "");
		const apiKey = url ? await resolveApiKey() : "";
		return {
			dbPath: pick(rawConfig?.dbPath, ""),
			namespace: pick(rawConfig?.namespace, "dsh-memory"),
			timeoutMs: pick(rawConfig?.timeoutMs, 5000),
			maxOutputChars: pick(rawConfig?.maxOutputChars, 8000),
			memoryRoot: pick(rawConfig?.memoryRoot, ""),
			projectRoot: pick(rawConfig?.projectRoot, ""),
			embedding: url
				? {
					url,
					model: pick(rawConfig?.embeddingModel, "qwen3-emb-4b"),
					apiKey,
					timeoutMs: pick(rawConfig?.embeddingTimeoutMs, 60000),
				}
				: null,
		};
	}

	// ---- 插件页浏览视图的数据源：一条只读 HTTP route ----
	// client 半（client.js）从插件页 fetch /dsh-fact-memory/list，拿到条目列表渲染。
	// 只读、auth:'required'（跟页面同源 Cookie 鉴权），不暴露任何写操作。
	if (ctx.webServer) {
		ctx.effect(() => ctx.webServer.register({
			kind: "exact",
			path: "/dsh-fact-memory/list",
			auth: "required",
			handler: async (req, res) => {
				try {
					const url = new URL(req.url, "http://localhost");
					const size = Math.min(Number(url.searchParams.get("size")) || 50, 300);
					const from = Math.max(Number(url.searchParams.get("from")) || 0, 0);
					const q = url.searchParams.get("q") || "";
					const cfg = await readConfig();
					const client = createMemClient(cfg);
					// 有关键词走 recall（复用双路质量），没有走 list 分页。
					// list 返回 entries、recall 返回 hits，字段名不同。
					const data = q
						? await client.recall({ query: q, k: size })
						: await client.list({ size, from });
					const rows = q ? (data.hits || []) : (data.entries || []);
					const body = JSON.stringify({
						namespace: cfg.namespace,
						q,
						hits: rows.map((e) => ({
							id: e.id,
							created: (e.metadata && e.metadata.created) || "",
							topic: (e.metadata && e.metadata.topic) || "",
							title: (e.metadata && e.metadata.title) || String(e.text || "").split("\n")[0].slice(0, 80),
							deleted: Boolean(e.metadata && e.metadata.deleted),
							text: String(e.text || ""),
						})),
					});
					res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
					res.end(body);
				} catch (err) {
					res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: String(err?.message || err) }));
				}
			},
		}), "dsh-fact-memory: /dsh-fact-memory/list route");
	}

	ctx.tools.register(defineTool({
		name: "memory",
		description: "FACT MEMORY — the primary memory store. Facts, decisions, commands, parameters, paths, pitfalls and project history live here; recall returns whole entries, so no follow-up read is needed.\n" +
			"TOOL BOUNDARY: if the profile also has dsh-lite-memory loaded, its memory_save/memory_search/memory_read/memory_* tools are a SEPARATE tiny store for conventions and personal preferences only. They do NOT know this store's entries: a memory id shown by this tool is not a lite-memory title, and lite-memory cannot read or find it. For anything that is a fact, a lesson, a command, a value or project history — and when the user says 「以前/上次/规范/约定/路径/怎么调用」 — use THIS tool; its entries carry 8-hex ids. Use the memory_* tools only to write a durable convention or preference.\n" +
			"One store, searchable by keyword, meaning, or both.\n" +
			"- command=recall: find memories. args: query (required), k (default 5, max 50), hybrid (false by default = keyword/BM25; true adds a semantic leg fused by RRF), topic (shorthand metadata filter), filter (JSON object of metadata field → expected substring; field names are auto-prefixed with \"metadata.\"), recencyWeight, asOf, history (true = also return superseded/expired and other projects' entries). Default hides them. Read-only. Start here.\n" +
			"- command=store: write one memory. args: text (required, one self-contained fact/decision), topic, tags (comma string), triggers (comma string), metadata (JSON object string), id (omit to derive from a content hash, which makes re-storing identical text a no-op), source, scope (\"global\" default = visible everywhere; \"project\" = visible only under config projectRoot), validUntil (YYYY-MM-DD, auto-hides after that date), supersedes (id of the entry this one replaces — it gets marked superseded and kept, not deleted). Returns the stored id. Reuse an existing id to overwrite that memory (upsert).\n" +
			"- command=list: browse newest first. args: size (default 20, max 200), from, topic (local filter over the page). Read-only.\n" +
			"- command=export: dump every memory to a markdown snapshot directory (root, default config.memoryRoot). Read-only; the snapshot is a readable backup, not the source of truth.\n" +
			"- command=import: write a markdown snapshot back into the namespace; rebuild:true wipes the namespace first, which is the full-rebuild path. Used after data loss or when migrating a snapshot.\n" +
			"- command=recover: rebuild the namespace from the markdown snapshot, then replay the append-only journal on top of it (store -> upsert, forget -> delete). This is the self-healing path after the SQLite store is lost or corrupted; all of it runs inside the plugin.\n" +
			"- command=forget: delete one memory by id. args: id (required).\n" +
			"- command=duplicates: scan EXISTING entries for near-duplicates (the write path only blocks new ones). args: maxScan (0 = all), minSimilarity (Dice 0..1, default 0.9), k. Read-only.\n" +
			"- command=health: namespace existence, entry count, snapshot sync, journal backlog, embedding endpoint liveness, index size. Read-only.\n" +
			"Notes: metadata always carries created (YYYY-MM-DD) and source. Search modes: with an embedding endpoint configured, recall fuses the lexical and vector legs by RRF by default (best quality); pass hybrid:false for lexical only. Without an endpoint it is lexical only — recall, auto-recall and dedupe all keep working, they just lose the semantic leg. There is no bulk conditional delete: to remove many entries, list then forget one by one.",
		parameters: {
			command: { type: "string", required: true, description: "recall | store | list | recent | forget | duplicates | health | export | import | recover" },
			query: { type: "string", description: "recall: search text (required)." },
			text: { type: "string", description: "store: the memory text, one self-contained fact or decision." },
			id: { type: "string", description: "forget: id to delete. store: id to overwrite (upsert); omit to derive from content hash." },
			k: { type: "number", description: "recall: number of hits (default 5, max 50)." },
			hybrid: { type: "boolean", description: "recall: omit for the default (lexical + vector fused by RRF when an embedding endpoint is configured; lexical only otherwise). false forces lexical only." },
			topic: { type: "string", description: "recall: shorthand for filter {term:{metadata.topic}}. store: set metadata.topic. list: filter this page locally." },
			tags: { type: "string", description: "store: comma-separated tags (classification, used for filtering)." },
			triggers: { type: "string", description: "store: comma-separated trigger phrases — how the user would actually ask about this entry ('last time', 'again'). A trigger appearing verbatim in a query is strong evidence and drives auto-recall; use tags for classification instead." },
			scope: { type: "string", description: "store: \"global\" (default, visible everywhere) or \"project\" (visible only under the configured projectRoot)." },
			validUntil: { type: "string", description: "store: expiry date (YYYY-MM-DD or ISO time). After it the entry is hidden from recall/list unless history:true." },
			supersedes: { type: "string", description: "store: id of the entry this one replaces. The old entry is marked superseded (hidden by default) but kept on disk." },
			metadata: { type: "string", description: "store: JSON object string merged into metadata, e.g. {\"project\":\"OTD-123\"}. created/source are filled if absent." },
			source: { type: "string", description: "store: where this memory came from (default \"agent\")." },
			filter: { type: "string", description: "recall: JSON object of metadata field → expected substring, e.g. {\"source\":\"agent\"}. Values are substring-matched (not an ES DSL); bare field names are auto-prefixed with \"metadata.\"." },
			since: { type: "string", description: "recall: only entries created on/after this point. Accepts 90m / 24h / 7d / 2w / 2026-12-01. Combines with filter and topic (AND)." },
			history: { type: "boolean", description: "recall/list: true also returns superseded/expired entries and other projects' entries. Default hides them." },
			maxScan: { type: "number", description: "duplicates: scan at most this many entries (0 = all)." },
			minSimilarity: { type: "number", description: "duplicates: 0..1 Dice similarity for calling two entries near-duplicates (default 0.9)." },
			recencyWeight: { type: "number", description: "recall: 0..1 bias toward newer entries (upstream semantic)." },
			asOf: { type: "string", description: "recall: point-in-time recall (upstream as_of)." },
			size: { type: "number", description: "list: page size (default 20, max 200)." },
			from: { type: "number", description: "list: page offset." },
			n: { type: "number", description: "recent: how many newest entries (default 10, max 200)." },
			force: { type: "boolean", description: "store: skip the duplicate check (default false = refuse when a nearly identical memory already exists; update that one by reusing its id instead)." },
			root: { type: "string", description: "export/import: markdown snapshot directory (default config.memoryRoot)." },
			rebuild: { type: "boolean", description: "import: wipe the namespace first, then re-import every snapshot entry (full rebuild)." },
		},
		output: { schema: { type: "string" }, render: renderJson },
		async execute(args) {
			// 按配置指纹缓存 client：每次调用都 new DatabaseSync 会泄漏文件句柄并重复
			// 执行建表/PRAGMA（auto-recall 预算只有 800ms，这笔开销不能忽略）。
			// 配置变了就整体重建，保证插件页改完立即生效。
			const cfg = await readConfig();
			const client = getClient(cfg);
			switch (args.command) {
				case "recall":
					// 展示层加派生 ageDays + 同主题多版本提示（只读增强，不改存储）。
					return textRecall(decorateHits(await client.recall(args)), cfg.maxOutputChars);
				case "store":
					return text(await client.store(args), cfg.maxOutputChars);
				case "list":
					return text(await client.list(args), cfg.maxOutputChars);
				case "forget":
					return text(await client.forget(args), cfg.maxOutputChars);
				case "health":
					// autoRecall 是自诊断窗口：calls 为 0 说明 pre-step 监听从未被调用，
					// lastError 说明最后一次为什么失败。两者都不是错误，但决定怎么排查。
					return text({ ...(await client.health()), autoRecall: autoRecallStats }, cfg.maxOutputChars);
				case "duplicates":
					return text(await client.duplicates({ maxScan: args.maxScan, minSimilarity: args.minSimilarity, k: args.k }), cfg.maxOutputChars);
				case "recent":
					return text(await client.recent({ n: args.n }), cfg.maxOutputChars);
				case "export":
					return text(await client.exportMarkdown({ root: args.root }), cfg.maxOutputChars);
				case "import":
					return text(await client.importMarkdown({ root: args.root, rebuild: args.rebuild === true }), cfg.maxOutputChars);
				case "recover":
					return text(await client.recover({ root: args.root }), cfg.maxOutputChars);
			}
			throw new Error("memory: unknown command \"" + args.command + "\" (expected recall|store|list|recent|forget|duplicates|health|export|import|recover)");
		},
		presentCall: (args) => ({
			card: "terminal",
			title: ("mem " + args.command + (args.query ? " " + args.query : args.text ? " " + String(args.text).slice(0, 40) : "")).slice(0, 80),
		}),
	}));

	// ---- 自动召回：pre-step 算结果写快照，systemPrompt.context 渲染进 runtime-context ----
	//
	// 分两步是因为时序：`assemble()` 在 `agent/pre-step` 之前跑，context provider
	// 若直接触发召回，读到的是上一轮的消息。所以 pre-step（能拿到本轮 messages）
	// 负责算并写进 `preparedRecall`，provider 只读这份快照、从不自己检索。
	// 好处是注入落在 runtime-context 块里、不往消息序列里塞额外的 user 消息。
	// WeakMap：key 是 agent 对象，会话结束后对象可以被回收；用 Map 会一直持有。
	const preparedRecall = new WeakMap();
	function renderRecall(holder) {
		const agent = holder?.agent;
		if (!agent) return "";
		if (holder?.signal?.aborted) return "";
		const st = preparedRecall.get(agent);
		if (!st) return "";
		if (st.sessionId !== String(agent?.session?.id ?? "")) return "";
		return st.text;
	}

	//
	// 为什么不用 systemPrompt.context：assemble() 在 agent.ts 里先于
	// `agent/pre-step` 执行，context provider 读到的还是上一轮消息，注入只能
	// 滞后一轮。pre-step 是 waterfall，handler 可以自己决定返回哪些 messages，
	// 因此当轮生效。
	//
	// 只注入标题/id/分数 + 一小段正文摘要：命中是否真相关由 agent 自己判断，需要
	// 全文再用 memory recall 取。给一小段摘要是因为 90 字的标题常常只说明「是什么」
	// 而不说明「讲了什么」，agent 光看标题仍得再查一次才知道有没有用。
	// 一轮的误判成本仍然只是「多看一眼无关摘要」。
	const recalledTurns = new WeakMap();
	ctx.on("agent/pre-step", async ({ agent, turn, signal }, next) => {
		const decision = await next();
		if (decision.kind === "reject" || signal?.aborted) return decision;
		autoRecallStats.calls++;
		if (pick(rawConfig?.autoRecall, true) === false) return decision;
		// 一轮内每个 step 都会走到这里，同一轮只查一次。
		if (recalledTurns.get(agent) === turn) {
			autoRecallStats.skippedDuplicateTurn++;
			return decision;
		}
		// 短消息（「继续」「全部修」）单靠自己检索不出有用结果，但通常紧跟在有信息的
		// 上一条用户消息后面。拼上一条一起当查询，比直接跳过召回更有用。
		let query = lastUserText(decision.messages);
		if (query.length < 12) {
			const prev = lastUserTexts(decision.messages, 2);
			if (prev.length > 1) query = (prev[1] + " " + prev[0]).trim();
		}
		// 太短的消息（"继续"、"ok"）没有检索价值，且极易命中噪声。
		if (query.length < 4) {
			autoRecallStats.skippedShort++;
			return decision;
		}
		recalledTurns.set(agent, turn);

		const budget = Math.max(100, Number(pick(rawConfig?.autoRecallTimeoutMs, 1500)) || 1500);
		const minLiteral = Number(pick(rawConfig?.autoRecallMinLiteral, 1.4));
		const k = Math.min(Math.max(1, Number(pick(rawConfig?.autoRecallK, 3)) || 3), 10);
		const maxBytes = Math.max(200, Number(pick(rawConfig?.autoRecallMaxBytes, 1600)) || 1600);

		const startedAt = Date.now();
		let hits = [];
		let client = null;
		try {
			const cfg = await readConfig();
			// embedding 是可选依赖：没配就不传，gatedRecall 会自动退回纯字面候选，
			// 相关性门禁（literalScore）本来就不依赖它，所以自动召回照常工作。
			if (!cfg.embedding) autoRecallStats.lexicalOnly++;
			// embed 与召回串行，共享总预算。embedding 单独给一个更短的子预算：
			// 慢推理服务（CPU 上一条 5-10s）不该吃掉整个 auto-recall 窗口——超时就
			// 退回纯字面，而不是让整轮召回被一次慢 embed 拖死。
			const embedBudget = Math.min(budget, 1200);
			client = createMemClient({
				...cfg,
				timeoutMs: budget,
				embedding: cfg.embedding ? { ...cfg.embedding, timeoutMs: embedBudget } : null,
			});
			const pending = client.gatedRecall(query.slice(0, 500), {
				k,
				minLiteral,
				onError: (err) => {
					autoRecallStats.lastError = String(err?.message || err).slice(0, 200);
				},
			});
			const raced = await withTimeout(pending, budget, TIMED_OUT);
			if (raced === TIMED_OUT) {
				autoRecallStats.lastError = "timed out after " + budget + "ms";
				return decision;
			}
			hits = raced;
		} catch (err) {
			autoRecallStats.lastError = String(err?.message || err).slice(0, 200);
			return decision;
		} finally {
			// 这一份 client 是临时的高预算副本，用完必须关，不能挂在缓存里。
			try { client?.close?.(); } catch { /* 关不掉不影响本轮结果 */ }
		}
		autoRecallStats.lastMs = Date.now() - startedAt;
		autoRecallStats.lastHits = Array.isArray(hits) ? hits.length : 0;
		if (Array.isArray(hits) && hits.length > 0) autoRecallStats.lastMode = hits[0].mode || null;
		if (!Array.isArray(hits) || hits.length === 0) {
			autoRecallStats.skippedBelowFloor++;
			return decision;
		}

		const encoder = new TextEncoder();
		const lines = [];
		let bytes = 0;
		for (const h of hits) {
			const meta = h.metadata || {};
			const full = String(h.text || "").replace(/\s+/g, " ").trim();
			const title = String(meta.title || full.split("\n")[0] || "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 80);
			if (!title) continue;
			// 摘要取正文里不与标题重复的部分：只给标题时，一个 80 字标题常常只说
			// 「是什么」不说「讲了什么」，agent 仍要再查一次才知道有没有用。
			const body = full.startsWith(title) ? full.slice(title.length).trim() : full;
			const excerpt = body.replace(/\s+/g, " ").slice(0, 60);
			// 相关性：字面命中显示字面分，纯语义命中显示余弦（字面是 0，显示 0.0 会误导）。
			const relText = Number(h.literal) > 0
				? "relevance=" + Number(h.literal).toFixed(1)
				: (Number.isFinite(h.vector) ? "cos=" + Number(h.vector).toFixed(2) : "relevance=0.0");
			const line = "- " + title + (excerpt ? " — " + excerpt : "") + "  [id=" + h.id
				+ (meta.topic ? " topic=" + String(meta.topic).slice(0, 24) : "")
				+ " " + relText + "]";
			const size = encoder.encode(line + "\n").length;
			if (bytes + size > maxBytes) break;
			bytes += size;
			lines.push(line);
		}
		if (lines.length === 0) return decision;

		const recallBody = "Your long-term memory store may already hold entries relevant to this request.\n"
			+ "The lines below are TITLES + a short excerpt: they are a pointer, not evidence, and a title that looks on-topic does not mean the entry says what this request needs. Call the memory tool (command=recall, with a query of your own) to read an entry in full before relying on it, and ignore the list if none are actually relevant.\n"
			+ lines.join("\n");
		preparedRecall.set(agent, { text: recallBody, sessionId: String(agent?.session?.id ?? "") });
		autoRecallStats.injected++;
		return decision;
	}, { prepend: true });

	// ---- 注入：注册一次 provider，每轮由 pre-step 填好的快照渲染 ----
	const prompt = typeof ctx.get === "function" ? ctx.get("systemPrompt") : undefined;
	if (prompt && typeof prompt.context === "function") {
		ctx.effect(() => prompt.context({
			name: "dsh-fact-memory:recall",
			order: 60,
			interpolate: false,
			required: false,
			text: (holder) => renderRecall(holder),
		}), "dsh-fact-memory: recall context");
	}
}

export { name, inject, Config, apply };
