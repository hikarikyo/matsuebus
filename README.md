# 松江・出雲バスナビ

松江市交通局および一畑バスの公式 **GTFS-JP（静的ダイヤ）** と、公共交通オープンデータセンター（ODPT）の **GTFS-RT（リアルタイム運行情報）** に対応した、高速・オフライン対応の路線バス時刻表・経路検索アプリです。

**GitHub Pages（公開・静的モード）** と **Google Cloud Run（限定公開・リアルタイム＆混雑遅延予測モード）** の両方で、同じコードベースのまま二重運用できる設計になっています。

---

## 主な機能

- **時刻表検索**
  - バス停名・よみがな（ひらがな／カタカナ／全角半角正規化）による高速オートコンプリート
  - 「これから」「始発〜終車」、方面別／発車順、事業者別（松江市営／一畑バス）、のりば番号での絞り込み
  - 本日表示時の「まもなく発車するバス」スポットライト＆残り時間カウントダウン
  - 現在地周辺のバス停検索、お気に入りバス停保存、URL 共有
- **経路検索（直通・1回乗り継ぎ）**
  - 出発時刻／到着時刻／始発／終バス検索に対応
  - 直通便が無い・少ない区間では主要乗り継ぎ拠点での 1 回乗換候補を自動探索
  - 停留所間の片道運賃表示、途中停車駅タイムライン展開、お気に入り経路保存
- **リアルタイム運行情報（Cloud Run + ODPT 連携時）**
  - ODPT GTFS-RT の 3 フィード（`TripUpdates` / `VehiclePositions` / `ServiceAlerts`）を統合表示
  - 各便の公式遅延（定刻／`+○分遅れ`／運休）・車両現在地・運行お知らせアラートを表示
  - 取得失敗時や 10 分以上古いデータ（鮮度切れ）の場合は自動で定刻表示へフォールバック
- **プローブバス方式による道路混雑推定＆次便遅延予測（独自推定）**
  - 走行中の全バス（松江市営・一畑バスの別系統を含む）から、道路区間（`停留所A → 停留所B`）ごとの遅延増分（Δ）および走行エリアの遅延状況をリアルタイム集計
  - 外れ値に強い**中央値（Median）**を採用し、1 台だけの乗降・精算遅れノイズを除外
  - まだ始発前の次便や前方区間を通過予定の便に対し、道路混雑による遅延予測と根拠（例：`松江駅→寺町 付近の混雑増分を反映（他3台の走行状況より）`）を公式情報と明確に区別して表示
  - 松江市内の混雑が顕著な区間を「現在の道路混雑エリア」として一覧表示
- **PWA / オフライン対応 & ダークモード**
  - Service Worker によるオフライン閲覧対応（`/api/*`・認証系は非キャッシュ）
  - システム連動＋手動切替のライト／ダークモード対応

---

## 二重運用アーキテクチャ（GitHub Pages & Cloud Run 共存）

フロントエンド（`app.js`）が起動時に `/api/config` の有無を自動判別するため、1 つのリポジトリで 2 つの公開形態をそのまま共存させられます。

```mermaid
flowchart LR
  Repo["GitHub リポジトリ\n(共通コードベース)"]
  Repo -->|"静的配信"| GHP["GitHub Pages 版\n(公開 / 静的モード)"]
  Repo -->|"コンテナデプロイ"| CR["Google Cloud Run 版\n(IAP限定公開 / フル機能)"]
  CR -->|"ユーザートリガー\n30秒キャッシュ"| ODPT["ODPT GTFS-RT\n(TripUpdate / Vehicle / Alert)"]
  GHA["GitHub Actions\n(--if-expired)"] -->|"有効期限切れ時のみ確認"| Matsue["松江市交通局\nオープンデータ"]
  GHA -->|"変更時のみ自動反映"| Repo
```

| 比較項目 | GitHub Pages 版（静的モード） | Google Cloud Run 版（フル機能モード） |
|---|---|---|
| **アクセス範囲** | 一般公開（ログイン不要） | 許可された Google アカウントのみ（Cloud Run IAP）またはパスコード保護 |
| **利用可能な機能** | 時刻表・経路検索・運賃・のりば・公式バスロケリンク・オフライン PWA | 左記すべて ＋ **ODPT リアルタイム遅延・現在地・運行アラート・プローブバス道路混雑遅延予測** |
| **運用コスト** | 無料 | 個人・少人数利用なら実質無料枠内（`min-instances=0` / DB・常時処理なし / gzip 圧縮） |

---

## ディレクトリ構成

