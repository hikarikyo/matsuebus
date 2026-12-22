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
      R4: { route_short_name: '40', route_long_name: '【美保関線】', agency_id: 'A2' },
      R5: { route_short_name: '99', route_long_name: '【深夜便】', agency_id: 'A1' }
    },
    trips: {
      T_PROBE_1: { route_id: 'R1', service_id: 'S1', trip_headsign: '島根大学前' },
      T_PROBE_2: { route_id: 'R2', service_id: 'S1', trip_headsign: '島根大学前' },
      T_PROBE_3: { route_id: 'R3', service_id: 'S1', trip_headsign: '島根大学前' },
      T_NEXT_BUS: { route_id: 'R4', service_id: 'S1', trip_headsign: '島根大学前' },
      T_LATE_NIGHT: { route_id: 'R5', service_id: 'S1', trip_headsign: '島根大学前' }
    },
    stop_times: [
      ...['T_PROBE_1', 'T_PROBE_2', 'T_PROBE_3', 'T_NEXT_BUS'].flatMap((tripId, idx) => {
        const baseMin = 10 * 60 + idx * 5;
        const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
        return [
          { trip_id: tripId, stop_id: '100_1', stop_sequence: '1', arrival_time: fmt(baseMin), departure_time: fmt(baseMin), departure_secs: baseMin * 60 },
          { trip_id: tripId, stop_id: '200_1', stop_sequence: '2', arrival_time: fmt(baseMin + 4), departure_time: fmt(baseMin + 4), departure_secs: (baseMin + 4) * 60 },
          { trip_id: tripId, stop_id: '300_1', stop_sequence: '3', arrival_time: fmt(baseMin + 8), departure_time: fmt(baseMin + 8), departure_secs: (baseMin + 8) * 60 },
          { trip_id: tripId, stop_id: '400_1', stop_sequence: '4', arrival_time: fmt(baseMin + 16), departure_time: fmt(baseMin + 16), departure_secs: (baseMin + 16) * 60 }
        ];
      }),
      // 深夜24時超え（25:10 発）のテスト便
      { trip_id: 'T_LATE_NIGHT', stop_id: '100_1', stop_sequence: '1', arrival_time: '25:10:00', departure_time: '25:10:00', departure_secs: 25 * 3600 + 10 * 60 },
      { trip_id: 'T_LATE_NIGHT', stop_id: '200_1', stop_sequence: '2', arrival_time: '25:15:00', departure_time: '25:15:00', departure_secs: 25 * 3600 + 15 * 60 }
    ]
  };
  return buildStaticIndex(gtfs);
}

test('他系統3台の通過済み区間遅延増分（Δ）から次のバスの遅延予測と根拠を算出できる', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0); // JST 10:15

  // 3台ともすでに大橋南詰(seq2)に停車中（seq1->seq2 は通過済み区間）
  const snapshot = {
    ok: true,
    isStale: false,
    feedTimestampMs: nowMs,
    fetchedAtMs: nowMs,
    tripUpdates: [
      {
        tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 30 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 210 }
        ]
      },
      {
        tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 240 }
        ]
      },
      {
        tripId: 'T_PROBE_3', routeId: 'R3', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 60 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 270 }
        ]
      },
      {
        tripId: 'T_NEXT_BUS', routeId: 'R4', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        stopTimeUpdates: [{ stopSequence: 1, stopId: '100_1', departureDelay: 0 }]
      }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 2, stopId: '200_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 2, stopId: '200_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs },
      { tripId: 'T_PROBE_3', routeId: 'R3', currentStopSequence: 2, stopId: '200_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs },
      { tripId: 'T_NEXT_BUS', routeId: 'R4', currentStopSequence: 1, stopId: '100_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs }
    ],
    alerts: []
  };

  const analysis = predictor.analyzeSnapshot(snapshot, nowMs);
  assert.equal(analysis.ok, true);
  assert.equal(analysis.activeVehicleCount, 4, 'VehiclePositions の有効台数が返ること');
  assert.equal(analysis.staticMatchRate, 1, '静的データ突合率が算出されること');
  assert.ok(analysis.hotspots.length >= 1, '混雑ホットスポットが検出されること');
  assert.equal(analysis.hotspots[0].fromName, '松江駅');
  assert.equal(analysis.hotspots[0].toName, '大橋南詰');

  // 同一スナップショットの再解析はメモ化されること（M-3）
  const memoAnalysis = predictor.analyzeSnapshot(snapshot, nowMs + 1000);
  assert.strictEqual(memoAnalysis, analysis);

  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '300_1' },
    analysis
  );
  assert.equal(pred.officialDelaySecs, 0);
  assert.equal(pred.confidence, 'high');
  assert.equal(pred.probeBusCount, 3);
  assert.ok(pred.predictedAddedSecs >= 100 && pred.predictedAddedSecs <= 240, `中央値ベースの遅延予測が妥当範囲であること (actual=${pred.predictedAddedSecs})`);
  assert.match(pred.congestionReason, /松江駅→大橋南詰/);
  assert.match(pred.congestionReason, /他3台/);
});

