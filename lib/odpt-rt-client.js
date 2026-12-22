/**
 * ODPT（公共交通オープンデータセンター）GTFS-RT クライアント
 *
 * 堅牢性・規約準拠設計:
 * - フィードごと（TripUpdates / VehiclePositions / Alerts）に ok・timestampMs・isStale・error を個別管理し、
 *   部分障害（degraded）をフロントへ正確に通知する（timestamp 欠落や未来ずれを鮮度切れ扱い）
 * - 全失敗時はネガティブキャッシュ＋指数バックオフ（15s -> 30s -> 60s上限）で過剰リトライを抑止
 * - レスポンスサイズ上限（5MB）、https://api.odpt.org 系のみのリダイレクト制限、全体デッドライン（8秒）
 * - 短期メモリキャッシュ（15〜120秒、デフォルト30秒）＋同時リクエスト合流（Single-flight）
 * - GTFS-RT 仕様準拠（TripDescriptor と StopTimeUpdate の scheduleRelationship マップを分離）
 */

'use strict';

const https = require('https');
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');

const DEFAULT_ENDPOINTS = {
  tripUpdate: 'https://api.odpt.org/api/v4/gtfs/realtime/odpt_MatsueCityTrafficOffice_AllLines_trip_update',
  vehicle: 'https://api.odpt.org/api/v4/gtfs/realtime/odpt_MatsueCityTrafficOffice_AllLines_vehicle',
  alert: 'https://api.odpt.org/api/v4/gtfs/realtime/odpt_MatsueCityTrafficOffice_AllLines_alert'
};

const ALLOWED_ODPT_HOSTS = new Set([
  'api.odpt.org',
  'api-public.odpt.org',
  'api-challenge.odpt.org'
]);

const USER_AGENT = 'MatsueBusNav-RT/2.1 (+https://github.com/hikarikyo/matsuebus)';
const MIN_CACHE_TTL_MS = 15000;
const DEFAULT_CACHE_TTL_MS = 30000;
const MAX_CACHE_TTL_MS = 120000;
const REQUEST_DEADLINE_MS = 8000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5MB
const STALE_THRESHOLD_MS = 10 * 60 * 1000;  // 10分以上古いフィードは鮮度切れ
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;   // 5分以上未来のタイムスタンプは異常扱い
const BASE_BACKOFF_MS = 15000;
const MAX_BACKOFF_MS = 60000;
const MAX_ALERT_HEADER_LEN = 200;
const MAX_ALERT_DESC_LEN = 600;

const VEHICLE_STATUS_MAP = {
  0: 'INCOMING_AT',
  1: 'STOPPED_AT',
  2: 'IN_TRANSIT_TO'
};

// TripDescriptor.ScheduleRelationship（GTFS-RT仕様）
const TRIP_SCHEDULE_REL_MAP = {
  0: 'SCHEDULED',
  1: 'ADDED',
  2: 'UNSCHEDULED',
  3: 'CANCELED'
};

// StopTimeUpdate.ScheduleRelationship（GTFS-RT仕様：TripDescriptorと値が異なる！）
const STOP_TIME_SCHEDULE_REL_MAP = {
  0: 'SCHEDULED',
  1: 'SKIPPED',
  2: 'NO_DATA',
  3: 'UNSCHEDULED'
};

/**
 * Protobuf の Long / Number 値を通常の数値に変換する
 * @param {*} val 変換対象
 * @returns {number|null}
 */
function toNumber(val) {
  if (val == null) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'object' && typeof val.toNumber === 'function') {
    const n = val.toNumber();
    return Number.isFinite(n) ? n : null;
  }
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * エラーメッセージやURLからアクセストークンをマスクして漏洩を防止する
 * @param {string} text 対象文字列
 * @returns {string} マスク済み文字列
 */
function sanitizeSecret(text) {
  return String(text || '').replace(/(acl:consumerKey=)[^&\s]+/gi, '$1***');
}

/**
 * URL が安全な HTTPS の ODPT 許可ホスト配下か検証する
 * @param {string} rawUrl 検証対象URL
 * @returns {URL}
 */
function assertAllowedOdptUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('許可されていないプロトコルへの通信を拒否しました');
  }
  if (!ALLOWED_ODPT_HOSTS.has(parsed.hostname)) {
    throw new Error(`許可されていないホストへのリダイレクトを拒否しました (${parsed.hostname})`);
  }
  return parsed;
}

/**
 * 外部リンク用 URL のスキーム検証（https:// のみ許可）
 * @param {string} rawUrl 検証対象URL
 * @returns {string}
 */
function sanitizeHttpsUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(String(rawUrl).trim());
    return u.protocol === 'https:' ? u.toString() : '';
  } catch {
    return '';
  }
}

/**
 * 文字列を指定文字数で安全に切り詰める
 * @param {string} str 対象文字列
 * @param {number} maxLen 最大文字数
 * @returns {string}
 */
function truncateText(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

/**
 * 指定URLからバイナリバッファを取得する（全体デッドライン・サイズ上限・HTTPS許可ホスト制限付き）
 * @param {string} url 取得先URL
 * @param {number} redirectCount 現在のリダイレクト回数
 * @param {number} deadlineAtMs 全体デッドライン時刻（ミリ秒）
 * @returns {Promise<Buffer>}
 */
function defaultFetchBuffer(url, redirectCount = 0, deadlineAtMs = Date.now() + REQUEST_DEADLINE_MS) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 3) {
      reject(new Error('リダイレクト回数が上限を超えました'));
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = assertAllowedOdptUrl(url);
    } catch (err) {
      reject(err);
      return;
    }

    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      reject(new Error('ODPT API リクエストが全体デッドラインを超過しました'));
      return;
    }

    let settled = false;
    let req = null;
    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (req && !req.destroyed) req.destroy();
      reject(new Error(sanitizeSecret(err && err.message ? err.message : String(err))));
    };
    const finishOk = (buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(buf);
    };

    const deadlineTimer = setTimeout(() => {
      finishError(new Error('ODPT API リクエストがタイムアウトしました'));
    }, remainingMs);

    req = https.get(parsedUrl.toString(), { headers: { 'User-Agent': USER_AGENT } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        clearTimeout(deadlineTimer);
        settled = true;
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsedUrl).toString();
        } catch {
          reject(new Error('不正なリダイレクト先です'));
          return;
        }
        resolve(defaultFetchBuffer(nextUrl, redirectCount + 1, deadlineAtMs));
        return;
      }

      if (res.statusCode !== 200) {
        res.resume();
        finishError(new Error(`HTTPエラー: ${res.statusCode}`));
        return;
      }

      const contentLen = parseInt(res.headers['content-length'] || '', 10);
      if (Number.isFinite(contentLen) && contentLen > MAX_RESPONSE_BYTES) {
        res.resume();
        finishError(new Error('レスポンスサイズが上限を超えました'));
        return;
      }

      let totalBytes = 0;
      const chunks = [];
      res.on('data', chunk => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          res.destroy();
          finishError(new Error('レスポンスサイズが上限を超えました'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finishOk(Buffer.concat(chunks)));
      res.on('error', finishError);
    });

    req.on('error', finishError);
  });
}

/**
 * TranslatedString から日本語優先でテキストを抽出する
 * @param {object} translatedString Protobuf の TranslatedString
 * @returns {string}
 */
function pickJapaneseText(translatedString) {
  if (!translatedString || !Array.isArray(translatedString.translation)) return '';
  const list = translatedString.translation;
  if (list.length === 0) return '';
  const ja = list.find(t => t.language && /^ja/i.test(t.language) && t.text);
  if (ja) return ja.text.trim();
  const anyText = list.find(t => t.text);
  return anyText ? anyText.text.trim() : '';
}

/**
 * Protocol Buffers バイナリを GTFS-RT FeedMessage へデコードする
 * @param {Buffer|Uint8Array} buffer バイナリデータ
 * @returns {object} デコード済み FeedMessage
 */
function decodeFeedMessage(buffer) {
  return GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buffer);
}

/**
 * フィードのタイムスタンプが鮮度基準（過去10分以内・未来5分以内）を満たすか判定する
 * @param {number|null} timestampMs フィード生成時刻（ミリ秒）
 * @param {number} nowMs 現在時刻（ミリ秒）
 * @returns {boolean} true なら鮮度切れ・または不明
 */
function isFeedTimestampStale(timestampMs, nowMs) {
  if (!timestampMs || !Number.isFinite(timestampMs)) return true;
  if (nowMs - timestampMs > STALE_THRESHOLD_MS) return true;
  if (timestampMs - nowMs > MAX_FUTURE_SKEW_MS) return true;
  return false;
}

/**
 * TripUpdate フィードを正規化する
 * @param {object} feed FeedMessage
 * @returns {{ timestampMs: number|null, tripUpdates: Array<object> }}
 */
