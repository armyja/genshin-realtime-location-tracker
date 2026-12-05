/**
 * 构建产物的等价性校验。
 *
 * 用途:改了 src/ 下的代码、重新构建之后,确认产物除了格式之外**没有意外变化**。
 * 做法:用 acorn 解析两份产物,把**所有字符串字面量的值**取出来比对。
 *       URL、DOM id、localStorage 键、提示文案、HTML 模板全在字符串里,
 *       所以字符串一致 = 没漏功能、没改接口。
 *
 * ⚠ 不要用正则抓字符串 —— `replace(/[&<>"']/g, …)` 这种**正则字面量里带引号**的写法
 *    会让引号配对错位,后面全乱(这个坑踩过一次)。
 *
 * 用法:
 *     node tools/check-strings.mjs <基准文件> <新产物>
 *   基准一般就是上一次的产物(git 里的那一版,或者自己先 copy 一份)。
 */
import fs from 'node:fs';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

function literals(file) {
  const src = fs.readFileSync(file, 'utf8');
  let ast;
  try {
    ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch {
    ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module' });
  }
  const out = [];
  walk.full(ast, (node) => {
    if (node.type === 'Literal' && typeof node.value === 'string') out.push(node.value);
    if (node.type === 'TemplateElement') out.push(node.value.cooked ?? node.value.raw);
  });
  return out;
}

const [base, next] = process.argv.slice(2);
if (!base || !next) {
  console.error('用法: node tools/check-strings.mjs <基准文件> <新产物>');
  process.exit(2);
}

// 换行差异不算:原文件是 CRLF,打包后是 LF
const norm = (x) => x.replace(/\r\n/g, '\n');
const a = new Set(literals(base).map(norm));
const b = new Set(literals(next).map(norm));
const miss = [...a].filter((x) => !b.has(x));
const extra = [...b].filter((x) => !a.has(x));

console.log('字符串字面量(按值去重): 基准 %d   新产物 %d', a.size, b.size);
if (miss.length) {
  console.log('\n✗ 基准有、新产物没有 (%d):', miss.length);
  for (const x of miss.slice(0, 30)) console.log('    ', JSON.stringify(x.length > 100 ? x.slice(0, 100) + '…' : x));
}
if (extra.length) {
  console.log('\n+ 新产物有、基准没有 (%d):', extra.length);
  for (const x of extra.slice(0, 30)) console.log('    ', JSON.stringify(x.length > 100 ? x.slice(0, 100) + '…' : x));
}
console.log('\n结论:', miss.length === 0 && extra.length === 0 ? '✅ 字符串完全一致' : '⚠ 逐条看上面');
process.exit(miss.length || extra.length ? 1 : 0);
