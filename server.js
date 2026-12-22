/**
 * 松江・出雲バスナビ - Google Cloud Run 対応軽量サーバー
 *
 * 特徴:
 * - 外部フレームワーク不使用（標準 http + zlib のみ）で超軽量・高速コールドスタート
 * - 完全ユーザートリガー（バックグラウンド常時処理なし・スケールトゥゼロ対応で実質0円運用）
 * - 静的アセットのホワイトリスト配信＋gzip圧縮（gtfs_data.js の転送量を大幅削減）
 * - ODPT GTFS-RT の短期キャッシュ中継＋プローブバス道路混雑遅延予測 API
 * - ODPT 基本ライセンス準拠（トークン秘匿・同一オリジン制限・画面表示用の最小要約のみ返却）
 * - 環境変数 APP_ACCESS_KEY による許可ユーザー専用パスコード認証
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const { loadStaticGtfsIndex } = require('./lib/gtfs-static');
const { createOdptRtClient } = require('./lib/odpt-rt-client');
const { createCongestionPredictor } = require('./lib/congestion-predictor');
const { createAccessAuth } = require('./lib/access-auth');

const MAX_BODY_BYTES = 32 * 1024;
const MAX_TRIP_REQUESTS = 40;

// 公開を許可する静的ファイルのみを厳格にホワイトリスト管理（設定・ソースコード漏洩防止）
const STATIC_FILES = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache' },
  '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8', cacheControl: 'public, max-age=300' },
  '/style.css': { file: 'style.css', contentType: 'text/css; charset=utf-8', cacheControl: 'public, max-age=300' },
  '/gtfs_data.js': { file: 'gtfs_data.js', contentType: 'application/javascript; charset=utf-8', cacheControl: 'public, max-age=3600' },
  '/manifest.json': { file: 'manifest.json', contentType: 'application/manifest+json; charset=utf-8', cacheControl: 'public, max-age=3600' },
  '/sw.js': { file: 'sw.js', contentType: 'application/javascript; charset=utf-8', cacheControl: 'no-cache' }
};

/**
 * ローカル開発用に .env ファイルを読み込む（既存の環境変数は上書きしない）
 * @param {string} envPath .env ファイルのパス
 */
function loadDotEnvIfExists(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

/**
 * リクエストが HTTPS（Cloud Run のロードバランサ経由含む）か判定する
 * @param {http.IncomingMessage} req リクエスト
 * @returns {boolean}
 */
function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || Boolean(req.socket && req.socket.encrypted);
}

/**
 * クライアントIPを取得する
 * @param {http.IncomingMessage} req リクエスト
 * @returns {string}
 */
function getClientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || (req.socket && req.socket.remoteAddress) || 'unknown';
}

/**
 * 同一オリジンからのリクエストか検証する（ODPT再配布防止・CSRF対策）
 * @param {http.IncomingMessage} req リクエスト
 * @returns {boolean}
 */
function isSameOriginRequest(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * リクエストボディをサイズ上限付きで読み込む
 * @param {http.IncomingMessage} req リクエスト
 * @returns {Promise<string>}
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * JSON レスポンスを送信する
 * @param {http.ServerResponse} res レスポンス
 * @param {number} status HTTPステータスコード
 * @param {object} payload JSONオブジェクト
 * @param {Record<string, string>} extraHeaders 追加ヘッダ
 */
function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    ...extraHeaders
  });
  res.end(body);
}

/**
 * アプリケーション HTTP サーバーを生成する
 * @param {object} options 依存注入・設定オプション
 * @returns {http.Server}
 */
