/**
 * 松江市交通局オープンデータページから最新のGTFS-JPデータを取得し、
 * アプリケーション用の事前パース済みデータ (gtfs_data.js) を生成するスクリプト。
 *
 * 使い方:
 *   node scripts/update-gtfs.js               # Webから現行有効な最新ZIPを自動検出・ダウンロードして更新
 *   node scripts/update-gtfs.js --if-expired  # 現行データの有効期間 (end_date) が切れている場合のみ外部アクセスして更新
 *   node scripts/update-gtfs.js --check       # 更新の有無のみを確認（ファイルは書き換えない）
 *   node scripts/update-gtfs.js --latest      # 未来の先行公開ダイヤも含めて最上位のZIPを取得
 *   node scripts/update-gtfs.js --force       # feed_info が同一でも強制的に再生成
 *   node scripts/update-gtfs.js <展開済フォルダ> # 指定したローカル展開済みGTFSフォルダから生成
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');

const OPENDATA_PAGE_URL = 'https://matsue-bus.jp/opendata';
const ALLOWED_GTFS_HOSTS = new Set([
  'matsue-bus.jp',
  'www.matsue-bus.jp',
  'matsuekk.rgr.jp'
]);
const EXPIRY_LEAD_DAYS = 14; // 有効期限の14日前から前倒し確認を開始
const USER_AGENT = 'MatsueBusNav-GTFS-Updater/1.1 (+https://github.com/hikarikyo/matsuebus)';
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_JS_PATH = path.join(ROOT_DIR, 'gtfs_data.js');
const INDEX_HTML_PATH = path.join(ROOT_DIR, 'index.html');
const SW_JS_PATH = path.join(ROOT_DIR, 'sw.js');
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 30000;

/**
 * 取得先URLが許可された松江市公式ドメインかつ HTTPS であることを検証する
 * @param {string} rawUrl 検証対象URL
 */
function assertAllowedGtfsUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`HTTPS 以外のURLへのアクセスを拒否しました (${rawUrl})`);
  }
  if (!ALLOWED_GTFS_HOSTS.has(parsed.hostname)) {
    throw new Error(`許可されていないホストからの取得を拒否しました (${parsed.hostname})`);
  }
}

/**
 * 指定されたURLからバイナリまたはテキストを取得する（許可ホスト検証・リダイレクト・タイムアウト対応）
 * @param {string} url 取得先URL
 * @param {number} redirectCount 現在のリダイレクト回数
 * @returns {Promise<{ buffer: Buffer, headers: object }>} レスポンスバッファとヘッダ
 */
