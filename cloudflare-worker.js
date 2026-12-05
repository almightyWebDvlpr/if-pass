/**
 * Cloudflare Worker v6: GPS-радар + Табло зупинки (t=3) + Ручний пошук зупинок + Розклад/Маршрути КП «ЕАТ»
 * Працює поверх офіційного фіду city.dozor.tech (місто: iv-frankivsk).
 *
 * Ендпоінти:
 *  - ?lat=48.9226&lon=24.7111[&r=550]     -> живі машини поруч + найближча зупинка + табло
 *  - ?action=stops[&q=цум][&lat=...&lon=...] -> пошук зупинок КП «ЕАТ» за назвою
 *  - ?stopId=12345                        -> табло прибуття та машини для обраної вручну зупинки
 *  - ?action=routes                       -> повний каталог маршрутів КП «ЕАТ»
 *  - ?action=route&routeId=123            -> зупинки маршруту + живі борти на лінії зараз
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

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/['’`"«».,\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
      const cleanName = sName.trim();
      routeStops.push({ id: z.id, name: cleanName, lat: sLat, lon: sLon });

      if (!stopsMap.has(z.id)) {
        stopsMap.set(z.id, { id: z.id, name: cleanName, norm: normText(cleanName), lat: sLat, lon: sLon, routes: [] });
      }
      const st = stopsMap.get(z.id);
      const rKey = `${type}:${ref}`;
      if (!st.routes.some(x => x.key === rKey)) {
        st.routes.push({ key: rKey, type, ref, id: r.id });
      }
    }

    routes.set(r.id, { id: r.id, ref, type, title, stops: routeStops });
  }

  const groupedByName = new Map();
  for (const st of stopsMap.values()) {
    if (!st.name) continue;
    const key = st.norm;
    if (!groupedByName.has(key)) {
      groupedByName.set(key, {
        id: st.id,
        ids: [st.id],
        name: st.name,
        norm: st.norm,
        lat: st.lat,
        lon: st.lon,
        routes: [...st.routes]
      });
    } else {
      const grp = groupedByName.get(key);
      grp.ids.push(st.id);
      for (const rt of st.routes) {
        if (!grp.routes.some(x => x.key === rt.key)) {
          grp.routes.push(rt);
        }
      }
    }
  }

  cachedCatalog = {
    routes,
    stops: Array.from(stopsMap.values()),
    stopsById: stopsMap,
    groupedStops: Array.from(groupedByName.values()),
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
      const action = url.searchParams.get('action') || '';
      const stopIdParam = url.searchParams.get('stopId');
      const routeIdParam = url.searchParams.get('routeId');
      const latParam = parseFloat(url.searchParams.get('lat'));
      const lonParam = parseFloat(url.searchParams.get('lon'));

      const catalog = await getMunicipalCatalog();

      // РЕЖИМ 1: Каталог усіх маршрутів КП «ЕАТ» (?action=routes)
      if (action === 'routes') {
        const list = Array.from(catalog.routes.values())
          .map(r => ({
            id: r.id,
            ref: r.ref,
            type: r.type,
            title: r.title,
            stopsCount: r.stops.length
          }))
          .sort((a, b) => {
            if (a.type !== b.type) return a.type === 'trolleybus' ? -1 : 1;
            return (parseInt(a.ref, 10) || 999) - (parseInt(b.ref, 10) || 999);
          });

        return new Response(JSON.stringify({ ok: true, routes: list }), { headers: CORS_HEADERS });
      }

      // РЕЖИМ 2: Деталі маршруту + живі борти на лінії (?action=route&routeId=...)
      if (action === 'route' && routeIdParam) {
        const rId = parseInt(routeIdParam, 10);
        const rt = catalog.routes.get(rId);
        if (!rt) {
          return new Response(JSON.stringify({ ok: false, error: 'Маршрут не знайдено' }), {
            status: 404,
            headers: CORS_HEADERS
          });
        }

        const cookie = await ensureCookie(false);
        const rawGroups = await fetchDevicesBatch(cookie, [rId]);
        const activeVehicles = [];

        for (const grp of rawGroups) {
          for (const dev of (grp.dvs || [])) {
            const gNb = String(dev.gNb || dev.bNb || '').trim();
            const board = extractBoardNumber(gNb);
            if (!board) continue;
            activeVehicles.push({
              board,
              plate: gNb,
              spd: typeof dev.spd === 'number' ? dev.spd : 0
            });
          }
        }

        // Унікальні зупинки за порядком проходження
        const seenStopNames = new Set();
        const uniqueStops = [];
        for (const s of rt.stops) {
          const k = normText(s.name);
          if (!s.name || seenStopNames.has(k)) continue;
          seenStopNames.add(k);
          uniqueStops.push({ id: s.id, name: s.name });
        }

        return new Response(JSON.stringify({
          ok: true,
          route: {
            id: rt.id,
            ref: rt.ref,
            type: rt.type,
            title: rt.title,
            stops: uniqueStops,
            vehicles: activeVehicles
          }
        }), { headers: CORS_HEADERS });
      }

      // РЕЖИМ 3: Пошук зупинок вручну (?action=stops&q=...)
      if (action === 'stops') {
        const q = normText(url.searchParams.get('q') || '');
        const hasCoords = Number.isFinite(latParam) && Number.isFinite(lonParam);
        let matches = catalog.groupedStops;

        if (q) {
          const tokens = q.split(' ').filter(Boolean);
          matches = matches
            .filter(st => tokens.every(t => st.norm.includes(t)))
            .sort((a, b) => {
              const aStarts = a.norm.startsWith(q) ? 0 : 1;
              const bStarts = b.norm.startsWith(q) ? 0 : 1;
              if (aStarts !== bStarts) return aStarts - bStarts;
              return b.routes.length - a.routes.length;
            });
        } else if (hasCoords) {
          matches = [...matches].sort(
            (a, b) => haversineMeters(latParam, lonParam, a.lat, a.lon) - haversineMeters(latParam, lonParam, b.lat, b.lon)
          );
        } else {
          matches = [...matches].sort((a, b) => b.routes.length - a.routes.length);
        }

        const out = matches.slice(0, 18).map(st => ({
          id: st.id,
          name: st.name,
          dist: hasCoords ? haversineMeters(latParam, lonParam, st.lat, st.lon) : null,
          routes: st.routes
            .slice()
            .sort((a, b) => (a.type === b.type ? Number(a.ref) - Number(b.ref) : a.type === 'trolleybus' ? -1 : 1))
            .map(r => ({ type: r.type, ref: r.ref }))
        }));

        return new Response(JSON.stringify({ ok: true, stops: out }), { headers: CORS_HEADERS });
      }

      // РЕЖИМ 4: Ручний вибір зупинки (?stopId=...) або GPS (?lat=...&lon=...)
      let lat = latParam;
      let lon = lonParam;
      let manualStop = null;

      if (stopIdParam) {
        const sid = parseInt(stopIdParam, 10);
        const found = catalog.stopsById.get(sid);
        if (!found) {
          return new Response(JSON.stringify({ ok: false, error: 'Зупинку не знайдено' }), {
            status: 404,
            headers: CORS_HEADERS
          });
        }
        manualStop = found;
        lat = found.lat;
        lon = found.lon;
      }

      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return new Response(JSON.stringify({ ok: false, error: 'Передайте ?lat=...&lon=... або ?stopId=... або ?action=routes' }), {
          status: 400,
          headers: CORS_HEADERS
        });
      }

      const radius = Math.min(1500, Math.max(80, parseInt(url.searchParams.get('r') || '550', 10)));
      const userHdg = parseFloat(url.searchParams.get('hdg'));
      const userSpd = parseFloat(url.searchParams.get('spd'));
      const cookie = await ensureCookie(false);

      let nearestStop = null;
      const stopIdsForBoard = [];
      let candidateIds = [];

      if (manualStop) {
        const grp = catalog.groupedStops.find(g => g.norm === manualStop.norm);
        const ids = grp ? grp.ids : [manualStop.id];
        stopIdsForBoard.push(...ids);
        nearestStop = {
          id: manualStop.id,
          name: manualStop.name,
          dist: (Number.isFinite(latParam) && Number.isFinite(lonParam))
            ? haversineMeters(latParam, lonParam, manualStop.lat, manualStop.lon)
            : null,
          manual: true
        };
        const routeSet = new Set();
        for (const rt of (grp ? grp.routes : manualStop.routes)) {
          routeSet.add(rt.id);
        }
        candidateIds = Array.from(routeSet);
      } else {
        const stopsWithDist = catalog.stops
          .map(st => ({ ...st, dist: haversineMeters(lat, lon, st.lat, st.lon) }))
          .sort((a, b) => a.dist - b.dist);

        const topStop = stopsWithDist[0] || null;
        if (topStop && topStop.dist <= 450) {
          nearestStop = { id: topStop.id, name: topStop.name, dist: topStop.dist, manual: false };
          stopIdsForBoard.push(topStop.id);
          for (const s of stopsWithDist.slice(1, 5)) {
            if (s.dist <= topStop.dist + 55 && s.norm === topStop.norm) {
              stopIdsForBoard.push(s.id);
            }
          }
        }

        for (const [id, rt] of catalog.routes.entries()) {
          if (rt.stops.some(s => haversineMeters(lat, lon, s.lat, s.lon) <= 650)) {
            candidateIds.push(id);
          }
        }
      }

      if (!candidateIds.length) candidateIds = catalog.allIds;

      const chunks = [];
      for (let i = 0; i < candidateIds.length; i += 5) {
        chunks.push(candidateIds.slice(i, i + 5));
      }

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
            if (!manualStop && Number.isFinite(userHdg) && userSpd > 2.2 && vObj.azi !== null) {
              if (angleDiff(userHdg, vObj.azi) > 110) rankDist += 120;
            }
            vehicles.push({ ...vObj, rankDist });
          }
        }
      }

      vehicles.sort((a, b) => a.rankDist - b.rankDist);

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
        stop: nearestStop,
        vehicles: vehicles.slice(0, 8),
        arrivals: arrivals.slice(0, 12)
      }), { headers: CORS_HEADERS });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err.message || err) }), {
        status: 502,
        headers: CORS_HEADERS
      });
    }
  }
};