function createAppServer(options = {}) {
  const rootDir = options.rootDir || __dirname;
  const staticIndex = options.staticIndex || loadStaticGtfsIndex(rootDir);
  const rtClient = options.rtClient || createOdptRtClient({
    accessToken: options.odptAccessToken ?? process.env.ODPT_ACCESS_TOKEN ?? '',
    cacheTtlMs: options.rtCacheTtlMs ?? process.env.RT_CACHE_TTL_MS
  });
  const predictor = options.predictor || createCongestionPredictor(staticIndex);
  const accessAuth = options.accessAuth || createAccessAuth({
    accessKeysRaw: options.appAccessKey ?? process.env.APP_ACCESS_KEY ?? '',
    sessionSecret: options.appSessionSecret ?? process.env.APP_SESSION_SECRET ?? ''
  });
  const contactUrl = options.contactUrl ?? process.env.CONTACT_URL ?? 'https://github.com/hikarikyo/matsuebus/issues';
  const nowFn = options.nowFn || (() => Date.now());

  // 静的ファイル（特に 5.8MB の gtfs_data.js）の gzip 済みバッファを初回アクセス時に遅延キャッシュ（メモリと転送量を節約）
  const staticCache = new Map();

  function getStaticAsset(pathname) {
    const entry = STATIC_FILES[pathname];
    if (!entry) return null;
    const fullPath = path.join(rootDir, entry.file);
    if (!fs.existsSync(fullPath)) return null;

    const stat = fs.statSync(fullPath);
    const cached = staticCache.get(pathname);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached;
    }

    const raw = fs.readFileSync(fullPath);
    const gzipped = raw.length >= 1024 ? zlib.gzipSync(raw, { level: 6 }) : null;
    const item = {
      mtimeMs: stat.mtimeMs,
      raw,
      gzipped,
      contentType: entry.contentType,
      cacheControl: entry.cacheControl
    };
    staticCache.set(pathname, item);
    return item;
  }

  return http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // 1. ヘルスチェック（認証不要・ODPTアクセスなし）
      if (pathname === '/healthz' && (method === 'GET' || method === 'HEAD')) {
        sendJson(res, 200, { ok: true });
        return;
      }

      // 2. アクセス認証エンドポイント（APP_ACCESS_KEY 有効時）
      if (pathname === '/login' && method === 'GET') {
        if (!accessAuth.isEnabled() || accessAuth.isAuthenticated(req)) {
          res.writeHead(302, { Location: '/' });
          res.end();
          return;
        }
        const errCode = parsedUrl.searchParams.get('error');
        const errMsg = errCode === 'rate'
          ? '試行回数が上限に達しました。1分ほど待ってから再度お試しください。'
          : (errCode === 'invalid' ? 'パスコードが正しくありません。' : '');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY'
        });
        res.end(accessAuth.renderLoginPage(errMsg));
        return;
      }

      if (pathname === '/auth/login' && method === 'POST') {
        if (!accessAuth.isEnabled()) {
          res.writeHead(302, { Location: '/' });
          res.end();
          return;
        }
        if (!isSameOriginRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden' });
          return;
        }
        const clientIp = getClientIp(req);
        if (accessAuth.isRateLimited(clientIp)) {
          res.writeHead(303, { Location: '/login?error=rate' });
          res.end();
          return;
        }
        const rawBody = await readRequestBody(req);
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let passcode = '';
        if (contentType.includes('application/json')) {
          try { passcode = JSON.parse(rawBody).passcode || ''; } catch {}
        } else {
          passcode = new URLSearchParams(rawBody).get('passcode') || '';
        }

        if (accessAuth.verifyPasscode(passcode)) {
          accessAuth.clearFailure(clientIp);
          res.writeHead(303, {
            Location: '/',
            'Set-Cookie': accessAuth.buildSessionCookie(isHttpsRequest(req)),
            'Cache-Control': 'no-store'
          });
          res.end();
        } else {
          accessAuth.recordFailure(clientIp);
          res.writeHead(303, { Location: '/login?error=invalid', 'Cache-Control': 'no-store' });
          res.end();
        }
        return;
      }

      if (pathname === '/auth/logout' && method === 'POST') {
        if (!isSameOriginRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden' });
          return;
        }
        res.writeHead(303, {
          Location: accessAuth.isEnabled() ? '/login' : '/',
          'Set-Cookie': accessAuth.buildClearCookie(isHttpsRequest(req)),
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }

      // 3. 認証ゲート（未認証リクエストを保護）
      if (accessAuth.isEnabled() && !accessAuth.isAuthenticated(req)) {
        if (pathname.startsWith('/api/')) {
          sendJson(res, 401, { error: 'Unauthorized' });
        } else {
          res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
          res.end();
        }
        return;
      }

      // 4. クライアント設定 API（リアルタイム有効状態・認証有無・問い合わせ先）
      if (pathname === '/api/config' && method === 'GET') {
        sendJson(res, 200, {
          realtimeEnabled: rtClient.isEnabled(),
          authEnabled: accessAuth.isEnabled(),
          contactUrl,
          providerCredit: '公共交通オープンデータセンター（ODPT）'
        });
        return;
      }

      // 5. GTFS-RT 画面表示用クエリ＆道路混雑遅延予測 API（ODPT再配布防止設計）
      if (pathname === '/api/gtfs-rt/query' && method === 'POST') {
        if (!isSameOriginRequest(req)) {
          sendJson(res, 403, { error: 'クロスオリジンからのAPI呼び出しは許可されていません。' });
          return;
        }

        if (!rtClient.isEnabled()) {
          sendJson(res, 200, {
            enabled: false,
            ok: false,
            isStale: true,
            trips: {},
            alerts: [],
            hotspots: []
          });
          return;
        }

        let bodyJson = {};
        try {
          const rawBody = await readRequestBody(req);
          bodyJson = rawBody ? JSON.parse(rawBody) : {};
        } catch (err) {
          const code = err && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
          sendJson(res, code, { error: 'リクエスト形式が不正です。' });
          return;
        }

        const forceRefresh = Boolean(bodyJson.forceRefresh);
        const rawTripReqs = Array.isArray(bodyJson.tripRequests) ? bodyJson.tripRequests : [];
        const tripRequests = rawTripReqs
          .slice(0, MAX_TRIP_REQUESTS)
          .filter(r => r && typeof r.tripId === 'string' && r.tripId.length <= 120)
          .map(r => ({
            tripId: r.tripId,
            boardStopId: typeof r.boardStopId === 'string' ? r.boardStopId.slice(0, 64) : '',
            alightStopId: typeof r.alightStopId === 'string' ? r.alightStopId.slice(0, 64) : ''
          }));

        const snapshot = await rtClient.getSnapshot(forceRefresh);
        const analysis = predictor.analyzeSnapshot(snapshot, nowFn());

        if (!snapshot.ok || snapshot.isStale || !analysis.ok) {
          sendJson(res, 200, {
            enabled: true,
            ok: false,
            isStale: true,
            fetchedAtMs: snapshot.fetchedAtMs,
            feedTimestampMs: snapshot.feedTimestampMs,
            activeBusCount: 0,
            trips: {},
            alerts: [],
            hotspots: [],
            errors: snapshot.errors
          });
          return;
        }

        // 画面表示に必要な便のみを予測・要約して返す（全量再配布を防止）
        const tripsResult = {};
        for (const tReq of tripRequests) {
          const pred = predictor.predictForTripRequest(tReq, analysis);
          const hasAnyInfo =
            pred.isCanceled ||
            pred.officialDelaySecs != null ||
            pred.vehicle != null ||
            pred.predictedDelaySecs != null ||
            pred.rideAddedDelaySecs > 0;
          if (hasAnyInfo) {
            const key = tReq.alightStopId
              ? `${tReq.tripId}|${tReq.boardStopId}|${tReq.alightStopId}`
              : `${tReq.tripId}|${tReq.boardStopId}`;
            tripsResult[key] = pred;
          }
        }

        sendJson(res, 200, {
          enabled: true,
          ok: true,
          isStale: false,
          fromCache: Boolean(snapshot.fromCache),
          fetchedAtMs: snapshot.fetchedAtMs,
          feedTimestampMs: snapshot.feedTimestampMs,
          activeBusCount: analysis.activeTrips.size,
          trips: tripsResult,
          alerts: (snapshot.alerts || []).slice(0, 10),
          hotspots: analysis.hotspots || []
        });
        return;
      }

      // 6. 静的アセット配信（ホワイトリスト＋gzip圧縮）
      if (method === 'GET' || method === 'HEAD') {
        const asset = getStaticAsset(pathname);
        if (asset) {
          const acceptEncoding = String(req.headers['accept-encoding'] || '');
          const useGzip = Boolean(asset.gzipped) && acceptEncoding.includes('gzip');
          const body = useGzip ? asset.gzipped : asset.raw;

          const headers = {
            'Content-Type': asset.contentType,
            'Content-Length': String(body.length),
            'Cache-Control': asset.cacheControl,
            'Vary': 'Accept-Encoding',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'same-origin',
            'X-Frame-Options': 'DENY'
          };
          if (useGzip) {
            headers['Content-Encoding'] = 'gzip';
          }
          res.writeHead(200, headers);
          if (method === 'HEAD') {
            res.end();
          } else {
            res.end(body);
          }
          return;
        }
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      console.error('Server error:', err && err.message ? err.message : err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal Server Error' });
      }
    }
  });
}

// 直接実行された場合のみサーバーを起動する（テストからの require 時には自動起動しない）
if (require.main === module) {
  loadDotEnvIfExists(path.join(__dirname, '.env'));

  const port = parseInt(process.env.PORT || '8080', 10);
  const server = createAppServer();

  server.listen(port, '0.0.0.0', () => {
    console.log(`松江・出雲バスナビ サーバー起動: http://0.0.0.0:${port}`);
    console.log(`  GTFS-RT: ${process.env.ODPT_ACCESS_TOKEN ? '有効（ODPT連携）' : '無効（ODPT_ACCESS_TOKEN未設定）'}`);
    console.log(`  アクセス認証: ${process.env.APP_ACCESS_KEY ? '有効（パスコード保護）' : '無効（公開モード）'}`);
  });

  // Cloud Run の SIGTERM によるグレースフルシャットダウン対応
  const shutdown = (signal) => {
    console.log(`${signal} を受信しました。サーバーを終了します...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  createAppServer,
  loadDotEnvIfExists
};