test('未通過の未来区間の公式予測差分は混雑Δとして誤学習されない（H-5）', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0);

  // 3台ともまだ松江駅(seq1)に停車中だが、未来の seq3->seq4 に大きな公式予測差分があるケース
  const snapshot = {
    ok: true,
    isStale: false,
    feedTimestampMs: nowMs,
    fetchedAtMs: nowMs,
    tripUpdates: ['T_PROBE_1', 'T_PROBE_2', 'T_PROBE_3'].map((tripId, i) => ({
      tripId, routeId: `R${i + 1}`, scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
      stopTimeUpdates: [
        { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
        { stopSequence: 3, stopId: '300_1', departureDelay: 0 },
        { stopSequence: 4, stopId: '400_1', departureDelay: 300 }
      ]
    })),
    vehicles: ['T_PROBE_1', 'T_PROBE_2', 'T_PROBE_3'].map((tripId, i) => ({
      tripId, routeId: `R${i + 1}`, currentStopSequence: 1, stopId: '100_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs
    })),
    alerts: []
  };

  const analysis = predictor.analyzeSnapshot(snapshot, nowMs);
  assert.equal(analysis.hotspots.length, 0, '未通過の未来区間差分はホットスポットにならないこと');
  const pred = predictor.predictForTripRequest({ tripId: 'T_NEXT_BUS', boardStopId: '400_1' }, analysis);
  assert.equal(pred.predictedDelaySecs, null, '未通過の未来公式予測差分を次便予測へ二重計上しないこと');
});

test('1台だけの外れ値遅延は中央値フィルタで除外され誤予測しない', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0);

  const snapshot = {
    ok: true,
    isStale: false,
    feedTimestampMs: nowMs,
    fetchedAtMs: nowMs,
    tripUpdates: [
      {
        tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 10 }
        ]
      },
      {
        tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 15 }
        ]
      },
      {
        tripId: 'T_PROBE_3', routeId: 'R3', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        stopTimeUpdates: [
          { stopSequence: 1, stopId: '100_1', departureDelay: 0 },
          { stopSequence: 2, stopId: '200_1', departureDelay: 360 }
        ]
      }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 2, stopId: '200_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 2, stopId: '200_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs },
      { tripId: 'T_PROBE_3', routeId: 'R3', currentStopSequence: 2, stopId: '200_1', currentStatus: 'STOPPED_AT', timestampMs: nowMs }
    ],
    alerts: []
  };

  const analysis = predictor.analyzeSnapshot(snapshot, nowMs);
  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '300_1' },
    analysis
  );
  assert.equal(pred.predictedDelaySecs, null, '中央値が15秒なので混雑予測は出ないこと');
});

