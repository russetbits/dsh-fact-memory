// dsh-fact-memory core — 纯逻辑层 + SQLite 存储层，不依赖 DSH，可直接 node 调用测试。
//
// 后端是 Node 内置的 node:sqlite（单文件 + WAL），没有外部服务：
//  1. 记忆库是本地几百到几千条数据，实测 330 条全量读入 4.8ms、向量暴力扫描 1.04ms，
//     比一次 HTTP 往返还快，不需要搜索引擎。
//  2. 检索 = 本地字面加权分（标题/标签/正文开头 + 连续重合加分）+ 可选向量暴力余弦，
//     两路用 RRF 融合。相关性判断纯本地算，所以没有 embedding 服务时功能照常可用。
//  3. 同一 id 再写是 upsert（覆盖），所以更新 = 用同 id 重写；id 默认取内容 hash。
//  4. markdown 快照（export/import）与 append-only journal（recover）保留，用于
//     人可读备份与自我修复；权威是 SQLite 库本身。
//
// import 段追加了 node:sqlite 与 node:os。
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";


// ---- 写入查重阈值 ----
// 判据用本端字符 3-gram Dice 相似度（0..1），不看 BM25 分数：
// BM25 的 IDF 随语料规模变化，同一条文本在 1 条库和 6 条库里分数差一倍，
// 拿它当绝对阈值必然失准（2026-12-10 实证：旧阈值 200 从未触发过）。
// Dice 只依赖两段文本本身，与库规模无关，可解释、可复现。
// 实测分布（2026-12-10，串口日志那条为基准）：完全相同 1.00 ｜ 多几个字 0.94
//   ｜ 同主题改写 0.45 ｜ 同主题短句 0.45 ｜ 弱相关 0.00 ｜ 无关 0.00
const DUPLICATE_SIM = 0.9; // >= 视为几乎重复，默认拒绝写入
const SIMILAR_SIM = 0.4; // [0.4,0.9) 视为同主题已有，写入但提示
// 单条 text 上限由 createMemClient 的 maxEntryChars 配置（默认 8000）决定；
// 这里不再保留同名常量，避免「常量写着 4000、实际生效 24000」的第二个真相信源。

// 凭据拦截：记忆库会 export 成 markdown、也会被检索带进上下文，所以明文凭据
// 一旦写进来就等于泄露到两个面。这里只认高置信形状，宁可漏报也不误伤正常技术文本；
// 存凭据的正确做法是记「位置 + 取法」而不是值（如 ~/.dsh/.credentials.yaml 的引用名）。
const SECRET_PATTERNS = [
	{ name: "OpenAI-style key", re: /sk-[A-Za-z0-9_-]{16,}/ },
	{ name: "GitHub token", re: /gh[pousr]_[A-Za-z0-9]{20,}/ },
	{ name: "AWS access key id", re: /AKIA[0-9A-Z]{16}/ },
	{ name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
	{
		name: "inline password/token assignment",
		re: /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9_\-\.\/+]{12,}/i,
	},
];

/**
 * 检测明文凭据。命中即拒绝写入——不截断、不脱敏改写，因为改写会让人误以为库里那条是完整的。
 * @param {string} text
 * @returns {{name: string, sample: string} | null} 命中的模式与脱敏后的样例行
 */
function findSecret(text) {
	for (const p of SECRET_PATTERNS) {
		const m = p.re.exec(text);
		if (m) {
			// 只回前 6 字符 + 长度，别把凭据本身回显到调用方/日志里。
			const hit = m[0];
			return { name: p.name, sample: hit.slice(0, 6) + "…(" + hit.length + " chars)" };
		}
	}
	return null;
}

// 注意：曾经计划过「journal 涨了就自动快照」的阈值常量，但自动快照从未实现，
// 常量一直是死代码，已删除。要快照就显式调用 export（或配 memoryRoot 让 store 顺带写）。

// ---- markdown 权威层 ----
// SQLite 库是唯一权威；markdown 只是 export 生成的可读快照，可用 import(rebuild) 重建。
// 写入一律先落 markdown 再同步索引；索引坏了 rebuild 能从 markdown 复原。

/**
 * 主题名 → 快照文件路径。
 *
 * topic 直接就是一个文件名：分类体系是每个使用者自己的事，插件不预设任何主题表
 * （早期版本硬编码过一份特定分类，那是个人环境泄漏，也用不到别人身上）。
 * basename 是必需的：主题名来自模型输入，不能让 "../" 把快照写到目录外。
 */
export function resolveTopicFile(root, topic) {
	const t = String(topic || "").trim();
	if (!t) throw new Error("dsh-fact-memory store: topic is required (it becomes the markdown file name)");
	const name = t.endsWith(".md") ? path.basename(t) : path.basename(t) + ".md";
	return path.join(root, name);
}

/**
 * 快照里需要随条目一起落盘的元数据字段。
 *
 * 这些字段全在 SQLite 的 extra JSON 里（scope/projectId/validUntil/supersededBy 是
 * 分层与生命周期，triggers 是召回触发词）。早期快照只写 id/category/importance/
 * created/source 五项，于是 export→rebuild 会把这些字段全丢：project 条目变 global
 * （跨项目泄漏）、被取代的条目重新可见、触发词失效——而文件头还写着「索引坏了
 * rebuild 能从 markdown 复原」。现在按白名单编码进 meta 行。
 */
export const SNAPSHOT_EXTRA_KEYS = ["scope", "projectId", "triggers", "validUntil", "supersededBy", "tags"];

/** 只挑出需要落盘的生命周期/分层字段；URL 编码成一行，避免值里的 | 切断 meta 行。 */
export function encodeSnapshotExtra(meta) {
	const out = {};
	for (const k of SNAPSHOT_EXTRA_KEYS) {
		const v = meta && meta[k];
		if (v === undefined || v === null || v === "") continue;
		if (Array.isArray(v) && !v.length) continue;
		out[k] = v;
	}
	if (!Object.keys(out).length) return "";
	return " extra: " + encodeURIComponent(JSON.stringify(out)) + " |";
}

/** meta 行里解回生命周期/分层字段；格式不对就当没有，不让快照毁掉导入。 */
export function decodeSnapshotExtra(metaLine) {
	const m = String(metaLine || "").match(/\|\s*extra:\s*([^|]+?)\s*\|/);
	if (!m) return {};
	try {
		const v = JSON.parse(decodeURIComponent(m[1]));
		return v && typeof v === "object" && !Array.isArray(v) ? v : {};
	} catch {
		return {};
	}
}

/** 追加一条到 markdown 快照，格式与 export 保持一致。 */
export function appendEntry({ root, topic, text, id, created, source = "agent", extra }) {
	const file = resolveTopicFile(root, topic);
	const body = String(text ?? "").trim();
	if (!body) throw new Error("dsh-fact-memory store: text is required and must not be empty");
	const title = (body.split("\n")[0] || "").trim().slice(0, 60);
	const category = /决策|定案|决定/.test(body) ? "decision" : "fact";
	const meta = "| id: `" + id + "` | category: " + category + " | importance: 4 | created: " + created + " | source: " + source + " |" + encodeSnapshotExtra(extra);
	const chunk = "\n## " + title + "\n\n" + meta + "\n\n" + body + "\n\n---\n";
	fs.appendFileSync(file, chunk, "utf8");
	return { file, title, category };
}

/**
 * 从 markdown 删除某个 id 的整条（## 标题到下一个 ## 或文件尾，含尾部 ---）。
 * 删完若文件尾部残留空行则收敛；没有匹配返回 null。
 *
 * 只在元数据行上匹配（行首 `| id: \`...\``），不在全文里 includes：
 * 记忆条目正文里互相引用 id 是常见写法，早期实现对整段文本做 includes，
 * 条目正文提到另一个 id 时会把那个 id 的块删掉。
 */
