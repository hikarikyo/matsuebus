# Google Cloud Run 低コスト運用・デプロイ手順書

松江・出雲バスナビ（ODPT GTFS-RT リアルタイム表示＆プローブバス道路混雑遅延予測対応版）を、**個人・少人数利用で実質無料枠内（ほぼ 0 円）**で安全に運用するための手順書です。

---

## 1. 課金を防ぐコスト最小化設計

| 項目 | 設定・設計 | コストへの効果 |
|---|---|---|
| **スケールトゥゼロ** | `--min-instances=0` | 誰も見ていない間はコンテナ 0 台（待機コスト 0 円） |
| **上限キャップ** | `--max-instances=2` | 万一のアクセス集中時でも課金が暴走しない |
| **最小スペック** | `--cpu=1 --memory=256Mi --cpu-throttling --no-cpu-boost` | リクエスト処理中のみ課金（Cloud Run 月間無料枠に余裕で収まる） |
| **常時課金リソースなし** | DB・Redis・Scheduler・VPC・LB すべて不使用 | インメモリ 30 秒キャッシュ＋完全ユーザートリガー |
| **転送量削減** | `gtfs_data.js` 等をサーバー側で gzip 圧縮 | 5.8 MB → 約 400 KB に圧縮し、通信量・表示速度を大幅改善 |
| **認証ゲート** | Cloud Run ネイティブ IAP（推奨）または `APP_ACCESS_KEY` | 許可ユーザー以外のリクエストと不正課金をブロック |

> **おすすめ安全策**: Google Cloud コンソールの「お支払い → 予算とアラート」で、月額 300〜500 円程度の予算アラートを作成しておくと安心です。

---

## 2. GitHub Pages 版との二重運用について

本リポジトリは同じコードベースのまま以下 2 系統で並行運用できます。

- **GitHub Pages 版（静的モード）**: `/api/config` が存在しない環境では自動的に従来の静的ダイヤ検索モードへフォールバックし、一般公開のオフライン時刻表・経路検索として稼働します。
- **Cloud Run 版（フル機能モード）**: サーバー側で ODPT トークンを秘匿しつつ、リアルタイム運行情報と道路混雑遅延予測を提供します。

---

## 3. ローカルでの事前動作確認

1. `.env.example` をコピーして `.env` を作成します（`.env` は `.gitignore` 済みのため Git には含まれません）。
   ```powershell
   Copy-Item .env.example .env
   ```
2. `.env` に `ODPT_ACCESS_TOKEN` を設定します（ローカルでパスコード認証も試したい場合のみ `APP_ACCESS_KEY` を設定）。
3. 依存パッケージ導入・テスト・起動を行います。
   ```powershell
   npm install
   npm test
   npm start
   ```
4. ブラウザで `http://localhost:8080` を開いて動作を確認します。

---

## 4. Google Cloud（Cloud Run）新規構築＆デプロイ手順

`<PROJECT_ID>`（例：`matsuebus-gc`）、`<BILLING_ACCOUNT_ID>`、`<REGION>`（例：`asia-northeast1`）、`<YOUR_EMAIL>` をご自身の環境に合わせて置き換えて実行してください。

### Step 1. プロジェクト作成・請求先紐付け・API 有効化（初回のみ）

```powershell
# プロジェクト作成
gcloud projects create <PROJECT_ID> --name="Matsue Bus Nav" --quiet

# 請求先アカウント確認＆紐付け
gcloud billing accounts list --filter=open=true --limit=5 --format="json(name,displayName)" --quiet
gcloud billing projects link <PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID> --quiet

# 必要な API を有効化
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com iap.googleapis.com cloudresourcemanager.googleapis.com --project=<PROJECT_ID> --quiet
```

### Step 2. Secret Manager に ODPT トークンを登録（初回のみ）

> **注意（PowerShell の改行対策）**: `Write-Output` は末尾に改行を付けてしまい ODPT 認証失敗の原因になるため、改行なし UTF-8 ファイル経由で登録して即削除します。

```powershell
# 1) 改行なしでシークレットを登録
[System.IO.File]::WriteAllText("$env:TEMP\odpt_token.txt", "<ODPT_ACCESS_TOKEN>", (New-Object System.Text.UTF8Encoding($false)))
gcloud secrets create odpt-access-token --data-file="$env:TEMP\odpt_token.txt" --replication-policy=automatic --project=<PROJECT_ID> --quiet
Remove-Item "$env:TEMP\odpt_token.txt" -Force

# 2) プロジェクト番号を確認し、Cloud Run 実行サービスアカウントへ読み取り権限を付与
gcloud projects describe <PROJECT_ID> --format="value(projectNumber)" --quiet
gcloud secrets add-iam-policy-binding odpt-access-token `
  --member="serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com" `
  --role="roles/secretmanager.secretAccessor" `
  --project=<PROJECT_ID> `
  --quiet
```

