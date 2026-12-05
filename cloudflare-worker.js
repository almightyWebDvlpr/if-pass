/**
 * Cloudflare Worker v4: Живий GPS-радар бортів + Табло прибуття на зупинку (t=3)
 * Працює поверх офіційного фіду city.dozor.tech (місто: iv-frankivsk).
 * КП «Електроавтотранс» (Івано-Франківськ).
 */

const CITY_SLUG = 'iv-frankivsk';
const DOZOR_BASE = 'https://city.dozor.tech';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};

let sessionCookie = '';
let sessionExp = 0;
let cachedCatalog = null;
let catalogExp = 0;

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

function angleDiff(a, b) {
  return Math.abs(((a - b) % 360 + 540) % 360 - 180);
}

function extractBoardNumber(gNb) {
  const s = String(gNb || '').trim();
  if (!s) return '';
  const dashed = s.match(/(\d{2})[-\s](\d{2})/);
  if (dashed) return dashed[1] + dashed[2];
  const four = s.match(/(\d{4})/);
  if (four && !/^0+$/.test(four[1])) return four[1];
  const three = s.match(/(\d{3})/);
  if (three && !/^0+$/.test(three[1])) return '0' + three[1];
  return '';
}

function cleanRouteTitle(nmField) {
  let raw = '';
  if (Array.isArray(nmField)) {
    raw = nmField[1] || nmField[0] || '';
  } else if (typeof nmField === 'string') {
    raw = nmField;
  }
  return raw.replace(/^\.?№\s*[ТTАA]?\d+\s*/i, '').trim();
}

async function ensureCookie(forceRefresh = false) {
  if (!forceRefresh && sessionCookie && Date.now() < sessionExp) {
    return sessionCookie;
  }

  const initRes = await fetch(`${DOZOR_BASE}/ua`, {
    headers: { 'User-Agent': UA }
  });

  let rawCookies = [];
  if (typeof initRes.headers.getSetCookie === 'function') {
    rawCookies = initRes.headers.getSetCookie();
  } else {
    const single = initRes.headers.get('set-cookie') || '';
    rawCookies = single.split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
  }

  const jar = new Map();
  for (const c of rawCookies) {
    const pair = c.split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }

  jar.set('gts.web.city', CITY_SLUG);
  sessionCookie = Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  sessionExp = Date.now() + 12 * 60 * 1000;
  return sessionCookie;
}

async function getMunicipalCatalog() {
  if (cachedCatalog && Date.now() < catalogExp) {
    return cachedCatalog;
  }

  let cookie = await ensureCookie(false);
  let res = await fetch(`${DOZOR_BASE}/data?t=1`, {
    headers: {
      'Cookie': cookie,
      'Referer': `${DOZOR_BASE}/ua`,
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': UA
    }
  });

  let text = await res.text();
  if (!text) {
    cookie = await ensureCookie(true);
    res = await fetch(`${DOZOR_BASE}/data?t=1`, {
      headers: {
        'Cookie': cookie,
        'Referer': `${DOZOR_BASE}/ua`,
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': UA
      }
    });
    text = await res.text();
  }

  const json = JSON.parse(text);
  const rawRoutes = Array.isArray(json?.data) ? json.data : [];

  const routes = new Map();
  const stopsMap = new Map();

  for (const r of rawRoutes) {
    const carriers = Array.isArray(r.crs) ? r.crs.join(' ') : '';
    const isEat = carriers.toLowerCase().includes('електроавтотранс') || r.inf === '{2}' || r.inf === '{1}';
    if (!isEat) continue;

    const ref = String(r.sNm || '').trim();
    const type = r.inf === '{2}' ? 'trolleybus' : 'bus';
    const title = cleanRouteTitle(r.nm);
    const routeStops = [];

    for (const z of (r.zns || [])) {
      const sLat = z.ctr?.lat ?? z.pt?.lat;
      const sLon = z.ctr?.lng ?? z.pt?.lng;
      if (typeof sLat !== 'number' || typeof sLon !== 'number') continue;
      const sName = Array.isArray(z.nm) ? (z.nm[1] || z.nm[0] || '') : String(z.nm || '');
      routeStops.push({ lat: sLat, lon: sLon });

      if (!stopsMap.has(z.id)) {
        stopsMap.set(z.id, { id: z.id, name: sName, lat: sLat, lon: sLon, routes: [] });
      }
      const st = stopsMap.get(z.id);
      const rKey = `${type}:${ref}`;
      if (!st.routes.some(x => x.key === rKey)) {
        st.routes.push({ key: rKey, type, ref, id: r.id });
      }
    }

    routes.set(r.id, { id: r.id, ref, type, title, stops: routeStops });
  }

  cachedCatalog = {
    routes,
    stops: Array.from(stopsMap.values()),
    allIds: Array.from(routes.keys())
  };
  catalogExp = Date.now() + 30 * 60 * 1000;
  return cachedCatalog;
}

