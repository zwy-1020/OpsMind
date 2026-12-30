// 在 _mock.html 页面上下文中执行（由 test/cdp.cjs 注入）；返回结果字符串或 'PENDING'
(async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function until(fn, ms, label) {
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      (function tick() {
        let v; try { v = fn(); } catch (e) { v = null; }
        if (v) return resolve(v);
        if (Date.now() - t0 > (ms || 5000)) return reject(new Error('timeout waiting: ' + label));
        setTimeout(tick, 50);
      })();
    });
  }
  const results = [];
  const check = (name, cond, extra) => results.push((cond ? 'PASS ' : 'FAIL ') + name + (extra ? '  [' + extra + ']' : ''));
  const d = document, w = window;
  try {
    await until(() => d.querySelector('#app-view') && !d.querySelector('#app-view').classList.contains('hidden'), 6000, 'app view');
    await until(() => d.querySelector('.nav-item[data-hash="#/vectors"]'), 3000, 'admin nav');
    await until(() => d.querySelector('#btn-ask'), 4000, 'ask page');
    check('未配置 embedding 时 isConfigured=false', w.EMBEDDING.isConfigured() === false);

    // ===== A：未配置 → 关键词链路 =====
    const q = d.querySelector('#ask-input') || d.querySelector('textarea');
    q.value = '数据库连不上，报 ORA-12541';
    d.querySelector('#btn-ask').click();
    await until(() => d.querySelector('#ask-result .match-card'), 6000, 'exact hit');
    const cardsA = d.querySelectorAll('#ask-result .match-card');
    check('A1 报错码精确命中 ORA-12541', cardsA.length >= 1 && /ORA-12541/.test(cardsA[0].textContent), 'cards=' + cardsA.length);
    check('A2 精确模式不调用 embedding', (w.fetchCalls || []).length === 0, 'fetch=' + (w.fetchCalls || []).length);
    q.value = '数据库的监听没有起来，应用连不上';
    d.querySelector('#btn-ask').click();
    await until(() => d.querySelector('#ask-result .match-card') || d.querySelector('#ask-result .nomatch') || d.querySelector('#ask-result .hint-strip'), 8000, 'kw fallback');
    check('A3 未配置时无向量错误提示', !/向量检索不可用/.test(d.querySelector('#ask-result').textContent));
    const opsA = w.__MOCK_TABLE.operation_logs.filter((r) => r.action === '智能问答');
    const lastA = opsA.length ? JSON.parse(opsA[opsA.length - 1].detail) : {};
    check('A4 日志 mode 不含 hybrid', lastA.mode !== 'hybrid', 'mode=' + lastA.mode + ' vec_hits=' + lastA.vec_hits);

    // ===== B：配置 → 测试 → 补建 =====
    d.querySelector('.nav-item[data-hash="#/vectors"]').click();
    await until(() => d.querySelector('#vec-save'), 4000, 'vectors page');
    d.querySelector('#vec-preset').value = 'zhipu';
    d.querySelector('#vec-preset').dispatchEvent(new w.Event('change'));
    d.querySelector('#vec-key').value = 'sk-test-123';
    d.querySelector('#vec-test').click();
    await until(() => /[✓✗]/.test(d.querySelector('#vec-test-result').textContent), 4000, 'test conn');
    check('B3 连通性测试通过', /✓.*维度 1024/.test(d.querySelector('#vec-test-result').textContent), d.querySelector('#vec-test-result').textContent);
    d.querySelector('#vec-save').click();
    await until(() => w.EMBEDDING.isConfigured(), 3000, 'saved');
    await sleep(500);
    check('B1 配置已保存', w.EMBEDDING.getConfig().model === 'embedding-3');
    const keyLabel = (d.querySelector('label[for], label') && Array.from(d.querySelectorAll('label')).find((l) => /API Key/.test(l.textContent))) || { textContent: '' };
    check('B1b 保存后 Key 不回显（仅掩码）', d.querySelector('#vec-key').value === '' && /\*\*\*\*/.test(keyLabel.textContent), 'label=' + keyLabel.textContent.trim());
    check('B2 统计显示已发布 8 条', /已发布\s*8/.test(d.querySelector('#vec-stats').textContent), d.querySelector('#vec-stats').textContent.trim());
    const fetchBefore = (w.fetchCalls || []).length;
    d.querySelector('#vec-build').click();
    await until(() => /^完成/.test(d.querySelector('#vec-progress').textContent), 15000, 'build done');
    await until(() => !d.querySelector('#vec-build').disabled, 4000, 'btn enabled');
    const progB = d.querySelector('#vec-progress').textContent;
    const embedded = w.__MOCK_TABLE.knowledge_items.filter((r) => r.embedding).length;
    check('B4 补建完成 8 条', /生成 8 条/.test(progB) && embedded === 8, progB.trim() + ' embedded=' + embedded);
    check('B5 向量写入 embedding_model', w.__MOCK_TABLE.knowledge_items.every((r) => r.embedding_model === 'embedding-3'));
    const emb0 = w.__MOCK_TABLE.knowledge_items[0].embedding;
    const vecLen = Array.isArray(emb0) ? emb0.length : emb0.slice(1, -1).split(',').length;
    check('B6 向量维度 1024（REST 以 JSON 数组传输）', vecLen === 1024, 'dim=' + vecLen + ' type=' + (Array.isArray(emb0) ? 'array' : 'literal'));
    const fetchBuild = (w.fetchCalls || []).slice(fetchBefore);
    check('B7 补建按批调用（每批 ≤16）', fetchBuild.length >= 1 && fetchBuild.every((c) => c.n <= 16), 'calls=' + fetchBuild.length + ' sizes=' + fetchBuild.map((c) => c.n).join('/'));
    check('B8 覆盖率更新为 100%', /已建向量\s*8/.test(d.querySelector('#vec-stats').textContent) && /100%/.test(d.querySelector('#vec-stats').textContent), d.querySelector('#vec-stats').textContent.trim());
    d.querySelector('#vec-build').click();
    await until(() => !d.querySelector('#vec-build').disabled && /生成 0 条/.test(d.querySelector('#vec-progress').textContent), 8000, 'build idle');
    check('B9 无缺失时补建 0 条', /生成 0 条/.test(d.querySelector('#vec-progress').textContent));

    // ===== C：配置后问答 → hybrid =====
    d.querySelector('.nav-item[data-hash="#/ask"]').click();
    await until(() => d.querySelector('#btn-ask'), 4000, 'ask page');
    const q2 = d.querySelector('#ask-input') || d.querySelector('textarea');
    q2.value = '数据库的监听没有起来，应用连不上';
    d.querySelector('#btn-ask').click();
    await until(() => d.querySelector('#ask-result .match-card') || d.querySelector('#ask-result .nomatch'), 8000, 'hybrid result');
    await sleep(200);
    const rpcC = w.lastRpc;
    check('C1 调用了 kb_vector_search RPC', rpcC && rpcC.fn === 'kb_vector_search', rpcC ? ('top=' + rpcC.args.match_count + ' min=' + rpcC.args.min_sim + ' hits=' + rpcC.hits) : 'none');
    const opsC = w.__MOCK_TABLE.operation_logs.filter((r) => r.action === '智能问答');
    const lastC = JSON.parse(opsC[opsC.length - 1].detail);
    check('C2 日志 mode=hybrid', lastC.mode === 'hybrid' && lastC.vec_hits > 0, 'mode=' + lastC.mode + ' vec_hits=' + lastC.vec_hits);
    const cardsC = d.querySelectorAll('#ask-result .match-card');
    check('C3 返回结果含 Oracle 监听案例', cardsC.length >= 1 && /ORA-12541|监听/.test(cardsC[0].textContent), 'cards=' + cardsC.length);
    check('C4 无向量错误提示', !/向量检索不可用/.test(d.querySelector('#ask-result').textContent));
    // 精确码优先
    const rpcBefore = w.lastRpc;
    q2.value = '报错 28P01';
    d.querySelector('#btn-ask').click();
    await until(() => d.querySelector('#ask-result .match-card') && /精确命中/.test(d.querySelector('#ask-result').textContent), 6000, 'exact 28P01');
    check('C5 报错码精确通道优先（不走向量）', w.lastRpc === rpcBefore && /28P01/.test(d.querySelector('#ask-result .match-card').textContent));

    // ===== D：向量接口故障 → 回退 =====
    // 新架构下前端经 BFF 调 /api/vectors/embed-query，由服务端转发上游；此处模拟 BFF 返回上游错误
    const goodFetch = w.fetch;
    w.fetch = (u, o) => /\/api\/vectors\/embed/.test(String(u)) ? Promise.resolve({ ok: false, status: 502, text: () => Promise.resolve('{"ok":false,"code":"EMBED_UPSTREAM","message":"invalid api key"}') }) : goodFetch(u, o);
    q2.value = '反向代理报 502 网关错误';
    d.querySelector('#btn-ask').click();
    await until(() => d.querySelector('#ask-result .match-card') || d.querySelector('#ask-result .nomatch'), 8000, 'fallback');
    await sleep(200);
    const resD = d.querySelector('#ask-result').textContent;
    check('D1 接口失败时显示回退提示', /向量检索不可用.*自动回退为关键词检索/.test(resD));
    const cardsD = d.querySelectorAll('#ask-result .match-card');
    check('D2 回退后仍命中 Nginx 502', cardsD.length >= 1 && /502/.test(cardsD[0].textContent), 'cards=' + cardsD.length);
    const opsD = w.__MOCK_TABLE.operation_logs.filter((r) => r.action === '智能问答');
    const lastD = JSON.parse(opsD[opsD.length - 1].detail);
    check('D3 日志记录 vec_error 且 mode≠hybrid', lastD.mode !== 'hybrid' && !!lastD.vec_error, 'mode=' + lastD.mode + ' err=' + (lastD.vec_error || '').slice(0, 60));
    w.fetch = goodFetch;

    // ===== E：ensureEmbedding（入库自动建向量） =====
    const newRow = Object.assign({}, w.__MOCK_TABLE.knowledge_items[0], { id: 999, title: 'Kafka 消费堆积', content: 'Kafka 消费者 lag 持续增长', solution: '扩容消费者实例', product: 'Kafka', error_code: null, status: '已发布', embedding: null, embedding_model: null, tags: [] });
    w.__MOCK_TABLE.knowledge_items.push(newRow);
    const n = await w.ensureEmbedding(newRow);
    const rowAfter = w.__MOCK_TABLE.knowledge_items.find((r) => r.id === 999);
    check('E1 ensureEmbedding 写入向量', n === 1 && !!rowAfter.embedding && rowAfter.embedding_model === 'embedding-3', 'n=' + n);
    const n0 = await w.ensureEmbedding([{ id: 998, title: 'x' }]);
    check('E2 条目不存在时返回 0 不抛错', n0 === 0, 'n=' + n0);

    // ===== F：清除配置 =====
    d.querySelector('.nav-item[data-hash="#/vectors"]').click();
    await until(() => d.querySelector('#vec-clear') && !d.querySelector('#vec-clear').disabled, 4000, 'vectors page 2');
    d.querySelector('#vec-clear').click();
    await until(() => d.querySelector('#vec-clear-ok'), 3000, 'clear modal');
    d.querySelector('#vec-clear-ok').click();
    await until(() => w.EMBEDDING.isConfigured() === false, 3000, 'cleared');
    await until(() => d.querySelector('#vec-stats') && /尚未配置接口/.test(d.querySelector('#vec-stats').textContent), 4000, 'stats refresh');
    check('F1 清除后提示尚未配置', /尚未配置接口/.test(d.querySelector('#vec-stats').textContent), d.querySelector('#vec-stats').textContent.trim());
    // 清除后 ensureEmbedding 不工作
    const newRow2 = { id: 997, title: 'y', content: 'y' };
    w.__MOCK_TABLE.knowledge_items.push(newRow2);
    const n2 = await w.ensureEmbedding(newRow2);
    check('F2 清除配置后 ensureEmbedding 为空操作', n2 === 0 && !newRow2.embedding);
    // 普通用户：无向量索引导航（mock 下无 profiles 表，仅做占位）
    if (w.__MOCK_TABLE.profiles) w.__MOCK_TABLE.profiles[0].role = 'user';
    return results.join('\n');
  } catch (e) {
    results.push('ERROR ' + (e && e.stack || e));
    return results.join('\n');
  }
})()
