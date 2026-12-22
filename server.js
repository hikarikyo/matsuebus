/**
 * 松江・出雲バスナビ - Google Cloud Run 対応軽量サーバー
 *
 * 特徴:
 * - 標準 http + zlib のみの超軽量構成（高速コールドスタート・最小メモリ）
 * - 完全ユーザートリガー（バックグラウンド常時処理なし・スケールトゥゼロ対応）
 * - ホワイトリスト静的配信＋非同期事前 gzip 圧縮＋ETag/304 対応
 * - ODPT GTFS-RT の部分障害通知（degraded）・ネガティブキャッシュ・解析メモ化・trip_id突合率監視
 * - XFF末尾基準の実IP/HTTPS判定・IP/全体レート制限・Fail-Closed起動・EXPECT_IAPヘッダ検証・CSP
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');

const { loadStaticGtfsIndex } = require('./lib/gtfs-static');
const { createOdptRtClient, sanitizeHttpsUrl } = require('./lib/odpt-rt-client');
const { createCongestionPredictor } = require('./lib/congestion-predictor');
const { createAccessAuth } = require('./lib/access-auth');

const MAX_BODY_BYTES = 32 * 1024;
const BODY_READ_TIMEOUT_MS = 5000;
const MAX_TRIP_REQUESTS = 40;
const API_RATE_WINDOW_MS = 60 * 1000;
const API_MAX_PER_IP_PER_MIN = 20;
const API_MAX_GLOBAL_PER_MIN = 120;
const API_MAX_FORCE_PER_IP_PER_MIN = 2;
const FORCE_REFRESH_MIN_GLOBAL_GAP_MS = 20000;
const MAX_RATE_TRACKER_IPS = 500;
const MATCH_RATE_WARN_THRESHOLD = 0.8;
const MATCH_RATE_WARN_COOLDOWN_MS = 10 * 60 * 1000;

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

const LOGIN_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "form-action 'self'",
  "base-uri 'self'",
  "frame-ancestors 'none'"
].join('; ');

// 公開を許可する静的ファイルのみを厳格にホワイトリスト管理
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
 * 信頼できるプロキシ段数に基づき x-forwarded-proto の末尾側から HTTPS 接続か判定する（偽装防止）
 * @param {http.IncomingMessage} req リクエスト
 * @returns {boolean}
 */
function isHttpsRequest(req) {
  const raw = String(req.headers['x-forwarded-proto'] || '');
  const parts = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const proto = parts.length > 0 ? parts[parts.length - 1] : '';
  return proto === 'https' || Boolean(req.socket && req.socket.encrypted);
}

/**
 * 信頼できるプロキシ段数に基づき x-forwarded-for の後ろから実クライアントIPを取得する（先頭偽装対策）
 * Cloud Run 直接配信（TRUSTED_PROXY_HOPS=1）では Google Front End が末尾へ追記した実IPを取得。
 * @param {http.IncomingMessage} req リクエスト
 * @param {number} trustedProxyHops 信頼するプロキシ段数（デフォルト1）
 * @returns {string}
 */
function getClientIp(req, trustedProxyHops = 1) {
  const raw = String(req.headers['x-forwarded-for'] || '');
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length > 0) {
    const hops = Math.max(1, Math.floor(Number(trustedProxyHops) || 1));
    const targetIdx = Math.max(0, parts.length - hops);
    return parts[targetIdx];
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/**
 * Accept-Encoding ヘッダが gzip を受け入れ可能か判定する（gzip;q=0 に対応）
 * @param {string} acceptEncoding ヘッダ値
 * @returns {boolean}
 */
function acceptsGzip(acceptEncoding) {
  if (!acceptEncoding) return false;
  const parts = String(acceptEncoding).toLowerCase().split(',');
  for (const part of parts) {
    const [enc, ...params] = part.trim().split(';').map(s => s.trim());
    if (enc !== 'gzip' && enc !== '*') continue;
    const qParam = params.find(p => p.startsWith('q='));
    if (qParam) {
      const qVal = parseFloat(qParam.slice(2));
      if (Number.isFinite(qVal) && qVal <= 0) return false;
    }
    return true;
  }
  return false;
}

/**
 * 同一オリジンからのリクエストか検証する（CSRF対策・クロスオリジンAPI利用防止）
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
 * リクエストボディをサイズ上限・読み取りタイムアウト付きで読み込む
 * @param {http.IncomingMessage} req リクエスト
 * @returns {Promise<string>}
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const chunks = [];

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('BODY_TIMEOUT'));
      req.destroy();
    }, BODY_READ_TIMEOUT_MS);

    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('PAYLOAD_TOO_LARGE'));
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * JSON レスポンスを送信する
 */
function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    ...extraHeaders
  });
  res.end(body);
}

