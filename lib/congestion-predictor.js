/**
 * プローブバス方式による道路区間混雑度推定＆次便遅延予測エンジン
 *
 * 仕組み:
 * 1. 全運行中バス（市営バス・一畑バス問わず）の GTFS-RT (TripUpdates / VehiclePositions) を
 *    静的 GTFS の停留所区間（baseA -> baseB）へマッピングする。
 * 2. 同一便内の連続停留所の遅延差分、および直近15分以内のセッション内スナップショット差分から
 *    「道路区間ごとの遅延増分（Δdelay）」を抽出する。
 * 3. 初回コールドスタート時でも機能するよう、現在遅延を抱えて走行中の他バス群を
 *    直近通過区間へ空間プローブとして集計し、外れ値に強い中央値（Median）で混雑度を算出する。
 * 4. 対象便の「これから通過する未通過区間」に他バスの混雑度を控えめ係数・上限付きで反映し、
 *    公式リアルタイム遅延とは明確に分けた「独自混雑予測」と根拠区間を出力する。
 */

'use strict';

const { getStopBaseId } = require('./gtfs-static');

const RING_TTL_MS = 15 * 60 * 1000;          // セッション内プローブ観測の保持期間（15分）
const MAX_SAMPLES_PER_SEGMENT = 30;          // 1区間あたりの最大保持サンプル数
const MIN_PREDICTED_ADDED_SECS = 60;         // 予測バッジを出す最小追加遅延（+1分以上）
const MAX_PREDICTED_ADDED_SECS = 15 * 60;    // 過大予測防止の上限（+15分）
const MAX_VALID_DELAY_SECS = 90 * 60;        // 異常値除外の上限（+90分）
const MIN_VALID_DELAY_SECS = -10 * 60;       // 異常値除外の下限（-10分）
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

