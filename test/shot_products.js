(async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!document.querySelector('.nav-item[data-hash="#/products"]')) return 'PENDING';
  document.querySelector('.nav-item[data-hash="#/products"]').click();
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    const l = document.querySelector('#pt-list');
    if (l && l.querySelector('table')) {
      // 追加一个自定义类型以便截图展示「删除」按钮
      const w = window;
      w.__MOCK_TABLE.product_types.push({ id: 88, name: 'AiSort Mobile', sort_order: 100, is_builtin: false, created_by: '管理员', created_at: new Date().toISOString() });
      await w.loadProductTypes(true);
      const rows = Array.from(l.querySelectorAll('tbody tr'));
      const tr = document.createElement('tr');
      tr.innerHTML = '<td class="muted">4</td><td><b>AiSort Mobile</b></td><td>0</td><td><span class="tag tag-plain">自定义</span></td><td class="kb-sub">管理员 · 2026-12-29 17:40</td><td><button class="btn btn-sm" type="button">删除</button></td>';
      l.querySelector('tbody').appendChild(tr);
      await sleep(300);
      return 'READY';
    }
    await sleep(100);
  }
  return 'NOT READY';
})()