function fetchWithHeaders(url, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > MAX_REDIRECTS) {
      reject(new Error(`リダイレクト回数が上限を超えました (${url})`));
      return;
    }
    try {
      assertAllowedGtfsUrl(url);
    } catch (err) {
      reject(err);
      return;
    }
    const client = https;
    const req = client.get(url, { headers: { 'User-Agent': USER_AGENT } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const redirectUrl = new URL(res.headers.location, url).toString();
        resolve(fetchWithHeaders(redirectUrl, redirectCount + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTPエラー: ${res.statusCode} (${url})`));
        return;
      }
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ buffer: Buffer.concat(chunks), headers: res.headers }));
      res.on('error', reject);
    });
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`タイムアウトしました (${url})`));
    });
    req.on('error', reject);
  });
}

/**
 * 指定されたURLに HEAD リクエストを送り、更新確認用ヘッダのみを取得する
 * @param {string} url 確認先URL
 * @param {number} redirectCount 現在のリダイレクト回数
 * @returns {Promise<object | null>} レスポンスヘッダ（HEAD非対応時はnull）
 */
function fetchHeadHeaders(url, redirectCount = 0) {
  return new Promise((resolve) => {
    if (redirectCount > MAX_REDIRECTS) {
      resolve(null);
      return;
    }
    try {
      assertAllowedGtfsUrl(url);
    } catch {
      resolve(null);
      return;
    }
    const req = https.request(url, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT } }, (res) => {
      res.resume();
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const redirectUrl = new URL(res.headers.location, url).toString();
        resolve(fetchHeadHeaders(redirectUrl, redirectCount + 1));
        return;
      }
      if (res.statusCode !== 200) {
        resolve(null);
        return;
      }
      resolve(res.headers);
    });
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * 日本時間 (JST) の本日＋指定日数の日付を YYYYMMDD 形式で取得する
 * @param {number} offsetDays 加算日数
 * @returns {string}
 */
function getTodayJstYmd(offsetDays = 0) {
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 86400000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * リンクラベルから改正日 (YYYYMMDD) を抽出する
 * @param {string} label リンク文字列（例: 2026年11月1日改正データ）
 * @returns {string|null}
 */
function parseEffectiveDateFromLabel(label) {
  const m = String(label || '').match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (!m) return null;
  return `${m[1]}${m[2].padStart(2, '0')}${m[3].padStart(2, '0')}`;
}

/**
 * 既存の gtfs_data.js から現在の feed_info を読み取る
 * @returns {{ start_date?: string, end_date?: string, version?: string } | null}
 */
function readCurrentFeedInfo() {
  if (!fs.existsSync(OUTPUT_JS_PATH)) return null;
  try {
    const head = fs.readFileSync(OUTPUT_JS_PATH, 'utf8').slice(0, 512);
    const m = head.match(/"feed_info":(\{[^}]*\})/);
    if (!m) return null;
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/**
 * 松江市交通局オープンデータページから最新のGTFS ZIPファイルのURLとラベルを抽出する
 * @param {boolean} allowFuture 未来の先行公開ダイヤも対象にするか
 * @returns {Promise<{ zipUrl: string, label: string, effectiveDate: string | null }>}
 */
async function findLatestGtfsZipUrl(allowFuture = false) {
  const { buffer } = await fetchWithHeaders(OPENDATA_PAGE_URL);
  const html = buffer.toString('utf8');
  // 公開先ドメインが matsue-bus.jp / matsuekk.rgr.jp 等に変更されても検出できるよう柔軟にマッチさせる
  const regex = /<a[^>]+href=["']((?:https?:\/\/[^"']+)?\/wp-content\/uploads\/[^"']+\.zip)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const candidates = [];
  let match;
  while ((match = regex.exec(html)) !== null) {
    const zipUrl = new URL(match[1].trim(), OPENDATA_PAGE_URL).toString();
    try {
      assertAllowedGtfsUrl(zipUrl);
    } catch {
      continue; // 許可ドメイン外のリンクは無視
    }
    const label = match[2].replace(/<[^>]+>/g, '').trim();
    const effectiveDate = parseEffectiveDateFromLabel(label);
    candidates.push({ zipUrl, label, effectiveDate });
  }
  if (candidates.length === 0) {
    throw new Error('オープンデータページからGTFS ZIPのリンクを検出できませんでした。');
  }

  const gtfsCandidates = candidates.filter(c => /改正|GTFS/i.test(c.label));
  const pool = gtfsCandidates.length > 0 ? gtfsCandidates : candidates;

  if (!allowFuture) {
    const todayJst = getTodayJstYmd();
    // すでに改正日を迎えているデータのうち最新のものを優先（先行公開の未来ダイヤで現行期間外になるのを防ぐ）
    const activeCandidates = pool
      .filter(c => c.effectiveDate && c.effectiveDate <= todayJst)
      .sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate));
    if (activeCandidates.length > 0) {
      return activeCandidates[0];
    }
  }

  return pool[0];
}

/**
 * 1行のCSV文字列をフィールド配列に分割する（ダブルクォート内のカンマに対応）
 * @param {string} line CSVの1行文字列
 * @returns {string[]} フィールド配列
 */
function splitCSVLine(line) {
  if (!line.includes('"')) {
    return line.split(',').map(col => col.trim());
  }
  const cols = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cols.push(current.trim());
  return cols;
}

/**
 * シンプルなCSVパーサー（BOM除去・行分割・クォート対応・ヘッダーマッピング）
 * @param {string} text CSV文字列
 * @returns {Array<Object<string, string>>} パース結果配列
 */
function parseCSV(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim() !== '');
  if (lines.length === 0) return [];
  const headers = splitCSVLine(lines[0]);
  return lines.slice(1).map(line => {
    const cols = splitCSVLine(line);
    const obj = {};
    headers.forEach((h, i) => {
      obj[h] = cols[i] || '';
    });
    return obj;
  });
}

/**
 * HH:MM:SS 形式の時刻文字列を0時からの経過秒数に変換する
 * @param {string} timeStr 時刻文字列
 * @returns {number} 経過秒数
 */
function parseTimeToSecs(timeStr) {
  if (!timeStr) return 0;
  const parts = timeStr.split(':').map(Number);
  return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
}

/**
 * 展開済みGTFSディレクトリからアプリケーション用のオブジェクトを構築する
 * @param {string} dir GTFSテキストファイル群が格納されたディレクトリパス
 * @returns {object} window.GTFS_DATA 用のオブジェクト
 */
function buildGTFSData(dir) {
  const data = {
    feed_info: {},
    agency: {},
    stops: [],
    routes: {},
    trips: {},
    calendar: {},
    calendar_dates: {},
    fares: {},
    stop_times: []
  };

  // feed_info.txt の読み込み
  if (fs.existsSync(path.join(dir, 'feed_info.txt'))) {
    const feeds = parseCSV(fs.readFileSync(path.join(dir, 'feed_info.txt'), 'utf8'));
    if (feeds.length > 0) {
      data.feed_info = {
        start_date: feeds[0].feed_start_date || '',
        end_date: feeds[0].feed_end_date || '',
        version: feeds[0].feed_version || ''
      };
    }
  }

  // agency.txt の読み込み
  if (fs.existsSync(path.join(dir, 'agency.txt'))) {
    parseCSV(fs.readFileSync(path.join(dir, 'agency.txt'), 'utf8')).forEach(a => {
      if (a.agency_id) data.agency[a.agency_id] = a.agency_name;
    });
  }

  // translations.txt からバス停のよみがなを抽出
  const kanaByFieldVal = {};
  const kanaByRecId = {};
  if (fs.existsSync(path.join(dir, 'translations.txt'))) {
    parseCSV(fs.readFileSync(path.join(dir, 'translations.txt'), 'utf8')).forEach(t => {
      if (t.table_name === 'stops' && t.field_name === 'stop_name' && t.language === 'ja-Hrkt') {
        if (t.field_value) kanaByFieldVal[t.field_value] = t.translation;
        if (t.record_id) kanaByRecId[t.record_id] = t.translation;
      }
    });
  }

  // stops.txt の読み込み
  parseCSV(fs.readFileSync(path.join(dir, 'stops.txt'), 'utf8')).forEach(s => {
    if (!s.stop_id) return;
    if (s.location_type && s.location_type !== '0') return;
    data.stops.push({
      stop_id: s.stop_id,
      stop_name: s.stop_name,
      stop_lat: s.stop_lat,
      stop_lon: s.stop_lon,
      stop_kana: kanaByRecId[s.stop_id] || kanaByFieldVal[s.stop_name] || ''
    });
  });

  // routes.txt の読み込み（公式バスロケURLも含める）
  parseCSV(fs.readFileSync(path.join(dir, 'routes.txt'), 'utf8')).forEach(r => {
    if (!r.route_id) return;
    const routeEntry = {
      route_short_name: r.route_short_name,
      route_long_name: r.route_long_name,
      agency_id: r.agency_id
    };
    if (r.route_url) {
      routeEntry.route_url = r.route_url;
    }
    data.routes[r.route_id] = routeEntry;
  });

  // trips.txt の読み込み
  parseCSV(fs.readFileSync(path.join(dir, 'trips.txt'), 'utf8')).forEach(t => {
    if (!t.trip_id) return;
    data.trips[t.trip_id] = {
      route_id: t.route_id,
      service_id: t.service_id,
      trip_headsign: t.trip_headsign
    };
  });

  // calendar.txt の読み込み
  if (fs.existsSync(path.join(dir, 'calendar.txt'))) {
    parseCSV(fs.readFileSync(path.join(dir, 'calendar.txt'), 'utf8')).forEach(c => {
      if (!c.service_id) return;
      data.calendar[c.service_id] = {
        monday: c.monday,
        tuesday: c.tuesday,
        wednesday: c.wednesday,
        thursday: c.thursday,
        friday: c.friday,
        saturday: c.saturday,
        sunday: c.sunday,
        start_date: c.start_date,
        end_date: c.end_date
      };
    });
  }

  // calendar_dates.txt の読み込み
  if (fs.existsSync(path.join(dir, 'calendar_dates.txt'))) {
    parseCSV(fs.readFileSync(path.join(dir, 'calendar_dates.txt'), 'utf8')).forEach(cd => {
      if (!cd.service_id || !cd.date) return;
      if (!data.calendar_dates[cd.service_id]) data.calendar_dates[cd.service_id] = {};
      data.calendar_dates[cd.service_id][cd.date] = cd.exception_type;
    });
  }

  // fare_attributes.txt と fare_rules.txt から停留所間運賃マップを構築
  if (fs.existsSync(path.join(dir, 'fare_attributes.txt')) && fs.existsSync(path.join(dir, 'fare_rules.txt'))) {
    const farePriceById = {};
    parseCSV(fs.readFileSync(path.join(dir, 'fare_attributes.txt'), 'utf8')).forEach(fa => {
      if (fa.fare_id && fa.price) {
        farePriceById[fa.fare_id] = parseInt(fa.price, 10);
      }
    });
    parseCSV(fs.readFileSync(path.join(dir, 'fare_rules.txt'), 'utf8')).forEach(fr => {
      const price = farePriceById[fr.fare_id];
      if (!price || !fr.origin_id || !fr.destination_id) return;
      const originBase = fr.origin_id.split('_')[0];
      const destBase = fr.destination_id.split('_')[0];
      data.fares[`${originBase}>${destBase}`] = price;
    });
  }

  // stop_times.txt の読み込み
  parseCSV(fs.readFileSync(path.join(dir, 'stop_times.txt'), 'utf8')).forEach(st => {
    if (!st.trip_id) return;
    data.stop_times.push({
      trip_id: st.trip_id,
      arrival_time: st.arrival_time,
      departure_time: st.departure_time,
      stop_id: st.stop_id,
      stop_sequence: st.stop_sequence,
      departure_secs: parseTimeToSecs(st.departure_time)
    });
  });

  return data;
}

/**
 * ZIP内の全エントリパスを事前検証し、Zip Slip（展開先ディレクトリ外への書き込み）を防止する
 * @param {string} zipPath ZIPファイルのパス
 * @param {string} destDir 展開先ディレクトリ
 */
function verifyZipEntriesSafe(zipPath, destDir) {
  const resolvedDest = path.resolve(destDir) + path.sep;
  let entries = [];
  if (process.platform === 'win32') {
    const escapedZip = zipPath.replace(/'/g, "''");
    const out = execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead('${escapedZip}'); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }`
    ], { encoding: 'utf8' });
    entries = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } else {
    const out = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
    entries = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  }

  for (const entry of entries) {
    if (path.isAbsolute(entry) || /^[a-zA-Z]:/.test(entry)) {
      throw new Error(`危険な絶対パスを含むZIPエントリを検出しました: ${entry}`);
    }
    const targetPath = path.resolve(destDir, entry);
    if (!targetPath.startsWith(resolvedDest) && targetPath !== path.resolve(destDir)) {
      throw new Error(`展開先外への書き込みを試みるZIPエントリを検出しました: ${entry}`);
    }
  }
}

