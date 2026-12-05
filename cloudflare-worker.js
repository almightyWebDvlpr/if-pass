/**
 * Cloudflare Worker v7:
 *  - Живий GPS-радар бортів + Табло прибуття на зупинку (city.dozor.tech, місто: iv-frankivsk)
 *  - Ручний пошук зупинок КП «ЕАТ»
 *  - Погодинний розклад руху з https://if.rozklad.in.ua/ (парсер маршрутів, зупинок, будніх/вихідних та годин/хвилин)
 *
 * Ендпоінти:
 *  - ?lat=48.9226&lon=24.7111[&r=550]                -> живі машини поруч + найближча зупинка + табло
 *  - ?action=stops[&q=цум][&lat=...&lon=...]         -> пошук зупинок КП «ЕАТ» за назвою
 *  - ?stopId=12345                                   -> табло прибуття та машини для обраної вручну зупинки
 *  - ?action=routes                                  -> повний каталог маршрутів КП «ЕАТ»
 *  - ?action=route&routeId=123[&schedPath=...]       -> живі борти + зупинки + погодинний графік з if.rozklad.in.ua
 *  - ?action=schedule&type=trolleybus&ref=2[&path=..]-> прямий запит погодинного графіка з if.rozklad.in.ua
 */

const CITY_SLUG = 'iv-frankivsk';
const DOZOR_BASE = 'https://city.dozor.tech';
const ROZKLAD_BASE = 'https://if.rozklad.in.ua';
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

let cachedRozkladIndex = null;
let rozkladIndexExp = 0;
const cachedRozkladPages = new Map();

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

