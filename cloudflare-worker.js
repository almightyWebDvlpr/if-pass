/**
 * Cloudflare Worker v9:
 *  - Живий GPS-радар бортів + Табло прибуття на зупинку (city.dozor.tech, місто: iv-frankivsk)
 *  - Ручний пошук зупинок КП «ЕАТ»
 *  - Погодинний розклад з https://if.rozklad.in.ua/:
 *      * Декодування HEX/DEC сутностей ASP.NET (&#x410; -> А, &#x412; -> В) одразу при завантаженні HTML
 *      * Суворе розділення колонок «Робочі дні» та «Вихідні» (жодного змішування рейсів!)
 *      * Парсинг усіх рядків таблиці/сітки включно з останнім (21 год, 15 год тощо) і зірочками (14*)
 *      * Підтримка спецправил №10, №56, №57, №41 / 41(В), №55 / 55*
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

function getSpecialRouteRule(normRef) {
  switch (normRef) {
    case '10':
    case '56':
      return {
        noWork: false,
        noWeekend: true,
        workNote: '',
        weekendNote: `Маршрут №${normRef} у вихідні та святкові дні не курсує.`,
        bannerNote: `У вихідні дні маршрут №${normRef} не працює.`
      };
    case '57':
      return {
        noWork: true,
        noWeekend: true,
        workNote: 'Маршрут №57 тимчасово не працює у робочі дні.',
        weekendNote: 'Маршрут №57 у вихідні дні не працює.',
        bannerNote: 'Маршрут №57 тимчасово не курсує у робочі та вихідні дні.'
      };
    case '41':
      return {
        noWork: false,
        noWeekend: false,
        linkedRef: '41(В)',
        bannerNote: 'У вихідні та святкові дні курсує до Міського кладовища — денні рейси див. у спецграфіку 41(В).'
      };
    case '41(В)':
      return {
        noWork: true,
        noWeekend: false,
        linkedRef: '41',
        workNote: 'Спецмаршрут 41(В) курсує лише у вихідні та святкові дні до Міського кладовища. У робочі дні користуйтесь маршрутом №41.',
        bannerNote: 'Вихідний спецграфік «Міське кладовище — м-н "Каскад"».'
      };
    case '55':
      return {
        noWork: false,
        noWeekend: false,
        linkedRef: '55*',
        bannerNote: 'У вихідні та святкові дні курсує до Міського кладовища — денні рейси див. у графіку 55*.'
      };
    case '55*':
      return {
        noWork: true,
        noWeekend: false,
        linkedRef: '55',
        workNote: 'Спецмаршрут 55* курсує лише у вихідні та святкові дні до Міського кладовища. У робочі дні користуйтесь маршрутом №55.',
        bannerNote: 'Вихідний спецграфік «АС-2 — с. Драгомирчани — Міське кладовище».'
      };
    default:
      return null;
  }
}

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

// Повне декодування всіх HTML-сутностей (включно з hex &#x410; та dec &#1040;)
function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&laquo;/gi, '«')
    .replace(/&raquo;/gi, '»')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function normalizeRefKey(ref) {
  return decodeHtmlEntities(String(ref || ''))
    .trim()
    .toUpperCase()
    .replace(/^№\s*/, '')
    .replace(/A/g, 'А')
    .replace(/B/g, 'В')
    .replace(/K/g, 'К')
    .replace(/T/g, 'Т')
    .replace(/\s+/g, '');
}

