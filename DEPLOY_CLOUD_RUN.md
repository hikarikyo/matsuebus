# Google Cloud Run 低コスト運用・デプロイ手順書

松江・出雲バスナビ（ODPT GTFS-RT リアルタイム表示＆プローブバス道路混雑遅延予測対応版）を、**個人・少人数利用で実質無料枠内（ほぼ 0 円）**で安全に運用するための手順書です。

---

## 1. 課金を防ぐコスト最小化設計

| 項目 | 設定・設計 | コストへの効果 |
|---|---|---|
| **スケールトゥゼロ** | `--min-instances=0` | 誰も見ていない間はコンテナ 0 台（待機コスト 0 円） |
| **上限キャップ** | `--max-instances=2` | 万一の異常アクセス時でも課金が暴走しない |
| **最小スペック** | `--cpu=1 --memory=256Mi --cpu-throttling --no-cpu-boost` | リクエスト処理中のみ課金（Cloud Run 月間無料枠に余裕で収まる） |
| **常時課金リソースなし** | DB・Redis・Scheduler・VPC すべて不使用 | インメモリ 30 秒キャッシュ＋完全ユーザートリガー |
| **転送量削減** | `gtfs_data.js` 等をサーバー側で gzip 圧縮 | 5.8 MB → 約 400 KB に圧縮し、通信量・表示速度を大幅改善 |
| **アクセス制限** | `APP_ACCESS_KEY` によるパスコード認証 | 第三者・ボットによる不要なリクエストと課金をブロック |

> **おすすめ安全策**: Google Cloud コンソールの「お支払い → 予算とアラート」で、月額 300〜500 円程度の予算アラートを作成しておくと安心です。

---

## 2. ローカルでの事前動作確認

1. `.env.example` をコピーして `.env` を作成します（`.env` は `.gitignore` 済みなので Git には含まれません）。
   ```powershell
   Copy-Item .env.example .env
   ```
2. `.env` を編集して、`ODPT_ACCESS_TOKEN`（ODPT 開発者サイトで発行したトークン）と、任意の `APP_ACCESS_KEY`（自分や家族・友人用のパスコード）を記入します。
3. 依存パッケージ導入・テスト・起動を行います。
   ```powershell
   npm install
   npm test
   npm start
   ```
4. ブラウザで `http://localhost:8080` を開き、パスコード入力 → 時刻表や経路検索でリアルタイム運行情報・混雑予測が表示されることを確認します。

---

## 3. Google Cloud（Cloud Run）へのデプロイ手順

`<PROJECT_ID>` をご自身の Google Cloud プロジェクト ID、`<REGION>` を `asia-northeast1`（東京）等に置き換えて実行してください。

### Step 1. Secret Manager にシークレットを登録（初回のみ）

> **注意（PowerShell の改行対策）**: PowerShell の `Write-Output` は末尾に改行を付けてしまうため、一時ファイルまたは改行なしバイト出力で登録してください（改行が入ると ODPT API 認証が失敗します）。

```powershell
# 1) ODPT アクセストークン（改行なしで登録）
[System.IO.File]::WriteAllText("$env:TEMP\odpt_token.txt", "ここにODPTアクセストークン", (New-Object System.Text.UTF8Encoding($false)))
gcloud secrets create odpt-access-token --data-file="$env:TEMP\odpt_token.txt" --replication-policy=automatic --project=<PROJECT_ID> --quiet
Remove-Item "$env:TEMP\odpt_token.txt"

# 2) アプリのアクセスパスコード（カンマ区切りで複数設定可能。例: mypass123,family456）
[System.IO.File]::WriteAllText("$env:TEMP\app_key.txt", "ここにパスコード", (New-Object System.Text.UTF8Encoding($false)))
gcloud secrets create matsuebus-access-key --data-file="$env:TEMP\app_key.txt" --replication-policy=automatic --project=<PROJECT_ID> --quiet
Remove-Item "$env:TEMP\app_key.txt"
```

*(※すでにシークレットを作成済みで値を更新したい場合は、`gcloud secrets versions add <SECRET_NAME> --data-file=... --project=<PROJECT_ID> --quiet` を使用します)*

*(※Secret Manager 自体は月 6 アクティブシークレットバージョン・月 10,000 アクセスまで無料枠ですが、さらに徹底して Secret Manager を使わずに環境変数 `--set-env-vars` だけで運用したい場合は、下記 `--set-secrets` の代わりに `--set-env-vars` を使うこともできます)*

### Step 2. Cloud Run へデプロイ（最小コスト構成）

プロジェクトルート（`c:\Users\kyosu\Desktop\matsuebus`）で以下を実行します。

```powershell
gcloud run deploy matsuebus `
  --source . `
  --project=<PROJECT_ID> `
  --region=asia-northeast1 `
  --allow-unauthenticated `
  --min-instances=0 `
  --max-instances=2 `
  --cpu=1 `
  --memory=256Mi `
  --concurrency=40 `
  --timeout=15 `
  --cpu-throttling `
  --no-cpu-boost `
  --set-secrets="ODPT_ACCESS_TOKEN=odpt-access-token:latest,APP_ACCESS_KEY=matsuebus-access-key:latest" `
  --set-env-vars="RT_CACHE_TTL_MS=30000" `
  --quiet
```

- **サービスアカウント権限について**：Cloud Run の実行サービスアカウントに Secret Manager シークレットへのアクセス権（`roles/secretmanager.secretAccessor`）が無い場合は、デプロイ時に案内される指示に従うか、Google Cloud コンソールの Secret Manager 画面から実行サービスアカウントへアクセス権を付与してください。
- **アクセス制限の仕組み**：
  - `--allow-unauthenticated` でブラウザから HTTPS で開けるようにしつつ、アプリ内の `APP_ACCESS_KEY` 認証ゲートでパスコードを知っている人だけが閲覧・API利用できるようにしています（初回入力後 30 日間は Cookie でログイン維持）。
  - もし**自分だけ**が利用し Google アカウント認証（IAM）で完全に閉じたい場合は、`--no-allow-unauthenticated` に変更して Cloud Run Proxy や IAP を利用できます。

---

## 4. ダイヤ改正データの更新運用

- `.github/workflows/update-gtfs.yml` により、現行ダイヤの有効期限（`feed_info.end_date`）が切れたタイミングで松江市交通局オープンデータから自動で `gtfs_data.js` が更新されます。
- 更新された `gtfs_data.js` を Cloud Run へ反映するには、最新のコードを `git pull` して Step 2 の `gcloud run deploy` を再実行するだけです（Cloud Build の GitHub 連携トリガーを設定すればプッシュ時に自動再デプロイも可能です）。