function normalizeRefKey(ref) {
  return String(ref || '')
    .trim()
    .toUpperCase()
    .replace(/^№\s*/, '')
    .replace(/A/g, 'А')
    .replace(/K/g, 'К')
    .replace(/T/g, 'Т')
    .replace(/\s+/g, '');
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/&laquo;/gi, '«')
    .replace(/&raquo;/gi, '»')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function stripTagsToText(html) {
  const withSup = String(html || '').replace(/(\d{1,2})\s*<sup[^>]*>\s*(\d{2}[*а-яіїєґa-z]?)\s*<\/sup>/gi, ' $1:$2 ');
  return decodeHtmlEntities(
    withSup
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

/* =========================================================================
   ПАРСЕР ПОГОДИННИХ РОЗКЛАДІВ З https://if.rozklad.in.ua/
   ========================================================================= */

async function fetchRozkladHtml(pathOrUrl) {
  const targetUrl = pathOrUrl.startsWith('http')
    ? pathOrUrl
    : `${ROZKLAD_BASE}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;

  const cached = cachedRozkladPages.get(targetUrl);
  if (cached && Date.now() < cached.exp) {
    return { html: cached.html, url: targetUrl };
  }

  const res = await fetch(targetUrl, {
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'uk-UA,uk;q=0.9,en;q=0.7',
      'Referer': `${ROZKLAD_BASE}/`
    }
  });

  if (!res.ok) {
    throw new Error(`if.rozklad.in.ua HTTP ${res.status}`);
  }

  const html = await res.text();
  if (cachedRozkladPages.size > 120) cachedRozkladPages.clear();
  cachedRozkladPages.set(targetUrl, { html, exp: Date.now() + 20 * 60 * 1000 });
  return { html, url: res.url || targetUrl };
}

async function getRozkladRouteIndex() {
  if (cachedRozkladIndex && Date.now() < rozkladIndexExp) {
    return cachedRozkladIndex;
  }

  const { html } = await fetchRozkladHtml('/');
  const cleanHtml = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');

  const byTypeAndRef = new Map();
  const byRefOnly = new Map();

  // Відстежуємо поточну секцію (Тролейбуси / Автобуси) по ходу документа
  const tokenRe = /<(h[1-6]|div|span|p|li|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let currentSection = '';

  // Спочатку знайдемо позиції заголовків "Тролейбус" та "Автобус"
  const sectionMarkers = [];
  const secRe = /(тролейбус[иів]*|автобус[иів]*|маршрутк[иа])/gi;
  let sm;
  while ((sm = secRe.exec(cleanHtml)) !== null) {
    const word = sm[1].toLowerCase();
    sectionMarkers.push({
      idx: sm.index,
      type: word.startsWith('трол') ? 'trolleybus' : 'bus'
    });
  }

  function sectionAt(index) {
    let sec = '';
    for (const m of sectionMarkers) {
      if (m.idx <= index) sec = m.type;
      else break;
    }
    return sec;
  }

  const linkRe = /<a\b([^>]*?)href=["']([^"'#]+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(cleanHtml)) !== null) {
    const attrs = `${m[1]} ${m[3]}`;
    const rawHref = decodeHtmlEntities(m[2]).trim();
    if (!rawHref || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:') || rawHref.startsWith('tel:')) continue;

    let u;
    try {
      u = new URL(rawHref, ROZKLAD_BASE);
    } catch {
      continue;
    }
    if (u.hostname !== 'if.rozklad.in.ua') continue;
    if (u.pathname === '/' || /\/(site|login|about|contact|news|help|privacy|policy)/i.test(u.pathname)) continue;

    const text = stripTagsToText(m[4]);
    if (!text) continue;

    // Визначаємо номер маршруту (наприклад: "2", "№2", "40К", "Тролейбус №6", "23 Вокзал - Каскад")
    let refMatch = text.match(/^(?:тролейбус|автобус|маршрут)?\s*№?\s*(\d{1,3}[а-яіїєґa-z]?)(?:\s|$|[-–—.:])/i);
    if (!refMatch) {
      // Інколи номер маршруту всередині першого span/b/strong
      const firstBadge = m[4].match(/<(?:span|b|strong|div)[^>]*>\s*№?\s*(\d{1,3}[а-яіїєґa-z]?)\s*<\/(?:span|b|strong|div)>/i);
      if (firstBadge) refMatch = firstBadge;
    }
    if (!refMatch) continue;

    const ref = normalizeRefKey(refMatch[1]);
    const numPart = parseInt(ref, 10);
    if (!Number.isFinite(numPart) || numPart <= 0 || numPart > 199) continue;

    const isLikelyRouteHref = /(schedule|route|rozklad|transport|marshrut|trol|bus|\/home\/)/i.test(u.pathname + u.search) || /^\/[a-z0-9/_-]+$/i.test(u.pathname);
    if (!isLikelyRouteHref) continue;

    let rType = '';
    if (/trol|трол/i.test(u.pathname + ' ' + attrs + ' ' + text)) rType = 'trolleybus';
    else if (/bus|авт/i.test(u.pathname + ' ' + attrs + ' ' + text)) rType = 'bus';
    else rType = sectionAt(m.index) || (numPart <= 15 ? 'trolleybus' : 'bus');

    const relPath = u.pathname + u.search;
    const key = `${rType}:${ref}`;
    if (!byTypeAndRef.has(key)) byTypeAndRef.set(key, relPath);
    if (!byRefOnly.has(ref)) byRefOnly.set(ref, relPath);
  }

  cachedRozkladIndex = { byTypeAndRef, byRefOnly };
  rozkladIndexExp = Date.now() + 30 * 60 * 1000;
  return cachedRozkladIndex;
}

function addMinuteToMap(hoursMap, hNum, minStr) {
  if (!Number.isFinite(hNum) || hNum < 4 || hNum > 24) return;
  const cleanMin = String(minStr || '').trim();
  const mm = cleanMin.match(/^([0-5]\d)([*а-яіїєґa-z]?)$/i);
  if (!mm) return;
  const hKey = hNum === 24 ? 0 : hNum;
  if (!hoursMap.has(hKey)) hoursMap.set(hKey, []);
  const arr = hoursMap.get(hKey);
  const formatted = mm[1] + (mm[2] || '');
  if (!arr.includes(formatted)) arr.push(formatted);
}

function finalizeHoursMap(hoursMap) {
  const entries = Array.from(hoursMap.entries())
    .filter(([, mins]) => mins.length > 0)
    .sort((a, b) => {
      const ha = a[0] < 4 ? a[0] + 24 : a[0];
      const hb = b[0] < 4 ? b[0] + 24 : b[0];
      return ha - hb;
    });

  return entries.map(([h, mins]) => ({
    hour: String(h).padStart(2, '0'),
    mins: mins.slice().sort((x, y) => parseInt(x, 10) - parseInt(y, 10))
  }));
}

function extractHoursFromChunk(htmlChunk) {
  // Попередньо перетворюємо конструкції 6<sup>15</sup> у 06:15
  const prepped = String(htmlChunk || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/(\b\d{1,2})\s*<sup[^>]*>\s*([0-5]\d[*а-яіїєґa-z]?)\s*<\/sup>/gi, ' $1:$2 ');

  // 1) Перевіряємо таблиці <table> (найпоширеніший формат на if.rozklad.in.ua)
  const tableMap = new Map();
  const tables = prepped.match(/<table[\s\S]*?<\/table>/gi) || [];

  for (const tbl of tables) {
    const rows = tbl.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const matrix = rows.map(r => {
      const cells = [];
      const cRe = /<(?:td|th)\b([^>]*)>([\s\S]*?)<\/(?:td|th)>/gi;
      let cm;
      while ((cm = cRe.exec(r)) !== null) {
        cells.push({
          attrs: cm[1],
          raw: cm[2],
          text: stripTagsToText(cm[2])
        });
      }
      return cells;
    }).filter(r => r.length > 0);

    if (!matrix.length) continue;

    // Підваріант 1А: Горизонтальна шапка годин (наприклад: 6 | 7 | 8 | ... | 22)
    let colHourHeaderIdx = -1;
    let colHours = [];
    for (let rIdx = 0; rIdx < Math.min(3, matrix.length); rIdx++) {
      const row = matrix[rIdx];
      if (row.length < 4) continue;
      const parsedNums = row.map(c => {
        const m = c.text.match(/^(\d{1,2})(?::00|\s*год\.?)?$/i);
        return m ? parseInt(m[1], 10) : NaN;
      });
      const validCount = parsedNums.filter(n => n >= 4 && n <= 23).length;
      if (validCount >= Math.max(4, Math.floor(row.length * 0.7))) {
        colHourHeaderIdx = rIdx;
        colHours = parsedNums;
        break;
      }
    }

    if (colHourHeaderIdx >= 0) {
      for (let rIdx = colHourHeaderIdx + 1; rIdx < matrix.length; rIdx++) {
        const row = matrix[rIdx];
        for (let cIdx = 0; cIdx < Math.min(row.length, colHours.length); cIdx++) {
          const h = colHours[cIdx];
          if (!Number.isFinite(h)) continue;
          const tokens = row[cIdx].text.split(/[\s,;]+/).filter(Boolean);
          for (const tk of tokens) {
            if (tk.includes(':')) {
              const hm = tk.match(/^(\d{1,2}):([0-5]\d[*а-яіїєґa-z]?)$/i);
              if (hm) addMinuteToMap(tableMap, parseInt(hm[1], 10), hm[2]);
            } else {
              addMinuteToMap(tableMap, h, tk);
            }
          }
        }
      }
      continue;
    }

    // Підваріант 1Б: Рядки [Година | Хвилини...]
    for (const row of matrix) {
      if (row.length < 2) continue;
      const hMatch = row[0].text.match(/^(\d{1,2})(?::00|\s*год\.?)?$/i);
      if (!hMatch) continue;
      const h = parseInt(hMatch[1], 10);
      if (h < 4 || h > 23) continue;

      for (let cIdx = 1; cIdx < row.length; cIdx++) {
        const tokens = row[cIdx].text.split(/[\s,;]+/).filter(Boolean);
        for (const tk of tokens) {
          const hm = tk.match(/^(\d{1,2}):([0-5]\d[*а-яіїєґa-z]?)$/i);
          if (hm) addMinuteToMap(tableMap, parseInt(hm[1], 10), hm[2]);
          else addMinuteToMap(tableMap, h, tk);
        }
      }
    }
  }

  const fromTables = finalizeHoursMap(tableMap);
  if (fromTables.length >= 3) return fromTables;

  // 2) Перевіряємо div/span блоки з класом hour / schedule-hour
  const blockMap = new Map();
  const hourBlockRe = /<([a-z0-9]+)\b[^>]*class=["'][^"']*\b(?:hour|chas|vel-hour|h-num)[^"']*["'][^>]*>\s*(\d{1,2})\s*<\/\1>([\s\S]*?)(?=<[a-z0-9]+\b[^>]*class=["'][^"']*\b(?:hour|chas|vel-hour|h-num)[^"']*["']|$)/gi;
  let bm;
  while ((bm = hourBlockRe.exec(prepped)) !== null) {
    const h = parseInt(bm[2], 10);
    const tailText = stripTagsToText(bm[3]).slice(0, 220);
    const tokens = tailText.split(/[\s,;]+/).filter(Boolean);
    for (const tk of tokens) {
      if (/^[0-5]\d[*а-яіїєґa-z]?$/i.test(tk)) {
        addMinuteToMap(blockMap, h, tk);
      } else {
        break;
      }
    }
  }

  const fromBlocks = finalizeHoursMap(blockMap);
  if (fromBlocks.length >= 3) return fromBlocks;

  // 3) Універсальний пошук точних часів HH:MM (06:15, 07:05 тощо)
  const hhmmMap = new Map();
  const plain = stripTagsToText(prepped);
  const hhmmRe = /\b([01]?\d|2[0-3]):([0-5]\d[*а-яіїєґa-z]?)\b/gi;
  let tm;
  let totalMatches = 0;
  while ((tm = hhmmRe.exec(plain)) !== null) {
    const h = parseInt(tm[1], 10);
    if (h >= 4 && h <= 23) {
      addMinuteToMap(hhmmMap, h, tm[2]);
      totalMatches++;
    }
  }

  if (totalMatches >= 5) {
    return finalizeHoursMap(hhmmMap);
  }

  return [];
}

function classifyDayLabel(rawLabel) {
  const l = normText(rawLabel);
  if (/вихідн|субот|неділ|святк/.test(l)) {
    if (/субот/.test(l) && !/неділ/.test(l)) return { id: 'sat', label: 'Субота' };
    if (/неділ/.test(l) && !/субот/.test(l)) return { id: 'sun', label: 'Неділя' };
    return { id: 'weekend', label: 'Вихідні' };
  }
  if (/робоч|будн/.test(l)) return { id: 'work', label: 'Будні' };
  if (/щоден/.test(l)) return { id: 'daily', label: 'Щоденно' };
  return null;
}

function parseRozkladSchedulePage(html, pageUrl) {
  const days = [];
  const usedIds = new Set();

  // A. Перевіряємо Bootstrap-вкладки (<a href="#tabId">Будні / Вихідні</a>)
  const tabLinks = [];
  const tabLinkRe = /<a\b[^>]*href=["']#([A-Za-z0-9_-]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let tl;
  while ((tl = tabLinkRe.exec(html)) !== null) {
    const dayInfo = classifyDayLabel(stripTagsToText(tl[2]));
    if (dayInfo) tabLinks.push({ domId: tl[1], ...dayInfo });
  }

  for (const tab of tabLinks) {
    const idEsc = tab.domId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const paneRe = new RegExp(`id=["']${idEsc}["'][^>]*>([\\s\\S]*?)(?=<div\\b[^>]*class=["'][^"']*tab-pane|$)`, 'i');
    const pm = html.match(paneRe);
    if (pm) {
      const hours = extractHoursFromChunk(pm[1]);
      if (hours.length && !usedIds.has(tab.id)) {
        usedIds.add(tab.id);
        days.push({ id: tab.id, label: tab.label, hours });
      }
    }
  }

  // B. Якщо вкладок немає — розбиваємо за заголовками секцій ("Робочі дні", "Будні", "Вихідні")
  if (!days.length) {
    const headingRe = /<(?:h[1-6]|div|p|strong|b|span|caption)\b[^>]*>\s*((?:робоч\w*\s*дн\w*|будн\w*(?:\s*дн\w*)?|вихідн\w*(?:\s*(?:та\s*святков\w*\s*)?дн\w*)?|субот\w*|неділ\w*|щоденн\w*))\s*<\/(?:h[1-6]|div|p|strong|b|span|caption)>/gi;
    const markers = [];
    let hm;
    while ((hm = headingRe.exec(html)) !== null) {
      const info = classifyDayLabel(hm[1]);
      if (info) markers.push({ idx: hm.index, ...info });
    }

    for (let i = 0; i < markers.length; i++) {
      const start = markers[i].idx;
      const end = i + 1 < markers.length ? markers[i + 1].idx : html.length;
      const hours = extractHoursFromChunk(html.slice(start, end));
      if (hours.length && !usedIds.has(markers[i].id)) {
        usedIds.add(markers[i].id);
        days.push({ id: markers[i].id, label: markers[i].label, hours });
      }
    }
  }

  // C. Якщо на сторінці єдиний блок розкладу (наприклад, розклад на сьогодні або щоденний)
  if (!days.length) {
    const hours = extractHoursFromChunk(html);
    if (hours.length) {
      days.push({ id: 'main', label: 'Графік руху', hours });
    }
  }

  // D. Перевіряємо, чи є посилання на окремі дні тижня (якщо будні/вихідні завантажуються різними URL)
  const dayLinks = [];
  const dLinkRe = /<a\b([^>]*?)href=["']([^"'#]+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
  let dm;
  while ((dm = dLinkRe.exec(html)) !== null) {
    const info = classifyDayLabel(stripTagsToText(dm[4]));
    if (!info) continue;
    try {
      const u = new URL(decodeHtmlEntities(dm[2]), pageUrl);
      if (u.hostname === 'if.rozklad.in.ua') {
        dayLinks.push({ ...info, path: u.pathname + u.search });
      }
    } catch {}
  }

  // E. Витягуємо зупинки маршруту на сторінці if.rozklad.in.ua (для перемикання розкладу по конкретній зупинці)
  let baseRoutePrefix = '';
  try {
    const curU = new URL(pageUrl);
    const mPref = curU.pathname.match(/^(\/home\/schedule\/\d+|\/schedule\/\d+|\/route\/\d+)/i);
    if (mPref) baseRoutePrefix = mPref[1];
  } catch {}

  const rozkladStops = [];
  const seenPaths = new Set();
  let activeStopName = '';

  const stopLinkRe = /<a\b([^>]*?)href=["']([^"'#]+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
  let sl;
  while ((sl = stopLinkRe.exec(html)) !== null) {
    const attrs = `${sl[1]} ${sl[3]}`;
    const rawHref = decodeHtmlEntities(sl[2]).trim();
    const label = stripTagsToText(sl[4]);
    if (!label || label.length < 2 || label.length > 85) continue;
    if (classifyDayLabel(label)) continue;

    let u;
    try {
      u = new URL(rawHref, pageUrl);
    } catch {
      continue;
    }
    if (u.hostname !== 'if.rozklad.in.ua') continue;

    const fullPath = u.pathname + u.search;
    const isSubStop =
      (baseRoutePrefix && u.pathname.startsWith(baseRoutePrefix + '/')) ||
      /[?&](?:stop|stop_id|station)=/i.test(u.search);

    if (!isSubStop || seenPaths.has(fullPath)) continue;
    seenPaths.add(fullPath);

    const isActive = /\bactive\b|\bselected\b|\bcurrent\b/i.test(attrs) || fullPath === (new URL(pageUrl).pathname + new URL(pageUrl).search);
    if (isActive && !activeStopName) activeStopName = label;

    rozkladStops.push({
      name: label,
      path: fullPath,
      active: isActive
    });
  }

  // Намагаємося також знайти заголовок поточної зупинки на сторінці
  if (!activeStopName) {
    const hStop = html.match(/(?:зупинка|відправлення з)[:\s]*<[^>]+>([^<]{2,70})<\//i);
    if (hStop) activeStopName = stripTagsToText(hStop[1]);
    else if (rozkladStops.length) activeStopName = rozkladStops[0].name;
  }

  return {
    sourceUrl: pageUrl,
    stopName: activeStopName,
    days,
    dayLinks,
    rozkladStops: rozkladStops.slice(0, 60)
  };
}

async function getRouteScheduleFromRozklad(type, ref, customPath = '') {
  try {
    let targetPath = customPath;

    if (targetPath) {
      // Безпека: дозволяємо лише шляхи на if.rozklad.in.ua
      const u = new URL(targetPath, ROZKLAD_BASE);
      if (u.hostname !== 'if.rozklad.in.ua') throw new Error('Invalid schedule host');
      targetPath = u.pathname + u.search;
    } else {
      const idx = await getRozkladRouteIndex();
      const normRef = normalizeRefKey(ref);
      targetPath =
        idx.byTypeAndRef.get(`${type}:${normRef}`) ||
        idx.byRefOnly.get(normRef) ||
        '';
    }

    if (!targetPath) {
      return {
        found: false,
        sourceUrl: `${ROZKLAD_BASE}/`,
        days: [],
        rozkladStops: []
      };
    }

    const { html, url } = await fetchRozkladHtml(targetPath);
    const parsed = parseRozkladSchedulePage(html, url);

    // Якщо сторінка мала лише 1 день (наприклад, Будні), а Вихідні лежать за окремим dayLink — довантажимо паралельно
    if (parsed.days.length === 1 && parsed.dayLinks.length > 0) {
      const missingLinks = parsed.dayLinks.filter(dl => !parsed.days.some(d => d.id === dl.id)).slice(0, 2);
      if (missingLinks.length) {
        const extraPages = await Promise.all(
          missingLinks.map(dl => fetchRozkladHtml(dl.path).then(r => ({ dl, r })).catch(() => null))
        );
        for (const item of extraPages) {
          if (!item) continue;
          const extraHours = extractHoursFromChunk(item.r.html);
          if (extraHours.length) {
            parsed.days.push({ id: item.dl.id, label: item.dl.label, hours: extraHours });
          }
        }
      }
    }

    return {
      found: parsed.days.length > 0,
      sourceUrl: parsed.sourceUrl,
      stopName: parsed.stopName,
      days: parsed.days,
      rozkladStops: parsed.rozkladStops
    };
  } catch (err) {
    return {
      found: false,
      sourceUrl: `${ROZKLAD_BASE}/`,
      error: String(err.message || err),
      days: [],
      rozkladStops: []
    };
  }
}

/* =========================================================================
   DOZOR КАТАЛОГ ТА ЖИВІ БОРТИ (city.dozor.tech)
   ========================================================================= */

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

      // Окремий швидкий запит погодинного графіка по зупинці на if.rozklad.in.ua
      if (action === 'schedule') {
        const rType = url.searchParams.get('type') || 'trolleybus';
        const rRef = url.searchParams.get('ref') || '';
        const customPath = url.searchParams.get('path') || '';
        const schedule = await getRouteScheduleFromRozklad(rType, rRef, customPath);
        return new Response(JSON.stringify({ ok: true, schedule }), { headers: CORS_HEADERS });
      }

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

      // РЕЖИМ 2: Деталі маршруту + живі борти + Погодинний розклад з if.rozklad.in.ua (?action=route&routeId=...)
      if (action === 'route' && routeIdParam) {
        const rId = parseInt(routeIdParam, 10);
        const rt = catalog.routes.get(rId);
        if (!rt) {
          return new Response(JSON.stringify({ ok: false, error: 'Маршрут не знайдено' }), {
            status: 404,
            headers: CORS_HEADERS
          });
        }

        const schedPath = url.searchParams.get('schedPath') || '';
        const cookie = await ensureCookie(false);

        const [rawGroups, schedule] = await Promise.all([
          fetchDevicesBatch(cookie, [rId]),
          getRouteScheduleFromRozklad(rt.type, rt.ref, schedPath)
        ]);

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
            vehicles: activeVehicles,
            schedule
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
