// 在 test/mock.html 页面上下文中执行：批量导入「标题相同覆盖」e2e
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
  const KI = () => T().knowledge_items;

  // 构造 xlsx 文件并塞进 file input
  const HEAD = ['标题', '类型', '知识内容/问题描述', '解决方案', '报错码', '所属产品', '所属模块', '故障分类', '适用环境', '适用版本', '标签'];
  function makeFile(rows) {
    const aoa = [HEAD, ...rows];
    const ws = w.XLSX.utils.aoa_to_sheet(aoa);
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const buf = w.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    return new File([buf], 'import-test.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }
  async function importRows(rows) {
    const file = makeFile(rows);
    const input = d.querySelector('#imp-file');
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new w.Event('change', { bubbles: true }));
    await until(() => d.querySelector('#imp-go') || d.querySelector('#imp-preview .hint-strip:not(.info)'), 8000, 'preview');
    await sleep(200);
  }
  const previewText = () => d.querySelector('#imp-preview').textContent.replace(/\s+/g, ' ');

  try {
    await until(() => d.querySelector('#app-view') && !d.querySelector('#app-view').classList.contains('hidden'), 6000, 'app view');
    await until(() => d.querySelector('.nav-item[data-hash="#/kb"]'), 3000, 'nav');
    d.querySelector('.nav-item[data-hash="#/kb"]').click();
    await until(() => d.querySelector('#kb-product'), 4000, 'kb page');
    const total0 = KI().length; // 8
    const oracle = KI().find((x) => /ORA-12541/.test(x.title));
    const oracleId = oracle.id;
    const citeBefore = oracle.cite_count;
    oracle.cite_count = 7; oracle.creator = '原作者'; oracle.created_at = '2026-01-01T00:00:00.000Z'; oracle.source = '内置知识包';

    // ===== 场景 1：纯新增 =====
    const importBtn = Array.from(d.querySelectorAll('button')).find((b) => /批量导入|^导入$/.test(b.textContent.trim()));
    check('0.1 找到批量导入入口', !!importBtn, importBtn && importBtn.textContent.trim());
    importBtn.click();
    await until(() => d.querySelector('#imp-file'), 4000, 'import modal');
    check('0.2 弹窗说明已更新为覆盖语义', /覆盖更新原条目/.test(d.querySelector('#modal').textContent));
    await importRows([
      ['全新条目A', '故障案例', 'A 的描述', 'A 的方案', '', 'AiSort', '', '应用', '', '', 'a,b'],
      ['全新条目B', '常识知识', 'B 的描述', '', '', '数审', '', '应用', '', '', '']
    ]);
    check('1.1 预览：新增 2 覆盖 0', /新增 2 条，覆盖 0 条/.test(previewText()), previewText().slice(0, 80));
    check('1.2 预览行标记「新增」', (d.querySelector('#imp-preview').innerHTML.match(/>新增</g) || []).length === 2);
    d.querySelector('#imp-go').click();
    await until(() => KI().length === total0 + 2, 5000, 'inserted');
    await sleep(300);
    check('1.3 新增 2 条落库', KI().length === total0 + 2);
    check('1.4 新增条目状态已发布、来源管理员录入', KI().find((x) => x.title === '全新条目A').status === '已发布' && KI().find((x) => x.title === '全新条目A').source === '管理员录入');

    // ===== 场景 2：覆盖已有条目（系统字段保留）=====
    importBtn.click();
    await until(() => d.querySelector('#imp-file'), 4000, 'import modal 2');
    await importRows([
      [oracle.title, '故障案例', '【更新】监听没起来的新描述', '【更新】1. lsnrctl status 2. lsnrctl start 3. 检查防火墙', 'ORA-12541,ORA-12560', 'AiSort', '监听器', '数据库', '生产', '19c', 'oracle,监听,aisort']
    ]);
    check('2.1 预览：新增 0 覆盖 1', /新增 0 条，覆盖 1 条/.test(previewText()), previewText().slice(0, 80));
    check('2.2 预览行标记「覆盖」', (d.querySelector('#imp-preview').innerHTML.match(/>覆盖</g) || []).length === 1);
    check('2.3 预览含系统字段保留说明', /引用次数、创建人、创建时间等系统信息保留/.test(previewText()));
    d.querySelector('#imp-go').click();
    await until(() => d.querySelector('#modal-mask').classList.contains('hidden'), 6000, 'modal closed');
    await sleep(300);
    const after = KI().find((x) => x.id === oracleId);
    check('2.4 未新增条目（总数不变）', KI().length === total0 + 2, 'total=' + KI().length);
    check('2.5 内容已覆盖', after.content === '【更新】监听没起来的新描述' && /lsnrctl start/.test(after.solution));
    check('2.6 产品/模块/分类/报错码/标签已覆盖', after.product === 'AiSort' && after.module === '监听器' && after.category === '数据库' && after.error_code === 'ORA-12541,ORA-12560' && after.tags.join(',') === 'oracle,监听,aisort');
    check('2.7 环境/版本已覆盖', after.environment === '生产' && after.version === '19c');
    check('2.8 引用次数保留', after.cite_count === 7, 'cite=' + after.cite_count);
    check('2.9 创建人/创建时间/来源保留', after.creator === '原作者' && after.created_at === '2026-01-01T00:00:00.000Z' && after.source === '内置知识包');
    check('2.10 审核人刷新、状态保持已发布', after.auditor === '管理员' && after.status === '已发布');
    const audit = T().audit_logs.filter((a) => a.knowledge_id === oracleId);
    check('2.11 写入审计日志「批量导入覆盖」', audit.length >= 1 && /批量导入覆盖/.test(audit[audit.length - 1].opinion || ''));
    const oplog = T().operation_logs.filter((r) => r.action === '批量导入').pop();
    check('2.12 操作日志记录新增/覆盖数', oplog && /新增 0 条，覆盖 1 条/.test(oplog.detail), oplog && oplog.detail);

    // ===== 场景 3：混合 + 文件内重复（最后一行优先）+ 待审核顺带发布 =====
    const pending = Object.assign({}, KI()[0], { id: 9001, title: '待审核的旧条目', status: '待审核', content: '旧内容', solution: '旧方案', product: '其他', tags: [], audit_opinion: '需补充', cite_count: 2, creator: '上报人' });
    KI().push(pending);
    await w.refreshPublishedCache();
    importBtn.click();
    await until(() => d.querySelector('#imp-file'), 4000, 'import modal 3');
    await importRows([
      ['全新条目C', '故障案例', 'C 描述', 'C 方案', '', '其他', '', '其他', '', '', ''],
      ['全新条目D', '故障案例', 'D 描述 第一版', 'D 方案 第一版', '', '其他', '', '其他', '', '', ''],
      ['待审核的旧条目', '故障案例', '待审核条目新内容', '待审核条目新方案', '', '数审', '', '应用', '', '', ''],
      ['全新条目D', '故障案例', 'D 描述 第二版（最后一行）', 'D 方案 第二版', '', 'AiSort', '', '系统', '', '', '']
    ]);
    const pt = previewText();
    check('3.1 预览：新增 2 覆盖 1（D 合并为一行）', /新增 2 条，覆盖 1 条/.test(pt), pt.slice(0, 60));
    check('3.2 预览提示文件内重复以最后一行为准', /文件内有 1 个标题重复出现.*最后一行为准/.test(pt));
    check('3.3 预览提示 1 条将顺带发布', /其中 1 条原状态为草稿\/待审核\/已驳回，覆盖后将直接发布/.test(pt));
    const before3 = KI().length;
    d.querySelector('#imp-go').click();
    await until(() => d.querySelector('#modal-mask').classList.contains('hidden'), 6000, 'modal closed 3');
    await sleep(300);
    check('3.4 总数 +2（C、D 新增；待审核条目覆盖不新增）', KI().length === before3 + 2, 'total=' + KI().length);
    const dRow = KI().find((x) => x.title === '全新条目D');
    check('3.5 D 取最后一行内容与产品', dRow && /第二版/.test(dRow.content) && dRow.product === 'AiSort');
    const pRow = KI().find((x) => x.id === 9001);
    check('3.6 待审核条目被覆盖并发布，审核意见清空', pRow.status === '已发布' && pRow.content === '待审核条目新内容' && pRow.product === '数审' && pRow.audit_opinion === null, 'status=' + pRow.status);
    check('3.7 待审核条目引用/创建人保留', pRow.cite_count === 2 && pRow.creator === '上报人');

    // ===== 场景 4：非法产品归「其他」+ 校验错误不阻断其他行 =====
    importBtn.click();
    await until(() => d.querySelector('#imp-file'), 4000, 'import modal 4');
    await importRows([
      ['全新条目E', '故障案例', 'E 描述', 'E 方案', '', 'MySQL', '', '数据库', '', '', ''],
      ['', '故障案例', '没有标题', '方案', '', '', '', '', '', '', ''],
      ['全新条目F', '故障案例', 'F 描述但没方案', '', '', '', '', '', '', '', '']
    ]);
    const pt4 = previewText();
    check('4.1 预览：新增 1，跳过 2', /新增 1 条，覆盖 0 条，跳过 2 行/.test(pt4), pt4.slice(0, 60));
    check('4.2 错误明细列出空标题与缺方案', /标题或知识内容为空/.test(pt4) && /必须填写解决方案/.test(pt4));
    check('4.3 产品 MySQL 归其他并 warning', /产品「MySQL」不在产品类型中，已归入「其他」/.test(pt4));
    d.querySelector('#imp-go').click();
    await until(() => d.querySelector('#modal-mask').classList.contains('hidden'), 6000, 'modal closed 4');
    await sleep(300);
    check('4.4 E 落库且产品为其他', KI().find((x) => x.title === '全新条目E').product === '其他');

    // ===== 场景 5：全部无效 → 按钮禁用；全空文件 → 解析错误 =====
    importBtn.click();
    await until(() => d.querySelector('#imp-file'), 4000, 'import modal 5');
    await importRows([
      ['', '故障案例', '没有标题', '方案', '', '', '', '', '', '', ''],
      ['缺方案条目', '故障案例', '有标题没方案', '', '', '', '', '', '', '', '']
    ]);
    check('5.1 无有效行时确认按钮禁用', d.querySelector('#imp-go') && d.querySelector('#imp-go').disabled === true, previewText().slice(0, 60));
    check('5.2 预览提示无可导入数据', /无可导入的有效数据行/.test(previewText()));
    w.closeModal();
    importBtn.click();
    await until(() => d.querySelector('#imp-file'), 4000, 'import modal 5b');
    await importRows([['', '', '', '', '', '', '', '', '', '', '']]);
    check('5.3 全空文件提示「没有数据行」', /解析失败：没有数据行/.test(previewText()));
    w.closeModal();

    // ===== 场景 6：幂等重试（模拟新增后重试同一文件 → 全部变为覆盖）=====
    importBtn.click();
    await until(() => d.querySelector('#imp-file'), 4000, 'import modal 6');
    await importRows([
      ['全新条目A', '故障案例', 'A 的描述（重试）', 'A 的方案', '', 'AiSort', '', '应用', '', '', 'a,b']
    ]);
    check('6.1 同文件重试：标题已存在 → 变为覆盖', /新增 0 条，覆盖 1 条/.test(previewText()), previewText().slice(0, 60));
    w.closeModal();

    // ===== 场景 7：导出说明文案 =====
    const src = w.exportKbExcel.toString();
    check('7.1 导出说明已改为覆盖语义', /覆盖更新原条目/.test(src) && /引用次数从 0 开始/.test(src) === false);
    return results.join('\n');
  } catch (e) {
    results.push('ERROR ' + (e && e.stack || e));
    return results.join('\n');
  }
})()
