// PDFの1ページの文字（pdf.js の getTextContent）から、段落（ブロック）を組み立てる。
// 返すのは読む順に並べた [{x,y,w,h,size,kind,src}]（座標は拡大率1のページ上、左上が原点）。
// kind: text（訳す本文）/ heading（見出し）/ fig（図の中の短い文字。訳さない）/ ref（参考文献。訳さない）/ skip（ページ番号など）

const SECTION = /^(\d+(\.\d+)*\.?\s+)?(abstract|summary|background|introduction|methods?|materials and methods|patients and methods|results?|discussion|conclusions?|limitations?|references|acknowledg(e)?ments?|funding|conflicts? of interest|keywords?|objectives?|aims?|study design|statistical analysis)\b/i;

export function pageBlocks(tc, viewport, Util) {
  const W = viewport.width, H = viewport.height;
  // 1) 文字のかたまり
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const t = Util.transform(viewport.transform, it.transform);
    const size = Math.hypot(t[2], t[3]) || it.height || 10;
    if (Math.abs(t[1]) > 0.1 * Math.abs(t[0]) + 0.01 && Math.abs(t[0]) < 0.5 * size) continue; // 縦書き・回転した文字（図の軸など）は外す
    const x = t[4], base = t[5];
    const w = (it.width || it.str.length * size * 0.5) * (viewport.scale || 1);
    items.push({ str: it.str, x, r: x + w, base, size, top: base - size * 0.85, bot: base + size * 0.2 });
  }
  items.sort((a, b) => a.base - b.base || a.x - b.x);
  // 2) 行
  const lines = [];
  for (const it of items) {
    let best = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 12; i--) {
      const L = lines[i];
      if (Math.abs(L.base - it.base) > Math.max(L.size, it.size) * 0.5) continue;
      const gap = it.x - L.r;
      if (gap > Math.max(L.size, it.size) * 1.1 || gap < -Math.max(L.size, it.size) * 2) continue;
      best = L; break;
    }
    if (best) {
      const gap = it.x - best.r;
      const sp = gap > best.size * 0.15 && !/\s$/.test(best.text) && !/^\s/.test(it.str) ? " " : "";
      best.text += sp + it.str; best.r = Math.max(best.r, it.r); best.top = Math.min(best.top, it.top); best.bot = Math.max(best.bot, it.bot);
      best.size = Math.max(best.size, it.size);
    } else lines.push({ text: it.str, x: it.x, r: it.r, base: it.base, size: it.size, top: it.top, bot: it.bot });
  }
  lines.sort((a, b) => a.top - b.top || a.x - b.x);
  // 3) 段落
  const blocks = [];
  for (const L of lines) {
    L.text = L.text.replace(/\s+/g, " ").trim();
    let best = null, bestGap = Infinity;
    for (const B of blocks) {
      const last = B.last;
      const gap = L.top - last.bot;
      if (gap < -L.size * 0.6 || gap > Math.max(L.size, last.size) * 0.95) continue;
      const ratio = L.size / last.size;
      if (ratio < 0.9 || ratio > 1.11) continue;
      const ov = Math.min(L.r, B.r) - Math.max(L.x, B.x);
      if (ov < Math.min(L.r - L.x, B.r - B.x) * 0.3) continue;
      if (L.x < B.x - L.size * 1.5) continue;
      if (gap < bestGap) { best = B; bestGap = gap; }
    }
    if (best) {
      const last = best.last;
      // 段落の切れ目: 前の行が短く終わり、文が終わっている／この行が字下げで始まる
      const prevShort = last.r < best.r - last.size * 2.5 && /[.:?!)]$/.test(last.text);
      const indent = L.x > best.x + L.size * 0.8 && best.lines.length >= 2 && L.r > best.r - L.size * 3;
      if (!(prevShort || indent)) { add(best, L); continue; }
    }
    blocks.push({ x: L.x, r: L.r, top: L.top, bot: L.bot, size: L.size, lines: [L], last: L, text: L.text });
  }
  function add(B, L) {
    const t = B.text;
    if (/[A-Za-z]-$/.test(t) && /^[a-z]/.test(L.text)) B.text = t.slice(0, -1) + L.text;
    else B.text = t + " " + L.text;
    B.lines.push(L); B.last = L; B.x = Math.min(B.x, L.x); B.r = Math.max(B.r, L.r); B.bot = Math.max(B.bot, L.bot); B.top = Math.min(B.top, L.top);
  }
  // 4) 読む順（2段組み: 全幅の段落で区切り、その間は左の段→右の段）
  const ordered = [];
  const sorted = blocks.slice().sort((a, b) => a.top - b.top);
  let band = [];
  const flush = () => {
    const left = band.filter((b) => (b.x + b.r) / 2 < W / 2), right = band.filter((b) => (b.x + b.r) / 2 >= W / 2);
    ordered.push(...left.sort((a, b) => a.top - b.top), ...right.sort((a, b) => a.top - b.top)); band = [];
  };
  for (const b of sorted) {
    if (b.r - b.x > W * 0.58) { flush(); ordered.push(b); } else band.push(b);
  }
  flush();
  // 5) 種類
  const sizes = ordered.flatMap((b) => b.lines.map((l) => l.size)).sort((a, b) => a - b);
  const med = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 10;
  return ordered.map((b) => {
    const src = b.text.trim();
    const letters = (src.match(/[A-Za-z]/g) || []).length;
    let kind = "text";
    if (letters < 3 || /^(page\s*)?\d+(\s*(of|\/)\s*\d+)?$/i.test(src)) kind = "skip";
    else if ((b.lines.length <= 2 && src.length < 140 && (b.size > med * 1.12 || SECTION.test(src))) || (b.lines.length === 1 && src.length < 60 && SECTION.test(src))) kind = "heading";
    else if (src.length < 40 && b.size < med * 0.9 && !/[.!?]$/.test(src)) kind = "fig";
    return { x: +b.x.toFixed(1), y: +b.top.toFixed(1), w: +(b.r - b.x).toFixed(1), h: +(b.bot - b.top).toFixed(1), size: +b.size.toFixed(1), kind, src };
  }).filter((b) => b.w > 0 && b.h > 0 && b.y < H && b.x < W);
}

// 文献全体で「References」以降の段落を ref にする
export function markReferences(pages) {
  let inRef = false;
  for (const bl of pages) for (const b of bl) {
    if (b.kind === "heading" || b.kind === "text") {
      if (/^(\d+\.?\s+)?(references|bibliography|literature cited)\s*$/i.test(b.src)) { inRef = true; b.kind = "heading"; continue; }
      if (inRef && b.kind === "heading" && /^(appendix|supplementary|tables?|figure legends?)/i.test(b.src)) { inRef = false; continue; }
      if (inRef && b.kind === "text") b.kind = "ref";
    }
  }
  return pages;
}