```text
matsuebus/
├── index.html                   # アプリ本体 HTML（ODPT ガイドライン準拠フッター含む）
├── app.js                       # フロントエンドメインロジック（静的検索 + リアルタイム自動連携）
├── style.css                    # レスポンシブ UI スタイル（ライト／ダーク／ハイコントラスト対応）
├── sw.js                        # Service Worker（PWA キャッシュ、API・認証系は除外）
├── manifest.json                # PWA マニフェスト
├── gtfs_data.js                 # 事前パース済み GTFS-JP データ
├── server.js                    # Cloud Run / ローカル兼用の超軽量 Node.js サーバー（標準 http + gzip）
├── lib/
│   ├── gtfs-static.js           # サーバー側 GTFS 静的インデックス（停留所区間・座標ルックアップ）
│   ├── odpt-rt-client.js        # ODPT GTFS-RT 取得・デコード・30秒キャッシュ・Single-flight
│   ├── congestion-predictor.js  # プローブバス道路混雑推定＆次便遅延予測エンジン
│   └── access-auth.js           # 任意利用のアプリ内パスコード認証（APP_ACCESS_KEY 設定時）
├── scripts/
│   └── update-gtfs.js           # 松江市オープンデータ自動取得＆変換スクリプト
├── .github/workflows/
│   └── update-gtfs.yml          # 有効期限切れ時のみ外部確認する GTFS 自動更新ワークフロー
├── test/
│   ├── congestion-predictor.test.js # 混雑推定・遅延予測アルゴリズムのユニットテスト
│   └── server.test.js               # サーバー・認証・キャッシュ・再配布防止の結合テスト
├── Dockerfile                   # Cloud Run 向け超軽量コンテナ（node:20-alpine / 非 root 実行）
├── DEPLOY_CLOUD_RUN.md          # Google Cloud Run 低コスト運用＆IAP 設定手順書
└── .env.example                 # ローカル開発用の環境変数テンプレート
```

---

## ローカル開発・テスト

### 前提条件
- Node.js 20 以上

### セットアップと起動

```bash
npm install
cp .env.example .env   # ODPT_ACCESS_TOKEN 等を設定（.env は .gitignore 済み）
npm test               # ユニットテスト・結合テストを実行
npm start              # http://localhost:8080 で起動
```

### 静的 GTFS データの確認・更新

```bash
# 更新の有無のみ軽量チェック（URL・HEADヘッダ比較、変更なし時はZIPをダウンロードしない）
npm run check:gtfs

# 現行データの有効期間 (end_date) が切れている場合のみ外部確認して更新
node scripts/update-gtfs.js --if-expired

# 最新データへ更新（index.html の表記・sw.js のキャッシュ名も自動同期）
npm run update:gtfs
```

GitHub Actions（`.github/workflows/update-gtfs.yml`）は `--if-expired` 付きで定期実行されるため、**現行ダイヤの有効期間内は松江市交通局サーバーへ一切アクセスせず（0 リクエスト）**、有効期限を過ぎたタイミングでのみ自動確認・反映します。

---

## Google Cloud Run へのデプロイ

最小コスト（スケールトゥゼロ・DB 不使用・gzip 圧縮）および Google アカウント認証（Cloud Run ネイティブ IAP）の設定手順は **[DEPLOY_CLOUD_RUN.md](./DEPLOY_CLOUD_RUN.md)** を参照してください。

---

## データ提供元・ライセンス・免責事項

- **静的ダイヤデータ（GTFS-JP）**: [松江市交通局オープンデータ](https://matsue-bus.jp/opendata)（松江市交通局・一畑バス株式会社）
- **リアルタイム運行情報（GTFS-RT）**: [公共交通オープンデータセンター（ODPT）](https://www.odpt.org/)（公共交通オープンデータ基本ライセンスに基づき利用）
  - トークンはサーバー側（Secret Manager / 環境変数）に秘匿し、ブラウザへは露出しません。
  - 再配布防止のため、API（`/api/gtfs-rt/query`）は同一オリジンからのリクエストに限定し、画面表示に必要な便の最小要約のみを返却します。
- **免責事項**: 本アプリは非公式アプリであり、表示される時刻・リアルタイム運行状況・混雑予測（他バスの走行状況に基づく独自推定）の正確性・完全性を保証するものではありません。最新の運行状況は各事業者の公式情報をご確認ください。
- **お問い合わせ**: 本アプリに関するお問い合わせは [GitHub Issues](https://github.com/hikarikyo/matsuebus/issues) までお願いいたします（松江市交通局・一畑バス株式会社へ直接お問い合わせにならないようお願いします）。
