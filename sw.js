/**
 * 松江・出雲バスナビ - Service Worker
 * オフラインキャッシュとネットワーク優先更新（Network-First with Cache Fallback）を提供します。
 *
 * セキュリティ・整合性対策:
 * - /api/*・/auth/*・/login・/healthz は一切キャッシュしない
 * - リダイレクトされたレスポンス（例: セッション切れで /login へ飛んだ結果）はキャッシュしない
 * - キャッシュ対象を明示的なコアアセットパス（ホワイトリスト）のみに限定
 */

const CACHE_NAME = 'matsue-bus-nav-v20261222-2';
const CORE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './gtfs_data.js',
  './manifest.json'
];

// ホワイトリスト対象の相対ファイル名（スコープ直下）
const CACHEABLE_FILES = new Set([
  '',
  'index.html',
  'style.css',
  'app.js',
  'gtfs_data.js',
  'manifest.json'
]);

function isCacheableRequestUrl(urlObj) {
  if (urlObj.origin !== self.location.origin) return false;
  if (
    urlObj.pathname.startsWith('/api/') ||
    urlObj.pathname.startsWith('/auth/') ||
    urlObj.pathname === '/login' ||
    urlObj.pathname === '/healthz'
  ) {
    return false;
  }
  const scopePath = new URL(self.registration.scope).pathname;
  if (!urlObj.pathname.startsWith(scopePath)) return false;
  const relPath = urlObj.pathname.slice(scopePath.length);
  return CACHEABLE_FILES.has(relPath);
}

// インストール時にコアアセットを事前キャッシュ
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(CORE_ASSETS);
    }).then(() => self.skipWaiting())
  );
});

// アクティベート時に古いバージョンのキャッシュを削除
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// フェッチ時はネットワーク優先で最新データを取得し、オフライン時はキャッシュから応答
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const reqUrl = new URL(event.request.url);
  if (!isCacheableRequestUrl(reqUrl)) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        // リダイレクト応答（ログイン画面等）やパスが変化した応答はキャッシュしない（H-6対策）
        let finalPathMatches = false;
        try {
          const finalUrl = new URL(response.url || event.request.url);
          finalPathMatches = finalUrl.origin === reqUrl.origin && finalUrl.pathname === reqUrl.pathname;
        } catch {}

        if (
          response &&
          response.status === 200 &&
          response.type === 'basic' &&
          !response.redirected &&
          finalPathMatches
        ) {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone);
          });
        }
        return response;
      })
      .catch(() => {
        return caches.match(event.request, { ignoreSearch: true });
      })
  );
});
