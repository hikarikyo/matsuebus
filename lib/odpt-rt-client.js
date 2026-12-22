/**
 * ODPT（公共交通オープンデータセンター）GTFS-RT クライアント
 * 松江市交通局・一畑バスの3フィード（trip_update / vehicle / alert）を取得・デコードし、
 * ユーザートリガー＋短期メモリキャッシュ＋インフライト合流により最小コスト・最小負荷で提供する。
 */

'use strict';

const https = require('https');
const http = require('http');
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');

const DEFAULT_ENDPOINTS = {
  tripUpdate: 'https://api.odpt.org/api/v4/gtfs/realtime/odpt_MatsueCityTrafficOffice_AllLines_trip_update',
  vehicle: 'https://api.odpt.org/api/v4/gtfs/realtime/odpt_MatsueCityTrafficOffice_AllLines_vehicle',
  alert: 'https://api.odpt.org/api/v4/gtfs/realtime/odpt_MatsueCityTrafficOffice_AllLines_alert'
};

const USER_AGENT = 'MatsueBusNav-RT/2.0 (+https://github.com/hikarikyo/matsuebus)';
const MIN_CACHE_TTL_MS = 15000;
const DEFAULT_CACHE_TTL_MS = 30000;
const REQUEST_TIMEOUT_MS = 8000;
const STALE_THRESHOLD_MS = 10 * 60 * 1000; // 10分以上古いフィードは鮮度切れとみなす

const VEHICLE_STATUS_MAP = {
  0: 'INCOMING_AT',
  1: 'STOPPED_AT',
  2: 'IN_TRANSIT_TO'
};

const SCHEDULE_REL_MAP = {
  0: 'SCHEDULED',
  1: 'ADDED',
  2: 'UNSCHEDULED',
  3: 'CANCELED'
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
 * 指定URLからバイナリバッファを取得する（タイムアウト・リダイレクト対応）
 * @param {string} url 取得先URL
 * @param {number} redirectCount 現在のリダイレクト回数
 * @returns {Promise<Buffer>}
 */
function defaultFetchBuffer(url, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 3) {
      reject(new Error('リダイレクト回数が上限を超えました'));
      return;
    }
    const client = url.startsWith('http://') ? http : https;
    const req = client.get(url, { headers: { 'User-Agent': USER_AGENT } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        resolve(defaultFetchBuffer(nextUrl, redirectCount + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTPエラー: ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', err => reject(new Error(sanitizeSecret(err.message))));
    });
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error('ODPT API リクエストがタイムアウトしました'));
    });
    req.on('error', err => reject(new Error(sanitizeSecret(err.message))));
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
        ? (SCHEDULE_REL_MAP[stu.scheduleRelationship] || 'SCHEDULED')
        : 'SCHEDULED'
    }));

    tripUpdates.push({
      tripId: tu.trip.tripId,
      routeId: tu.trip.routeId || '',
      startDate: tu.trip.startDate || '',
      scheduleRelationship: typeof tu.trip.scheduleRelationship === 'number'
        ? (SCHEDULE_REL_MAP[tu.trip.scheduleRelationship] || 'SCHEDULED')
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

    // 有効期間が指定されている場合、現在時刻が期間外のアラートは除外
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

    const headerText = pickJapaneseText(al.headerText);
    const descriptionText = pickJapaneseText(al.descriptionText);
    const urlText = pickJapaneseText(al.url);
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
  const cacheTtlMs = Number.isFinite(rawTtl) ? Math.max(MIN_CACHE_TTL_MS, rawTtl) : DEFAULT_CACHE_TTL_MS;
  const fetchBuffer = options.fetchBuffer || defaultFetchBuffer;
  const decode = options.decodeFeedMessage || decodeFeedMessage;
  const nowFn = options.nowFn || (() => Date.now());

  let cachedSnapshot = null;
  let cachedAtMs = 0;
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
   * 3つの GTFS-RT フィードを取得し正規化スナップショットを返す（30秒キャッシュ・Single-flight）
   * @param {boolean} forceRefresh キャッシュを無視するか（連続強制連打防止のため最小15秒は守る）
   * @returns {Promise<object>}
   */
  async function getSnapshot(forceRefresh = false) {
    if (!accessToken) {
      return {
        enabled: false,
        ok: false,
        isStale: true,
        fetchedAtMs: nowFn(),
        feedTimestampMs: null,
        tripUpdates: [],
        vehicles: [],
        alerts: [],
        errors: ['ODPT_ACCESS_TOKEN が設定されていません']
      };
    }

    const nowMs = nowFn();
    const ageMs = nowMs - cachedAtMs;
    const effectiveTtl = forceRefresh ? MIN_CACHE_TTL_MS : cacheTtlMs;
    if (cachedSnapshot && ageMs < effectiveTtl) {
      return { ...cachedSnapshot, fromCache: true };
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

      const timestamps = [tuNorm.timestampMs, vehNorm.timestampMs, alertNorm.timestampMs].filter(Boolean);
      const feedTimestampMs = timestamps.length > 0 ? Math.max(...timestamps) : null;
      const anyOk = tuRes.ok || vehRes.ok || alertRes.ok;
      const isStale = !anyOk || (feedTimestampMs != null && (fetchedAtMs - feedTimestampMs) > STALE_THRESHOLD_MS);

      const snapshot = {
        enabled: true,
        ok: anyOk,
        isStale,
        fromCache: false,
        fetchedAtMs,
        feedTimestampMs: feedTimestampMs || fetchedAtMs,
        tripUpdates: tuNorm.tripUpdates,
        vehicles: vehNorm.vehicles,
        alerts: alertNorm.alerts,
        errors
      };

      if (anyOk) {
        cachedSnapshot = snapshot;
        cachedAtMs = fetchedAtMs;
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
  sanitizeSecret,
  normalizeTripUpdates,
  normalizeVehicles,
  normalizeAlerts,
  createOdptRtClient
};