test('初回コールドスタートでも通過済み空間プローブから遅延波及を推定でき、IN_TRANSIT_TO補正も効く', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0);

  // T_PROBE_1/2 は seq3（県民会館前）へ走行中（IN_TRANSIT_TO）→ 通過済みは seq2（大橋南詰）まで
  const snapshot = {
    ok: true,
    isStale: false,
    feedTimestampMs: nowMs,
    fetchedAtMs: nowMs,
    tripUpdates: [
      {
        tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        delay: 300,
        stopTimeUpdates: [{ stopSequence: 3, stopId: '300_1', departureDelay: 300 }]
      },
      {
        tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED', timestampMs: nowMs,
        delay: 360,
        stopTimeUpdates: [{ stopSequence: 3, stopId: '300_1', departureDelay: 360 }]
      }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 3, stopId: '300_1', currentStatus: 'IN_TRANSIT_TO', timestampMs: nowMs },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 3, stopId: '300_1', currentStatus: 'IN_TRANSIT_TO', timestampMs: nowMs }
    ],
    alerts: []
  };

  const analysis = predictor.analyzeSnapshot(snapshot, nowMs);
  // 車両表示文言が「へ走行中」になっていること
  const p1State = analysis.activeTrips.get('T_PROBE_1');
  assert.equal(p1State.vehicle.statusLabel, 'へ走行中');
  // seq2->seq3（未通過区間）には空間プローブが登録されないこと
  assert.equal(analysis.segmentStats.has('200>300'), false);
  // seq1->seq2（通過済み区間）に空間プローブが登録され、次便に波及すること
  assert.equal(analysis.segmentStats.has('100>200'), true);

  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '300_1' },
    analysis
  );
  assert.ok(pred.predictedAddedSecs >= 150, `通過済み空間プローブで波及遅延が算出されること (actual=${pred.predictedAddedSecs})`);
  assert.equal(pred.confidence, 'medium');
});

