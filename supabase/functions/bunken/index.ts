// 文献ノート（英語論文を日本語と並べて読む）の Supabase Edge Function
//
// アプリから（ログイン済み・ALLOWED_EMAIL のアカウントのみ）:
//   list（一覧）/ get（1本の段落と訳）/ create（新しく登録、PDFの置き場所を返す）/ saveBlocks（PDFから読んだ段落を保存）
//   uploaded（PDFを置き終えた）/ pdf（PDFを返す）/ translate（段落を訳す）/ summarize（要約・分類を作る）
//   rename / remove（消す）/ storages（使えるPDFの置き場所）
//   script（車で聞く5分の解説台本を作る）/ tts（台本の一部を声にする。WAVを返すだけで保存しない）
//   audioPrepare（画面でMP3にした音声の置き場所を返す）/ audioSaved（置き終えた）/ audio（MP3を返す）
// PDF本体の置き場所は差し替えられる（storage_kind）。今使えるのは
//   supabase … Supabase Storage の非公開バケット bunken（公開URLなし。PDFはこの関数を通してだけ返す）
//   device   … サーバーには置かない。その端末の中（ブラウザの保存領域）にだけ残す
// 段落の原文・訳文・要約などの文字だけを表 bk_docs / bk_blocks に置く。
// 文章を送る先は Anthropic のAPI（翻訳・要約）だけ。
// 音声は Storage の非公開バケット bunken に MP3（48kbps・モノラル、5分で約2MB）で置く
// 使うシークレット: ALLOWED_EMAIL / ANTHROPIC_API_KEY / GEMINI_API_KEY（どれもほかのアプリと共通）
// AIのモデルは app_settings（app = bunken）の translate_model / summary_model / script_model / tts_model / tts_voice で変えられる
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-bk-test",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string): string {
  for (const [k, v] of Object.entries(Deno.env.toObject())) if (norm(k) === norm(name)) return v.trim().replace(/^["']|["']$/g, "").trim();
  return "";
}
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const BUCKET = "bunken";

async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowed.includes((data.user.email ?? "").toLowerCase())) return null;
  return data.user;
}
async function setting(key: string, fallback: string) {
  const { data } = await admin.from("app_settings").select("value").eq("app", "bunken").eq("key", key).maybeSingle();
  const v = data?.value;
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ── PDFの置き場所（あとで Googleドライブ・Cloudflare R2 などを足せるように、ここだけで切り替える） ──
type Storage = {
  label: string;
  prepareUpload(path: string): Promise<{ path: string; token: string } | null>;
  download(path: string): Promise<Blob>;
  remove(path: string): Promise<void>;
};
const STORAGES: Record<string, Storage> = {
  supabase: {
    label: "Supabase（非公開）",
    async prepareUpload(path) {
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error) throw error;
      return { path: data.path, token: data.token };
    },
    async download(path) {
      const { data, error } = await admin.storage.from(BUCKET).download(path);
      if (error || !data) throw new Error("PDFを読み出せませんでした");
      return data;
    },
    async remove(path) { await admin.storage.from(BUCKET).remove([path]); },
  },
  device: {
    label: "この端末だけ（サーバーに置かない）",
    async prepareUpload() { return null; },
    async download() { throw new Error("このPDFはサーバーに置いていません。取り込んだ端末で開くか、もう一度ファイルを選んでください"); },
    async remove() {},
  },
};