export function removeEntry({ root, id }) {
	const escaped = String(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const metaRe = new RegExp("^\\|\\s*id:\\s*`" + escaped + "`");
	if (!fs.existsSync(root)) return null;
	for (const name of fs.readdirSync(root)) {
		if (!name.endsWith(".md")) continue;
		const file = path.join(root, name);
		const text = fs.readFileSync(file, "utf8");
		const lines = text.split("\n");
		// 定位块：从包含 needle 的元数据行向上找最近的 "## "，向下找块结束
		const metaIdx = lines.findIndex((l) => metaRe.test(l));
		if (metaIdx < 0) continue;
		let start = metaIdx;
		while (start > 0 && !lines[start].startsWith("## ")) start--;
		if (!lines[start].startsWith("## ")) continue;
		let end = start + 1;
		while (end < lines.length && !lines[end].startsWith("## ")) end++;
		// 块尾部的空行与 --- 一起删掉
		let cutEnd = end;
		while (cutEnd > start && (lines[cutEnd - 1].trim() === "" || lines[cutEnd - 1].trim() === "---")) cutEnd--;
		const out = [...lines.slice(0, start), ...lines.slice(end)];
		const joined = out.join("\n").replace(/\n{3,}$/, "\n").replace(/\n+$/, "\n");
		fs.writeFileSync(file, joined, "utf8");
		return { file, removed: true };
	}
	return null;
}

/**
 * append-only 写日志。SQLite 库是唯一权威，journal 只做危机备份：
 * 一行一条 JSON，追加即持久，不参与任何读取路径。
 * 返回 null 表示成功，返回字符串表示失败原因（不抛错，写入不应因此失败）。
 */
export function appendJournal(file, record) {
	if (!file) return null;
	try {
		// journal 落在 memoryRoot 的上级目录（memory/.journal.jsonl）。
		// 那个目录平时一定存在；但隔离测试/全新目录场景不能依赖"先 export 过"，
		// 直接补建，append 才不会 ENOENT。
		fs.mkdirSync(path.dirname(file), { recursive: true });
		// fsync：appendFileSync 只写到内核缓冲，断电会丢最后几行。
		// 明确开/写/同步/关，换取「返回成功 = 已落盘」。本地盘毫秒级，可接受。
		const fd = fs.openSync(file, "a");
		try {
			fs.writeSync(fd, JSON.stringify(record) + "\n");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		return null;
	} catch (err) {
		return "journal 写入失败：" + (err?.message || String(err));
	}
}

/** created（YYYY-MM-DD）→ 距今天数。派生的，不存库（存了每天要改，必然过期）。 */
export function ageDaysOf(created) {
	if (!created) return null;
	const t = Date.parse(String(created));
	if (Number.isNaN(t)) return null;
	const days = Math.floor((Date.now() - t) / 86400000);
	return days < 0 ? 0 : days;
}

/**
 * recall 结果的展示层增强：每条加派生 ageDays；同一 topic 出现多条时补一条提示。
 * 只读、不写库——查重（store）防新增重复，这里帮已有条目里挑新的。
 */
export function decorateHits(result) {
	if (!result || !Array.isArray(result.hits)) return result;
	result.hits = result.hits.map((h) => ({ ...h, ageDays: ageDaysOf(h.metadata && h.metadata.created) }));
	// 分组建在「标题近似」上，不用 topic：topic 是文件级（只有 4 个），
	// 拿它分组等于把整个主题文件都算成一组，提示没有信息量。
	const groupOf = (h) => {
		const meta = h.metadata || {};
		const raw = String(meta.title || String(h.text || "").split("\n")[0] || "").trim();
		return raw.replace(/[（(].*$/, "").replace(/\s+/g, "").slice(0, 16);
	};
	const byTitle = new Map();
	for (const h of result.hits) {
		const g = groupOf(h);
		if (!g) continue;
		if (!byTitle.has(g)) byTitle.set(g, []);
		byTitle.get(g).push(h.metadata && h.metadata.created ? String(h.metadata.created) : "");
	}
	const multi = [...byTitle.entries()].filter(([, ds]) => ds.length > 1);
	if (!multi.length) return result;
	result.notes = Array.isArray(result.notes) ? result.notes : [];
	for (const [g, ds] of multi) {
		const newest = ds.filter(Boolean).sort().pop() || "未知";
		result.notes.push("标题近似「" + g + "」本次返回 " + ds.length + " 条，最新 " + newest + "；多版本时以 created 较新的为准");
	}
	return result;
}

/** 一条记忆 → markdown 块（与既有快照的格式一致）。 */
export function formatEntry({ title, id, category, created, source, body, extra }) {
	const meta = "| id: `" + id + "` | category: " + (category || "fact") + " | importance: 4 | created: " + created + " | source: " + (source || "agent") + " |" + encodeSnapshotExtra(extra);
	return "## " + title + "\n\n" + meta + "\n\n" + body + "\n\n---\n";
}

/** 解析一个 markdown 目录（每个 .md 一个主题文件），返回条目数组。 */
export function parseMarkdownDir(root) {
	if (!fs.existsSync(root)) throw new Error("dsh-fact-memory: 快照目录不存在：" + root);
	const out = [];
	for (const name of fs.readdirSync(root)) {
		if (!name.endsWith(".md")) continue;
		const topic = name.replace(/\.md$/, "");
		const lines = fs.readFileSync(path.join(root, name), "utf8").split("\n");
		// 本文件第一条在 out 里的下标：无元数据的「## 」块只能粘到本文件的条目上，
		// 早期实现用 out[out.length-1] 会把它挂到上一个文件的最后一条（跨文件污染）。
		const fileStart = out.length;
		let cur = null;
		const push = () => {
			if (!cur) return;
			const metaLine = cur.lines.find((l) => /^\|\s*id:/.test(l)) || "";
			// 没有元数据行的「## 」块不是条目，是上一条正文里的子标题。
			// 早期实现把它当新条目，导致 export→import 往返后条数增殖、id 退化成 hash。
			if (!metaLine) {
				const prev = out.length > fileStart ? out[out.length - 1] : null;
				if (prev) {
					const extra = ("## " + cur.title + "\n" + cur.lines.join("\n")).trim();
					prev.body = (prev.body ? prev.body + "\n" : "") + extra;
					prev.text = (prev.title + "\n" + prev.body).trim();
				}
				cur = null;
				return;
			}
			// id 不一定是 uuid：既有 uuid，也有 `semantic-20261209` 这类语义化 id。
			// 一律取反引号里的原值，保证 export/import 往返不改 id。
			const rawId = metaLine.match(/\|\s*id:\s*`([^`]+)`/);
			const created = metaLine.match(/created:\s*([0-9-]+)/);
			const category = metaLine.match(/category:\s*([a-z]+)/);
			const body = cur.lines.filter((l) => !/^\|\s*id:/.test(l) && l.trim() !== "---").join("\n").trim();
			const text = (cur.title + "\n" + body).trim();
			out.push({
				topic,
				title: cur.title,
				text,
				body,
				id: rawId ? rawId[1] : "h" + createHash("sha256").update(text).digest("hex").slice(0, 23),
				created: created ? created[1] : undefined,
				category: category ? category[1] : undefined,
				// 生命周期/分层字段（scope/projectId/triggers/validUntil/supersededBy/tags）
				// 由 addEntry 写进 meta 行，这里解回来；缺了就空对象，退回旧行为。
				extra: decodeSnapshotExtra(metaLine),
			});
		};
		for (const line of lines) {
			if (line.startsWith("## ")) {
				push();
				cur = { title: line.slice(3).trim(), lines: [] };
			} else if (cur) cur.lines.push(line);
		}
		push();
	}
	return out;
}

/** 内容稳定的 id：同 ns 下同样文本 → 同样 id → 重复写不产生重复条目。 */
export function contentId(ns, text) {
	return createHash("sha256").update(ns + "\0" + text).digest("hex").slice(0, 24);
}

/** 元数据里没写 created 就补今天，保证时间过滤与"新旧判断"永远可用。 */
function withDefaults(metadata, extra) {
	const out = { ...(metadata || {}) };
	if (!out.created) out.created = new Date().toISOString().slice(0, 10);
	if (extra.topic && !out.topic) out.topic = extra.topic;
	if (extra.tags && out.tags === undefined) out.tags = extra.tags;
	if (extra.source && !out.source) out.source = extra.source;
	return out;
}

/**
 * 字符 3-gram Dice 相似度（0..1）。判查重只用它，不用 BM25：
 * BM25 的分数随语料规模漂移，同一条文本换个库就变一倍，做不了绝对阈值。
 * 标点与空白先归一化，避免"多一个句号就判成不同"。
 */
export function similarity(a, b) {
	const norm = (s) =>
		String(s || "")
			.replace(/\s+/g, "")
			.replace(/[，。；：、！？（）()【】\[\]{}"'“”‘’《》·…—]/g, "");
	const x = norm(a);
	const y = norm(b);
	if (!x || !y) return 0;
	if (x === y) return 1;
	const grams = (s) => {
		const m = new Map();
		for (let i = 0; i < s.length - 2; i++) {
			const g = s.slice(i, i + 3);
			m.set(g, (m.get(g) || 0) + 1);
		}
		return m;
	};
	const gx = grams(x);
	const gy = grams(y);
	let inter = 0;
	let total = 0;
	for (const [g, n] of gx) {
		total += n;
		inter += Math.min(n, gy.get(g) || 0);
	}
	for (const [, n] of gy) total += n;
	return total === 0 ? 0 : (2 * inter) / total;
}

/**
 * 把 `7d` / `24h` / `90m` / `2w` / `2026-12-01` 解析成日期字符串。
 * 相对量按"现在往前推"算，返回 YYYY-MM-DD（metadata.created 就是这种字符串）。
 */
export function parseSince(value) {
	const s = String(value ?? "").trim();
	if (!s) return null;
	const rel = /^(\d+)\s*([mhdw])$/i.exec(s);
	if (rel) {
		const unitMs = { m: 60000, h: 3600000, d: 86400000, w: 604800000 }[rel[2].toLowerCase()];
		return new Date(Date.now() - Number(rel[1]) * unitMs).toISOString().slice(0, 10);
	}
	if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
	throw new Error("dsh-fact-memory recall: since 支持 90m / 24h / 7d / 2w / 2026-12-01 这几种写法，收到: " + s);
}

/** 现有主题文件（快照目录里的 *.md 文件名就是 topic），用来发现"新写法"的漂移。 */
export function knownTopics(memoryRoot) {
	try {
		if (!memoryRoot || !fs.existsSync(memoryRoot)) return [];
		return fs
			.readdirSync(memoryRoot)
			.filter((f) => f.endsWith(".md"))
			.map((f) => f.slice(0, -3))
			.sort();
	} catch {
		return [];
	}
}

/**
 * topic 别名归一：支持短名（"通用技术" -> "通用技术方法与踩坑.md"），
 * 现在把这一容错找回来。精确命中原样返回；否则做双向包含匹配，
 * 命中唯一才算别名（"Display" -> "Display排障知识"），
 * 命中多个或零个返回 null，让调用方走警告路径。
 */
export function resolveTopicAlias(topic, memoryRoot) {
	const t = String(topic ?? "").trim();
	if (!t) return null;
	const known = knownTopics(memoryRoot);
	if (!known.length) return null;
	if (known.includes(t)) return t;
	const hits = known.filter((k) => k.startsWith(t) || t.startsWith(k) || k.includes(t) || t.includes(k));
	return hits.length === 1 ? hits[0] : null;
}


// ---- 自动召回的第二个门禁：字面加权分 ----
//
// 为什么光有向量分不够：余弦只说「语义空间里靠得近」，分不开「语义相近但本轮用不上」。
// 实测十来个真实查询——「整理一下改动看看提交历史有没有问题」对「代码 review 展示方式」
// 余弦 0.786，而真正该命中的「板卡黑屏不出图」是 0.800，两个数字分不出对错。
// 字面加权分分得出：无关命中落在 0.00-0.64，相关命中落在 3.4-7.0，中间一段空档。
//
// 这套打分不是临时凑的：同机的 dsh-lite-memory 就用它（阈值同为 MATCH_FLOOR=2.4），
// 它每轮注入的条目明显更贴题。这里只取它最能说明问题的那几项，不做 IDF、同槽位
// 去重和 RRF 融合——那些是它自己那套存储的配套，与「这条记忆对本轮有没有用」无关。
const LITERAL_FLOOR = 1.4;
// 向量余弦的相关下限（实测 qwen3-emb-4b：相关查询 top1 在 0.44-0.73，无关查询最高 0.358，
// 0.40 落在空档里）。语义命中常常与查询没有共同用词，所以 hybrid 下它是一条独立通道，
// 不能被字面门槛截掉——那正是语义腿存在的意义。
const VECTOR_FLOOR = 0.4;
const LITERAL_WEIGHT = { title: 3, keywords: 4, summary: 1.5, phrase: 2, trigger: 3 };
// 单字 trigger（"推"、"改"）在任何句子里都能撞上，只制造噪声：至少两个字才算命中。
const TRIGGER_MIN_CHARS = 2;

/** NFKC + 空白折叠 + 截断：全角半角、多余空格不该影响匹配。 */
function literalText(value, max) {
	if (typeof value !== "string") return "";
	return value.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, max);
}

function asciiWordsOf(text) {
	return literalText(text, 400).toLowerCase().match(/[a-z0-9]+/g) || [];
}

/**
 * CJK 连续二元组 + 长度≥3 的 ascii 整词。两者分工是刻意的：
 *
 * - 中文没有分词器时二元组最稳（"周报"/"工时" 这种词内组合天然有意义）。
 * - 拉丁文必须按整词。若也切二元组，"nonexistent" 与 "console" 共享 "on"、
 *   "thing" 与 "log" 共享 "og"，无关条目就能拿到 1.13 分（实测），这是纯噪声。
 *   hdmitx / aats 这类标识符同理：切碎后 "aa"、"at" 到处都有。
 */
function literalGrams(text) {
	const t = literalText(text, 400).toLowerCase();
	const set = new Set();
	for (const seg of t.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) || []) {
		for (let i = 0; i + 1 < seg.length; i++) set.add(seg.slice(i, i + 2));
	}
	for (const word of asciiWordsOf(text)) if (word.length >= 3) set.add(word);
	return set;
}

/**
 * 一段文本对查询的字面命中分。
 * 分母取 min(查询 gram 数, 12)：短查询不会被长文档稀释，长查询也不会靠堆词刷分。
 */
function literalHit(queryGrams, text, weight) {
	if (!text || queryGrams.size === 0) return 0;
	const pool = literalGrams(text);
	let shared = 0;
	for (const gram of queryGrams) if (pool.has(gram)) shared++;
	if (shared === 0) return 0;
	return (shared / Math.max(1, Math.min(queryGrams.size, 12))) * weight;
}

/**
 * 最长公共连续片段（按字符）。四个字以上连着重合，基本就是"在说同一件事"，
 * 比零散二元组命中有力得多——二元组会把"黑屏"和"屏幕"算成相近，连续片段不会。
 */
function longestRun(a, b) {
	const strip = (v) => literalText(v, 120).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
	const left = strip(a);
	const right = strip(b);
	if (!left || !right) return 0;
	let best = 0;
	let prev = new Array(right.length + 1).fill(0);
	for (let i = 1; i <= left.length; i++) {
		const row = new Array(right.length + 1).fill(0);
		for (let j = 1; j <= right.length; j++) {
			if (left[i - 1] !== right[j - 1]) continue;
			row[j] = prev[j - 1] + 1;
			if (row[j] > best) best = row[j];
		}
		prev = row;
	}
	return best;
}

/**
 * 一条记忆对查询的字面相关度。只有标题、关键词（tags）和正文开头参与，
 * 因为召回要的是「这条讲的是不是这件事」，不是「里面提到过多少次这些字」。
 *
 * 全部本地计算，不依赖任何服务：embedding 是可选依赖，相关性判断不能跟着它一起失效。
 * @returns {{ score: number, hints: string[] }}
 */
export function literalScore(query, entry) {
	const raw = literalText(query, 400);
	if (!raw || !entry) return { score: 0, hints: [] };
	const grams = literalGrams(raw);
	if (grams.size === 0) return { score: 0, hints: [] };
	const hints = [];
	let score = 0;
	const meta = entry.metadata || {};
	const titleText = meta.title || entry.title || "";
	const title = literalHit(grams, titleText, LITERAL_WEIGHT.title);
	if (title > 0) {
		score += title;
		hints.push("title");
	}
	// triggers 是手写的「这句话在说什么」提示词：查询里原样出现就算强证据，
	// 不参与 gram 那种碎匹配。这是从轻量记忆插件学来的一招——它的注入准确
	// 不是算法更聪明，而是每条都写了触发词。最多认两个，避免长清单堆分。
	const triggers = Array.isArray(meta.triggers) ? meta.triggers : [];
	if (triggers.length) {
		const said = raw.toLowerCase();
		let hits = 0;
		for (const t of triggers) {
			const word = literalText(t, 40).toLowerCase();
			if (!word || word.length < TRIGGER_MIN_CHARS) continue;
			if (!said.includes(word)) continue;
			hits++;
			if (hits >= 2) break;
		}
		if (hits > 0) {
			score += LITERAL_WEIGHT.trigger * hits;
			hints.push("trigger" + (hits > 1 ? "x" + hits : ""));
		}
	}
	const keywordText = Array.isArray(meta.tags) ? meta.tags.join(" ") : meta.tags;
	const keyword = literalHit(grams, keywordText, LITERAL_WEIGHT.keywords);
	if (keyword > 0) {
		score += keyword;
		hints.push("keyword");
	}
	// 正文只看开头：一条记忆的前 300 字足够说明它讲什么，也把代价压在常数级。
	const body = String(entry.text || "").slice(0, 300);
	const summary = literalHit(grams, body, LITERAL_WEIGHT.summary);
	if (summary > 0) {
		score += summary;
		hints.push("summary");
	}
	// 连续重合是独立的强证据，与上面的碎词命中相加而不是取大：一句话几乎复述了
	// 另一句话时，即便单个二元组命中不多，也该排到前面。
	if (Math.max(longestRun(titleText, raw), longestRun(body, raw)) >= 4) {
		score += LITERAL_WEIGHT.phrase;
		hints.push("phrase");
	}
	return { score, hints };
}



/**
 * SQLite 存储与检索层（createMemClient 的实现）。
 *
 * 为什么是 SQLite 而不是外部服务：记忆库是几百到几千条的本地数据，实测 330 条
 * 全量读入 4.8ms、向量暴力扫描 1.04ms、单条写入 0.108ms——比一次 HTTP 往返还快。
 * node:sqlite 是 Node 内置模块，零编译、零依赖，正好对上「用户装个插件不该先装
 * 一个搜索引擎」这个诉求。数据落单文件，WAL 保证崩溃安全，多会话共享同一库时
 * 由 SQLite 自己处理并发。
 *
 * 保留的旧能力：markdown 快照（export/import）、append-only journal（recover 用）、
 * 写入查重（Dice）、内容 hash id（重复写不产生新条目）。
 */
export function createMemClient(opts = {}) {
	const cl = clampInt;
	const dbPath = String(opts.dbPath || "").trim() || defaultDbPath();
	const ns = String(opts.namespace || "dsh-memory").trim() || "dsh-memory";
	const memoryRoot = String(opts.memoryRoot || "").trim();
	const journalFile = String(opts.journalFile || "").trim() || (memoryRoot ? path.join(memoryRoot, ".journal.jsonl") : "");
	const stateFile = String(opts.stateFile || "").trim() || (memoryRoot ? path.join(memoryRoot, ".state.json") : "");
	const embedding = opts.embedding || null;
	// embedding 与普通请求的超时分开配：embedding 是慢操作（CPU 推理常常 >1s），
	// 用同一个 5s 会误杀；auto-recall 又把外层预算压到 800ms，所以这里必须能单独给。
	const requestTimeoutMs = cl(opts.timeoutMs, 500, 120000, 5000);
	const embeddingTimeoutMs = cl(opts.embedding?.timeoutMs ?? opts.timeoutMs, 500, 120000, 10000);
	// 单条上限从 24000 收到 8000：textRecall 的展示预算按 4000 估算，24000 的条目
	// 一条就撑爆整个返回（实测 30K 文本会让 hits 变空而 count 仍为 1）。
	const maxEntryChars = cl(opts.maxEntryChars, 2000, 200000, 8000);
	const dedupeThreshold = Number.isFinite(opts.dedupeThreshold) ? Number(opts.dedupeThreshold) : 0.9;
	// 分层（2026-12-17）：scope=project 的条目只在同一项目根下可见。
	// 项目根优先用配置的 projectRoot，缺省取宿主进程 cwd；算不出时 null，
	// 此时 project 条目对任何人不可见——宁可少给，不跨项目泄漏。
	const projectRoot = String(opts.projectRoot || "").trim();
	const projectId = projectKeyOf(projectRoot || process.cwd());

	// ---- 连接：进程内复用同一个 DatabaseSync，避免每次调用重新打开 ----
	let db = null;
	function openDb() {
		if (db) return db;
		const dir = path.dirname(dbPath);
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		db = new DatabaseSync(dbPath);
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("PRAGMA synchronous = NORMAL");
		db.exec(`CREATE TABLE IF NOT EXISTS entries(
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL DEFAULT '',
			body TEXT NOT NULL,
			topic TEXT NOT NULL DEFAULT '',
			created TEXT NOT NULL DEFAULT '',
			source TEXT NOT NULL DEFAULT 'agent',
			tags TEXT NOT NULL DEFAULT '[]',
			extra TEXT NOT NULL DEFAULT '{}',
			vector BLOB,
			deleted INTEGER NOT NULL DEFAULT 0
		)`);
		db.exec("CREATE INDEX IF NOT EXISTS idx_entries_created ON entries(created)");
		db.exec("CREATE INDEX IF NOT EXISTS idx_entries_topic ON entries(topic)");
		db.exec("CREATE INDEX IF NOT EXISTS idx_entries_deleted ON entries(deleted)");
		return db;
	}

	/** 项目根 → 稳定短标识（真实路径 sha1 前 12 位）。算不出返回 null。 */
	function projectKeyOf(root) {
		try {
			const real = fs.realpathSync(String(root || ""));
			return createHash("sha1").update(real).digest("hex").slice(0, 12);
		} catch {
			return null;
		}
	}

	/** 只更新 extra JSON 字段（取代链、生命周期标记），不动正文与向量。 */
	function updateExtra(id, patch) {
		const row = openDb().prepare("SELECT extra FROM entries WHERE id = ?").get(id);
		if (!row) return null;
		const extra = { ...safeJson(row.extra, {}), ...patch };
		openDb().prepare("UPDATE entries SET extra = ? WHERE id = ?").run(JSON.stringify(extra), id);
		return extra;
	}

	/**
	 * 生命周期判定：被取代（supersededBy）或过期（validUntil）的条目默认不出现。
	 * 字段放在 metadata（extra JSON）里，不改表结构——存量条目没有这两个字段即为永久有效。
	 */
	function isLiveEntry(entry, now) {
		const m = entry.metadata || {};
		if (m.supersededBy) return false;
		if (m.validUntil) {
			const raw = String(m.validUntil);
			const t = Date.parse(raw);
			if (!Number.isNaN(t)) {
				// 纯日期（YYYY-MM-DD）对用户意味着「到那天结束」，不是「那天开始」。
				// Date.parse 给的是当天 00:00 UTC，直接比会让条目提前一天失效；
				// 补到当天末尾再判。
				const dayEnd = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? t + 86400000 - 1 : t;
				if (dayEnd <= now) return false;
			}
		}
		return true;
	}

	/**
	 * 分层判定：global 处处可见；project 只在同 projectId 可见；
	 * 没有任何 scope 字段的存量条目按 global 处理（向后兼容，零迁移）。
	 */
	function visibleInScope(entry, pid) {
		const m = entry.metadata || {};
		const scope = String(m.scope || "").trim();
		if (!scope || scope === "global") return true;
		if (scope === "project") return pid !== null && String(m.projectId || "") === pid;
		return true;
	}

	/** 把一行数据库记录还原成对外的 entry 形状。 */
	function rowToEntry(row, withVector = false) {
		const tags = safeJson(row.tags, []);
		const extra = safeJson(row.extra, {});
		const metadata = { ...extra, created: row.created, title: row.title, source: row.source, topic: row.topic };
		if (Array.isArray(tags) && tags.length) metadata.tags = tags;
		if (row.deleted) metadata.deleted = true;
		const entry = { id: row.id, text: row.body, metadata };
		if (withVector && row.vector) entry.vector = blobToVector(row.vector);
		return entry;
	}

	/** 全量读入。几百到几千条时这是最省事的做法（见文件头实测）。 */
	function loadAll({ includeDeleted = false, withVector = false } = {}) {
		const sql = "SELECT * FROM entries" + (includeDeleted ? "" : " WHERE deleted = 0");
		return openDb().prepare(sql).all().map((r) => rowToEntry(r, withVector));
	}

	function saveEntry({ id, title, body, topic, created, source, tags, extra, vector }) {
		openDb().prepare(
			`INSERT INTO entries(id,title,body,topic,created,source,tags,extra,vector,deleted)
			 VALUES(?,?,?,?,?,?,?,?,?,0)
			ON CONFLICT(id) DO UPDATE SET
				title=excluded.title, body=excluded.body, topic=excluded.topic,
				created=excluded.created, source=excluded.source, tags=excluded.tags,
				extra=excluded.extra,
				-- 向量用 COALESCE 保留旧值：一次 embedding 抖动（401/超时）不该把一条
				-- 已经算好的向量冲成 NULL。语义腿是可选增强，但「增强失败」不等于「删掉
				-- 已有增强」——这会永久降级检索质量且下一次 store 也补不回来。
				vector=COALESCE(excluded.vector, entries.vector), deleted=0`,
		).run(
			id,
			String(title || ""),
			String(body || ""),
			String(topic || ""),
			String(created || ""),
			String(source || "agent"),
			JSON.stringify(Array.isArray(tags) ? tags : []),
			JSON.stringify(extra && typeof extra === "object" ? extra : {}),
			vector ? vectorToBlob(vector) : null,
		);
		return id;
	}

	// ---- 向量：只在配了 embedding 时才算，没配就纯字面（不是降级，是另一个模式） ----
	//
	// 返回值必须是 {vector, error} 而不是裸向量或 null：embedding 是可选增强，失败
	// 不该让调用方崩，但失败也绝不能被静默吞掉——历史事故（330 条无向量却报成功）
	// 就是「catch 后返回 null」让一次 401 看起来像成功。现在错误随值一起返回，
	// 由各调用点决定是记 notes 还是进 health。
	async function embedQuery(text) {
		if (!embedding || !embedding.url) return { vector: null, error: null };
		try {
			const res = await fetchEmbedding(embedding, String(text).slice(0, 500), embeddingTimeoutMs);
			if (!Array.isArray(res) || !res.length) return { vector: null, error: "embedding endpoint returned empty vector" };
			return { vector: res, error: null };
		} catch (err) {
			return { vector: null, error: String(err?.message || err).slice(0, 200) };
		}
	}

	/** 语义腿：全量暴力余弦。330 条 0.6ms，3000 条 8ms，够用到个人记忆库的极限。 */
	function vectorLeg(queryVector, entries) {
		if (!queryVector || !entries.length) return [];
		const out = [];
		for (const e of entries) {
			if (!e.vector || e.vector.length !== queryVector.length) continue;
			out.push({ id: e.id, score: cosine(queryVector, e.vector) });
		}
		return out.sort((a, b) => b.score - a.score);
	}

	/** 词法腿：本地字面加权分（标题/标签/正文开头 + 连续重合加分）。不依赖任何服务。 */
	function lexicalLeg(query, entries) {
		return entries
			.map((e) => ({ id: e.id, score: literalScore(query, e).score }))
			.filter((h) => h.score > 0)
			.sort((a, b) => b.score - a.score);
	}

	async function recall(args = {}) {
		const query = String(args.query ?? "").trim();
		if (!query) throw new Error("dsh-fact-memory recall: query is required");
		const k = cl(args.k, 1, 50, 5);
		const includeDeleted = args.includeDeleted === true;
		const withVector = Boolean(embedding && embedding.url);
		let entries = loadAll({ includeDeleted, withVector });

		// ---- 过滤：topic / tags / since / 显式字段过滤（不再是 ES DSL，直白对象） ----
		const notes = [];
		const topic = String(args.topic ?? "").trim();
		if (topic) entries = entries.filter((e) => String(e.metadata.topic || "").includes(topic));
		const tagsFilter = parseTags(args.tags);
		if (tagsFilter.length) {
			entries = entries.filter((e) => {
				const own = Array.isArray(e.metadata.tags) ? e.metadata.tags : [];
				return tagsFilter.some((t) => own.includes(t));
			});
		}
		const since = parseSince(args.since);
		if (since) {
			// parseSince 返回的是 YYYY-MM-DD 字符串，而 Date.parse 返回毫秒数，
			// 拿 number 和 string 比会走 ToNumber("2026-12-01")=NaN，恒 false——
			// since 曾经 100% 不生效，还在 notes 里写「过滤掉 N 条」掩盖了它。
			const sinceMs = Date.parse(since);
			const before = entries.length;
			entries = entries.filter((e) => {
				const t = Date.parse(String(e.metadata.created || ""));
				return !Number.isNaN(t) && !Number.isNaN(sinceMs) && t >= sinceMs;
			});
			if (entries.length < before) notes.push("since 过滤掉 " + (before - entries.length) + " 条");
		}
		// asOf：点时间召回——只看 asOf 当时已经存在的条目。schema 与工具描述一直
		// 宣传这个参数，但实现里从来没读过它，传了等于没传。
		const asOf = String(args.asOf ?? "").trim();
		if (asOf) {
			const asOfMs = Date.parse(asOf);
			if (!Number.isNaN(asOfMs)) {
				const before = entries.length;
				entries = entries.filter((e) => {
					const t = Date.parse(String(e.metadata.created || ""));
					return !Number.isNaN(t) && t <= asOfMs;
				});
				if (entries.length < before) notes.push("asOf 过滤掉 " + (before - entries.length) + " 条（创建时间晚于 " + asOf + "）");
			}
		}
		const filter = args.filter && typeof args.filter === "object" ? args.filter : null;
		if (filter) entries = applyPlainFilter(entries, filter, notes);

		// ---- 分层 + 生命周期：默认只给「当前项目可见且仍有效」的条目 ----
		const history = args.history === true;
		const now = Date.now();
		// projectRoot 留空时 projectId 退化成宿主 cwd，换目录/重启就漂移；发现库里
		// 有 project 条目却没配根，要明说，否则用户以为条目「丢了」。
		if (!projectRoot && entries.some((e) => String(e.metadata.scope || "") === "project")) {
			notes.push("projectRoot 未配置：project 条目按宿主 cwd 计算可见性，换会话/目录可能看不到它们");
		}
		const beforeVisible = entries.length;
		// history:true 是显式查询历史，连跨项目的条目一起给（描述里就是这么承诺的）；
		// 默认才做分层过滤，避免跨项目泄漏。
		entries = history ? entries : entries.filter((e) => visibleInScope(e, projectId));
		if (beforeVisible - entries.length > 0) notes.push("跨项目隐藏 " + (beforeVisible - entries.length) + " 条");
		if (!history) {
			const beforeLive = entries.length;
			entries = entries.filter((e) => isLiveEntry(e, now));
			const expired = beforeLive - entries.length;
			if (expired > 0) notes.push("已隐藏 " + expired + " 条失效记忆（被取代或已过期；history:true 可查）");
		}

		if (!entries.length) return { namespace: ns, query, mode: "empty", hits: [], notes, count: 0 };

		// ---- 两路检索 + RRF 融合 ----
		const lexical = lexicalLeg(query, entries);
		const emb = withVector ? await embedQuery(query) : { vector: null, error: null };
		// embedding 失败要留痕：静默退回纯字面会让「混合检索」看起来生效其实没跑。
		if (emb.error) notes.push("向量腿不可用（" + emb.error + "），本次只走字面");
		const semantic = emb.vector ? vectorLeg(emb.vector, entries) : [];
		const hybrid = args.hybrid === false || semantic.length === 0 ? false : true;
		const fused = hybrid ? fuseRrf([lexical, semantic], 60) : lexical.map((h) => ({ id: h.id, score: h.score }));

		// recencyWeight：按新鲜度与检索相关性的线性混合重新打分，0 = 不加（默认）。
		//
		// 不能拿 RRF 名次分直接加新鲜度：hybrid 的 score 量纲是 1/(60+rank)≈0.01 级，
		// 而新鲜度项是 0..1，`score += 0.5 * fresh` 会让 w=0.5 时时间序完胜全部检索
		// 相关性（实测把语义/字面双路排序整个压平）。先把检索分归一化到 0..1 再混合。
		const recencyWeight = Number.isFinite(args.recencyWeight) ? Math.min(Math.max(args.recencyWeight, 0), 1) : 0;
		const maxFused = fused.reduce((m, h) => Math.max(m, h.score), 0) || 1;
		const byId = new Map(entries.map((e) => [e.id, e]));
		const scored = fused
			.map((h) => {
				const e = byId.get(h.id);
				if (!e) return null;
				let score = h.score / maxFused;
				if (recencyWeight > 0) {
					const age = ageDaysOf(e.metadata.created);
					const fresh = age === null ? 0 : 1 / (1 + age / 30);
					score = (1 - recencyWeight) * score + recencyWeight * fresh;
				}
				return { entry: e, score };
			})
			.filter(Boolean)
			.sort((a, b) => b.score - a.score);

		// 低分截断：查询与条目的弱词面关系不值得返回。
		// 门槛统一用 literalScore 而不是 score——hybrid 时 score 是 RRF 名次分
		// （1/(60+rank)，量纲 0.016 级），与字面分不可比，拿它当门槛会全部截光。
		const minScore = Number.isFinite(args.minScore) ? Number(args.minScore) : LITERAL_FLOOR;
		const vectorScoreById = new Map(semantic.map((h) => [h.id, h.score]));
		const pool = scored.slice(0, Math.max(k * 4, 20)).map((s) => ({
			id: s.entry.id,
			score: s.score,
			literal: literalScore(query, s.entry).score,
			vector: vectorScoreById.get(s.entry.id),
			text: s.entry.text,
			metadata: s.entry.metadata,
		}));
		// hybrid：字面或余弦任一过线即可——语义命中往往没有共同用词，只按字面截会把
		// 语义腿的成果全部丢掉（实测「屏幕点不亮」字面 0 分但余弦 0.49，对应条目正是
		// 「显示异常分段定位法」）。纯字面模式没有第二条通道，才只按字面截。
		const kept = pool.filter((h) =>
			hybrid
				? h.literal >= minScore || (Number.isFinite(h.vector) && h.vector >= VECTOR_FLOOR)
				: h.literal >= minScore,
		);
		// 文案要跟着判据走：hybrid 下的门槛是「字面与余弦都没过线」，只写「字面分 < X」
		// 会让人以为还有一条纯字面通道，排查时白绕一圈。
		if (pool.length > kept.length) {
			notes.push(
				"低相关截断 " + (pool.length - kept.length) + " 条（" +
				(hybrid ? "字面 < " + minScore + " 且余弦 < " + VECTOR_FLOOR : "字面 < " + minScore) + "）",
			);
		}
		const hits = kept.slice(0, k);
		if (hybrid) notes.push("hybrid: lexical + vector fused by RRF");
		else if (withVector) notes.push("lexical only (no vector match or hybrid:false)");
		else notes.push("lexical only (no embedding endpoint configured)");
		return { namespace: ns, query, mode: hybrid ? "hybrid" : "lexical", hits, notes, count: hits.length };
	}

	/**
	 * 自动召回专用：候选可以少，门禁不能松——但必须和 recall 用同一套判据。
	 *
	 * 历史 bug：这里曾只按字面分 `>= minLiteral` 再筛一道，而 recall 内部已经用
	 * 「字面过线 或 余弦过线」放行了语义命中，于是第二道纯字面过滤把刚放行的语义
	 * 命中全丢了。实测「屏幕点不亮」recall 返回 3 条（字面全 0、余弦 0.51/0.48/0.47，
	 * 全是显示排障条目），自动召回却 0 条——语义腿在自动召回路径上等于没接。
	 * 现在两道门禁同判据：字面 OR 余弦任一过线即放行。
	 */
	async function gatedRecall(query, o = {}) {
		const res = await recall({ query, k: cl(o.k, 1, 50, 3), hybrid: o.hybrid });
		// 语义腿失败要能进 health 的自诊断（autoRecall.lastError）：embedding 401/超时
		// 这类故障在自动召回路径上原本完全不可见，正是历史事故的排查盲区。
		const vecNote = (res.notes || []).find((n) => String(n).includes("向量腿不可用"));
		if (vecNote && typeof o.onError === "function") {
			try { o.onError(new Error(String(vecNote))); } catch { /* 上报失败不影响召回 */ }
		}
		const minLiteral = Number.isFinite(o.minLiteral) ? Number(o.minLiteral) : LITERAL_FLOOR;
		const minVector = Number.isFinite(o.minVector) ? Number(o.minVector) : VECTOR_FLOOR;
		const q = String(query ?? "");
		return res.hits
			.map((h) => ({ ...h, literal: literalScore(q, h).score, mode: res.mode }))
			.filter((h) => h.literal >= minLiteral || (Number.isFinite(h.vector) && h.vector >= minVector))
			// 字面强的排前面；纯语义命中的字面都是 0，按余弦降序——不能拿 score（RRF 名次分）
			// 当主序，那是 1/(60+rank) 量纲，语义命中的相对优劣会被名次粒度抹平。
			.sort((a, b) => b.literal - a.literal || (b.vector ?? 0) - (a.vector ?? 0) || b.score - a.score);
	}

	async function store(args = {}) {
		return storeImpl(args);
	}

	// 名字如实：这里没有锁，防重与写入之间是 TOCTOU（查重后 await embedding，
	// 期间另一个会话可能写进同一条）。真正的并发保护靠内容 hash id + upsert 幂等。
	async function storeImpl(args) {
		const text = String(args.text ?? "").trim();
		if (!text) throw new Error("dsh-fact-memory store: text is required");
		if (text.length > maxEntryChars) {
			throw new Error(
				"dsh-fact-memory store: text is " + text.length + " chars, over the " + maxEntryChars +
				" limit. Split it into several entries (one fact each) instead of one giant blob.",
			);
		}
		// 写入即挡凭据：记忆库会被 export 成 markdown、也可能被同步，明文密钥不该进来。
		const secret = findSecret(text);
		if (secret) {
			throw new Error(
				"dsh-fact-memory store: refused — the text looks like a plaintext credential (" + secret +
				"). Store where to find it instead (file path, credential name), never the value.",
			);
		}

		const meta = withDefaults(parseMetadataArg(args.metadata), {
			created: new Date().toISOString().slice(0, 10),
			source: args.source ? String(args.source) : "agent",
		});
		const topic = String(args.topic ?? meta.topic ?? "").trim();
		if (topic) meta.topic = topic;
		else delete meta.topic;
		const tags = parseTags(args.tags);
		if (tags.length) meta.tags = tags;
		// triggers 与 tags 的区别：tags 是分类（"周报"），triggers 是「用户会怎么问」
		// （"上次"、"又出现"）。前者用于过滤，后者用于召回，不能混用。
		const triggers = parseTags(args.triggers);
		if (triggers.length) meta.triggers = triggers;

		const id = String(args.id ?? "").trim() || contentId(ns, text);
		const title = String(meta.title || text.split("\n")[0] || "").trim().slice(0, 120);
		meta.title = title;

		// 查重：只在没显式给 id、且没 force 时做，避免把有意覆盖当成重复。
		const notes = [];
		let replaced = null;
		// 分层：默认 global（保持既有行为不变），显式 project 才按项目根隔离。
		const scopeIn = String(args.scope ?? "").trim();
		let scope = scopeIn === "project" ? "project" : "global";
		if (scope === "project" && projectId === null) {
			scope = "global";
			notes.push("projectRoot 不可用，本条按 global 写入");
		}
		meta.scope = scope;
		if (scope === "project") meta.projectId = projectId;
		// 生命周期：validUntil 到点即失效（日期或完整时间都接受，落库统一成 YYYY-MM-DD）。
		const validUntil = String(args.validUntil ?? "").trim();
		if (validUntil) {
			const t = Date.parse(validUntil);
			if (Number.isNaN(t)) throw new Error("dsh-fact-memory store: validUntil is not a valid date (" + validUntil + ")");
			meta.validUntil = new Date(t).toISOString().slice(0, 10);
		}
		if (!args.id && args.force !== true) {
			const dup = findNearDuplicate(text, loadAll(), dedupeThreshold);
			if (dup) {
				return {
					ok: false,
					namespace: ns,
					refused: "near-duplicate",
					similar: { id: dup.entry.id, similarity: Number(dup.similarity.toFixed(3)), title: dup.entry.metadata.title || "" },
					hint: "A nearly identical memory already exists. Reuse that id to update it, or pass force:true to write anyway.",
				};
			}
		}

		if (args.id) {
			const prev = openDb().prepare("SELECT id,body FROM entries WHERE id = ?").get(id);
			if (prev) {
				replaced = { id, beforeChars: String(prev.body || "").length, afterChars: text.length };
				meta.created = meta.created || new Date().toISOString().slice(0, 10);
			}
		}

		const emb = embedding && embedding.url ? await embedQuery(text) : { vector: null, error: null };
		const vector = emb.vector;
		if (emb.error) notes.push("向量未生成（" + emb.error + "），本条以后只能靠字面召回");
		const { extra, ...rest } = meta;
		saveEntry({
			id,
			title,
			body: text,
			topic: meta.topic || "",
			created: meta.created,
			source: meta.source,
			tags,
			extra: { ...(rest || {}), ...(extra || {}) },
			vector,
		});

		// 取代链：把旧条目标记为「已被取代」，检索默认不再出现，但条目本体保留。
		// 先写新条目再标旧条目：中途失败时宁可两条都在（可见的冲突），也不要旧条目消失而新条目没落库。
		const supersedes = String(args.supersedes ?? "").trim();
		if (supersedes && supersedes !== id) {
			const old = updateExtra(supersedes, {
				supersededBy: id,
				validUntil: new Date().toISOString().slice(0, 10),
			});
			if (old === null) notes.push("supersedes: 找不到 " + supersedes + "（本条已写入，旧条目标记失败）");
			else notes.push("已取代 " + supersedes);
		}

		// markdown 快照（配了 memoryRoot 才写）：人可读的副本，不是权威。
		let snapshot = null;
		if (memoryRoot) {
			// 先备份旧文件内容再删：先删后写时若 append 失败（磁盘满、topic 含非法字符），
			// 旧副本已经没了，notes 里只有一句失败，快照就永久缺这条。失败要能写回旧内容。
			const topicName = meta.topic || "default";
			const snapFile = resolveTopicFile(memoryRoot, topicName);
			let backup = null;
			try {
				backup = fs.existsSync(snapFile) ? fs.readFileSync(snapFile, "utf8") : null;
			} catch { /* 读不到就不备份 */ }
			try {
				removeEntry({ root: memoryRoot, id });
				snapshot = appendEntry({ root: memoryRoot, topic: topicName, text, id, created: meta.created, source: meta.source, extra: meta });
			} catch (err) {
				if (backup !== null) {
					try { fs.writeFileSync(snapFile, backup, "utf8"); } catch { /* 回滚也失败，只能靠 notes 告知 */ }
				}
				notes.push("markdown snapshot failed: " + String(err?.message || err));
			}
		}
		// journal 写失败不能静默：它是 recover 的唯一增量来源。
		const journalError = journalFile
			? appendJournal(journalFile, { op: "store", id, text, metadata: meta, at: new Date().toISOString() })
			: null;
		if (journalError) notes.push(journalError);

		return {
			ok: true,
			namespace: ns,
			id,
			title,
			topic: meta.topic || null,
			created: meta.created,
			vector: vector ? vector.length : null,
			// 向量没生成要说出来：静默返回 vector:null 让调用方以为一切正常，
			// 而这条记忆此后只能靠字面召回（历史 401 事故就是这么发生的）。
			...(emb.error ? { vectorError: emb.error } : {}),
			replaced,
			snapshot: snapshot ? snapshot.file : null,
			notes: notes.length ? notes : undefined,
		};
	}

	async function list(args = {}) {
		const size = cl(args.size, 1, 200, 20);
		const from = cl(args.from, 0, 1e9, 0);
		// scope/lifecycle 都在 extra JSON 里，SQL 过滤不了，改内存过滤（几百条规模无压力）。
		const history = args.history === true;
		const now = Date.now();
		const topic = String(args.topic ?? "").trim();
		const all = loadAll({ includeDeleted: args.includeDeleted === true })
			.sort((a, b) => String((b.metadata || {}).created || "").localeCompare(String((a.metadata || {}).created || "")))
			.filter((e) => visibleInScope(e, projectId) && (history || isLiveEntry(e, now))
				&& (!topic || String((e.metadata || {}).topic || "") === topic));
		const entries = all.slice(from, from + size);
		return { namespace: ns, total: all.length, size, from, count: entries.length, entries };
	}

	async function listAll(args = {}) {
		return list({ ...args, size: 200 });
	}

	async function forget(args = {}) {
		const id = String(args.id ?? "").trim();
		if (!id) throw new Error("dsh-fact-memory forget: id is required");
		const hard = args.hard === true;
		const info = hard
			? openDb().prepare("DELETE FROM entries WHERE id = ?").run(id)
			: openDb().prepare("UPDATE entries SET deleted = 1, vector = NULL WHERE id = ?").run(id);
		if (!info.changes) throw new Error("dsh-fact-memory forget: no entry with id " + id);
		let snapshot = null;
		if (memoryRoot) {
			try {
				snapshot = removeEntry({ root: memoryRoot, id });
			} catch { /* 快照删不掉不影响主库 */ }
		}
		if (journalFile) appendJournal(journalFile, { op: "forget", id, at: new Date().toISOString() });
		return { ok: true, namespace: ns, id, mode: hard ? "hard" : "soft", snapshot: snapshot ? snapshot.file : null };
	}

	async function recent(args = {}) {
		const n = cl(args.n, 1, 200, 10);
		const r = await list({ size: n });
		return { namespace: ns, count: r.entries.length, entries: r.entries };
	}

	async function duplicates(args = {}) {
		// 0 = 扫全库（工具文档的口径）。不能写成 `cl(args.maxScan, 1, 1e9, 0) || 1e9`：
		// clampInt 会先把 0 钳到下限 1（truthy），`|| 1e9` 永远不触发——实测传 0 只扫 1 条。
		const rawScan = args.maxScan === undefined || args.maxScan === null ? 0 : Number(args.maxScan);
		const maxScan = rawScan === 0 ? 1e9 : cl(rawScan, 1, 1e9, 1e9);
		const minSimilarity = Number.isFinite(args.minSimilarity) ? args.minSimilarity : 0.9;
		const k = cl(args.k, 1, 50, 10);
		const all = loadAll().slice(0, maxScan);
		const pairs = [];
		for (let i = 0; i < all.length; i++) {
			for (let j = i + 1; j < all.length; j++) {
				const s = similarity(all[i].text, all[j].text);
				if (s < minSimilarity) continue;
				pairs.push({
					a: { id: all[i].id, title: all[i].metadata.title || "" },
					b: { id: all[j].id, title: all[j].metadata.title || "" },
					similarity: Number(s.toFixed(3)),
				});
			}
			if (pairs.length > 500) break;
		}
		pairs.sort((x, y) => y.similarity - x.similarity);
		return {
			namespace: ns, scanned: all.length, minSimilarity, groups: pairs.slice(0, k),
			hint: pairs.length ? "Highly similar entries in the same group: forget all but one if they are truly duplicates; ignore if same topic but different facts." : undefined,
		};
	}

	async function health() {
		// withVector:true 是必须的：loadAll 默认不读 BLOB，否则统计永远显示 0 条有向量。
		const all = loadAll({ includeDeleted: true, withVector: true });
		const live = all.filter((e) => !e.metadata.deleted);
		let dbBytes = 0;
		try { dbBytes = fs.statSync(dbPath).size; } catch { /* 库还没落盘 */ }
		let embeddingState = { configured: Boolean(embedding && embedding.url) };
		if (embeddingState.configured) {
			const emb = await embedQuery("health");
			embeddingState = {
				...embeddingState,
				ok: Boolean(emb.vector),
				dim: emb.vector ? emb.vector.length : null,
				url: embedding.url,
			};
			if (emb.error) embeddingState.error = emb.error;
		}
		// 向量维度分布：换模型/换端点后旧向量与新查询维度不一致，vectorLeg 里直接
		// continue 跳过且不计数，health 却仍显示「N 条有向量」——历史 401 事故的同型盲区。
		const dims = {};
		for (const e of all) {
			if (!e.vector) continue;
			const d = e.vector.length;
			dims[d] = (dims[d] || 0) + 1;
		}
		const currentDim = embeddingState.dim ?? null;
		const mismatched = currentDim ? all.filter((e) => e.vector && e.vector.length !== currentDim).length : 0;
		// 容量治理：没有衰减/归档机制，至少把年龄分布暴露出来，便于决定要不要清理。
		const age = (() => {
			const buckets = { lt30: 0, d30to90: 0, d90to180: 0, gt180: 0 };
			let oldestDays = 0;
			for (const e of live) {
				const days = ageDaysOf(e.metadata.created);
				if (days === null) continue;
				oldestDays = Math.max(oldestDays, days);
				if (days < 30) buckets.lt30++;
				else if (days < 90) buckets.d30to90++;
				else if (days < 180) buckets.d90to180++;
				else buckets.gt180++;
			}
			return { ...buckets, oldestDays };
		})();
		let journalBacklog = 0;
		if (journalFile && fs.existsSync(journalFile)) {
			journalBacklog = fs.readFileSync(journalFile, "utf8").split("\n").filter((l) => l.trim()).length;
		}
		return {
			namespace: ns,
			exists: fs.existsSync(dbPath),
			count: live.length,
			withVector: all.filter((e) => e.vector !== undefined).length,
			vectors: { dims, currentDim, mismatched },
			age,
			db: { path: dbPath, bytes: dbBytes, deleted: all.length - live.length },
			markdown: memoryRoot ? { root: memoryRoot, files: fs.existsSync(memoryRoot) ? fs.readdirSync(memoryRoot).filter((f) => f.endsWith(".md")).length : 0 } : null,
			embedding: embeddingState,
			journalBacklog,
		};
	}

	async function exportMarkdown(args = {}) {
		const root = String(args.root || memoryRoot || "").trim();
		if (!root) throw new Error("dsh-fact-memory export: no snapshot directory (set config.memoryRoot or pass root)");
		if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
		// 安全闸：export 是整目录覆盖，会把 root 下所有 .md 删掉。目标目录里既没有
		// 本插件的元数据行、也不是空目录时，几乎一定是 root 传错（比如指到 projects/
		// 或工作区根）——此时拒绝，而不是把用户的 README/AGENTS.md 抹掉。
		const existing = fs.existsSync(root) ? fs.readdirSync(root).filter((f) => f.endsWith(".md")) : [];
		if (existing.length && args.force !== true) {
			const looksLikeSnapshot = existing.some((f) => {
				try {
					return fs.readFileSync(path.join(root, f), "utf8").includes("| id: `");
				} catch {
					return false;
				}
			});
			if (!looksLikeSnapshot) {
				throw new Error(
					"dsh-fact-memory export: " + root + " 下有 " + existing.length + " 个 .md，但没有任何本插件条目" +
					"（找不到 \"| id: `\" 元数据行）。看起来不是快照目录，拒绝覆盖；确认无误请传 force:true",
				);
			}
		}
		const all = loadAll();
		// 整目录重写：先清掉旧 .md，避免已删条目留在快照里。
		for (const name of fs.readdirSync(root)) if (name.endsWith(".md")) fs.unlinkSync(path.join(root, name));
		for (const e of all) {
			appendEntry({
				root,
				topic: e.metadata.topic || "default",
				text: e.text,
				id: e.id,
				created: e.metadata.created || new Date().toISOString().slice(0, 10),
				source: e.metadata.source || "agent",
				extra: e.metadata,
			});
		}
		writeStateFile(stateFile, { lastSnapshotAt: new Date().toISOString(), entries: all.length });
		return { ok: true, namespace: ns, root, entries: all.length, files: fs.readdirSync(root).filter((f) => f.endsWith(".md")).length };
	}

	async function importMarkdown(args = {}) {
		const root = String(args.root || memoryRoot || "").trim();
		if (!root) throw new Error("dsh-fact-memory import: no snapshot directory (set config.memoryRoot or pass root)");
		const parsed = parseMarkdownDir(root);
		const rebuild = args.rebuild === true;
		// 解析 0 条却 rebuild 是灾难：先清库、再什么都没写回，还报 ok:true。
		if (rebuild && !parsed.length) {
			throw new Error("dsh-fact-memory import: " + root + " 解析出 0 条条目，拒绝清库重建（检查快照路径与格式）");
		}
		if (rebuild) {
			// 清库前留一份 db 副本：rebuild 是唯一会整体抹掉数据的路径，要能退回。
			try {
				if (fs.existsSync(dbPath)) fs.copyFileSync(dbPath, dbPath + ".before-rebuild");
			} catch { /* 备份失败不阻止重建，下面的事务保证不会半途而废 */ }
		}
		const db = openDb();
		// 事务：rebuild 是「先删后写」，没有事务时中途异常会留下半个库。
		db.exec("BEGIN");
		try {
			if (rebuild) db.exec("DELETE FROM entries");
			let written = 0;
			for (const e of parsed) {
				const snapExtra = { ...(e.extra || {}) };
				const snapTags = Array.isArray(snapExtra.tags) ? snapExtra.tags : [];
				delete snapExtra.tags;
				saveEntry({
					id: e.id,
					title: e.title,
					body: e.text,
					topic: e.topic === "default" ? "" : e.topic,
					created: e.created || new Date().toISOString().slice(0, 10),
					source: "import-markdown",
					tags: snapTags,
					extra: snapExtra,
					vector: null,
				});
				written++;
			}
			db.exec("COMMIT");
			return { ok: true, namespace: ns, root, parsed: parsed.length, written, rebuild };
		} catch (err) {
			try { db.exec("ROLLBACK"); } catch { /* 回滚失败也把原始错误抛出去 */ }
			throw err;
		}
	}

	async function recover(args = {}) {
		const root = String(args.root || memoryRoot || "").trim();
		if (!root) throw new Error("dsh-fact-memory recover: no snapshot directory (set config.memoryRoot or pass root)");
		const restored = await importMarkdown({ root, rebuild: true });
		const replayed = journalFile ? replayJournal(journalFile) : { stores: 0, forgets: 0 };
		let applied = 0;
		for (const rec of replayed.stores) {
			const meta = rec.metadata || {};
			// journal 里存的是 store 当时的完整 meta，生命周期/分层字段也在里面；
			// 早期实现硬写 extra:{}，recover 后 project 条目会变 global、被取代的条目复活。
			const lifeExtra = {};
			for (const k of SNAPSHOT_EXTRA_KEYS) {
				if (k === "tags") continue;
				if (meta[k] !== undefined && meta[k] !== null && meta[k] !== "") lifeExtra[k] = meta[k];
			}
			saveEntry({
				id: rec.id,
				title: String(meta.title || String(rec.text || "").split("\n")[0] || "").slice(0, 120),
				body: rec.text,
				topic: meta.topic || "",
				created: meta.created || new Date().toISOString().slice(0, 10),
				source: meta.source || "agent",
				tags: Array.isArray(meta.tags) ? meta.tags : [],
				extra: lifeExtra,
				vector: null,
			});
			applied++;
		}
		for (const id of replayed.forgets) {
			openDb().prepare("UPDATE entries SET deleted = 1 WHERE id = ?").run(id);
		}
		return {
			ok: true, namespace: ns, root,
			fromSnapshot: restored.written,
			journalStores: applied,
			journalForgets: replayed.forgets.length,
			count: loadAll().length,
		};
	}

	return {
		store, recall, gatedRecall, list, listAll, forget, recent, duplicates,
		health, exportMarkdown, importMarkdown, recover,
		/** 关掉底层连接：插件层按配置指纹缓存 client，配置变更时用它释放旧句柄。 */
		close() {
			try { db?.close?.(); } catch { /* 已关或不可关都不影响 */ }
			db = null;
		},
		// 供测试与内部使用
		_internal: { openDb, loadAll, dbPath, namespace: ns },
	};
}

