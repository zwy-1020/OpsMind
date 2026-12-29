// rrfFuse 单测：node test/rrf.test.cjs
global.window = {};
require('../js/similarity.js');
const rrf = window.rrfFuse;
let pass = 0, fail = 0;
function check(name, cond) { if (cond) { pass++; console.log('  PASS', name); } else { fail++; console.log('  FAIL', name); } }

// 两路都命中：同时出现在向量与关键词中的条目应排第一
const kw = { key: 'kw', items: [{ id: 1 }, { id: 2 }, { id: 3 }] };
const vec = { key: 'vec', items: [{ id: 3 }, { id: 4 }, { id: 2 }] };
const out = rrf([kw, vec], 10);
check('融合后去重数量 = 4', out.length === 4);
check('两路均命中者排首位（id=3）', out[0].id === 3);
check('id=2 两路命中排第二', out[1].id === 2);
check('sources 记录来源名次', out[0].sources.kw === 3 && out[0].sources.vec === 1);
check('rrf 分数 = 1/61 + 1/63', Math.abs(out[0].rrf - (1 / 61 + 1 / 63)) < 1e-12);

// 向量为空时退化为关键词排序
const onlyKw = rrf([kw, { key: 'vec', items: [] }], 10);
check('向量空：保持关键词顺序', onlyKw.map((x) => x.id).join(',') === '1,2,3');

// topK 截断
check('topK 截断生效', rrf([kw, vec], 2).length === 2);

// 自定义 K：id=3 在 kw 第 3 名(rank=2)、vec 第 1 名(rank=0) → 1/(0+2+1) + 1/(0+0+1)
const k0 = rrf([kw, vec], 10, 0);
check('自定义 K=0 时分数 = 1/3 + 1', Math.abs(k0[0].rrf - (1 / 3 + 1)) < 1e-12);
check('K=0 不被当作默认 60', k0[0].rrf > 1);

// 字符串 id 与数字 id 视为同一项
const mixed = rrf([{ key: 'kw', items: [{ id: '7' }] }, { key: 'vec', items: [{ id: 7 }] }], 10);
check('字符串/数字 id 去重', mixed.length === 1 && mixed[0].sources.kw === 1 && mixed[0].sources.vec === 1);

// 两路均空
check('两路均空返回 []', rrf([{ key: 'kw', items: [] }, { key: 'vec', items: [] }], 5).length === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
