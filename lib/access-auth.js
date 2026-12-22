/**
 * 許可ユーザー向けシンプルアクセス制御モジュール
 *
 * 環境変数 APP_ACCESS_KEY が設定されている場合のみ有効化され、
 * パスコード入力＋HMAC署名付き HttpOnly Cookie（30日有効）でアプリとAPIを保護する。
 *
 * 防御策:
 * - IP 単位およびグローバル全体のログイン失敗レート制限
 * - 失敗時の応答遅延（ブルートフォース対策）
 * - failTracker のサイズ上限＋期限切れ自動パージ（メモリ圧迫防止）
 * - APP_SESSION_SECRET の独立設定を推奨（変更で全セッション一括失効可能）
 */

'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'matsuebus_session';
const SESSION_TTL_SECS = 30 * 24 * 60 * 60; // 30日間
const RATE_WINDOW_MS = 60 * 1000;
const MAX_FAILS_PER_IP_WINDOW = 10;
const MAX_FAILS_GLOBAL_WINDOW = 30;
const MAX_TRACKER_ENTRIES = 500;
const BASE_FAIL_DELAY_MS = 300;
const MAX_FAIL_DELAY_MS = 1500;

/**
 * Cookie ヘッダ文字列をキー・値マップにパースする
 * @param {string} cookieHeader Cookieヘッダ
 * @returns {Record<string, string>}
 */
function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader) return result;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

/**
 * タイミング攻撃に強い文字列比較
 * @param {string} a 比較文字列A
 * @param {string} b 比較文字列B
 * @returns {boolean}
 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * アクセス認証マネージャーを生成する
 * @param {object} options { accessKeysRaw, sessionSecret, nowFn?, delayFn? }
 * @returns {object}
 */
