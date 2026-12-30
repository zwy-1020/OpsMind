// 在 test/mock.html 页面上下文中执行：产品类型字典 e2e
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
  const T = () => w.__MOCK_TABLE;
  const opts = (sel) => Array.from(d.querySelectorAll(sel + ' option')).map((o) => o.value);
  try {
    await until(() => d.querySelector('#app-view') && !d.querySelector('#app-view').classList.contains('hidden'), 6000, 'app view');
    await until(() => d.querySelector('.nav-item[data-hash="#/products"]'), 3000, 'admin nav');
    await until(() => d.querySelector('#btn-ask'), 4000, 'ask page');

    // ===== 1. 字典加载 =====
    check('1.1 字典预加载 3 个内置类型', JSON.stringify(w.productNames()) === JSON.stringify(['AiSort', '数审', '其他']), w.productNames().join(','));
    check('1.2 normalizeProduct 大小写不敏感', w.normalizeProduct('aisort') === 'AiSort' && w.normalizeProduct(' AISORT ') === 'AiSort');
    check('1.3 normalizeProduct 非法值 → 其他', w.normalizeProduct('MySQL') === '其他' && w.normalizeProduct('') === '其他' && w.normalizeProduct(null) === '其他');

    // ===== 2. 知识库筛选为下拉 =====
    d.querySelector('.nav-item[data-hash="#/kb"]').click();
    await until(() => d.querySelector('#kb-product'), 4000, 'kb page');
    check('2.1 知识库产品筛选为 select 且含字典值', d.querySelector('#kb-product').tagName === 'SELECT' && JSON.stringify(opts('#kb-product')) === JSON.stringify(['', 'AiSort', '数审', '其他']), opts('#kb-product').join('|'));
    d.querySelector('#kb-product').value = 'AiSort';
    d.querySelector('#btn-kb-search').click();
    await until(() => d.querySelectorAll('tbody tr').length === 2, 4000, 'filtered rows');
    check('2.2 按 AiSort 筛选得到 2 条', d.querySelectorAll('tbody tr').length === 2, 'rows=' + d.querySelectorAll('tbody tr').length);

    // ===== 3. 新建表单产品下拉 =====
    // 打开新建弹窗（知识库页「新增」按钮）
    const addBtn = Array.from(d.querySelectorAll('button')).find((b) => /新增|新建|录入/.test(b.textContent));
    if (addBtn) {
      addBtn.click();
      await until(() => d.querySelector('#f-product'), 4000, 'item form');
      check('3.1 条目表单产品为 select 且默认 AiSort', d.querySelector('#f-product').tagName === 'SELECT' && d.querySelector('#f-product').value === 'AiSort', d.querySelector('#f-product').value);
      w.closeModal();
    } else {
      results.push('SKIP 3.x 未找到新增按钮');
    }

    // ===== 4. 产品类型管理页 =====
    d.querySelector('.nav-item[data-hash="#/products"]').click();
    await until(() => d.querySelector('#pt-list table') || d.querySelector('#pt-list .hint-strip'), 5000, 'products page');
    const rows0 = Array.from(d.querySelectorAll('#pt-list tbody tr'));
    check('4.1 列表显示 3 个内置类型', rows0.length === 3, 'rows=' + rows0.length);
    check('4.2 内置类型无删除按钮', d.querySelectorAll('#pt-list [data-del]').length === 0);
    check('4.3 AiSort 条目数显示 2', /AiSort/.test(rows0[0].textContent) && /<td>2<\/td>/.test(rows0[0].innerHTML), rows0[0].textContent.replace(/\s+/g, ' ').slice(0, 60));

    // 新增
    d.querySelector('#pt-new').value = 'AiSort';
    d.querySelector('#pt-add').click();
    await until(() => !d.querySelector('#pt-err').classList.contains('hidden'), 3000, 'dup err');
    check('4.4 重名（大小写不敏感）被拒绝', /已存在/.test(d.querySelector('#pt-err').textContent), d.querySelector('#pt-err').textContent);
    d.querySelector('#pt-new').value = 'AiSort 2.0';
    d.querySelector('#pt-add').click();
    await until(() => T().product_types.length === 4, 4000, 'added');
    await until(() => d.querySelectorAll('#pt-list tbody tr').length === 4, 4000, 'list refreshed');
    const added = T().product_types.find((t) => t.name === 'AiSort 2.0');
    check('4.5 新增成功且 is_builtin=false', !!added && added.is_builtin === false && added.created_by === '管理员');
    check('4.5b 新增类型 sort_order 排到末尾（> 其他=99）', !!added && added.sort_order > 99, 'sort_order=' + (added && added.sort_order));
    check('4.6 字典缓存已刷新', w.productNames().includes('AiSort 2.0'), w.productNames().join(','));
    check('4.7 操作日志记录新增', T().operation_logs.some((r) => r.action === '新增产品类型' && r.detail === 'AiSort 2.0'));

    // 删除：无条目 → 可删
    const delBtn = Array.from(d.querySelectorAll('#pt-list [data-del]')).find((b) => b.dataset.name === 'AiSort 2.0');
    check('4.8 自定义类型有删除按钮', !!delBtn);
    delBtn.click();
    await until(() => d.querySelector('#pt-del-ok'), 3000, 'del modal');
    d.querySelector('#pt-del-ok').click();
    await until(() => T().product_types.length === 3, 4000, 'deleted');
    check('4.9 删除成功', !T().product_types.some((t) => t.name === 'AiSort 2.0'));
    await until(() => d.querySelectorAll('#pt-list tbody tr').length === 3, 4000, 'list refreshed 2');

    // 删除保护：有条目的自定义类型（先离开产品页，否则同 hash 不触发重载）
    d.querySelector('.nav-item[data-hash="#/kb"]').click();
    await until(() => d.querySelector('#kb-product'), 4000, 'kb page');
    const row = Object.assign({}, T().knowledge_items[0], { id: 500, title: 'x', product: 'AiSort 3.0', embedding: null });
    T().product_types.push({ id: 77, name: 'AiSort 3.0', sort_order: 100, is_builtin: false, created_by: '管理员', created_at: new Date().toISOString() });
    T().knowledge_items.push(row);
    await w.loadProductTypes(true);
    d.querySelector('.nav-item[data-hash="#/products"]').click();
    await until(() => d.querySelectorAll('#pt-list tbody tr').length === 4, 4000, 'list 4');
    const delBtn2 = Array.from(d.querySelectorAll('#pt-list [data-del]')).find((b) => b.dataset.name === 'AiSort 3.0');
    delBtn2.click();
    await until(() => d.querySelector('#modal h3'), 3000, 'del modal 2');
    check('4.10 有条目时拒绝删除并提示', /无法删除/.test(d.querySelector('#modal h3').textContent) && /1<\/b> 条/.test(d.querySelector('#modal').innerHTML), d.querySelector('#modal').textContent.replace(/\s+/g, ' ').slice(0, 70));
    check('4.11 拒绝弹窗无确认删除按钮', !d.querySelector('#pt-del-ok'));
    w.closeModal();

    // ===== 5. 其他入口的产品字段 =====
    // 上报表单
    d.querySelector('.nav-item[data-hash="#/report"]').click();
    await until(() => d.querySelector('#rp-product'), 4000, 'report page');
    check('5.1 上报表单产品下拉（含自动判断空项）', d.querySelector('#rp-product').tagName === 'SELECT' && opts('#rp-product')[0] === '' && opts('#rp-product').includes('AiSort 3.0'), opts('#rp-product').join('|'));
    // AI 智能入库弹窗
    d.querySelector('.nav-item[data-hash="#/kb"]').click();
    await until(() => d.querySelector('#kb-product'), 4000, 'kb page 2');
    const aiBtn = Array.from(d.querySelectorAll('button')).find((b) => /AI 智能入库/.test(b.textContent));
    if (aiBtn) {
      aiBtn.click();
      await until(() => d.querySelector('#ai-product'), 4000, 'ai modal');
      check('5.2 AI 入库产品为 select', d.querySelector('#ai-product').tagName === 'SELECT' && d.querySelector('#ai-product').value === 'AiSort');
      w.closeModal();
    } else results.push('SKIP 5.2 未找到 AI 入库按钮');
    // 批量修改弹窗
    const sel = d.querySelector('tbody input[type=checkbox]');
    if (sel) {
      sel.click();
      const beBtn = Array.from(d.querySelectorAll('button')).find((b) => /批量修改/.test(b.textContent));
      if (beBtn) {
        beBtn.click();
        await until(() => d.querySelector('#be-product'), 4000, 'batch edit modal');
        check('5.3 批量修改产品为 select（含不修改）', d.querySelector('#be-product').tagName === 'SELECT' && opts('#be-product')[0] === '', opts('#be-product').join('|'));
        w.closeModal();
      } else results.push('SKIP 5.3 未找到批量修改按钮');
    } else results.push('SKIP 5.3 无条目可勾选');

    // ===== 6. 历史值回显 =====
    const html = w.productSelect('x-test', 'MySQL');
    check('6.1 历史值不在字典时追加「已停用」项', /value="MySQL" selected>MySQL（已停用）/.test(html));
    check('6.2 allowBlank 生成空项', /<option value="" selected>全部<\/option>/.test(w.productSelect('x', '', { allowBlank: true, blankText: '全部' })));

    // ===== 7. 普通用户：无产品类型导航 =====
    if (T().profiles) T().profiles[0].role = 'user';
    return results.join('\n');
  } catch (e) {
    results.push('ERROR ' + (e && e.stack || e));
    return results.join('\n');
  }
})()