const VEHICLE_STATUS_LABEL_JA = {
  INCOMING_AT: 'まもなく到着',
  STOPPED_AT: '停車中',
  IN_TRANSIT_TO: '走行中'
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
 * JST基準の本日0:00からの経過秒数を取得する
 * @param {number} epochMs Unix時刻（ミリ秒）
 * @returns {number}
 */
function getJstSecondsOfDay(epochMs) {
  const jst = new Date(epochMs + JST_OFFSET_MS);
  return jst.getUTCHours() * 3600 + jst.getUTCMinutes() * 60 + jst.getUTCSeconds();
}

/**
 * JST基準の指定日の0:00の Unix 秒を取得する
 * @param {number} epochMs Unix時刻（ミリ秒）
 * @returns {number}
 */
function getJstStartOfDayEpochSecs(epochMs) {
  const jstMs = epochMs + JST_OFFSET_MS;
  const dayStartJstMs = Math.floor(jstMs / 86400000) * 86400000;
  return Math.floor((dayStartJstMs - JST_OFFSET_MS) / 1000);
}

/**
 * プローブバス遅延予測エンジンを生成する
 * @param {object} staticIndex lib/gtfs-static.js の静的インデックス
 * @returns {object} エンジンインスタンス
 */
function createCongestionPredictor(staticIndex) {
  // 有向道路区間 (baseA>baseB) ごとの遅延増分サンプル（セッション内リングバッファ・メモリのみ）
  const segmentDeltaSamples = new Map();
  // 前回スナップショット時の各便の状態（連続スナップショット間の前進差分を抽出するため）
  const prevTripProgress = new Map();
  // 最後に処理したスナップショットの時刻
  let lastIngestedFeedTs = 0;

  /**
   * 遅延秒数が妥当範囲内か検証する
   * @param {number|null} secs 遅延秒数
   * @returns {boolean}
   */
  function isValidDelay(secs) {
    return typeof secs === 'number' && Number.isFinite(secs) && secs >= MIN_VALID_DELAY_SECS && secs <= MAX_VALID_DELAY_SECS;
  }

  /**
   * 有向区間サンプルを追加する
   * @param {string} segKey "baseA>baseB"
   * @param {object} sample { deltaSecs, tripId, routeId, observedAtMs }
   */
  function pushDeltaSample(segKey, sample) {
    let list = segmentDeltaSamples.get(segKey);
    if (!list) {
      list = [];
      segmentDeltaSamples.set(segKey, list);
    }
    // 同じ便の同じ時刻帯の重複サンプルは最新で上書き
    const existingIdx = list.findIndex(s => s.tripId === sample.tripId && Math.abs(s.observedAtMs - sample.observedAtMs) < 25000);
    if (existingIdx !== -1) {
      list[existingIdx] = sample;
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
   * stop_time_update 1件から所定時刻との比較込みで遅延秒数を求める
   * @param {object} stu 正規化済み stopTimeUpdate
   * @param {object|null} schedStop 静的 stop_time エントリ
   * @param {number} dayStartEpochSecs JST当日0時のUnix秒
   * @returns {number|null}
   */
  function resolveStopUpdateDelay(stu, schedStop, dayStartEpochSecs) {
    if (isValidDelay(stu.departureDelay)) return stu.departureDelay;
    if (isValidDelay(stu.arrivalDelay)) return stu.arrivalDelay;
    if (schedStop) {
      if (stu.departureTime != null) {
        const diff = stu.departureTime - (dayStartEpochSecs + schedStop.departureSecs);
        if (isValidDelay(diff)) return diff;
      }
      if (stu.arrivalTime != null) {
        const diff = stu.arrivalTime - (dayStartEpochSecs + schedStop.arrivalSecs);
        if (isValidDelay(diff)) return diff;
      }
    }
    return null;
  }

  /**
   * GTFS-RT スナップショットを解析し、各運行中便の状態・道路区間混雑度・ホットスポットを算出する
   * @param {object} rtSnapshot odpt-rt-client の getSnapshot() 戻り値
   * @param {number} nowMs 現在時刻（ミリ秒）
   * @returns {object} 解析結果コンテキスト
   */
  function analyzeSnapshot(rtSnapshot, nowMs = Date.now()) {
    purgeExpiredSamples(nowMs);

    const activeTrips = new Map();
    const areaSegmentSamples = new Map(); // 空間プローブ: segKey -> [{ delaySecs, tripId, routeId, weight }]
    const dayStartEpochSecs = getJstStartOfDayEpochSecs(nowMs);
    const nowSecOfDay = getJstSecondsOfDay(nowMs);

    if (!rtSnapshot || !rtSnapshot.ok || rtSnapshot.isStale) {
      return {
        ok: false,
        isStale: true,
        activeTrips,
        segmentStats: new Map(),
        hotspots: []
      };
    }

    const feedTs = rtSnapshot.feedTimestampMs || nowMs;
    const isNewSnapshot = feedTs > lastIngestedFeedTs;

    // 1. VehiclePositions を便単位で整理
    const vehicleByTripId = new Map();
    for (const v of (rtSnapshot.vehicles || [])) {
      if (!v.tripId) continue;
      vehicleByTripId.set(v.tripId, v);
    }

    // 2. TripUpdates を解析し、便の現在遅延と同一便内区間増分（Δ）を抽出
    const seenTripIds = new Set();
    for (const tu of (rtSnapshot.tripUpdates || [])) {
      const tripId = tu.tripId;
      seenTripIds.add(tripId);
      const tripStops = staticIndex.tripStopsById.get(tripId) || [];
      const tripMeta = staticIndex.tripMetaById.get(tripId);
      const routeId = tu.routeId || tripMeta?.routeId || '';

      // stop_sequence -> 静的停留所インデックス
      const stopIdxBySeq = new Map();
      const stopIdxById = new Map();
      tripStops.forEach((st, idx) => {
        stopIdxBySeq.set(st.stopSequence, idx);
        if (!stopIdxById.has(st.stopId)) stopIdxById.set(st.stopId, idx);
      });

      const stopDelayBySeq = new Map();
      const resolvedPoints = [];
      for (const stu of (tu.stopTimeUpdates || [])) {
        let idx = stu.stopSequence != null ? stopIdxBySeq.get(stu.stopSequence) : undefined;
        if (idx == null && stu.stopId) idx = stopIdxById.get(stu.stopId);
        const schedStop = idx != null ? tripStops[idx] : null;
        const delaySecs = resolveStopUpdateDelay(stu, schedStop, dayStartEpochSecs);
        if (delaySecs != null && schedStop) {
          stopDelayBySeq.set(schedStop.stopSequence, delaySecs);
          resolvedPoints.push({ idx, seq: schedStop.stopSequence, delaySecs });
        }
      }

      resolvedPoints.sort((a, b) => a.idx - b.idx);

      // 同一便内の連続更新点から道路区間の遅延増分（Δ）を抽出
      if (isNewSnapshot && resolvedPoints.length >= 2) {
        for (let i = 0; i < resolvedPoints.length - 1; i++) {
          const p1 = resolvedPoints[i];
          const p2 = resolvedPoints[i + 1];
          const hops = p2.idx - p1.idx;
          if (hops <= 0 || hops > 4) continue;
          const totalDelta = p2.delaySecs - p1.delaySecs;
          // 増分が極端な場合をクランプ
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
              observedAtMs: feedTs
            });
          }
        }
      }

      // 便の現在位置インデックスを特定（VehiclePosition 優先、無ければ現在時刻に最も近い更新点）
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
        // 現在位置以降で最も近い更新点（無ければ直近過去）を採用
        const upcomingPoint = resolvedPoints.find(p => p.idx >= currentStopIdx) || resolvedPoints[resolvedPoints.length - 1];
        officialDelaySecs = upcomingPoint.delaySecs;
      } else if (resolvedPoints.length > 0) {
        // 現在時刻以降に該当しそうな最初の更新点、すべて通過済みなら最後の更新点（最新通過点）を採用
        const nearNow = resolvedPoints.find(p => tripStops[p.idx].departureSecs + p.delaySecs >= nowSecOfDay - 120)
          || resolvedPoints[resolvedPoints.length - 1];
        officialDelaySecs = nearNow.delaySecs;
        currentStopIdx = nearNow.idx;
      } else if (isValidDelay(tu.delay)) {
        officialDelaySecs = tu.delay;
      }

      activeTrips.set(tripId, {
        tripId,
        routeId,
        isCanceled: tu.scheduleRelationship === 'CANCELED',
        officialDelaySecs,
        stopDelayBySeq,
        currentStopIdx,
        vehicle: veh ? buildVehicleSummary(veh, currentStopIdx, tripStops) : null,
        updatedAtMs: tu.timestampMs || feedTs
      });
    }

    // 3. TripUpdate が無く VehiclePosition のみ存在する便も補完する
    for (const [tripId, veh] of vehicleByTripId.entries()) {
      if (seenTripIds.has(tripId)) continue;
      const tripStops = staticIndex.tripStopsById.get(tripId) || [];
      const tripMeta = staticIndex.tripMetaById.get(tripId);
      const routeId = veh.routeId || tripMeta?.routeId || '';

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

      // 車両の現在位置と現在時刻から推定遅延を算出
      let estimatedDelaySecs = null;
      if (currentStopIdx != null && tripStops[currentStopIdx]) {
        const vehSecOfDay = getJstSecondsOfDay(veh.timestampMs || feedTs);
        const schedSecs = tripStops[currentStopIdx].departureSecs;
        const diff = vehSecOfDay - schedSecs;
        if (isValidDelay(diff)) {
          estimatedDelaySecs = diff;
        }
      }

      activeTrips.set(tripId, {
        tripId,
        routeId,
        isCanceled: false,
        officialDelaySecs: null,
        estimatedVehicleDelaySecs: estimatedDelaySecs,
        stopDelayBySeq: new Map(),
        currentStopIdx,
        vehicle: buildVehicleSummary(veh, currentStopIdx, tripStops),
        updatedAtMs: veh.timestampMs || feedTs
      });
    }

    // 4. セッション内前回スナップショットとの前進差分（実測Δ）＋ 空間プローブの蓄積
    for (const [tripId, state] of activeTrips.entries()) {
      const tripStops = staticIndex.tripStopsById.get(tripId) || [];
      const delaySecs = state.officialDelaySecs ?? state.estimatedVehicleDelaySecs;
      if (delaySecs == null || state.currentStopIdx == null || tripStops.length < 2) continue;

      // 4a. 前回スナップショットから前進していれば、通過区間へ実測増分を記録
      const prev = prevTripProgress.get(tripId);
      if (isNewSnapshot && prev && state.currentStopIdx > prev.stopIdx && (state.currentStopIdx - prev.stopIdx) <= 6) {
        const hops = state.currentStopIdx - prev.stopIdx;
        const deltaPerSeg = clamp((delaySecs - prev.delaySecs) / hops, -60, 480);
        for (let k = prev.stopIdx; k < state.currentStopIdx; k++) {
          const baseA = tripStops[k].stopBase;
          const baseB = tripStops[k + 1].stopBase;
          if (!baseA || !baseB || baseA === baseB) continue;
          pushDeltaSample(`${baseA}>${baseB}`, {
            deltaSecs: deltaPerSeg,
            tripId,
            routeId: state.routeId,
            observedAtMs: feedTs
          });
        }
      }
      if (isNewSnapshot) {
        prevTripProgress.set(tripId, {
          stopIdx: state.currentStopIdx,
          delaySecs,
          observedAtMs: feedTs
        });
      }

      // 4b. 空間プローブ：現在位置までの直近最大3区間へ「この道路エリアを走行中の他バスの現在遅延」を登録
      const startLookback = Math.max(0, state.currentStopIdx - 3);
      for (let k = startLookback; k < state.currentStopIdx; k++) {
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
          routeId: state.routeId
        });
      }
    }

    if (isNewSnapshot) {
      lastIngestedFeedTs = feedTs;
    }

    // 5. 有向道路区間ごとのロバスト統計（中央値）を集計
    const segmentStats = buildSegmentStats(areaSegmentSamples);
    const hotspots = buildHotspots(segmentStats, 5);

    return {
      ok: true,
      isStale: false,
      feedTimestampMs: feedTs,
      activeTrips,
      segmentStats,
      hotspots
    };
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
      statusLabel: VEHICLE_STATUS_LABEL_JA[veh.currentStatus] || '走行中',
      updatedAtMs: veh.timestampMs || null
    };
  }

  /**
   * 区間増分サンプル＋空間プローブから有向区間統計マップを作成する
   */
  function buildSegmentStats(areaSegmentSamples) {
    const allSegKeys = new Set([...segmentDeltaSamples.keys(), ...areaSegmentSamples.keys()]);
    const stats = new Map();

    for (const segKey of allSegKeys) {
      const [fromBase, toBase] = segKey.split('>');
      const deltas = segmentDeltaSamples.get(segKey) || [];
      const areas = areaSegmentSamples.get(segKey) || [];

      const deltaValues = deltas.map(d => d.deltaSecs);
      const areaValues = areas.map(a => a.delaySecs);

      const deltaTripIds = new Set(deltas.map(d => d.tripId));
      const areaTripIds = new Set(areas.map(a => a.tripId));
      const allTripIds = new Set([...deltaTripIds, ...areaTripIds]);
      const allRouteIds = new Set([
        ...deltas.map(d => d.routeId).filter(Boolean),
        ...areas.map(a => a.routeId).filter(Boolean)
      ]);

      stats.set(segKey, {
        segKey,
        fromBase,
        toBase,
        fromName: staticIndex.stopNameByBaseId.get(fromBase) || fromBase,
        toName: staticIndex.stopNameByBaseId.get(toBase) || toBase,
        medianDeltaSecs: deltaValues.length > 0 ? Math.round(median(deltaValues)) : null,
        deltaBusCount: deltaTripIds.size,
        deltaSamples: deltas,
        medianAreaDelaySecs: areaValues.length > 0 ? Math.round(median(areaValues)) : null,
        areaBusCount: areaTripIds.size,
        areaSamples: areas,
        totalBusCount: allTripIds.size,
        routeCount: allRouteIds.size
      });
    }

    return stats;
  }

  /**
   * 市内で混雑が顕著な道路区間トップNを抽出する（単発ノイズを避けるため複数台観測を優先）
   */
  function buildHotspots(segmentStats, limit = 5) {
    const candidates = [];
    for (const st of segmentStats.values()) {
      const hasMultiDelta = st.medianDeltaSecs != null && st.medianDeltaSecs >= 90 && st.deltaBusCount >= 2;
      const hasSingleStrongDelta = st.medianDeltaSecs != null && st.medianDeltaSecs >= 180 && st.deltaBusCount >= 1 && st.areaBusCount >= 1;
      const hasMultiArea = st.medianAreaDelaySecs != null && st.medianAreaDelaySecs >= 180 && st.areaBusCount >= 2;
      if (!hasMultiDelta && !hasSingleStrongDelta && !hasMultiArea) continue;

      const score = (st.medianDeltaSecs > 0 ? st.medianDeltaSecs * 1.5 : 0) +
        (st.medianAreaDelaySecs > 0 ? st.medianAreaDelaySecs * 0.6 : 0) +
        st.totalBusCount * 45 +
        st.routeCount * 30;

      candidates.push({
        fromName: st.fromName,
        toName: st.toName,
        medianDeltaSecs: st.medianDeltaSecs,
        medianAreaDelaySecs: st.medianAreaDelaySecs,
        busCount: st.totalBusCount,
        routeCount: st.routeCount,
        severity: ((st.medianDeltaSecs >= 180 && st.deltaBusCount >= 2) || st.medianAreaDelaySecs >= 360) ? 'high' : 'moderate',
        score
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, limit).map(({ score, ...rest }) => rest);
  }

  /**
   * 特定の便＋乗車停留所（＋任意で降車停留所）に対するリアルタイム情報＆道路混雑による遅延予測を生成する
   * @param {object} req { tripId, boardStopId, alightStopId? }
   * @param {object} analysis analyzeSnapshot() の結果
   * @returns {object}
   */
  function predictForTripRequest(req, analysis) {
    const { tripId, boardStopId, alightStopId } = req;
    const tripState = analysis.activeTrips.get(tripId) || null;
    const tripStops = staticIndex.tripStopsById.get(tripId) || [];

    const boardBase = getStopBaseId(boardStopId);
    const alightBase = alightStopId ? getStopBaseId(alightStopId) : '';

    // 乗車・降車インデックスの特定
    let boardIdx = tripStops.findIndex(st => st.stopId === boardStopId);
    if (boardIdx === -1 && boardBase) {
      boardIdx = tripStops.findIndex(st => st.stopBase === boardBase);
    }
    let alightIdx = -1;
    if (alightStopId && boardIdx !== -1) {
      alightIdx = tripStops.findIndex((st, idx) => idx > boardIdx && st.stopId === alightStopId);
      if (alightIdx === -1 && alightBase) {
        alightIdx = tripStops.findIndex((st, idx) => idx > boardIdx && st.stopBase === alightBase);
      }
    }

    // 1. 公式リアルタイム情報
    let officialDelaySecs = null;
    let hasOfficialStopForecast = false;
    if (tripState) {
      if (boardIdx !== -1 && tripStops[boardIdx]) {
        const seqDelay = tripState.stopDelayBySeq.get(tripStops[boardIdx].stopSequence);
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

    if (boardIdx > 0 && !tripState?.isCanceled) {
      // 対象便がすでに途中まで進んでいれば現在位置から乗車停留所まで、未運行なら始発から乗車停留所までを評価
      const startIdx = (tripState && tripState.currentStopIdx != null && tripState.currentStopIdx < boardIdx)
        ? tripState.currentStopIdx
        : 0;

      // 既に乗車停留所を通過済みの便には前方予測を付けない
      const alreadyPassed = tripState && tripState.currentStopIdx != null && tripState.currentStopIdx > boardIdx;

      if (!alreadyPassed) {
        // 乗車停留所ごとの公式予測が既に出ている場合は二重計上を避け、前方エリアの他バス実測が大きく上回る場合のみ追加警告する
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
    if (boardIdx !== -1 && alightIdx > boardIdx && !tripState?.isCanceled && !hasOfficialAlightForecast) {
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
    const contributingTrips = new Set();

    // A. 区間増分（Δ）による積み上げ（他便サンプルのみ使用。公式停留所予測済みの便は二重計上防止のためスキップ）
    let observedDeltaSegmentsWithMultipleBuses = 0;
    if (!avoidDoubleCount) {
      for (let k = startIdx; k < endIdx; k++) {
        const segKey = `${tripStops[k].stopBase}>${tripStops[k + 1].stopBase}`;
        const st = segmentStats.get(segKey);
        if (!st || !st.deltaSamples || st.deltaSamples.length === 0) continue;

        const otherSamples = st.deltaSamples.filter(s => s.tripId !== selfTripId);
        if (otherSamples.length === 0) continue;

        const otherTrips = new Set(otherSamples.map(s => s.tripId));
        if (otherTrips.size >= 2) observedDeltaSegmentsWithMultipleBuses += 1;

        const medDelta = median(otherSamples.map(s => s.deltaSecs));
        if (medDelta == null || medDelta <= 15) continue;

        const weight = otherTrips.size >= 3 ? 0.85 : (otherTrips.size === 2 ? 0.70 : 0.50);
        const contribution = medDelta * weight;
        deltaSum += contribution;
        otherTrips.forEach(id => contributingTrips.add(id));

        if (contribution > maxImpactScore) {
          maxImpactScore = contribution;
          maxImpactSeg = st;
        }
      }
    }

    // B. 空間プローブ波及（直前最大5区間を今まさに走行中の他バス群の中央遅延）
    // ※複数台の実測増分(Δ)が十分に取れていてスムーズと確認できている場合は誤波及を避ける
    const areaStart = Math.max(startIdx, endIdx - 5);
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
        // 公式停留所予測が出ている便は、2台以上の他バスが公式予測を+2分以上大きく上回っている時だけ追加警告
        if (areaOtherCount >= 2 && excessOverBase >= 120) {
          areaAdded = excessOverBase * 0.50;
        }
      } else if (areaOtherCount >= 2 && excessOverBase >= 90) {
        areaAdded = excessOverBase * (areaOtherCount >= 3 ? 0.70 : 0.60);
      } else if (areaOtherCount === 1 && excessOverBase >= 180) {
        areaAdded = excessOverBase * 0.45;
      }
    }

    // 増分積み上げと空間プローブの大きい方を控えめ上限付きで採用（二重計上はしない）
    const useDelta = deltaSum >= areaAdded && maxImpactSeg != null;
    const rawAdded = useDelta ? deltaSum : areaAdded;
    const addedSecs = Math.round(clamp(rawAdded, 0, MAX_PREDICTED_ADDED_SECS));
    if (addedSecs < MIN_PREDICTED_ADDED_SECS) return null;

    const reasonSeg = useDelta ? maxImpactSeg : areaTopSeg;
    const busCount = useDelta ? contributingTrips.size : areaOtherCount;
    const confidence = busCount >= 3 ? 'high' : (busCount === 2 ? 'medium' : 'low');

    const segLabel = reasonSeg ? `${reasonSeg.fromName}→${reasonSeg.toName}` : '前方区間';
    const methodNote = useDelta ? '付近の混雑増分を反映' : '付近を走行中の他バス遅延を反映';
    const reason = `${segLabel} ${methodNote}（他${busCount}台の走行状況より）`;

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
  createCongestionPredictor
};