/**
 * 本番モードの Fail-Closed 起動チェック（誤って無認証公開される事故を防止）
 * @param {object} env 環境変数オブジェクト
 * @returns {{ ok: boolean, mode: string, reason?: string }}
 */
function validateStartupSecurityMode(env = process.env) {
  const hasPasscode = Boolean((env.APP_ACCESS_KEY || '').trim());
  const expectIap = env.EXPECT_IAP === '1' || env.EXPECT_IAP === 'true';
  const allowPublic = env.ALLOW_PUBLIC_MODE === '1' || env.ALLOW_PUBLIC_MODE === 'true';
  const isProd = env.NODE_ENV === 'production';

  if (expectIap) return { ok: true, mode: 'iap' };
  if (hasPasscode) return { ok: true, mode: 'passcode' };
  if (allowPublic) return { ok: true, mode: 'public-explicit' };
  if (!isProd) return { ok: true, mode: 'dev-open' };

  return {
    ok: false,
    mode: 'blocked',
    reason: '本番環境（NODE_ENV=production）では EXPECT_IAP=1、APP_ACCESS_KEY、または明示的な ALLOW_PUBLIC_MODE=1 のいずれかの設定が必須です。'
  };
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
    sessionSecret: options.appSessionSecret ?? process.env.APP_SESSION_SECRET ?? '',
    nowFn: options.nowFn,
    delayFn: options.authDelayFn
  });
  const expectIap = options.expectIap ?? (process.env.EXPECT_IAP === '1' || process.env.EXPECT_IAP === 'true');
  const trustedProxyHops = options.trustedProxyHops ?? (parseInt(process.env.TRUSTED_PROXY_HOPS || '1', 10) || 1);
  const rawContactUrl = options.contactUrl ?? process.env.CONTACT_URL ?? 'https://github.com/hikarikyo/matsuebus/issues';
  const contactUrl = sanitizeHttpsUrl(rawContactUrl) || 'https://github.com/hikarikyo/matsuebus/issues';
  const nowFn = options.nowFn || (() => Date.now());
  const apiMaxPerIpPerMin = options.apiMaxPerIpPerMin ?? API_MAX_PER_IP_PER_MIN;
  const apiMaxGlobalPerMin = options.apiMaxGlobalPerMin ?? API_MAX_GLOBAL_PER_MIN;

  // API レート制限トラッカー（IP単位・全体・forceRefresh間隔）
  const apiIpRates = new Map();
  let apiGlobalRate = { windowStart: 0, count: 0 };
  let lastGlobalForceRefreshMs = 0;
  let lastMatchRateWarnMs = 0;

  function checkApiRateLimit(clientIp, wantForceRefresh) {
    const now = nowFn();
    if (now - apiGlobalRate.windowStart > API_RATE_WINDOW_MS) {
      apiGlobalRate = { windowStart: now, count: 0 };
    }
    if (apiGlobalRate.count >= apiMaxGlobalPerMin) {
      return { allowed: false, retryAfterSecs: Math.max(1, Math.ceil((API_RATE_WINDOW_MS - (now - apiGlobalRate.windowStart)) / 1000)) };
    }

    if (apiIpRates.size > MAX_RATE_TRACKER_IPS) {
      for (const [ip, rec] of apiIpRates.entries()) {
        if (now - rec.windowStart > API_RATE_WINDOW_MS) apiIpRates.delete(ip);
      }
      while (apiIpRates.size > MAX_RATE_TRACKER_IPS) {
        const oldest = apiIpRates.keys().next().value;
        if (oldest === undefined) break;
        apiIpRates.delete(oldest);
      }
    }

    let ipRec = apiIpRates.get(clientIp);
    if (!ipRec || now - ipRec.windowStart > API_RATE_WINDOW_MS) {
      ipRec = { windowStart: now, count: 0, forceCount: 0 };
      apiIpRates.set(clientIp, ipRec);
    }
    if (ipRec.count >= apiMaxPerIpPerMin) {
      return { allowed: false, retryAfterSecs: Math.max(1, Math.ceil((API_RATE_WINDOW_MS - (now - ipRec.windowStart)) / 1000)) };
    }

    apiGlobalRate.count += 1;
    ipRec.count += 1;

    // forceRefresh は IP あたり毎分2回かつ全体で最小20秒間隔に制限（超過時は通常キャッシュ利用へダウングレード）
    let allowForce = false;
    if (wantForceRefresh) {
      if (ipRec.forceCount < API_MAX_FORCE_PER_IP_PER_MIN && (now - lastGlobalForceRefreshMs) >= FORCE_REFRESH_MIN_GLOBAL_GAP_MS) {
        allowForce = true;
        ipRec.forceCount += 1;
        lastGlobalForceRefreshMs = now;
      }
    }

    return { allowed: true, allowForce };
  }

  // 静的ファイルキャッシュ（ETag＋非同期事前gzip生成）
  const staticCache = new Map();

  function buildAssetEntry(pathname) {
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
    const etag = `"${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
    const item = {
      mtimeMs: stat.mtimeMs,
      raw,
      gzipped: null,
      etag,
      contentType: entry.contentType,
      cacheControl: entry.cacheControl
    };
    staticCache.set(pathname, item);

    // イベントループを止めずに非同期で gzip を事前生成
    if (raw.length >= 1024) {
      zlib.gzip(raw, { level: 6 }, (err, compressed) => {
        if (!err && staticCache.get(pathname) === item) {
          item.gzipped = compressed;
        }
      });
    }
    return item;
  }

  // 起動直後に主要アセット（gtfs_data.js 等）の非同期事前読み込み＆gzip圧縮をスケジュール
  if (options.prewarmStatic !== false) {
    setImmediate(() => {
      for (const p of Object.keys(STATIC_FILES)) {
        try { buildAssetEntry(p); } catch {}
      }
    }).unref();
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

      // 1b. EXPECT_IAP=1 指定時は IAP が付与するユーザーメールヘッダの存在を検証（IAP未経由アクセス遮断）
      if (expectIap && !req.headers['x-goog-authenticated-user-email']) {
        sendJson(res, 403, { error: 'IAP認証が必要です。' });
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
          'Content-Security-Policy': LOGIN_CSP,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'same-origin',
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
        const clientIp = getClientIp(req, trustedProxyHops);
        if (accessAuth.isRateLimited(clientIp)) {
          res.writeHead(303, { Location: '/login?error=rate', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        let rawBody = '';
        try {
          rawBody = await readRequestBody(req);
        } catch (err) {
          const code = err && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 408;
          sendJson(res, code, { error: 'リクエストボディが不正です。' });
          return;
        }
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
          await accessAuth.recordFailureAndDelay(clientIp);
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

      // 4. クライアント設定 API
      if (pathname === '/api/config' && method === 'GET') {
        sendJson(res, 200, {
          realtimeEnabled: rtClient.isEnabled(),
          authEnabled: accessAuth.isEnabled(),
          contactUrl,
          providerCredit: '公共交通オープンデータセンター（ODPT）'
        });
        return;
      }

      // 5. GTFS-RT 画面表示用クエリ＆道路混雑遅延予測 API
      if (pathname === '/api/gtfs-rt/query' && method === 'POST') {
        if (!isSameOriginRequest(req)) {
          sendJson(res, 403, { error: 'クロスオリジンからのAPI呼び出しは許可されていません。' });
          return;
        }

        const clientIp = getClientIp(req, trustedProxyHops);

        if (!rtClient.isEnabled()) {
          sendJson(res, 200, {
            enabled: false,
            ok: false,
            isStale: true,
            degraded: { tripUpdate: true, vehicle: true, alert: true },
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
          const code = err && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : (err && err.message === 'BODY_TIMEOUT' ? 408 : 400);
          sendJson(res, code, { error: 'リクエスト形式が不正です。' });
          return;
        }

        const rate = checkApiRateLimit(clientIp, Boolean(bodyJson.forceRefresh));
        if (!rate.allowed) {
          sendJson(res, 429, { error: 'リクエストが多すぎます。しばらく待ってから再度お試しください。' }, {
            'Retry-After': String(rate.retryAfterSecs)
          });
          return;
        }

        const rawTripReqs = Array.isArray(bodyJson.tripRequests) ? bodyJson.tripRequests : [];
        const tripRequests = rawTripReqs
          .slice(0, MAX_TRIP_REQUESTS)
          .filter(r => r && typeof r.tripId === 'string' && r.tripId.length <= 120)
          .map(r => ({
            tripId: r.tripId,
            boardStopId: typeof r.boardStopId === 'string' ? r.boardStopId.slice(0, 64) : '',
            alightStopId: typeof r.alightStopId === 'string' ? r.alightStopId.slice(0, 64) : '',
            boardSeq: Number.isFinite(Number(r.boardSeq)) ? Number(r.boardSeq) : undefined,
            alightSeq: Number.isFinite(Number(r.alightSeq)) ? Number(r.alightSeq) : undefined
          }));

        const snapshot = await rtClient.getSnapshot(rate.allowForce);
        const analysis = predictor.analyzeSnapshot(snapshot, nowFn());

        // ダイヤ改正による静的データとの trip_id 突合率低下を検知・ログ出力
        if (analysis.ok && analysis.staticMatchRate != null && analysis.totalRtTripCount >= 5) {
          if (analysis.staticMatchRate < MATCH_RATE_WARN_THRESHOLD && (nowFn() - lastMatchRateWarnMs) > MATCH_RATE_WARN_COOLDOWN_MS) {
            lastMatchRateWarnMs = nowFn();
            console.warn(
              `[GTFS-RT] 静的データ突合率が低下しています: ${(analysis.staticMatchRate * 100).toFixed(1)}% ` +
              `(${analysis.staticMatchedCount}/${analysis.totalRtTripCount}) - gtfs_data.js の更新・再デプロイを確認してください。`
            );
          }
        }

        if (!snapshot.ok || snapshot.isStale || !analysis.ok) {
          sendJson(res, 200, {
            enabled: true,
            ok: false,
            isStale: true,
            fromNegativeCache: Boolean(snapshot.fromNegativeCache),
            fetchedAtMs: snapshot.fetchedAtMs,
            feedTimestampMs: snapshot.feedTimestampMs,
            degraded: snapshot.degraded || { tripUpdate: true, vehicle: true, alert: true },
            activeBusCount: 0,
            trips: {},
            alerts: [],
            hotspots: []
          });
          return;
        }

        const tripsResult = {};
        for (const tReq of tripRequests) {
          const pred = predictor.predictForTripRequest(tReq, analysis);
          const hasAnyInfo =
            pred.isCanceled ||
            pred.isSkipped ||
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
          degraded: snapshot.degraded || { tripUpdate: false, vehicle: false, alert: false },
          activeBusCount: analysis.activeVehicleCount,
          staticMatchRate: analysis.staticMatchRate,
          trips: tripsResult,
          alerts: (snapshot.alerts || []).slice(0, 10),
          hotspots: analysis.hotspots || []
        });
        return;
      }

      // 6. 静的アセット配信（ホワイトリスト＋ETag/304＋非同期gzip圧縮）
      if (method === 'GET' || method === 'HEAD') {
        const asset = buildAssetEntry(pathname);
        if (asset) {
          const baseHeaders = {
            'Content-Type': asset.contentType,
            'Cache-Control': asset.cacheControl,
            'ETag': asset.etag,
            'Vary': 'Accept-Encoding',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'same-origin',
            'X-Frame-Options': 'DENY'
          };
          if (pathname === '/' || pathname === '/index.html') {
            baseHeaders['Content-Security-Policy'] = APP_CSP;
          }

          if (req.headers['if-none-match'] === asset.etag) {
            res.writeHead(304, baseHeaders);
            res.end();
            return;
          }

          const useGzip = Boolean(asset.gzipped) && acceptsGzip(req.headers['accept-encoding']);
          const body = useGzip ? asset.gzipped : asset.raw;
          baseHeaders['Content-Length'] = String(body.length);
          if (useGzip) {
            baseHeaders['Content-Encoding'] = 'gzip';
          }

          res.writeHead(200, baseHeaders);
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

// 直接実行された場合のみサーバーを起動する
if (require.main === module) {
  loadDotEnvIfExists(path.join(__dirname, '.env'));

  const secCheck = validateStartupSecurityMode(process.env);
  if (!secCheck.ok) {
    console.error(`[起動中止] ${secCheck.reason}`);
    process.exit(1);
  }

  const port = parseInt(process.env.PORT || '8080', 10);
  const server = createAppServer();

  server.listen(port, '0.0.0.0', () => {
    console.log(`松江・出雲バスナビ サーバー起動: http://0.0.0.0:${port}`);
    console.log(`  セキュリティモード: ${secCheck.mode}`);
    console.log(`  GTFS-RT: ${process.env.ODPT_ACCESS_TOKEN ? '有効（ODPT連携）' : '無効（ODPT_ACCESS_TOKEN未設定）'}`);
    if (secCheck.mode === 'passcode' && !(process.env.APP_SESSION_SECRET || '').trim()) {
      console.warn('  [警告] APP_SESSION_SECRET が未設定です。本番運用では独立した秘密鍵の設定を推奨します。');
    }
  });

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
  loadDotEnvIfExists,
  getClientIp,
  isHttpsRequest,
  acceptsGzip,
  validateStartupSecurityMode
};
