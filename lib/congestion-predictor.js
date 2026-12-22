/**
 * プローブバス方式による道路区間混雑度推定＆次便遅延予測エンジン
 *
 * 設計ポイント:
 * 1. 連続スナップショット間の前進差分（実測Δ）を主軸とし、stopTimeUpdate からのΔ抽出も
 *    「現在位置以前の通過済み区間」のみに限定する（未来の公式予測差分を混雑として誤学習しない）。
 * 2. 同一便が15分間に複数回観測されても中央値を支配しないよう、便ごとに最新1サンプルへ集約して中央値を算出。
 * 3. GTFS-RT 仕様準拠：startDate 基準の運行日計算（深夜24時超え対応）、StopTimeUpdate の SKIPPED 検出、
 *    エンティティ単位の鮮度チェック（5分超過除外）、currentStopSequence の意味（IN_TRANSIT_TO は次停留所）補正。
 * 4. 同一スナップショットに対する解析結果をメモ化し、キャッシュヒット時の再解析 CPU コストを削減。
 */

'use strict';

const { getStopBaseId } = require('./gtfs-static');

const RING_TTL_MS = 15 * 60 * 1000;          // セッション内プローブ観測の保持期間（15分）
const ENTITY_STALE_MS = 5 * 60 * 1000;       // 個別エンティティの鮮度上限（5分）
const ENTITY_FUTURE_SKEW_MS = 5 * 60 * 1000; // 個別エンティティの未来ずれ許容（5分）
const MAX_SAMPLES_PER_SEGMENT = 40;          // 1区間あたりの最大保持サンプル数
const MIN_PREDICTED_ADDED_SECS = 60;         // 予測バッジを出す最小追加遅延（+1分以上）
const MAX_PREDICTED_ADDED_SECS = 15 * 60;    // 過大予測防止の上限（+15分）
const EXTREME_DELAY_CLAMP_SECS = 90 * 60;    // 極端遅延のクランプ上限（+90分）
const MAX_RAW_DELAY_SECS = 4 * 3600;         // 完全に壊れた値（4時間超）は除外
const MIN_VALID_DELAY_SECS = -15 * 60;       // 早着許容下限（-15分）
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

const VEHICLE_STATUS_LABEL_JA = {
  INCOMING_AT: 'へまもなく到着',
  STOPPED_AT: '停車中',
  IN_TRANSIT_TO: 'へ走行中'
};

/**
 * 数値配列の中央値（Median）を計算する
 * @param {number[]} values 数値配列
 * @returns {number|null}
 */
function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 値を [min, max] の範囲に収める
 * @param {number} value 対象値
 * @param {number} min 下限
 * @param {number} max 上限
 * @returns {number}
 */
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * YYYYMMDD（運行日）から JST 0:00 の Unix 秒を計算する（指定なし・不正時は fallbackNowMs の JST 0:00）
 * @param {string} startDate YYYYMMDD
 * @param {number} fallbackNowMs フォールバック現在時刻（ミリ秒）
 * @returns {number}
 */
function getServiceDayStartEpochSecs(startDate, fallbackNowMs) {
  if (startDate && /^\d{8}$/.test(startDate)) {
    const y = parseInt(startDate.slice(0, 4), 10);
    const m = parseInt(startDate.slice(4, 6), 10) - 1;
    const d = parseInt(startDate.slice(6, 8), 10);
    const utcMidnightMs = Date.UTC(y, m, d, 0, 0, 0);
    return Math.floor((utcMidnightMs - JST_OFFSET_MS) / 1000);
  }
  const jstMs = fallbackNowMs + JST_OFFSET_MS;
  const dayStartJstMs = Math.floor(jstMs / 86400000) * 86400000;
  return Math.floor((dayStartJstMs - JST_OFFSET_MS) / 1000);
}

/**
 * 便ごとに最新1サンプルへ集約する（同一便の連続観測による中央値支配を防止）
 * @param {Array<{ tripId: string, observedAtMs?: number }>} samples サンプル配列
 * @returns {Array<object>}
 */
function deduplicateLatestByTrip(samples) {
  const byTrip = new Map();
  for (const s of samples) {
    const prev = byTrip.get(s.tripId);
    if (!prev || (s.observedAtMs || 0) >= (prev.observedAtMs || 0)) {
      byTrip.set(s.tripId, s);
    }
  }
  return Array.from(byTrip.values());
}

/**
 * プローブバス遅延予測エンジンを生成する
 * @param {object} staticIndex lib/gtfs-static.js の静的インデックス
 * @returns {object} エンジンインスタンス
 */