function stripTagsToText(html) {
  const withStar = String(html || '')
    .replace(/(\b[0-5]\d)\s*(?:<[^>]+>\s*)*\*(?:\s*<\/[^>]+>)*/gi, '$1*')
    .replace(/(\b\d{1,2})\s*<sup[^>]*>\s*([0-5]\d\*?)\s*<\/sup>/gi, ' $1:$2 ');
  return decodeHtmlEntities(
    withStar
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/(\b[0-5]\d)\s+\*/g, '$1*')
    .replace(/\s+/g, ' ')
    .trim();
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
    return { html: cached.html, url: cached.finalUrl };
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

  // Декодуємо hex/dec сутності ОДРАЗУ, щоб уся кирилиця («Робочі дні», «Вихідні», «41(В)», назви) була чистою
  const html = decodeHtmlEntities(await res.text());
  const finalUrl = res.url || targetUrl;

  if (cachedRozkladPages.size > 140) cachedRozkladPages.clear();
  cachedRozkladPages.set(targetUrl, { html, finalUrl, exp: Date.now() + 20 * 60 * 1000 });
  return { html, url: finalUrl };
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
  const extraRoutes = [];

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

  const REF_PATTERN = /^(\d{1,3}\s*(?:\([А-ЯІЇЄҐA-Z0-9]+\)|\*|[А-ЯІЇЄҐA-Z])?)(?:\s+([\s\S]*))?$/i;

  const linkRe = /<a\b([^>]*?)href=["']([^"'#]+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(cleanHtml)) !== null) {
    const attrs = `${m[1]} ${m[3]}`;
    const rawHref = m[2].trim();
    if (!rawHref || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:') || rawHref.startsWith('tel:')) continue;

    let u;
    try {
      u = new URL(rawHref, ROZKLAD_BASE);
    } catch {
      continue;
    }
    if (u.hostname !== 'if.rozklad.in.ua') continue;
    if (u.pathname === '/' || /\/(site|login|about|contact|news|help|privacy|policy)/i.test(u.pathname)) continue;

    const text = stripTagsToText(m[4]).replace(/^(?:тролейбус|автобус|маршрут)\s*№?\s*/i, '').replace(/^№\s*/, '').trim();
    if (!text) continue;

    let refRaw = '';
    let titleRaw = '';

    const directMatch = text.match(REF_PATTERN);
    if (directMatch) {
      refRaw = directMatch[1];
      titleRaw = (directMatch[2] || '').replace(/^[-–—.:\s]+/, '').trim();
    } else {
      const firstBadge = m[4].match(/<(?:span|b|strong|div)[^>]*>\s*№?\s*(\d{1,3}\s*(?:\([^)]+\)|\*|[А-ЯІЇЄҐA-Z])?)\s*<\/(?:span|b|strong|div)>/i);
      if (firstBadge) {
        refRaw = firstBadge[1];
        titleRaw = text.replace(firstBadge[1], '').replace(/^[-–—.:\s]+/, '').trim();
      }
    }

    if (!refRaw) continue;

    const ref = normalizeRefKey(refRaw);
    const numPart = parseInt(ref, 10);
    if (!Number.isFinite(numPart) || numPart <= 0 || numPart > 199) continue;

    let rType = '';
    if (/trol|трол/i.test(u.pathname + ' ' + attrs + ' ' + m[4])) rType = 'trolleybus';
    else if (/bus|авт/i.test(u.pathname + ' ' + attrs + ' ' + m[4])) rType = 'bus';
    else rType = sectionAt(m.index) || (numPart <= 10 && !ref.includes('(') && !ref.includes('*') ? 'trolleybus' : 'bus');

    const relPath = u.pathname + u.search;
    const key = `${rType}:${ref}`;

    if (!byTypeAndRef.has(key)) {
      byTypeAndRef.set(key, { path: relPath, ref, type: rType, title: titleRaw });
      extraRoutes.push({ path: relPath, ref, type: rType, title: titleRaw });
    }
    if (!byRefOnly.has(ref)) {
      byRefOnly.set(ref, { path: relPath, ref, type: rType, title: titleRaw });
    }
  }

  cachedRozkladIndex = { byTypeAndRef, byRefOnly, extraRoutes };
  rozkladIndexExp = Date.now() + 30 * 60 * 1000;
  return cachedRozkladIndex;
}