// ── AI ──
async function claude(model: string, system: string, user: string, maxTokens = 8000) {
  const key = env("ANTHROPIC_API_KEY");
  if (!key) throw new Error("ANTHROPIC_API_KEY が設定されていません");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error("AIの呼び出しに失敗しました：" + (d?.error?.message ?? r.status));
  return (d.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
}
function pickJson(out: string) {
  const s = out.indexOf("{"), e = out.lastIndexOf("}");
  if (s < 0 || e < s) throw new Error("AIの答えを読み取れませんでした");
  return JSON.parse(out.slice(s, e + 1));
}

const TRANSLATE_SYSTEM = `あなたは医学・薬学（特に漢方）の英語論文を日本語に訳す翻訳者です。
渡された段落ごとに、日本語の論文として自然な文（である調）に訳してください。
- 訳し漏れ・要約・言い換えでの省略はしない。原文にない情報は足さない
- 数値・単位・統計値（p値、95% CI、HRなど）・引用番号（[12]、(12)）・図表番号（Fig. 1、Table 2）はそのまま残す（Figure→図、Table→表 にしてよい）
- 略語は初めて出たときだけ「日本語（略語）」、以降は略語のまま
- 漢方処方のローマ字表記は日本の処方名にする（例: Bakumondoto→麦門冬湯、Rikkunshito→六君子湯、Yokukansan→抑肝散）。製品番号（TJ-29 など）は残す。生薬名も日本語に
- 一般名の薬剤はカタカナ、疾患名は日本の医学用語
- kind が heading のものは見出しとして短く訳す
- PDFから取り出した文字なので改行や記号が乱れていることがある。意味の通る範囲で訳し、数字や記号だけの断片は原文のまま返す
答えは JSON だけで、{"段落のid": "訳文", ...} の形にしてください。すべてのidを入れること。`;

async function translateBlocks(title: string, blocks: { idx: number; kind: string; src: string }[]) {
  const model = await setting("translate_model", "claude-sonnet-5-6");
  const input = blocks.map((b) => ({ id: String(b.idx), kind: b.kind, text: b.src }));
  const out = await claude(model, TRANSLATE_SYSTEM, `論文の題名（参考）: ${title}\n\n段落:\n${JSON.stringify(input)}`, 12000);
  const map = pickJson(out) as Record<string, string>;
  return blocks.map((b) => ({ idx: b.idx, ja: typeof map[String(b.idx)] === "string" ? map[String(b.idx)].trim() : null }));
}

const SUMMARY_SYSTEM = `あなたはMR（医薬情報担当者）の文献整理を手伝います。渡された論文の本文（PDFから取り出した文字、最初の数ページ）を読み、
次の項目を日本語でまとめて JSON だけで返してください。本文に書いていないことは推測せず null にします。
{
 "title_en": "原題",
 "title_ja": "日本語の題名",
 "authors": "筆頭著者 ほか（例: Kim KI ほか）",
 "journal": "雑誌名",
 "year": 2016,
 "doi": "書いてあれば",
 "pmid": "書いてあれば",
 "design": "RCT / メタ解析 / 系統的レビュー / 観察研究 / 症例報告 / 基礎研究 / 総説 / ガイドライン / その他 のどれか",
 "category": "呼吸器 / 消化器 / 婦人科・女性 / 泌尿器 / 精神・神経 / がん支持療法 / 疼痛・整形 / 循環器・代謝 / 皮膚 / 小児 / 高齢者 / その他 のどれか",
 "formulas": ["出てくる漢方処方（日本の処方名）"],
 "conditions": ["対象の疾患・症状"],
 "tags": ["分類に使う短い言葉を3〜6個"],
 "summary": "目的・対象・方法・結果を3〜5文で",
 "conclusion": "著者の結論を1文で",
 "caution": "限界や注意点（書いてあれば1文、なければ null）"
}`;

async function summarize(docId: string) {
  const { data: doc } = await admin.from("bk_docs").select("id, title").eq("id", docId).single();
  const { data: bl, error } = await admin.from("bk_blocks").select("page, idx, kind, src").eq("doc_id", docId).order("page").order("idx").limit(400);
  if (error) throw error;
  let text = "";
  for (const b of bl ?? []) { if (b.kind === "ref") continue; text += b.src + "\n"; if (text.length > 24000) break; }
  if (text.trim().length < 200) throw new Error("文字が少なく、要約できませんでした（スキャンしたPDFかもしれません）");
  const model = await setting("summary_model", "claude-haiku-5-5");
  const meta = pickJson(await claude(model, SUMMARY_SYSTEM, `ファイル上の題名: ${doc?.title ?? ""}\n\n本文:\n${text}`, 3000));
  meta.summarized_at = new Date().toISOString();
  meta.summary_model = model;
  const upd: Record<string, unknown> = { meta, updated_at: new Date().toISOString() };
  const { error: ue } = await admin.from("bk_docs").update(upd).eq("id", docId);
  if (ue) throw ue;
  return meta;
}

async function docOf(id: string, userId: string) {
  const { data, error } = await admin.from("bk_docs").select("*").eq("id", id).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("その文献は見つかりませんでした");
  return data;
}
async function progress(docId: string) {
  const { count: total } = await admin.from("bk_blocks").select("idx", { count: "exact", head: true }).eq("doc_id", docId).in("kind", ["text", "heading"]);
  const { count: done } = await admin.from("bk_blocks").select("idx", { count: "exact", head: true }).eq("doc_id", docId).in("kind", ["text", "heading"]).not("ja", "is", null);
  return { total: total ?? 0, done: done ?? 0 };
}


// ── 車で聞く（5分の解説） ──
const SCRIPT_SYSTEM = `あなたは、MR（医薬情報担当者）が運転中に耳だけで聞く、医学論文の解説番組の台本作家です。
渡された論文の本文（PDFから取り出した文字）をもとに、日本語で約5分（1,400〜1,700字）の話し言葉の台本を書いてください。
- 順番: ①この論文を一言で ②背景（なぜこの研究か）③対象と方法 ④主な結果（数字は大事なものだけ）⑤限界・注意点 ⑥臨床で考えられる意味 ⑦先生との会話で使えそうな切り口を1つ
- 本文に書いてあることだけを話す。書いていないことを足さない。結果を大きく言わない。効能・効果の範囲を超える使い方を勧めない
- 耳で聞いて分かる文にする。記号・略語・括弧・箇条書き・英語の綴りは使わず読み方にする（例: 95% CI→95パーセント信頼区間、p=0.003→p値は0.003、RCT→ランダム化比較試験、TJ-29→ツムラの29番）
- 漢方処方は日本の処方名で（Bakumondoto→麦門冬湯）
- です・ます調で、落ち着いた口調。挨拶や締めの決まり文句は短く
答えは JSON だけで {"script": "台本"} の形にしてください。`;

async function makeScript(docId: string) {
  const { data: doc } = await admin.from("bk_docs").select("id, title, meta").eq("id", docId).single();
  const { data: bl, error } = await admin.from("bk_blocks").select("kind, src").eq("doc_id", docId).in("kind", ["text", "heading"]).order("page").order("idx").limit(3000);
  if (error) throw error;
  let text = "";
  for (const b of bl ?? []) { text += (b.kind === "heading" ? "\n## " : "") + b.src + "\n"; if (text.length > 60000) break; }
  if (text.trim().length < 300) throw new Error("文字が少なく、解説を作れませんでした（スキャンしたPDFかもしれません）");
  const m = doc?.meta ?? {};
  const head = [m.title_en || doc?.title, m.authors, m.journal, m.year].filter(Boolean).join(" / ");
  const model = await setting("script_model", "claude-sonnet-5-6");
  const out = pickJson(await claude(model, SCRIPT_SYSTEM, `論文: ${head}\n\n本文:\n${text}`, 4000));
  const script = String(out.script ?? "").trim();
  if (script.length < 300) throw new Error("解説の台本を作れませんでした。もう一度お試しください");
  await admin.from("bk_docs").update({ audio_script: script, updated_at: new Date().toISOString() }).eq("id", docId);
  return script;
}

// Gemini の読み上げ（勉強ノート・英会話と同じ仕組み）。WAV を返す
const GEMINI_VOICES = ["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"];
function wavFromPcm(pcm: Uint8Array, rate: number) {
  const h = new DataView(new ArrayBuffer(44));
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); h.setUint32(4, 36 + pcm.length, true); w(8, "WAVE"); w(12, "fmt ");
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, "data"); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length); out.set(new Uint8Array(h.buffer), 0); out.set(pcm, 44); return out;
}
function b64ToBytes(b64: string) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
async function geminiTts(text: string) {
  const key = env("GEMINI_API_KEY");
  if (!key) throw new Error("GEMINI_API_KEY が設定されていません");
  const model = await setting("tts_model", "gemini-3.8-flash-lite-tts");
  const v = await setting("tts_voice", "Kore");
  const voice = GEMINI_VOICES.includes(v) ? v : "Kore";
  let last = "";
  for (let i = 0; i < 3; i++) {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: [{ type: "user_input", content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style: "日本語で、落ち着いたラジオの解説者の口調で、はっきり聞き取りやすく、少しゆっくり読んでください。" }] }] }],
        response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice }] },
      }),
    });
    const t = await r.text();
    if (!r.ok) { last = `読み上げエラー (${r.status}): ${t.slice(0, 200)}`; if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 2000 * 2 ** i)); continue; } throw new Error(last); }
    // deno-lint-ignore no-explicit-any
    const d: any = JSON.parse(t);
    // deno-lint-ignore no-explicit-any
    const block = (d.steps ?? []).filter((s: any) => s.type === "model_output").flatMap((s: any) => s.content ?? []).filter((c: any) => c.type === "audio" && c.data).pop();
    if (!block) throw new Error("読み上げの音声を受け取れませんでした");
    const bytes = b64ToBytes(block.data);
    const mime = String(block.mime_type || "");
    const isWav = /wav/i.test(mime) || (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46);
    const m = mime.match(/rate=(\d+)/);
    return isWav ? bytes : wavFromPcm(bytes, m ? Number(m[1]) : 24000);
  }
  throw new Error(last || "読み上げが混み合っています。少し待ってもう一度お試しください");
}

