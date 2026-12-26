# 文献ノート

英語の論文PDFを取り込むと、段落ごとに日本語に訳して原文と並べて読めるWebアプリ。今までの論文もまとめて入れて、要約・分類の一覧から探せる。

- 画面: GitHub Pages（index.html と layout.js）。iPhone・iPadはホーム画面に追加して使う
- 表示: 並べる（左に原文のページ、右に同じページの上へ訳を重ねる。図表の位置はそのまま）／訳／原文／文章（段落ごとの対訳。広い画面は左右、スマホは訳の下に原文）。段落をタップすると対応する段落が光る
- PDFの文字の読み取りは端末の中（pdf.js）。段落・見出し・図の中の短い文字・参考文献を分け、2段組みは左の段→右の段の順に読む。参考文献と図の中の文字は訳さない
- 訳はページごとに少しずつAIに送り、終わった段落から表示。途中でやめても続きから訳せる
- 取り込むときに要約・分類（日本語題名・著者・雑誌・年・研究デザイン・分野・処方・疾患・タグ・要約・結論）を作る。一覧は文字で検索、分野と研究デザインで絞り込み
- 車で聞く（🎧）: 論文ごとにAIが日本語で約5分の解説台本（一言で・背景・方法・結果・限界・臨床での意味・先生との話の切り口）を作り、Geminiの声で読み上げた音声にする。画面の中でMP3（48kbps・モノラル、5分で約2MB）にまとめて、非公開バケット bunken に置く。聞ける論文を上から順に続けて流す。ロック画面の操作（再生・停止・次・前・15秒）、速さ、途中から再開に対応。一度聞いた音声は端末に残す
- スキャンしただけのPDF（文字が入っていないもの）は今は訳せない
- サーバー: Supabase Edge Function `bunken`（quruquruyuki's Project）。ログイン済み・ALLOWED_EMAIL のアカウントのみ
- 表: `bk_docs`（1本1行、要約・分類は meta）/ `bk_blocks`（段落ごとの位置・原文・訳）/ `bk_config`。service_role のみ
- PDF本体の置き場所（storage_kind）は関数の STORAGES で差し替えられる
  - `supabase`: 非公開バケット `bunken`。公開URLはなく、PDFはログインして関数を通したときだけ返す
  - `device`: サーバーに置かず、取り込んだ端末のブラウザの中にだけ残す（文字・訳・要約はSupabase）
  - どちらも、一度開いたPDFはその端末に残すので次から速く開く
  - 今後の候補: Googleドライブ、Cloudflare R2 など
- 文章を送る先は Anthropic のAPI（翻訳・要約・解説台本）と、台本を声にする Google の Gemini API だけ
- 使うシークレット: ALLOWED_EMAIL / ANTHROPIC_API_KEY / GEMINI_API_KEY（どれもほかのアプリと共通）
- AIのモデルは app_settings（app = bunken）の `translate_model`（初期値 claude-sonnet-5-6）/ `summary_model`（初期値 claude-haiku-5-5）/ `script_model`（初期値 claude-sonnet-5-6）/ `tts_model`（初期値 gemini-3.8-flash-lite-tts）/ `tts_voice`（初期値 Kore）で変えられる
- 保守用の動作確認: 関数はヘッダー x-bk-test が bk_config の test_key と同じときだけ、保存しない試験（台本・声）を行う。test_key はふだん誰も知らない値にしておく
- 訳・要約・解説はAIによるもの。先生にお渡しする前は原文と社内確認を通すこと

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
