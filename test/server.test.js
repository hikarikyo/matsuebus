/**
 * Cloud Run 対応サーバー・認証防御・XFF偽装耐性・ODPT部分障害＆ネガティブキャッシュ・ETag/304 の結合テスト
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const zlib = require('zlib');
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');

const {
  createAppServer,
  getClientIp,
  isHttpsRequest,
  acceptsGzip,
  validateStartupSecurityMode
} = require('../server');
const {
  createOdptRtClient,
  sanitizeSecret,
  assertAllowedOdptUrl,
  normalizeTripUpdates
} = require('../lib/odpt-rt-client');
const { buildStaticIndex } = require('../lib/gtfs-static');

/**
 * テストサーバーへ HTTP リクエストを送信するヘルパー
 */
function httpRequest(port, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: options.method || 'GET',
      headers: options.headers || {}
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer: rawBuf,
          text: rawBuf.toString('utf8')
        });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * Protobuf の FeedMessage バイナリを生成するヘルパー
 */
function encodeFeed(obj) {
  const FeedMessage = GtfsRealtimeBindings.transit_realtime.FeedMessage;
  return Buffer.from(FeedMessage.encode(FeedMessage.create(obj)).finish());
}

test('XFF末尾基準の実IP・HTTPS判定・Accept-Encoding・Fail-Closed起動検証が正しく動作する（H-3, H-4）', () => {
  // 先頭を偽装されても後ろから実IPを取得する
  assert.equal(getClientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' } }, 1), '203.0.113.9');
  assert.equal(getClientIp({ headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.9, 10.0.0.1' } }, 2), '203.0.113.9');

  // x-forwarded-proto の先頭に http を偽装されても末尾の https を信頼する
  assert.equal(isHttpsRequest({ headers: { 'x-forwarded-proto': 'http, https' } }), true);
  assert.equal(isHttpsRequest({ headers: { 'x-forwarded-proto': 'https, http' } }), false);

  // Accept-Encoding: gzip;q=0 を拒否できる
  assert.equal(acceptsGzip('gzip, deflate'), true);
  assert.equal(acceptsGzip('gzip;q=0'), false);

  // 本番モードは認証設定無しでは Fail-Closed
  assert.equal(validateStartupSecurityMode({ NODE_ENV: 'production' }).ok, false);
  assert.equal(validateStartupSecurityMode({ NODE_ENV: 'production', EXPECT_IAP: '1' }).ok, true);
  assert.equal(validateStartupSecurityMode({ NODE_ENV: 'production', APP_ACCESS_KEY: 'long-random-pass' }).ok, true);
  assert.equal(validateStartupSecurityMode({ NODE_ENV: 'production', ALLOW_PUBLIC_MODE: '1' }).ok, true);
  assert.equal(validateStartupSecurityMode({ NODE_ENV: 'development' }).ok, true);

  // ODPT URL ホワイトリスト（httpや外部ホストを拒否）
  assert.doesNotThrow(() => assertAllowedOdptUrl('https://api.odpt.org/api/v4/gtfs/realtime/test'));
  assert.throws(() => assertAllowedOdptUrl('http://api.odpt.org/api/v4/gtfs/realtime/test'));
  assert.throws(() => assertAllowedOdptUrl('https://evil.example.com/steal'));
});

test('StopTimeUpdateのscheduleRelationshipがSKIPPED(1)として正しく正規化される（M-1）', () => {
  const buf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: 1766366400 },
    entity: [{
      id: 'e1',
      tripUpdate: {
        trip: { tripId: 'T1', scheduleRelationship: 0 },
        stopTimeUpdate: [{ stopSequence: 2, stopId: '200_1', scheduleRelationship: 1 }]
      }
    }]
  });
  const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buf);
  const norm = normalizeTripUpdates(feed);
  assert.equal(norm.tripUpdates[0].stopTimeUpdates[0].scheduleRelationship, 'SKIPPED');
});

