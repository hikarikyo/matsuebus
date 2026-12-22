/**
 * サーバー側 GTFS 静的データインデックス
 * gtfs_data.js を安全に読み込み、停留所ベースID・便の通過区間・座標の高速ルックアップを提供する。
 */

'use strict';

const fs = require('fs');
const path = require('path');

/**
 * HH:MM または HH:MM:SS 形式の時刻文字列を0時からの経過秒数に変換する
 * @param {string} timeStr 時刻文字列
 * @returns {number|null} 経過秒数
 */
function parseTimeToSecs(timeStr) {
  if (!timeStr) return null;
  const parts = String(timeStr).split(':').map(Number);
  if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
  return parts[0] * 3600 + parts[1] * 60 + (Number.isNaN(parts[2]) ? 0 : (parts[2] || 0));
}

/**
 * stop_id から標柱番号を除いたベース停留所IDを取得する
 * @param {string} stopId 停留所ID（例: "101_2"）
 * @returns {string} ベース停留所ID（例: "101"）
 */
function getStopBaseId(stopId) {
  if (!stopId) return '';
  return String(stopId).split('_')[0];
}

/**
 * 2地点間の距離（メートル）をハバーシン公式で計算する
 * @param {number} lat1 緯度1
 * @param {number} lon1 経度1
 * @param {number} lat2 緯度2
 * @param {number} lon2 経度2
 * @returns {number} 距離（メートル）
 */
function getDistanceMeters(lat1, lon1, lat2, lon2) {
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
 * gtfs_data.js から JSON データを抽出してパースする
 * @param {string} filePath gtfs_data.js のパス
 * @returns {object} GTFSデータオブジェクト
 */
function parseGtfsDataFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const assignIdx = raw.indexOf('window.GTFS_DATA =');
  if (assignIdx === -1) {
    throw new Error('gtfs_data.js の形式が不正です（window.GTFS_DATA が見つかりません）。');
  }
  const jsonStart = raw.indexOf('{', assignIdx);
  const jsonEnd = raw.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd === -1 || jsonEnd <= jsonStart) {
    throw new Error('gtfs_data.js から JSON 領域を抽出できませんでした。');
  }
  return JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
}

/**
 * GTFSデータオブジェクトからサーバー用の高速インデックスを構築する
 * @param {object} gtfsData パース済み GTFS_DATA オブジェクト
 * @returns {object} インデックスオブジェクト
 */
