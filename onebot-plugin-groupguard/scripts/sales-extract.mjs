// Only explicitly selected, readable, single-customer sales transcripts.
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { candidate } from '../src/sales/advisor.ts';
export function extract(input) {
  const pairs = new Map();
  let q = '';
  for (const line of input.split(/\r?\n/)) {
    const m = /^(客户|客服|我)[：:]\s*(.+)$/.exec(line.trim());
    if (!m) {
      q = '';
      continue;
    }
    if (m[1] === '客户') {
      q = /安装|下载|商品|价格|续费|售后|购买|教程|报错|套餐|卡种|平台|功能|使用/.test(m[2]) ? m[2] : '';
    } else {
      const pair = q && candidate(q + '\t' + m[2]);
      q = '';
      if (!pair) continue;
      const key = pair.question + '\t' + pair.answer;
      pairs.set(key, (pairs.get(key) || 0) + 1);
    }
  }
  return [...pairs]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 500)
    .map(([s]) => s)
    .join('\n');
}
if (process.argv[2] === '--test') {
  const { default: assert } = await import('node:assert/strict');
  assert.equal(
    extract('客户：如何安装？\n我：按教程安装\n客户：明天见\n我：好\n客户：购买后呢\n客服：卡密不能公开'),
    '如何安装？\t按教程安装',
  );
  assert.equal(extract('客户：怎么下载\n客服：https://example.org/private'), '怎么下载\t[隐去]');
} else {
  const [file, out] = process.argv.slice(2);
  if (!file || !out || !file.endsWith('.txt') || statSync(file).size > 8000000)
    throw Error('仅接受 8 MB 内的单客户销售 TXT，请指定新的输出文件');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
  const result = extract(text);
  if (!result) throw Error('无可用问答，请核对文本格式');
  writeFileSync(out, result, { mode: 0o600, flag: 'wx' });
  console.log('已生成候选，导入前请人工复查', result.split('\n').length);
}
