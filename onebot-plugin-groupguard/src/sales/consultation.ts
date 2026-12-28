type Row = Record<string, any>;
export const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[。?！!？]+$/u, '');
// Never place an order from a substring, fuzzy suggestion or previous conversation.
export function orderProducts(catalog: Row[], input: string) {
  const exact = catalog.find((i) => i.id === input);
  if (exact) return [exact];
  const key = normalize(input);
  if (!key) return [];
  return catalog.filter((i) => [i.id, i.name, ...i.aliases].some((s) => normalize(s) === key));
}

export function productMatches(catalog: Row[], text: string) {
  const query = normalize(text);
  return catalog
    .map((item) => {
      let score = 0;
      for (const a of [item.id, item.name, ...item.aliases]) {
        const key = normalize(a);
        if (!key) continue;
        if (key === query) score = Math.max(score, 10000 + key.length);
        else if (key.length >= 2 && query.includes(key)) {
          if (
            /^[a-z0-9_-]+$/.test(key) &&
            !new RegExp('(?:^|[^a-z0-9_-])' + key + '(?![a-z0-9_-])').test(
              text.normalize('NFKC').toLowerCase(),
            )
          )
            continue;
          score = Math.max(score, key.length);
        }
      }
      return { item, score };
    })
    .filter((x) => x.score)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);
}
function similarity(query: string, target: string) {
  const value = normalize(target).slice(0, 100);
  if (query.length < 2 || value.length < 2) return 0;
  let hits = 0;
  for (let i = 1; i < value.length; i++) if (query.includes(value.slice(i - 1, i + 1))) hits++;
  return (hits * 2) / (query.length + value.length - 2);
}
export function rankKnowledge(rows: Row[], text: string, sku?: string) {
  const query = normalize(text);
  return rows
    .filter((k) => k.enabled && (!k.sku || k.sku === sku))
    .map((row) => {
      let score = 0,
        near = 0;
      for (const s of [row.question, ...row.aliases]) {
        const key = normalize(s);
        if (!key) continue;
        const exact = key === query;
        const hit = exact ? 10000 : key.length >= 2 && query.includes(key) ? 1000 + key.length : 0;
        score = Math.max(score, hit + (hit && row.sku ? 0.5 : 0));
        if (!score) near = Math.max(near, similarity(query, key));
      }
      return { row, score, near: score ? 0 : near };
    })
    .sort((a, b) => b.score - a.score || b.near - a.near || b.row.priority - a.row.priority);
}
export function recommend(catalog: Row[], text: string) {
  const q = normalize(text);
  return catalog
    .filter((i) => i.stock > 0)
    .map((item) => {
      const score = Math.max(
        ...[item.name, item.platform, item.duration, item.intro, item.description, ...item.aliases]
          .filter(Boolean)
          .map((x) => similarity(q, x)),
      );
      return { item, score };
    })
    .sort((a, b) => b.score - a.score || (/便宜|低价|预算/.test(text) ? a.item.price - b.item.price : 0));
}
export const priceKey = (item: Row) =>
  [item.price, item.discount ?? 0, item.suffixMin ?? 0, item.suffixMax ?? 0].join('/');
export type Quote = { sku: string; qty: number; channel: string; price: string; expires: number };
export function suggest(text: string, item: Row | undefined, previous?: Quote): Quote | undefined {
  if (!item || /不买|别买|取消|不用|不要|不想|不需要|假如|如果|怎么|多少钱|[?？]/.test(text)) return;
  const quantity = /(?:^|买|要|来|换成|改成|\s)([一二两三四五六七八九十]|\d+)\s*(?:张|份|个|套|件|把|$)/.exec(
    text,
  );
  const channel = text.includes('支付宝')
    ? 'alipay'
    : text.includes('微信')
      ? 'wechat'
      : previous?.channel || 'any';
  if (
    !quantity &&
    !/想买|我要|来一|购买|下单|续费|买一|给我来/.test(text) &&
    !(previous && /^(用)?(微信|支付宝)$/.test(text))
  )
    return;
  const number = quantity?.[1]?.replace('两', '二');
  const qty = number ? Number(number) || '零一二三四五六七八九十'.indexOf(number) : previous?.qty || 1;
  if (qty < 1 || qty > 10) return;
  return { sku: item.id, qty, channel, price: priceKey(item), expires: Date.now() + 300000 };
}