function buildStaticIndex(gtfsData) {
  const stopNameByStopId = new Map();
  const stopBaseByStopId = new Map();
  const stopNameByBaseId = new Map();
  const coordAccumByBaseId = new Map();

  for (const stop of (gtfsData.stops || [])) {
    if (!stop.stop_id) continue;
    const baseId = getStopBaseId(stop.stop_id);
    const cleanName = (stop.stop_name || '').replace(/\(.*?\)$/, '').replace(/（.*?）$/, '').trim() || stop.stop_name || '';

    stopNameByStopId.set(stop.stop_id, cleanName);
    stopBaseByStopId.set(stop.stop_id, baseId);
    if (baseId && cleanName && !stopNameByBaseId.has(baseId)) {
      stopNameByBaseId.set(baseId, cleanName);
    }

    const lat = parseFloat(stop.stop_lat);
    const lon = parseFloat(stop.stop_lon);
    if (baseId && Number.isFinite(lat) && Number.isFinite(lon)) {
      const acc = coordAccumByBaseId.get(baseId) || { lat: 0, lon: 0, count: 0 };
      acc.lat += lat;
      acc.lon += lon;
      acc.count += 1;
      coordAccumByBaseId.set(baseId, acc);
    }
  }

  const stopCoordsList = [];
  const stopCoordByBaseId = new Map();
  for (const [baseId, acc] of coordAccumByBaseId.entries()) {
    const coord = { baseId, lat: acc.lat / acc.count, lon: acc.lon / acc.count };
    stopCoordByBaseId.set(baseId, coord);
    stopCoordsList.push(coord);
  }

  // 路線名の簡潔化
  const routeTitleById = new Map();
  for (const [routeId, route] of Object.entries(gtfsData.routes || {})) {
    const longName = route.route_long_name || '';
    const match = longName.match(/【(.*?)】/);
    const title = (match && match[1]) ? match[1] : longName;
    const shortName = route.route_short_name || '';
    routeTitleById.set(routeId, shortName ? `[${shortName}] ${title}` : (title || '路線バス'));
  }

  // 便ごとのメタデータ
  const tripMetaById = new Map();
  for (const [tripId, trip] of Object.entries(gtfsData.trips || {})) {
    const route = (gtfsData.routes || {})[trip.route_id];
    const agencyName = route ? ((gtfsData.agency || {})[route.agency_id] || '路線バス') : '路線バス';
    tripMetaById.set(tripId, {
      tripId,
      routeId: trip.route_id || '',
      serviceId: trip.service_id || '',
      headsign: trip.trip_headsign || '',
      routeName: routeTitleById.get(trip.route_id) || '路線バス',
      agencyName
    });
  }

  // 便ごとの停車時刻列（stop_sequence 昇順）
  const tripStopsById = new Map();
  for (const st of (gtfsData.stop_times || [])) {
    if (!st.trip_id) continue;
    const seq = parseInt(st.stop_sequence, 10);
    const depSecs = typeof st.departure_secs === 'number' ? st.departure_secs : (parseTimeToSecs(st.departure_time) ?? 0);
    const arrSecs = parseTimeToSecs(st.arrival_time) ?? depSecs;
    const entry = {
      stopId: st.stop_id,
      stopBase: getStopBaseId(st.stop_id),
      stopSequence: Number.isNaN(seq) ? 0 : seq,
      arrivalSecs: arrSecs,
      departureSecs: depSecs
    };
    let list = tripStopsById.get(st.trip_id);
    if (!list) {
      list = [];
      tripStopsById.set(st.trip_id, list);
    }
    list.push(entry);
  }

  for (const list of tripStopsById.values()) {
    list.sort((a, b) => a.stopSequence - b.stopSequence);
  }

  /**
   * 緯度経度から最寄りのベース停留所IDを検索する
   * @param {number} lat 緯度
   * @param {number} lon 経度
   * @param {number} maxDistMeters 最大許容距離（メートル）
   * @returns {{ baseId: string, distanceMeters: number } | null}
   */
  function findNearestStopBase(lat, lon, maxDistMeters = 250) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    let bestBase = null;
    let bestDist = maxDistMeters;
    for (const item of stopCoordsList) {
      // 粗い緯度経度バウンディングボックスで早期スキップ（約0.004度 ≒ 400m）
      if (Math.abs(item.lat - lat) > 0.005 || Math.abs(item.lon - lon) > 0.006) continue;
      const dist = getDistanceMeters(lat, lon, item.lat, item.lon);
      if (dist <= bestDist) {
        bestDist = dist;
        bestBase = item.baseId;
      }
    }
    return bestBase ? { baseId: bestBase, distanceMeters: Math.round(bestDist) } : null;
  }

  return {
    feedInfo: gtfsData.feed_info || {},
    stopNameByStopId,
    stopBaseByStopId,
    stopNameByBaseId,
    stopCoordByBaseId,
    tripMetaById,
    tripStopsById,
    findNearestStopBase
  };
}

/**
 * ファイルパスから GTFS 静的インデックスを読み込む
 * @param {string} rootDir プロジェクトルートディレクトリ
 * @returns {object} インデックスオブジェクト
 */
function loadStaticGtfsIndex(rootDir = path.resolve(__dirname, '..')) {
  const filePath = path.join(rootDir, 'gtfs_data.js');
  const data = parseGtfsDataFile(filePath);
  return buildStaticIndex(data);
}

module.exports = {
  parseTimeToSecs,
  getStopBaseId,
  getDistanceMeters,
  parseGtfsDataFile,
  buildStaticIndex,
  loadStaticGtfsIndex
};
