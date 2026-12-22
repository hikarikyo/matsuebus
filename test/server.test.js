/**
 * Cloud Run 対応サーバー・アクセス認証・ODPTキャッシュ・再配布防止の結合テスト
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const zlib = require('zlib');
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');

const { createAppServer } = require('../server');
const { createOdptRtClient, sanitizeSecret } = require('../lib/odpt-rt-client');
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

test('ODPT クライアントは30秒キャッシュ・同時リクエスト合流・トークン非漏洩を保証する', async () => {
  let fetchCount = 0;
  let currentNow = 1766366400000;
  const fakeToken = 'SUPER_SECRET_TOKEN_XYZ';

  const tuBuf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: Math.floor(currentNow / 1000) },
    entity: []
  });

  const client = createOdptRtClient({
    accessToken: fakeToken,
    cacheTtlMs: 30000,
    nowFn: () => currentNow,
    fetchBuffer: async (url) => {
      assert.ok(url.includes(fakeToken), 'リクエストURLにトークンが付与されること');
      fetchCount += 1;
      await new Promise(r => setTimeout(r, 20));
      return tuBuf;
    }
  });

  // 同時3並列呼び出し → Single-flight により ODPT へのアクセスは3フィード×1回 = 3回のみ
  const [r1, r2, r3] = await Promise.all([
    client.getSnapshot(),
    client.getSnapshot(),
    client.getSnapshot()
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(fetchCount, 3, '同時3リクエストが1回のODPT取得（3フィード）に合流すること');

  // 10秒後の再呼び出し → メモリキャッシュヒットで追加アクセス0回
  currentNow += 10000;
  const r4 = await client.getSnapshot();
  assert.equal(r4.fromCache, true);
  assert.equal(fetchCount, 3, 'TTL内はODPTへ再アクセスしないこと');

  // トークンマスク検証
  const masked = sanitizeSecret(`Error fetching https://api.odpt.org/x?acl:consumerKey=${fakeToken}&foo=1`);
  assert.ok(!masked.includes(fakeToken), 'エラー文字列に実トークンが含まれないこと');
  assert.ok(masked.includes('acl:consumerKey=***'));
});

test('アクセス制御（APP_ACCESS_KEY）・再配布防止・静的配信ホワイトリスト・GTFS-RTエンドツーエンド動作', async () => {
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

  // Protobuf バイナリを実エンコードしてモック ODPT レスポンスを構成
  const tripUpdateBuf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: nowSecs },
    entity: [
      {
        id: 'tu1',
        tripUpdate: {
          trip: { tripId: 'T_A', routeId: 'R1' },
          stopTimeUpdate: [
            { stopSequence: 1, stopId: '100_1', departure: { delay: 0 } },
            { stopSequence: 2, stopId: '200_1', departure: { delay: 240 } }
          ]
        }
      }
    ]
  });
  const vehicleBuf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: nowSecs },
    entity: [
      {
        id: 'v1',
        vehicle: {
          trip: { tripId: 'T_A', routeId: 'R1' },
          currentStopSequence: 2,
          stopId: '200_1',
          currentStatus: 1,
          timestamp: nowSecs
        }
      }
    ]
  });
  const alertBuf = encodeFeed({
    header: { gtfsRealtimeVersion: '2.0', timestamp: nowSecs },
    entity: [
      {
        id: 'al1',
        alert: {
          headerText: { translation: [{ language: 'ja', text: '強風による一部遅延のお知らせ' }] },
          descriptionText: { translation: [{ language: 'ja', text: '松江大橋付近で遅れが発生しています。' }] }
        }
      }
    ]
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
    appAccessKey: 'matsue-secret-2026',
    nowFn: () => nowMs
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. ヘルスチェックは認証不要
    const health = await httpRequest(port, '/healthz');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).ok, true);

    // 2. 未認証アクセスは保護される
    const unauthPage = await httpRequest(port, '/');
    assert.equal(unauthPage.status, 302);
    assert.equal(unauthPage.headers.location, '/login');

    const unauthApi = await httpRequest(port, '/api/gtfs-rt/query', { method: 'POST', body: '{}' });
    assert.equal(unauthApi.status, 401);

    // 3. 誤パスコードは拒否される
    const badLogin = await httpRequest(port, '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'passcode=wrong'
    });
    assert.equal(badLogin.status, 303);
    assert.equal(badLogin.headers.location, '/login?error=invalid');

    // 4. 正パスコードで HttpOnly セッション Cookie を取得
    const okLogin = await httpRequest(port, '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'passcode=matsue-secret-2026'
    });
    assert.equal(okLogin.status, 303);
    const setCookie = okLogin.headers['set-cookie']?.[0] || '';
    assert.ok(setCookie.includes('HttpOnly'), 'セッションCookieにHttpOnlyが付与されること');
    const cookiePair = setCookie.split(';')[0];

    // 5. 認証後は静的ファイル（gzip対応）が配信され、機密ファイル（server.js / .env等）は 404
    const indexRes = await httpRequest(port, '/', {
      headers: { Cookie: cookiePair, 'Accept-Encoding': 'gzip' }
    });
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.vary, 'Accept-Encoding');
    const htmlBody = indexRes.headers['content-encoding'] === 'gzip'
      ? zlib.gunzipSync(indexRes.buffer).toString('utf8')
      : indexRes.text;
    assert.ok(htmlBody.includes('松江・出雲バスナビ'));

    const secretFile = await httpRequest(port, '/server.js', { headers: { Cookie: cookiePair } });
    assert.equal(secretFile.status, 404, 'サーバーソースコードは配信されないこと');

    // 6. クロスオリジン（再配布悪用）からの API 呼び出しは 403 で拒否
    const crossRes = await httpRequest(port, '/api/gtfs-rt/query', {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site'
      },
      body: JSON.stringify({ tripRequests: [] })
    });
    assert.equal(crossRes.status, 403);

    // 7. 同一オリジンからの GTFS-RT クエリで公式遅延・現在地・独自混雑予測・アラートが返る
    const rtRes = await httpRequest(port, '/api/gtfs-rt/query', {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin'
      },
      body: JSON.stringify({
        tripRequests: [
          { tripId: 'T_A', boardStopId: '200_1' },
          { tripId: 'T_B', boardStopId: '300_1' }
        ]
      })
    });
    assert.equal(rtRes.status, 200);
    const rtJson = JSON.parse(rtRes.text);
    assert.equal(rtJson.ok, true);
    assert.equal(rtJson.alerts.length, 1);
    assert.match(rtJson.alerts[0].headerText, /強風/);

    // T_A: 公式遅延 +240s & 大橋南詰 停車中
    const tripA = rtJson.trips['T_A|200_1'];
    assert.ok(tripA);
    assert.equal(tripA.officialDelaySecs, 240);
    assert.equal(tripA.vehicle.stopName, '大橋南詰');
    assert.equal(tripA.vehicle.statusLabel, '停車中');

    // T_B: 自身は未運行だが、前方区間（松江駅→大橋南詰）の T_A 遅延増分(+240s)から独自混雑予測が算出される
    const tripB = rtJson.trips['T_B|300_1'];
    assert.ok(tripB, '未運行の次便 T_B に対して混雑予測が返ること');
    assert.ok(tripB.predictedDelaySecs >= 60, `予測遅延が算出されること (actual=${tripB.predictedDelaySecs})`);
    assert.match(tripB.congestionReason, /松江駅→大橋南詰/);

    // 8. ログアウト後は Cookie が無効化されるヘッダが返ること
    const logoutRes = await httpRequest(port, '/auth/logout', {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Sec-Fetch-Site': 'same-origin' }
    });
    assert.equal(logoutRes.status, 303);
    assert.ok((logoutRes.headers['set-cookie']?.[0] || '').includes('Max-Age=0'));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