function normalizeTripUpdates(feed) {
  const headerTs = toNumber(feed?.header?.timestamp);
  const timestampMs = headerTs ? headerTs * 1000 : null;
  const tripUpdates = [];

  for (const entity of (feed?.entity || [])) {
    const tu = entity.tripUpdate;
    if (!tu || !tu.trip || !tu.trip.tripId) continue;

    const tripTs = toNumber(tu.timestamp);
    const stopTimeUpdates = (tu.stopTimeUpdate || []).map(stu => ({
      stopSequence: toNumber(stu.stopSequence),
      stopId: stu.stopId || '',
      arrivalDelay: toNumber(stu.arrival?.delay),
      arrivalTime: toNumber(stu.arrival?.time),
      departureDelay: toNumber(stu.departure?.delay),
      departureTime: toNumber(stu.departure?.time),
      scheduleRelationship: typeof stu.scheduleRelationship === 'number'
        ? (STOP_TIME_SCHEDULE_REL_MAP[stu.scheduleRelationship] || 'SCHEDULED')
        : 'SCHEDULED'
    }));

    tripUpdates.push({
      tripId: tu.trip.tripId,
      routeId: tu.trip.routeId || '',
      startDate: tu.trip.startDate || '',
      scheduleRelationship: typeof tu.trip.scheduleRelationship === 'number'
        ? (TRIP_SCHEDULE_REL_MAP[tu.trip.scheduleRelationship] || 'SCHEDULED')
        : 'SCHEDULED',
      delay: toNumber(tu.delay),
      timestampMs: tripTs ? tripTs * 1000 : timestampMs,
      stopTimeUpdates
    });
  }

  return { timestampMs, tripUpdates };
}

/**
 * VehiclePosition フィードを正規化する
 * @param {object} feed FeedMessage
 * @returns {{ timestampMs: number|null, vehicles: Array<object> }}
 */
function normalizeVehicles(feed) {
  const headerTs = toNumber(feed?.header?.timestamp);
  const timestampMs = headerTs ? headerTs * 1000 : null;
  const vehicles = [];

  for (const entity of (feed?.entity || [])) {
    const v = entity.vehicle;
    if (!v || !v.trip || !v.trip.tripId) continue;

    const vTs = toNumber(v.timestamp);
    const lat = toNumber(v.position?.latitude);
    const lon = toNumber(v.position?.longitude);

    vehicles.push({
      tripId: v.trip.tripId,
      routeId: v.trip.routeId || '',
      startDate: v.trip.startDate || '',
      vehicleId: v.vehicle?.id || v.vehicle?.label || '',
      currentStopSequence: toNumber(v.currentStopSequence),
      stopId: v.stopId || '',
      currentStatus: typeof v.currentStatus === 'number'
        ? (VEHICLE_STATUS_MAP[v.currentStatus] || 'IN_TRANSIT_TO')
        : 'IN_TRANSIT_TO',
      lat,
      lon,
      timestampMs: vTs ? vTs * 1000 : timestampMs
    });
  }

  return { timestampMs, vehicles };
}

/**
 * ServiceAlert フィードを正規化する
 * @param {object} feed FeedMessage
 * @param {number} nowMs 現在時刻（ミリ秒）
 * @returns {{ timestampMs: number|null, alerts: Array<object> }}
 */
function normalizeAlerts(feed, nowMs) {
  const headerTs = toNumber(feed?.header?.timestamp);
  const timestampMs = headerTs ? headerTs * 1000 : null;
  const nowSecs = Math.floor(nowMs / 1000);
  const alerts = [];

  for (const entity of (feed?.entity || [])) {
    const al = entity.alert;
    if (!al) continue;

    const periods = al.activePeriod || [];
    if (periods.length > 0) {
      const isActive = periods.some(p => {
        const start = toNumber(p.start);
        const end = toNumber(p.end);
        if (start && nowSecs < start) return false;
        if (end && nowSecs > end) return false;
        return true;
      });
      if (!isActive) continue;
    }

    const headerText = truncateText(pickJapaneseText(al.headerText), MAX_ALERT_HEADER_LEN);
    const descriptionText = truncateText(pickJapaneseText(al.descriptionText), MAX_ALERT_DESC_LEN);
    const urlText = sanitizeHttpsUrl(pickJapaneseText(al.url));
    if (!headerText && !descriptionText) continue;

    const informedRouteIds = [];
    const informedStopIds = [];
    for (const ie of (al.informedEntity || [])) {
      if (ie.routeId) informedRouteIds.push(ie.routeId);
      if (ie.stopId) informedStopIds.push(ie.stopId);
    }

    alerts.push({
      id: entity.id || '',
      headerText,
      descriptionText,
      url: urlText,
      routeIds: [...new Set(informedRouteIds)],
      stopIds: [...new Set(informedStopIds)]
    });
  }

  return { timestampMs, alerts };
}