const KINDS = new Set(["text", "heading", "fig", "ref", "skip"]);
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const a = body.action;

    // 保守用の動作確認（bk_config の test_key と同じ合言葉のときだけ。保存はしない。合言葉はふだん誰も知らない値にしておく）
    const tk = req.headers.get("x-bk-test");
    if (tk) {
      const { data } = await admin.from("bk_config").select("value").eq("key", "test_key").maybeSingle();
      if (!data?.value || data.value !== tk) return json({ error: "no" }, 401);
      if (a === "testScript") {
        const model = await setting("script_model", "claude-sonnet-5-6");
        return json(pickJson(await claude(model, SCRIPT_SYSTEM, `論文: ${String(body.title ?? "")}\n\n本文:\n${String(body.text ?? "")}`, 4000)));
      }
      if (a === "testTts") { const wav = await geminiTts(String(body.text ?? "")); return json({ bytes: wav.length, head: String.fromCharCode(...wav.slice(0, 4)) }); }
      return json({ error: "unknown test" }, 400);
    }

    const user = await requireUser(req);
    if (!user) return json({ error: "ログインしてください" }, 401);

    if (a === "storages") return json({ storages: Object.entries(STORAGES).map(([id, s]) => ({ id, label: s.label })) });

    if (a === "list") {
      const { data, error } = await admin.from("bk_docs").select("id, title, file_name, page_count, file_size, status, storage_kind, meta, n_total, n_done, audio_path, audio_sec, audio_at, created_at, updated_at").eq("user_id", user.id).order("created_at", { ascending: false });
      if (error) throw error;
      return json({ docs: data ?? [] });
    }

    if (a === "create") {
      const kind = STORAGES[body.storage_kind] ? String(body.storage_kind) : "supabase";
      const title = String(body.title ?? body.file_name ?? "無題").slice(0, 300);
      const { data: doc, error } = await admin.from("bk_docs").insert({
        user_id: user.id, title, file_name: String(body.file_name ?? "").slice(0, 300) || null,
        page_count: num(body.page_count), file_size: num(body.file_size), storage_kind: kind, status: "reading",
      }).select().single();
      if (error) throw error;
      const path = `${user.id}/${doc.id}.pdf`;
      const upload = await STORAGES[kind].prepareUpload(path);
      await admin.from("bk_docs").update({ storage_path: upload ? path : null }).eq("id", doc.id);
      return json({ doc: { ...doc, storage_path: upload ? path : null }, upload, bucket: BUCKET });
    }

    if (a === "saveBlocks") {
      const doc = await docOf(String(body.doc_id), user.id);
      const rows = (Array.isArray(body.blocks) ? body.blocks : []).slice(0, 6000).map((b: Record<string, unknown>) => ({
        doc_id: doc.id, page: Math.trunc(Number(b.page)), idx: Math.trunc(Number(b.idx)),
        x: num(b.x), y: num(b.y), w: num(b.w), h: num(b.h), size: num(b.size),
        kind: KINDS.has(String(b.kind)) ? String(b.kind) : "text", src: String(b.src ?? "").slice(0, 20000),
      })).filter((r: { src: string; page: number; idx: number }) => r.src && Number.isFinite(r.page) && Number.isFinite(r.idx));
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await admin.from("bk_blocks").upsert(rows.slice(i, i + 500), { onConflict: "doc_id,page,idx" });
        if (error) throw error;
      }
      return json({ saved: rows.length });
    }

    if (a === "uploaded") {
      const doc = await docOf(String(body.doc_id), user.id);
      const p = await progress(doc.id);
      const status = body.no_text ? "no_text" : "ready";
      await admin.from("bk_docs").update({ status, n_total: p.total, n_done: p.done, updated_at: new Date().toISOString() }).eq("id", doc.id);
      return json({ ok: true, ...p });
    }

    if (a === "get") {
      const doc = await docOf(String(body.doc_id), user.id);
      // Supabaseは1回に最大1000行しか返さないので、分けて全部読む
      const blocks: unknown[] = [];
      for (;;) {
        const { data, error } = await admin.from("bk_blocks").select("page, idx, x, y, w, h, size, kind, src, ja").eq("doc_id", doc.id).order("page").order("idx").range(blocks.length, blocks.length + 999);
        if (error) throw error;
        if (!data?.length) break;
        blocks.push(...data);
      }
      return json({ doc, blocks });
    }

    if (a === "pdf") {
      const doc = await docOf(String(body.doc_id), user.id);
      if (!doc.storage_path) return json({ error: "このPDFはサーバーに置いていません。取り込んだ端末で開くか、もう一度ファイルを選んでください", device: true }, 404);
      const blob = await (STORAGES[doc.storage_kind] ?? STORAGES.supabase).download(doc.storage_path);
      return new Response(blob, { headers: { ...CORS, "Content-Type": "application/pdf", "Cache-Control": "no-store" } });
    }

    if (a === "translate") {
      const doc = await docOf(String(body.doc_id), user.id);
      const idxs: number[] = (Array.isArray(body.idxs) ? body.idxs : []).map(Number).filter(Number.isFinite).slice(0, 80);
      let q = admin.from("bk_blocks").select("page, idx, kind, src").eq("doc_id", doc.id).eq("page", Math.trunc(Number(body.page))).in("kind", ["text", "heading"]);
      if (idxs.length) q = q.in("idx", idxs); else q = q.is("ja", null);
      const { data: bl, error } = await q.order("idx");
      if (error) throw error;
      if (!bl?.length) return json({ out: [] });
      const t = (doc.meta?.title_en as string) || doc.title;
      const out = await translateBlocks(t, bl);
      const now = new Date().toISOString();
      for (const o of out) {
        if (o.ja === null) continue;
        const { error: ue } = await admin.from("bk_blocks").update({ ja: o.ja, translated_at: now }).eq("doc_id", doc.id).eq("page", bl[0].page).eq("idx", o.idx);
        if (ue) throw ue;
      }
      const p = await progress(doc.id);
      await admin.from("bk_docs").update({ n_total: p.total, n_done: p.done, updated_at: now }).eq("id", doc.id);
      return json({ out, ...p });
    }

    if (a === "summarize") {
      const doc = await docOf(String(body.doc_id), user.id);
      return json({ meta: await summarize(doc.id) });
    }

    if (a === "script") {
      const doc = await docOf(String(body.doc_id), user.id);
      if (doc.audio_script && !body.regenerate) return json({ script: doc.audio_script });
      return json({ script: await makeScript(doc.id) });
    }

    if (a === "tts") {
      const text = String(body.text ?? "").trim().slice(0, 1500);
      if (!text) return json({ error: "読み上げる文がありません" }, 400);
      const wav = await geminiTts(text);
      return new Response(wav, { headers: { ...CORS, "Content-Type": "audio/wav" } });
    }

    if (a === "audioPrepare") {
      const doc = await docOf(String(body.doc_id), user.id);
      const path = `${user.id}/${doc.id}.mp3`;
      await admin.storage.from(BUCKET).remove([path]);
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error) throw error;
      return json({ upload: { path: data.path, token: data.token }, bucket: BUCKET });
    }

    if (a === "audioSaved") {
      const doc = await docOf(String(body.doc_id), user.id);
      const path = `${user.id}/${doc.id}.mp3`;
      await admin.from("bk_docs").update({ audio_path: path, audio_sec: num(body.sec), audio_at: new Date().toISOString() }).eq("id", doc.id);
      return json({ ok: true });
    }

    if (a === "audio") {
      const doc = await docOf(String(body.doc_id), user.id);
      if (!doc.audio_path) return json({ error: "まだ音声がありません" }, 404);
      const { data, error } = await admin.storage.from(BUCKET).download(doc.audio_path);
      if (error || !data) throw new Error("音声を読み出せませんでした");
      return new Response(data, { headers: { ...CORS, "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
    }

    if (a === "rename") {
      const doc = await docOf(String(body.doc_id), user.id);
      const title = String(body.title ?? "").trim().slice(0, 300);
      if (!title) return json({ error: "題名を入れてください" }, 400);
      await admin.from("bk_docs").update({ title, meta: doc.meta ? { ...doc.meta, title_ja: title } : doc.meta, updated_at: new Date().toISOString() }).eq("id", doc.id);
      return json({ ok: true });
    }

    if (a === "remove") {
      const doc = await docOf(String(body.doc_id), user.id);
      if (doc.storage_path) await (STORAGES[doc.storage_kind] ?? STORAGES.supabase).remove(doc.storage_path);
      if (doc.audio_path) await admin.storage.from(BUCKET).remove([doc.audio_path]);
      const { error } = await admin.from("bk_docs").delete().eq("id", doc.id);
      if (error) throw error;
      return json({ ok: true });
    }

    return json({ error: "不明な操作です" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
