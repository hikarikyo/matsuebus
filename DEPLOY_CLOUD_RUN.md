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
| **転送量削減** | `gtfs_data.js` 等をサーバー側で事前 gzip 圧縮＋ETag/304 | 5.8 MB → 約 400 KB に圧縮し、通信量・表示速度を大幅改善 |
| **認証ゲート & Fail-Closed** | Cloud Run IAP（`EXPECT_IAP=1`）または `APP_ACCESS_KEY` | 本番モードで誤って無認証公開されるのを起動時に防止 |

> **複数インスタンス時の補足**: `max-instances=2` で同時に2インスタンスが立ち上がった場合、インメモリキャッシュとセッション内プローブ履歴はインスタンスごとに独立します（ODPT への取得回数は最大2倍、予測値に軽微な差が出ることがあります）。完全一貫性を重視し同時アクセスが数人程度であれば `--max-instances=1` にしても十分動作します。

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
2. `.env` に `ODPT_ACCESS_TOKEN` を設定します（ローカル開発では `NODE_ENV` 未設定のため認証なしで試せます）。
3. 依存パッケージ導入・テスト・起動を行います。
   ```powershell
   npm install
   npm test
   npm start
   ```
4. ブラウザで `http://localhost:8080` を開いて動作を確認します。

---

## 4. Google Cloud（Cloud Run）新規構築＆デプロイ手順

`<PROJECT_ID>`（例：`matsuebus-gc`）、`<BILLING_ACCOUNT_ID>`、`<YOUR_EMAIL>` をご自身の環境に合わせて置き換えて実行してください。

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

### Step 2. Secret Manager に ODPT トークンを登録（初回のみ・コマンド履歴に残らない安全な方法）

> **注意（PowerShell の履歴＆改行対策）**: コマンド文字列に直接トークンを書くと PSReadLine の履歴に残るため、`Read-Host -AsSecureString` でマスク入力し、改行なし UTF-8 の一時ファイル経由で登録して即削除します。

```powershell
# 1) マスク入力で ODPT トークンを読み取り、改行なしで Secret Manager へ登録
$sec = Read-Host -Prompt "ODPT_ACCESS_TOKEN を入力してください" -AsSecureString
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $plain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
  [System.IO.File]::WriteAllText("$env:TEMP\odpt_token.txt", $plain, (New-Object System.Text.UTF8Encoding($false)))
  gcloud secrets create odpt-access-token --data-file="$env:TEMP\odpt_token.txt" --replication-policy=automatic --project=<PROJECT_ID> --quiet
} finally {
  [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  Remove-Item "$env:TEMP\odpt_token.txt" -Force -ErrorAction SilentlyContinue
}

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

ロードバランサー不要（追加料金 0 円）のまま、スマホでも PC でも Google アカウントでログインでき、許可された人以外はコンテナ起動前にブロックされる構成です。`EXPECT_IAP=1` を設定することで、アプリ側でも IAP 認証ヘッダ（`x-goog-authenticated-user-email`）の存在を二重検証します。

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
  --set-env-vars="RT_CACHE_TTL_MS=30000,EXPECT_IAP=1,TRUSTED_PROXY_HOPS=1" `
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
3. **IAP へ OAuth クライアントを紐付け**（作業用ファイルは必ず `$env:TEMP` 配下に作り、適用後に即削除してください。なお `iap_settings.json` / `iap_settings.yaml` は `.gitignore`・`.dockerignore`・`.gcloudignore` でも除外済みです）:
   ```powershell
   $cid = Read-Host -Prompt "OAuth Client ID を入力"
   $csec = Read-Host -Prompt "OAuth Client Secret を入力" -AsSecureString
   $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($csec)
   try {
     $plainSec = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
     $json = @{ accessSettings = @{ oauthSettings = @{ clientId = $cid.Trim(); clientSecret = $plainSec } } } | ConvertTo-Json -Depth 4
     [System.IO.File]::WriteAllText("$env:TEMP\iap_settings.json", $json, (New-Object System.Text.UTF8Encoding($false)))
     gcloud iap settings set "$env:TEMP\iap_settings.json" --project=<PROJECT_ID> --resource-type=cloud-run --region=asia-northeast1 --service=matsuebus --quiet
   } finally {
     [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
     Remove-Item "$env:TEMP\iap_settings.json" -Force -ErrorAction SilentlyContinue
   }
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

Google アカウントを持たない相手にも共有したい場合は、以下の手順で **Secret Manager 経由**で `APP_ACCESS_KEY` と独立した `APP_SESSION_SECRET` を設定してください（平文環境変数での指定は非推奨です）。

- **パスコード要件**: オンライン総当たり対策として、必ず **24 文字以上のランダム文字列**（例：`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` で生成）を使用してください。
- **シークレット登録＆デプロイ**:
  - `matsuebus-access-key`（パスコード）および `matsuebus-session-secret`（セッション署名鍵）を Step 2 と同様に Secret Manager へ登録し、実行サービスアカウントへ `roles/secretmanager.secretAccessor` を付与します。
  - デプロイ時に `--allow-unauthenticated --no-iap` とし、`--set-secrets="ODPT_ACCESS_TOKEN=odpt-access-token:latest,APP_ACCESS_KEY=matsuebus-access-key:latest,APP_SESSION_SECRET=matsuebus-session-secret:latest"` を指定します。
- **発行済みセッションの一括失効方法**:
  - セッション Cookie は 30 日間有効です。パスコードや端末を紛失したなどで全ユーザーを強制ログアウトさせたい場合は、Secret Manager の `matsuebus-session-secret` に新しいランダム値を追加して Cloud Run を再デプロイすると、既存の全セッションが一括失効します。

---

## 5. 更新デプロイ・ダイヤ改正の反映チェックリスト

- **ダイヤデータの自動更新**: `.github/workflows/update-gtfs.yml` が現行データの有効期限の 14 日前または期限切れ後に自動で松江市オープンデータを確認し、`npm test` と妥当性チェックを通過した場合のみ `gtfs_data.js`・`index.html`・`sw.js` を更新します。
- **ダイヤ改正時の Cloud Run 再デプロイチェックリスト**:
  1. リポジトリの最新 `gtfs_data.js` を `git pull` で取得する（Cloud Run 側が古い `gtfs_data.js` のままだと、GTFS-RT の `trip_id` と突合できずリアルタイム表示が低下します）。
  2. `npm test` で静的データとテストの正常性を確認する。
  3. Step 3 の `gcloud run deploy` コマンドを再実行する（IAP 設定・アクセス権・Secret 参照は維持されます）。
  4. Cloud Run ログに出力される `staticMatchRate`（RT 便のうち静的データに一致した割合）が 80% 以上であることを確認する。
