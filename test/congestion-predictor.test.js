/**
 * プローブバス道路混雑度＆次便遅延予測エンジンのユニットテスト
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { buildStaticIndex, loadStaticGtfsIndex } = require('../lib/gtfs-static');
const { createCongestionPredictor } = require('../lib/congestion-predictor');

/**
 * テスト用の最小 GTFS 静的データ（松江駅 -> 大橋南詰 -> 県民会館前 -> 島根大学前 を複数系統が共有）を生成する
 */
function createMockStaticIndex() {
  const gtfs = {
    feed_info: { start_date: '20261101', end_date: '20270131', version: 'test' },
    agency: { A1: '松江市交通局', A2: '一畑バス株式会社' },
    stops: [
      { stop_id: '100_1', stop_name: '松江駅', stop_lat: '35.4640', stop_lon: '133.0630' },
      { stop_id: '200_1', stop_name: '大橋南詰', stop_lat: '35.4680', stop_lon: '133.0580' },
      { stop_id: '300_1', stop_name: '県民会館前', stop_lat: '35.4720', stop_lon: '133.0540' },
      { stop_id: '400_1', stop_name: '島根大学前', stop_lat: '35.4850', stop_lon: '133.0680' }
    ],
    routes: {
      R1: { route_short_name: '10', route_long_name: '【北循環】', agency_id: 'A1' },
      R2: { route_short_name: '20', route_long_name: '【大学川津】', agency_id: 'A1' },
      R3: { route_short_name: '30', route_long_name: '【大社線】', agency_id: 'A2' },
      R4: { route_short_name: '40', route_long_name: '【美保関線】', agency_id: 'A2' }
    },
    trips: {
      T_PROBE_1: { route_id: 'R1', service_id: 'S1', trip_headsign: '島根大学前' },
      T_PROBE_2: { route_id: 'R2', service_id: 'S1', trip_headsign: '島根大学前' },
      T_PROBE_3: { route_id: 'R3', service_id: 'S1', trip_headsign: '島根大学前' },
      T_NEXT_BUS: { route_id: 'R4', service_id: 'S1', trip_headsign: '島根大学前' }
    },
    stop_times: [
      // 全4系統が 松江駅(100) -> 大橋南詰(200) -> 県民会館前(300) -> 島根大学前(400) を通る
      ...['T_PROBE_1', 'T_PROBE_2', 'T_PROBE_3', 'T_NEXT_BUS'].flatMap((tripId, idx) => {
        const baseMin = 10 * 60 + idx * 5;
        const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
        return [
          { trip_id: tripId, stop_id: '100_1', stop_sequence: '1', arrival_time: fmt(baseMin), departure_time: fmt(baseMin), departure_secs: baseMin * 60 },
          { trip_id: tripId, stop_id: '200_1', stop_sequence: '2', arrival_time: fmt(baseMin + 4), departure_time: fmt(baseMin + 4), departure_secs: (baseMin + 4) * 60 },
          { trip_id: tripId, stop_id: '300_1', stop_sequence: '3', arrival_time: fmt(baseMin + 8), departure_time: fmt(baseMin + 8), departure_secs: (baseMin + 8) * 60 },
          { trip_id: tripId, stop_id: '400_1', stop_sequence: '4', arrival_time: fmt(baseMin + 16), departure_time: fmt(baseMin + 16), departure_secs: (baseMin + 16) * 60 }
        ];
      })
    ]
  };
  return buildStaticIndex(gtfs);
}

test('他系統3台の区間遅延増分（Δ）から次のバスの遅延予測と根拠を算出できる', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0); // JST 10:15

  // 別系統3台が「松江駅(seq1) -> 大橋南詰(seq2)」でそれぞれ +180s, +240s, +210s 遅延増加
  const snapshot = {
    ok: true,
    isStale: false,
    feedTimestampMs: nowMs,
    tripUpdates: [
      {
        tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED',
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 30 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 210 }
        ]
      },
      {
        tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED',
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 240 }
        ]
      },
      {
        tripId: 'T_PROBE_3', routeId: 'R3', scheduleRelationship: 'SCHEDULED',
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 60 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 270 }
        ]
      },
      {
        // 次のバスは現在まだ松江駅で定刻（0s）
        tripId: 'T_NEXT_BUS', routeId: 'R4', scheduleRelationship: 'SCHEDULED',
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 }
        ]
      }
    ],
    vehicles: [
      { tripId: 'T_NEXT_BUS', routeId: 'R4', currentStopSequence: 1, stopId: '100_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs }
    ],
    alerts: []
  };

  const analysis = predictor.analyzeSnapshot(snapshot, nowMs);
  assert.equal(analysis.ok, true);
  assert.ok(analysis.hotspots.length >= 1, '混雑ホットスポットが検出されること');
  assert.equal(analysis.hotspots[0].fromName, '松江駅');
  assert.equal(analysis.hotspots[0].toName, '大橋南詰');

  // 県民会館前(300_1)で待つユーザー向け予測
  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '300_1' },
    analysis
  );
  assert.equal(pred.officialDelaySecs, 0);
  assert.equal(pred.confidence, 'high');
  assert.equal(pred.probeBusCount, 3);
  assert.ok(pred.predictedDelaySecs >= 150 && pred.predictedDelaySecs <= 240, `中央値ベースの遅延予測が妥当範囲であること (actual=${pred.predictedDelaySecs})`);
  assert.match(pred.congestionReason, /松江駅→大橋南詰/);
  assert.match(pred.congestionReason, /他3台/);
});