function createCongestionPredictor(staticIndex) {
  // 有向道路区間 (baseA>baseB) ごとの遅延増分サンプル（セッション内リングバッファ・メモリのみ）
  const segmentDeltaSamples = new Map();
  // 前回スナップショット時の各便の状態（連続スナップショット間の前進実測差分を抽出するため）
  const prevTripProgress = new Map();
  // 最後に処理したスナップショットの時刻（未来ずれガード済み）
  let lastIngestedFeedTs = 0;
  // 直近の解析結果メモ化キャッシュ（同一スナップショットの重複再解析を回避）
  let memoizedSnapshotRef = null;
  let memoizedAnalysis = null;

  /**
   * 遅延秒数を検証し、極端遅延（+90分超〜4時間以内）はクランプして返す
   * @param {number|null} secs 遅延秒数
   * @returns {{ delaySecs: number, isExtreme: boolean } | null}
   */
  function normalizeDelay(secs) {
    if (typeof secs !== 'number' || !Number.isFinite(secs)) return null;
    if (secs < MIN_VALID_DELAY_SECS || secs > MAX_RAW_DELAY_SECS) return null;
    if (secs > EXTREME_DELAY_CLAMP_SECS) {
      return { delaySecs: EXTREME_DELAY_CLAMP_SECS, isExtreme: true };
    }
    return { delaySecs: Math.round(secs), isExtreme: false };
  }

  /**
   * 個別エンティティのタイムスタンプが鮮度基準内か判定する
   * @param {number|null} entityTsMs エンティティ時刻（ミリ秒）
   * @param {number} nowMs 現在時刻（ミリ秒）
   * @returns {boolean}
   */
  function isEntityFresh(entityTsMs, nowMs) {
    if (!entityTsMs || !Number.isFinite(entityTsMs)) return true; // フィードヘッダ鮮度で担保済み
    if (nowMs - entityTsMs > ENTITY_STALE_MS) return false;
    if (entityTsMs - nowMs > ENTITY_FUTURE_SKEW_MS) return false;
    return true;
  }

  /**
   * 有向区間サンプルを追加する
   * @param {string} segKey "baseA>baseB"
   * @param {object} sample { deltaSecs, tripId, routeId, observedAtMs, source }
   */
  function pushDeltaSample(segKey, sample) {
    let list = segmentDeltaSamples.get(segKey);
    if (!list) {
      list = [];
      segmentDeltaSamples.set(segKey, list);
    }
    // 同じ便の既存サンプルは、実測（observed）優先または最新時刻で更新
    const existingIdx = list.findIndex(s => s.tripId === sample.tripId);
    if (existingIdx !== -1) {
      const prev = list[existingIdx];
      if (sample.source === 'observed' || prev.source !== 'observed' || sample.observedAtMs >= prev.observedAtMs) {
        list[existingIdx] = sample;
      }
    } else {
      list.push(sample);
    }
    if (list.length > MAX_SAMPLES_PER_SEGMENT) {
      list.splice(0, list.length - MAX_SAMPLES_PER_SEGMENT);
    }
  }

  /**
   * 15分より古い観測サンプルと進行状態をパージする
   * @param {number} nowMs 現在時刻（ミリ秒）
   */
  function purgeExpiredSamples(nowMs) {
    const cutoff = nowMs - RING_TTL_MS;
    for (const [segKey, list] of segmentDeltaSamples.entries()) {
      const fresh = list.filter(s => s.observedAtMs >= cutoff);
      if (fresh.length === 0) {
        segmentDeltaSamples.delete(segKey);
      } else {
        segmentDeltaSamples.set(segKey, fresh);
      }
    }
    for (const [tripId, prev] of prevTripProgress.entries()) {
      if (prev.observedAtMs < cutoff) {
        prevTripProgress.delete(tripId);
      }
    }
  }

  /**
   * stop_time_update 1件から startDate 基準で遅延秒数を求める
   * @param {object} stu 正規化済み stopTimeUpdate
   * @param {object|null} schedStop 静的 stop_time エントリ
   * @param {number} serviceDayStartEpochSecs 運行日 JST 0:00 の Unix 秒
   * @returns {{ delaySecs: number, isExtreme: boolean } | null}
   */
  function resolveStopUpdateDelay(stu, schedStop, serviceDayStartEpochSecs) {
    const depNorm = normalizeDelay(stu.departureDelay);
    if (depNorm) return depNorm;
    const arrNorm = normalizeDelay(stu.arrivalDelay);
    if (arrNorm) return arrNorm;
    if (schedStop) {
      if (stu.departureTime != null) {
        const diff = stu.departureTime - (serviceDayStartEpochSecs + schedStop.departureSecs);
        const norm = normalizeDelay(diff);
        if (norm) return norm;
      }
      if (stu.arrivalTime != null) {
        const diff = stu.arrivalTime - (serviceDayStartEpochSecs + schedStop.arrivalSecs);
        const norm = normalizeDelay(diff);
        if (norm) return norm;
      }
    }
    return null;
  }

  /**
   * 車両の現在ステータスと currentStopIdx から「確実に通過済みの最終インデックス」を求める
   * （GTFS-RT仕様では IN_TRANSIT_TO / INCOMING_AT の currentStopSequence は次に停車する停留所を指す）
   */
  function getPassedStopIdx(currentStopIdx, vehicleStatus) {
    if (currentStopIdx == null) return null;
    if (vehicleStatus === 'STOPPED_AT') return currentStopIdx;
    return Math.max(0, currentStopIdx - 1);
  }

  /**
   * GTFS-RT スナップショットを解析し、各運行中便の状態・道路区間混雑度・ホットスポットを算出する
   * @param {object} rtSnapshot odpt-rt-client の getSnapshot() 戻り値
   * @param {number} nowMs 現在時刻（ミリ秒）
   * @returns {object} 解析結果コンテキスト
   */
  function analyzeSnapshot(rtSnapshot, nowMs = Date.now()) {
    // 同一スナップショット（キャッシュヒット）かつ時刻差が小さい場合はメモ化結果を返却
    if (
      rtSnapshot &&
      memoizedSnapshotRef &&
      rtSnapshot.feedTimestampMs != null &&
      memoizedSnapshotRef.feedTimestampMs === rtSnapshot.feedTimestampMs &&
      memoizedSnapshotRef.fetchedAtMs === rtSnapshot.fetchedAtMs &&
      memoizedAnalysis &&
      Math.abs(nowMs - memoizedAnalysis.analyzedAtMs) < 30000
    ) {
      return memoizedAnalysis;
    }

    purgeExpiredSamples(nowMs);

    const activeTrips = new Map();
    const areaSegmentSamples = new Map(); // 空間プローブ: segKey -> [{ delaySecs, tripId, routeId }]

    if (!rtSnapshot || !rtSnapshot.ok || rtSnapshot.isStale) {
      return {
        ok: false,
        isStale: true,
        analyzedAtMs: nowMs,
        activeVehicleCount: 0,
        staticMatchRate: null,
        staticMatchedCount: 0,
        totalRtTripCount: 0,
        activeTrips,
        segmentStats: new Map(),
        hotspots: []
      };
    }

    // 未来方向への時計ずれで lastIngestedFeedTs がロックされないようクランプ
    const rawFeedTs = rtSnapshot.feedTimestampMs || nowMs;
    const feedTs = Math.min(rawFeedTs, nowMs + 60000);
    const isNewSnapshot = feedTs > lastIngestedFeedTs;

    // 1. VehiclePositions を鮮度フィルタしつつ便単位で整理
    const vehicleByTripId = new Map();
    for (const v of (rtSnapshot.vehicles || [])) {
      if (!v.tripId) continue;
      if (!isEntityFresh(v.timestampMs, nowMs)) continue;
      vehicleByTripId.set(v.tripId, v);
    }

    let totalRtTripCount = 0;
    let staticMatchedCount = 0;

    // 2. TripUpdates を解析（鮮度フィルタ・startDate基準・SKIPPED検出・通過済み区間のみのΔ抽出）
    const seenTripIds = new Set();
    for (const tu of (rtSnapshot.tripUpdates || [])) {
      if (!isEntityFresh(tu.timestampMs, nowMs)) continue;

      const tripId = tu.tripId;
      seenTripIds.add(tripId);
      totalRtTripCount += 1;

      const tripStops = staticIndex.tripStopsById.get(tripId) || [];
      if (tripStops.length > 0) staticMatchedCount += 1;

      const tripMeta = staticIndex.tripMetaById.get(tripId);
      const routeId = tu.routeId || tripMeta?.routeId || '';
      const serviceDayStartEpochSecs = getServiceDayStartEpochSecs(tu.startDate, nowMs);
      const nowSecsFromServiceDay = Math.floor(nowMs / 1000) - serviceDayStartEpochSecs;

      const stopIdxBySeq = new Map();
      const stopIdxById = new Map();
      tripStops.forEach((st, idx) => {
        stopIdxBySeq.set(st.stopSequence, idx);
        if (!stopIdxById.has(st.stopId)) stopIdxById.set(st.stopId, idx);
      });

      const stopDelayBySeq = new Map();
      const skippedStopSeqs = new Set();
      const skippedStopIds = new Set();
      const resolvedPoints = [];
      let isExtremeDelay = false;

      for (const stu of (tu.stopTimeUpdates || [])) {
        let idx = stu.stopSequence != null ? stopIdxBySeq.get(stu.stopSequence) : undefined;
        if (idx == null && stu.stopId) idx = stopIdxById.get(stu.stopId);
        const schedStop = idx != null ? tripStops[idx] : null;

        if (stu.scheduleRelationship === 'SKIPPED') {
          if (schedStop) {
            skippedStopSeqs.add(schedStop.stopSequence);
            skippedStopIds.add(schedStop.stopId);
          } else {
            if (stu.stopSequence != null) skippedStopSeqs.add(stu.stopSequence);
            if (stu.stopId) skippedStopIds.add(stu.stopId);
          }
          continue;
        }

        const resolved = resolveStopUpdateDelay(stu, schedStop, serviceDayStartEpochSecs);
        if (resolved && schedStop) {
          if (resolved.isExtreme) isExtremeDelay = true;
          stopDelayBySeq.set(schedStop.stopSequence, resolved.delaySecs);
          resolvedPoints.push({ idx, seq: schedStop.stopSequence, delaySecs: resolved.delaySecs });
        }
      }

      resolvedPoints.sort((a, b) => a.idx - b.idx);

      // 便の現在位置インデックスを特定（VehiclePosition 優先、無ければ運行日基準の現在時刻付近）
      const veh = vehicleByTripId.get(tripId) || null;
      let currentStopIdx = null;
      if (veh) {
        if (veh.currentStopSequence != null && stopIdxBySeq.has(veh.currentStopSequence)) {
          currentStopIdx = stopIdxBySeq.get(veh.currentStopSequence);
        } else if (veh.stopId && stopIdxById.has(veh.stopId)) {
          currentStopIdx = stopIdxById.get(veh.stopId);
        } else if (veh.lat != null && veh.lon != null && tripStops.length > 0) {
          const nearest = staticIndex.findNearestStopBase(veh.lat, veh.lon, 300);
          if (nearest) {
            const matchIdx = tripStops.findIndex(st => st.stopBase === nearest.baseId);
            if (matchIdx !== -1) currentStopIdx = matchIdx;
          }
        }
      }

      // 代表の現在遅延秒数を決定
      let officialDelaySecs = null;
      if (currentStopIdx != null && resolvedPoints.length > 0) {
        const upcomingPoint = resolvedPoints.find(p => p.idx >= currentStopIdx) || resolvedPoints[resolvedPoints.length - 1];
        officialDelaySecs = upcomingPoint.delaySecs;
      } else if (resolvedPoints.length > 0) {
        const nearNow = resolvedPoints.find(p => tripStops[p.idx].departureSecs + p.delaySecs >= nowSecsFromServiceDay - 120)
          || resolvedPoints[resolvedPoints.length - 1];
        officialDelaySecs = nearNow.delaySecs;
        currentStopIdx = nearNow.idx;
      } else {
        const tuDelayNorm = normalizeDelay(tu.delay);
        if (tuDelayNorm) {
          officialDelaySecs = tuDelayNorm.delaySecs;
          if (tuDelayNorm.isExtreme) isExtremeDelay = true;
        }
      }

      const passedStopIdx = getPassedStopIdx(currentStopIdx, veh ? veh.currentStatus : 'STOPPED_AT');

      // 同一便内の連続更新点からのΔ抽出は「通過済み区間（p2.idx <= passedStopIdx）」のみに限定（H-5対策）
      if (isNewSnapshot && passedStopIdx != null && resolvedPoints.length >= 2) {
        for (let i = 0; i < resolvedPoints.length - 1; i++) {
          const p1 = resolvedPoints[i];
          const p2 = resolvedPoints[i + 1];
          if (p2.idx > passedStopIdx) break; // 未通過の未来公式予測差分は除外
          const hops = p2.idx - p1.idx;
          if (hops <= 0 || hops > 4) continue;
          const totalDelta = p2.delaySecs - p1.delaySecs;
          const deltaPerSeg = clamp(totalDelta / hops, -60, 480);
          if (Math.abs(deltaPerSeg) < 5) continue;

          for (let k = p1.idx; k < p2.idx; k++) {
            const baseA = tripStops[k].stopBase;
            const baseB = tripStops[k + 1].stopBase;
            if (!baseA || !baseB || baseA === baseB) continue;
            pushDeltaSample(`${baseA}>${baseB}`, {
              deltaSecs: deltaPerSeg,
              tripId,
              routeId,
              observedAtMs: feedTs,
              source: 'stop_update'
            });
          }
        }
      }

      activeTrips.set(tripId, {
        tripId,
        routeId,
        isCanceled: tu.scheduleRelationship === 'CANCELED',
        isExtremeDelay,
        officialDelaySecs,
        stopDelayBySeq,
        skippedStopSeqs,
        skippedStopIds,
        currentStopIdx,
        passedStopIdx,
        vehicle: veh ? buildVehicleSummary(veh, currentStopIdx, tripStops) : null,
        updatedAtMs: tu.timestampMs || feedTs
      });
    }

    // 3. TripUpdate が無く VehiclePosition のみ存在する便も補完する
    for (const [tripId, veh] of vehicleByTripId.entries()) {
      if (seenTripIds.has(tripId)) continue;
      totalRtTripCount += 1;

      const tripStops = staticIndex.tripStopsById.get(tripId) || [];
      if (tripStops.length > 0) staticMatchedCount += 1;

      const tripMeta = staticIndex.tripMetaById.get(tripId);
      const routeId = veh.routeId || tripMeta?.routeId || '';
      const serviceDayStartEpochSecs = getServiceDayStartEpochSecs(veh.startDate, nowMs);

      let currentStopIdx = null;
      if (veh.currentStopSequence != null) {
        const idx = tripStops.findIndex(st => st.stopSequence === veh.currentStopSequence);
        if (idx !== -1) currentStopIdx = idx;
      }
      if (currentStopIdx == null && veh.stopId) {
        const idx = tripStops.findIndex(st => st.stopId === veh.stopId);
        if (idx !== -1) currentStopIdx = idx;
      }
      if (currentStopIdx == null && veh.lat != null && veh.lon != null && tripStops.length > 0) {
        const nearest = staticIndex.findNearestStopBase(veh.lat, veh.lon, 300);
        if (nearest) {
          const idx = tripStops.findIndex(st => st.stopBase === nearest.baseId);
          if (idx !== -1) currentStopIdx = idx;
        }
      }

      const passedStopIdx = getPassedStopIdx(currentStopIdx, veh.currentStatus);

      let estimatedDelaySecs = null;
      let isExtremeDelay = false;
      if (currentStopIdx != null && tripStops[currentStopIdx]) {
        const vehEpochSecs = Math.floor((veh.timestampMs || feedTs) / 1000);
        const schedEpochSecs = serviceDayStartEpochSecs + tripStops[currentStopIdx].departureSecs;
        const norm = normalizeDelay(vehEpochSecs - schedEpochSecs);
        if (norm) {
          estimatedDelaySecs = norm.delaySecs;
          isExtremeDelay = norm.isExtreme;
        }
      }

      activeTrips.set(tripId, {
        tripId,
        routeId,
        isCanceled: false,
        isExtremeDelay,
        officialDelaySecs: null,
        estimatedVehicleDelaySecs: estimatedDelaySecs,
        stopDelayBySeq: new Map(),
        skippedStopSeqs: new Set(),
        skippedStopIds: new Set(),
        currentStopIdx,
        passedStopIdx,
        vehicle: buildVehicleSummary(veh, currentStopIdx, tripStops),
        updatedAtMs: veh.timestampMs || feedTs
      });
    }

    // 4. セッション内前回スナップショットとの前進実測差分（observed Δ）＋ 通過済み空間プローブの蓄積
    for (const [tripId, state] of activeTrips.entries()) {
      if (state.isCanceled) continue;
      const tripStops = staticIndex.tripStopsById.get(tripId) || [];
      const delaySecs = state.officialDelaySecs ?? state.estimatedVehicleDelaySecs;
      const refIdx = state.passedStopIdx;
      if (delaySecs == null || refIdx == null || tripStops.length < 2) continue;

      // 4a. 前回スナップショットから通過済みインデックスが前進していれば、実測増分（observed）を記録
      const prev = prevTripProgress.get(tripId);
      if (isNewSnapshot && prev && refIdx > prev.stopIdx && (refIdx - prev.stopIdx) <= 6) {
        const hops = refIdx - prev.stopIdx;
        const deltaPerSeg = clamp((delaySecs - prev.delaySecs) / hops, -60, 480);
        for (let k = prev.stopIdx; k < refIdx; k++) {
          const baseA = tripStops[k].stopBase;
          const baseB = tripStops[k + 1].stopBase;
          if (!baseA || !baseB || baseA === baseB) continue;
          pushDeltaSample(`${baseA}>${baseB}`, {
            deltaSecs: deltaPerSeg,
            tripId,
            routeId: state.routeId,
            observedAtMs: feedTs,
            source: 'observed'
          });
        }
      }
      if (isNewSnapshot) {
        prevTripProgress.set(tripId, {
          stopIdx: refIdx,
          delaySecs,
          observedAtMs: feedTs
        });
      }

      // 4b. 空間プローブ：確実に通過済みの直近最大2区間へ他バスの現在遅延を登録（未通過区間は含めない）
      const startLookback = Math.max(0, refIdx - 2);
      for (let k = startLookback; k < refIdx; k++) {
        const baseA = tripStops[k].stopBase;
        const baseB = tripStops[k + 1].stopBase;
        if (!baseA || !baseB || baseA === baseB) continue;
        const segKey = `${baseA}>${baseB}`;
        let list = areaSegmentSamples.get(segKey);
        if (!list) {
          list = [];
          areaSegmentSamples.set(segKey, list);
        }
        list.push({
          delaySecs,
          tripId,
          routeId: state.routeId,
          observedAtMs: feedTs
        });
      }
    }

    if (isNewSnapshot) {
      lastIngestedFeedTs = feedTs;
    }

    // 5. 有向道路区間ごとのロバスト統計（便ごと集約後の中央値）を集計
    const segmentStats = buildSegmentStats(areaSegmentSamples);
    const hotspots = buildHotspots(segmentStats, 5);
    const staticMatchRate = totalRtTripCount > 0
      ? Math.round((staticMatchedCount / totalRtTripCount) * 1000) / 1000
      : null;

    const analysis = {
      ok: true,
      isStale: false,
      analyzedAtMs: nowMs,
      feedTimestampMs: feedTs,
      activeVehicleCount: vehicleByTripId.size,
      staticMatchRate,
      staticMatchedCount,
      totalRtTripCount,
      activeTrips,
      segmentStats,
      hotspots
    };

    memoizedSnapshotRef = rtSnapshot;
    memoizedAnalysis = analysis;
    return analysis;
  }

  /**
   * 車両位置のUI表示用要約を構築する
   */
  function buildVehicleSummary(veh, currentStopIdx, tripStops) {
    let stopName = '';
    if (currentStopIdx != null && tripStops[currentStopIdx]) {
      stopName = staticIndex.stopNameByBaseId.get(tripStops[currentStopIdx].stopBase) || '';
    } else if (veh.stopId) {
      stopName = staticIndex.stopNameByStopId.get(veh.stopId) || staticIndex.stopNameByBaseId.get(getStopBaseId(veh.stopId)) || '';
    } else if (veh.lat != null && veh.lon != null) {
      const nearest = staticIndex.findNearestStopBase(veh.lat, veh.lon, 300);
      if (nearest) stopName = staticIndex.stopNameByBaseId.get(nearest.baseId) || '';
    }
    return {
      stopName,
      status: veh.currentStatus || 'IN_TRANSIT_TO',
      statusLabel: VEHICLE_STATUS_LABEL_JA[veh.currentStatus] || 'へ走行中',
      updatedAtMs: veh.timestampMs || null
    };
  }

  /**
   * 区間増分サンプル＋空間プローブから有向区間統計マップを作成する（便ごとに最新1件へ集約してから中央値算出）
   */
  function buildSegmentStats(areaSegmentSamples) {
    const allSegKeys = new Set([...segmentDeltaSamples.keys(), ...areaSegmentSamples.keys()]);
    const stats = new Map();

    for (const segKey of allSegKeys) {
      const [fromBase, toBase] = segKey.split('>');
      const uniqueDeltas = deduplicateLatestByTrip(segmentDeltaSamples.get(segKey) || []);
      const uniqueAreas = deduplicateLatestByTrip(areaSegmentSamples.get(segKey) || []);

      const deltaValues = uniqueDeltas.map(d => d.deltaSecs);
      const areaValues = uniqueAreas.map(a => a.delaySecs);
      const observedCount = uniqueDeltas.filter(d => d.source === 'observed').length;

      const allTripIds = new Set([
        ...uniqueDeltas.map(d => d.tripId),
        ...uniqueAreas.map(a => a.tripId)
      ]);
      const allRouteIds = new Set([
        ...uniqueDeltas.map(d => d.routeId).filter(Boolean),
        ...uniqueAreas.map(a => a.routeId).filter(Boolean)
      ]);

      stats.set(segKey, {
        segKey,
        fromBase,
        toBase,
        fromName: staticIndex.stopNameByBaseId.get(fromBase) || fromBase,
        toName: staticIndex.stopNameByBaseId.get(toBase) || toBase,
        medianDeltaSecs: deltaValues.length > 0 ? Math.round(median(deltaValues)) : null,
        deltaBusCount: uniqueDeltas.length,
        observedDeltaCount: observedCount,
        deltaSamples: uniqueDeltas,
        medianAreaDelaySecs: areaValues.length > 0 ? Math.round(median(areaValues)) : null,
        areaBusCount: uniqueAreas.length,
        areaSamples: uniqueAreas,
        totalBusCount: allTripIds.size,
        routeCount: allRouteIds.size
      });
    }

    return stats;
  }

  /**
   * 市内で混雑が顕著な道路区間トップNを抽出する（複数台の通過実績を優先）
   */
  function buildHotspots(segmentStats, limit = 5) {
    const candidates = [];
    for (const st of segmentStats.values()) {
      const hasMultiDelta = st.medianDeltaSecs != null && st.medianDeltaSecs >= 90 && st.deltaBusCount >= 2;
      const hasObservedDelta = st.medianDeltaSecs != null && st.medianDeltaSecs >= 120 && st.observedDeltaCount >= 1 && st.areaBusCount >= 1;
      const hasMultiArea = st.medianAreaDelaySecs != null && st.medianAreaDelaySecs >= 180 && st.areaBusCount >= 2;
      if (!hasMultiDelta && !hasObservedDelta && !hasMultiArea) continue;

      const score = (st.medianDeltaSecs > 0 ? st.medianDeltaSecs * 1.5 : 0) +
        (st.observedDeltaCount * 60) +
        (st.medianAreaDelaySecs > 0 ? st.medianAreaDelaySecs * 0.5 : 0) +
        st.totalBusCount * 45 +
        st.routeCount * 30;

      candidates.push({
        fromName: st.fromName,
        toName: st.toName,
        medianDeltaSecs: st.medianDeltaSecs,
        medianAreaDelaySecs: st.medianAreaDelaySecs,
        busCount: st.totalBusCount,
        routeCount: st.routeCount,
        hasObservedDelta: st.observedDeltaCount > 0,
        severity: ((st.medianDeltaSecs >= 180 && st.deltaBusCount >= 2) || st.medianAreaDelaySecs >= 360) ? 'high' : 'moderate',
        score
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, limit).map(({ score, ...rest }) => rest);
  }

  /**
   * 特定の便＋乗車停留所（＋任意で降車停留所）に対するリアルタイム情報＆道路混雑による遅延予測を生成する
   * @param {object} req { tripId, boardStopId, alightStopId?, boardSeq?, alightSeq? }
   * @param {object} analysis analyzeSnapshot() の結果
   * @returns {object}
   */
  function predictForTripRequest(req, analysis) {
    const { tripId, boardStopId, alightStopId, boardSeq, alightSeq } = req;
    const tripState = analysis.activeTrips.get(tripId) || null;
    const tripStops = staticIndex.tripStopsById.get(tripId) || [];

    const boardBase = getStopBaseId(boardStopId);
    const alightBase = alightStopId ? getStopBaseId(alightStopId) : '';

    // 循環路線対応：stop_sequence が指定されていれば優先一致
    let boardIdx = boardSeq != null
      ? tripStops.findIndex(st => st.stopSequence === Number(boardSeq))
      : -1;
    if (boardIdx === -1) {
      boardIdx = tripStops.findIndex(st => st.stopId === boardStopId);
    }
    if (boardIdx === -1 && boardBase) {
      boardIdx = tripStops.findIndex(st => st.stopBase === boardBase);
    }

    let alightIdx = -1;
    if (alightStopId && boardIdx !== -1) {
      if (alightSeq != null) {
        alightIdx = tripStops.findIndex((st, idx) => idx > boardIdx && st.stopSequence === Number(alightSeq));
      }
      if (alightIdx === -1) {
        alightIdx = tripStops.findIndex((st, idx) => idx > boardIdx && st.stopId === alightStopId);
      }
      if (alightIdx === -1 && alightBase) {
        alightIdx = tripStops.findIndex((st, idx) => idx > boardIdx && st.stopBase === alightBase);
      }
    }

    // 乗車停留所が SKIPPED（通過）か判定
    const boardStopEntry = boardIdx !== -1 ? tripStops[boardIdx] : null;
    const isSkipped = Boolean(
      tripState && (
        (boardStopEntry && tripState.skippedStopSeqs.has(boardStopEntry.stopSequence)) ||
        (boardStopId && tripState.skippedStopIds.has(boardStopId))
      )
    );

    // 1. 公式リアルタイム情報
    let officialDelaySecs = null;
    let hasOfficialStopForecast = false;
    if (tripState && !isSkipped) {
      if (boardStopEntry) {
        const seqDelay = tripState.stopDelayBySeq.get(boardStopEntry.stopSequence);
        if (seqDelay != null) {
          officialDelaySecs = seqDelay;
          hasOfficialStopForecast = true;
        }
      }
      if (officialDelaySecs == null && tripState.officialDelaySecs != null) {
        officialDelaySecs = tripState.officialDelaySecs;
      }
    }

    const baseDelaySecs = officialDelaySecs ?? (tripState?.estimatedVehicleDelaySecs ?? 0);

    // 2. 道路混雑による独自遅延予測（乗車停留所より手前の未通過区間）
    let predictedDelaySecs = null;
    let predictedAddedSecs = 0;
    let congestionReason = '';
    let confidence = null;
    let probeBusCount = 0;

    if (boardIdx > 0 && !tripState?.isCanceled && !isSkipped) {
      const startIdx = (tripState && tripState.passedStopIdx != null && tripState.passedStopIdx < boardIdx)
        ? tripState.passedStopIdx
        : 0;

      const alreadyPassed = tripState && tripState.passedStopIdx != null && tripState.passedStopIdx > boardIdx;

      if (!alreadyPassed) {
        const est = estimatePathCongestion(
          tripId,
          tripStops,
          startIdx,
          boardIdx,
          baseDelaySecs,
          analysis.segmentStats,
          { avoidDoubleCountWithOfficialForecast: hasOfficialStopForecast }
        );
        if (est && est.addedSecs >= MIN_PREDICTED_ADDED_SECS) {
          predictedAddedSecs = est.addedSecs;
          predictedDelaySecs = Math.round(baseDelaySecs + est.addedSecs);
          congestionReason = est.reason;
          confidence = est.confidence;
          probeBusCount = est.busCount;
        }
      }
    }

    // 3. 経路検索時：乗車停留所→降車停留所間の道路混雑による追加所要時間予測
    let rideAddedDelaySecs = 0;
    let rideCongestionReason = '';
    const hasOfficialAlightForecast = Boolean(
      tripState && alightIdx !== -1 && tripStops[alightIdx] && tripState.stopDelayBySeq.has(tripStops[alightIdx].stopSequence)
    );
    if (boardIdx !== -1 && alightIdx > boardIdx && !tripState?.isCanceled && !isSkipped && !hasOfficialAlightForecast) {
      const rideEst = estimatePathCongestion(
        tripId,
        tripStops,
        boardIdx,
        alightIdx,
        baseDelaySecs + predictedAddedSecs,
        analysis.segmentStats
      );
      if (rideEst && rideEst.addedSecs >= MIN_PREDICTED_ADDED_SECS) {
        rideAddedDelaySecs = rideEst.addedSecs;
        rideCongestionReason = rideEst.reason;
      }
    }

    return {
      tripId,
      isCanceled: Boolean(tripState?.isCanceled),
      isSkipped,
      isExtremeDelay: Boolean(tripState?.isExtremeDelay),
      officialDelaySecs,
      vehicle: tripState?.vehicle || null,
      predictedDelaySecs,
      predictedAddedSecs,
      congestionReason,
      confidence,
      probeBusCount,
      rideAddedDelaySecs,
      rideCongestionReason
    };
  }

  /**
   * 便の区間列 [startIdx .. endIdx] における他バス由来の道路混雑追加遅延を推定する
   */
  function estimatePathCongestion(selfTripId, tripStops, startIdx, endIdx, baseDelaySecs, segmentStats, opts = {}) {
    const avoidDoubleCount = Boolean(opts.avoidDoubleCountWithOfficialForecast);
    let deltaSum = 0;
    let maxImpactSeg = null;
    let maxImpactScore = 0;
    let usedObservedDelta = false;
    const contributingTrips = new Set();

    // A. 通過済み区間増分（Δ）による積み上げ（他便のユニーク最新サンプルのみ使用）
    let observedDeltaSegmentsWithMultipleBuses = 0;
    if (!avoidDoubleCount) {
      for (let k = startIdx; k < endIdx; k++) {
        const segKey = `${tripStops[k].stopBase}>${tripStops[k + 1].stopBase}`;
        const st = segmentStats.get(segKey);
        if (!st || !st.deltaSamples || st.deltaSamples.length === 0) continue;

        const otherSamples = st.deltaSamples.filter(s => s.tripId !== selfTripId);
        if (otherSamples.length === 0) continue;

        if (otherSamples.length >= 2) observedDeltaSegmentsWithMultipleBuses += 1;

        // 実測前進差分（observed）がある場合は優先、無ければ通過済み stop_update 差分を控えめ重みで使用
        const obsOnly = otherSamples.filter(s => s.source === 'observed');
        const targetSamples = obsOnly.length > 0 ? obsOnly : otherSamples;
        const sourceFactor = obsOnly.length > 0 ? 1.0 : 0.75;

        const medDelta = median(targetSamples.map(s => s.deltaSecs));
        if (medDelta == null || medDelta <= 15) continue;

        const busCountWeight = targetSamples.length >= 3 ? 0.85 : (targetSamples.length === 2 ? 0.70 : 0.50);
        const contribution = medDelta * busCountWeight * sourceFactor;
        deltaSum += contribution;
        targetSamples.forEach(s => contributingTrips.add(s.tripId));
        if (obsOnly.length > 0) usedObservedDelta = true;

        if (contribution > maxImpactScore) {
          maxImpactScore = contribution;
          maxImpactSeg = st;
        }
      }
    }

    // B. 空間プローブ波及（直前最大4区間を通過済みの他バス群の中央遅延）
    const areaStart = Math.max(startIdx, endIdx - 4);
    const areaDelaysByOtherTrip = new Map();
    let areaTopSeg = null;
    let areaTopVal = 0;

    if (observedDeltaSegmentsWithMultipleBuses === 0) {
      for (let k = areaStart; k < endIdx; k++) {
        const segKey = `${tripStops[k].stopBase}>${tripStops[k + 1].stopBase}`;
        const st = segmentStats.get(segKey);
        if (!st || !st.areaSamples || st.areaSamples.length === 0) continue;

        const otherAreas = st.areaSamples.filter(a => a.tripId !== selfTripId);
        if (otherAreas.length === 0) continue;

        for (const a of otherAreas) {
          const prev = areaDelaysByOtherTrip.get(a.tripId);
          if (prev == null || a.delaySecs > prev) {
            areaDelaysByOtherTrip.set(a.tripId, a.delaySecs);
          }
        }

        const medArea = median(otherAreas.map(a => a.delaySecs));
        if (medArea != null && medArea > areaTopVal) {
          areaTopVal = medArea;
          areaTopSeg = st;
        }
      }
    }

    let areaAdded = 0;
    const areaOtherCount = areaDelaysByOtherTrip.size;
    if (areaOtherCount >= 1) {
      const medAreaDelay = median(Array.from(areaDelaysByOtherTrip.values()));
      const excessOverBase = (medAreaDelay || 0) - Math.max(0, baseDelaySecs);
      if (avoidDoubleCount) {
        if (areaOtherCount >= 2 && excessOverBase >= 120) {
          areaAdded = excessOverBase * 0.50;
        }
      } else if (areaOtherCount >= 2 && excessOverBase >= 90) {
        areaAdded = excessOverBase * (areaOtherCount >= 3 ? 0.70 : 0.60);
      } else if (areaOtherCount === 1 && excessOverBase >= 180) {
        areaAdded = excessOverBase * 0.45;
      }
    }

    const useDelta = deltaSum >= areaAdded && maxImpactSeg != null;
    const rawAdded = useDelta ? deltaSum : areaAdded;
    const addedSecs = Math.round(clamp(rawAdded, 0, MAX_PREDICTED_ADDED_SECS));
    if (addedSecs < MIN_PREDICTED_ADDED_SECS) return null;

    const reasonSeg = useDelta ? maxImpactSeg : areaTopSeg;
    const busCount = useDelta ? contributingTrips.size : areaOtherCount;
    const confidence = busCount >= 3 ? 'high' : (busCount === 2 ? 'medium' : 'low');

    const segLabel = reasonSeg ? `${reasonSeg.fromName}→${reasonSeg.toName}` : '前方区間';
    const methodNote = useDelta
      ? (usedObservedDelta ? '付近の通過実測混雑を反映' : '付近の通過遅延増分を反映')
      : '付近を通過中の他バス遅延を反映';
    const reason = `${segLabel} ${methodNote}（他${busCount}台の状況より）`;

    return {
      addedSecs,
      busCount,
      confidence,
      reason
    };
  }

  return {
    analyzeSnapshot,
    predictForTripRequest
  };
}

module.exports = {
  median,
  getServiceDayStartEpochSecs,
  deduplicateLatestByTrip,
  createCongestionPredictor
};