test('ODPTクライアント：部分障害(degraded)・ネガティブキャッシュ・指数バックオフ・Single-flight（H-1, H-2）', async () => {
  let fetchCount = 0;
  let currentNow = 1766366400000;
  const fakeToken = 'SUPER_SECRET_TOKEN_XYZ';
  let mode = 'all_ok';

  const makeEmptyFeed = (ts) => encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: ts },
    entity: []
  });

  const client = createOdptRtClient({
    accessToken: fakeToken,
    cacheTtlMs: 30000,
    nowFn: () => currentNow,
    fetchBuffer: async (url) => {
      assert.ok(url.includes(fakeToken));
      fetchCount += 1;
      await new Promise(r => setTimeout(r, 10));
      if (mode === 'all_fail') throw new Error(`HTTP 503 for ${url}`);
      if (mode === 'tu_fail' && url.includes('trip_update')) throw new Error('TripUpdate down');
      return makeEmptyFeed(Math.floor(currentNow / 1000));
    }
  });

  // 1. 同時3並列 → Single-flight 合流で3フィード×1回のみ
  const [r1, r2, r3] = await Promise.all([client.getSnapshot(), client.getSnapshot(), client.getSnapshot()]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(fetchCount, 3);

  // 2. TripUpdates のみ失敗（部分障害）→ degraded.tripUpdate === true が正確に返る
  currentNow += 40000;
  mode = 'tu_fail';
  const rDegraded = await client.getSnapshot();
  assert.equal(rDegraded.ok, true);
  assert.equal(rDegraded.degraded.tripUpdate, true);
  assert.equal(rDegraded.degraded.vehicle, false);
  assert.equal(fetchCount, 6);

  // 3. 全失敗 → ネガティブキャッシュ（指数バックオフ15秒）で再アクセスを抑止
  currentNow += 40000;
  mode = 'all_fail';
  const rFail1 = await client.getSnapshot();
  assert.equal(rFail1.ok, false);
  assert.equal(rFail1.isStale, true);
  assert.equal(fetchCount, 9);

  // 5秒後に再要求してもバックオフ中のため ODPT へアクセスしない
  currentNow += 5000;
  const rFail2 = await client.getSnapshot(true);
  assert.equal(rFail2.fromNegativeCache, true);
  assert.equal(fetchCount, 9, 'ネガティブキャッシュ期間中は再取得しないこと');

  // トークンマスク検証
  const masked = sanitizeSecret(`Error fetching https://api.odpt.org/x?acl:consumerKey=${fakeToken}&foo=1`);
  assert.ok(!masked.includes(fakeToken));
  assert.ok(masked.includes('acl:consumerKey=***'));
});