function addMinuteToMap(hoursMap, hNum, minStr) {
  if (!Number.isFinite(hNum) || hNum < 4 || hNum > 24) return;
  const cleanMin = String(minStr || '').trim().replace(/\s+/g, '');
  const mm = cleanMin.match(/^([0-5]\d)(\*|[а-яіїєґa-z])?$/i);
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
  const prepped = String(htmlChunk || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/(\b[0-5]\d)\s*(?:<[^>]+>\s*)*\*(?:\s*<\/[^>]+>)*/gi, '$1*')
    .replace(/(\b\d{1,2})\s*<sup[^>]*>\s*([0-5]\d\*?)\s*<\/sup>/gi, ' $1:$2 ');

  // 1) Таблиці <table>: сплітимо по <tr ...> та <td|th ...>, щоб жоден останній рядок без </tr> не губився
  const tableMap = new Map();
  const tableParts = prepped.split(/<table\b[^>]*>/i).slice(1);

  for (const rawTbl of tableParts) {
    const tblEnd = rawTbl.search(/<\/table>/i);
    const tblBody = tblEnd >= 0 ? rawTbl.slice(0, tblEnd) : rawTbl;
    const trParts = tblBody.split(/<tr\b[^>]*>/i).slice(1);

    for (const rawTr of trParts) {
      const trEnd = rawTr.search(/<\/tr>/i);
      const trBody = trEnd >= 0 ? rawTr.slice(0, trEnd) : rawTr;
      const cellParts = trBody.split(/<(?:td|th)\b[^>]*>/i).slice(1);
      const cells = cellParts.map(c => {
        const cEnd = c.search(/<\/(?:td|th)>/i);
        return stripTagsToText(cEnd >= 0 ? c.slice(0, cEnd) : c);
      }).filter(Boolean);

      if (cells.length < 2) continue;

      const hMatch = cells[0].match(/^(\d{1,2})(?::00|\s*год\.?)?$/i);
      if (!hMatch) continue;
      const h = parseInt(hMatch[1], 10);
      if (h < 4 || h > 23) continue;

      for (let cIdx = 1; cIdx < cells.length; cIdx++) {
        const tokens = cells[cIdx].split(/[\s,;]+/).filter(Boolean);
        for (const tk of tokens) {
          const hm = tk.match(/^(\d{1,2}):([0-5]\d\*?)$/i);
          if (hm) addMinuteToMap(tableMap, parseInt(hm[1], 10), hm[2]);
          else addMinuteToMap(tableMap, h, tk);
        }
      }
    }
  }

  const fromTables = finalizeHoursMap(tableMap);
  if (fromTables.length >= 1) return fromTables;

  // 2) Блокова / div-верстка: перетворюємо блочні теги на переноси рядків і читаємо построково
  const lineMap = new Map();
  const linesRaw = prepped
    .replace(/<\/?(?:tr|li|div|p|br|section|article|table|tbody|thead|tfoot)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .map(l => l.replace(/(\b[0-5]\d)\s+\*/g, '$1*').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let pendingHour = null;
  for (const line of linesRaw) {
    // Варіант А: рядок містить і годину, і хвилини ("15 19 36" або "9 14* 37")
    const bothMatch = line.match(/^(\d{1,2})\s+((?:[0-5]\d\*?(?:\s+|$)){1,20})/);
    if (bothMatch) {
      const h = parseInt(bothMatch[1], 10);
      if (h >= 4 && h <= 23) {
        pendingHour = null;
        for (const tk of bothMatch[2].trim().split(/\s+/)) {
          addMinuteToMap(lineMap, h, tk);
        }
        continue;
      }
    }

    // Варіант Б: окремий рядок години ("15"), а наступний рядок — хвилини ("19 36")
    const hourOnly = line.match(/^(\d{1,2})(?::00)?$/);
    if (hourOnly) {
      const h = parseInt(hourOnly[1], 10);
      if (h >= 4 && h <= 23) {
        // Якщо вже є pendingHour і це 2-значне число 00..59, це може бути одинока хвилина (напр. "19" о 10-й год!)
        if (pendingHour !== null && line.length === 2 && h <= 59 && !lineMap.has(pendingHour)) {
          addMinuteToMap(lineMap, pendingHour, line);
          pendingHour = null;
          continue;
        }
        pendingHour = h;
        continue;
      }
    }

    // Якщо є pendingHour і поточний рядок складається з хвилин
    if (pendingHour !== null) {
      const minsTokens = line.split(/[\s,;]+/).filter(Boolean);
      const validMins = minsTokens.filter(tk => /^[0-5]\d\*?$/i.test(tk));
      if (validMins.length > 0 && validMins.length >= Math.ceil(minsTokens.length * 0.7)) {
        for (const tk of validMins) addMinuteToMap(lineMap, pendingHour, tk);
        pendingHour = null;
        continue;
      }
      pendingHour = null;
    }
  }

  const fromLines = finalizeHoursMap(lineMap);
  if (fromLines.length >= 1) return fromLines;

  // 3) Fallback: часи формату HH:MM
  const hhmmMap = new Map();
  const plain = stripTagsToText(prepped);
  const hhmmRe = /\b([01]?\d|2[0-3]):([0-5]\d\*?)\b/gi;
  let tm;
  let totalMatches = 0;
  while ((tm = hhmmRe.exec(plain)) !== null) {
    const h = parseInt(tm[1], 10);
    if (h >= 4 && h <= 23) {
      addMinuteToMap(hhmmMap, h, tm[2]);
      totalMatches++;
    }
  }
  if (totalMatches >= 3) return finalizeHoursMap(hhmmMap);

  return [];
}

function extractNoteFromChunk(htmlChunk) {
  const clean = stripTagsToText(htmlChunk)
    .replace(/^(?:робочі\s*дні|будні(?:\s*дні)?|вихідні(?:\s*(?:та\s*святкові)?\s*дні)?)\s*/i, '')
    .trim();
  if (!clean) return '';
  if (/(маршрут|не\s*працює|не\s*курсує|тимчасово|кладовищ|святков|окремо|увага)/i.test(clean)) {
    return clean.slice(0, 320);
  }
  return '';
}

function parseRozkladSchedulePage(html, pageUrl, normRef = '') {
  // Обмежуємося тілом сторінки (без <head> і <footer>)
  const bodyStart = html.search(/<body\b/i);
  const footerStart = html.search(/<footer\b/i);
  const bodyHtml = html.slice(
    bodyStart >= 0 ? bodyStart : 0,
    footerStart > (bodyStart >= 0 ? bodyStart : 0) ? footerStart : html.length
  );

  // Гнучкий пошук заголовків «Робочі дні» та «Вихідні» (незалежно від тега h2/h3/div/span)
  const workIdxMatch = />\s*(?:Робочі\s*дні|Будні(?:\s*дні)?)\s*</i.exec(bodyHtml);
  const wkndIdxMatch = />\s*(?:Вихідні(?:\s*(?:та\s*святкові)?\s*дні)?)\s*</i.exec(bodyHtml);

  let workHours = [];
  let wkndHours = [];
  let workNote = '';
  let wkndNote = '';

  if (workIdxMatch && wkndIdxMatch) {
    if (workIdxMatch.index < wkndIdxMatch.index) {
      const workSlice = bodyHtml.slice(workIdxMatch.index + workIdxMatch[0].length, wkndIdxMatch.index);
      const wkndSlice = bodyHtml.slice(wkndIdxMatch.index + wkndIdxMatch[0].length);
      workHours = extractHoursFromChunk(workSlice);
      wkndHours = extractHoursFromChunk(wkndSlice);
      if (!workHours.length) workNote = extractNoteFromChunk(workSlice);
      if (!wkndHours.length) wkndNote = extractNoteFromChunk(wkndSlice);
    } else {
      const wkndSlice = bodyHtml.slice(wkndIdxMatch.index + wkndIdxMatch[0].length, workIdxMatch.index);
      const workSlice = bodyHtml.slice(workIdxMatch.index + workIdxMatch[0].length);
      wkndHours = extractHoursFromChunk(wkndSlice);
      workHours = extractHoursFromChunk(workSlice);
      if (!workHours.length) workNote = extractNoteFromChunk(workSlice);
      if (!wkndHours.length) wkndNote = extractNoteFromChunk(wkndSlice);
    }
  } else if (workIdxMatch) {
    const workSlice = bodyHtml.slice(workIdxMatch.index + workIdxMatch[0].length);
    workHours = extractHoursFromChunk(workSlice);
    if (!workHours.length) workNote = extractNoteFromChunk(workSlice);
  } else if (wkndIdxMatch) {
    const wkndSlice = bodyHtml.slice(wkndIdxMatch.index + wkndIdxMatch[0].length);
    wkndHours = extractHoursFromChunk(wkndSlice);
    if (!wkndHours.length) wkndNote = extractNoteFromChunk(wkndSlice);
  } else {
    const singleHours = extractHoursFromChunk(bodyHtml);
    workHours = singleHours;
    wkndHours = singleHours;
  }

  const rule = getSpecialRouteRule(normRef);
  if (rule) {
    if (rule.noWork) {
      workHours = [];
      workNote = workNote || rule.workNote;
    }
    if (rule.noWeekend) {
      wkndHours = [];
      wkndNote = wkndNote || rule.weekendNote;
    }
  }

  const days = [
    {
      id: 'work',
      label: 'Робочі дні',
      hours: workHours,
      note: workHours.length ? '' : (workNote || 'У робочі дні рейсів за цим графіком немає.')
    },
    {
      id: 'weekend',
      label: 'Вихідні',
      hours: wkndHours,
      note: wkndHours.length ? '' : (wkndNote || 'У вихідні та святкові дні маршрут не курсує.')
    }
  ];

  let reversePath = '';
  const rozkladStops = [];
  const seenPaths = new Set();
  let activeStopName = '';

  let curPathname = '';
  let baseRoutePrefix = '';
  try {
    const curU = new URL(pageUrl);
    curPathname = curU.pathname + curU.search;
    const mPref = curU.pathname.match(/^(\/home\/schedule\/\d+|\/schedule\/\d+|\/route\/\d+)/i);
    if (mPref) baseRoutePrefix = mPref[1];
  } catch {}

  const aRe = /<a\b([^>]*?)href=["']([^"'#]+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
  let am;
  while ((am = aRe.exec(bodyHtml)) !== null) {
    const attrs = `${am[1]} ${am[3]}`;
    const innerRaw = am[4];
    const rawHref = am[2].trim();
    if (!rawHref || rawHref.startsWith('javascript:')) continue;

    let u;
    try {
      u = new URL(rawHref, pageUrl);
    } catch {
      continue;
    }
    if (u.hostname !== 'if.rozklad.in.ua') continue;
    const fullPath = u.pathname + u.search;
    const label = stripTagsToText(innerRaw);

    if (
      !reversePath &&
      fullPath !== curPathname &&
      (/reverse|direction|change|swap|зворот/i.test(attrs + ' ' + fullPath) ||
        /[⇅↑↓⇄]/.test(innerRaw) ||
        (/fa-exchange|fa-arrows|glyphicon-transfer|bi-arrow-down-up|svg|img/i.test(innerRaw) && !label && /schedule|route/i.test(fullPath)))
    ) {
      reversePath = fullPath;
      continue;
    }

    if (!label || label.length < 2 || label.length > 85) continue;
    if (/^(назад|головна|робочі|будні|вихідні)/i.test(label)) continue;

    const cleanStopLabel = label.replace(/^\d{1,2}\s*['′’]\s*/, '').trim();

    const isSubStop =
      (baseRoutePrefix && u.pathname.startsWith(baseRoutePrefix)) ||
      /[?&](?:stop|stop_id|station)=/i.test(u.search) ||
      (/\/schedule\/\d+\/\d+/i.test(u.pathname));

    if (!isSubStop || seenPaths.has(fullPath)) continue;
    seenPaths.add(fullPath);

    const isActive = /\bactive\b|\bselected\b|\bcurrent\b/i.test(attrs) || fullPath === curPathname;
    if (isActive && !activeStopName) activeStopName = cleanStopLabel;

    rozkladStops.push({
      name: cleanStopLabel,
      path: fullPath,
      active: isActive
    });
  }

  if (!activeStopName && rozkladStops.length > 0) {
    activeStopName = rozkladStops[0].name;
  }

  return {
    sourceUrl: pageUrl,
    stopName: activeStopName,
    reversePath,
    bannerNote: rule?.bannerNote || '',
    linkedRef: rule?.linkedRef || '',
    days,
    rozkladStops: rozkladStops.slice(0, 65)
  };
}

async function getRouteScheduleFromRozklad(type, ref, customPath = '') {
  const normRef = normalizeRefKey(ref);
  const rule = getSpecialRouteRule(normRef);

  try {
    let targetPath = customPath;

    if (targetPath) {
      const u = new URL(targetPath, ROZKLAD_BASE);
      if (u.hostname !== 'if.rozklad.in.ua') throw new Error('Invalid schedule host');
      targetPath = u.pathname + u.search;
    } else {
      const idx = await getRozkladRouteIndex();
      const hit =
        idx.byTypeAndRef.get(`${type}:${normRef}`) ||
        idx.byRefOnly.get(normRef) ||
        null;
      targetPath = hit ? hit.path : '';
    }

    if (!targetPath) {
      return {
        found: !!rule,
        sourceUrl: `${ROZKLAD_BASE}/`,
        stopName: '',
        reversePath: '',
        bannerNote: rule?.bannerNote || '',
        linkedRef: rule?.linkedRef || '',
        days: [
          {
            id: 'work',
            label: 'Робочі дні',
            hours: [],
            note: rule?.workNote || 'Графік для робочих днів не знайдено на if.rozklad.in.ua.'
          },
          {
            id: 'weekend',
            label: 'Вихідні',
            hours: [],
            note: rule?.weekendNote || 'Графік для вихідних днів не знайдено на if.rozklad.in.ua.'
          }
        ],
        rozkladStops: []
      };
    }

    const { html, url } = await fetchRozkladHtml(targetPath);
    const parsed = parseRozkladSchedulePage(html, url, normRef);

    return {
      found: true,
      sourceUrl: parsed.sourceUrl,
      stopName: parsed.stopName,
      reversePath: parsed.reversePath,
      bannerNote: parsed.bannerNote,
      linkedRef: parsed.linkedRef,
      days: parsed.days,
      rozkladStops: parsed.rozkladStops
    };
  } catch (err) {
    return {
      found: false,
      sourceUrl: `${ROZKLAD_BASE}/`,
      error: String(err.message || err),
      bannerNote: rule?.bannerNote || '',
      linkedRef: rule?.linkedRef || '',
      days: [
        { id: 'work', label: 'Робочі дні', hours: [], note: rule?.workNote || 'Не вдалося завантажити графік.' },
        { id: 'weekend', label: 'Вихідні', hours: [], note: rule?.weekendNote || 'Не вдалося завантажити графік.' }
      ],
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

    routes.set(String(r.id), { id: String(r.id), dozorId: r.id, ref, type, title, stops: routeStops, schedPath: '' });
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
    allDozorIds: Array.from(routes.values()).map(r => r.dozorId).filter(Boolean)
  };
  catalogExp = Date.now() + 30 * 60 * 1000;
  return cachedCatalog;
}

async function buildMergedRoutesList(catalog) {
  const merged = new Map();

  for (const r of catalog.routes.values()) {
    const nRef = normalizeRefKey(r.ref);
    const key = `${r.type}:${nRef}`;
    const rule = getSpecialRouteRule(nRef);
    merged.set(key, {
      id: String(r.id),
      ref: nRef,
      type: r.type,
      title: decodeHtmlEntities(r.title),
      stopsCount: r.stops.length,
      schedPath: r.schedPath || '',
      badgeNote: rule?.noWeekend && rule?.noWork ? 'Тимчасово не курсує' : (rule?.noWeekend ? 'Тільки будні' : '')
    });
  }

  try {
    const rIdx = await getRozkladRouteIndex();
    for (const ex of rIdx.extraRoutes) {
      const nRef = normalizeRefKey(ex.ref);
      const key = `${ex.type}:${nRef}`;
      if (!merged.has(key)) {
        const baseNum = String(parseInt(nRef, 10));
        const hasBaseEat =
          ex.type === 'trolleybus' ||
          merged.has(`bus:${baseNum}`) ||
          ['23', '27', '29', '40', '40К', '41', '41(В)', '43', '45', '46', '47', '49', '50', '51', '52', '53', '54', '55', '55*', '56', '57', '58', '59', '60', '61'].includes(nRef);

        if (hasBaseEat) {
          const rule = getSpecialRouteRule(nRef);
          merged.set(key, {
            id: `roz:${ex.type}:${nRef}`,
            ref: nRef,
            type: ex.type,
            title: decodeHtmlEntities(ex.title || (nRef === '41(В)' ? 'Міське кладовище — м-н "Каскад"' : nRef === '55*' ? 'АС-2 — с. Драгомирчани — Міське кладовище' : `Маршрут №${nRef}`)),
            stopsCount: 0,
            schedPath: ex.path,
            badgeNote: rule?.noWork && !rule?.noWeekend ? 'Тільки вихідні' : (rule?.noWork && rule?.noWeekend ? 'Не працює' : '')
          });
        }
      } else {
        const existing = merged.get(key);
        if (!existing.schedPath) existing.schedPath = ex.path;
        if (!existing.title && ex.title) existing.title = decodeHtmlEntities(ex.title);
      }
    }
  } catch {}

  const guaranteedSpecials = [
    { key: 'bus:41(В)', id: 'roz:bus:41(В)', ref: '41(В)', type: 'bus', title: 'Міське кладовище — м-н "Каскад"', badgeNote: 'Тільки вихідні' },
    { key: 'bus:55*', id: 'roz:bus:55*', ref: '55*', type: 'bus', title: 'АС-2 — с. Драгомирчани — Міське кладовище', badgeNote: 'Тільки вихідні' },
    { key: 'bus:57', id: 'roz:bus:57', ref: '57', type: 'bus', title: 'Маршрут №57 (тимчасово не курсує)', badgeNote: 'Не працює' }
  ];

  for (const sp of guaranteedSpecials) {
    if (!merged.has(sp.key)) {
      merged.set(sp.key, {
        id: sp.id,
        ref: sp.ref,
        type: sp.type,
        title: sp.title,
        stopsCount: 0,
        schedPath: '',
        badgeNote: sp.badgeNote
      });
    }
  }

  return Array.from(merged.values()).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'trolleybus' ? -1 : 1;
    const na = parseInt(a.ref, 10) || 999;
    const nb = parseInt(b.ref, 10) || 999;
    if (na !== nb) return na - nb;
    return a.ref.localeCompare(b.ref, 'uk');
  });
}

async function fetchDevicesBatch(cookie, idsBatch) {
  if (!idsBatch.length) return [];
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

      if (action === 'schedule') {
        const rType = url.searchParams.get('type') || 'trolleybus';
        const rRef = url.searchParams.get('ref') || '';
        const customPath = url.searchParams.get('path') || '';
        const schedule = await getRouteScheduleFromRozklad(rType, rRef, customPath);
        return new Response(JSON.stringify({ ok: true, schedule }), { headers: CORS_HEADERS });
      }

      const catalog = await getMunicipalCatalog();

      if (action === 'routes') {
        const list = await buildMergedRoutesList(catalog);
        return new Response(JSON.stringify({ ok: true, routes: list }), { headers: CORS_HEADERS });
      }

      if (action === 'route' && routeIdParam) {
        const schedPath = url.searchParams.get('schedPath') || '';

        if (routeIdParam.startsWith('roz:')) {
          const parts = routeIdParam.split(':');
          const vType = parts[1] || 'bus';
          const vRef = normalizeRefKey(parts.slice(2).join(':'));

          const baseNum = String(parseInt(vRef, 10));
          let baseDozorRoute = null;
          for (const r of catalog.routes.values()) {
            if (r.type === vType && normalizeRefKey(r.ref) === baseNum) {
              baseDozorRoute = r;
              break;
            }
          }

          const cookie = await ensureCookie(false);
          const [rawGroups, schedule] = await Promise.all([
            baseDozorRoute ? fetchDevicesBatch(cookie, [baseDozorRoute.dozorId]) : Promise.resolve([]),
            getRouteScheduleFromRozklad(vType, vRef, schedPath)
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

          let title = vRef === '41(В)'
            ? 'Міське кладовище — м-н "Каскад"'
            : vRef === '55*'
              ? 'АС-2 — с. Драгомирчани — Міське кладовище (вихідні дні)'
              : `Маршрут №${vRef}`;

          try {
            const idx = await getRozkladRouteIndex();
            const hit = idx.byTypeAndRef.get(`${vType}:${vRef}`) || idx.byRefOnly.get(vRef);
            if (hit?.title) title = decodeHtmlEntities(hit.title);
          } catch {}

          return new Response(JSON.stringify({
            ok: true,
            route: {
              id: routeIdParam,
              ref: vRef,
              type: vType,
              title,
              stops: [],
              vehicles: activeVehicles,
              schedule
            }
          }), { headers: CORS_HEADERS });
        }

        const rt = catalog.routes.get(String(routeIdParam));
        if (!rt) {
          return new Response(JSON.stringify({ ok: false, error: 'Маршрут не знайдено' }), {
            status: 404,
            headers: CORS_HEADERS
          });
        }

        const cookie = await ensureCookie(false);
        const [rawGroups, schedule] = await Promise.all([
          fetchDevicesBatch(cookie, [rt.dozorId]),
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

        for (const rt of catalog.routes.values()) {
          if (rt.stops.some(s => haversineMeters(lat, lon, s.lat, s.lon) <= 650)) {
            candidateIds.push(rt.dozorId);
          }
        }
      }

      if (!candidateIds.length) candidateIds = catalog.allDozorIds;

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
          const rt = catalog.routes.get(String(rId));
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
        const rt = catalog.routes.get(String(rId));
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