function defaultDbPath() {
	return path.join(os.homedir(), ".dsh", "fact-memory", "facts.db");
}

function safeJson(text, fallback) {
	try {
		const v = JSON.parse(text);
		return v ?? fallback;
	} catch {
		return fallback;
	}
}

function parseTags(value) {
	if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
	if (typeof value !== "string" || !value.trim()) return [];
	return value.split(",").map((s) => s.trim()).filter(Boolean);
}

function parseMetadataArg(value) {
	if (value && typeof value === "object") return { ...value };
	if (typeof value !== "string" || !value.trim()) return {};
	try {
		const v = JSON.parse(value);
		return v && typeof v === "object" ? { ...v } : {};
	} catch (err) {
		throw new Error("dsh-fact-memory store: metadata is not valid JSON (" + String(err?.message || err) + ")");
	}
}

/** 直白的字段过滤：{topic:"...", created:"2026-12-01", title:"..."}，等值或前缀包含。 */
function applyPlainFilter(entries, filter, notes) {
	let out = entries;
	for (const [rawKey, rawValue] of Object.entries(filter)) {
		const key = String(rawKey).replace(/^metadata\./, "");
		const needle = String(rawValue ?? "");
		if (!needle) continue;
		const before = out.length;
		out = out.filter((e) => {
			const v = key === "text" ? e.text : key === "id" ? e.id : e.metadata[key];
			if (v === undefined || v === null) return false;
			if (Array.isArray(v)) return v.some((x) => String(x).includes(needle));
			return String(v).includes(needle);
		});
		if (out.length < before) notes.push("filter " + key + "=\"" + needle + "\" 过滤掉 " + (before - out.length) + " 条");
	}
	return out;
}