test('1台だけの外れ値遅延は中央値フィルタで除外され誤予測しない', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0);

  const snapshot = {
    ok: true,
    isStale: false,
    feedTimestampMs: nowMs,
    tripUpdates: [
      {
        tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED',
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 10 }
        ]
      },
      {
        tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED',
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 15 }
        ]
      },
      {
        // 1台だけ車椅子乗降等で +360s の単発異常値
        tripId: 'T_PROBE_3', routeId: 'R3', scheduleRelationship: 'SCHEDULED',
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 360 }
        ]
      }
    ],
    vehicles: [],
    alerts: []
  };

  const analysis = predictor.analyzeSnapshot(snapshot, nowMs);
  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '300_1' },
    analysis
  );
  assert.equal(pred.predictedDelaySecs, null, '中央値が15秒なので混雑予測は出ないこと');
});

test('初回コールドスタートでも走行中他バスの空間プローブから遅延波及を推定できる', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0);

  // 連続停留所の増分は無いが、大橋南詰(seq2)付近を走行中の他系統2台がいずれも +300s 遅れている
  const snapshot = {
    ok: true,
    isStale: false,
    feedTimestampMs: nowMs,
    tripUpdates: [
      {
        tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED',
        delay: 300,
        stopTimeUpdates: [{ stopSequence: 2, stopId: '200_1', departureDelay: 300 }]
      },
      {
        tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED',
        delay: 360,
        stopTimeUpdates: [{ stopSequence: 2, stopId: '200_1', departureDelay: 360 }]
      }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 2, stopId: '200_1', currentStatus: 'IN_TRANSIT_TO', timestampMs: nowMs },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 2, stopId: '200_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs }
    ],
    alerts: []
  };

  const analysis = predictor.analyzeSnapshot(snapshot, nowMs);
  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '300_1' },
    analysis
  );
  assert.ok(pred.predictedDelaySecs >= 150, `空間プローブで波及遅延が算出されること (actual=${pred.predictedDelaySecs})`);
  assert.equal(pred.confidence, 'medium');
  assert.match(pred.congestionReason, /他2台/);
});

test('セッション内の連続スナップショット前進差分（Δ）と経路検索の乗車区間混雑を検出できる', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const t1 = Date.UTC(2026, 11, 22, 1, 10, 0);
  const t2 = Date.UTC(2026, 11, 22, 1, 16, 0);

  // スナップショット1: 2台とも県民会館前(seq3)で遅延 0s
  predictor.analyzeSnapshot({
    ok: true, isStale: false, feedTimestampMs: t1,
    tripUpdates: [
      { tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED', stopTimeUpdates: [{ stopSequence: 3, stopId: '300_1', departureDelay: 0 }] },
      { tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED', stopTimeUpdates: [{ stopSequence: 3, stopId: '300_1', departureDelay: 0 }] }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 3, stopId: '300_1', timestampMs: t1 },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 3, stopId: '300_1', timestampMs: t1 }
    ],
    alerts: []
  }, t1);

  // スナップショット2: 2台とも島根大学前(seq4)に到達した時点で +240s 遅れた（300->400 区間で +240s 増分！）
  const analysis2 = predictor.analyzeSnapshot({
    ok: true, isStale: false, feedTimestampMs: t2,
    tripUpdates: [
      { tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED', stopTimeUpdates: [{ stopSequence: 4, stopId: '400_1', departureDelay: 240 }] },
      { tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED', stopTimeUpdates: [{ stopSequence: 4, stopId: '400_1', departureDelay: 240 }] }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 4, stopId: '400_1', timestampMs: t2 },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 4, stopId: '400_1', timestampMs: t2 }
    ],
    alerts: []
  }, t2);

  // 松江駅(100_1)乗車 → 島根大学前(400_1)降車 の経路検索予測
  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '100_1', alightStopId: '400_1' },
    analysis2
  );
  assert.ok(pred.rideAddedDelaySecs >= 120, `乗車区間(県民会館前→島根大学前)の混雑による追加所要時間が算出されること (actual=${pred.rideAddedDelaySecs})`);
  assert.match(pred.rideCongestionReason, /県民会館前→島根大学前/);
});

test('運休便および鮮度切れスナップショットでは誤った予測を行わない', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 20, 0);

  const staleAnalysis = predictor.analyzeSnapshot({ ok: true, isStale: true, feedTimestampMs: nowMs - 900000 }, nowMs);
  assert.equal(staleAnalysis.ok, false);
  assert.equal(staleAnalysis.hotspots.length, 0);

  const canceledAnalysis = predictor.analyzeSnapshot({
    ok: true, isStale: false, feedTimestampMs: nowMs,
    tripUpdates: [
      { tripId: 'T_NEXT_BUS', routeId: 'R4', scheduleRelationship: 'CANCELED', stopTimeUpdates: [] }
    ],
    vehicles: [],
    alerts: []
  }, nowMs);
  const pred = predictor.predictForTripRequest({ tripId: 'T_NEXT_BUS', boardStopId: '300_1' }, canceledAnalysis);
  assert.equal(pred.isCanceled, true);
  assert.equal(pred.predictedDelaySecs, null);
});

test('実際の gtfs_data.js からサーバー側静的インデックスが正常構築できる', () => {
  const index = loadStaticGtfsIndex(path.resolve(__dirname, '..'));
  assert.ok(index.stopNameByBaseId.size > 100, '停留所ベースIDが100件以上あること');
  assert.ok(index.tripStopsById.size > 1000, '便データが1000件以上あること');
  // 松江駅付近の座標で最寄り停留所が引けること
  const nearest = index.findNearestStopBase(35.4640, 133.0630, 500);
  assert.ok(nearest && nearest.baseId, '松江駅付近の座標から最寄り停留所ベースIDが解決できること');
});