/**
 * 構築した GTFS データの最低限の妥当性（破損データ公開防止）を検証する
 * @param {object} gtfsData 構築済みデータ
 */
function validateGtfsData(gtfsData) {
  const stopCount = (gtfsData.stops || []).length;
  const routeCount = Object.keys(gtfsData.routes || {}).length;
  const tripCount = Object.keys(gtfsData.trips || {}).length;
  const stopTimeCount = (gtfsData.stop_times || []).length;

  if (stopCount < 100 || routeCount < 10 || tripCount < 500 || stopTimeCount < 5000) {
    throw new Error(
      `GTFSデータの件数が下限を満たしていません (stops=${stopCount}, routes=${routeCount}, trips=${tripCount}, stop_times=${stopTimeCount})`
    );
  }

  const start = gtfsData.feed_info?.start_date;
  const end = gtfsData.feed_info?.end_date;
  if (start && end && (!/^\d{8}$/.test(start) || !/^\d{8}$/.test(end) || start > end)) {
    throw new Error(`GTFSデータの有効期間が不正です (start=${start}, end=${end})`);
  }
}

/**
 * ZIPファイルを一時ディレクトリに安全に展開する（Zip Slip 事前検証付き）
 * @param {string} zipPath ZIPファイルのパス
 * @param {string} destDir 展開先ディレクトリ
 */
