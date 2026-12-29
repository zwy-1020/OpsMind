// 本地检索引擎：中英混合分词 + 字段加权 + BM25/余弦混合 + 同义词归一化
// 设计目标：① 语料预建索引，重复提问不全库重算；② 标题/标签/报错码权重高于正文；
//          ③ 报错码保留精确通道。语义精排仍由大模型完成。
(function () {
  'use strict';

  // 索引挂在语料数组上：refreshPublishedCache() 生成新数组时自动失效。
  const indexCache = new WeakMap();
  const codeIndexCache = new WeakMap();

  // 运维高频说法归一到同一概念，同时保留原始错误码（数字不会受影响）。
  const ALIASES = [
    [/无法连接|连接不上|连不上|联接失败|连接失败/g, '连接'],
    [/登陆失败|登录失败|登入失败/g, '登录'],
    [/登陆|登入/g, '登录'],
    [/密码|口令/g, '密码'],
    [/权限不足|没有权限|拒绝访问|access\s*denied/gi, '权限'],
    [/连接数过多|连接数满|too\s*many\s*connections/gi, '连接数'],
    [/服务起不来|服务无法启动|启动失败|打不开/g, '启动'],
    [/特别慢|很慢|卡顿|性能低下/g, '慢'],
    [/磁盘空间不足|磁盘已满|no\s*space\s*left/gi, '磁盘满'],
    [/进程不存在|进程没了|没有进程/g, '进程'],
    [/超时|time\s*out/gi, '超时']
  ];

  const STOP_WORDS = new Set([
    '的', '了', '我', '在', '有', '这个', '那个', '怎么', '如何', '什么', '请问', '一下',
    '怎么办', '怎样', '请', '帮', '帮忙', 'the', 'a', 'an', 'is', 'are', 'to', 'of', 'and'
  ]);

  function normalize(text) {
    let s = String(text || '').normalize('NFKC').toLowerCase();
    ALIASES.forEach(([pattern, replacement]) => { s = s.replace(pattern, replacement); });
    return s.replace(/[^\p{Script=Han}a-z0-9]+/gu, ' ').trim();
  }

  // 中文用单字 + 二元组，英文/数字/错误码用整词；兼顾短查询与混合错误描述。
  function tokenize(text) {
    const s = normalize(text);
    const tokens = [];
    for (const part of s.split(/\s+/).filter(Boolean)) {
      if (/^[a-z0-9]+$/.test(part)) {
        tokens.push(part);
        // 形如 ora12541 / cve20140160：保留整码，同时拆出前缀与数字，提升容错。
        const m = part.match(/^([a-z]{2,8})(\d{3,})$/);
        if (m) tokens.push(m[1], m[2]);
        continue;
      }
      const chars = Array.from(part).filter((ch) => /\p{Script=Han}/u.test(ch));
      chars.forEach((ch) => { if (!STOP_WORDS.has(ch)) tokens.push(ch); });
      for (let i = 0; i < chars.length - 1; i++) {
        const bi = chars[i] + chars[i + 1];
        if (!STOP_WORDS.has(bi)) tokens.push(bi);
      }
    }
    return tokens.filter(Boolean);
  }

  function addWeighted(target, text, weight) {
    tokenize(text).forEach((t) => target.set(t, (target.get(t) || 0) + weight));
  }

  function buildIndex(items) {
    const docs = new Map();
    const postings = new Map(); // token -> Set(docId)
    const total = Math.max(1, (items || []).length);
    for (const item of items || []) {
      const tf = new Map();
      // 字段权重：标题 4，报错码 3，标签 3，产品/模块 2，正文 1。
      addWeighted(tf, item.title, 4);
      addWeighted(tf, item.error_code, 3);
      addWeighted(tf, (item.tags || []).join(' '), 3);
      addWeighted(tf, [item.product, item.module].filter(Boolean).join(' '), 2);
      addWeighted(tf, item.content, 1);
      addWeighted(tf, item.solution, 0.5);
      let norm = 0;
      tf.forEach((v) => { norm += v * v; });
      const doc = {
        item,
        tf,
        norm: Math.sqrt(norm) || 1,
        length: Array.from(tf.values()).reduce((a, b) => a + b, 0),
        titleNorm: normalize(item.title)
      };
      docs.set(item.id, doc);
      tf.forEach((_, token) => {
        if (!postings.has(token)) postings.set(token, new Set());
        postings.get(token).add(item.id);
      });
    }
    return { docs, postings, total, avgLength: Array.from(docs.values()).reduce((a, d) => a + d.length, 0) / total };
  }

  function getIndex(items) {
    if (!indexCache.has(items)) indexCache.set(items, buildIndex(items));
    return indexCache.get(items);
  }

  function idf(index, token) {
    const df = index.postings.has(token) ? index.postings.get(token).size : 0;
    return Math.log(1 + (index.total - df + 0.5) / (df + 0.5));
  }

  // 单对相似度：与列表召回使用同一套分词和字段规则。
  window.similarityOf = function (textA, textB) {
    const a = new Map();
    const b = new Map();
    addWeighted(a, textA, 1);
    addWeighted(b, textB, 1);
    let dot = 0, na = 0, nb = 0;
    a.forEach((v) => { na += v * v; });
    b.forEach((v, k) => {
      nb += v * v;
      dot += v * (a.get(k) || 0);
    });
    return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
  };

  // 候选召回：倒排索引只算共享词条的文档，再做加权余弦 + 覆盖率 + BM25 融合。
  // 返回 [{ item, localScore }]，localScore 保持 0~1（原有调用方阈值无需调整）。
  window.rankCandidates = function (query, items, topK) {
    const list = items || [];
    if (!list.length || !String(query || '').trim()) return [];
    const index = getIndex(list);
    const qTokens = Array.from(new Set(tokenize(query)));
    if (!qTokens.length) return [];

    const qtf = new Map();
    addWeighted(qtf, query, 1);
    const candidateIds = new Set();
    qTokens.forEach((t) => {
      const ids = index.postings.get(t);
      if (ids) ids.forEach((id) => candidateIds.add(id));
    });
    // 完全无共享词时退回全量，交给大模型尝试语义匹配。
    if (!candidateIds.size) index.docs.forEach((_, id) => candidateIds.add(id));

    const qNorm = Math.sqrt(Array.from(qtf.values()).reduce((a, v) => a + v * v, 0)) || 1;
    const qNormText = normalize(query);
    const scored = [];
    candidateIds.forEach((id) => {
      const doc = index.docs.get(id);
      if (!doc) return;
      let dot = 0, coverageHit = 0, bm25 = 0;
      for (const token of qTokens) {
        const qv = qtf.get(token) || 0;
        const dv = doc.tf.get(token) || 0;
        if (!dv) continue;
        dot += qv * dv;
        coverageHit += 1;
        const weight = idf(index, token);
        bm25 += weight * (dv * 2.2) / (dv + 1.2 * (0.25 + 0.75 * doc.length / Math.max(1, index.avgLength)));
      }
      const cosine = dot / (qNorm * doc.norm);
      const coverage = coverageHit / qTokens.length;
      const bm25Norm = bm25 / (bm25 + 8);
      // 标题完整包含提问时给明显提升；防止通用长文仅因词频高而排到具体案例前。
      const titleBoost = doc.titleNorm && qNormText.length >= 4 && doc.titleNorm.includes(qNormText) ? 0.12 : 0;
      // 明确提到产品/模块时优先对应产品，避免「MySQL 密码问题」被更短的 PG 案例截胡。
      // 泛称（其他/通用/未分类）不作为产品特征加权，避免「其他服务也报错」之类提问误 boost。
      const GENERIC_PRODUCTS = new Set(['其他', '通用', '未分类', '']);
      const productNorm = normalize(doc.item.product);
      const moduleNorm = normalize(doc.item.module);
      const productBoost = productNorm.length >= 2 && !GENERIC_PRODUCTS.has(productNorm) && qNormText.includes(productNorm) ? 0.14 : 0;
      const moduleBoost = moduleNorm.length >= 2 && qNormText.includes(moduleNorm) ? 0.05 : 0;
      const localScore = Math.min(1, 0.50 * cosine + 0.35 * coverage + 0.15 * bm25Norm + titleBoost + productBoost + moduleBoost);
      scored.push({ item: doc.item, localScore });
    });
    scored.sort((a, b) => b.localScore - a.localScore || (b.item.cite_count || 0) - (a.item.cite_count || 0));
    return scored.slice(0, topK);
  };

  // RRF（Reciprocal Rank Fusion）：融合两路召回的排名，不依赖两路分值可比
  // lists: [{ key, items: [{ id, ...payload }] }]；返回融合后的 [{ id, rrf, sources }] 降序
  window.rrfFuse = function (lists, topK, k) {
    const K = typeof k === 'number' && k >= 0 ? k : 60;
    const acc = new Map();
    lists.forEach((list) => {
      (list.items || []).forEach((it, rank) => {
        const id = String(it.id);
        if (!acc.has(id)) acc.set(id, { id: it.id, rrf: 0, sources: {}, payload: it });
        const e = acc.get(id);
        e.rrf += 1 / (K + rank + 1);
        e.sources[list.key] = rank + 1;
      });
    });
    return Array.from(acc.values())
      .sort((a, b) => b.rrf - a.rrf)
      .slice(0, topK);
  };

  /* ---------- 报错码精确匹配 ----------
     数据库报错的本质是「错误码 → 固定成因 → 固定处理」，语义检索容易把 1045 与 1044
     混为一谈，因此单独走一条精确通道：命中后无需调用大模型（更快、更准、不耗额度）。 */

  function normCode(v) {
    return String(v || '').toUpperCase().replace(/[\s\-_]/g, '');
  }

  window.extractErrorCodes = function (text) {
    const s = String(text || '').toUpperCase();
    const out = new Set();
    const add = (v) => {
      const k = normCode(v);
      if (/^\d{3,5}$/.test(k) || /^[0-9][0-9A-Z]{4}$/.test(k) || /^[A-Z]{2,4}\d{4,8}$/.test(k)) out.add(k);
    };
    (s.match(/(?:ORA|TNS|PLS|SP2|IMG)\s*-?\s*\d{4,8}/g) || []).forEach(add);
    (s.match(/CVE\s*-\s*\d{4}\s*-\s*\d{4,8}/g) || []).forEach(add);
    (s.match(/SQLSTATE[:：\s]*([0-9A-Z]{5})/g) || []).forEach((m) => add(m.replace(/^.*?([0-9A-Z]{5})$/, '$1')));
    (s.match(/[0-9][0-9A-Z]{2,6}/g) || []).forEach(add);
    return Array.from(out);
  };

  window.buildCodeIndex = function (items) {
    if (codeIndexCache.has(items)) return codeIndexCache.get(items);
    const index = new Map();
    (items || []).forEach((item) => {
      String(item.error_code || '').split(/[,，;；、/\s]+/).forEach((raw) => {
        const k = normCode(raw);
        if (!k) return;
        if (!index.has(k)) index.set(k, []);
        const arr = index.get(k);
        if (!arr.some((x) => x.id === item.id)) arr.push(item);
      });
    });
    codeIndexCache.set(items, index);
    return index;
  };

  window.matchErrorCodes = function (query, itemsOrIndex) {
    const index = itemsOrIndex instanceof Map ? itemsOrIndex : window.buildCodeIndex(itemsOrIndex);
    if (!index.size) return [];
    const codes = window.extractErrorCodes(query);
    const seen = new Set();
    const hits = [];
    codes.forEach((code) => {
      (index.get(code) || []).forEach((item) => {
        if (seen.has(item.id)) return;
        seen.add(item.id);
        hits.push({ item, code: String(item.error_code || code) });
      });
    });
    return hits;
  };
})();