*(※トークンを更新したい場合は `gcloud secrets versions add odpt-access-token --data-file=... --project=<PROJECT_ID> --quiet` を使用します)*

---

### Step 3. Cloud Run へデプロイ（推奨：ネイティブ IAP / Google アカウント認証）

ロードバランサー不要（追加料金 0 円）のまま、スマホでも PC でも Google アカウントでログインでき、許可された人以外はコンテナ起動前にブロックされる構成です。

```powershell
gcloud run deploy matsuebus `
  --source . `
  --project=<PROJECT_ID> `
  --region=asia-northeast1 `
  --no-allow-unauthenticated `
  --iap `
  --min-instances=0 `
  --max-instances=2 `
  --cpu=1 `
  --memory=256Mi `
  --concurrency=40 `
  --timeout=15 `
  --cpu-throttling `
  --no-cpu-boost `
  --set-secrets="ODPT_ACCESS_TOKEN=odpt-access-token:latest" `
  --set-env-vars="RT_CACHE_TTL_MS=30000" `
  --quiet
```

#### Step 3-b. 個人プロジェクト（組織外）の初回 IAP OAuth 設定＆ユーザー許可

組織外の個人プロジェクトで Cloud Run IAP を初めて使う場合は、OAuth クライアントを 1 度だけ紐付けます。

1. **Google Auth Platform（OAuth 同意画面）**:
   - `https://console.cloud.google.com/auth/overview?project=<PROJECT_ID>` を開き、対象を「外部」で作成。
   - 「対象（Audience）」からテストユーザーに利用許可する Gmail アドレスを追加。
2. **OAuth クライアント作成**:
   - `https://console.cloud.google.com/auth/clients/create?project=<PROJECT_ID>` で「ウェブ アプリケーション」を作成し、クライアント ID・シークレットを取得。
   - 作成したクライアントの「承認済みのリダイレクト URI」に以下を追加して保存：
     ```text
     https://iap.googleapis.com/v1/oauth/clientIds/<CLIENT_ID>:handleRedirect
     ```
3. **IAP へ OAuth クライアントを紐付け**（`iap_settings.json` は適用後に削除してください）:
   ```json
   {
     "accessSettings": {
       "oauthSettings": {
         "clientId": "<CLIENT_ID>",
         "clientSecret": "<CLIENT_SECRET>"
       }
     }
   }
   ```
   ```powershell
   gcloud iap settings set iap_settings.json --project=<PROJECT_ID> --resource-type=cloud-run --region=asia-northeast1 --service=matsuebus --quiet
   Remove-Item iap_settings.json -Force
   ```
4. **許可ユーザーへのアクセス権付与**:
   ```powershell
   gcloud iap web add-iam-policy-binding `
     --resource-type=cloud-run `
     --region=asia-northeast1 `
     --service=matsuebus `
     --member="user:<YOUR_EMAIL>" `
     --role="roles/iap.httpsResourceAccessor" `
     --project=<PROJECT_ID> `
     --quiet
   ```
   ※家族や友人を追加したい場合も、テストユーザー追加＋上記コマンド（対象メールアドレス指定）だけで追加できます。

---

### （代替方式）Google アカウントを使わないアプリ内パスコード認証

Google アカウントを持たない相手にも共有したい場合は、`--allow-unauthenticated --no-iap` に切り替え、環境変数／Secret で `APP_ACCESS_KEY`（カンマ区切りで複数設定可）を渡すと、アプリ内蔵のパスコード認証画面（30日間 `HttpOnly` Cookie 保持）が自動で有効になります。

---

## 5. 更新デプロイ・ダイヤ改正の反映

- **ダイヤデータの自動更新**: `.github/workflows/update-gtfs.yml` が現行データの有効期間（`feed_info.end_date`）終了後に自動で `gtfs_data.js`・`index.html`・`sw.js` を更新してリポジトリへ反映します。
- **Cloud Run への再デプロイ**: コードや `gtfs_data.js` を更新した後は、プロジェクトルートで Step 3 の `gcloud run deploy` コマンドを再実行するだけで反映されます（IAP 設定・アクセス権・Secret 参照は維持されます）。
