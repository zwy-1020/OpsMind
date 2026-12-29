// 截图辅助：导航到向量索引页并等待渲染完成
(async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!document.querySelector('.nav-item[data-hash="#/vectors"]')) return 'PENDING';
  document.querySelector('.nav-item[data-hash="#/vectors"]').click();
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    const s = document.querySelector('#vec-stats');
    if (s && /已发布/.test(s.textContent) && !/统计中/.test(s.textContent)) { await sleep(300); return 'READY'; }
    await sleep(100);
  }
  return 'NOT READY';
})()