test('アクセス制御・XFF偽装耐性レート制限・APIレート制限・ETag/304・EXPECT_IAP・エンドツーエンド動作', async () => {
  const nowMs = Date.UTC(2026, 11, 22, 1, 15, 0);
  const nowSecs = Math.floor(nowMs / 1000);

  const mockStaticIndex = buildStaticIndex({
    feed_info: { start_date: '20261101', end_date: '20270131', version: 'test' },
    agency: { A1: '松江市交通局' },
    stops: [
      { stop_id: '100_1', stop_name: '松江駅', stop_lat: '35.4640', stop_lon: '133.0630' },
      { stop_id: '200_1', stop_name: '大橋南詰', stop_lat: '35.4680', stop_lon: '133.0580' },
      { stop_id: '300_1', stop_name: '県民会館前', stop_lat: '35.4720', stop_lon: '133.0540' }
    ],
    routes: {
      R1: { route_short_name: '10', route_long_name: '【北循環】', agency_id: 'A1' },
      R2: { route_short_name: '20', route_long_name: '【大学線】', agency_id: 'A1' }
    },
    trips: {
      T_A: { route_id: 'R1', service_id: 'S1', trip_headsign: '県民会館前' },
      T_B: { route_id: 'R2', service_id: 'S1', trip_headsign: '県民会館前' }
    },
    stop_times: [
      { trip_id: 'T_A', stop_id: '100_1', stop_sequence: '1', arrival_time: '10:00:00', departure_time: '10:00:00', departure_secs: 36000 },
      { trip_id: 'T_A', stop_id: '200_1', stop_sequence: '2', arrival_time: '10:05:00', departure_time: '10:05:00', departure_secs: 36300 },
      { trip_id: 'T_A', stop_id: '300_1', stop_sequence: '3', arrival_time: '10:10:00', departure_time: '10:10:00', departure_secs: 36600 },
      { trip_id: 'T_B', stop_id: '100_1', stop_sequence: '1', arrival_time: '10:10:00', departure_time: '10:10:00', departure_secs: 36600 },
      { trip_id: 'T_B', stop_id: '200_1', stop_sequence: '2', arrival_time: '10:15:00', departure_time: '10:15:00', departure_secs: 36900 },
      { trip_id: 'T_B', stop_id: '300_1', stop_sequence: '3', arrival_time: '10:20:00', departure_time: '10:20:00', departure_secs: 37200 }
    ]
  });

  const tripUpdateBuf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: nowSecs },
    entity: [{
      id: 'tu1',
      tripUpdate: {
        trip: { tripId: 'T_A', routeId: 'R1' },
        timestamp: nowSecs,
        stopTimeUpdate: [
          { stopSequence: 1, stopId: '100_1', departure: { delay: 0 } },
          { stopSequence: 2, stopId: '200_1', departure: { delay: 240 } }
        ]
      }
    }]
  });
  const vehicleBuf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: nowSecs },
    entity: [{
      id: 'v1',
      vehicle: {
        trip: { tripId: 'T_A', routeId: 'R1' },
        currentStopSequence: 2,
        stopId: '200_1',
        currentStatus: 1,
        timestamp: nowSecs
      }
    }]
  });
  const alertBuf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: nowSecs },
    entity: [{
      id: 'al1',
      alert: {
        headerText: { translation: [{ language: 'ja', text: '強風による一部遅延のお知らせ' }] },
        descriptionText: { translation: [{ language: 'ja', text: '松江大橋付近で遅れが発生しています。' }] },
        url: { translation: [{ language: 'ja', text: 'https://matsue-bus.jp/notice' }] }
      }
    }]
  });

  const rtClient = createOdptRtClient({
    accessToken: 'dummy-token',
    nowFn: () => nowMs,
    fetchBuffer: async (url) => {
      if (url.includes('trip_update')) return tripUpdateBuf;
      if (url.includes('vehicle')) return vehicleBuf;
      return alertBuf;
    }
  });

  const server = createAppServer({
    staticIndex: mockStaticIndex,
    rtClient,
    appAccessKey: 'matsue-very-long-secret-passcode-2026',
    appSessionSecret: 'independent-session-signing-secret',
    authDelayFn: async () => {},
    apiMaxPerIpPerMin: 2,
    prewarmStatic: false,
    nowFn: () => nowMs
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. XFF先頭を毎回偽装しても、末尾の実IPが同じなら10回失敗でレート制限にかかる（H-4）
    for (let i = 0; i < 10; i++) {
      const failRes = await httpRequest(port, '/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-For': `10.0.0.${i}, 198.51.100.42`
        },
        body: 'passcode=wrong'
      });
      assert.equal(failRes.status, 303);
      assert.equal(failRes.headers.location, '/login?error=invalid');
    }
    const blockedRes = await httpRequest(port, '/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-For': '10.0.0.99, 198.51.100.42'
      },
      body: 'passcode=wrong'
    });
    assert.equal(blockedRes.headers.location, '/login?error=rate', 'XFF偽装でも実IPでレート制限されること');

    // 2. 別実IPから正パスコードでログイン（X-Forwarded-Proto 末尾が https なら Secure 付与）
    const okLogin = await httpRequest(port, '/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-For': '10.1.1.1, 203.0.113.77',
        'X-Forwarded-Proto': 'http, https'
      },
      body: 'passcode=matsue-very-long-secret-passcode-2026'
    });
    assert.equal(okLogin.status, 303);
    const setCookie = okLogin.headers['set-cookie']?.[0] || '';
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('Secure'), '末尾XFPがhttpsならSecure属性が付与されること');
    const cookiePair = setCookie.split(';')[0];

    // 3. 静的配信：ETag + If-None-Match で 304 Not Modified、CSP 付与（M-3, M-4）
    const indexRes = await httpRequest(port, '/', {
      headers: { Cookie: cookiePair, 'Accept-Encoding': 'gzip' }
    });
    assert.equal(indexRes.status, 200);
    assert.ok(indexRes.headers.etag);
    assert.ok(indexRes.headers['content-security-policy']);
    const htmlBody = indexRes.headers['content-encoding'] === 'gzip'
      ? zlib.gunzipSync(indexRes.buffer).toString('utf8')
      : indexRes.text;
    assert.ok(htmlBody.includes('松江・出雲バスナビ'));

    const res304 = await httpRequest(port, '/', {
      headers: { Cookie: cookiePair, 'If-None-Match': indexRes.headers.etag }
    });
    assert.equal(res304.status, 304);

    // 4. GTFS-RT クエリ：公式遅延・現在地・独自混雑予測・アラートURL・degraded が返り、3回目は 429 レート制限
    const queryOpts = {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'X-Forwarded-For': '203.0.113.77'
      },
      body: JSON.stringify({
        tripRequests: [
          { tripId: 'T_A', boardStopId: '200_1' },
          { tripId: 'T_B', boardStopId: '300_1' }
        ]
      })
    };
    const rtRes1 = await httpRequest(port, '/api/gtfs-rt/query', queryOpts);
    assert.equal(rtRes1.status, 200);
    const rtJson = JSON.parse(rtRes1.text);
    assert.equal(rtJson.ok, true);
    assert.equal(rtJson.activeBusCount, 1);
    assert.deepEqual(rtJson.degraded, { tripUpdate: false, vehicle: false, alert: false });
    assert.equal(rtJson.alerts[0].url, 'https://matsue-bus.jp/notice');
    assert.equal(rtJson.trips['T_A|200_1'].officialDelaySecs, 240);
    assert.ok(rtJson.trips['T_B|300_1'].predictedAddedSecs >= 60);

    const rtRes2 = await httpRequest(port, '/api/gtfs-rt/query', queryOpts);
    assert.equal(rtRes2.status, 200);
    const rtRes3 = await httpRequest(port, '/api/gtfs-rt/query', queryOpts);
    assert.equal(rtRes3.status, 429, 'APIレート制限超過で429が返ること');
    assert.ok(rtRes3.headers['retry-after']);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('EXPECT_IAP=1 指定時はIAPヘッダ無しのアクセスを403で拒否する（H-3）', async () => {
  const server = createAppServer({
    staticIndex: buildStaticIndex({ stops: [], routes: {}, trips: {}, stop_times: [] }),
    expectIap: true,
    prewarmStatic: false
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // /healthz は許可
    const h = await httpRequest(port, '/healthz');
    assert.equal(h.status, 200);

    // IAP ヘッダ無しは 403
    const denied = await httpRequest(port, '/api/config');
    assert.equal(denied.status, 403);

    // IAP ヘッダ有りなら 200
    const allowed = await httpRequest(port, '/api/config', {
      headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:user@example.com' }
    });
    assert.equal(allowed.status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
