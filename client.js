// dsh-fact-memory — 插件页配置表单（client 半）。
//
// 机制（见 dsh-client-ui-plugin-manager README「Configuration pages」）：
//  - 注册 `plugins.bundle.config` slot，key 用包名，页面会把表单渲染在
//    「插件 → dsh-fact-memory」页的说明与组件行之间。
//  - 读写走 `ctx.configForms.get(<profile entry id>)`；只有 Host 侧声明了
//    `.volatile()` 的字段才会出现在 Settings 表单里（普通字段只能改 Cordis 配置文件）。
//  - 保存提交后由 Settings Remote 落盘到 profile 的 Cordis patch，改完立即生效、不重启插件。
//
// 这个文件是运行时模块（__ModuleLoader__ 格式），不需要构建步骤。

window.__ModuleLoader__.load({
  id: 'dsh-fact-memory',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // 与 cordis.patch.yml 里 insert 的 id 必须一致。
    const ENTRY_ID = 'dsh-fact-memory-tools';

    const FIELDS = [
      { key: 'dbPath', label: 'SQLite 库路径', hint: '留空 = ~/.dsh/fact-memory/facts.db' },
      { key: 'namespace', label: '记忆库标识', hint: '参与内容 hash id 计算，一般不用改' },
      { key: 'timeoutMs', label: '请求超时（毫秒）', hint: '通用 HTTP 超时（非 embedding），默认 5000' },
      { key: 'maxOutputChars', label: '返回字符上限', hint: '工具输出的截断长度' },
      { key: 'maxEntryChars', label: '单条记忆长度上限', hint: '超限要拆条；默认 8000' },
      { key: 'dedupeThreshold', label: '写查重阈值', hint: '0-1 的 Dice 相似度，超过就拒绝写入；默认 0.9' },
      { key: 'memoryRoot', label: 'Markdown 快照目录', hint: '留空 = 不写快照；填了才 export/import 可用' },
      { key: 'projectRoot', label: '项目根路径', hint: 'scope=project 的记忆只在该根下可见；留空用宿主 cwd（换目录会漂移）' },
      { key: 'embeddingUrl', label: 'Embedding 地址', hint: '留空 = 纯词法；填 /v1/embeddings 地址 = 双路 RRF（真语义）' },
      { key: 'embeddingModel', label: 'Embedding 模型', hint: '如 qwen3-emb-4b' },
      { key: 'embeddingApiKeyRef', label: 'Embedding 凭据引用名', hint: 'DSH 统一凭据引用（凭据库优先，其次启动环境变量），如 MEM_API_KEY；这里只写名字，值不写进配置' },
      { key: 'embeddingTimeoutMs', label: 'Embedding 超时（毫秒）', hint: 'CPU 推理较慢，默认 10000' },
      { key: 'autoRecall', label: '自动召回', hint: 'true/false：每轮开始前注入相关记忆标题+摘要' },
      { key: 'autoRecallK', label: '自动召回条数', hint: '1-10，默认 3' },
      { key: 'autoRecallMinLiteral', label: '字面相关分阈值', hint: '默认 1.4；低于它不注入（与余弦门槛 OR 关系）' },
      { key: 'autoRecallTimeoutMs', label: '自动召回预算（毫秒）', hint: '默认 1500；超时静默放弃，不拖慢回复' },
      { key: 'autoRecallMaxBytes', label: '注入字节上限', hint: '默认 1600（UTF-8）' },
    ];

    const box = { display: 'grid', gap: '14px', maxWidth: '720px', padding: '4px 0 12px' };
    const rowStyle = { display: 'grid', gap: '6px' };
    const labelStyle = { fontSize: '13px', fontWeight: 600 };
    const hintStyle = { fontSize: '12px', opacity: 0.65 };
    const inputStyle = {
      width: '100%', boxSizing: 'border-box', padding: '7px 10px', borderRadius: '8px',
      border: '1px solid rgba(128,128,128,.45)', background: 'transparent',
      color: 'inherit', font: 'inherit', fontSize: '13px',
    };
    const barStyle = { display: 'flex', alignItems: 'center', gap: '12px', marginTop: '6px' };
    const btnStyle = {
      padding: '7px 18px', borderRadius: '8px', border: '1px solid transparent',
      background: '#247bbf', color: '#fff', font: 'inherit', fontSize: '13px', cursor: 'pointer',
    };
    const noteStyle = { fontSize: '12px', opacity: 0.75 };

    function MemConfigPage() {
      const form = React.useMemo(() => {
        const ctx = MemConfigPage.__ctx;
        return ctx.configForms.get(ENTRY_ID);
      }, []);
      const [snap, setSnap] = React.useState(() => form.getSnapshot());
      const [draft, setDraft] = React.useState(() => ({ ...(form.getSnapshot().value || {}) }));
      const [saving, setSaving] = React.useState(false);
      const [message, setMessage] = React.useState('');

      React.useEffect(() => {
        const off = form.subscribe(() => setSnap(form.getSnapshot()));
        return () => off && off();
      }, [form]);

      const value = snap.value || {};
      const dirty = FIELDS.some((f) => String(draft[f.key] ?? '') !== String(value[f.key] ?? ''));
      const writable = snap.writable !== false;

      async function save() {
        setSaving(true);
        setMessage('');
        try {
          let failed = 0;
          for (const f of FIELDS) {
            const next = draft[f.key];
            const prev = value[f.key];
            if (String(next ?? '') === String(prev ?? '')) continue;
            const numeric = f.key === 'timeoutMs' || f.key === 'maxOutputChars' || f.key === 'embeddingTimeoutMs';
            const ok = await form.set(f.key, numeric ? Number(next) : String(next ?? ''));
            if (!ok) failed++;
          }
          setMessage(failed ? `${failed} 个字段未被接受（可能被更高层覆盖）` : '已保存');
        } catch (err) {
          setMessage('保存失败：' + (err && err.message ? err.message : String(err)));
        } finally {
          setSaving(false);
        }
      }

      function reset() {
        setDraft({ ...(form.getSnapshot().value || {}) });
        setMessage('');
      }

      return h('div', { style: box },
        FIELDS.map((f) => h('div', { key: f.key, style: rowStyle },
          h('label', { style: labelStyle, htmlFor: 'dsh-fact-memory-' + f.key }, f.label),
          h('input', {
            id: 'dsh-fact-memory-' + f.key,
            style: inputStyle,
            type: 'text',
            value: draft[f.key] == null ? '' : String(draft[f.key]),
            disabled: !writable || saving,
            onChange: (e) => setDraft((d) => ({ ...d, [f.key]: e.target.value })),
          }),
          h('div', { style: hintStyle }, f.hint),
        )),
        h('div', { style: barStyle },
          h('button', { style: btnStyle, disabled: !writable || saving || !dirty, onClick: save },
            saving ? '保存中…' : '保存'),
          h('button', {
            style: { ...btnStyle, background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,.45)' },
            disabled: saving || !dirty,
            onClick: reset,
          }, '撤销'),
          message ? h('span', { style: noteStyle }, message) : null,
        ),
        !writable ? h('div', { style: noteStyle }, '当前会话没有写权限，配置只读。') : null,
      );
    }

    function MemBrowserSection({ pkg }) {
      // 只在本包的页面渲染（subject 判包名由外层做）。
      const [entries, setEntries] = React.useState(null);
      const [query, setQuery] = React.useState('');
      const [loading, setLoading] = React.useState(false);
      const [error, setError] = React.useState('');
      const [openId, setOpenId] = React.useState(null);

      const load = React.useCallback(async (q) => {
        setLoading(true);
        setError('');
        try {
          const url = '/dsh-fact-memory/list?size=100' + (q ? '&q=' + encodeURIComponent(q) : '');
          const res = await fetch(url);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
          setEntries(data);
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
        } finally {
          setLoading(false);
        }
      }, []);

      React.useEffect(() => { load(''); }, [load]);

      const listStyle = { display: 'grid', gap: '4px', marginTop: '8px' };
      const itemStyle = {
        padding: '7px 10px', borderRadius: '8px', border: '1px solid rgba(128,128,128,.28)',
        cursor: 'pointer', fontSize: '13px', background: 'transparent', color: 'inherit',
        textAlign: 'left', width: '100%', font: 'inherit',
      };
      const metaStyle = { opacity: 0.6, fontSize: '12px', marginLeft: '8px' };

      // 按 topic 分组渲染：组头可点折叠，组内按 created 倒序；无 topic 归「未分类」。
      // 手风琴式折叠：同一时刻只展开一个 topic（null = 全折叠，默认态）。
      // 搜索过滤（query 非空）时自动全展开；点开新组自动收起上一组。
      const [openTopic, setOpenTopic] = React.useState(null);
      function toggleTopic(t) {
        setOpenTopic((prev) => (prev === t ? null : t));
      }
      function renderGroups(hits) {
        const groups = new Map();
        for (const e of hits) {
          const t = e.topic || '未分类';
          if (!groups.has(t)) groups.set(t, []);
          groups.get(t).push(e);
        }
        for (const arr of groups.values()) {
          arr.sort((a, b) => (b.created || '').localeCompare(a.created || ''));
        }
        const out = [];
        for (const [topic, list] of groups) {
          // 默认全折叠；搜索过滤（q 非空）时自动全展开；手风琴式单开。
          const isCollapsed = query ? false : openTopic !== topic;
          out.push(h('button', {
            key: 'h:' + topic,
            style: {
              display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
              font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer',
              fontSize: '13px', fontWeight: 600, margin: '12px 0 4px',
              padding: '4px 6px', borderRadius: '6px', border: 'none',
              background: 'rgba(128,128,128,.10)',
            },
            onClick: () => toggleTopic(topic),
          },
            h('span', { style: { display: 'inline-block', transition: 'transform .15s', transform: isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)' } }, '▸'),
            topic + '（' + list.length + '）',
          ));
          if (isCollapsed) continue;
          for (const e of list) {
            out.push(h('div', { key: e.id },
              h('button', {
                style: itemStyle,
                onClick: () => setOpenId(openId === e.id ? null : e.id),
              },
                h('span', { style: { fontWeight: 600 } }, e.title || e.id.slice(0, 12)),
                e.created ? h('span', { style: metaStyle }, e.created) : null,
                e.deleted ? h('span', { style: { ...metaStyle, color: '#c0392b' } }, '已软删') : null,
              ),
              openId === e.id ? h('div', {
                style: {
                  margin: '2px 0 6px', padding: '10px 12px', borderRadius: '8px',
                  border: '1px solid rgba(128,128,128,.28)', fontSize: '12px',
                  whiteSpace: 'pre-wrap', maxHeight: '320px', overflowY: 'auto',
                  background: 'rgba(128,128,128,.06)',
                },
              }, e.text) : null,
            ));
          }
        }
        return out;
      }

      return h('div', {
        style: { marginTop: '18px', padding: '12px 0', borderTop: '1px solid rgba(128,128,128,.25)' },
      },
        h('div', { style: { fontSize: '14px', fontWeight: 600, marginBottom: '4px' } }, '记忆条目'),
        h('div', { style: { display: 'flex', gap: '8px', marginBottom: '2px' } },
          h('input', {
            style: { ...inputStyle, maxWidth: '360px' },
            placeholder: '按关键词过滤（走 recall，双路检索）',
            value: query,
            onChange: (e) => setQuery(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') load(query.trim()); },
          }),
          h('button', { style: btnStyle, disabled: loading, onClick: () => load(query.trim()) },
            loading ? '查询中…' : '查询'),
          h('button', {
            style: { ...btnStyle, background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,.45)' },
            disabled: loading,
            onClick: () => { setQuery(''); load(''); },
          }, '全部'),
        ),
        error ? h('div', { style: { color: '#c0392b', fontSize: '12px' } }, '加载失败：' + error) : null,
        entries === null && !error ? h('div', { style: noteStyle }, '加载中…') : null,
        entries && h('div', { style: noteStyle },
          '命名空间 ' + entries.namespace + ' · ' + (entries.hits || []).length + ' 条' + (entries.q ? '（过滤：' + entries.q + '）' : '')),
        entries && renderGroups(entries.hits || []),
        entries && (entries.hits || []).length === 0 && !error ? h('div', { style: noteStyle }, '没有匹配的条目') : null,
      );
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        // 组件通过静态属性拿 ctx（函数组件拿不到注册时的 ctx）。
        MemConfigPage.__ctx = ctx;
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-fact-memory',
        }, ({ view }) => {
          if (view === 'summary') return 'SQLite 库路径、embedding 配置';
          return h(MemConfigPage);
        }));
        // 插件页底部：条目浏览视图（只读，数据走 /dsh-fact-memory/list route）。
        ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
          name: 'plugins.detail.section',
          id: 'dsh-fact-memory-browser',
          order: 50,
        }, ({ subject }) => {
          // subject.pkg 是对象 {name, version, installed, ...}（slot-contract.ts PluginPackageRef），不是字符串。
          if (!subject || subject.kind !== 'bundle' || subject.pkg?.name !== 'dsh-fact-memory') return null;
          return h(MemBrowserSection);
        }));
      },
    };
  },
});
