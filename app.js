/**
 * 松江・出雲バスナビ - メインアプリケーション
 * 松江市交通局・一畑バスの公式GTFS-JPオープンデータ (gtfs_data.js) をブラウザ内で高速解析し、
 * 時刻表検索・直通/乗換経路検索・運賃表示・接近情報リンクをオフラインでも提供します。
 */

(() => {
  'use strict';

  // 起動バージョン（ダイヤ情報はGTFS読込後に動的出力）
  const APP_VERSION = 'v20261222-2';
  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const RT_AUTO_REFRESH_MS = 60 * 1000;        // 表示中のみ60秒ごとに自動再取得
  const RT_CLIENT_STALE_MS = 3 * 60 * 1000;    // 最終取得から3分経過でクライアント側鮮度切れ
  const RT_PAST_LOOKBACK_SECS = 15 * 60;       // 定刻過ぎ遅延便を拾うための遡り幅（15分）

  // ===== 定数とストレージキー =====
  const STORAGE_KEY_COLOR_SCHEME = 'color-scheme';
  const STORAGE_KEY_LEGACY_THEME = 'matsue-local-bus-theme';
  const STORAGE_KEY_HISTORY = 'matsue-bus-history';
  const STORAGE_KEY_FAV_STOPS = 'matsue-bus-fav-stops';
  const STORAGE_KEY_FAV_ROUTES = 'matsue-bus-fav-routes';
  const DEBOUNCE_MS = 150;
  const INITIAL_ROUTE_RESULTS_LIMIT = 5;
  const VALID_SEARCH_TYPES = new Set(['departure', 'arrival', 'first', 'last']);

  // 主要停留所（入力補助・初期画面のクイック候補）
  const POPULAR_STOP_NAMES = [
    '松江駅',
    '松江しんじ湖温泉駅',
    'ＪＲ出雲市駅',
    '島根大学前',
    '県民会館前',
    '国宝松江城大手前',
    '県立美術館前',
    '出雲大社バスターミナル',
    '玉造温泉'
  ];

  // 主要乗り継ぎ拠点リスト（直通便が無い/少ない場合の1回乗換探索用）
  const MAJOR_TRANSFER_HUBS = [
    '松江駅',
    '県民会館前',
    '大橋南詰',
    '松江しんじ湖温泉駅',
    'ＪＲ出雲市駅',
    '玉造温泉入口',
    '島根大学前',
    '国宝松江城大手前'
  ];

  // ===== 状態管理 (localStorage・配列形状検証付き) =====
  const SearchHistoryManager = {
    get() {
      try {
        const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY_HISTORY) || '[]');
        return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string' && v.trim() !== '') : [];
      } catch {
        return [];
      }
    },
    add(stopName) {
      if (!stopName) return;
      let history = this.get().filter(name => name !== stopName);
      history.unshift(stopName);
      if (history.length > 8) history = history.slice(0, 8);
      try { localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(history)); } catch {}
    }
  };

  const FavoritesManager = {
    getStops() {
      try {
        const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY_FAV_STOPS) || '[]');
        return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string' && v.trim() !== '') : [];
      } catch {
        return [];
      }
    },
    toggleStop(stopName) {
      if (!stopName) return false;
      let favs = this.getStops();
      const exists = favs.includes(stopName);
      favs = exists ? favs.filter(n => n !== stopName) : [...favs, stopName];
      try { localStorage.setItem(STORAGE_KEY_FAV_STOPS, JSON.stringify(favs)); } catch {}
      return !exists;
    },
    removeStop(stopName) {
      const favs = this.getStops().filter(n => n !== stopName);
      try { localStorage.setItem(STORAGE_KEY_FAV_STOPS, JSON.stringify(favs)); } catch {}
    },
    isFavStop(stopName) {
      return this.getStops().includes(stopName);
    },
    getRoutes() {
      try {
        const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY_FAV_ROUTES) || '[]');
        return Array.isArray(parsed)
          ? parsed.filter(r => r && typeof r.from === 'string' && typeof r.to === 'string')
          : [];
      } catch {
        return [];
      }
    },
    toggleRoute(fromName, toName) {
      if (!fromName || !toName) return false;
      const favs = this.getRoutes();
      const idx = favs.findIndex(r => r.from === fromName && r.to === toName);
      if (idx !== -1) {
        favs.splice(idx, 1);
        try { localStorage.setItem(STORAGE_KEY_FAV_ROUTES, JSON.stringify(favs)); } catch {}
        return false;
      }
      favs.push({ from: fromName, to: toName });
      try { localStorage.setItem(STORAGE_KEY_FAV_ROUTES, JSON.stringify(favs)); } catch {}
      return true;
    },
    removeRoute(fromName, toName) {
      const favs = this.getRoutes().filter(r => !(r.from === fromName && r.to === toName));
      try { localStorage.setItem(STORAGE_KEY_FAV_ROUTES, JSON.stringify(favs)); } catch {}
    },
    isFavRoute(fromName, toName) {
      return this.getRoutes().some(r => r.from === fromName && r.to === toName);
    }
  };

  // ===== GTFSデータ格納エリア =====
  const gtfsData = {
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

  // インデックス・画面状態
  let stopIndex = [];
  let stopGroupByName = new Map();
  let stopTimesByStopId = {};
  let stopTimesByTripId = {};
  let stopNameById = {};
  let timetableAutocomplete = null;
  let routeFromAC = null;
  let routeToAC = null;

  let currentTimetableStopGroup = null;
  let timetableMode = 'now';          // 'now' | 'all'
  let timetableView = 'direction';    // 'direction' | 'chronological'
  let timetableOperatorFilter = 'all'; // 'all' | 'municipal' | 'ichibata'
  let timetablePoleFilter = 'all';    // 'all' | '<pole>'

  let lastRouteSearchState = null;    // 「さらに表示」や再描画用の検索結果キャッシュ
  let toastTimer = null;
  let countdownInterval = null;
  let realtimeRefreshInterval = null;

  // ===== リアルタイム運行情報 & 道路混雑予測の状態 =====
  const realtimeState = {
    enabled: false,
    authEnabled: false,
    loading: false,
    ok: false,
    isStale: false,
    degraded: { tripUpdate: false, vehicle: false, alert: false },
    feedTimestampMs: null,
    lastFetchedClientMs: 0,
    activeBusCount: 0,
    trips: {},
    alerts: [],
    hotspots: [],
    lastTripRequests: [],
    requestSeq: 0
  };

  // ===== DOMセレクタ補助 =====
  const $ = selector => document.querySelector(selector);
  const $$ = selector => document.querySelectorAll(selector);

  // ===== 文字列・日時ユーティリティ =====

  /**
   * 検索用の文字列正規化（全角英数→半角、カタカナ→ひらがな、空白正規化）
   */
  function normalizeSearchText(str) {
    if (!str) return '';
    return str
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\u30a1-\u30f6]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60))
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 2地点間の距離 (メートル) をハバーシン公式で計算する
   */
  function getDistance(lat1, lon1, lat2, lon2) {
    const earthRadius = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return earthRadius * c;
  }

  /**
   * 現在時刻から発車までの残り時間表示
   */
  function formatRemaining(departureSecs) {
    const diff = departureSecs - currentTimeSecs();
    if (diff < 0 || diff > 7200) return null;
    if (diff < 60) return 'まもなく';
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `あと${mins}分`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `あと${hours}時間${remMins}分`;
  }

  /**
   * HH:MM または HH:MM:SS 形式の時刻文字列を0:00からの経過秒数に変換する
   */
  function parseTimeToSecs(timeStr) {
    if (!timeStr) return null;
    const parts = String(timeStr).split(':').map(Number);
    if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
    return parts[0] * 3600 + parts[1] * 60 + (Number.isNaN(parts[2]) ? 0 : (parts[2] || 0));
  }

  /**
   * 外部URLのスキームを検証し https:// のみ許可する（javascript: 等を防御）
   */
  function sanitizeExternalUrl(url, fallback = '') {
    if (!url) return fallback;
    try {
      const parsed = new URL(String(url).trim());
      return parsed.protocol === 'https:' ? parsed.toString() : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * 空時刻でも落ちない HH:MM 整形ヘルパー
   */
  function formatHHMM(timeStr) {
    if (!timeStr || typeof timeStr !== 'string') return '--:--';
    return timeStr.length >= 5 ? timeStr.substring(0, 5) : timeStr;
  }

  /**
   * JST（日本標準時）での現在時刻パーツを取得する（海外タイムゾーン端末でも松江のダイヤ基準で動作）
   */
  function getJstDate(offsetDays = 0, baseMs = Date.now()) {
    return new Date(baseMs + JST_OFFSET_MS + offsetDays * 86400000);
  }

  /**
   * 本日の0:00（JST）からの経過秒数
   */
  function currentTimeSecs() {
    const jst = getJstDate();
    return jst.getUTCHours() * 3600 + jst.getUTCMinutes() * 60 + jst.getUTCSeconds();
  }

  /**
   * HTML特殊文字のエスケープ
   */
  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * 指定した日付 (YYYYMMDD) の曜日名（小文字英語）を取得
   */
  function getDayName(dateStr) {
    const y = parseInt(dateStr.substring(0, 4), 10);
    const m = parseInt(dateStr.substring(4, 6), 10) - 1;
    const d = parseInt(dateStr.substring(6, 8), 10);
    const dateObj = new Date(Date.UTC(y, m, d));
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    return days[dateObj.getUTCDay()];
  }

  /**
   * 今日の日付（JST）を YYYYMMDD 形式で取得
   */
  function todayYYYYMMDD() {
    const d = getJstDate();
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  }

  /**
   * 指定日Offsetの日付（JST）を YYYY-MM-DD 形式で取得
   */
  function dateOffsetISO(daysOffset = 0) {
    const d = getJstDate(daysOffset);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }

  /**
   * 現在時刻（JST）を HH:MM 形式で取得
   */
  function nowHHMM() {
    const d = getJstDate();
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  }

  /**
   * YYYYMMDD 文字列を「YYYY/MM/DD」形式に整形
   */
  function formatDateSlash(dateStr) {
    if (!dateStr || dateStr.length !== 8) return dateStr || '';
    return `${dateStr.substring(0, 4)}/${dateStr.substring(4, 6)}/${dateStr.substring(6, 8)}`;
  }

  /**
   * 基準秒数に遅延秒数を加算した HH:MM 文字列を返す
   */
  function formatAdjustedHHMM(baseSecs, delaySecs) {
    const total = Math.max(0, Math.round(baseSecs + delaySecs));
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  }

  /**
   * Epochミリ秒を HH:MM:SS（JST）に整形する
   */
  function formatClockHMS(epochMs) {
    if (!epochMs) return '';
    const d = getJstDate(0, epochMs);
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
  }

  /**
   * 遅延秒数を分かりやすい分表記に変換する
   */
  function formatDelayMins(delaySecs) {
    const mins = Math.round(delaySecs / 60);
    if (mins === 0) return '定刻';
    return mins > 0 ? `+${mins}分遅れ` : `${mins}分早着`;
  }

  /**
   * リアルタイムクエリのキーを生成する
   */
  function buildRtKey(tripId, boardStopId, alightStopId = '') {
    return alightStopId ? `${tripId}|${boardStopId}|${alightStopId}` : `${tripId}|${boardStopId}`;
  }

  /**
   * クライアント側の経過時間も含めて現在のリアルタイム情報が有効か判定する
   */
  function isRealtimeFreshNow() {
    if (!realtimeState.ok || realtimeState.isStale) return false;
    if (realtimeState.lastFetchedClientMs && (Date.now() - realtimeState.lastFetchedClientMs) > RT_CLIENT_STALE_MS) {
      return false;
    }
    return true;
  }

  /**
   * 1便分のリアルタイム・道路混雑予測バッジHTMLを生成する（公式情報と独自予測を明確に区別）
   */
  function buildRealtimeBadgesHtml(rt, baseDepartureSecs = null, compact = false) {
    if (!rt || !isRealtimeFreshNow()) return '';

    const badges = [];
    if (rt.isCanceled) {
      badges.push('<span class="rt-badge rt-badge-heavy">🚫 運休（公式）</span>');
    } else if (rt.isSkipped) {
      badges.push('<span class="rt-badge rt-badge-heavy">⏭️ 当停留所は通過（公式）</span>');
    } else if (rt.officialDelaySecs != null) {
      const mins = Math.round(rt.officialDelaySecs / 60);
      if (mins < 0) {
        const eta = baseDepartureSecs != null ? ` → ${formatAdjustedHHMM(baseDepartureSecs, rt.officialDelaySecs)}` : '';
        badges.push(`<span class="rt-badge rt-badge-early">🔵 ${mins}分早着（公式）${eta}</span>`);
      } else if (mins === 0) {
        badges.push('<span class="rt-badge rt-badge-ontime">🟢 定刻（公式）</span>');
      } else {
        const cls = mins >= 5 ? 'rt-badge-heavy' : 'rt-badge-delay';
        const delayText = rt.isExtremeDelay ? '+90分以上遅れ' : `+${mins}分遅れ`;
        const eta = (baseDepartureSecs != null && !rt.isExtremeDelay)
          ? ` → ${formatAdjustedHHMM(baseDepartureSecs, rt.officialDelaySecs)}`
          : '';
        badges.push(`<span class="rt-badge ${cls}">🟠 ${delayText}${eta}</span>`);
      }
    }

    if (rt.vehicle && rt.vehicle.stopName && !rt.isCanceled) {
      badges.push(`<span class="rt-badge rt-badge-vehicle">🚌 ${escapeHtml(rt.vehicle.stopName)}${escapeHtml(rt.vehicle.statusLabel)}</span>`);
    }

    // 独自混雑予測：公式遅延がある場合は追加分（predictedAddedSecs）を表示し二重誤読を防止
    if (rt.predictedDelaySecs != null && rt.predictedAddedSecs >= 60 && !rt.isCanceled && !rt.isSkipped) {
      const addedMins = Math.max(1, Math.round(rt.predictedAddedSecs / 60));
      const eta = baseDepartureSecs != null ? ` 見込み ${formatAdjustedHHMM(baseDepartureSecs, rt.predictedDelaySecs)}` : '';
      const confLabel = rt.confidence === 'high' ? '高' : (rt.confidence === 'medium' ? '中' : '参考');
      const label = rt.officialDelaySecs != null
        ? `🔮 混雑追加予測 +約${addedMins}分${eta}（信頼度:${confLabel}）`
        : `🔮 混雑予測 約+${addedMins}分${eta}（信頼度:${confLabel}）`;
      badges.push(`<span class="rt-badge rt-badge-predicted" title="${escapeHtml(rt.congestionReason || '他バスの状況に基づく独自予測')}">${label}</span>`);
    }

    if (rt.rideAddedDelaySecs && rt.rideAddedDelaySecs >= 60 && !rt.isCanceled && !rt.isSkipped) {
      const rideMins = Math.round(rt.rideAddedDelaySecs / 60);
      badges.push(`<span class="rt-badge rt-badge-predicted" title="${escapeHtml(rt.rideCongestionReason || '')}">🚗 乗車区間混雑 +約${rideMins}分予測</span>`);
    }

    if (badges.length === 0) return '';

    const reasonHtml = (!compact && rt.congestionReason)
      ? `<div class="rt-prediction-reason">※独自予測: ${escapeHtml(rt.congestionReason)}</div>`
      : '';

    return `<div class="rt-badges-row">${badges.join('')}</div>${reasonHtml}`;
  }

  /**
   * リアルタイム状況バー・部分障害通知・運行アラート・道路混雑ホットスポットを描画する
   */
  function renderRealtimePanels() {
    const statusPanel = $('#rt-status-panel');
    const alertsBanner = $('#rt-alerts-banner');
    const hotspotsPanel = $('#rt-hotspots-panel');

    if (!realtimeState.enabled && !realtimeState.authEnabled) {
      statusPanel?.classList.add('hidden');
      alertsBanner?.classList.add('hidden');
      hotspotsPanel?.classList.add('hidden');
      return;
    }

    const freshNow = isRealtimeFreshNow();

    if (statusPanel) {
      statusPanel.classList.remove('hidden');
      let dotClass = '';
      let statusLabel = '';
      let metaText = '';
      const degradedNotes = [];

      if (!realtimeState.enabled) {
        dotClass = 'is-stale';
        statusLabel = '時刻表モード（リアルタイム未接続）';
      } else if (realtimeState.loading) {
        dotClass = 'is-loading';
        statusLabel = 'リアルタイム運行情報・道路混雑を取得中...';
      } else if (freshNow) {
        const timeStr = formatClockHMS(realtimeState.feedTimestampMs);
        statusLabel = `リアルタイム運行情報・混雑予測 反映中（${timeStr} 時点）`;
        metaText = `走行中の観測車両 ${realtimeState.activeBusCount}台`;
        if (realtimeState.degraded?.tripUpdate) {
          degradedNotes.push('遅延情報（TripUpdates）は現在取得できていません（車両位置のみで推定中）');
        }
        if (realtimeState.degraded?.vehicle) {
          degradedNotes.push('車両位置情報（VehiclePositions）は現在取得できていません');
        }
        if (realtimeState.degraded?.alert) {
          degradedNotes.push('運行お知らせ（Alerts）の取得に失敗しています');
        }
        if (degradedNotes.length > 0) dotClass = 'is-stale';
      } else if (realtimeState.feedTimestampMs || realtimeState.lastFetchedClientMs) {
        dotClass = 'is-stale';
        statusLabel = 'リアルタイム情報の鮮度切れ／取得失敗のため定刻を表示中';
      } else {
        dotClass = 'is-stale';
        statusLabel = 'バス停または経路を検索すると最新の運行状況・混雑予測を取得します';
      }

      statusPanel.innerHTML = `
        <div class="rt-status-bar">
          <div class="rt-status-left">
            <span class="rt-live-dot ${dotClass}" aria-hidden="true"></span>
            <strong>${escapeHtml(statusLabel)}</strong>
            ${metaText ? `<span class="rt-status-meta">${escapeHtml(metaText)}</span>` : ''}
          </div>
          <div class="rt-status-actions">
            ${realtimeState.enabled ? `
              <button type="button" id="btn-rt-refresh" class="rt-refresh-btn" ${realtimeState.loading ? 'disabled' : ''}>
                <span aria-hidden="true">🔄</span><span>更新</span>
              </button>` : ''}
            ${realtimeState.authEnabled ? `
              <form method="POST" action="/auth/logout" style="margin:0;">
                <button type="submit" class="rt-logout-btn">ログアウト</button>
              </form>` : ''}
          </div>
          ${degradedNotes.length > 0 ? `<div class="rt-degraded-note" role="status">⚠️ ${escapeHtml(degradedNotes.join(' ／ '))}</div>` : ''}
        </div>`;

      statusPanel.querySelector('#btn-rt-refresh')?.addEventListener('click', () => {
        requestRealtimeUpdate(realtimeState.lastTripRequests, { forceRefresh: true });
      });
    }

    // 運行アラート（Alert フィード・公式詳細リンク付き）
    if (alertsBanner) {
      if (freshNow && realtimeState.alerts.length > 0) {
        alertsBanner.classList.remove('hidden');
        alertsBanner.innerHTML = realtimeState.alerts.map(al => {
          const safeUrl = sanitizeExternalUrl(al.url);
          return `
            <div class="rt-alert-card" role="status">
              <span aria-hidden="true">📢</span>
              <div>
                ${al.headerText ? `<div class="rt-alert-title">${escapeHtml(al.headerText)}</div>` : ''}
                ${al.descriptionText ? `<div class="rt-alert-desc">${escapeHtml(al.descriptionText)}</div>` : ''}
                ${safeUrl ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="rt-alert-link">公式詳細を見る ↗</a>` : ''}
              </div>
            </div>`;
        }).join('');
      } else {
        alertsBanner.classList.add('hidden');
        alertsBanner.innerHTML = '';
      }
    }

    // 松江市内 道路混雑ホットスポット（他バス通過状況より）
    if (hotspotsPanel) {
      if (freshNow && realtimeState.hotspots.length > 0) {
        hotspotsPanel.classList.remove('hidden');
        const itemsHtml = realtimeState.hotspots.map(hs => {
          const delayBadge = hs.medianDeltaSecs && hs.medianDeltaSecs >= 60
            ? `区間 +約${Math.round(hs.medianDeltaSecs / 60)}分増`
            : (hs.medianAreaDelaySecs ? `通過バス中央 +約${Math.round(hs.medianAreaDelaySecs / 60)}分遅れ` : '混雑傾向');
          return `
            <div class="rt-hotspot-item">
              <span class="rt-hotspot-road">${hs.severity === 'high' ? '🔴' : '🟠'} ${escapeHtml(hs.fromName)} → ${escapeHtml(hs.toName)}</span>
              <span class="rt-hotspot-note">${escapeHtml(delayBadge)}（${hs.busCount}台観測）</span>
            </div>`;
        }).join('');

        hotspotsPanel.innerHTML = `
          <details class="rt-hotspots-details">
            <summary class="rt-hotspots-summary">
              <span>🚗 現在の道路混雑エリア（走行中バス状況より・${realtimeState.hotspots.length}区間）</span>
              <span style="font-size:0.72rem; color:var(--text-muted);">タップで表示</span>
            </summary>
            <div class="rt-hotspots-list">
              ${itemsHtml}
              <div class="rt-hotspot-note">※走行中の松江市営バス・一畑バスの通過状況から独自推定した参考情報です。</div>
            </div>
          </details>`;
      } else {
        hotspotsPanel.classList.add('hidden');
        hotspotsPanel.innerHTML = '';
      }
    }
  }

  /**
   * DOM 上の各便スロットへリアルタイム・混雑予測バッジを差分反映する（定刻過ぎ遅延便の表示制御・運休強調も含む）
   */
  function applyRealtimeBadgesToDom() {
    const freshNow = isRealtimeFreshNow();
    const nowSecs = currentTimeSecs();

    document.querySelectorAll('[data-rt-key]').forEach(slot => {
      const key = slot.dataset.rtKey;
      const baseSecs = slot.dataset.baseSecs ? parseInt(slot.dataset.baseSecs, 10) : null;
      const compact = slot.dataset.rtCompact === 'true';
      const rt = freshNow ? realtimeState.trips[key] : null;
      slot.innerHTML = buildRealtimeBadgesHtml(rt, Number.isFinite(baseSecs) ? baseSecs : null, compact);

      // 運休強調クラス同期
      const cardOrWrap = slot.closest('.departure-card, .dep-row-wrap');
      if (cardOrWrap) {
        cardOrWrap.classList.toggle('is-canceled', Boolean(rt && rt.isCanceled));

        // 定刻を過ぎた「これから」モードの便は、遅延が確認されてまだ発車見込みが現在時刻付近の場合のみ表示を維持（H-7対策）
        if (cardOrWrap.dataset.pastCandidate === 'true' && Number.isFinite(baseSecs)) {
          const effDelay = rt ? Math.max(rt.officialDelaySecs || 0, rt.predictedDelaySecs || 0) : 0;
          const stillComing = Boolean(rt && !rt.isCanceled && !rt.isSkipped && effDelay >= 60 && (baseSecs + effDelay) >= (nowSecs - 60));
          cardOrWrap.classList.toggle('is-past-hidden', !stillComing);
        }
      }
    });
  }

  /**
   * 画面表示中の便リストに対するリアルタイム運行情報・混雑予測をユーザートリガーで取得する
   */
  async function requestRealtimeUpdate(tripRequests, { forceRefresh = false } = {}) {
    if (!realtimeState.enabled) return;

    const normalizedReqs = Array.isArray(tripRequests) ? tripRequests.slice(0, 40) : [];
    realtimeState.lastTripRequests = normalizedReqs;
    realtimeState.loading = true;
    const seq = ++realtimeState.requestSeq;
    renderRealtimePanels();

    try {
      const res = await fetch('/api/gtfs-rt/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({
          forceRefresh,
          tripRequests: normalizedReqs
        })
      });

      if (res.status === 401) {
        window.location.href = '/login';
        return;
      }

      if (res.status === 429) {
        realtimeState.loading = false;
        renderRealtimePanels();
        if (forceRefresh) showToast('更新頻度が高いため少し待ってから再試行してください');
        return;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const data = await res.json();
      if (seq !== realtimeState.requestSeq) return;

      realtimeState.loading = false;
      realtimeState.ok = Boolean(data.ok);
      realtimeState.isStale = Boolean(data.isStale);
      realtimeState.degraded = data.degraded || { tripUpdate: false, vehicle: false, alert: false };
      realtimeState.feedTimestampMs = data.feedTimestampMs || null;
      realtimeState.lastFetchedClientMs = Date.now();
      realtimeState.activeBusCount = data.activeBusCount || 0;
      realtimeState.trips = (data.ok && !data.isStale && data.trips) ? data.trips : {};
      realtimeState.alerts = (data.ok && !data.isStale && Array.isArray(data.alerts)) ? data.alerts : [];
      realtimeState.hotspots = (data.ok && !data.isStale && Array.isArray(data.hotspots)) ? data.hotspots : [];

      renderRealtimePanels();
      applyRealtimeBadgesToDom();
      if (forceRefresh && realtimeState.ok && !realtimeState.isStale) {
        showToast('リアルタイム運行情報を更新しました');
      }
    } catch {
      if (seq !== realtimeState.requestSeq) return;
      realtimeState.loading = false;
      realtimeState.ok = false;
      realtimeState.isStale = true;
      realtimeState.degraded = { tripUpdate: true, vehicle: true, alert: true };
      realtimeState.lastFetchedClientMs = Date.now();
      realtimeState.trips = {};
      realtimeState.alerts = [];
      realtimeState.hotspots = [];
      renderRealtimePanels();
      applyRealtimeBadgesToDom();
    }
  }

  /**
   * 表示中（visible）のみ60秒間隔でリアルタイム情報を自動更新し、非表示時は無駄な通信を止める（H-7対策）
   */
  function startRealtimeAutoRefresh() {
    if (realtimeRefreshInterval) clearInterval(realtimeRefreshInterval);
    realtimeRefreshInterval = setInterval(() => {
      if (!realtimeState.enabled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (!realtimeState.loading) {
          requestRealtimeUpdate(realtimeState.lastTripRequests, { forceRefresh: false });
        }
      } else if (realtimeState.ok && !isRealtimeFreshNow()) {
        // バックグラウンド中に鮮度切れになった場合はバッジをクリア
        renderRealtimePanels();
        applyRealtimeBadgesToDom();
      }
    }, RT_AUTO_REFRESH_MS);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!realtimeState.enabled || document.visibilityState !== 'visible') return;
        const elapsed = Date.now() - (realtimeState.lastFetchedClientMs || 0);
        if (elapsed >= RT_AUTO_REFRESH_MS && !realtimeState.loading) {
          requestRealtimeUpdate(realtimeState.lastTripRequests, { forceRefresh: false });
        }
      });
    }
  }

  /**
   * サーバーのリアルタイム対応設定を初期確認する（静的ホスティング環境でも安全にフォールバック）
   */
  async function initRealtimeConfig() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    try {
      const res = await fetch('/api/config', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return;
      const cfg = await res.json();
      realtimeState.enabled = Boolean(cfg.realtimeEnabled);
      realtimeState.authEnabled = Boolean(cfg.authEnabled);
      const safeContact = sanitizeExternalUrl(cfg.contactUrl);
      if (safeContact) {
        const contactLink = $('#footer-contact-link');
        if (contactLink) contactLink.href = safeContact;
      }
      renderRealtimePanels();

      if (realtimeState.enabled) {
        startRealtimeAutoRefresh();
        if (realtimeState.lastTripRequests.length > 0) {
          requestRealtimeUpdate(realtimeState.lastTripRequests);
        } else {
          requestRealtimeUpdate([]);
        }
      }
    } catch {
      // GitHub Pages 等の静的ホスティング環境では /api/config が無いため静かに静的モードで継続
    }
  }

  /**
   * デバウンス処理
   */
  function debounce(fn, ms) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  /**
   * GTFSの路線名データを簡潔・綺麗に整形する
   */
  function getDisplayRouteName(trip, route, tripId) {
    if (!route) return '路線バス';
    let shortName = route.route_short_name || '';
    const longName = route.route_long_name || '';

    let routeTitle = '';
    const match = longName.match(/【(.*?)】/);
    if (match && match[1]) {
      routeTitle = match[1];
    } else {
      routeTitle = longName;
    }

    // 一畑バスの特別補正（【玉造】内の八雲線31番と玉造線の識別）
    if (route.agency_id === '7280001000972' && longName.includes('【玉造】')) {
      const tripStopTimes = stopTimesByTripId[tripId] || [];
      if (tripStopTimes.length > 0) {
        const startStopName = stopNameById[tripStopTimes[0].stop_id] || '';
        const lastStopName = stopNameById[tripStopTimes[tripStopTimes.length - 1].stop_id] || '';
        if (startStopName.includes('八雲') || lastStopName.includes('八雲')) {
          routeTitle = '八雲';
          shortName = '31';
        } else {
          routeTitle = '玉造';
          shortName = '';
        }
      } else {
        shortName = '';
        routeTitle = '玉造';
      }
    }

    return shortName ? `[${shortName}] ${routeTitle}` : routeTitle;
  }

  /**
   * 2つの標柱ID間の片道運賃（円）を取得する（0円運賃も正しく返す）
   */
  function getFare(fromStopId, toStopId) {
    if (!fromStopId || !toStopId || !gtfsData.fares) return null;
    const fromBase = String(fromStopId).split('_')[0];
    const toBase = String(toStopId).split('_')[0];
    const val = gtfsData.fares[`${fromBase}>${toBase}`];
    return val != null ? val : null;
  }

  /**
   * stop_id から標柱番号（のりば番号）ラベルを取得する
   */
  function getPoleLabel(stopId) {
    if (!stopId) return '';
    const parts = String(stopId).split('_');
    if (parts.length < 2 || !parts[1] || parts[1] === '0') return '';
    return `${parts[1]}番のりば`;
  }

  /**
   * stop_id から公式バスロケーションシステムのURLを生成する
   */
  function getStopBusLocUrl(stopId) {
    if (!stopId) return 'https://mi.bus-navigation.jp/';
    const [base, pole] = String(stopId).split('_');
    if (!base || !pole) return 'https://mi.bus-navigation.jp/';
    return `https://mi.bus-navigation.jp/wgsys/wgp/search.htm??stopcd=${base.padStart(6, '0')}&?poleNumber=${pole}`;
  }

  // ===== トースト通知（Popover Manual API + フォールバック） =====
  function showToast(message) {
    const toast = $('#toast-notification');
    const msgEl = $('#toast-message');
    if (!toast || !msgEl) return;

    msgEl.textContent = message;

    try {
      if (typeof toast.showPopover === 'function') {
        if (!toast.matches(':popover-open')) {
          toast.showPopover();
        }
      } else {
        toast.classList.add('visible');
      }
    } catch {
      toast.classList.add('visible');
    }

    if (typeof navigator !== 'undefined' && typeof document.ariaNotify === 'function') {
      document.ariaNotify(message);
    }

    scheduleToastHide();
  }

  function scheduleToastHide() {
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      const toast = $('#toast-notification');
      // 通知内の閉じるボタンにフォーカスがある間は自動で閉じない
      if (toast && toast.contains(document.activeElement)) {
        scheduleToastHide();
        return;
      }
      hideToast();
    }, 3000);
  }

  function hideToast() {
    const toast = $('#toast-notification');
    if (!toast) return;
    if (toastTimer) clearTimeout(toastTimer);
    try {
      if (typeof toast.hidePopover === 'function' && toast.matches(':popover-open')) {
        toast.hidePopover();
      }
    } catch {}
    toast.classList.remove('visible');
  }

  // ===== URLディープリンク & 共有 =====
  function syncUrlState(params) {
    try {
      const url = new URL(window.location.href);
      url.search = '';
      Object.entries(params).forEach(([k, v]) => {
        if (v != null && v !== '') {
          url.searchParams.set(k, v);
        }
      });
      window.history.replaceState(null, '', url.toString());
    } catch {}
  }

  async function copyShareUrl() {
    const shareUrl = window.location.href;
    if (navigator.share) {
      try {
        await navigator.share({ title: document.title, url: shareUrl });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        showToast('検索結果のURLをコピーしました');
        return;
      }
    } catch {}
    const tempInput = document.createElement('input');
    tempInput.value = shareUrl;
    document.body.appendChild(tempInput);
    tempInput.select();
    document.execCommand('copy');
    document.body.removeChild(tempInput);
    showToast('検索結果のURLをコピーしました');
  }

  // ===== カラースキーム（システム準拠 + 2状態トグル） =====
  function initTheme() {
    const toggleBtn = $('#theme-toggle');
    const metaScheme = $('meta[name="color-scheme"]');
    const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');

    // 旧キーからの移行
    try {
      const legacy = localStorage.getItem(STORAGE_KEY_LEGACY_THEME);
      if (legacy && !localStorage.getItem(STORAGE_KEY_COLOR_SCHEME)) {
        localStorage.setItem(STORAGE_KEY_COLOR_SCHEME, legacy);
      }
      localStorage.removeItem(STORAGE_KEY_LEGACY_THEME);
    } catch {}

    const getStored = () => {
      try {
        const v = localStorage.getItem(STORAGE_KEY_COLOR_SCHEME);
        return (v === 'light' || v === 'dark') ? v : null;
      } catch {
        return null;
      }
    };

    const getEffectiveScheme = () => getStored() || (darkMedia.matches ? 'dark' : 'light');

    const applySchemeMeta = () => {
      const stored = getStored();
      if (metaScheme) {
        metaScheme.content = stored || 'light dark';
      }
      const effective = getEffectiveScheme();
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-label', effective === 'dark' ? 'ライトモードに切り替え' : 'ダークモードに切り替え');
      }
    };

    applySchemeMeta();

    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        const currentEffective = getEffectiveScheme();
        const target = currentEffective === 'dark' ? 'light' : 'dark';
        const systemScheme = darkMedia.matches ? 'dark' : 'light';
        try {
          if (target === systemScheme) {
            localStorage.removeItem(STORAGE_KEY_COLOR_SCHEME);
          } else {
            localStorage.setItem(STORAGE_KEY_COLOR_SCHEME, target);
          }
        } catch {}
        applySchemeMeta();
      });
    }

    darkMedia.addEventListener('change', applySchemeMeta);
    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEY_COLOR_SCHEME) applySchemeMeta();
    });
  }

  // ===== オートコンプリート（IME対応 + キーボード操作 + スコアリング） =====
  function initAutocomplete(opts) {
    const { input, dropdown, clearBtn, onSelect, onInputChange } = opts;
    if (!input || !dropdown) return null;

    let activeIndex = -1;
    let currentItems = [];
    let isComposing = false;

    const updateClearBtn = () => {
      if (!clearBtn) return;
      clearBtn.classList.toggle('visible', input.value.trim().length > 0);
    };

    const closeDropdown = () => {
      dropdown.innerHTML = '';
      dropdown.classList.remove('visible');
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      activeIndex = -1;
      currentItems = [];
    };

    const highlightItem = (newIdx) => {
      const items = dropdown.querySelectorAll('.autocomplete-item');
      if (items.length === 0) {
        activeIndex = -1;
        return;
      }
      if (newIdx < 0) newIdx = items.length - 1;
      if (newIdx >= items.length) newIdx = 0;
      activeIndex = newIdx;

      items.forEach((el, idx) => {
        const isSelected = idx === activeIndex;
        el.classList.toggle('focused', isSelected);
        el.setAttribute('aria-selected', isSelected ? 'true' : 'false');
        if (isSelected) {
          input.setAttribute('aria-activedescendant', el.id);
          el.scrollIntoView({ block: 'nearest' });
        }
      });
    };

    const selectItem = (item) => {
      if (!item) return;
      const stopObj = stopGroupByName.get(item.name) || { name: item.name, ids: [] };
      input.value = stopObj.name;
      updateClearBtn();
      closeDropdown();
      SearchHistoryManager.add(stopObj.name);
      if (onInputChange) onInputChange();
      onSelect(stopObj);
    };

    const renderSuggestions = (sections) => {
      currentItems = [];
      let html = '';
      let globalIdx = 0;

      sections.forEach(sec => {
        if (sec.items.length === 0) return;
        html += `<div class="autocomplete-section-head">${escapeHtml(sec.title)}</div>`;
        sec.items.forEach(item => {
          currentItems.push(item);
          const itemId = `${dropdown.id}-opt-${globalIdx}`;
          const iconClass = item.kind === 'history' ? 'is-history' : (item.kind === 'popular' ? 'is-popular' : '');
          const iconText = item.kind === 'history' ? '🕒' : (item.kind === 'popular' ? '★' : '🚌');
          const poleNote = item.ids && item.ids.length > 1 ? `${item.ids.length}のりば` : '';

          html += `
            <div class="autocomplete-item" id="${itemId}" role="option" aria-selected="false" data-idx="${globalIdx}">
              <span class="autocomplete-item-icon ${iconClass}" aria-hidden="true">${iconText}</span>
              <div class="autocomplete-item-info">
                <div class="autocomplete-item-name">${escapeHtml(item.name)}</div>
                ${item.kana ? `<div class="autocomplete-item-sub">${escapeHtml(item.kana)}</div>` : ''}
              </div>
              ${poleNote ? `<span class="autocomplete-item-meta">${poleNote}</span>` : ''}
            </div>`;
          globalIdx++;
        });
      });

      if (currentItems.length === 0) {
        closeDropdown();
        return;
      }

      dropdown.innerHTML = html;
      dropdown.classList.add('visible');
      input.setAttribute('aria-expanded', 'true');
      activeIndex = -1;
    };

    const performSearch = () => {
      updateClearBtn();
      const raw = input.value;
      const normQuery = normalizeSearchText(raw);

      if (!normQuery) {
        const historyNames = SearchHistoryManager.get();
        const historyItems = historyNames
          .map(name => stopGroupByName.get(name))
          .filter(Boolean)
          .slice(0, 5)
          .map(s => ({ ...s, kind: 'history' }));

        const popularItems = POPULAR_STOP_NAMES
          .filter(name => !historyNames.includes(name))
          .map(name => stopGroupByName.get(name))
          .filter(Boolean)
          .slice(0, 6)
          .map(s => ({ ...s, kind: 'popular' }));

        renderSuggestions([
          { title: '最近の検索履歴', items: historyItems },
          { title: '主要バス停・駅', items: popularItems }
        ]);
        return;
      }

      // 一致度に応じてスコアリングして上位15件を返す
      const scored = [];
      for (const stop of stopIndex) {
        let score = 0;
        if (stop.normName === normQuery) {
          score = 100;
        } else if (stop.normName.startsWith(normQuery)) {
          score = 80;
        } else if (stop.normKana && stop.normKana.startsWith(normQuery)) {
          score = 70;
        } else if (stop.normName.includes(normQuery)) {
          score = 50;
        } else if (stop.normKana && stop.normKana.includes(normQuery)) {
          score = 40;
        }
        if (score > 0) {
          // 標柱が多い（主要停留所）ほど少し優先
          const hubBonus = Math.min(stop.ids.length, 10) * 0.5;
          scored.push({ stop, score: score + hubBonus });
        }
      }

      scored.sort((a, b) => b.score - a.score || a.stop.name.localeCompare(b.stop.name, 'ja'));
      const results = scored.slice(0, 15).map(entry => ({ ...entry.stop, kind: 'stop' }));

      renderSuggestions([{ title: `一致した停留所 (${scored.length}件)`, items: results }]);
    };

    const handleInput = debounce(() => {
      if (onInputChange) onInputChange();
      performSearch();
    }, DEBOUNCE_MS);

    input.addEventListener('compositionstart', () => { isComposing = true; });
    input.addEventListener('compositionend', () => {
      isComposing = false;
      performSearch();
    });

    input.addEventListener('input', () => {
      updateClearBtn();
      if (!isComposing) handleInput();
    });

    input.addEventListener('focus', performSearch);

    // IME確定Enterを誤送信しないキーボード制御
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || isComposing) return;

      if (!dropdown.classList.contains('visible')) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          performSearch();
          highlightItem(0);
        }
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        highlightItem(activeIndex + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        highlightItem(activeIndex - 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeDropdown();
      } else if (e.key === 'Enter') {
        if (activeIndex >= 0 && currentItems[activeIndex]) {
          e.preventDefault();
          selectItem(currentItems[activeIndex]);
        } else if (currentItems.length > 0 && input.value.trim()) {
          // 入力値が完全一致しない場合、Enterで最有力候補を選択
          const exact = currentItems.find(it => it.name === input.value.trim());
          if (exact) {
            e.preventDefault();
            selectItem(exact);
          } else {
            closeDropdown();
          }
        }
      }
    });

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        input.value = '';
        updateClearBtn();
        if (onInputChange) onInputChange();
        performSearch();
        input.focus();
      });
    }

    dropdown.addEventListener('click', (e) => {
      const itemEl = e.target.closest('.autocomplete-item');
      if (!itemEl) return;
      const idx = parseInt(itemEl.dataset.idx, 10);
      if (!isNaN(idx) && currentItems[idx]) {
        selectItem(currentItems[idx]);
      }
    });

    document.addEventListener('click', (e) => {
      if (
        !input.contains(e.target) &&
        !dropdown.contains(e.target) &&
        !(clearBtn && clearBtn.contains(e.target))
      ) {
        closeDropdown();
      }
    });

    return {
      setQuery(text) {
        input.value = text;
        updateClearBtn();
        closeDropdown();
        const selectedStop = stopGroupByName.get(text);
        if (selectedStop) {
          SearchHistoryManager.add(selectedStop.name);
          onSelect(selectedStop);
        } else {
          performSearch();
        }
      },
      syncClearButton: updateClearBtn
    };
  }

  // ===== GTFSインデックス構築 =====
  function buildIndex() {
    // 1. 停留所名の表記統一（空カッコ等を統合）
    const repNames = {};
    gtfsData.stops.forEach(s => {
      const rawName = s.stop_name || '';
      const baseName = rawName.replace(/\(.*?\)$/, '').replace(/（.*?）$/, '').trim();
      if (!baseName) return;

      const currentRep = repNames[baseName];
      const hasValidKanaInParen = /\(.+?\)$/.test(rawName) || /（.+?）$/.test(rawName);
      if (!currentRep) {
        repNames[baseName] = rawName;
      } else {
        const isCurrentValid = /\(.+?\)$/.test(currentRep) || /（.+?）$/.test(currentRep);
        if (hasValidKanaInParen && !isCurrentValid) {
          repNames[baseName] = rawName;
        } else if (rawName.length > currentRep.length && !rawName.includes('()') && !rawName.includes('（）')) {
          repNames[baseName] = rawName;
        }
      }
    });

    gtfsData.stops.forEach(s => {
      const rawName = s.stop_name || '';
      const baseName = rawName.replace(/\(.*?\)$/, '').replace(/（.*?）$/, '').trim();
      if (repNames[baseName]) {
        s.stop_name = repNames[baseName];
      }
    });

    // 2. 停留所名ごとにグループ化
    const stopsByName = {};
    gtfsData.stops.forEach(s => {
      const name = s.stop_name;
      if (!stopsByName[name]) {
        stopsByName[name] = { name, kana: s.stop_kana || '', ids: [], lat: 0, lon: 0, count: 0 };
      }
      if (!stopsByName[name].kana && s.stop_kana) {
        stopsByName[name].kana = s.stop_kana;
      }
      stopsByName[name].ids.push(s.stop_id);
      stopsByName[name].lat += parseFloat(s.stop_lat);
      stopsByName[name].lon += parseFloat(s.stop_lon);
      stopsByName[name].count++;
    });

    stopIndex = Object.values(stopsByName).map(g => ({
      name: g.name,
      kana: g.kana,
      normName: normalizeSearchText(g.name),
      normKana: normalizeSearchText(g.kana),
      ids: g.ids,
      lat: g.lat / g.count,
      lon: g.lon / g.count
    }));

    stopIndex.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    stopGroupByName = new Map(stopIndex.map(s => [s.name, s]));

    // 逆引きマップ
    stopNameById = {};
    gtfsData.stops.forEach(s => {
      stopNameById[s.stop_id] = s.stop_name;
    });

    // 3. stop_times インデックス
    stopTimesByStopId = {};
    stopTimesByTripId = {};

    gtfsData.stop_times.forEach(st => {
      if (!stopTimesByStopId[st.stop_id]) stopTimesByStopId[st.stop_id] = [];
      stopTimesByStopId[st.stop_id].push(st);

      if (!stopTimesByTripId[st.trip_id]) stopTimesByTripId[st.trip_id] = [];
      stopTimesByTripId[st.trip_id].push(st);
    });

    Object.keys(stopTimesByTripId).forEach(tripId => {
      stopTimesByTripId[tripId].sort((a, b) => parseInt(a.stop_sequence, 10) - parseInt(b.stop_sequence, 10));
    });

    // ヘッダー・フッターのデータ鮮度情報を更新
    updateFeedMetadataUI();
  }

  function updateFeedMetadataUI() {
    const startStr = formatDateSlash(gtfsData.feed_info && gtfsData.feed_info.start_date);
    const endStr = formatDateSlash(gtfsData.feed_info && gtfsData.feed_info.end_date);
    const pill = $('#header-data-pill');
    const footerMeta = $('#footer-feed-meta');

    if (pill && startStr && endStr) {
      pill.textContent = `${startStr.slice(5)}〜${endStr.slice(5)} ダイヤ`;
      pill.title = `収録ダイヤ有効期間: ${startStr} 〜 ${endStr}`;
    }

    if (footerMeta) {
      const routeCount = Object.keys(gtfsData.routes).length;
      const rangeText = (startStr && endStr) ? `（有効期間: ${startStr} 〜 ${endStr}）` : '';
      footerMeta.textContent = `収録データ: ${stopIndex.length}停留所・${routeCount}路線 ${rangeText}`;
    }
  }

  // ===== 運行日カレンダー判定 =====
  function updateFeedNoticeBanner(dateStr, isFallback) {
    const banner = $('#feed-notice-banner');
    if (!banner) return;
    if (!isFallback) {
      banner.innerHTML = '';
      return;
    }
    const startStr = formatDateSlash(gtfsData.feed_info && gtfsData.feed_info.start_date);
    const endStr = formatDateSlash(gtfsData.feed_info && gtfsData.feed_info.end_date);
    const rangeNote = (startStr && endStr) ? `（収録期間: ${startStr}〜${endStr}）` : '';
    banner.innerHTML = `
      <div class="feed-warning-banner" role="note">
        <span aria-hidden="true">⚠️</span>
        <div>
          指定日（${escapeHtml(formatDateSlash(dateStr))}）はGTFSデータの有効期間外${escapeHtml(rangeNote)}のため、曜日ダイヤに基づく推定時刻を表示しています。
        </div>
      </div>`;
  }

  /**
   * 指定日 (YYYYMMDD) に運行する service_id 集合と、有効期間外フォールバック有無を返す純粋関数
   * @param {string} dateStr YYYYMMDD
   * @returns {{ services: Set<string>, isFallback: boolean }}
   */
  function getActiveServicesForDate(dateStr) {
    const activeServices = new Set();
    const dayKey = getDayName(dateStr);

    Object.entries(gtfsData.calendar).forEach(([serviceId, cal]) => {
      if (dateStr >= cal.start_date && dateStr <= cal.end_date && cal[dayKey] === '1') {
        activeServices.add(serviceId);
      }
    });

    Object.entries(gtfsData.calendar_dates).forEach(([serviceId, dates]) => {
      const exceptionType = dates[dateStr];
      if (exceptionType === '1') {
        activeServices.add(serviceId);
      } else if (exceptionType === '2') {
        activeServices.delete(serviceId);
      }
    });

    if (activeServices.size === 0) {
      // 有効期間内の日付で運行0件（年末年始の全面運休等）の場合はフォールバックせず「運行なし」とする（M-6対策）
      const feedStart = gtfsData.feed_info && gtfsData.feed_info.start_date;
      const feedEnd = gtfsData.feed_info && gtfsData.feed_info.end_date;
      const isWithinFeedRange = Boolean(feedStart && feedEnd && dateStr >= feedStart && dateStr <= feedEnd);
      if (isWithinFeedRange) {
        return { services: activeServices, isFallback: false };
      }

      Object.entries(gtfsData.calendar).forEach(([serviceId, cal]) => {
        if (cal[dayKey] === '1') activeServices.add(serviceId);
      });
      return { services: activeServices, isFallback: true };
    }

    return { services: activeServices, isFallback: false };
  }

  // ===== 時刻表タブのロジック =====
  function getDeparturesForStopGroup(stopGroup, dateStr, timeStr, activeServicesOverride = null, includePastDelayed = false) {
    const activeServices = activeServicesOverride || getActiveServicesForDate(dateStr).services;
    const departures = [];
    const showPole = stopGroup.ids.length > 1;

    const nowBaseSecs = (timeStr != null)
      ? (parseTimeToSecs(timeStr) ?? 0)
      : currentTimeSecs();
    // リアルタイム有効時の「これから」モードでは定刻15分前までを遅延確認候補として含める（H-7対策）
    const minSecs = (includePastDelayed && timeStr == null)
      ? Math.max(0, nowBaseSecs - RT_PAST_LOOKBACK_SECS)
      : nowBaseSecs;

    stopGroup.ids.forEach(stopId => {
      const records = stopTimesByStopId[stopId] || [];
      records.forEach(st => {
        const trip = gtfsData.trips[st.trip_id];
        if (!trip || !activeServices.has(trip.service_id)) return;
        if (st.departure_secs < minSecs) return;

        // 終点（降車専用）を除外
        const allStopTimes = stopTimesByTripId[st.trip_id] || [];
        const lastSt = allStopTimes.length > 0 ? allStopTimes[allStopTimes.length - 1] : null;
        if (
          lastSt &&
          lastSt.stop_id === st.stop_id &&
          parseInt(st.stop_sequence, 10) === parseInt(lastSt.stop_sequence, 10)
        ) {
          return;
        }

        const route = gtfsData.routes[trip.route_id];
        const routeName = getDisplayRouteName(trip, route, st.trip_id);
        const agencyName = route ? (gtfsData.agency[route.agency_id] || '路線バス') : '路線バス';
        const rawLastName = lastSt ? (stopNameById[lastSt.stop_id] || '') : '';
        const lastStopName = rawLastName.replace(/\(.*?\)$/, '').replace(/（.*?）$/, '').trim();
        const safeBusLocUrl = sanitizeExternalUrl(route && route.route_url, getStopBusLocUrl(st.stop_id));

        departures.push({
          departure_secs: st.departure_secs,
          departure_time: st.departure_time || '',
          stop_sequence: st.stop_sequence,
          isPastCandidate: timeStr == null && st.departure_secs < nowBaseSecs,
          trip_headsign: trip.trip_headsign || '循環・その他',
          routeName,
          agencyName,
          isIchibata: agencyName.includes('一畑'),
          trip_id: st.trip_id,
          stop_id: st.stop_id,
          poleLabel: showPole ? getPoleLabel(st.stop_id) : '',
          busLocUrl: safeBusLocUrl,
          destStopName: lastStopName
        });
      });
    });

    departures.sort((a, b) => a.departure_secs - b.departure_secs);
    return departures;
  }

  function buildDepRowHtml(dep, idsAttr, isToday = true) {
    const remaining = isToday ? formatRemaining(dep.departure_secs) : null;
    const barColor = dep.isIchibata ? 'var(--ichibata)' : 'var(--shiei)';
    const badgeBg = dep.isIchibata ? 'var(--ichibata-subtle)' : 'var(--shiei-subtle)';
    const badgeCol = dep.isIchibata ? 'var(--ichibata)' : 'var(--shiei)';
    const companyLabel = dep.isIchibata ? '一畑' : '市営';

    const rtKey = buildRtKey(dep.trip_id, dep.stop_id);
    const rt = isToday ? realtimeState.trips[rtKey] : null;
    const rtInitialHtml = isToday ? buildRealtimeBadgesHtml(rt, dep.departure_secs, false) : '';

    const isPastCandidate = Boolean(dep.isPastCandidate);
    const nowSecs = currentTimeSecs();
    const effDelay = rt ? Math.max(rt.officialDelaySecs || 0, rt.predictedDelaySecs || 0) : 0;
    const stillComing = Boolean(isRealtimeFreshNow() && rt && !rt.isCanceled && !rt.isSkipped && effDelay >= 60 && (dep.departure_secs + effDelay) >= (nowSecs - 60));
    const pastHiddenClass = (isPastCandidate && !stillComing) ? 'is-past-hidden' : '';
    const canceledClass = (isRealtimeFreshNow() && rt && rt.isCanceled) ? 'is-canceled' : '';

    return `
      <div class="dep-row-wrap ${pastHiddenClass} ${canceledClass}" ${isPastCandidate ? 'data-past-candidate="true"' : ''}>
        <div class="dep-row" data-trip-id="${escapeHtml(dep.trip_id)}" data-origin-stop-id="${escapeHtml(dep.stop_id)}" data-origin-seq="${escapeHtml(dep.stop_sequence)}" data-current-ids="${idsAttr}">
          <button type="button" class="dep-row-trigger" aria-expanded="false">
            <div class="dep-row-time">
              <span>${formatHHMM(dep.departure_time)}</span>
              ${isToday ? `<div class="dep-row-soon" data-dep-secs="${dep.departure_secs}">${remaining || ''}</div>` : ''}
            </div>
            <div class="dep-row-bar" style="background:${barColor}" aria-hidden="true"></div>
            <div class="dep-row-info">
              <div class="dep-row-route">
                <span>${escapeHtml(dep.routeName)}</span>
                ${dep.poleLabel ? `<span class="pole-badge">${escapeHtml(dep.poleLabel)}</span>` : ''}
              </div>
              <div class="dep-row-headsign">→ ${escapeHtml(dep.trip_headsign)}</div>
              ${isToday ? `<div data-rt-key="${escapeHtml(rtKey)}" data-base-secs="${dep.departure_secs}">${rtInitialHtml}</div>` : ''}
            </div>
          </button>
          <div class="dep-row-actions">
            <a href="${escapeHtml(dep.busLocUrl)}" target="_blank" rel="noopener noreferrer" class="busloc-link" title="公式バスロケーションで接近情報を確認">📡接近</a>
            <span class="dep-row-badge" style="background:${badgeBg}; color:${badgeCol}">${companyLabel}</span>
          </div>
        </div>
      </div>`;
  }

  function renderInitialTimetableWelcome() {
    const container = $('#departures-container');
    if (!container) return;

    const chipsHtml = POPULAR_STOP_NAMES
      .map(name => stopGroupByName.get(name))
      .filter(Boolean)
      .map(s => `<button type="button" class="popular-stop-chip" data-stop-name="${escapeHtml(s.name)}">🚌 ${escapeHtml(s.name)}</button>`)
      .join('');

    container.innerHTML = `
      <div class="glass-card welcome-card">
        <h2 class="welcome-title">よく使われるバス停・駅</h2>
        <p class="welcome-desc">上の検索ボックスからバス停名やよみがなで検索するか、主要なバス停をタップして時刻表を表示できます。</p>
        <div class="popular-stops-grid">
          ${chipsHtml}
        </div>
      </div>`;

    container.querySelectorAll('.popular-stop-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        if (timetableAutocomplete) timetableAutocomplete.setQuery(btn.dataset.stopName);
      });
    });
  }

  /**
   * 本日表示時の「まもなく発車するバス」スポットライトHTMLを生成する
   */
  function buildSpotlightHtml(filteredDeps, isToday) {
    if (!isToday || filteredDeps.length === 0) return '';
    const nowSecs = currentTimeSecs();
    const upcoming = filteredDeps.filter(d => d.departure_secs >= nowSecs).slice(0, 2);
    if (upcoming.length === 0) return '';

    const cards = upcoming.map(dep => {
      const rem = formatRemaining(dep.departure_secs);
      const rtKey = buildRtKey(dep.trip_id, dep.stop_id);
      const rtInitialHtml = buildRealtimeBadgesHtml(realtimeState.trips[rtKey], dep.departure_secs, true);
      return `
        <div class="spotlight-item">
          <div class="spotlight-time-block">
            <span class="spotlight-time">${formatHHMM(dep.departure_time)}</span>
            <span class="spotlight-countdown" data-dep-secs="${dep.departure_secs}" data-countdown-kind="spotlight">${rem || '予定時刻'}</span>
          </div>
          <div class="spotlight-meta">
            <div class="spotlight-dest">→ ${escapeHtml(dep.destStopName || dep.trip_headsign)}</div>
            <div class="spotlight-route">
              <span>${escapeHtml(dep.routeName)}</span>
              ${dep.poleLabel ? `<span class="pole-badge">${escapeHtml(dep.poleLabel)}</span>` : ''}
            </div>
            <div data-rt-key="${escapeHtml(rtKey)}" data-base-secs="${dep.departure_secs}" data-rt-compact="true">${rtInitialHtml}</div>
          </div>
          <a href="${escapeHtml(dep.busLocUrl)}" target="_blank" rel="noopener noreferrer" class="busloc-link" title="接近情報">📡</a>
        </div>`;
    }).join('');

    return `
      <div class="next-bus-spotlight">
        <div class="spotlight-label">
          <span aria-hidden="true">⚡</span>
          <span>まもなく発車するバス</span>
        </div>
        <div class="spotlight-grid ${upcoming.length > 1 ? 'has-two' : ''}">
          ${cards}
        </div>
      </div>`;
  }

  /**
   * 時刻表の本文（方面別グループまたは発車順リスト）HTMLを生成する
   */
  function buildTimetableBodyHtml(filteredDeps, idsAttr, isToday) {
    if (filteredDeps.length === 0) {
      return {
        html: `
          <div class="empty-state">
            <div class="empty-state-text">選択中の絞り込み条件に一致する便はありません</div>
          </div>`,
        groupCount: 0
      };
    }

    if (timetableView === 'chronological') {
      return {
        html: `
          <div class="dep-list">
            ${filteredDeps.map(dep => buildDepRowHtml(dep, idsAttr, isToday)).join('')}
          </div>`,
        groupCount: 0
      };
    }

    const groups = new Map();
    filteredDeps.forEach(dep => {
      const key = dep.destStopName || dep.trip_headsign;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(dep);
    });

    const sortedGroups = Array.from(groups.entries()).sort((a, b) => a[1][0].departure_secs - b[1][0].departure_secs);
    const groupCount = sortedGroups.length;
    const autoOpen = groupCount <= 2;

      const groupsHtml = sortedGroups.map(([destName, arr]) => {
      const nextDep = arr.find(d => !d.isPastCandidate) || arr[0];
      const remaining = isToday ? formatRemaining(nextDep.departure_secs) : null;
      const companyLabel = nextDep.isIchibata ? '一畑' : '市営';
      const badgeBg = nextDep.isIchibata ? 'var(--ichibata-subtle)' : 'var(--shiei-subtle)';
      const badgeCol = nextDep.isIchibata ? 'var(--ichibata)' : 'var(--shiei)';
      const scheduledCount = arr.filter(d => !d.isPastCandidate).length || arr.length;

      return `
        <details class="dir-group" ${autoOpen ? 'open' : ''}>
          <summary class="dir-header">
            <div class="dir-header-summary">
              <div class="dir-dest">→ ${escapeHtml(destName)}</div>
              <div class="dir-next-info">
                <span class="dir-next-time">${formatHHMM(nextDep.departure_time)}</span>
                <span class="dir-next-route">${escapeHtml(nextDep.routeName)}</span>
                ${nextDep.poleLabel ? `<span class="pole-badge">${escapeHtml(nextDep.poleLabel)}</span>` : ''}
                ${isToday ? `<span class="dir-next-remaining" data-dep-secs="${nextDep.departure_secs}">${remaining || ''}</span>` : ''}
                <span class="dir-next-company" style="background:${badgeBg}; color:${badgeCol}">${companyLabel}</span>
              </div>
            </div>
            <span class="dir-count-badge">${scheduledCount}本</span>
          </summary>
          <div class="dir-body">
            <div class="dep-list">
              ${arr.map(dep => buildDepRowHtml(dep, idsAttr, isToday)).join('')}
            </div>
          </div>
        </details>`;
    }).join('');

    return {
      html: `<div class="dir-groups-container">${groupsHtml}</div>`,
      groupCount
    };
  }

  /**
   * 時刻表のサブコントロール（表示方式・事業者・のりば絞り込み・一括開閉）のイベントを登録する
   */
  function bindTimetableControlEvents(container, stopGroup) {
    setupFavStopButton(container.querySelector('.fav-toggle-btn'));
    container.querySelector('.share-url-btn')?.addEventListener('click', copyShareUrl);

    container.querySelectorAll('[data-tt-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        timetableView = btn.dataset.ttView;
        handleStopSelected(stopGroup, false);
      });
    });

    container.querySelectorAll('[data-op-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        timetableOperatorFilter = btn.dataset.opFilter;
        handleStopSelected(stopGroup, false);
      });
    });

    container.querySelectorAll('[data-pole-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        timetablePoleFilter = btn.dataset.poleFilter;
        handleStopSelected(stopGroup, false);
      });
    });

    const toggleAllBtn = container.querySelector('#tt-toggle-all-dirs');
    if (toggleAllBtn) {
      toggleAllBtn.addEventListener('click', () => {
        const detailsList = container.querySelectorAll('.dir-group');
        const shouldOpen = toggleAllBtn.getAttribute('aria-expanded') !== 'true';
        detailsList.forEach(d => { d.open = shouldOpen; });
        toggleAllBtn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
        toggleAllBtn.textContent = shouldOpen ? 'すべて閉じる' : 'すべて展開';
      });
    }
  }

  function handleStopSelected(stopGroup, resetFilters = true) {
    if (!stopGroup) return;
    const isNewStop = !currentTimetableStopGroup || currentTimetableStopGroup.name !== stopGroup.name;
    currentTimetableStopGroup = stopGroup;

    if (resetFilters && isNewStop) {
      timetableOperatorFilter = 'all';
      timetablePoleFilter = 'all';
    }

    const container = $('#departures-container');
    const ttDateInput = $('#timetable-date');
    const selectedDateStr = (ttDateInput && ttDateInput.value)
      ? ttDateInput.value.replace(/-/g, '')
      : todayYYYYMMDD();
    const isToday = selectedDateStr === todayYYYYMMDD();

    const { services: activeServices, isFallback } = getActiveServicesForDate(selectedDateStr);
    updateFeedNoticeBanner(selectedDateStr, isFallback);

    const timeFilter = (timetableMode === 'all' || !isToday) ? '00:00' : null;
    const allDeps = getDeparturesForStopGroup(stopGroup, selectedDateStr, timeFilter, activeServices, isToday && realtimeState.enabled);

    syncUrlState({
      tab: 'timetable',
      stop: stopGroup.name,
      date: selectedDateStr !== todayYYYYMMDD() ? selectedDateStr : '',
      mode: timetableMode !== 'now' ? timetableMode : ''
    });

    const isFav = FavoritesManager.isFavStop(stopGroup.name);
    const favIcon = isFav ? '★' : '☆';
    const favClass = isFav ? 'fav-active' : '';
    const scheduledCountTotal = allDeps.filter(d => !d.isPastCandidate).length;
    const subTitleLabel = (timetableMode === 'all' || !isToday)
      ? `${formatDateSlash(selectedDateStr)} 始発〜終車（全${allDeps.length}本）`
      : `本日これからの発車（残り${scheduledCountTotal}本）`;

    if (allDeps.length === 0) {
      container.innerHTML = `
        <div class="glass-card">
          <div class="departures-header">
            <div>
              <h2 class="departures-station-name">${escapeHtml(stopGroup.name)}</h2>
              <div class="departures-date">${escapeHtml(formatDateSlash(selectedDateStr))} の運行予定はありません</div>
            </div>
            <div class="header-actions-row">
              <button type="button" class="share-url-btn" title="この時刻表のURLを共有">🔗 共有</button>
              <button type="button" class="fav-toggle-btn ${favClass}" data-stop-name="${escapeHtml(stopGroup.name)}" aria-label="${isFav ? 'お気に入りから解除' : 'お気に入りに登録'}" aria-pressed="${isFav}">${favIcon}</button>
            </div>
          </div>
          <div class="empty-state">
            <div class="empty-state-icon" aria-hidden="true">🚌</div>
            <div class="empty-state-text">該当する発車予定はありません</div>
            ${isToday && timetableMode === 'now' ? `
              <div style="margin-top:0.85rem;">
                <button type="button" id="btn-empty-show-all" class="route-quick-btn">🌅 本日の始発〜終車を見る</button>
              </div>` : ''}
          </div>
        </div>`;
      setupFavStopButton(container.querySelector('.fav-toggle-btn'));
      container.querySelector('.share-url-btn')?.addEventListener('click', copyShareUrl);
      container.querySelector('#btn-empty-show-all')?.addEventListener('click', () => {
        timetableMode = 'all';
        $$('.tt-mode-btn').forEach(b => {
          const active = b.dataset.ttMode === 'all';
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        handleStopSelected(stopGroup, false);
      });
      return;
    }

    // 事業者・のりば選択肢の抽出
    const hasMunicipal = allDeps.some(d => !d.isIchibata);
    const hasIchibata = allDeps.some(d => d.isIchibata);
    const poles = [...new Set(allDeps.map(d => d.poleLabel).filter(Boolean))].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

    // フィルタ適用
    const filteredDeps = allDeps.filter(d => {
      if (timetableOperatorFilter === 'municipal' && d.isIchibata) return false;
      if (timetableOperatorFilter === 'ichibata' && !d.isIchibata) return false;
      if (timetablePoleFilter !== 'all' && d.poleLabel !== timetablePoleFilter) return false;
      return true;
    });

    const spotlightHtml = buildSpotlightHtml(filteredDeps, isToday);

    let operatorChipsHtml = '';
    if (hasMunicipal && hasIchibata) {
      operatorChipsHtml = `
        <button type="button" class="filter-chip ${timetableOperatorFilter === 'all' ? 'active' : ''}" data-op-filter="all">全社</button>
        <button type="button" class="filter-chip shiei ${timetableOperatorFilter === 'municipal' ? 'active' : ''}" data-op-filter="municipal">松江市営</button>
        <button type="button" class="filter-chip ichibata ${timetableOperatorFilter === 'ichibata' ? 'active' : ''}" data-op-filter="ichibata">一畑バス</button>`;
    }

    let poleChipsHtml = '';
    if (poles.length > 1) {
      poleChipsHtml = `
        <div class="tt-filter-chips" aria-label="のりば絞り込み">
          <button type="button" class="filter-chip ${timetablePoleFilter === 'all' ? 'active' : ''}" data-pole-filter="all">全のりば</button>
          ${poles.map(p => `<button type="button" class="filter-chip ${timetablePoleFilter === p ? 'active' : ''}" data-pole-filter="${escapeHtml(p)}">${escapeHtml(p)}</button>`).join('')}
        </div>`;
    }

    const idsAttr = escapeHtml(JSON.stringify(stopGroup.ids));
    const { html: bodyContentHtml, groupCount } = buildTimetableBodyHtml(filteredDeps, idsAttr, isToday);

    container.innerHTML = `
      <div class="glass-card">
        <div class="departures-header">
          <div>
            <h2 class="departures-station-name">${escapeHtml(stopGroup.name)}</h2>
            <div class="departures-date">${escapeHtml(subTitleLabel)}</div>
          </div>
          <div class="header-actions-row">
            <button type="button" class="share-url-btn" title="この時刻表のURLを共有">🔗 共有</button>
            <button type="button" class="fav-toggle-btn ${favClass}" data-stop-name="${escapeHtml(stopGroup.name)}" aria-label="${isFav ? 'お気に入りから解除' : 'お気に入りに登録'}" aria-pressed="${isFav}">${favIcon}</button>
          </div>
        </div>
        ${spotlightHtml}
        <div class="tt-subcontrols">
          <div class="tt-subcontrols-top">
            <div class="tt-filter-chips">
              <button type="button" class="filter-chip ${timetableView === 'direction' ? 'active' : ''}" data-tt-view="direction">方面別</button>
              <button type="button" class="filter-chip ${timetableView === 'chronological' ? 'active' : ''}" data-tt-view="chronological">発車順</button>
              ${operatorChipsHtml}
            </div>
            ${timetableView === 'direction' && groupCount > 1 ? `
              <button type="button" id="tt-toggle-all-dirs" class="tt-expand-all-btn" aria-expanded="${groupCount <= 2 ? 'true' : 'false'}">
                ${groupCount <= 2 ? 'すべて閉じる' : 'すべて展開'}
              </button>` : ''}
          </div>
          ${poleChipsHtml}
        </div>
        ${bodyContentHtml}
      </div>`;

    bindTimetableControlEvents(container, stopGroup);

    // 本日の時刻表表示時はユーザートリガーでリアルタイム運行状況・混雑予測を取得
    if (isToday && filteredDeps.length > 0) {
      const nowSecs = currentTimeSecs();
      const targetDeps = filteredDeps
        .filter(d => d.departure_secs >= nowSecs - RT_PAST_LOOKBACK_SECS)
        .slice(0, 30);
      const reqList = targetDeps.map(d => ({
        tripId: d.trip_id,
        boardStopId: d.stop_id,
        boardSeq: parseInt(d.stop_sequence, 10)
      }));
      realtimeState.lastTripRequests = reqList;
      if (realtimeState.enabled) {
        requestRealtimeUpdate(reqList);
      }
    }
  }

  function setupFavStopButton(btn) {
    if (!btn) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const stopName = btn.dataset.stopName;
      const isNowFav = FavoritesManager.toggleStop(stopName);
      btn.textContent = isNowFav ? '★' : '☆';
      btn.classList.toggle('fav-active', isNowFav);
      btn.setAttribute('aria-pressed', isNowFav ? 'true' : 'false');
      btn.setAttribute('aria-label', isNowFav ? 'お気に入りから解除' : 'お気に入りに登録');
      renderFavStops();
      showToast(isNowFav ? `「${stopName}」をお気に入りに追加しました` : `「${stopName}」をお気に入りから外しました`);
    });
  }

  // ===== 経路検索タブのロジック =====
  function showRouteFormError(msg) {
    const errEl = $('#route-form-error');
    if (!errEl) return;
    if (!msg) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
      return;
    }
    errEl.textContent = `⚠️ ${msg}`;
    errEl.classList.remove('hidden');
  }

  function searchDirectRoutes(fromGroup, toGroup, dateStr, timeStr, searchType, activeServicesOverride = null) {
    const activeServices = activeServicesOverride || getActiveServicesForDate(dateStr).services;
    const routesFound = [];
    const showPole = fromGroup.ids.length > 1;
    const toIdSet = new Set(toGroup.ids);

    let targetSecs = 0;
    if (searchType === 'first') {
      targetSecs = 0;
    } else if (searchType === 'last') {
      targetSecs = 24 * 3600 - 1;
    } else if (timeStr) {
      targetSecs = parseTimeToSecs(timeStr) ?? currentTimeSecs();
    } else {
      targetSecs = currentTimeSecs();
    }

    // 同一便が循環等で出発バス停群を複数回通るケースにも対応するため (trip_id + from_seq) で重複管理する
    const checkedPairs = new Set();

    fromGroup.ids.forEach(fromId => {
      const fromRecords = stopTimesByStopId[fromId] || [];
      fromRecords.forEach(stFrom => {
        const tripId = stFrom.trip_id;
        const fromSeq = parseInt(stFrom.stop_sequence, 10);
        const pairKey = `${tripId}#${fromSeq}`;
        if (checkedPairs.has(pairKey)) return;
        checkedPairs.add(pairKey);

        const trip = gtfsData.trips[tripId];
        if (!trip || !activeServices.has(trip.service_id)) return;

        if (searchType === 'departure' && stFrom.departure_secs < targetSecs) return;
        if (searchType === 'arrival' && stFrom.departure_secs > targetSecs) return;

        const tripStopTimes = stopTimesByTripId[tripId] || [];
        const stTo = tripStopTimes.find(
          st => toIdSet.has(st.stop_id) && parseInt(st.stop_sequence, 10) > fromSeq
        );

        if (stTo) {
          const arrivalSecs = parseTimeToSecs(stTo.arrival_time) ?? stTo.departure_secs;
          if (searchType === 'arrival' && arrivalSecs > targetSecs) return;

          const route = gtfsData.routes[trip.route_id];
          const routeName = getDisplayRouteName(trip, route, tripId);
          const agencyName = route ? (gtfsData.agency[route.agency_id] || '路線バス') : '路線バス';

          routesFound.push({
            trip_id: tripId,
            from_stop_id: stFrom.stop_id,
            to_stop_id: stTo.stop_id,
            from_seq: stFrom.stop_sequence,
            to_seq: stTo.stop_sequence,
            poleLabel: showPole ? getPoleLabel(stFrom.stop_id) : '',
            fare: getFare(stFrom.stop_id, stTo.stop_id),
            busLocUrl: sanitizeExternalUrl(route && route.route_url, getStopBusLocUrl(stFrom.stop_id)),
            routeName,
            agencyName,
            isIchibata: agencyName.includes('一畑'),
            trip_headsign: trip.trip_headsign || '不明',
            departure_time: stFrom.departure_time || '',
            departure_secs: stFrom.departure_secs,
            arrival_time: stTo.arrival_time || stTo.departure_time || '',
            arrival_secs: arrivalSecs,
            durationSecs: Math.max(0, arrivalSecs - stFrom.departure_secs)
          });
        }
      });
    });

    if (searchType === 'last') {
      routesFound.sort((a, b) => b.departure_secs - a.departure_secs);
    } else if (searchType === 'arrival') {
      routesFound.sort((a, b) => b.arrival_secs - a.arrival_secs || b.departure_secs - a.departure_secs);
    } else {
      routesFound.sort((a, b) => a.departure_secs - b.departure_secs || a.arrival_secs - b.arrival_secs);
    }

    return routesFound;
  }

  function searchTransferRoutes(fromGroup, toGroup, dateStr, timeStr, searchType, activeServicesOverride = null) {
    const activeServices = activeServicesOverride || getActiveServicesForDate(dateStr).services;
    const MIN_TRANSFER_SECS = 5 * 60;
    const MAX_TRANSFER_SECS = 45 * 60;
    const limitSecs = (searchType === 'arrival' && timeStr) ? parseTimeToSecs(timeStr) : null;
    const candidatesByFirstTrip = new Map();

    MAJOR_TRANSFER_HUBS.forEach(hubName => {
      if (hubName === fromGroup.name || hubName === toGroup.name) return;
      const hubGroup = stopGroupByName.get(hubName);
      if (!hubGroup) return;

      // 到着時刻指定時は、指定到着時刻から逆算して間に合う leg1 を遅い便優先で探索する
      const leg1Type = (searchType === 'arrival') ? 'arrival' : searchType;
      const leg1Routes = searchDirectRoutes(fromGroup, hubGroup, dateStr, timeStr, leg1Type, activeServices);
      if (leg1Routes.length === 0) return;

      const leg2All = searchDirectRoutes(hubGroup, toGroup, dateStr, '00:00', 'first', activeServices);
      if (leg2All.length === 0) return;

      // 到着指定時は制限時刻以前に着く leg2 だけを対象にする
      const eligibleLeg2 = (limitSecs != null)
        ? leg2All.filter(l2 => l2.arrival_secs <= limitSecs)
        : leg2All;
      if (eligibleLeg2.length === 0) return;

      leg1Routes.slice(0, 30).forEach(l1 => {
        if (limitSecs != null && l1.arrival_secs + MIN_TRANSFER_SECS > limitSecs) return;

        const minDep2 = l1.arrival_secs + MIN_TRANSFER_SECS;
        const maxDep2 = l1.arrival_secs + MAX_TRANSFER_SECS;

        const matchingLeg2 = eligibleLeg2.find(l2 => (
          l2.trip_id !== l1.trip_id &&
          l2.departure_secs >= minDep2 &&
          l2.departure_secs <= maxDep2
        ));

        if (matchingLeg2) {
          const waitMins = Math.round((matchingLeg2.departure_secs - l1.arrival_secs) / 60);
          const totalDurationSecs = Math.max(0, matchingLeg2.arrival_secs - l1.departure_secs);
          const totalFare = (l1.fare != null && matchingLeg2.fare != null) ? (l1.fare + matchingLeg2.fare) : null;

          const existing = candidatesByFirstTrip.get(l1.trip_id);
          const isBetter = !existing || (
            searchType === 'arrival'
              ? (matchingLeg2.arrival_secs > existing.arrival_secs ||
                (matchingLeg2.arrival_secs === existing.arrival_secs && totalDurationSecs < existing.totalDurationSecs))
              : (matchingLeg2.arrival_secs < existing.arrival_secs)
          );

          if (isBetter) {
            candidatesByFirstTrip.set(l1.trip_id, {
              hubName,
              hubGroup,
              leg1: l1,
              leg2: matchingLeg2,
              waitMins,
              departure_secs: l1.departure_secs,
              arrival_secs: matchingLeg2.arrival_secs,
              totalDurationSecs,
              totalFare
            });
          }
        }
      });
    });

    const results = Array.from(candidatesByFirstTrip.values());
    if (searchType === 'last') {
      results.sort((a, b) => b.departure_secs - a.departure_secs);
    } else if (searchType === 'arrival') {
      results.sort((a, b) => b.arrival_secs - a.arrival_secs || b.departure_secs - a.departure_secs);
    } else {
      results.sort((a, b) => a.arrival_secs - b.arrival_secs || a.departure_secs - b.departure_secs);
    }
    return results.slice(0, 4);
  }

  /**
   * 入力された停留所名を柔軟に解決（完全一致 -> NFKC正規化一致）
   */
  function resolveStopGroupByInput(inputName) {
    const exact = stopGroupByName.get(inputName);
    if (exact) return exact;
    const norm = normalizeSearchText(inputName);
    return stopIndex.find(s => s.normName === norm) || null;
  }

  function handleRouteSearch() {
    showRouteFormError('');
    const fromInputVal = $('#route-from-input').value.trim();
    const toInputVal = $('#route-to-input').value.trim();
    const resultsContainer = $('#route-results-container');

    if (!fromInputVal || !toInputVal) {
      showRouteFormError('出発バス停と到着バス停の両方を入力してください。');
      return;
    }

    const fromGroup = resolveStopGroupByInput(fromInputVal);
    const toGroup = resolveStopGroupByInput(toInputVal);

    if (!fromGroup) {
      showRouteFormError(`出発地「${fromInputVal}」に一致するバス停が見つかりません。候補から選択してください。`);
      return;
    }
    if (!toGroup) {
      showRouteFormError(`到着地「${toInputVal}」に一致するバス停が見つかりません。候補から選択してください。`);
      return;
    }
    if (fromGroup.name === toGroup.name) {
      showRouteFormError('出発地と到着地に同じバス停が指定されています。');
      return;
    }

    // 入力欄も正規名に揃える
    $('#route-from-input').value = fromGroup.name;
    $('#route-to-input').value = toGroup.name;

    resultsContainer.innerHTML = `
      <div class="glass-card">
        <div class="loading-container">
          <div class="spinner" aria-hidden="true"></div>
          <div class="loading-text">直通便・乗り継ぎ便を探索中...</div>
        </div>
      </div>`;

    const dateVal = $('#route-date').value.replace(/-/g, '') || todayYYYYMMDD();
    const timeVal = $('#route-time').value || null;
    const typeVal = $('#route-type').value || 'departure';

    syncUrlState({
      tab: 'route',
      from: fromGroup.name,
      to: toGroup.name,
      date: dateVal !== todayYYYYMMDD() ? dateVal : '',
      time: timeVal || '',
      type: typeVal !== 'departure' ? typeVal : ''
    });

    setTimeout(() => {
      const { services: activeServices, isFallback } = getActiveServicesForDate(dateVal);
      updateFeedNoticeBanner(dateVal, isFallback);

      const directRoutes = searchDirectRoutes(fromGroup, toGroup, dateVal, timeVal, typeVal, activeServices);
      const transferRoutes = directRoutes.length <= 2
        ? searchTransferRoutes(fromGroup, toGroup, dateVal, timeVal, typeVal, activeServices)
        : [];
      lastRouteSearchState = {
        directRoutes,
        transferRoutes,
        fromGroup,
        toGroup,
        dateVal,
        typeVal,
        limit: INITIAL_ROUTE_RESULTS_LIMIT
      };
      renderRouteResults(resultsContainer, lastRouteSearchState);
    }, 40);
  }

  function buildTransferCardsHtml(transferRoutes, fromGroup, toGroup, isToday = false) {
    if (!transferRoutes || transferRoutes.length === 0) return '';
    const cards = transferRoutes.map(tr => {
      const totalMins = Math.round(tr.totalDurationSecs / 60);
      const currentIds = [...fromGroup.ids, ...tr.hubGroup.ids, ...toGroup.ids];
      const idsAttr = escapeHtml(JSON.stringify(currentIds));
      const rtKey1 = buildRtKey(tr.leg1.trip_id, tr.leg1.from_stop_id, tr.leg1.to_stop_id);
      const rtKey2 = buildRtKey(tr.leg2.trip_id, tr.leg2.from_stop_id, tr.leg2.to_stop_id);
      const rtHtml1 = isToday ? buildRealtimeBadgesHtml(realtimeState.trips[rtKey1], tr.leg1.departure_secs, true) : '';
      const rtHtml2 = isToday ? buildRealtimeBadgesHtml(realtimeState.trips[rtKey2], tr.leg2.departure_secs, true) : '';

      return `
        <div class="transfer-card" data-trip-id="${escapeHtml(tr.leg1.trip_id)}" data-leg2-trip-id="${escapeHtml(tr.leg2.trip_id)}" data-origin-stop-id="${escapeHtml(tr.leg1.from_stop_id)}" data-dest-stop-id="${escapeHtml(tr.leg1.to_stop_id)}" data-origin-seq="${escapeHtml(tr.leg1.from_seq)}" data-dest-seq="${escapeHtml(tr.leg1.to_seq)}" data-leg2-origin-stop-id="${escapeHtml(tr.leg2.from_stop_id)}" data-leg2-dest-stop-id="${escapeHtml(tr.leg2.to_stop_id)}" data-leg2-origin-seq="${escapeHtml(tr.leg2.from_seq)}" data-leg2-dest-seq="${escapeHtml(tr.leg2.to_seq)}" data-current-ids="${idsAttr}">
          <button type="button" class="transfer-card-trigger" aria-expanded="false">
            <div class="transfer-header">
              <div class="transfer-times">
                ${formatHHMM(tr.leg1.departure_time)} <span style="color:var(--text-muted);" aria-hidden="true">→</span> ${formatHHMM(tr.leg2.arrival_time)}
              </div>
              <div class="transfer-badges">
                <span class="duration-badge">乗換1回・計${totalMins}分</span>
                ${tr.totalFare != null ? `<span class="fare-badge">合算 ¥${tr.totalFare}</span>` : ''}
              </div>
            </div>
            <div class="transfer-leg-row">
              <span class="transfer-leg-time">${formatHHMM(tr.leg1.departure_time)}〜${formatHHMM(tr.leg1.arrival_time)}</span>
              <span style="color:${tr.leg1.isIchibata ? 'var(--ichibata)' : 'var(--shiei)'};" aria-hidden="true">●</span>
              <span style="font-weight:700;">${escapeHtml(tr.leg1.routeName)}</span>
              ${tr.leg1.fare != null ? `<span style="color:var(--text-muted); font-size:0.75rem;">(¥${tr.leg1.fare})</span>` : ''}
            </div>
            ${isToday ? `<div data-rt-key="${escapeHtml(rtKey1)}" data-base-secs="${tr.leg1.departure_secs}" data-rt-compact="true">${rtHtml1}</div>` : ''}
            <div class="transfer-wait-row">
              🔄 <strong>${escapeHtml(tr.hubName)}</strong> で乗り継ぎ（待ち ${tr.waitMins}分）
            </div>
            <div class="transfer-leg-row">
              <span class="transfer-leg-time">${formatHHMM(tr.leg2.departure_time)}〜${formatHHMM(tr.leg2.arrival_time)}</span>
              <span style="color:${tr.leg2.isIchibata ? 'var(--ichibata)' : 'var(--shiei)'};" aria-hidden="true">●</span>
              <span style="font-weight:700;">${escapeHtml(tr.leg2.routeName)}</span>
              ${tr.leg2.fare != null ? `<span style="color:var(--text-muted); font-size:0.75rem;">(¥${tr.leg2.fare})</span>` : ''}
            </div>
            ${isToday ? `<div data-rt-key="${escapeHtml(rtKey2)}" data-base-secs="${tr.leg2.departure_secs}" data-rt-compact="true">${rtHtml2}</div>` : ''}
          </button>
        </div>`;
    }).join('');

    return `
      <div class="section-label" style="margin-top:1.25rem; margin-bottom:0.5rem;">🔄 主要バス停での1回乗り継ぎ候補（タップで停車駅）</div>
      ${cards}`;
  }

  function renderRouteResults(container, state) {
    const { directRoutes, transferRoutes, fromGroup, toGroup, dateVal, typeVal, limit } = state;
    const isToday = dateVal === todayYYYYMMDD();
    const isFavRoute = FavoritesManager.isFavRoute(fromGroup.name, toGroup.name);
    const favIcon = isFavRoute ? '★' : '☆';
    const favClass = isFavRoute ? 'fav-active' : '';

    if (directRoutes.length === 0 && (!transferRoutes || transferRoutes.length === 0)) {
      const showTomorrowBtn = isToday && typeVal === 'departure';
      container.innerHTML = `
        <div class="glass-card">
          <div class="empty-state">
            <div class="empty-state-icon" aria-hidden="true">🗺️</div>
            <div class="empty-state-text">指定条件で直通・主要拠点乗り継ぎできるバス便はありません</div>
            <p style="color:var(--text-secondary); font-size:0.84rem; margin: 0.5rem auto 0; max-width:40ch;">
              本日の最終便が終了しているか、徒歩を含む乗り継ぎが必要な区間です。
            </p>
            ${showTomorrowBtn ? `
              <div style="margin-top:0.9rem;">
                <button type="button" id="btn-search-tomorrow-first" class="route-quick-btn">🌅 明日の始発を検索する</button>
              </div>` : ''}
            <div class="external-links-row">
              <a href="https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(fromGroup.name + ' バス停')}&destination=${encodeURIComponent(toGroup.name + ' バス停')}&travelmode=transit" target="_blank" rel="noopener noreferrer" class="ext-link-btn">🗺️ Google マップで検索</a>
              <a href="https://transit.yahoo.co.jp/search/result?from=${encodeURIComponent(fromGroup.name)}&to=${encodeURIComponent(toGroup.name)}" target="_blank" rel="noopener noreferrer" class="ext-link-btn">🔍 Yahoo! 路線情報</a>
            </div>
          </div>
        </div>`;

      container.querySelector('#btn-search-tomorrow-first')?.addEventListener('click', () => {
        $('#route-date').value = dateOffsetISO(1);
        $('#route-time').value = '05:00';
        $('#route-type').value = 'first';
        handleRouteSearch();
      });
      return;
    }

    const visibleRoutes = directRoutes.slice(0, limit);
    const remainingCount = Math.max(0, directRoutes.length - visibleRoutes.length);

    const routesHtml = visibleRoutes.map(r => {
      const durationMins = Math.round(r.durationSecs / 60);
      const remaining = isToday ? formatRemaining(r.departure_secs) : null;
      const currentIds = [...fromGroup.ids, ...toGroup.ids];
      const idsAttr = escapeHtml(JSON.stringify(currentIds));
      const rtKey = buildRtKey(r.trip_id, r.from_stop_id, r.to_stop_id);
      const rt = isToday ? realtimeState.trips[rtKey] : null;
      const rtInitialHtml = isToday ? buildRealtimeBadgesHtml(rt, r.departure_secs, false) : '';
      const canceledClass = (isRealtimeFreshNow() && rt && rt.isCanceled) ? 'is-canceled' : '';

      return `
        <div class="departure-card ${canceledClass}" data-trip-id="${escapeHtml(r.trip_id)}" data-origin-stop-id="${escapeHtml(r.from_stop_id)}" data-dest-stop-id="${escapeHtml(r.to_stop_id)}" data-origin-seq="${escapeHtml(r.from_seq)}" data-dest-seq="${escapeHtml(r.to_seq)}" data-current-ids="${idsAttr}">
          <button type="button" class="departure-card-trigger" aria-expanded="false">
            <div class="departure-card-main">
              <div class="route-times-col">
                <span class="departure-time">${formatHHMM(r.departure_time)}</span>
                <span class="arrival-time-sub">↓ ${formatHHMM(r.arrival_time)}</span>
              </div>
              <div class="route-color-bar" style="background:${r.isIchibata ? 'var(--ichibata)' : 'var(--shiei)'}" aria-hidden="true"></div>
              <div class="departure-info">
                <div class="departure-route">
                  <span>${escapeHtml(r.routeName)}</span>
                  <span class="duration-badge">直通 ${durationMins}分</span>
                  ${r.fare != null ? `<span class="fare-badge">¥${r.fare}</span>` : ''}
                  ${r.poleLabel ? `<span class="pole-badge">${escapeHtml(r.poleLabel)}</span>` : ''}
                  ${remaining ? `<span class="dir-next-remaining" data-dep-secs="${r.departure_secs}">${remaining}</span>` : ''}
                </div>
                <div class="departure-headsign">→ ${escapeHtml(r.trip_headsign)}行</div>
                ${isToday ? `<div data-rt-key="${escapeHtml(rtKey)}" data-base-secs="${r.departure_secs}">${rtInitialHtml}</div>` : ''}
              </div>
            </div>
          </button>
          <div class="departure-card-footer">
            <span>${r.isIchibata ? '🔴 一畑バス' : '🔵 松江市営バス'}</span>
            <a href="${escapeHtml(r.busLocUrl)}" target="_blank" rel="noopener noreferrer" class="busloc-link">📡 接近情報</a>
          </div>
        </div>`;
    }).join('');

    const showMoreHtml = remainingCount > 0
      ? `<button type="button" id="btn-route-show-more" class="show-more-btn">さらに表示（残り${remainingCount}件）</button>`
      : '';

    const transferHtml = buildTransferCardsHtml(transferRoutes, fromGroup, toGroup, isToday);

    container.innerHTML = `
      <div class="results-header-bar">
        <div class="section-label" style="margin-bottom:0;">
          ${directRoutes.length > 0 ? `直通検索結果（${visibleRoutes.length}/${directRoutes.length}件・タップで停車駅）` : '直通便なし（乗り継ぎ候補を表示）'}
        </div>
        <div class="header-actions-row">
          <button type="button" class="share-url-btn" title="この検索結果のURLを共有">🔗 共有</button>
          <button type="button" class="fav-toggle-route-btn ${favClass}" data-from="${escapeHtml(fromGroup.name)}" data-to="${escapeHtml(toGroup.name)}" aria-pressed="${isFavRoute}">
            ${favIcon} 経路を保存
          </button>
        </div>
      </div>
      ${routesHtml}
      ${showMoreHtml}
      ${transferHtml}
      <div style="text-align:center; margin-top:1.25rem;">
        <span style="font-size:0.75rem; color:var(--text-muted);">その他の乗り継ぎ・徒歩ルートを検索：</span>
        <div class="external-links-row">
          <a href="https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(fromGroup.name + ' バス停')}&destination=${encodeURIComponent(toGroup.name + ' バス停')}&travelmode=transit" target="_blank" rel="noopener noreferrer" class="ext-link-btn">🗺️ Google マップ</a>
          <a href="https://transit.yahoo.co.jp/search/result?from=${encodeURIComponent(fromGroup.name)}&to=${encodeURIComponent(toGroup.name)}" target="_blank" rel="noopener noreferrer" class="ext-link-btn">🔍 Yahoo! 路線情報</a>
        </div>
      </div>`;

    container.querySelector('#btn-route-show-more')?.addEventListener('click', () => {
      state.limit += 10;
      renderRouteResults(container, state);
    });

    const favBtn = container.querySelector('.fav-toggle-route-btn');
    if (favBtn) {
      favBtn.addEventListener('click', () => {
        const fromName = favBtn.dataset.from;
        const toName = favBtn.dataset.to;
        const isNowFav = FavoritesManager.toggleRoute(fromName, toName);
        favBtn.textContent = `${isNowFav ? '★' : '☆'} 経路を保存`;
        favBtn.classList.toggle('fav-active', isNowFav);
        favBtn.setAttribute('aria-pressed', isNowFav ? 'true' : 'false');
        renderFavRoutes();
        showToast(isNowFav ? `「${fromName} → ${toName}」を保存しました` : '保存済み経路から削除しました');
      });
    }

    container.querySelector('.share-url-btn')?.addEventListener('click', copyShareUrl);

    // 本日の経路検索時は表示中の直通・乗換便のリアルタイム運行状況＆混雑予測を取得
    if (isToday) {
      const reqList = [];
      visibleRoutes.forEach(r => {
        reqList.push({
          tripId: r.trip_id,
          boardStopId: r.from_stop_id,
          alightStopId: r.to_stop_id,
          boardSeq: parseInt(r.from_seq, 10),
          alightSeq: parseInt(r.to_seq, 10)
        });
      });
      (transferRoutes || []).forEach(tr => {
        reqList.push({
          tripId: tr.leg1.trip_id,
          boardStopId: tr.leg1.from_stop_id,
          alightStopId: tr.leg1.to_stop_id,
          boardSeq: parseInt(tr.leg1.from_seq, 10),
          alightSeq: parseInt(tr.leg1.to_seq, 10)
        });
        reqList.push({
          tripId: tr.leg2.trip_id,
          boardStopId: tr.leg2.from_stop_id,
          alightStopId: tr.leg2.to_stop_id,
          boardSeq: parseInt(tr.leg2.from_seq, 10),
          alightSeq: parseInt(tr.leg2.to_seq, 10)
        });
      });
      realtimeState.lastTripRequests = reqList.slice(0, 40);
      if (realtimeState.enabled && reqList.length > 0) {
        requestRealtimeUpdate(reqList.slice(0, 40));
      }
    }
  }

  // ===== お気に入り一覧の描画 =====
  function renderFavStops() {
    const container = $('#fav-stops-container');
    if (!container) return;
    const favs = FavoritesManager.getStops();
    if (favs.length === 0) {
      container.innerHTML = '';
      return;
    }

    const chipsHtml = favs.map(name => `
      <div class="fav-chip-wrap">
        <button type="button" class="fav-item-btn" data-name="${escapeHtml(name)}">
          <span style="color:var(--amber);" aria-hidden="true">★</span>
          <span>${escapeHtml(name)}</span>
        </button>
        <button type="button" class="fav-remove-btn" data-remove-stop="${escapeHtml(name)}" aria-label="${escapeHtml(name)}をお気に入りから削除" title="削除">✕</button>
      </div>
    `).join('');

    container.innerHTML = `
      <div class="fav-section">
        <div class="section-label">⭐ お気に入りバス停</div>
        <div class="fav-list-container">${chipsHtml}</div>
      </div>`;

    container.querySelectorAll('.fav-item-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (timetableAutocomplete) timetableAutocomplete.setQuery(btn.dataset.name);
      });
    });

    container.querySelectorAll('.fav-remove-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const name = btn.dataset.removeStop;
        FavoritesManager.removeStop(name);
        renderFavStops();
        if (currentTimetableStopGroup && currentTimetableStopGroup.name === name) {
          handleStopSelected(currentTimetableStopGroup, false);
        }
        showToast(`「${name}」をお気に入りから削除しました`);
      });
    });
  }

  function renderFavRoutes() {
    const container = $('#fav-routes-container');
    if (!container) return;
    const favs = FavoritesManager.getRoutes();
    if (favs.length === 0) {
      container.innerHTML = '';
      return;
    }

    const chipsHtml = favs.map(r => `
      <div class="fav-chip-wrap">
        <button type="button" class="fav-item-btn fav-route-btn" data-from="${escapeHtml(r.from)}" data-to="${escapeHtml(r.to)}">
          <span style="color:var(--amber);" aria-hidden="true">★</span>
          <span>${escapeHtml(r.from)} → ${escapeHtml(r.to)}</span>
        </button>
        <button type="button" class="fav-remove-btn" data-remove-from="${escapeHtml(r.from)}" data-remove-to="${escapeHtml(r.to)}" aria-label="${escapeHtml(r.from)}から${escapeHtml(r.to)}を削除" title="削除">✕</button>
      </div>
    `).join('');

    container.innerHTML = `
      <div class="fav-section">
        <div class="section-label">⭐ 保存済み経路</div>
        <div class="fav-list-container">${chipsHtml}</div>
      </div>`;

    container.querySelectorAll('.fav-route-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        $('#route-from-input').value = btn.dataset.from;
        $('#route-to-input').value = btn.dataset.to;
        routeFromAC?.syncClearButton();
        routeToAC?.syncClearButton();
        handleRouteSearch();
      });
    });

    container.querySelectorAll('.fav-remove-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const removedFrom = btn.dataset.removeFrom;
        const removedTo = btn.dataset.removeTo;
        FavoritesManager.removeRoute(removedFrom, removedTo);
        renderFavRoutes();

        // 表示中の経路検索結果の保存ボタン状態も同期する
        const activeFavBtn = $('#route-results-container .fav-toggle-route-btn');
        if (activeFavBtn && activeFavBtn.dataset.from === removedFrom && activeFavBtn.dataset.to === removedTo) {
          activeFavBtn.textContent = '☆ 経路を保存';
          activeFavBtn.classList.remove('fav-active');
          activeFavBtn.setAttribute('aria-pressed', 'false');
        }
        showToast('保存済み経路から削除しました');
      });
    });
  }

  // ===== タブ切り替え（ARIA + hidden="until-found" + キーボード対応） =====
  function switchTab(tabId) {
    $$('.tab-btn').forEach(btn => {
      const active = btn.dataset.tab === tabId;
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.setAttribute('tabindex', active ? '0' : '-1');
    });

    $$('.tab-pane').forEach(pane => {
      const active = pane.id === `${tabId}-tab`;
      if (active) {
        pane.hidden = false;
      } else {
        pane.hidden = 'until-found';
      }
    });
  }

  // ===== 途中停留所タイムライン生成 =====
  function buildTimelineHtml(stopTimes, currentIds, originStopId, destStopId = '', originSeq = '', destSeq = '') {
    const originIdx = originSeq
      ? stopTimes.findIndex(st => String(st.stop_sequence) === String(originSeq))
      : (originStopId ? stopTimes.findIndex(st => st.stop_id === originStopId) : -1);
    const destIdx = destSeq
      ? stopTimes.findIndex((st, idx) => String(st.stop_sequence) === String(destSeq) && idx > originIdx)
      : (destStopId ? stopTimes.findIndex((st, idx) => st.stop_id === destStopId && idx > originIdx) : -1);

    return stopTimes.map((st, idx) => {
      const name = stopNameById[st.stop_id] || '不明';
      const isOrigin = originIdx !== -1 && idx === originIdx;
      const isDest = destIdx !== -1 && idx === destIdx;
      const isCurrent = isOrigin || isDest || currentIds.includes(st.stop_id);
      const isOutside = (originIdx !== -1 && idx < originIdx) || (destIdx !== -1 && idx > destIdx);

      const stepFare = (originIdx !== -1 && idx > originIdx && (destIdx === -1 || idx <= destIdx))
        ? getFare(originStopId, st.stop_id)
        : null;

      return `
        <div class="timeline-stop ${isCurrent ? 'current' : ''} ${isOrigin ? 'is-origin' : ''} ${isDest ? 'is-dest' : ''} ${isOutside ? 'is-outside' : ''}">
          <div class="timeline-stop-main">
            <div class="timeline-time">${formatHHMM(st.departure_time)}</div>
            <div class="timeline-node" aria-hidden="true"></div>
            <div class="timeline-name">
              <span>${escapeHtml(name)}</span>
              ${isOrigin ? '<span class="tl-role-badge origin">乗車</span>' : ''}
              ${isDest ? '<span class="tl-role-badge dest">降車</span>' : ''}
              ${stepFare != null ? `<span class="fare-badge">¥${stepFare}</span>` : ''}
            </div>
          </div>
          <div class="timeline-actions">
            <button type="button" class="timeline-action-btn" data-tl-action="timetable" data-stop-name="${escapeHtml(name)}">🕐時刻表</button>
            <button type="button" class="timeline-action-btn" data-tl-action="route-to" data-stop-name="${escapeHtml(name)}">🏁ここへ</button>
          </div>
        </div>`;
    }).join('');
  }

  // ===== URLクエリから初期状態を復元 =====
  function restoreStateFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    const stop = params.get('stop');
    const from = params.get('from');
    const to = params.get('to');
    const date = params.get('date');
    const time = params.get('time');
    const type = params.get('type');
    const mode = params.get('mode');

    if (tab === 'timetable' || (stop && !from)) {
      switchTab('timetable');
      if (date && date.length === 8 && $('#timetable-date')) {
        $('#timetable-date').value = `${date.substring(0, 4)}-${date.substring(4, 6)}-${date.substring(6, 8)}`;
      }
      if (mode === 'all') {
        timetableMode = 'all';
        $$('.tt-mode-btn').forEach(b => {
          const active = b.dataset.ttMode === 'all';
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      }
      if (stop && timetableAutocomplete) {
        timetableAutocomplete.setQuery(stop);
      } else {
        renderInitialTimetableWelcome();
      }
    } else if (from && to) {
      switchTab('route');
      $('#route-from-input').value = from;
      $('#route-to-input').value = to;
      routeFromAC?.syncClearButton();
      routeToAC?.syncClearButton();
      if (date && date.length === 8) {
        $('#route-date').value = `${date.substring(0, 4)}-${date.substring(4, 6)}-${date.substring(6, 8)}`;
      }
      if (time) $('#route-time').value = time;
      if (type && VALID_SEARCH_TYPES.has(type)) $('#route-type').value = type;
      handleRouteSearch();
      renderInitialTimetableWelcome();
    } else {
      renderInitialTimetableWelcome();
    }
  }

  // ===== 残り時間バッジの定期更新（DOMを破壊せずテキスト更新＆クライアント側鮮度切れ監視） =====
  function startCountdownRefresh() {
    if (countdownInterval) clearInterval(countdownInterval);
    countdownInterval = setInterval(() => {
      const nowSecs = currentTimeSecs();
      document.querySelectorAll('[data-dep-secs]').forEach(el => {
        const depSecs = parseInt(el.dataset.depSecs, 10);
        if (isNaN(depSecs)) return;
        const rem = formatRemaining(depSecs);
        if (rem) {
          el.textContent = rem;
        } else if (el.dataset.countdownKind === 'spotlight') {
          el.textContent = depSecs < nowSecs ? '発車済' : '予定時刻';
        } else {
          el.textContent = '';
        }
      });

      // リアルタイム情報の最終取得から3分以上経過していれば自動的に鮮度切れフォールバック
      if (realtimeState.enabled && realtimeState.ok && !isRealtimeFreshNow()) {
        renderRealtimePanels();
        applyRealtimeBadgesToDom();
      }
    }, 30000);
  }

  // ===== 起動処理 & イベント登録 =====
  function initTabsAndInputs() {
    timetableAutocomplete = initAutocomplete({
      input: $('#stop-search-input'),
      dropdown: $('#stop-search-results'),
      clearBtn: $('#stop-search-clear'),
      onSelect: (stop) => handleStopSelected(stop, true)
    });

    const ttDateInput = $('#timetable-date');
    if (ttDateInput) {
      ttDateInput.value = dateOffsetISO(0);
      ttDateInput.addEventListener('change', () => {
        if (currentTimetableStopGroup) handleStopSelected(currentTimetableStopGroup, false);
      });
    }

    $('#btn-timetable-today')?.addEventListener('click', () => {
      if (ttDateInput) ttDateInput.value = dateOffsetISO(0);
      if (currentTimetableStopGroup) handleStopSelected(currentTimetableStopGroup, false);
    });

    $$('.tt-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        timetableMode = btn.dataset.ttMode || 'now';
        $$('.tt-mode-btn').forEach(b => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        if (currentTimetableStopGroup) handleStopSelected(currentTimetableStopGroup, false);
      });
    });

    $('#btn-matsue-station')?.addEventListener('click', () => {
      timetableAutocomplete?.setQuery('松江駅');
    });

    const departuresContainer = $('#departures-container');
    const showNearbyError = (message) => {
      departuresContainer.innerHTML = `
        <div class="glass-card">
          <div class="nearby-error" role="alert">
            <span aria-hidden="true" style="font-size:1.5rem;">⚠️</span>
            <div class="nearby-error-text">${escapeHtml(message)}</div>
          </div>
        </div>`;
    };

    $('#btn-nearby-stops')?.addEventListener('click', () => {
      if (!navigator.geolocation) {
        showNearbyError('お使いのブラウザは位置情報サービスに対応していません。');
        return;
      }

      departuresContainer.innerHTML = `
        <div class="glass-card">
          <div class="nearby-loading">
            <div class="nearby-loading-spinner" aria-hidden="true"></div>
            <div class="loading-text" style="font-size:0.875rem; color:var(--text-secondary);">現在地周辺のバス停を探しています...</div>
          </div>
        </div>`;

      navigator.geolocation.getCurrentPosition(
        (position) => {
          const { latitude: lat, longitude: lon } = position.coords;
          const nearby = stopIndex
            .filter(s => s.lat != null && s.lon != null)
            .map(s => ({ stopGroup: s, distance: getDistance(lat, lon, s.lat, s.lon) }))
            .sort((a, b) => a.distance - b.distance)
            .slice(0, 6);

          if (nearby.length === 0) {
            showNearbyError('近くにバス停が見つかりませんでした。');
            return;
          }

          const rowsHtml = nearby.map(item => {
            const distStr = item.distance < 1000
              ? `${Math.round(item.distance)}m`
              : `${(item.distance / 1000).toFixed(1)}km`;
            return `
              <button type="button" class="nearby-stop-row" data-stop-name="${escapeHtml(item.stopGroup.name)}">
                <span class="nearby-stop-name">🚌 ${escapeHtml(item.stopGroup.name)}</span>
                <span class="nearby-stop-dist">${distStr}</span>
              </button>`;
          }).join('');

          departuresContainer.innerHTML = `
            <div class="glass-card">
              <div class="departures-header">
                <div>
                  <h2 class="departures-station-name">📍 現在地周辺のバス停</h2>
                  <div class="departures-date">タップすると時刻表を表示します</div>
                </div>
              </div>
              <div class="nearby-stops-list">${rowsHtml}</div>
            </div>`;
        },
        (error) => {
          let errMsg = '位置情報の取得に失敗しました。';
          if (error.code === 1) errMsg = '位置情報の利用が許可されていません。ブラウザの設定を確認してください。';
          else if (error.code === 2) errMsg = '位置情報を特定できませんでした。';
          else if (error.code === 3) errMsg = '位置情報の取得がタイムアウトしました。';
          showNearbyError(errMsg);
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
      );
    });

    routeFromAC = initAutocomplete({
      input: $('#route-from-input'),
      dropdown: $('#route-from-results'),
      clearBtn: $('#route-from-clear'),
      onSelect: () => showRouteFormError(''),
      onInputChange: () => showRouteFormError('')
    });

    routeToAC = initAutocomplete({
      input: $('#route-to-input'),
      dropdown: $('#route-to-results'),
      clearBtn: $('#route-to-clear'),
      onSelect: () => showRouteFormError(''),
      onInputChange: () => showRouteFormError('')
    });

    $('#btn-route-from-matsue')?.addEventListener('click', () => routeFromAC?.setQuery('松江駅'));
    $('#btn-route-from-onsen')?.addEventListener('click', () => routeFromAC?.setQuery('松江しんじ湖温泉駅'));
    $('#btn-route-to-matsue')?.addEventListener('click', () => routeToAC?.setQuery('松江駅'));
    $('#btn-route-to-izumo')?.addEventListener('click', () => routeToAC?.setQuery('ＪＲ出雲市駅'));

    const fillNearestStop = (acInstance, inputEl) => {
      if (!navigator.geolocation) {
        showRouteFormError('お使いのブラウザは位置情報サービスに対応していません。');
        return;
      }
      const originalPlaceholder = inputEl.placeholder;
      inputEl.placeholder = '現在地を取得中...';
      navigator.geolocation.getCurrentPosition(
        (position) => {
          inputEl.placeholder = originalPlaceholder;
          const { latitude: lat, longitude: lon } = position.coords;
          let nearest = null;
          let minDist = Infinity;
          stopIndex.forEach(s => {
            if (s.lat != null && s.lon != null) {
              const dist = getDistance(lat, lon, s.lat, s.lon);
              if (dist < minDist) {
                minDist = dist;
                nearest = s;
              }
            }
          });
          if (nearest) {
            acInstance?.setQuery(nearest.name);
            showToast(`最寄りの「${nearest.name}」（約${Math.round(minDist)}m）を設定しました`);
          } else {
            showRouteFormError('近くにバス停が見つかりませんでした。');
          }
        },
        () => {
          inputEl.placeholder = originalPlaceholder;
          showRouteFormError('位置情報の取得に失敗しました。設定をご確認ください。');
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
      );
    };

    $('#btn-route-from-nearby')?.addEventListener('click', () => fillNearestStop(routeFromAC, $('#route-from-input')));
    $('#btn-route-to-nearby')?.addEventListener('click', () => fillNearestStop(routeToAC, $('#route-to-input')));

    const swapBtn = $('#route-swap-btn');
    swapBtn?.addEventListener('click', () => {
      const fromInput = $('#route-from-input');
      const toInput = $('#route-to-input');
      const tmp = fromInput.value;
      fromInput.value = toInput.value;
      toInput.value = tmp;
      routeFromAC?.syncClearButton();
      routeToAC?.syncClearButton();
      swapBtn.classList.add('swapping');
      setTimeout(() => swapBtn.classList.remove('swapping'), 250);
      if (fromInput.value.trim() && toInput.value.trim()) {
        handleRouteSearch();
      }
    });

    $('#btn-route-now')?.addEventListener('click', () => {
      $('#route-date').value = dateOffsetISO(0);
      $('#route-time').value = nowHHMM();
      $('#route-type').value = 'departure';
      showToast('現在の日時にリセットしました');
    });

    $('#route-search-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleRouteSearch();
    });

    $('#route-date').value = dateOffsetISO(0);
    $('#route-time').value = nowHHMM();
  }

  function loadGTFS() {
    const overlay = $('#loading-overlay');
    const progress = $('#loading-progress');

    try {
      if (!window.GTFS_DATA) {
        throw new Error('GTFSデータファイル (gtfs_data.js) が読み込まれていません。');
      }
      Object.assign(gtfsData, window.GTFS_DATA);
      const feedStart = formatDateSlash(gtfsData.feed_info && gtfsData.feed_info.start_date) || '不明';
      console.log(`松江・出雲バスナビ ${APP_VERSION} (GTFS ${feedStart}改正版) Loaded`);
      progress.textContent = '停留所・時刻表インデックスを構築中...';

      setTimeout(() => {
        buildIndex();
        initTabsAndInputs();
        restoreStateFromUrl();
        startCountdownRefresh();
        initRealtimeConfig();
        overlay.classList.add('fade-out');
      }, 30);
    } catch (err) {
      console.error(err);
      progress.innerHTML = `<span style="color:var(--rose); font-weight:700;">読み込みエラー: ${escapeHtml(err.message)}</span>`;
    }
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.protocol === 'http:')) {
      navigator.serviceWorker.register('./sw.js').catch(err => {
        console.warn('ServiceWorker registration skipped:', err);
      });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    registerServiceWorker();

    $('#toast-close-btn')?.addEventListener('click', hideToast);

    // タブ切り替え & キーボード操作（ArrowLeft/Right/Home/End）
    const tabBtns = Array.from($$('.tab-btn'));
    tabBtns.forEach((btn, idx) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
      btn.addEventListener('keydown', (e) => {
        let nextIdx = null;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabBtns.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabBtns.length) % tabBtns.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = tabBtns.length - 1;
        if (nextIdx != null) {
          e.preventDefault();
          const target = tabBtns[nextIdx];
          target.focus();
          switchTab(target.dataset.tab);
        }
      });
    });

    // hidden="until-found" によるページ内検索ヒット時の自動タブ切り替え
    $$('.tab-pane').forEach(pane => {
      pane.addEventListener('beforematch', () => {
        const tabId = pane.id.replace(/-tab$/, '');
        switchTab(tabId);
      });
    });

    // クリック委譲（タイムライン操作・発車行展開・経路カード展開・周辺バス停）
    document.addEventListener('click', (e) => {
      const tlActionBtn = e.target.closest('.timeline-action-btn');
      if (tlActionBtn) {
        e.stopPropagation();
        const action = tlActionBtn.dataset.tlAction;
        const stopName = tlActionBtn.dataset.stopName;
        if (!stopName) return;

        if (action === 'timetable') {
          switchTab('timetable');
          timetableAutocomplete?.setQuery(stopName);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } else if (action === 'route-to') {
          switchTab('route');
          const fromInput = $('#route-from-input');
          const toInput = $('#route-to-input');
          if (fromInput && !fromInput.value.trim() && currentTimetableStopGroup) {
            fromInput.value = currentTimetableStopGroup.name;
          }
          if (toInput) toInput.value = stopName;
          routeFromAC?.syncClearButton();
          routeToAC?.syncClearButton();
          if (fromInput?.value.trim() && toInput?.value.trim()) {
            handleRouteSearch();
          }
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        return;
      }

      if (e.target.closest('a')) return;

      const nearbyRow = e.target.closest('.nearby-stop-row');
      if (nearbyRow) {
        const stopName = nearbyRow.dataset.stopName;
        if (stopName) timetableAutocomplete?.setQuery(stopName);
        return;
      }

      // 時刻表タブの発車行トグル
      const rowTrigger = e.target.closest('.dep-row-trigger');
      if (rowTrigger) {
        const row = rowTrigger.closest('.dep-row');
        const wrap = row?.closest('.dep-row-wrap');
        if (!row || !wrap) return;

        const existingDetails = wrap.querySelector('.dep-row-details');
        if (existingDetails) {
          existingDetails.remove();
          row.classList.remove('expanded');
          rowTrigger.setAttribute('aria-expanded', 'false');
          return;
        }

        const tripId = row.dataset.tripId;
        if (!tripId) return;
        const originStopId = row.dataset.originStopId || '';
        const originSeq = row.dataset.originSeq || '';
        let currentIds = [];
        try { currentIds = JSON.parse(row.dataset.currentIds || '[]'); } catch {}

        const stopTimes = stopTimesByTripId[tripId] || [];
        const timelineHtml = buildTimelineHtml(stopTimes, currentIds, originStopId, '', originSeq);

        const detailsDiv = document.createElement('div');
        detailsDiv.className = 'dep-row-details';
        detailsDiv.innerHTML = `
          <div class="timeline-container">
            <div class="timeline-line" aria-hidden="true"></div>
            ${timelineHtml}
          </div>`;

        row.classList.add('expanded');
        rowTrigger.setAttribute('aria-expanded', 'true');
        wrap.appendChild(detailsDiv);
        return;
      }

      // 経路検索タブのカードトグル
      const cardTrigger = e.target.closest('.departure-card-trigger, .transfer-card-trigger');
      if (cardTrigger) {
        const card = cardTrigger.closest('.departure-card, .transfer-card');
        if (!card) return;

        const existing = card.querySelector('.trip-details');
        if (existing) {
          existing.remove();
          card.classList.remove('expanded');
          cardTrigger.setAttribute('aria-expanded', 'false');
          return;
        }

        const tripId = card.dataset.tripId;
        if (!tripId) return;
        const leg2TripId = card.dataset.leg2TripId || '';
        const originStopId = card.dataset.originStopId || '';
        const destStopId = card.dataset.destStopId || '';
        const originSeq = card.dataset.originSeq || '';
        const destSeq = card.dataset.destSeq || '';
        const leg2OriginStopId = card.dataset.leg2OriginStopId || '';
        const leg2DestStopId = card.dataset.leg2DestStopId || '';
        const leg2OriginSeq = card.dataset.leg2OriginSeq || '';
        const leg2DestSeq = card.dataset.leg2DestSeq || '';
        let currentIds = [];
        try { currentIds = JSON.parse(card.dataset.currentIds || '[]'); } catch {}

        const stopTimes1 = stopTimesByTripId[tripId] || [];
        const timelineHtml1 = buildTimelineHtml(stopTimes1, currentIds, originStopId, destStopId, originSeq, destSeq);

        let leg2SectionHtml = '';
        if (leg2TripId) {
          const stopTimes2 = stopTimesByTripId[leg2TripId] || [];
          const timelineHtml2 = buildTimelineHtml(stopTimes2, currentIds, leg2OriginStopId, leg2DestStopId, leg2OriginSeq, leg2DestSeq);
          leg2SectionHtml = `
            <div style="font-size:0.75rem; font-weight:700; color:var(--amber); margin: 0.85rem 0 0.5rem 0.25rem;">🔄 乗り継ぎ後の停車駅</div>
            <div class="timeline-container">
              <div class="timeline-line" aria-hidden="true"></div>
              ${timelineHtml2}
            </div>`;
        }

        const detailsDiv = document.createElement('div');
        detailsDiv.className = 'trip-details';
        detailsDiv.innerHTML = `
          <div class="timeline-container">
            <div class="timeline-line" aria-hidden="true"></div>
            ${timelineHtml1}
          </div>
          ${leg2SectionHtml}`;

        card.appendChild(detailsDiv);
        card.classList.add('expanded');
        cardTrigger.setAttribute('aria-expanded', 'true');
      }
    });

    renderFavStops();
    renderFavRoutes();
    loadGTFS();
  });
})();