/** 递归匹配分位数融合：两路的名次各自转 1/(k+rank)，相加。 */
function fuseRrf(legs, k = 60) {
	const acc = new Map();
	for (const leg of legs) {
		leg.forEach((hit, i) => {
			const add = 1 / (k + i + 1);
			acc.set(hit.id, (acc.get(hit.id) || 0) + add);
		});
	}
	return [...acc.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}

function findNearDuplicate(text, entries, threshold) {
	let best = null;
	for (const e of entries) {
		const s = similarity(text, e.text);
		if (s >= threshold && (!best || s > best.similarity)) best = { entry: e, similarity: s };
	}
	return best;
}

function vectorToBlob(vec) {
	const f = vec instanceof Float32Array ? vec : Float32Array.from(vec);
	return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

function blobToVector(blob) {
	const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
	return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

/**
 * 余弦相似度。必须真除以模长：早期版本只算点积，隐含「端点返回的向量已归一化」
 * 这个前提——本地 ollama 归一化了，但任意 OpenAI 兼容端点（vLLM、部分自建服务）
 * 不保证。一旦端点不归一化，点积就不是余弦，VECTOR_FLOOR=0.4 与实测空档全部失效，
 * 语义腿退化成按模长排序。
 */
function cosine(a, b) {
	let s = 0;
	let na = 0;
	let nb = 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		s += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	if (na === 0 || nb === 0) return 0;
	return s / Math.sqrt(na * nb);
}

async function fetchEmbedding(cfg, text, timeoutMs) {
	const url = normalizeEmbeddingUrl(cfg.url);
	const headers = { "content-type": "application/json" };
	const key = cfg.apiKey ? String(cfg.apiKey) : "";
	if (key) headers.authorization = "Bearer " + key;
	const res = await fetchWithTimeout(url, {
		method: "POST",
		headers,
		body: JSON.stringify({ model: cfg.model || "text-embedding-3-small", input: text }),
	}, timeoutMs);
	if (!res.ok) throw new Error("embedding endpoint answered HTTP " + res.status);
	const data = await res.json();
	const vec = data?.data?.[0]?.embedding ?? data?.embedding;
	if (!Array.isArray(vec) || !vec.length) throw new Error("embedding endpoint returned no vector");
	return vec;
}

function normalizeEmbeddingUrl(raw) {
	const u = String(raw || "").trim();
	if (!u) return u;
	// 用户常把 base 填成 http://host:port：补成 OpenAI 兼容的 /v1/embeddings
	if (/\/v1\/embeddings\/?$/.test(u) || /\/embeddings\/?$/.test(u)) return u;
	return u.replace(/\/+$/, "") + "/v1/embeddings";
}

async function fetchWithTimeout(url, init, timeoutMs) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), Math.max(100, timeoutMs));
	try {
		return await fetch(url, { ...init, signal: ctrl.signal });
	} finally {
		clearTimeout(timer);
	}
}

function writeStateFile(file, state) {
	if (!file) return;
	try {
		const dir = path.dirname(file);
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, JSON.stringify(state, null, 1) + "\n", "utf8");
	} catch { /* 状态文件写不了不影响主库 */ }
}

/** journal 回放：只取最后一次 store/forget，后写的覆盖先写的。 */
function replayJournal(file) {
	const stores = new Map();
	const forgets = new Set();
	if (!file || !fs.existsSync(file)) return { stores: [], forgets: [] };
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		const t = line.trim();
		if (!t) continue;
		let rec;
		try { rec = JSON.parse(t); } catch { continue; }
		if (!rec || !rec.id) continue;
		if (rec.op === "store") {
			stores.set(rec.id, rec);
			forgets.delete(rec.id);
		} else if (rec.op === "forget") {
			forgets.add(rec.id);
			stores.delete(rec.id);
		}
	}
	return { stores: [...stores.values()], forgets: [...forgets] };
}


function clampInt(value, min, max, fallback) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, Math.trunc(n)));
}