function createAccessAuth(options = {}) {
  const accessKeys = String(options.accessKeysRaw || '')
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);

  const enabled = accessKeys.length > 0;
  const hasDedicatedSecret = Boolean((options.sessionSecret || '').trim());
  const secretBase = (options.sessionSecret || '').trim() || `matsuebus-derived:${accessKeys.join('|')}`;
  const hmacKey = crypto.createHash('sha256').update(secretBase).digest();
  const nowFn = options.nowFn || (() => Date.now());
  const delayFn = options.delayFn || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));

  // IP単位のログイン失敗カウンタ（サイズ上限＋期限切れ掃除付き）
  const failTracker = new Map();
  // 全体（グローバル）のログイン失敗カウンタ（XFF分散や多IP攻撃対策）
  let globalFailWindow = { windowStart: 0, count: 0 };

  /**
   * 期限切れエントリを掃除し、上限超過時は古いエントリを削除する
   * @param {number} now 現在時刻（ミリ秒）
   */
  function pruneFailTracker(now) {
    for (const [ip, rec] of failTracker.entries()) {
      if (now - rec.windowStart > RATE_WINDOW_MS) {
        failTracker.delete(ip);
      }
    }
    while (failTracker.size > MAX_TRACKER_ENTRIES) {
      const oldestKey = failTracker.keys().next().value;
      if (oldestKey === undefined) break;
      failTracker.delete(oldestKey);
    }
  }

  /**
   * 署名付きセッショントークンを生成する
   * @param {number} nowSecs 現在Unix秒
   * @returns {string}
   */
  function createSessionToken(nowSecs = Math.floor(nowFn() / 1000)) {
    const exp = nowSecs + SESSION_TTL_SECS;
    const nonce = crypto.randomBytes(8).toString('hex');
    const payload = `${exp}.${nonce}`;
    const sig = crypto.createHmac('sha256', hmacKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  /**
   * セッショントークンの署名と有効期限を検証する
   * @param {string} token トークン文字列
   * @param {number} nowSecs 現在Unix秒
   * @returns {boolean}
   */
  function verifySessionToken(token, nowSecs = Math.floor(nowFn() / 1000)) {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    const exp = parseInt(expStr, 10);
    if (!Number.isFinite(exp) || exp < nowSecs) return false;
    const expectedSig = crypto.createHmac('sha256', hmacKey).update(`${expStr}.${nonce}`).digest('base64url');
    return safeEqual(sig, expectedSig);
  }

  /**
   * リクエストが認証済みか判定する
   * @param {import('http').IncomingMessage} req リクエスト
   * @returns {boolean}
   */
  function isAuthenticated(req) {
    if (!enabled) return true;
    const cookies = parseCookies(req.headers.cookie);
    return verifySessionToken(cookies[COOKIE_NAME]);
  }

  /**
   * 入力されたパスコードを検証する
   * @param {string} candidate 入力パスコード
   * @returns {boolean}
   */
  function verifyPasscode(candidate) {
    if (!enabled) return true;
    if (!candidate || typeof candidate !== 'string') return false;
    const trimmed = candidate.trim();
    return accessKeys.some(key => safeEqual(trimmed, key));
  }

  /**
   * ログイン試行のレート制限（IP単位および全体）を確認する
   * @param {string} clientIp クライアントIP
   * @returns {boolean} true なら制限超過
   */
  function isRateLimited(clientIp) {
    const now = nowFn();
    if (now - globalFailWindow.windowStart > RATE_WINDOW_MS) {
      globalFailWindow = { windowStart: now, count: 0 };
    }
    if (globalFailWindow.count >= MAX_FAILS_GLOBAL_WINDOW) {
      return true;
    }

    if (failTracker.size > MAX_TRACKER_ENTRIES / 2) {
      pruneFailTracker(now);
    }
    const rec = failTracker.get(clientIp);
    if (!rec) return false;
    if (now - rec.windowStart > RATE_WINDOW_MS) {
      failTracker.delete(clientIp);
      return false;
    }
    return rec.count >= MAX_FAILS_PER_IP_WINDOW;
  }

  /**
   * ログイン失敗を記録し、ブルートフォース抑止のための遅延を適用する
   * @param {string} clientIp クライアントIP
   * @returns {Promise<number>} 適用した遅延ミリ秒
   */
  async function recordFailureAndDelay(clientIp) {
    const now = nowFn();
    if (now - globalFailWindow.windowStart > RATE_WINDOW_MS) {
      globalFailWindow = { windowStart: now, count: 1 };
    } else {
      globalFailWindow.count += 1;
    }

    pruneFailTracker(now);
    const rec = failTracker.get(clientIp);
    let ipCount = 1;
    if (!rec || now - rec.windowStart > RATE_WINDOW_MS) {
      failTracker.set(clientIp, { windowStart: now, count: 1 });
    } else {
      rec.count += 1;
      ipCount = rec.count;
      // LRU的に更新順を末尾へ移動
      failTracker.delete(clientIp);
      failTracker.set(clientIp, rec);
    }

    const delayMs = Math.min(MAX_FAIL_DELAY_MS, BASE_FAIL_DELAY_MS * ipCount);
    if (delayMs > 0) {
      await delayFn(delayMs);
    }
    return delayMs;
  }

  /**
   * ログイン成功時にIPの失敗記録をクリアする
   * @param {string} clientIp クライアントIP
   */
  function clearFailure(clientIp) {
    failTracker.delete(clientIp);
  }

  /**
   * Set-Cookie ヘッダ文字列を生成する
   * @param {boolean} isHttps HTTPS接続か
   * @returns {string}
   */
  function buildSessionCookie(isHttps) {
    const token = createSessionToken();
    const attrs = [
      `${COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/',
      `Max-Age=${SESSION_TTL_SECS}`,
      'HttpOnly',
      'SameSite=Lax'
    ];
    if (isHttps) attrs.push('Secure');
    return attrs.join('; ');
  }

  /**
   * ログアウト用の Cookie 削除ヘッダを生成する
   * @param {boolean} isHttps HTTPS接続か
   * @returns {string}
   */
  function buildClearCookie(isHttps) {
    const attrs = [
      `${COOKIE_NAME}=`,
      'Path=/',
      'Max-Age=0',
      'HttpOnly',
      'SameSite=Lax'
    ];
    if (isHttps) attrs.push('Secure');
    return attrs.join('; ');
  }

  /**
   * アクセシブルなパスコード入力画面 HTML を生成する（Modern Web Guidance 準拠）
   * @param {string} errorMessage エラー表示メッセージ
   * @returns {string}
   */
  function renderLoginPage(errorMessage = '') {
    const safeError = errorMessage
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="color-scheme" content="light dark" />
  <title>アクセス認証 | 松江・出雲バスナビ</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f1f5f9;
      --card: #ffffff;
      --text: #0f172a;
      --muted: #475569;
      --border: rgba(15, 23, 42, 0.22);
      --accent: #1d4ed8;
      --accent-hover: #1e40af;
      --danger: #be123c;
      --danger-bg: rgba(190, 18, 60, 0.1);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #090e1a;
        --card: #111827;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --border: rgba(148, 163, 184, 0.3);
        --accent: #3b82f6;
        --accent-hover: #60a5fa;
        --danger: #fb7185;
        --danger-bg: rgba(251, 113, 133, 0.14);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 1.25rem;
      background: var(--bg);
      color: var(--text);
      font-family: 'Noto Sans JP', system-ui, -apple-system, sans-serif;
      line-height: 1.6;
    }
    main {
      width: 100%;
      max-width: 400px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 1.75rem 1.5rem;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.12);
    }
    h1 {
      margin: 0 0 0.35rem;
      font-size: 1.25rem;
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }
    p.desc {
      margin: 0 0 1.25rem;
      font-size: 0.9rem;
      color: var(--muted);
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
      margin-block-end: 1.15rem;
    }
    label {
      font-weight: 600;
      font-size: 0.92rem;
    }
    .input-wrap {
      display: flex;
      gap: 0.5rem;
    }
    input[type="password"], input[type="text"] {
      flex: 1;
      min-height: 48px;
      padding: 0.65rem 0.85rem;
      font: inherit;
      font-size: max(1rem, 1em);
      color: var(--text);
      background: transparent;
      border: 1.5px solid var(--border);
      border-radius: 10px;
    }
    input:focus-visible, button:focus-visible {
      outline: 3px solid var(--accent);
      outline-offset: 2px;
    }
    .toggle-btn {
      min-height: 48px;
      min-width: 56px;
      padding: 0 0.75rem;
      font: inherit;
      font-size: 0.85rem;
      font-weight: 600;
      color: var(--text);
      background: transparent;
      border: 1.5px solid var(--border);
      border-radius: 10px;
      cursor: pointer;
    }
    .submit-btn {
      width: 100%;
      min-height: 48px;
      padding: 0.75rem 1rem;
      font: inherit;
      font-size: 1rem;
      font-weight: 700;
      color: #ffffff;
      background: var(--accent);
      border: none;
      border-radius: 12px;
      cursor: pointer;
    }
    .submit-btn:hover { background: var(--accent-hover); }
    .error-box {
      margin-block-end: 1rem;
      padding: 0.7rem 0.85rem;
      border-radius: 10px;
      background: var(--danger-bg);
      color: var(--danger);
      font-size: 0.88rem;
      font-weight: 600;
    }
  </style>
</head>
<body>
  <main>
    <h1><span aria-hidden="true">🚌</span>松江・出雲バスナビ</h1>
    <p class="desc">許可されたユーザー向けの専用ページです。共有されたパスコードを入力してください。</p>
    ${safeError ? `<div class="error-box" role="alert">⚠️ ${safeError}</div>` : ''}
    <form method="POST" action="/auth/login">
      <div class="field">
        <label for="passcode">アクセスパスコード</label>
        <div class="input-wrap">
          <input
            id="passcode"
            name="passcode"
            type="password"
            autocomplete="current-password"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            enterkeyhint="done"
            required
            ${safeError ? 'aria-invalid="true"' : ''}
          />
          <button type="button" id="toggle-passcode" class="toggle-btn" aria-pressed="false" aria-label="パスコードを表示">表示</button>
        </div>
      </div>
      <button type="submit" class="submit-btn">ログインして開く</button>
    </form>
  </main>
  <script>
    (function () {
      var input = document.getElementById('passcode');
      var btn = document.getElementById('toggle-passcode');
      if (!input || !btn) return;
      btn.addEventListener('click', function () {
        var showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        btn.setAttribute('aria-pressed', showing ? 'false' : 'true');
        btn.textContent = showing ? '表示' : '隠す';
        btn.setAttribute('aria-label', showing ? 'パスコードを表示' : 'パスコードを隠す');
      });
    })();
  </script>
</body>
</html>`;
  }

  return {
    isEnabled: () => enabled,
    hasDedicatedSecret: () => hasDedicatedSecret,
    isAuthenticated,
    verifyPasscode,
    isRateLimited,
    recordFailureAndDelay,
    clearFailure,
    buildSessionCookie,
    buildClearCookie,
    renderLoginPage
  };
}

module.exports = {
  COOKIE_NAME,
  parseCookies,
  createAccessAuth
};