/**
 * ODPT GTFS-RT クライアントインスタンスを生成する
 * @param {object} options 設定オプション
 * @returns {object} クライアントオブジェクト
 */
function createOdptRtClient(options = {}) {
  const accessToken = (options.accessToken || '').trim();
  const endpoints = { ...DEFAULT_ENDPOINTS, ...(options.endpoints || {}) };
  const rawTtl = Number(options.cacheTtlMs);
  const cacheTtlMs = Number.isFinite(rawTtl)
    ? Math.max(MIN_CACHE_TTL_MS, Math.min(MAX_CACHE_TTL_MS, rawTtl))
    : DEFAULT_CACHE_TTL_MS;
  const fetchBuffer = options.fetchBuffer || defaultFetchBuffer;
  const decode = options.decodeFeedMessage || decodeFeedMessage;
  const nowFn = options.nowFn || (() => Date.now());

  let cachedSnapshot = null;
  let cachedAtMs = 0;
  let consecutiveFailures = 0;
  let backoffUntilMs = 0;
  let lastFailureSnapshot = null;
  let inFlightPromise = null;

  /**
   * URL にアクセストークンを安全に付与する
   * @param {string} baseUrl ベースURL
   * @returns {string}
   */
  function buildAuthedUrl(baseUrl) {
    const sep = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${sep}acl:consumerKey=${encodeURIComponent(accessToken)}`;
  }

  /**
   * 単一フィードを取得・デコードする
   * @param {string} baseUrl ベースURL
   * @returns {Promise<{ ok: boolean, feed?: object, error?: string }>}
   */
  async function fetchOneFeed(baseUrl) {
    try {
      const buf = await fetchBuffer(buildAuthedUrl(baseUrl));
      const feed = decode(buf);
      return { ok: true, feed };
    } catch (err) {
      return { ok: false, error: sanitizeSecret(err && err.message ? err.message : String(err)) };
    }
  }

  /**
   * 3つの GTFS-RT フィードを取得し正規化スナップショットを返す
   * @param {boolean} forceRefresh キャッシュを短縮再取得するか（最小15秒およびバックオフは強制）
   * @returns {Promise<object>}
   */
  async function getSnapshot(forceRefresh = false) {
    const nowMs = nowFn();

    if (!accessToken) {
      return {
        enabled: false,
        ok: false,
        isStale: true,
        fetchedAtMs: nowMs,
        feedTimestampMs: null,
        feeds: {
          tripUpdate: { ok: false, timestampMs: null, isStale: true, error: '未設定' },
          vehicle: { ok: false, timestampMs: null, isStale: true, error: '未設定' },
          alert: { ok: false, timestampMs: null, isStale: true, error: '未設定' }
        },
        degraded: { tripUpdate: true, vehicle: true, alert: true },
        tripUpdates: [],
        vehicles: [],
        alerts: [],
        errors: ['ODPT_ACCESS_TOKEN が設定されていません']
      };
    }

    // ネガティブキャッシュ（指数バックオフ中は ODPT へ再アクセスしない）
    if (nowMs < backoffUntilMs && lastFailureSnapshot) {
      return {
        ...lastFailureSnapshot,
        fromCache: true,
        fromNegativeCache: true,
        retryAfterMs: backoffUntilMs - nowMs
      };
    }

    const ageMs = nowMs - cachedAtMs;
    const effectiveTtl = forceRefresh ? MIN_CACHE_TTL_MS : cacheTtlMs;
    if (cachedSnapshot && ageMs < effectiveTtl) {
      // キャッシュ時点から時間が経過して鮮度切れになっていないか再評価
      const tuStale = !cachedSnapshot.feeds.tripUpdate.ok || isFeedTimestampStale(cachedSnapshot.feeds.tripUpdate.timestampMs, nowMs);
      const vehStale = !cachedSnapshot.feeds.vehicle.ok || isFeedTimestampStale(cachedSnapshot.feeds.vehicle.timestampMs, nowMs);
      const allMainStale = tuStale && vehStale;
      return {
        ...cachedSnapshot,
        isStale: cachedSnapshot.isStale || allMainStale,
        degraded: {
          tripUpdate: tuStale,
          vehicle: vehStale,
          alert: !cachedSnapshot.feeds.alert.ok
        },
        fromCache: true
      };
    }

    if (inFlightPromise) {
      return inFlightPromise;
    }

    inFlightPromise = (async () => {
      const [tuRes, vehRes, alertRes] = await Promise.all([
        fetchOneFeed(endpoints.tripUpdate),
        fetchOneFeed(endpoints.vehicle),
        fetchOneFeed(endpoints.alert)
      ]);

      const fetchedAtMs = nowFn();
      const errors = [];
      if (!tuRes.ok) errors.push(`trip_update: ${tuRes.error}`);
      if (!vehRes.ok) errors.push(`vehicle: ${vehRes.error}`);
      if (!alertRes.ok) errors.push(`alert: ${alertRes.error}`);

      const tuNorm = tuRes.ok ? normalizeTripUpdates(tuRes.feed) : { timestampMs: null, tripUpdates: [] };
      const vehNorm = vehRes.ok ? normalizeVehicles(vehRes.feed) : { timestampMs: null, vehicles: [] };
      const alertNorm = alertRes.ok ? normalizeAlerts(alertRes.feed, fetchedAtMs) : { timestampMs: null, alerts: [] };

      const tuStale = !tuRes.ok || isFeedTimestampStale(tuNorm.timestampMs, fetchedAtMs);
      const vehStale = !vehRes.ok || isFeedTimestampStale(vehNorm.timestampMs, fetchedAtMs);
      const alertStale = !alertRes.ok || (alertNorm.timestampMs != null && isFeedTimestampStale(alertNorm.timestampMs, fetchedAtMs));

      const feeds = {
        tripUpdate: { ok: tuRes.ok, timestampMs: tuNorm.timestampMs, isStale: tuStale, error: tuRes.error || null },
        vehicle: { ok: vehRes.ok, timestampMs: vehNorm.timestampMs, isStale: vehStale, error: vehRes.error || null },
        alert: { ok: alertRes.ok, timestampMs: alertNorm.timestampMs, isStale: alertStale, error: alertRes.error || null }
      };

      const degraded = {
        tripUpdate: tuStale,
        vehicle: vehStale,
        alert: !alertRes.ok
      };

      // 主要フィード（TripUpdates または VehiclePositions）のどちらかが正常＆鮮度内なら稼働とみなす
      // ※Alerts だけ成功しても主要フィードが両方落ちていれば ok: false として定刻フォールバックさせる
      const mainAnyOk = tuRes.ok || vehRes.ok;
      const validMainTimestamps = [
        !tuStale ? tuNorm.timestampMs : null,
        !vehStale ? vehNorm.timestampMs : null
      ].filter(Boolean);

      // 複数主要フィードが生きている場合は古い側を基準にして鮮度を過大評価しない
      const feedTimestampMs = validMainTimestamps.length > 0 ? Math.min(...validMainTimestamps) : null;
      const isStale = !mainAnyOk || (tuStale && vehStale);

      const snapshot = {
        enabled: true,
        ok: mainAnyOk && !isStale,
        isStale,
        fromCache: false,
        fromNegativeCache: false,
        fetchedAtMs,
        feedTimestampMs,
        feeds,
        degraded,
        tripUpdates: tuStale ? [] : tuNorm.tripUpdates,
        vehicles: vehStale ? [] : vehNorm.vehicles,
        alerts: alertRes.ok ? alertNorm.alerts : [],
        errors
      };

      if (snapshot.ok) {
        consecutiveFailures = 0;
        backoffUntilMs = 0;
        lastFailureSnapshot = null;
        cachedSnapshot = snapshot;
        cachedAtMs = fetchedAtMs;
      } else {
        // 全主要フィード失敗または全鮮度切れ時は指数バックオフ付きネガティブキャッシュ
        consecutiveFailures += 1;
        const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, consecutiveFailures - 1));
        backoffUntilMs = fetchedAtMs + backoffMs;
        lastFailureSnapshot = {
          ...snapshot,
          feedTimestampMs: snapshot.feedTimestampMs || cachedSnapshot?.feedTimestampMs || null
        };
      }

      return snapshot;
    })().finally(() => {
      inFlightPromise = null;
    });

    return inFlightPromise;
  }

  return {
    isEnabled: () => Boolean(accessToken),
    getSnapshot
  };
}

module.exports = {
  DEFAULT_ENDPOINTS,
  ALLOWED_ODPT_HOSTS,
  STOP_TIME_SCHEDULE_REL_MAP,
  TRIP_SCHEDULE_REL_MAP,
  sanitizeSecret,
  sanitizeHttpsUrl,
  assertAllowedOdptUrl,
  isFeedTimestampStale,
  normalizeTripUpdates,
  normalizeVehicles,
  normalizeAlerts,
  createOdptRtClient
};
