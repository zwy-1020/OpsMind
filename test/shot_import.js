(async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const d = document, w = window;
  if (!d.querySelector('.nav-item[data-hash="#/kb"]')) return 'PENDING';
  d.querySelector('.nav-item[data-hash="#/kb"]').click();
  for (let i = 0; i < 50; i++) { await sleep(100); if (d.querySelector('#kb-product')) break; }
  Array.from(d.querySelectorAll('button')).find((x) => /批量导入/.test(x.textContent.trim())).click();
  for (let i = 0; i < 50; i++) { await sleep(100); if (d.querySelector('#imp-file')) break; }
  // 加一条待审核条目以展示「顺带发布」提示
  w.__MOCK_TABLE.knowledge_items.push(Object.assign({}, w.__MOCK_TABLE.knowledge_items[2], { id: 9100, title: 'Redis 连接数过多被拒绝', status: '待审核', audit_opinion: '需补充信息' }));
  const oracle = w.__MOCK_TABLE.knowledge_items.find((x) => /ORA-12541/.test(x.title));
  const HEAD = ['标题', '类型', '知识内容/问题描述', '解决方案', '报错码', '所属产品', '所属模块', '故障分类', '适用环境', '适用版本', '标签'];
  const rows = [
    [oracle.title, '故障案例', '应用报 ORA-12541: TNS:no listener，数据库连不上（已补充防火墙排查步骤）', '1. lsnrctl status 查看监听 2. lsnrctl start 3. 检查 1521 端口防火墙', 'ORA-12541', 'AiSort', '监听器', '数据库', '生产', '19c', 'oracle,监听'],
    ['Redis 连接数过多被拒绝', '故障案例', 'Redis 报 max number of clients reached', '1. client list 排查 2. 调大 maxclients', '', '数审', '缓存', '中间件', '', '', 'redis'],
    ['AiSort 任务调度延迟排查', '故障案例', '定时任务执行时间明显延后', '1. 查看调度线程池 2. 检查 DB 慢查询', '', 'AiSort', '调度', '应用', '', '', 'aisort,调度']
  ];
  const ws = w.XLSX.utils.aoa_to_sheet([HEAD, ...rows]);
  const wb = w.XLSX.utils.book_new(); w.XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const buf = w.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  const dt = new DataTransfer(); dt.items.add(new File([buf], '知识库更新.xlsx', { type: 'application/octet-stream' }));
  const input = d.querySelector('#imp-file'); input.files = dt.files;
  input.dispatchEvent(new w.Event('change', { bubbles: true }));
  for (let i = 0; i < 50; i++) { await sleep(100); if (d.querySelector('#imp-go')) break; }
  await sleep(300);
  return d.querySelector('#imp-go') ? 'READY' : 'NOT READY';
})()