function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  verifyZipEntriesSafe(zipPath, destDir);
  if (process.platform === 'win32') {
    const escapedZip = zipPath.replace(/'/g, "''");
    const escapedDest = destDir.replace(/'/g, "''");
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Expand-Archive -Path '${escapedZip}' -DestinationPath '${escapedDest}' -Force`
    ]);
  } else {
    execFileSync('unzip', ['-o', '-q', zipPath, '-d', destDir]);
  }
}

/**
 * YYYYMMDD 文字列から「YYYY年M月D日」表記に変換する
 * @param {string} ymd 8桁の日付文字列
 * @returns {string} 日本語日付文字列
 */
function formatJapaneseDate(ymd) {
  if (!ymd || ymd.length !== 8) return '';
  const y = parseInt(ymd.substring(0, 4), 10);
  const m = parseInt(ymd.substring(4, 6), 10);
  const d = parseInt(ymd.substring(6, 8), 10);
  return `${y}年${m}月${d}日`;
}

/**
 * メイン実行処理
 */
async function main() {
  const args = process.argv.slice(2);
  const isCheckOnly = args.includes('--check');
  const ifExpiredOnly = args.includes('--if-expired');
  const allowFuture = args.includes('--latest');
  const forceWrite = args.includes('--force');
  const argPath = args.find(a => !a.startsWith('--'));

  let tempDir = null;
  let targetDir = null;
  let fetchedSourceMeta = null;

  try {
    const currentInfo = readCurrentFeedInfo();

    // --if-expired 指定時は、有効期限の14日前より前であれば外部サーバーへ一切アクセスせず終了する
    if (ifExpiredOnly && !forceWrite && currentInfo && currentInfo.end_date) {
      const todayJst = getTodayJstYmd(0);
      const checkThresholdYmd = getTodayJstYmd(EXPIRY_LEAD_DAYS);
      if (checkThresholdYmd <= currentInfo.end_date) {
        console.log(`現在のGTFSデータは有効期間内（〜${currentInfo.end_date}、本日: ${todayJst}、確認開始まで余裕あり）のため、外部確認をスキップしました。`);
        return;
      }
      console.log(`現在のGTFSデータの有効期間終了（${currentInfo.end_date}）が近いか終了しているため、最新データを確認します。`);
    }

    if (argPath && fs.existsSync(argPath) && fs.statSync(argPath).isDirectory()) {
      console.log(`ローカルディレクトリからGTFSを読み込みます: ${argPath}`);
      targetDir = argPath;
    } else {
      const { zipUrl, label, effectiveDate } = await findLatestGtfsZipUrl(allowFuture);
      console.log(`対象GTFSデータを検出しました: ${label} (${zipUrl})`);

      // ZIP本体をダウンロードする前に、URLおよびHEADヘッダで更新有無を軽量チェックする
      if (!forceWrite && currentInfo) {
        const isSameUrl = currentInfo.source_url && currentInfo.source_url === zipUrl;
        const isLegacySameDate = !currentInfo.source_url && effectiveDate && currentInfo.start_date === effectiveDate;

        if (isSameUrl || isLegacySameDate) {
          const headHeaders = await fetchHeadHeaders(zipUrl);
          const remoteEtag = headHeaders?.etag || '';
          const remoteLastMod = headHeaders?.['last-modified'] || '';

          const headerUnchanged =
            isLegacySameDate ||
            ((!currentInfo.source_etag || !remoteEtag || currentInfo.source_etag === remoteEtag) &&
             (!currentInfo.source_last_modified || !remoteLastMod || currentInfo.source_last_modified === remoteLastMod));

          if (headerUnchanged) {
            console.log(`変更なしのためZIPダウンロードをスキップしました (期間: ${currentInfo.start_date}〜${currentInfo.end_date})`);
            return;
          }
        }
      }

      if (isCheckOnly) {
        console.log('新しいGTFSデータの公開を検知しました（--check のためダウンロードはスキップします）。');
        console.log(`  現在: ${currentInfo ? `${currentInfo.version} (${currentInfo.start_date}〜${currentInfo.end_date})` : 'なし'}`);
        console.log(`  最新候補: ${label} (${zipUrl})`);
        return;
      }

      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matsue-gtfs-'));
      const zipPath = path.join(tempDir, 'gtfs.zip');
      const extractDir = path.join(tempDir, 'extracted');

      const { buffer: buf, headers: zipHeaders } = await fetchWithHeaders(zipUrl);
      fetchedSourceMeta = {
        source_url: zipUrl,
        source_etag: zipHeaders?.etag || '',
        source_last_modified: zipHeaders?.['last-modified'] || ''
      };
      fs.writeFileSync(zipPath, buf);
      extractZip(zipPath, extractDir);
      targetDir = extractDir;
    }

    const gtfsData = buildGTFSData(targetDir);
    validateGtfsData(gtfsData);
    if (fetchedSourceMeta) {
      gtfsData.feed_info = { ...gtfsData.feed_info, ...fetchedSourceMeta };
    }

    // 同一 version でも訂正ZIP再公開（source_url / ETag / Last-Modified の変化）があれば取り込む（M-5対策）
    const sourceMetaChanged = Boolean(
      fetchedSourceMeta &&
      currentInfo &&
      (
        (currentInfo.source_url && fetchedSourceMeta.source_url && currentInfo.source_url !== fetchedSourceMeta.source_url) ||
        (currentInfo.source_etag && fetchedSourceMeta.source_etag && currentInfo.source_etag !== fetchedSourceMeta.source_etag) ||
        (currentInfo.source_last_modified && fetchedSourceMeta.source_last_modified && currentInfo.source_last_modified !== fetchedSourceMeta.source_last_modified)
      )
    );

    const isSameFeed =
      !sourceMetaChanged &&
      currentInfo &&
      currentInfo.start_date === gtfsData.feed_info.start_date &&
      currentInfo.end_date === gtfsData.feed_info.end_date &&
      currentInfo.version === gtfsData.feed_info.version;

    if (isSameFeed && !forceWrite) {
      console.log(`GTFSデータは既に最新のため更新をスキップしました (version: ${gtfsData.feed_info.version})。強制再生成するには --force を指定してください。`);
      return;
    }

    const jsContent = `// 松江・出雲バスナビ - 事前パース済みGTFSデータ\nwindow.GTFS_DATA = ${JSON.stringify(gtfsData)};\n`;
    fs.writeFileSync(OUTPUT_JS_PATH, jsContent, 'utf8');

    console.log(`gtfs_data.js を出力しました (${(Buffer.byteLength(jsContent) / 1024 / 1024).toFixed(2)} MB)`);
    console.log(`  有効期間: ${gtfsData.feed_info.start_date} 〜 ${gtfsData.feed_info.end_date}`);
    console.log(`  バージョン: ${gtfsData.feed_info.version}`);
    console.log(`  停留所標柱数: ${gtfsData.stops.length}`);
    console.log(`  路線数: ${Object.keys(gtfsData.routes).length}`);
    console.log(`  便数: ${Object.keys(gtfsData.trips).length}`);
    console.log(`  運賃ペア数: ${Object.keys(gtfsData.fares).length}`);
    console.log(`  通過時刻数: ${gtfsData.stop_times.length}`);

    // index.html のダイヤ改正日表記およびキャッシュバスターを自動更新
    if (gtfsData.feed_info.start_date && fs.existsSync(INDEX_HTML_PATH)) {
      const jpDate = formatJapaneseDate(gtfsData.feed_info.start_date);
      let html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
      html = html.replace(/（\d{4}年\d{1,2}月\d{1,2}日改正ダイヤに対応）/g, `（${jpDate}改正ダイヤに対応）`);
      html = html.replace(/gtfs_data\.js(\?v=[^"']*)?/g, `gtfs_data.js?v=${gtfsData.feed_info.start_date}`);
      fs.writeFileSync(INDEX_HTML_PATH, html, 'utf8');
      console.log(`index.html のダイヤ表記を「${jpDate}改正ダイヤに対応」に更新しました。`);
    }

    // sw.js のキャッシュバージョンも自動更新し、PWAキャッシュを確実に最新化
    if (gtfsData.feed_info.start_date && fs.existsSync(SW_JS_PATH)) {
      const cacheSuffix = gtfsData.feed_info.version
        ? gtfsData.feed_info.version.replace(/[^a-zA-Z0-9_-]/g, '')
        : gtfsData.feed_info.start_date;
      let sw = fs.readFileSync(SW_JS_PATH, 'utf8');
      sw = sw.replace(
        /const CACHE_NAME = ['"][^'"]+['"];/,
        `const CACHE_NAME = 'matsue-bus-nav-v${cacheSuffix}';`
      );
      fs.writeFileSync(SW_JS_PATH, sw, 'utf8');
      console.log(`sw.js の CACHE_NAME を matsue-bus-nav-v${cacheSuffix} に更新しました。`);
    }
  } finally {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

main().catch(err => {
  console.error('GTFS更新エラー:', err);
  process.exit(1);
});