async function fetchDevicesBatch(cookie, idsBatch) {
  const p = idsBatch.join(',');
  const r = await fetch(`${DOZOR_BASE}/data?t=2&p=${p}`, {
    headers: {
      'Cookie': cookie,
      'Referer': `${DOZOR_BASE}/ua`,
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': UA
    }
  });
  const txt = await r.text();
  if (!txt) return [];
  const j = JSON.parse(txt);
  return Array.isArray(j?.data) ? j.data : [];
}

async function fetchStopArrivals(cookie, stopIds) {
  if (!stopIds.length) return [];
  try {
    const r = await fetch(`${DOZOR_BASE}/data?t=3&p=${stopIds.join(',')}`, {
      headers: {
        'Cookie': cookie,
        'Referer': `${DOZOR_BASE}/ua`,
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': UA
      }
    });
    const txt = await r.text();
    if (!txt) return [];
    const j = JSON.parse(txt);
    const d = j?.data;
    if (!d) return [];
    const list = [];
    for (const key of ['a1', 'a2', 'a3']) {
      if (Array.isArray(d[key])) {
        for (const item of d[key]) list.push(item);
      }
    }
    return list;
  } catch {
    return [];
  }
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    try {
      const url = new URL(request.url);
      const lat = parseFloat(url.searchParams.get('lat'));
      const lon = parseFloat(url.searchParams.get('lon'));
      const radius = Math.min(1500, Math.max(80, parseInt(url.searchParams.get('r') || '550', 10)));
      const userHdg = parseFloat(url.searchParams.get('hdg'));
      const userSpd = parseFloat(url.searchParams.get('spd'));

      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return new Response(JSON.stringify({ ok: false, error: 'Передайте параметри ?lat=48.9226&lon=24.7111' }), {
          status: 400,
          headers: CORS_HEADERS
        });
      }

      const catalog = await getMunicipalCatalog();
      const cookie = await ensureCookie(false);

      // 1. Знаходимо найближчу зупинку КП «ЕАТ» та сусідню з тією ж назвою (інший бік вулиці)
      const stopsWithDist = catalog.stops
        .map(st => ({ ...st, dist: haversineMeters(lat, lon, st.lat, st.lon) }))
        .sort((a, b) => a.dist - b.dist);

      const nearestStop = stopsWithDist[0] || null;
      const stopIdsForBoard = [];
      if (nearestStop && nearestStop.dist <= 450) {
        stopIdsForBoard.push(nearestStop.id);
        for (const s of stopsWithDist.slice(1, 5)) {
          if (s.dist <= nearestStop.dist + 55 && s.name === nearestStop.name) {
            stopIdsForBoard.push(s.id);
          }
        }
      }

      // 2. Маршрути, що проходять у радіусі 650 м
      let candidateIds = [];
      for (const [id, rt] of catalog.routes.entries()) {
        if (rt.stops.some(s => haversineMeters(lat, lon, s.lat, s.lon) <= 650)) {
          candidateIds.push(id);
        }
      }
      if (!candidateIds.length) candidateIds = catalog.allIds;

      const chunks = [];
      for (let i = 0; i < candidateIds.length; i += 5) {
        chunks.push(candidateIds.slice(i, i + 5));
      }

      // 3. Паралельно опитуємо живі машини (t=2) та табло прибуття на зупинку (t=3)
      const [batchResults, rawArrivals] = await Promise.all([
        Promise.all(chunks.map(ch => fetchDevicesBatch(cookie, ch))),
        fetchStopArrivals(cookie, stopIdsForBoard)
      ]);

      const vehicles = [];
      const deviceById = new Map();
      const closestByRoute = new Map();

      for (const groupList of batchResults) {
        for (const grp of groupList) {
          const rId = grp.rId ?? grp.aId ?? grp.id;
          const rt = catalog.routes.get(rId);
          if (!rt) continue;

          for (const dev of (grp.dvs || [])) {
            const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat;
            const vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng;
            if (typeof vLat !== 'number' || typeof vLon !== 'number') continue;

            const dist = haversineMeters(lat, lon, vLat, vLon);
            const gNb = String(dev.gNb || dev.bNb || '').trim();
            const board = extractBoardNumber(gNb);
            if (!board) continue;

            const vObj = {
              id: dev.id,
              rId,
              board,
              plate: gNb,
              route: rt.ref,
              type: rt.type,
              title: rt.title,
              dist,
              spd: typeof dev.spd === 'number' ? dev.spd : 0,
              azi: typeof dev.azi === 'number' ? dev.azi : null
            };

            if (dev.id != null) deviceById.set(dev.id, vObj);
            if (!closestByRoute.has(rId) || dist < closestByRoute.get(rId).dist) {
              closestByRoute.set(rId, vObj);
            }

            if (dist > radius) continue;

            let rankDist = dist;
            if (Number.isFinite(userHdg) && userSpd > 2.2 && vObj.azi !== null) {
              if (angleDiff(userHdg, vObj.azi) > 110) rankDist += 120;
            }
            vehicles.push({ ...vObj, rankDist });
          }
        }
      }

      vehicles.sort((a, b) => a.rankDist - b.rankDist);

      // 4. Формуємо табло прибуття (t=3) із прив'язкою бортового номера
      const arrivals = [];
      const seenArr = new Set();

      for (const item of rawArrivals) {
        const rId = item.rId ?? item.aId;
        const rt = catalog.routes.get(rId);
        if (!rt) continue;

        const etaMin = parseInt(item.t, 10);
        if (!Number.isFinite(etaMin) || etaMin < 0 || etaMin > 90) continue;

        const dev = (item.dId != null ? deviceById.get(item.dId) : null) || closestByRoute.get(rId) || null;
        const dedupKey = `${rId}:${etaMin}:${dev?.board || ''}`;
        if (seenArr.has(dedupKey)) continue;
        seenArr.add(dedupKey);

        arrivals.push({
          route: rt.ref,
          type: rt.type,
          title: rt.title,
          eta: etaMin,
          board: dev?.board || '',
          dist: dev?.dist ?? null
        });
      }

      arrivals.sort((a, b) => a.eta - b.eta);

      // Резервний розрахунок ETA з живих машин поруч, якщо t=3 повернув порожній список
      if (!arrivals.length && vehicles.length) {
        for (const v of vehicles.slice(0, 6)) {
          arrivals.push({
            route: v.route,
            type: v.type,
            title: v.title,
            eta: Math.max(1, Math.round(v.dist / 260)),
            board: v.board,
            dist: v.dist
          });
        }
      }

      return new Response(JSON.stringify({
        ok: true,
        city: CITY_SLUG,
        checkedRoutes: candidateIds.length,
        stop: nearestStop && nearestStop.dist <= 450
          ? { id: nearestStop.id, name: nearestStop.name, dist: nearestStop.dist }
          : null,
        vehicles: vehicles.slice(0, 8),
        arrivals: arrivals.slice(0, 10)
      }), { headers: CORS_HEADERS });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err.message || err) }), {
        status: 502,
        headers: CORS_HEADERS
      });
    }
  }
};
