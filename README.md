# 文献ノート

英語の論文PDFを取り込むと、段落ごとに日本語に訳して原文と並べて読めるWebアプリ。今までの論文もまとめて入れて、要約・分類の一覧から探せる。

- 画面: GitHub Pages（index.html と layout.js）。iPhone・iPadはホーム画面に追加して使う
- 表示: 並べる（左に原文のページ、右に同じページの上へ訳を重ねる。図表の位置はそのまま）／訳／原文／文章（段落ごとの対訳。広い画面は左右、スマホは訳の下に原文）。段落をタップすると対応する段落が光る
- PDFの文字の読み取りは端末の中（pdf.js）。段落・見出し・図の中の短い文字・参考文献を分け、2段組みは左の段→右の段の順に読む。参考文献と図の中の文字は訳さない
- 訳はページごとに少しずつAIに送り、終わった段落から表示。途中でやめても続きから訳せる
- 取り込むときに要約・分類（日本語題名・著者・雑誌・年・研究デザイン・分野・処方・疾患・タグ・要約・結論）を作る。一覧は文字で検索、分野と研究デザインで絞り込み
- スキャンしただけのPDF（文字が入っていないもの）は今は訳せない
- サーバー: Supabase Edge Function `bunken`（quruquruyuki's Project）。ログイン済み・ALLOWED_EMAIL のアカウントのみ
- 表: `bk_docs`（1本1行、要約・分類は meta）/ `bk_blocks`（段落ごとの位置・原文・訳）/ `bk_config`。service_role のみ
- PDF本体の置き場所（storage_kind）は関数の STORAGES で差し替えられる
  - `supabase`: 非公開バケット `bunken`。公開URLはなく、PDFはログインして関数を通したときだけ返す
  - `device`: サーバーに置かず、取り込んだ端末のブラウザの中にだけ残す（文字・訳・要約はSupabase）
  - どちらも、一度開いたPDFはその端末に残すので次から速く開く
  - 今後の候補: Googleドライブ、Cloudflare R2 など
- 文章を送る先は Anthropic のAPI（翻訳・要約）だけ
- 使うシークレット: ALLOWED_EMAIL / ANTHROPIC_API_KEY（ほかのアプリと共通）
- AIのモデルは app_settings（app = bunken）の `translate_model`（初期値 claude-sonnet-5-6）/ `summary_model`（初期値 claude-haiku-5-5）で変えられる
- 訳・要約はAIによるもの。先生にお渡しする前は原文と社内確認を通すこと