test('セッション内の連続スナップショット前進実測差分（observed Δ）と便ごと最新集約が正しく動作する', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const t1 = Date.UTC(2026, 11, 22, 1, 10, 0);
  const t2 = Date.UTC(2026, 11, 22, 1, 16, 0);

  predictor.analyzeSnapshot({
    ok: true, isStale: false, feedTimestampMs: t1, fetchedAtMs: t1,
    tripUpdates: [
      { tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED', timestampMs: t1, stopTimeUpdates: [{ stopSequence: 3, stopId: '300_1', departureDelay: 0 }] },
      { tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED', timestampMs: t1, stopTimeUpdates: [{ stopSequence: 3, stopId: '300_1', departureDelay: 0 }] }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 3, stopId: '300_1', currentStatus: 'STOPPED_AT', timestampMs: t1 },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 3, stopId: '300_1', currentStatus: 'STOPPED_AT', timestampMs: t1 }
    ],
    alerts: []
  }, t1);

  const analysis2 = predictor.analyzeSnapshot({
    ok: true, isStale: false, feedTimestampMs: t2, fetchedAtMs: t2,
    tripUpdates: [
      { tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED', timestampMs: t2, stopTimeUpdates: [{ stopSequence: 4, stopId: '400_1', departureDelay: 240 }] },
      { tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED', timestampMs: t2, stopTimeUpdates: [{ stopSequence: 4, stopId: '400_1', departureDelay: 240 }] }
    ],
    vehicles: [
      { tripId: 'T_PROBE_1', routeId: 'R1', currentStopSequence: 4, stopId: '400_1', currentStatus: 'STOPPED_AT', timestampMs: t2 },
      { tripId: 'T_PROBE_2', routeId: 'R2', currentStopSequence: 4, stopId: '400_1', currentStatus: 'STOPPED_AT', timestampMs: t2 }
    ],
    alerts: []
  }, t2);

  const pred = predictor.predictForTripRequest(
    { tripId: 'T_NEXT_BUS', boardStopId: '100_1', alightStopId: '400_1' },
    analysis2
  );
  assert.ok(pred.rideAddedDelaySecs >= 120, `乗車区間(県民会館前→島根大学前)の混雑による追加所要時間が算出されること (actual=${pred.rideAddedDelaySecs})`);
  assert.match(pred.rideCongestionReason, /通過実測混雑/);
});

test('SKIPPED停留所・深夜25時跨ぎstartDate・エンティティ鮮度切れ・極端遅延クランプを正しく処理する（M-1）', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  // 2026-12-23 01:15 JST (= 2026-12-22 16:15 UTC)。運行日 startDate="20261222" の 25:10 便が 5分遅れ(25:15 = 01:15 JST)
  const lateNightNowMs = Date.UTC(2026, 11, 22, 16, 15, 0);
  const depEpochSecs = Math.floor(lateNightNowMs / 1000); // 25:15:00 JST

  const analysis = predictor.analyzeSnapshot({
    ok: true, isStale: false, feedTimestampMs: lateNightNowMs, fetchedAtMs: lateNightNowMs,
    tripUpdates: [
      {
        tripId: 'T_LATE_NIGHT', routeId: 'R5', startDate: '20261222',
        scheduleRelationship: 'SCHEDULED', timestampMs: lateNightNowMs,
        stopTimeUpdates: [
          // departureDelay 無し・departureTime のみで startDate 基準逆算を検証
          { stopSequence: 1, stopId: '100_1', departureTime: depEpochSecs, scheduleRelationship: 'SCHEDULED' },
          // seq2 は通過（SKIPPED）
          { stopSequence: 2, stopId: '200_1', scheduleRelationship: 'SKIPPED' }
        ]
      },
      {
        // 6分以上古いエンティティ（GPS途絶など）→ 除外されるべき
        tripId: 'T_PROBE_1', routeId: 'R1', scheduleRelationship: 'SCHEDULED',
        timestampMs: lateNightNowMs - 7 * 60 * 1000,
        stopTimeUpdates: [{ stopSequence: 1, stopId: '100_1', departureDelay: 600 }]
      },
      {
        // +120分の極端遅延 → +90分（5400秒）にクランプ＋isExtremeDelay: true
        tripId: 'T_PROBE_2', routeId: 'R2', scheduleRelationship: 'SCHEDULED',
        timestampMs: lateNightNowMs,
        stopTimeUpdates: [{ stopSequence: 1, stopId: '100_1', departureDelay: 7200 }]
      }
    ],
    vehicles: [],
    alerts: []
  }, lateNightNowMs);

  // 深夜跨ぎ便の遅延逆算 = +300秒（5分遅れ）
  const latePred1 = predictor.predictForTripRequest({ tripId: 'T_LATE_NIGHT', boardStopId: '100_1' }, analysis);
  assert.equal(latePred1.officialDelaySecs, 300);
  assert.equal(latePred1.isSkipped, false);

  // SKIPPED 停留所
  const latePred2 = predictor.predictForTripRequest({ tripId: 'T_LATE_NIGHT', boardStopId: '200_1' }, analysis);
  assert.equal(latePred2.isSkipped, true);
  assert.equal(latePred2.officialDelaySecs, null);

  // 古いエンティティは除外されていること
  assert.equal(analysis.activeTrips.has('T_PROBE_1'), false);

  // 極端遅延は5400秒にクランプ＋isExtremeDelay: true
  const extremePred = predictor.predictForTripRequest({ tripId: 'T_PROBE_2', boardStopId: '100_1' }, analysis);
  assert.equal(extremePred.officialDelaySecs, 5400);
  assert.equal(extremePred.isExtremeDelay, true);
});

test('運休便および鮮度切れスナップショットでは誤った予測を行わない', () => {
  const staticIndex = createMockStaticIndex();
  const predictor = createCongestionPredictor(staticIndex);
  const nowMs = Date.UTC(2026, 11, 22, 1, 20, 0);

  const staleAnalysis = predictor.analyzeSnapshot({ ok: true, isStale: true, feedTimestampMs: nowMs - 900000 }, nowMs);
  assert.equal(staleAnalysis.ok, false);
  assert.equal(staleAnalysis.hotspots.length, 0);

  const canceledAnalysis = predictor.analyzeSnapshot({
    ok: true, isStale: false, feedTimestampMs: nowMs, fetchedAtMs: nowMs,
    tripUpdates: [
      { tripId: 'T_NEXT_BUS', routeId: 'R4', scheduleRelationship: 'CANCELED', timestampMs: nowMs, stopTimeUpdates: [] }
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
  const nearest = index.findNearestStopBase(35.4640, 133.0630, 500);
  assert.ok(nearest && nearest.baseId, '松江駅付近の座標から最寄り停留所ベースIDが解決できること');
});
