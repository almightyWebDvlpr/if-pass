/**
 * Cloudflare Worker v15/v16:
 *  - Живий GPS-радар бортів + Табло прибуття на зупинку (city.dozor.tech, місто: iv-frankivsk)
 *  - Ручний пошук зупинок КП «ЕАТ»
 *  - Погодинний розклад з https://if.rozklad.in.ua/:
 *      * Декодування HEX/DEC сутностей (&#x410; -> А, &#x412; -> В) одразу при завантаженні HTML
 *      * Роздільний парсинг таблиць «Робочі дні» та «Вихідні» без змішування
 *      * Парсинг кнопки зміни напрямку <button onclick="... GetSchedule(97, null)">⇅</button>
 *      * Парсинг зупинок напрямку <li onclick="... GetSchedule(174, 7592)"><span>2'</span><p>Назва</p></li>
 *        для оновлення розкладу під обрану вулицю/зупинку + прив'язка до DozoR stopId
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
    .replace(/['’`"«».,\-()]/g, ' ')
    .replace(/\b(вул|вулиця|м-н|мн|с|село|селище|пл|площа|просп|пр|бульвар|бул|посадка)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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

  const html = decodeHtmlEntities(await res.text());
  const finalUrl = res.url || targetUrl;

  if (cachedRozkladPages.size > 160) cachedRozkladPages.clear();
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

function extractScheduleBlocks(htmlChunk) {
  const prepped = String(htmlChunk || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/(\b[0-5]\d)\s*(?:<[^>]+>\s*)*\*(?:\s*<\/[^>]+>)*/gi, '$1*')
    .replace(/(\b\d{1,2})\s*<sup[^>]*>\s*([0-5]\d\*?)\s*<\/sup>/gi, ' $1:$2 ');

  const tableBlocks = [];
  const leafTableRe = /<table\b[^>]*>((?:(?!<table\b)[\s\S])*?)<\/table>/gi;
  let tm;
  while ((tm = leafTableRe.exec(prepped)) !== null) {
    const tblBody = tm[1];
    const tblMap = new Map();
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
          if (hm) addMinuteToMap(tblMap, parseInt(hm[1], 10), hm[2]);
          else addMinuteToMap(tblMap, h, tk);
        }
      }
    }

    const hours = finalizeHoursMap(tblMap);
    if (hours.length >= 1) {
      tableBlocks.push({ hours, index: tm.index });
    }
  }

  if (tableBlocks.length >= 1) {
    return tableBlocks;
  }

  const linesRaw = prepped
    .replace(/<\/?(?:tr|li|div|p|br|section|article|table|tbody|thead|tfoot)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .map(l => l.replace(/(\b[0-5]\d)\s+\*/g, '$1*').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const divBlocks = [];
  let curMap = new Map();
  let lastHour = -1;
  let pendingHour = null;

  function flushBlock() {
    const hrs = finalizeHoursMap(curMap);
    if (hrs.length >= 1) divBlocks.push({ hours: hrs, index: divBlocks.length });
    curMap = new Map();
    lastHour = -1;
  }

  function pushRow(h, minsList) {
    if (!minsList.length) return;
    if (lastHour !== -1 && h <= lastHour && curMap.size >= 1) {
      flushBlock();
    }
    for (const tk of minsList) addMinuteToMap(curMap, h, tk);
    lastHour = h;
  }

  for (const line of linesRaw) {
    const bothMatch = line.match(/^(\d{1,2})\s+((?:[0-5]\d\*?(?:\s+|$)){1,20})/);
    if (bothMatch) {
      const h = parseInt(bothMatch[1], 10);
      if (h >= 4 && h <= 23) {
        pendingHour = null;
        pushRow(h, bothMatch[2].trim().split(/\s+/));
        continue;
      }
    }

    const hourOnly = line.match(/^(\d{1,2})(?::00)?$/);
    if (hourOnly) {
      const h = parseInt(hourOnly[1], 10);
      if (h >= 4 && h <= 23) {
        if (pendingHour !== null && line.length === 2 && h <= 59 && !curMap.has(pendingHour)) {
          pushRow(pendingHour, [line]);
          pendingHour = null;
          continue;
        }
        pendingHour = h;
        continue;
      }
    }

    if (pendingHour !== null) {
      const minsTokens = line.split(/[\s,;]+/).filter(Boolean);
      const validMins = minsTokens.filter(tk => /^[0-5]\d\*?$/i.test(tk));
      if (validMins.length > 0 && validMins.length >= Math.ceil(minsTokens.length * 0.7)) {
        pushRow(pendingHour, validMins);
        pendingHour = null;
        continue;
      }
      pendingHour = null;
    }
  }
  flushBlock();

  return divBlocks;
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
  const bodyStart = html.search(/<body\b/i);
  const footerStart = html.search(/<footer\b/i);
  const bodyHtml = html.slice(
    bodyStart >= 0 ? bodyStart : 0,
    footerStart > (bodyStart >= 0 ? bodyStart : 0) ? footerStart : html.length
  );

  const workIdxMatch = />\s*(?:Робочі\s*дні|Будні(?:\s*дні)?)\s*</i.exec(bodyHtml);
  const wkndIdxMatch = />\s*(?:Вихідні(?:\s*(?:та\s*святкові)?\s*дні)?)\s*</i.exec(bodyHtml);

  const rule = getSpecialRouteRule(normRef);
  let workHours = [];
  let wkndHours = [];
  let workNote = '';
  let wkndNote = '';

  if (workIdxMatch && wkndIdxMatch) {
    const workEnd = workIdxMatch.index + workIdxMatch[0].length;
    const wkndEnd = wkndIdxMatch.index + wkndIdxMatch[0].length;

    const firstIsWork = workIdxMatch.index < wkndIdxMatch.index;
    const betweenSlice = firstIsWork
      ? bodyHtml.slice(workEnd, wkndIdxMatch.index)
      : bodyHtml.slice(wkndEnd, workIdxMatch.index);
    const afterSlice = firstIsWork
      ? bodyHtml.slice(wkndEnd)
      : bodyHtml.slice(workEnd);

    const betweenBlocks = extractScheduleBlocks(betweenSlice);
    const afterBlocks = extractScheduleBlocks(afterSlice);

    if (betweenBlocks.length >= 1) {
      if (firstIsWork) {
        workHours = betweenBlocks[0].hours;
        wkndHours = afterBlocks[0]?.hours || [];
        if (!wkndHours.length) wkndNote = extractNoteFromChunk(afterSlice);
      } else {
        wkndHours = betweenBlocks[0].hours;
        workHours = afterBlocks[0]?.hours || [];
        if (!workHours.length) workNote = extractNoteFromChunk(afterSlice);
      }
    } else if (afterBlocks.length >= 2) {
      if (firstIsWork) {
        workHours = afterBlocks[0].hours;
        wkndHours = afterBlocks[1].hours;
      } else {
        wkndHours = afterBlocks[0].hours;
        workHours = afterBlocks[1].hours;
      }
    } else if (afterBlocks.length === 1) {
      const beforeTableText = afterSlice.slice(0, afterBlocks[0].index);
      const afterTableText = afterSlice.slice(afterBlocks[0].index);
      const noticeBefore = extractNoteFromChunk(beforeTableText);
      const noticeAfter = extractNoteFromChunk(afterTableText);

      if (rule?.noWork && !rule?.noWeekend) {
        workHours = [];
        wkndHours = afterBlocks[0].hours;
        workNote = noticeBefore || rule.workNote;
      } else if (rule?.noWeekend && !rule?.noWork) {
        workHours = afterBlocks[0].hours;
        wkndHours = [];
        wkndNote = noticeAfter || rule.weekendNote;
      } else if (noticeBefore) {
        workHours = [];
        wkndHours = afterBlocks[0].hours;
        workNote = noticeBefore;
      } else if (noticeAfter) {
        workHours = afterBlocks[0].hours;
        wkndHours = [];
        wkndNote = noticeAfter;
      } else {
        workHours = afterBlocks[0].hours;
        wkndHours = afterBlocks[0].hours;
      }
    } else {
      workNote = extractNoteFromChunk(betweenSlice) || extractNoteFromChunk(afterSlice);
      wkndNote = extractNoteFromChunk(afterSlice);
    }
  } else {
    const blocks = extractScheduleBlocks(bodyHtml);
    if (blocks.length >= 2) {
      workHours = blocks[0].hours;
      wkndHours = blocks[1].hours;
    } else if (blocks.length === 1) {
      workHours = blocks[0].hours;
      wkndHours = blocks[0].hours;
    }
  }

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
  let curScheduleId = '';
  let curStopId = '';
  try {
    const curU = new URL(pageUrl);
    curPathname = curU.pathname + curU.search;
    const mPref = curU.pathname.match(/^(\/(?:home\/)?schedule\/(\d+)(?:\/(\d+))?|\/route\/(\d+))/i);
    if (mPref) {
      curScheduleId = mPref[2] || mPref[4] || '';
      curStopId = mPref[3] || '';
      baseRoutePrefix = curScheduleId ? `/home/schedule/${curScheduleId}` : mPref[1];
    }
  } catch {}

  const headerLimit = workIdxMatch ? workIdxMatch.index : Math.min(bodyHtml.length, 6000);

  const liRe = /<li\b([^>]*)>([\s\S]*?)<\/li>/gi;
  let lm;
  while ((lm = liRe.exec(bodyHtml)) !== null) {
    const liAttrs = lm[1];
    const liInner = lm[2];
    const gsMatch = (liAttrs + ' ' + liInner).match(/GetSchedule\(\s*(\d+)\s*,\s*(\d+)\s*\)/i);
    if (!gsMatch) continue;

    const sId = gsMatch[1];
    const stId = gsMatch[2];
    const fullPath = `/home/schedule/${sId}/${stId}`;
    if (seenPaths.has(fullPath)) continue;
    seenPaths.add(fullPath);

    const pMatch = liInner.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
    const spanMatch = liInner.match(/<span\b[^>]*>([\s\S]*?)<\/span>/i);
    const rawOffset = spanMatch ? stripTagsToText(spanMatch[1]) : '';
    const offsetMatch = rawOffset.match(/(\d{1,2}\s*['′’])/);
    const offset = offsetMatch ? offsetMatch[1].replace(/\s+/g, '') : '';

    let cleanStopLabel = pMatch ? stripTagsToText(pMatch[1]) : stripTagsToText(liInner);
    cleanStopLabel = cleanStopLabel.replace(/^\d{1,2}\s*['′’]\s*/, '').trim();
    if (!cleanStopLabel) continue;

    const isActive =
      /\bcurrent-stop\b|\bactive\b|\bselected\b|\bcurrent\b/i.test(liAttrs) ||
      (curStopId && stId === curStopId);

    if (isActive && !activeStopName) activeStopName = cleanStopLabel;

    rozkladStops.push({
      name: cleanStopLabel,
      path: fullPath,
      offset,
      active: isActive
    });
  }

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

    const otherSchedMatch = u.pathname.match(/^\/(?:home\/)?schedule\/(\d+)\/?$/i);
    if (!reversePath && otherSchedMatch && otherSchedMatch[1] !== curScheduleId) {
      reversePath = fullPath;
      continue;
    }

    const isDifferentPath = fullPath !== curPathname && u.pathname !== '/';
    const hasReverseHint =
      /reverse|direction|change|swap|invert|зворот|напрям|dir=/i.test(attrs + ' ' + fullPath + ' ' + label) ||
      /[⇅↑↓⇄⇆]/.test(innerRaw);

    if (!reversePath && isDifferentPath && hasReverseHint && !/^назад$/i.test(label)) {
      reversePath = fullPath;
      continue;
    }

    if (rozkladStops.length > 0) continue;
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
      offset: '',
      active: isActive
    });
  }

  if (!reversePath) {
    const getSchedRe = /GetSchedule\(\s*(\d+)\s*,\s*null\s*\)/gi;
    let gm;
    while ((gm = getSchedRe.exec(bodyHtml)) !== null) {
      if (gm[1] && gm[1] !== curScheduleId) {
        reversePath = `/home/schedule/${gm[1]}`;
        break;
      }
    }
  }

  if (!reversePath) {
    const anySchedRe = /\/(?:home\/)?schedule\/(\d+)/gi;
    let om;
    while ((om = anySchedRe.exec(bodyHtml.slice(0, headerLimit))) !== null) {
      if (om[1] && om[1] !== curScheduleId) {
        reversePath = `/home/schedule/${om[1]}`;
        break;
      }
    }
  }

  if (!activeStopName && rozkladStops.length > 0) {
    activeStopName = rozkladStops[0].name;
    rozkladStops[0].active = true;
  }

  let directionTitle = '';
  if (rozkladStops.length >= 2) {
    directionTitle = `${rozkladStops[0].name} → ${rozkladStops[rozkladStops.length - 1].name}`;
  } else {
    const hMatch = bodyHtml.slice(0, headerLimit).match(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i);
    if (hMatch) {
      const ht = stripTagsToText(hMatch[1]).replace(/^\d+[а-яіїєґa-z()\*]*\s*/i, '').trim();
      if (ht.length >= 4 && !/робочі|вихідні/i.test(ht)) directionTitle = ht;
    }
  }

  return {
    sourceUrl: pageUrl,
    directionTitle,
    stopName: activeStopName,
    reversePath,
    bannerNote: rule?.bannerNote || '',
    linkedRef: rule?.linkedRef || '',
    days,
    rozkladStops: rozkladStops.slice(0, 80)
  };
}

function attachDozorStopIds(rozkladStops, catalogStops) {
  if (!Array.isArray(rozkladStops) || !rozkladStops.length || !Array.isArray(catalogStops)) return rozkladStops;
  return rozkladStops.map(rs => {
    const rn = normText(rs.name);
    let matchedId = null;
    if (rn) {
      const exact = catalogStops.find(cs => cs.norm === rn);
      if (exact) matchedId = exact.id;
      else {
        const partial = catalogStops.find(cs => cs.norm && (cs.norm.includes(rn) || rn.includes(cs.norm)));
        if (partial) matchedId = partial.id;
      }
    }
    return { ...rs, dozorStopId: matchedId };
  });
}

const cachedRozkladSchedules = new Map();

function getKyivTimeInfo() {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Kyiv',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date());
    let hr = 0, mn = 0, wd = '';
    for (const p of parts) {
      if (p.type === 'hour') hr = parseInt(p.value, 10) % 24;
      else if (p.type === 'minute') mn = parseInt(p.value, 10) || 0;
      else if (p.type === 'weekday') wd = p.value;
    }
    const isWeekend = wd === 'Sat' || wd === 'Sun';
    return { totalMins: hr * 60 + mn, isWeekend };
  } catch {
    const d = new Date(Date.now() + 2 * 3600 * 1000);
    const dow = d.getUTCDay();
    return { totalMins: d.getUTCHours() * 60 + d.getUTCMinutes(), isWeekend: dow === 0 || dow === 6 };
  }
}

function formatKyivClock(totalMins) {
  const norm = ((Math.round(totalMins) % 1440) + 1440) % 1440;
  const h = Math.floor(norm / 60);
  const m = norm % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function extractDayDepartureMins(schedule, isWeekend) {
  const days = Array.isArray(schedule?.days) ? schedule.days : [];
  if (!days.length) return [];
  let dayObj = isWeekend
    ? days.find(d => d.id === 'weekend' || d.id === 'sat' || d.id === 'sun')
    : days.find(d => d.id === 'work');
  if (!dayObj) dayObj = days[0];
  const out = [];
  for (const hRow of (dayObj?.hours || [])) {
    const hInt = parseInt(hRow.hour, 10);
    if (!Number.isFinite(hInt)) continue;
    for (const mRaw of (hRow.mins || [])) {
      const mInt = parseInt(mRaw, 10);
      if (Number.isFinite(mInt)) out.push(hInt * 60 + mInt);
    }
  }
  return out.sort((a, b) => a - b);
}

const cachedRouteWindows = new Map();

function parseOffsetMin(rawOff) {
  const n = parseInt(String(rawOff || '').replace(/\D+/g, ''), 10);
  return Number.isFinite(n) && n >= 0 && n <= 120 ? n : null;
}

function summarizeDirectionWindow(sched, isWeekend) {
  if (!sched || !sched.found) return null;
  const deps = extractDayDepartureMins(sched, isWeekend);
  if (!deps.length) return { activeToday: false, firstDep: null, lastDep: null, maxOffset: 0, stops: [] };
  const stops = Array.isArray(sched.rozkladStops) ? sched.rozkladStops : [];
  let maxOffset = 0;
  for (const st of stops) {
    const off = parseOffsetMin(st.offset);
    if (off != null && off > maxOffset) maxOffset = off;
  }
  if (maxOffset < 18) maxOffset = Math.min(44, Math.max(24, stops.length * 1.45));
  return {
    activeToday: true,
    firstDep: deps[0],
    lastDep: deps[deps.length - 1],
    maxOffset: Math.round(maxOffset),
    stops
  };
}

async function getRouteOperatingWindow(rt, isWeekend, allowNetworkFetch = false) {
  if (!rt) return null;
  const normRef = normalizeRefKey(rt.ref);
  const rule = getSpecialRouteRule(normRef);
  if (rule) {
    if ((isWeekend && rule.noWeekend) || (!isWeekend && rule.noWork)) {
      return { found: true, activeToday: false, dirs: [] };
    }
  }

  const winKey = `${rt.type}:${normRef}:${isWeekend ? 'wknd' : 'work'}`;
  const memWin = cachedRouteWindows.get(winKey);
  if (memWin && Date.now() < memWin.exp) return memWin.win;

  const defCache = cachedRozkladSchedules.get(`${rt.type}:${normRef}:default`);
  if (!allowNetworkFetch && !defCache) return null;

  try {
    const fwd = await getRouteScheduleFromRozklad(rt.type, normRef, '', []);
    if (!fwd || !fwd.found) {
      const notFoundWin = { found: false, activeToday: true, dirs: [] };
      cachedRouteWindows.set(winKey, { exp: Date.now() + 2 * 60 * 60 * 1000, win: notFoundWin });
      return notFoundWin;
    }
    let rev = null;
    if (fwd.reversePath) {
      const revCacheKey = `${rt.type}:${normRef}:${fwd.reversePath}`;
      if (allowNetworkFetch || cachedRozkladSchedules.has(revCacheKey)) {
        rev = await getRouteScheduleFromRozklad(rt.type, normRef, fwd.reversePath, []);
      }
    }

    const dirs = [
      summarizeDirectionWindow(fwd, isWeekend),
      rev ? summarizeDirectionWindow(rev, isWeekend) : null
    ].filter(Boolean);

    const activeDirs = dirs.filter(d => d.activeToday);
    const win = {
      found: true,
      activeToday: activeDirs.length > 0,
      dirs: activeDirs
    };
    cachedRouteWindows.set(winKey, { exp: Date.now() + 4 * 60 * 60 * 1000, win });
    if (cachedRouteWindows.size > 160) {
      const firstK = cachedRouteWindows.keys().next().value;
      if (firstK) cachedRouteWindows.delete(firstK);
    }
    return win;
  } catch {
    return null;
  }
}

function isNightCurfewWindow(totalMins) {
  // З 23:10 до 05:20 громадський транспорт в Івано-Франківську не курсує
  return totalMins >= (23 * 60 + 10) || totalMins < (5 * 60 + 20);
}

function isArrivalWithinOperatingHours(rt, win, stopNameNorm, finalEta, dev, gpsCalc, kyivNow) {
  const nowM = kyivNow.totalMins;
  if (isNightCurfewWindow(nowM)) return false;

  const expPass = nowM + Math.max(0, finalEta || 0);
  // Жоден рейс міського транспорту ІФ не прибуває на зупинки у вікні 23:15 – 05:25
  if (expPass >= (23 * 60 + 15) || expPass < (5 * 60 + 25)) return false;

  const spd = typeof dev?.spd === 'number' ? dev.spd : 0;
  const isMoving = spd >= 4 && (dev?.staleMin || 0) < 2;
  const isStationaryAtTerminus = !!(gpsCalc?.atTerminus && spd <= 1);

  if (win && win.found) {
    if (!win.activeToday || !win.dirs.length) return false;

    let maxLastDep = 0;
    let minFirstDep = Infinity;
    let bestStopLastPass = null;
    let maxRouteEndPass = 0;

    for (const d of win.dirs) {
      if (d.lastDep > maxLastDep) maxLastDep = d.lastDep;
      if (d.firstDep < minFirstDep) minFirstDep = d.firstDep;
      const routeEnd = d.lastDep + d.maxOffset;
      if (routeEnd > maxRouteEndPass) maxRouteEndPass = routeEnd;

      if (stopNameNorm && Array.isArray(d.stops) && d.stops.length) {
        const hit = d.stops.find(rs => {
          const rn = normText(rs.name);
          return rn === stopNameNorm || (stopNameNorm.length >= 5 && (rn.includes(stopNameNorm) || stopNameNorm.includes(rn)));
        });
        const off = hit ? parseOffsetMin(hit.offset) : null;
        if (off != null) {
          const passAtStop = d.lastDep + off;
          if (bestStopLastPass == null || passAtStop > bestStopLastPass) bestStopLastPass = passAtStop;
        }
      }
    }

    // Якщо борт стоїть на кінцевій (spd <= 1) вже після останнього планового відправлення + 8 хв — нових рейсів сьогодні більше не буде
    if (isStationaryAtTerminus && nowM > maxLastDep + 8) return false;

    const effectiveLastPass = bestStopLastPass != null ? bestStopLastPass : maxRouteEndPass;
    const graceMin = isMoving ? 16 : 8;
    if (expPass > effectiveLastPass + graceMin) return false;

    // Ранковий захист: не показувати прогрів бортів у депо за 20+ хв до першого виїзду
    if (Number.isFinite(minFirstDep) && nowM < minFirstDep - 12 && !isMoving) return false;
    return true;
  }

  // Резервні правила для маршрутів без графіка на if.rozklad.in.ua (приватні перевізники)
  if (nowM >= (22 * 60 + 30)) {
    if (!dev || !isMoving || isStationaryAtTerminus) return false;
    if (expPass > (22 * 60 + 55)) return false;
  }
  if (nowM < (5 * 60 + 45) && (!dev || !isMoving)) return false;
  return true;
}

async function getRouteScheduleFromRozklad(type, ref, customPath = '', catalogStops = []) {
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
        directionTitle: '',
        stopName: '',
        reversePath: '',
        bannerNote: rule?.bannerNote || '',
        linkedRef: rule?.linkedRef || '',
        days: [
          { id: 'work', label: 'Робочі дні', hours: [], note: rule?.workNote || 'Графік для робочих днів не знайдено на if.rozklad.in.ua.' },
          { id: 'weekend', label: 'Вихідні', hours: [], note: rule?.weekendNote || 'Графік для вихідних днів не знайдено на if.rozklad.in.ua.' }
        ],
        rozkladStops: []
      };
    }

    const cacheKey = `${type}:${normRef}:${customPath ? targetPath : 'default'}`;
    const memSched = cachedRozkladSchedules.get(cacheKey);
    if (memSched && Date.now() < memSched.exp) {
      return {
        ...memSched.data,
        rozkladStops: attachDozorStopIds(memSched.rawStops || [], catalogStops)
      };
    }

    const { html, url } = await fetchRozkladHtml(targetPath);
    const parsed = parseRozkladSchedulePage(html, url, normRef);
    const baseData = {
      found: true,
      sourceUrl: parsed.sourceUrl,
      directionTitle: parsed.directionTitle,
      stopName: parsed.stopName,
      reversePath: parsed.reversePath,
      bannerNote: parsed.bannerNote,
      linkedRef: parsed.linkedRef,
      days: parsed.days
    };
    cachedRozkladSchedules.set(cacheKey, {
      exp: Date.now() + 2 * 60 * 60 * 1000,
      data: baseData,
      rawStops: parsed.rozkladStops || []
    });
    if (cachedRozkladSchedules.size > 120) {
      const firstKey = cachedRozkladSchedules.keys().next().value;
      if (firstKey) cachedRozkladSchedules.delete(firstKey);
    }

    return {
      ...baseData,
      rozkladStops: attachDozorStopIds(parsed.rozkladStops, catalogStops)
    };
  } catch (err) {
    return {
      found: false,
      sourceUrl: `${ROZKLAD_BASE}/`,
      error: String(err.message || err),
      directionTitle: '',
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

let cachedLiveVehicles = null;
let cachedLiveExp = 0;
let cachedLiveUpdatedAt = 0;
const cachedTargetedLive = new Map();
const cachedRoadPaths = new Map();

function safeJsonParse(text) {
  if (!text || typeof text !== 'string') return null;
  const t = text.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return null;
  try { return JSON.parse(t); } catch { return null; }
}

async function fetchWithTimeout(url, opts = {}, ms = 6500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

let cachedOsmRelations = null;
let cachedOsmExp = 0;

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];

function decodeEncodedPolyline(encoded, precision = 6) {
  if (!encoded || typeof encoded !== 'string') return [];
  const factor = Math.pow(10, precision);
  const pts = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let b, shift = 0, result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index <= encoded.length);
    const dlat = (result & 1) ? ~(result >> 1) : (result >> 1);
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index <= encoded.length);
    const dlng = (result & 1) ? ~(result >> 1) : (result >> 1);
    lng += dlng;

    const fLat = Number((lat / factor).toFixed(5));
    const fLon = Number((lng / factor).toFixed(5));
    if (fLat >= 48.65 && fLat <= 49.15 && fLon >= 24.35 && fLon <= 25.05) {
      pts.push([fLat, fLon]);
    }
  }
  return pts;
}

function extractDozorRoadLines(r) {
  // Якщо DozoR раптом повертає готові encoded polylines у r.lns / r.poly
  const raw = r.poly || r.lns || null;
  if (!raw) return null;
  const segs = [];
  const tryStr = s => {
    const p5 = decodeEncodedPolyline(s, 5);
    if (p5.length >= 12) { segs.push(p5); return; }
    const p6 = decodeEncodedPolyline(s, 6);
    if (p6.length >= 12) segs.push(p6);
  };
  if (typeof raw === 'string') tryStr(raw);
  else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') tryStr(item);
    }
  }
  return segs.length ? segs : null;
}

function stitchWaysIntoSegments(ways, gapLimitMeters = 48) {
  const cleanWays = (ways || []).filter(w => Array.isArray(w) && w.length >= 2);
  if (!cleanWays.length) return [];
  const segments = [];
  let cur = cleanWays[0].slice();

  for (let i = 1; i < cleanWays.length; i++) {
    const nxt = cleanWays[i];
    const curStart = cur[0], curEnd = cur[cur.length - 1];
    const nxtStart = nxt[0], nxtEnd = nxt[nxt.length - 1];

    const dEndStart = haversineMeters(curEnd[0], curEnd[1], nxtStart[0], nxtStart[1]);
    const dEndEnd = haversineMeters(curEnd[0], curEnd[1], nxtEnd[0], nxtEnd[1]);
    const dStartEnd = haversineMeters(curStart[0], curStart[1], nxtEnd[0], nxtEnd[1]);
    const dStartStart = haversineMeters(curStart[0], curStart[1], nxtStart[0], nxtStart[1]);

    const best = Math.min(dEndStart, dEndEnd, dStartEnd, dStartStart);
    if (best <= gapLimitMeters) {
      if (dEndStart === best) {
        for (let k = 1; k < nxt.length; k++) cur.push(nxt[k]);
      } else if (dEndEnd === best) {
        const rev = nxt.slice().reverse();
        for (let k = 1; k < rev.length; k++) cur.push(rev[k]);
      } else if (dStartEnd === best) {
        cur = nxt.concat(cur.slice(1));
      } else {
        cur = nxt.slice().reverse().concat(cur.slice(1));
      }
    } else {
      if (cur.length >= 2) segments.push(cur);
      cur = nxt.slice();
    }
  }
  if (cur.length >= 2) segments.push(cur);
  return segments;
}

async function loadOsmTransitRelations() {
  if (cachedOsmRelations && Date.now() < cachedOsmExp) return cachedOsmRelations;

  const cacheReq = new Request('https://if-osm-pt-cache.local/v27/if-relations.json');
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const hit = await caches.default.match(cacheReq);
      if (hit) {
        const parsed = safeJsonParse(await hit.text());
        if (Array.isArray(parsed) && parsed.length > 0) {
          cachedOsmRelations = parsed;
          cachedOsmExp = Date.now() + 6 * 60 * 60 * 1000;
          return cachedOsmRelations;
        }
      }
    }
  } catch {}

  const query = '[out:json][timeout:14];relation["type"="route"]["route"~"^(bus|trolleybus)$"](48.80,24.55,49.02,24.87);out geom;';
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': UA
        },
        body: 'data=' + encodeURIComponent(query)
      }, 7500);
      if (!res.ok) continue;
      const json = safeJsonParse(await res.text());
      const elements = Array.isArray(json?.elements) ? json.elements : [];
      if (!elements.length) continue;

      const compact = [];
      for (const el of elements) {
        if (el.type !== 'relation' || !el.tags) continue;
        const rType = el.tags.route === 'trolleybus' ? 'trolleybus' : 'bus';
        const rawRef = String(el.tags.ref || '').trim();
        if (!rawRef) continue;
        const normRef = normalizeRefKey(rawRef);
        const ways = [];
        for (const m of (el.members || [])) {
          if (m.type !== 'way' || !Array.isArray(m.geometry) || m.geometry.length < 2) continue;
          const role = String(m.role || '').toLowerCase();
          if (role.includes('platform') || role.includes('stop')) continue;
          const pts = m.geometry
            .filter(g => typeof g.lat === 'number' && typeof g.lon === 'number')
            .map(g => [Number(g.lat.toFixed(5)), Number(g.lon.toFixed(5))]);
          if (pts.length >= 2) ways.push({ id: m.ref || 0, pts });
        }
        if (ways.length >= 2) {
          compact.push({ id: el.id, type: rType, ref: normRef, ways });
        }
      }

      if (compact.length > 0) {
        cachedOsmRelations = compact;
        cachedOsmExp = Date.now() + 6 * 60 * 60 * 1000;
        try {
          if (typeof caches !== 'undefined' && caches.default) {
            await caches.default.put(cacheReq, new Response(JSON.stringify(compact), {
              headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' }
            }));
          }
        } catch {}
        return compact;
      }
    } catch {}
  }
  return [];
}

function minDistPointToStops(pt, stops) {
  let best = Infinity;
  for (let i = 0; i < stops.length; i++) {
    const d = haversineMeters(pt[0], pt[1], stops[i].lat, stops[i].lon);
    if (d < best) best = d;
    if (best <= 80) return best;
  }
  return best;
}

function matchOsmSegmentsForRoute(rt, allRelations) {
  if (!Array.isArray(allRelations) || !allRelations.length) return null;
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (stops.length < 2) return null;

  const targetRef = normalizeRefKey(rt.ref);
  const baseNum = String(parseInt(targetRef, 10) || '');
  const cands = allRelations.filter(rel => {
    if (rel.type !== rt.type) return false;
    if (rel.ref === targetRef) return true;
    const relBase = String(parseInt(rel.ref, 10) || '');
    return baseNum && relBase === baseNum && (targetRef.includes('(') || targetRef.includes('*') || targetRef.includes('К'));
  });
  if (!cands.length) return null;

  const validRels = [];
  for (const rel of cands) {
    const samplePts = [];
    for (const w of rel.ways) {
      samplePts.push(w.pts[0]);
      if (w.pts.length > 3) samplePts.push(w.pts[Math.floor(w.pts.length / 2)]);
      samplePts.push(w.pts[w.pts.length - 1]);
    }
    if (!samplePts.length) continue;

    let nearCorridor = 0;
    for (const p of samplePts) {
      if (minDistPointToStops(p, stops) <= 700) nearCorridor++;
    }
    const wayPrecision = nearCorridor / samplePts.length;
    if (wayPrecision < 0.66) continue;

    let coveredStops = 0;
    for (const st of stops) {
      let hit = false;
      for (let i = 0; i < samplePts.length; i++) {
        if (haversineMeters(st.lat, st.lon, samplePts[i][0], samplePts[i][1]) <= 260) {
          hit = true;
          break;
        }
      }
      if (hit) coveredStops++;
    }
    const stopCov = coveredStops / stops.length;
    if (stopCov >= 0.28) {
      validRels.push({ rel, wayPrecision, stopCov, samplePts });
    }
  }

  if (!validRels.length) return null;

  // Перевіряємо сумарне покриття актуальних зупинок маршруту КП «ЕАТ»
  const allValidSamplePts = validRels.flatMap(v => v.samplePts);
  let totalCovered = 0;
  for (const st of stops) {
    for (let i = 0; i < allValidSamplePts.length; i++) {
      if (haversineMeters(st.lat, st.lon, allValidSamplePts[i][0], allValidSamplePts[i][1]) <= 280) {
        totalCovered++;
        break;
      }
    }
  }
  const combinedCoverage = totalCovered / stops.length;
  if (combinedCoverage < 0.72) return null;

  // Сшиваємо кожен напрямок окремо, пропускаючи повні дублікати двосторонніх way.id з першого напрямку
  validRels.sort((a, b) => b.stopCov - a.stopCov);
  const usedWayIds = new Set();
  const finalSegments = [];

  validRels.forEach((item, relIdx) => {
    const filteredWays = [];
    for (const w of item.rel.ways) {
      if (relIdx > 0 && w.id && usedWayIds.has(w.id)) {
        if (filteredWays.length > 0) {
          finalSegments.push(...stitchWaysIntoSegments(filteredWays, 48));
          filteredWays.length = 0;
        }
        continue;
      }
      if (w.id) usedWayIds.add(w.id);
      filteredWays.push(w.pts);
    }
    if (filteredWays.length > 0) {
      finalSegments.push(...stitchWaysIntoSegments(filteredWays, 48));
    }
  });

  return finalSegments.length ? finalSegments : null;
}

function matchRozkladNamesToRouteStops(rozStops, routeStops) {
  const chain = [];
  let prev = null;
  for (const rs of (rozStops || [])) {
    const rn = normText(rs.name);
    if (!rn) continue;
    const matches = routeStops.filter(s => {
      const sn = s.norm || normText(s.name);
      return sn && (sn === rn || sn.includes(rn) || rn.includes(sn));
    });
    if (!matches.length) continue;

    let chosen = matches[0];
    if (prev && matches.length > 1) {
      let bestD = Infinity;
      for (const m of matches) {
        const d = haversineMeters(prev.lat, prev.lon, m.lat, m.lon);
        if (d < bestD && d > 15) {
          bestD = d;
          chosen = m;
        }
      }
    }
    if (prev) {
      const jump = haversineMeters(prev.lat, prev.lon, chosen.lat, chosen.lon);
      if (jump < 25 || jump > 4500) continue;
    }
    chain.push(chosen);
    prev = chosen;
  }
  return chain;
}

async function buildCleanStopBranches(rt) {
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (stops.length < 2) return [];

  // 1. Намагаємось взяти 100% офіційний хронологічний порядок зупинок з if.rozklad.in.ua
  try {
    const schedFwd = await getRouteScheduleFromRozklad(rt.type, rt.ref, rt.schedPath || '', []);
    const branches = [];
    if (schedFwd?.rozkladStops?.length >= 4) {
      const fwdChain = matchRozkladNamesToRouteStops(schedFwd.rozkladStops, stops);
      if (fwdChain.length >= 4) branches.push(fwdChain);
      if (schedFwd.reversePath) {
        const schedRev = await getRouteScheduleFromRozklad(rt.type, rt.ref, schedFwd.reversePath, []);
        if (schedRev?.rozkladStops?.length >= 4) {
          const revChain = matchRozkladNamesToRouteStops(schedRev.rozkladStops, stops);
          if (revChain.length >= 4) branches.push(revChain);
        }
      }
    }
    if (branches.length > 0) return branches;
  } catch {}

  // 2. Геометричне розбиття без хаотичних стрибків і без розворотів через зустрічну
  const branches = [];
  let cur = [stops[0]];
  for (let i = 1; i < stops.length; i++) {
    const prev = cur[cur.length - 1];
    const st = stops[i];
    const d = haversineMeters(prev.lat, prev.lon, st.lat, st.lon);
    if (d < 20) continue;

    let sharpBacktrack = false;
    if (cur.length >= 2) {
      const prev2 = cur[cur.length - 2];
      const b1 = calcBearingDeg(prev2.lat, prev2.lon, prev.lat, prev.lon);
      const b2 = calcBearingDeg(prev.lat, prev.lon, st.lat, st.lon);
      if (angleDiff(b1, b2) > 135 && d > 120) sharpBacktrack = true;
    }

    if (d > 2600 || sharpBacktrack) {
      if (cur.length >= 2) branches.push(cur);
      cur = [st];
    } else {
      cur.push(st);
    }
  }
  if (cur.length >= 2) branches.push(cur);
  return branches;
}

async function routeStopBranchOnStreets(branch) {
  if (!Array.isArray(branch) || branch.length < 2) return null;

  // Спроба А: Valhalla OpenStreetMap (costing: "bus" — ідеальні автобусні траєкторії без зрізання кутів)
  try {
    const valhallaPts = [];
    const vStep = 28;
    let valhallaOk = true;
    for (let i = 0; i < branch.length - 1; i += vStep) {
      const slice = branch.slice(i, Math.min(branch.length, i + vStep + 1));
      if (slice.length < 2) continue;
      const locations = slice.map((s, idx) => ({
        lat: Number(s.lat.toFixed(5)),
        lon: Number(s.lon.toFixed(5)),
        type: (idx === 0 || idx === slice.length - 1) ? 'break' : 'through'
      }));
      const res = await fetchWithTimeout('https://valhalla1.openstreetmap.de/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ locations, costing: 'auto', directions_options: { narrative: false } })
      }, 5500);
      if (!res.ok) { valhallaOk = false; break; }
      const json = safeJsonParse(await res.text());
      const legs = json?.trip?.legs;
      if (!Array.isArray(legs) || !legs.length) { valhallaOk = false; break; }
      for (const leg of legs) {
        const legPts = decodeEncodedPolyline(leg.shape, 6);
        for (let k = 0; k < legPts.length; k++) {
          if (valhallaPts.length > 0 && k === 0) continue;
          valhallaPts.push(legPts[k]);
        }
      }
    }
    if (valhallaOk && valhallaPts.length >= 6) return valhallaPts;
  } catch {}

  // Спроба Б: FOSSGIS OSRM (routing.openstreetmap.de) + резерв router.project-osrm.org
  const osrmBases = [
    'https://routing.openstreetmap.de/routed-car/route/v1/driving',
    'https://router.project-osrm.org/route/v1/driving'
  ];
  for (const base of osrmBases) {
    try {
      const fullPts = [];
      const step = 13;
      let okAll = true;
      for (let i = 0; i < branch.length - 1; i += step) {
        const slice = branch.slice(i, Math.min(branch.length, i + step + 1));
        if (slice.length < 2) continue;
        const coordsStr = slice.map(s => `${s.lon.toFixed(5)},${s.lat.toFixed(5)}`).join(';');
        const url = `${base}/${coordsStr}?overview=full&geometries=geojson`;
        const resp = await fetchWithTimeout(url, { headers: { 'User-Agent': UA } }, 4500);
        if (!resp.ok) { okAll = false; break; }
        const data = safeJsonParse(await resp.text());
        const coords = data?.routes?.[0]?.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) { okAll = false; break; }
        for (let k = 0; k < coords.length; k++) {
          if (fullPts.length > 0 && k === 0) continue;
          fullPts.push([Number(coords[k][1].toFixed(5)), Number(coords[k][0].toFixed(5))]);
        }
      }
      if (okAll && fullPts.length >= 6) return fullPts;
    } catch {}
  }

  return null;
}

async function appendUncoveredSpurSegments(rt, baseSegments) {
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (!Array.isArray(baseSegments) || !baseSegments.length || stops.length < 2) return baseSegments;

  // Збираємо опорні точки вже знайденої траси (з кроком для швидкості)
  const basePts = [];
  for (const seg of baseSegments) {
    if (!Array.isArray(seg) || !seg.length) continue;
    const step = seg.length > 60 ? 2 : 1;
    for (let i = 0; i < seg.length; i += step) basePts.push(seg[i]);
    basePts.push(seg[seg.length - 1]);
  }
  if (!basePts.length) return baseSegments;

  // Знаходимо зупинки маршруту, які не покриті базовою лінією OSM (наприклад, вихідна гілка 55 до Міського кладовища)
  const uncovered = [];
  for (const st of stops) {
    if (typeof st.lat !== 'number' || typeof st.lon !== 'number') continue;
    let minD = Infinity;
    for (let i = 0; i < basePts.length; i++) {
      const d = haversineMeters(st.lat, st.lon, basePts[i][0], basePts[i][1]);
      if (d < minD) minD = d;
      if (minD <= 220) break;
    }
    if (minD > 220) {
      // Дедуплікуємо парні зупинки на протилежних боках дороги (< 45 м)
      const dup = uncovered.some(u => haversineMeters(u.lat, u.lon, st.lat, st.lon) <= 45);
      if (!dup) uncovered.push(st);
    }
  }

  if (!uncovered.length) return baseSegments;

  // Знаходимо найближчу точку приєднання на базовій трасі для першої непокритої зупинки
  let bestAnchor = null;
  let bestPairDist = Infinity;
  let startIdx = 0;
  for (let uIdx = 0; uIdx < uncovered.length; uIdx++) {
    const u = uncovered[uIdx];
    for (let bIdx = 0; bIdx < basePts.length; bIdx++) {
      const d = haversineMeters(u.lat, u.lon, basePts[bIdx][0], basePts[bIdx][1]);
      if (d < bestPairDist) {
        bestPairDist = d;
        bestAnchor = { lat: basePts[bIdx][0], lon: basePts[bIdx][1] };
        startIdx = uIdx;
      }
    }
  }

  if (!bestAnchor || bestPairDist > 6000) return baseSegments;

  // Вибудовуємо непокриті зупинки послідовно від точки приєднання (nearest-neighbor без стрибків)
  const remaining = uncovered.slice();
  const ordered = [bestAnchor, remaining.splice(startIdx, 1)[0]];
  while (remaining.length > 0) {
    const last = ordered[ordered.length - 1];
    let nearestI = 0, nearestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineMeters(last.lat, last.lon, remaining[i].lat, remaining[i].lon);
      if (d < nearestD) { nearestD = d; nearestI = i; }
    }
    if (nearestD > 4200) break;
    ordered.push(remaining.splice(nearestI, 1)[0]);
  }

  try {
    const spurSeg = await routeStopBranchOnStreets(ordered);
    if (Array.isArray(spurSeg) && spurSeg.length >= 2) {
      return [...baseSegments, spurSeg];
    }
  } catch {}

  // Гарантований резерв: якщо зовнішні роутери (Valhalla/OSRM) дали таймаут, з'єднуємо впорядковану гілку зупинок напряму
  if (ordered.length >= 2) {
    const fallbackSeg = ordered.map(p => [Number(p.lat.toFixed(5)), Number(p.lon.toFixed(5))]);
    return [...baseSegments, fallbackSeg];
  }

  return baseSegments;
}

async function getStreetAccurateSegments(rt) {
  if (!rt) return [];
  const memKey = `v39:${rt.id}`;
  const memHit = cachedRoadPaths.get(memKey);
  if (memHit && Date.now() < memHit.exp) return memHit.segments;

  const edgeCacheReq = new Request(`https://if-route-seg-cache.local/v39/route-${encodeURIComponent(String(rt.id))}.json`);
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const hit = await caches.default.match(edgeCacheReq);
      if (hit) {
        const parsed = safeJsonParse(await hit.text());
        if (Array.isArray(parsed) && parsed.length > 0) {
          cachedRoadPaths.set(memKey, { segments: parsed, exp: Date.now() + 12 * 60 * 60 * 1000 });
          return parsed;
        }
      }
    }
  } catch {}

  let segments = null;

  // 1. Перевіряємо нативні векторні траси OpenStreetMap (Overpass API) для Івано-Франківська
  try {
    const osmRels = await loadOsmTransitRelations();
    segments = matchOsmSegmentsForRoute(rt, osmRels);
    if (segments && segments.length > 0) {
      // Домальовуємо по дорогах відгалуження/зупинки, яких немає в OSM (напр., гілка №55 до Міського кладовища)
      segments = await appendUncoveredSpurSegments(rt, segments);
    }
  } catch {}

  // 2. Якщо в DozoR є власні закодовані полілінії
  if ((!segments || !segments.length) && Array.isArray(rt.dozorLines) && rt.dozorLines.length > 0) {
    segments = rt.dozorLines;
  }

  // 3. Якщо маршруту немає в OSM або він змінився — будуємо по реальних дорогах через Valhalla / FOSSGIS за чистими гілками зупинок
  if (!segments || !segments.length) {
    const branches = await buildCleanStopBranches(rt);
    const routedSegs = [];
    for (const br of branches) {
      const seg = await routeStopBranchOnStreets(br);
      if (seg && seg.length >= 4) routedSegs.push(seg);
    }
    if (routedSegs.length > 0) segments = routedSegs;
  }

  if (segments && segments.length > 0) {
    cachedRoadPaths.set(memKey, { segments, exp: Date.now() + 12 * 60 * 60 * 1000 });
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        await caches.default.put(edgeCacheReq, new Response(JSON.stringify(segments), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' }
        }));
      }
    } catch {}
    return segments;
  }

  // НІКОЛИ не повертаємо сирий несортований масив зупинок, щоб не малювати хаотичні прямі промені через будинки й поля
  return [];
}

async function ensureCookie(forceRefresh = false) {
  if (!forceRefresh && sessionCookie && Date.now() < sessionExp) return sessionCookie;
  const initRes = await fetchWithTimeout(`${DOZOR_BASE}/ua`, { headers: { 'User-Agent': UA } }, 6500);
  let rawCookies = [];
  if (typeof initRes.headers.getSetCookie === 'function') rawCookies = initRes.headers.getSetCookie();
  else rawCookies = (initRes.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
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
  if (cachedCatalog && Date.now() < catalogExp) return cachedCatalog;
  let json = null;
  try {
    let cookie = await ensureCookie(false);
    let res = await fetchWithTimeout(`${DOZOR_BASE}/data?t=1`, { headers: { 'Cookie': cookie, 'Referer': `${DOZOR_BASE}/ua`, 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': UA } }, 6500);
    json = safeJsonParse(await res.text());
    if (!json) {
      cookie = await ensureCookie(true);
      res = await fetchWithTimeout(`${DOZOR_BASE}/data?t=1`, { headers: { 'Cookie': cookie, 'Referer': `${DOZOR_BASE}/ua`, 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': UA } }, 6500);
      json = safeJsonParse(await res.text());
    }
  } catch {}
  if (!json) {
    if (cachedCatalog) return cachedCatalog;
    throw new Error('Сервер DozoR тимчасово перевантажений (522). Спробуйте за кілька секунд.');
  }
  const rawRoutes = Array.isArray(json?.data) ? json.data : [];
  const routes = new Map(), stopsMap = new Map();

  for (const r of rawRoutes) {
    const carriers = Array.isArray(r.crs) ? r.crs.join(' ') : '';
    const isEat = carriers.toLowerCase().includes('електроавтотранс') || r.inf === '{2}' || r.inf === '{1}';
    if (!isEat) continue;
    const ref = String(r.sNm || '').trim();
    const type = r.inf === '{2}' ? 'trolleybus' : 'bus';
    const title = cleanRouteTitle(r.nm);
    const routeStops = [];
    for (const z of (r.zns || [])) {
      const sLat = z.ctr?.lat ?? z.pt?.lat, sLon = z.ctr?.lng ?? z.pt?.lng;
      if (typeof sLat !== 'number' || typeof sLon !== 'number') continue;
      const cleanName = (Array.isArray(z.nm) ? (z.nm[1] || z.nm[0] || '') : String(z.nm || '')).trim();
      routeStops.push({ id: z.id, name: cleanName, norm: normText(cleanName), lat: sLat, lon: sLon, azi: typeof z.azi === 'number' ? z.azi : null });
      if (!stopsMap.has(z.id)) stopsMap.set(z.id, { id: z.id, name: cleanName, norm: normText(cleanName), lat: sLat, lon: sLon, routes: [] });
      const st = stopsMap.get(z.id), rKey = `${type}:${ref}`;
      if (!st.routes.some(x => x.key === rKey)) st.routes.push({ key: rKey, type, ref, id: r.id });
    }
    routes.set(String(r.id), { id: String(r.id), dozorId: r.id, ref, type, title, stops: routeStops, dozorLines: extractDozorRoadLines(r), schedPath: '' });
  }

  // Зберігаємо обидві сторони вулиці окремо, якщо вони рознесені (> 28 м), щоб зупинки не «перескакували» на протилежний бік
  const groupedByName = new Map();
  for (const st of stopsMap.values()) {
    if (!st.name) continue;
    let matchedGrp = null;
    for (const [k, g] of groupedByName.entries()) {
      if (g.norm === st.norm && haversineMeters(g.lat, g.lon, st.lat, st.lon) <= 32) {
        matchedGrp = g;
        break;
      }
    }
    if (!matchedGrp) {
      const uniqKey = `${st.norm}__${st.id}`;
      groupedByName.set(uniqKey, {
        id: st.id,
        ids: [st.id],
        name: st.name,
        norm: st.norm,
        lat: st.lat,
        lon: st.lon,
        routes: [...st.routes]
      });
    } else {
      if (!matchedGrp.ids.includes(st.id)) matchedGrp.ids.push(st.id);
      for (const rt of st.routes) {
        if (!matchedGrp.routes.some(x => x.key === rt.key)) matchedGrp.routes.push(rt);
      }
    }
  }

  cachedCatalog = { routes, stops: Array.from(stopsMap.values()), stopsById: stopsMap, groupedStops: Array.from(groupedByName.values()), allDozorIds: Array.from(routes.values()).map(r => r.dozorId).filter(Boolean) };
  catalogExp = Date.now() + 30 * 60 * 1000;
  return cachedCatalog;
}

async function buildMergedRoutesList(catalog) {
  const merged = new Map();
  for (const r of catalog.routes.values()) {
    const nRef = normalizeRefKey(r.ref), key = `${r.type}:${nRef}`, rule = getSpecialRouteRule(nRef);
    const stopSet = new Set();
    const stopNames = [];
    for (const s of (r.stops || [])) {
      const nm = String(s.name || '').trim();
      const nk = s.norm || normText(nm);
      if (nm && nk && !stopSet.has(nk)) {
        stopSet.add(nk);
        stopNames.push(nm);
      }
    }
    merged.set(key, { id: String(r.id), ref: nRef, type: r.type, title: decodeHtmlEntities(r.title), stopsCount: r.stops.length, stopNames, schedPath: r.schedPath || '', badgeNote: rule?.noWeekend && rule?.noWork ? 'Тимчасово не курсує' : (rule?.noWeekend ? 'Тільки будні' : '') });
  }
  try {
    const rIdx = await getRozkladRouteIndex();
    for (const ex of rIdx.extraRoutes) {
      const nRef = normalizeRefKey(ex.ref), key = `${ex.type}:${nRef}`;
      if (!merged.has(key)) {
        const baseNum = String(parseInt(nRef, 10));
        const hasBaseEat = ex.type === 'trolleybus' || merged.has(`bus:${baseNum}`) || ['23', '27', '29', '40', '40К', '41', '41(В)', '43', '45', '46', '47', '49', '50', '51', '52', '53', '54', '55', '55*', '56', '57', '58', '59', '60', '61'].includes(nRef);
        if (hasBaseEat) {
          const rule = getSpecialRouteRule(nRef);
          merged.set(key, { id: `roz:${ex.type}:${nRef}`, ref: nRef, type: ex.type, title: decodeHtmlEntities(ex.title || (nRef === '41(В)' ? 'Міське кладовище — м-н "Каскад"' : nRef === '55*' ? 'АС-2 — с. Драгомирчани — Міське кладовище' : `Маршрут №${nRef}`)), stopsCount: 0, stopNames: (merged.get(`${ex.type}:${baseNum}`)?.stopNames || []), schedPath: ex.path, badgeNote: rule?.noWork && !rule?.noWeekend ? 'Тільки вихідні' : (rule?.noWork && rule?.noWeekend ? 'Не працює' : '') });
        }
      } else {
        const existing = merged.get(key);
        if (!existing.schedPath) existing.schedPath = ex.path;
        if (!existing.title && ex.title) existing.title = decodeHtmlEntities(ex.title);
      }
    }
  } catch {}
  for (const sp of [
    { key: 'bus:41(В)', id: 'roz:bus:41(В)', ref: '41(В)', type: 'bus', title: 'Міське кладовище — м-н "Каскад"', badgeNote: 'Тільки вихідні' },
    { key: 'bus:55*', id: 'roz:bus:55*', ref: '55*', type: 'bus', title: 'АС-2 — с. Драгомирчани — Міське кладовище', badgeNote: 'Тільки вихідні' },
    { key: 'bus:57', id: 'roz:bus:57', ref: '57', type: 'bus', title: 'Маршрут №57 (тимчасово не курсує)', badgeNote: 'Не працює' }
  ]) {
    if (!merged.has(sp.key)) merged.set(sp.key, { id: sp.id, ref: sp.ref, type: sp.type, title: sp.title, stopsCount: 0, schedPath: '', badgeNote: sp.badgeNote });
  }
  return Array.from(merged.values()).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'trolleybus' ? -1 : 1;
    const na = parseInt(a.ref, 10) || 999, nb = parseInt(b.ref, 10) || 999;
    return na !== nb ? na - nb : a.ref.localeCompare(b.ref, 'uk');
  });
}

async function fetchDevicesBatchEx(cookie, idsBatch, retryWithFreshCookie = false) {
  if (!idsBatch.length) return { ok: true, data: [] };
  const doCall = async ck => {
    const r = await fetchWithTimeout(`${DOZOR_BASE}/data?t=2&p=${idsBatch.join(',')}`, {
      headers: {
        'Cookie': ck,
        'Referer': `${DOZOR_BASE}/ua`,
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': UA
      }
    }, 5200);
    if (!r.ok) return { ok: false, data: [] };
    const parsed = safeJsonParse(await r.text());
    if (Array.isArray(parsed?.data)) return { ok: true, data: parsed.data };
    return { ok: false, data: [] };
  };
  try {
    const first = await doCall(cookie);
    if (first.ok) return first;
    if (retryWithFreshCookie) {
      const freshCookie = await ensureCookie(true);
      return await doCall(freshCookie);
    }
    return first;
  } catch {
    if (retryWithFreshCookie) {
      try {
        const freshCookie = await ensureCookie(true);
        return await doCall(freshCookie);
      } catch {}
    }
    return { ok: false, data: [] };
  }
}

async function fetchDevicesBatch(cookie, idsBatch) {
  const res = await fetchDevicesBatchEx(cookie, idsBatch, false);
  return res.data;
}

async function fetchStopArrivalsByStop(cookie, stopIds) {
  if (!stopIds.length) return [];
  const results = await Promise.all(stopIds.map(async sid => {
    try {
      const r = await fetchWithTimeout(`${DOZOR_BASE}/data?t=3&p=${sid}`, { headers: { 'Cookie': cookie, 'Referer': `${DOZOR_BASE}/ua`, 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': UA } }, 6000);
      const parsed = safeJsonParse(await r.text());
      const d = parsed?.data;
      if (!d) return [];
      const list = [];
      for (const key of ['a1', 'a2', 'a3']) {
        if (Array.isArray(d[key])) {
          for (const item of d[key]) list.push({ ...item, _stopId: sid });
        }
      }
      return list;
    } catch { return []; }
  }));
  return results.flat();
}

function calcBearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = d => (d * Math.PI) / 180;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
            Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function cleanTerminusLabel(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^["'«»\s]+|["'«»\s]+$/g, '').trim();
  s = s.replace(/"([^"]+)"/g, '«$1»');
  s = s.replace(/"/g, '').trim();
  s = s.replace(/\b(с|вул|пл|просп|бул)\.([А-ЯІЇЄҐA-Z])/gi, '$1. $2');
  return s.replace(/\s+/g, ' ').trim();
}

function parseOfficialTermini(rawTitle) {
  let s = String(rawTitle || '').trim();
  s = s.replace(/^["'«»\s]+|["'«»\s]+$/g, '').trim();
  const NBH = '\u2011';
  let safe = s
    .replace(/м-н/gi, `м${NBH}н`)
    .replace(/с-ще/gi, `с${NBH}ще`)
    .replace(/АС-(\d)/gi, (_, d) => `АС${NBH}${d}`)
    .replace(/Івано-Франківськ/gi, `Івано${NBH}Франківськ`)
    .replace(/Дністровська\s*-\s*ЦУМ/gi, `Дністровська${NBH}ЦУМ`);

  let parts = [];
  if (/[→—–]/.test(safe)) {
    parts = safe.split(/\s*[→—–]\s*/);
  } else if (/\s+-\s+|\s+-|-\s+/.test(safe)) {
    parts = safe.split(/\s+-\s+|\s+-\s*(?=[А-ЯІЇЄҐа-яіїєґ"«])|(?<=[А-ЯІЇЄҐа-яіїєґ"»])-\s+/);
  } else {
    parts = safe.split(/\s*-\s*/);
  }

  const cleaned = parts
    .map(p => cleanTerminusLabel(p.replace(/\u2011/g, '-')))
    .filter(Boolean);

  if (cleaned.length >= 2) return [cleaned[0], cleaned[cleaned.length - 1]];
  return cleaned;
}

function tokenOverlapScore(label, stopNames) {
  const tokens = normText(label).split(' ').filter(t => t.length >= 2);
  if (!tokens.length || !stopNames.length) return 0;
  let best = 0;
  for (const sName of stopNames) {
    const sn = normText(sName);
    if (!sn) continue;
    let sc = 0;
    for (const tk of tokens) {
      if (sn.includes(tk)) sc += tk.length >= 4 ? 3 : 2;
      else if (tk.length >= 5 && sn.includes(tk.slice(0, 5))) sc += 1.5;
    }
    if (sc > best) best = sc;
  }
  return best;
}

function pickNamedStopNear(stops, centerIdx) {
  const isBad = name => !name || /на\s*вимогу/i.test(name);
  for (let delta = 0; delta <= 4; delta++) {
    const cands = delta === 0 ? [centerIdx] : [centerIdx - delta, centerIdx + delta];
    for (const idx of cands) {
      if (idx >= 0 && idx < stops.length && !isBad(stops[idx]?.name)) {
        return cleanTerminusLabel(stops[idx].name);
      }
    }
  }
  return cleanTerminusLabel(stops[centerIdx]?.name || '');
}

function getRouteGeometry(rt) {
  if (rt._geoCache) return rt._geoCache;
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (stops.length < 2) {
    rt._geoCache = { turnIdx: 0, startLabel: cleanTerminusLabel(rt?.title || ''), turnLabel: cleanTerminusLabel(rt?.title || ''), isLoop: false };
    return rt._geoCache;
  }

  const startStop = stops[0];
  let turnIdx = Math.floor(stops.length / 2);
  let maxDist = -1;
  for (let i = 1; i < stops.length; i++) {
    const d = haversineMeters(startStop.lat, startStop.lon, stops[i].lat, stops[i].lon);
    if (d > maxDist) {
      maxDist = d;
      turnIdx = i;
    }
  }

  const endStop = stops[stops.length - 1];
  const isLoop = haversineMeters(startStop.lat, startStop.lon, endStop.lat, endStop.lon) < 1200;

  let startLabel = pickNamedStopNear(stops, 0);
  let turnLabel = pickNamedStopNear(stops, turnIdx);

  const official = parseOfficialTermini(rt.title || '');
  if (official.length === 2) {
    const [endA, endB] = official;
    const span = Math.max(2, Math.min(5, Math.floor(stops.length * 0.14)));
    const startCluster = [];
    for (let i = 0; i < Math.min(stops.length, span); i++) startCluster.push(stops[i].name);
    if (isLoop) {
      for (let i = Math.max(0, stops.length - span); i < stops.length; i++) startCluster.push(stops[i].name);
    }
    const turnCluster = [];
    for (let i = Math.max(0, turnIdx - span); i <= Math.min(stops.length - 1, turnIdx + span); i++) {
      turnCluster.push(stops[i].name);
    }

    const scoreAB = tokenOverlapScore(endA, startCluster) + tokenOverlapScore(endB, turnCluster);
    const scoreBA = tokenOverlapScore(endB, startCluster) + tokenOverlapScore(endA, turnCluster);

    if (scoreAB >= scoreBA && scoreAB > 0) {
      startLabel = endA;
      turnLabel = endB;
    } else if (scoreBA > scoreAB) {
      startLabel = endB;
      turnLabel = endA;
    } else {
      startLabel = endA;
      turnLabel = endB;
    }
  }

  rt._geoCache = { turnIdx, startLabel, turnLabel, isLoop };
  return rt._geoCache;
}

function projectVehicleOnRoute(rt, dev) {
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (!stops.length || !dev || typeof dev.lat !== 'number' || typeof dev.lon !== 'number') return null;

  let bestIdx = 0;
  let bestScore = Infinity;
  let bestRawDist = Infinity;
  const hasHeading = typeof dev.azi === 'number' && !Number.isNaN(dev.azi) && (dev.spd || 0) >= 2;

  for (let i = 0; i < stops.length; i++) {
    const st = stops[i];
    const d = haversineMeters(dev.lat, dev.lon, st.lat, st.lon);
    let penalty = 0;
    if (hasHeading) {
      const nextSt = stops[(i + 1) % stops.length];
      if (nextSt && (nextSt.lat !== st.lat || nextSt.lon !== st.lon)) {
        const segBearing = calcBearingDeg(st.lat, st.lon, nextSt.lat, nextSt.lon);
        const diff = angleDiff(dev.azi, segBearing);
        if (diff > 105) penalty = 450;
        else if (diff > 70) penalty = 160;
      }
    }
    const score = d + penalty;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
      bestRawDist = d;
    }
  }
  return { vIdx: bestIdx, distToNearestStop: bestRawDist };
}

function computeLiveGpsEta(rt, dev, targetStopId) {
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (stops.length < 2 || !dev || typeof dev.lat !== 'number' || typeof dev.lon !== 'number') return null;
  const sIdx = stops.findIndex(s => s.id === targetStopId);
  if (sIdx === -1) return null;

  const proj = projectVehicleOnRoute(rt, dev);
  const maxCorridorM = (dev.spd || 0) >= 4 ? 460 : 260;
  if (!proj || proj.distToNearestStop > maxCorridorM) return null;

  const N = stops.length;
  const vIdx = proj.vIdx;
  const targetStop = stops[sIdx];
  const directDist = haversineMeters(dev.lat, dev.lon, targetStop.lat, targetStop.lon);

  let stepsForward = (sIdx - vIdx + N) % N;
  // If vehicle is just 1 stop past targetStop (stepsForward === N - 1) and moving away, ignore unless very close
  if (stepsForward > Math.floor(N * 0.72) && directDist > 150) return null;

  let routeDistMeters = 0;
  if (stepsForward === 0) {
    routeDistMeters = directDist;
  } else {
    const nextIdx = (vIdx + 1) % N;
    routeDistMeters = haversineMeters(dev.lat, dev.lon, stops[nextIdx].lat, stops[nextIdx].lon);
    let cur = nextIdx;
    let guard = 0;
    while (cur !== sIdx && guard < N) {
      const nxt = (cur + 1) % N;
      routeDistMeters += haversineMeters(stops[cur].lat, stops[cur].lon, stops[nxt].lat, stops[nxt].lon);
      cur = nxt;
      guard++;
    }
  }

  if (routeDistMeters > 16000) return null;

  const geo = getRouteGeometry(rt);
  const atTerminus = vIdx <= 1 || Math.abs(vIdx - geo.turnIdx) <= 1 || vIdx >= N - 2;

  const normSpeedKmh = rt?.type === 'trolleybus' ? 19.5 : 21.5;
  const dwellMin = Math.max(0, stepsForward - 1) * 0.25;
  let normEta = Math.round(routeDistMeters / ((normSpeedKmh * 1000) / 60) + dwellMin);
  if (directDist <= 130 && stepsForward <= 1) normEta = 0;

  const liveSpd = typeof dev.spd === 'number' ? dev.spd : 0;
  let effSpeedKmh = normSpeedKmh;
  if (!atTerminus && liveSpd >= 2 && liveSpd < 12) {
    // Повільний рух у заторі поза кінцевою
    const clampedSlow = Math.max(7.8, liveSpd);
    effSpeedKmh = 0.56 * clampedSlow + 0.44 * normSpeedKmh;
  } else if (liveSpd >= 12) {
    const clamped = Math.min(42, liveSpd);
    effSpeedKmh = 0.48 * clamped + 0.52 * normSpeedKmh;
  } else {
    effSpeedKmh = 18.5;
  }

  const travelMin = routeDistMeters / ((effSpeedKmh * 1000) / 60);
  let etaMin = Math.round(travelMin + dwellMin);
  if (directDist <= 130 && stepsForward <= 1) etaMin = 0;

  return {
    eta: Math.max(0, etaMin),
    normEta: Math.max(0, normEta),
    routeDistMeters: Math.round(routeDistMeters),
    stopsBetween: stepsForward,
    vIdx,
    atTerminus
  };
}

function evaluateArrivalAdherence(rt, dev, gpsCalc, dozorEta, finalEta, etaSource, stopId, kyivNow) {
  if (!rt || etaSource === 'terminus') {
    return { delayMin: 0, schedStatus: null, plannedTime: null, expectedTime: null };
  }
  if (gpsCalc?.atTerminus && (dev?.spd || 0) <= 1) {
    return { delayMin: 0, schedStatus: null, plannedTime: null, expectedTime: null };
  }

  let delayMin = 0;
  const normRef = normalizeRefKey(rt.ref);
  const memSched = cachedRozkladSchedules.get(`${rt.type}:${normRef}:default`);

  // 1. Зіставлення з реальним розкладом if.rozklad.in.ua (якщо закешований і знайдено часовий зсув зупинки)
  if (memSched && Array.isArray(memSched.rawStops) && memSched.rawStops.length > 0) {
    const depMins = extractDayDepartureMins(memSched.data, kyivNow.isWeekend);
    if (depMins.length >= 2) {
      const targetStop = (rt.stops || []).find(s => s.id === stopId);
      const tNorm = targetStop ? normText(targetStop.name) : '';
      let stopOffsetMin = null;
      if (tNorm) {
        const hitStop = memSched.rawStops.find(rs => normText(rs.name) === tNorm || (tNorm.length >= 4 && normText(rs.name).includes(tNorm)));
        if (hitStop) {
          const parsedOff = parseInt(String(hitStop.offset || '0').replace(/\D+/g, ''), 10);
          if (Number.isFinite(parsedOff)) stopOffsetMin = parsedOff;
        }
      }
      if (stopOffsetMin != null) {
        const expectedPassMins = kyivNow.totalMins + finalEta;
        let bestDelta = null;
        let minAbs = Infinity;
        for (let i = 0; i < depMins.length; i++) {
          const schedPass = depMins[i] + stopOffsetMin;
          const prevHeadway = i > 0 ? depMins[i] - depMins[i - 1] : 20;
          const nextHeadway = i < depMins.length - 1 ? depMins[i + 1] - depMins[i] : prevHeadway;
          const maxWindow = Math.max(6, Math.min(18, Math.floor(Math.min(prevHeadway, nextHeadway) * 0.62)));
          const delta = expectedPassMins - schedPass;
          if (delta >= -2 && delta <= maxWindow && Math.abs(delta) < minAbs) {
            minAbs = Math.abs(delta);
            bestDelta = delta;
          }
        }
        if (bestDelta != null && bestDelta >= 3) {
          delayMin = Math.round(bestDelta);
        }
      }
    }
  }

  // 2. Зіставлення GPS-руху з нормативним часом та прогнозом DozoR (виявлення заторів на мостах і в центрі)
  if (delayMin < 3 && gpsCalc && gpsCalc.routeDistMeters >= 450) {
    const trafficLag = finalEta - gpsCalc.normEta;
    const dozorLag = (Number.isFinite(dozorEta) && dozorEta > 0) ? (finalEta - dozorEta) : 0;
    const dozorVsNorm = (Number.isFinite(dozorEta) && dozorEta > gpsCalc.normEta + 2 && (dev?.spd ?? 15) <= 13)
      ? Math.round((dozorEta - gpsCalc.normEta) * 0.75)
      : 0;
    const rawLag = Math.max(trafficLag, dozorLag, dozorVsNorm);
    if (rawLag >= 3) delayMin = Math.round(rawLag);
  }

  delayMin = Math.max(0, Math.min(25, delayMin));
  if (delayMin >= 3) {
    return {
      delayMin,
      schedStatus: 'delayed',
      plannedTime: formatKyivClock(kyivNow.totalMins + Math.max(0, finalEta - delayMin)),
      expectedTime: formatKyivClock(kyivNow.totalMins + finalEta)
    };
  }

  const hasVerifiedSource = etaSource === 'gps' || Number.isFinite(dozorEta);
  return {
    delayMin: 0,
    schedStatus: hasVerifiedSource ? 'ontime' : null,
    plannedTime: null,
    expectedTime: null
  };
}

function evaluateRouteScheduleAdherence(rt, activeVehicles, schedule) {
  const vehicles = Array.isArray(activeVehicles) ? activeVehicles : [];
  if (!vehicles.length) return null;
  const kyivNow = getKyivTimeInfo();
  const depMins = extractDayDepartureMins(schedule, kyivNow.isWeekend);
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  const geo = rt ? getRouteGeometry(rt) : { turnIdx: 0 };
  const normSpeedKmh = rt?.type === 'trolleybus' ? 19.5 : 21.5;

  let maxDelay = 0;
  let delayedCount = 0;
  let evaluatedCount = 0;

  for (const v of vehicles) {
    let vDelay = 0;
    if (v.atTerminus && (v.spd || 0) <= 1) {
      v.delayMin = 0;
      v.schedStatus = 'terminus';
      continue;
    }

    evaluatedCount++;
    const proj = (rt && stops.length >= 2 && typeof v.lat === 'number' && typeof v.lon === 'number')
      ? projectVehicleOnRoute(rt, v)
      : null;

    // Оцінка пройденого часу від початкової кінцевої поточного напрямку
    if (proj && depMins.length >= 2) {
      const originIdx = proj.vIdx >= geo.turnIdx ? geo.turnIdx : 0;
      let distFromOrigin = 0;
      for (let i = originIdx; i < proj.vIdx && i < stops.length - 1; i++) {
        distFromOrigin += haversineMeters(stops[i].lat, stops[i].lon, stops[i + 1].lat, stops[i + 1].lon);
      }
      const stepsFromOrigin = Math.max(0, proj.vIdx - originIdx);
      const normElapsedMin = distFromOrigin / ((normSpeedKmh * 1000) / 60) + stepsFromOrigin * 0.25;
      // Перевіряємо тільки на основній ділянці маршруту (> 600 м від кінцевої), де графік інформативний
      if (distFromOrigin >= 600 && originIdx === 0) {
        const impliedDep = kyivNow.totalMins - normElapsedMin;
        for (let i = depMins.length - 1; i >= 0; i--) {
          const schedDep = depMins[i];
          if (schedDep <= impliedDep + 2) {
            const nextHw = i < depMins.length - 1 ? (depMins[i + 1] - schedDep) : 20;
            const delta = Math.round(impliedDep - schedDep);
            if (nextHw >= 10 && delta >= 3 && delta <= Math.min(18, Math.floor(nextHw * 0.58))) {
              vDelay = delta;
            }
            break;
          }
        }
      }
    }

    // Додаткова ознака затору: машина повільно тягнеться поза кінцевою і поза зупинкою
    if (vDelay < 3 && !v.atTerminus && (v.staleMin || 0) < 2 && typeof v.spd === 'number' && v.spd >= 2 && v.spd <= 8) {
      const farFromStop = !proj || proj.distToNearestStop > 55;
      if (farFromStop) vDelay = 3;
    }

    vDelay = Math.max(0, Math.min(20, vDelay));
    v.delayMin = vDelay;
    v.schedStatus = vDelay >= 3 ? 'delayed' : 'ontime';
    if (vDelay >= 3) {
      delayedCount++;
      if (vDelay > maxDelay) maxDelay = vDelay;
    }
  }

  if (evaluatedCount === 0 && vehicles.length > 0) {
    return { status: 'ontime', delayMin: 0, delayedCount: 0, activeCount: vehicles.length };
  }
  if (maxDelay >= 3) {
    return { status: 'delayed', delayMin: maxDelay, delayedCount, activeCount: vehicles.length };
  }
  return { status: 'ontime', delayMin: 0, delayedCount: 0, activeCount: vehicles.length };
}

function resolveArrivalDirection(rt, stopId, dev = null) {
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (stops.length < 2) return cleanTerminusLabel(rt?.title || '');

  const geo = getRouteGeometry(rt);
  const idx = stops.findIndex(s => s.id === stopId);

  if (idx !== -1) {
    if (geo.isLoop) {
      // 0 .. turnIdx-1 -> їде до turnLabel; turnIdx .. N-1 -> їде до startLabel
      const dest = idx < geo.turnIdx ? geo.turnLabel : geo.startLabel;
      if (dest) return `→ ${dest}`;
    } else {
      if (dev) {
        const proj = projectVehicleOnRoute(rt, dev);
        if (proj) {
          const dest = proj.vIdx <= idx ? geo.turnLabel : geo.startLabel;
          if (dest) return `→ ${dest}`;
        }
      }
      if (geo.turnLabel) return `→ ${geo.turnLabel}`;
    }
  }

  if (dev) {
    const proj = projectVehicleOnRoute(rt, dev);
    if (proj) {
      const dest = proj.vIdx < geo.turnIdx ? geo.turnLabel : geo.startLabel;
      if (dest) return `→ ${dest}`;
    }
  }

  return cleanTerminusLabel(rt.title || '');
}

function detectVehicleAc(dev) {
  if (!dev || typeof dev !== 'object') return false;
  // Тільки достовірні прапорці кондиціонеру з API DozoR (без вгадування за діапазонами бортових номерів)
  const boolKeys = ['snf', 'ac', 'cnd', 'cond', 'clm', 'air', 'airCond', 'airConditioner', 'climate', 'hasAc', 'hasAC'];
  for (const k of boolKeys) {
    if (!(k in dev) || dev[k] == null) continue;
    const val = dev[k];
    if (val === true || val === 1 || val === '1' || val === 'true' || val === 'yes') return true;
    if (val === false || val === 0 || val === '0' || val === 'false' || val === 'no') return false;
  }
  const extraFields = [dev.inf, dev.opt, dev.opts, dev.eq, dev.fl, dev.tags, dev.attrs, dev.info, dev.meta, dev.props];
  for (const field of extraFields) {
    if (!field) continue;
    const str = typeof field === 'object' ? JSON.stringify(field) : String(field);
    if (/(?:^|[\s,;|{"'])(ac|cnd|cond|climate|кондиц|клімат)(?:$|[\s,;|}"':]|\w*)/i.test(str) || str.includes('❄')) {
      return true;
    }
  }
  return false;
}

const vehicleSignalTracker = new Map();

function checkIsAtRouteTerminus(rt, vLat, vLon) {
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  if (stops.length < 2 || typeof vLat !== 'number' || typeof vLon !== 'number') return false;
  const geo = getRouteGeometry(rt);
  const candidateIdxs = [0, stops.length - 1, geo.turnIdx, Math.max(0, geo.turnIdx - 1), Math.min(stops.length - 1, geo.turnIdx + 1)];
  for (const idx of candidateIdxs) {
    const st = stops[idx];
    if (st && haversineMeters(vLat, vLon, st.lat, st.lon) <= 220) return true;
  }
  return false;
}

function extractDozorPacketAgeSec(dev, nowMs) {
  const rawTs = dev?.tm ?? dev?.ts ?? dev?.dt ?? dev?.upd ?? dev?.loc?.tm ?? dev?.loc?.ts ?? null;
  if (rawTs == null) return null;
  let tsMs = null;
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    tsMs = rawTs > 1e12 ? rawTs : (rawTs > 1e9 ? rawTs * 1000 : null);
  } else if (typeof rawTs === 'string' && rawTs.trim()) {
    const num = Number(rawTs);
    if (Number.isFinite(num) && num > 1e9) tsMs = num > 1e12 ? num : num * 1000;
    else {
      const parsed = Date.parse(rawTs);
      if (Number.isFinite(parsed)) tsMs = parsed;
    }
  }
  if (!tsMs) return null;
  const diffSec = Math.floor((nowMs - tsMs) / 1000);
  if (diffSec < -30 || diffSec > 14400) return null;
  return Math.max(0, diffSec);
}

function checkDepotOrOffRouteParked(rt, vLat, vLon, spd) {
  if (typeof vLat !== 'number' || typeof vLon !== 'number') return { inDepot: false, offRouteParked: false };
  const stops = Array.isArray(rt?.stops) ? rt.stops : [];
  let minStopDist = Infinity;
  for (let i = 0; i < stops.length; i++) {
    const d = haversineMeters(vLat, vLon, stops[i].lat, stops[i].lon);
    if (d < minStopDist) minStopDist = d;
    if (minStopDist <= 80) break;
  }

  // Закрита територія депо КП «ЕАТ» (вул. Тролейбусна, 40): поза вуличними зупинками (> 95 м) при низькій швидкості
  const inEatDepotBox = vLat >= 48.9424 && vLat <= 48.9466 && vLon >= 24.6988 && vLon <= 24.7052;
  const inDepot = inEatDepotBox && (spd || 0) <= 4 && minStopDist > 95;

  // Стоянка в гаражі / відстійнику осторонь маршруту (> 320 м від будь-якої зупинки маршруту при spd <= 1)
  const offRouteParked = stops.length >= 2 && (spd || 0) <= 1 && minStopDist > 320;
  return { inDepot, offRouteParked };
}

function shouldHideInactiveVehicle(fm, spd, kyivNow) {
  if (!fm) return false;
  if (fm.inDepot || fm.offRouteParked) return true;
  if ((fm.staleMin || 0) >= 8) return true;

  const nowM = kyivNow ? kyivNow.totalMins : getKyivTimeInfo().totalMins;
  // Нічне вікно 23:10 – 05:20: приховуємо всі нічні трекери в парку/відстої
  if (isNightCurfewWindow(nowM)) {
    if (nowM >= (23 * 60 + 20) || nowM < (5 * 60 + 15)) return true;
    if ((spd || 0) < 6 || (fm.staleMin || 0) >= 1) return true;
  }
  // Пізній вечір 22:35 – 23:10: приховуємо машини, що вже завершили зміну і стоять без руху
  if (nowM >= (22 * 60 + 35)) {
    if ((spd || 0) <= 1 && (fm.atTerminus || (fm.immobileSec || 0) >= 90 || (fm.staleMin || 0) >= 2)) return true;
    if ((fm.staleMin || 0) >= 2) return true;
  }
  return false;
}

function evaluateVehicleFreshness(rt, dev, vLat, vLon, board) {
  const now = Date.now();
  const atTerminus = checkIsAtRouteTerminus(rt, vLat, vLon);
  const spd = typeof dev?.spd === 'number' ? dev.spd : 0;
  const pktAgeSec = extractDozorPacketAgeSec(dev, now);
  const parkMeta = checkDepotOrOffRouteParked(rt, vLat, vLon, spd);

  let immobileSec = 0;
  if (board && typeof vLat === 'number' && typeof vLon === 'number') {
    const prev = vehicleSignalTracker.get(board);
    if (!prev) {
      vehicleSignalTracker.set(board, { lat: vLat, lon: vLon, lastMovedAt: now });
    } else {
      const moved = haversineMeters(prev.lat, prev.lon, vLat, vLon);
      if (moved > 6 || spd >= 3) {
        prev.lat = vLat;
        prev.lon = vLon;
        prev.lastMovedAt = now;
      } else {
        immobileSec = Math.max(0, Math.floor((now - prev.lastMovedAt) / 1000));
      }
    }
  }

  if (vehicleSignalTracker.size > 450) {
    for (const [k, val] of vehicleSignalTracker.entries()) {
      if (now - val.lastMovedAt > 45 * 60 * 1000) vehicleSignalTracker.delete(k);
    }
  }

  let signalAgeSec = 0;
  if (pktAgeSec != null && pktAgeSec >= 120) {
    signalAgeSec = pktAgeSec;
  } else if (!atTerminus && immobileSec >= 120) {
    signalAgeSec = immobileSec;
  }
  const staleMin = signalAgeSec >= 120 ? Math.floor(signalAgeSec / 60) : 0;
  return {
    atTerminus,
    signalAgeSec,
    staleMin,
    immobileSec,
    inDepot: parkMeta.inDepot,
    offRouteParked: parkMeta.offRouteParked
  };
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
    try {
      const url = new URL(request.url);
      const action = url.searchParams.get('action') || '';
      const stopIdParam = url.searchParams.get('stopId');
      const routeIdParam = url.searchParams.get('routeId');
      const latParam = parseFloat(url.searchParams.get('lat'));
      const lonParam = parseFloat(url.searchParams.get('lon'));

      if (action === 'schedule') {
        let groupedStops = [];
        try { groupedStops = (await getMunicipalCatalog()).groupedStops; } catch {}
        const schedule = await getRouteScheduleFromRozklad(
          url.searchParams.get('type') || 'trolleybus',
          url.searchParams.get('ref') || '',
          url.searchParams.get('path') || '',
          groupedStops
        );
        return new Response(JSON.stringify({ ok: true, schedule }), { headers: CORS_HEADERS });
      }

      const catalog = await getMunicipalCatalog();

      if (false) {
        const schedule = await getRouteScheduleFromRozklad(
          url.searchParams.get('type') || 'trolleybus',
          url.searchParams.get('ref') || '',
          url.searchParams.get('path') || '',
          catalog.groupedStops
        );
        return new Response(JSON.stringify({ ok: true, schedule }), { headers: CORS_HEADERS });
      }

      if (action === 'debug_dev') {
        const cookie = await ensureCookie(false);
        const sampleIds = catalog.allDozorIds.slice(0, 6);
        const groups = await fetchDevicesBatch(cookie, sampleIds);
        const sample = [];
        for (const grp of groups) {
          for (const d of (grp.dvs || [])) {
            sample.push(d);
            if (sample.length >= 4) break;
          }
          if (sample.length >= 4) break;
        }
        return new Response(JSON.stringify({ ok: true, sample }), { headers: CORS_HEADERS });
      }

      if (action === 'live') {
        const rIdsParam = (url.searchParams.get('rIds') || '').trim();
        const hasCoord = Number.isFinite(latParam) && Number.isFinite(lonParam);

        const liveKyivNow = getKyivTimeInfo();
        const buildLiveVehiclesFromGroups = groupList => {
          const out = [];
          for (const grp of groupList) {
            const rId = grp.rId ?? grp.aId ?? grp.id;
            const rt = catalog.routes.get(String(rId));
            if (!rt) continue;
            for (const dev of (grp.dvs || [])) {
              const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat;
              const vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng;
              if (typeof vLat !== 'number' || typeof vLon !== 'number') continue;
              const gNb = String(dev.gNb || dev.bNb || '').trim();
              const board = extractBoardNumber(gNb);
              if (!board) continue;
              const freshMeta = evaluateVehicleFreshness(rt, dev, vLat, vLon, board);
              const devSpd = typeof dev.spd === 'number' ? dev.spd : 0;
              if (shouldHideInactiveVehicle(freshMeta, devSpd, liveKyivNow)) continue;
              const liveDev = {
                id: dev.id,
                rId: Number(rId) || rId,
                board,
                plate: gNb,
                route: rt.ref,
                type: rt.type,
                title: rt.title,
                lat: vLat,
                lon: vLon,
                dist: null,
                spd: typeof dev.spd === 'number' ? dev.spd : 0,
                azi: typeof dev.azi === 'number' ? dev.azi : null,
                atTerminus: freshMeta.atTerminus,
                signalAgeSec: freshMeta.signalAgeSec,
                staleMin: freshMeta.staleMin,
                hasAc: detectVehicleAc(dev)
              };
              liveDev.dirLabel = resolveArrivalDirection(rt, null, liveDev);
              out.push(liveDev);
            }
          }
          return out;
        };

        // Точковий режим: опитуємо в DozoR лише 1–16 потрібних маршрутів одним швидким запитом (як офіційний DozoR)
        if (rIdsParam) {
          const requestedIds = Array.from(new Set(
            rIdsParam.split(',').map(s => s.trim()).filter(s => /^\d+$/.test(s) && catalog.routes.has(s))
          )).slice(0, 16);

          if (requestedIds.length > 0) {
            const cacheKey = requestedIds.slice().sort().join(',');
            const cachedHit = cachedTargetedLive.get(cacheKey);
            let targetedVehicles = null;

            if (cachedHit && Date.now() < cachedHit.exp) {
              targetedVehicles = cachedHit.vehicles;
            } else {
              try {
                const cookie = await ensureCookie(false);
                const resEx = await fetchDevicesBatchEx(cookie, requestedIds, true);
                if (resEx.ok) {
                  targetedVehicles = buildLiveVehiclesFromGroups(resEx.data);
                  cachedTargetedLive.set(cacheKey, { vehicles: targetedVehicles, exp: Date.now() + 2500 });
                  if (cachedTargetedLive.size > 40) {
                    const nowTs = Date.now();
                    for (const [k, val] of cachedTargetedLive.entries()) {
                      if (nowTs >= val.exp + 15000) cachedTargetedLive.delete(k);
                    }
                  }
                } else if (cachedHit) {
                  targetedVehicles = cachedHit.vehicles;
                }
              } catch {
                if (cachedHit) targetedVehicles = cachedHit.vehicles;
              }
            }

            if (Array.isArray(targetedVehicles)) {
              const outVehicles = hasCoord
                ? targetedVehicles.map(v => ({ ...v, dist: haversineMeters(latParam, lonParam, v.lat, v.lon) }))
                : targetedVehicles;
              return new Response(JSON.stringify({ ok: true, targeted: true, rIds: requestedIds, vehicles: outVehicles }), { headers: CORS_HEADERS });
            }
          }
        }

        // Загальноміський режим: короткий кеш 3.5 с + захист від зникнення бортів при таймауті окремого пакета
        let baseVehicles = cachedLiveVehicles;
        if (!baseVehicles || Date.now() >= cachedLiveExp) {
          try {
            const cookie = await ensureCookie(false);
            const ids = catalog.allDozorIds;
            const chunks = [];
            for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
            const batchResults = await Promise.all(chunks.map(ch => fetchDevicesBatchEx(cookie, ch, false)));
            const fresh = [];
            const prevAgeMs = Date.now() - cachedLiveUpdatedAt;
            const canReuseFailedChunk = Array.isArray(cachedLiveVehicles) && prevAgeMs < 35000;
            let anyChunkOk = false;

            batchResults.forEach((resEx, idx) => {
              if (resEx.ok) {
                anyChunkOk = true;
                fresh.push(...buildLiveVehiclesFromGroups(resEx.data));
              } else if (canReuseFailedChunk) {
                const failedSet = new Set(chunks[idx].map(String));
                for (const pv of cachedLiveVehicles) {
                  if (failedSet.has(String(pv.rId))) fresh.push(pv);
                }
              }
            });

            if (anyChunkOk || !cachedLiveVehicles) {
              baseVehicles = fresh;
              cachedLiveVehicles = fresh;
              cachedLiveUpdatedAt = Date.now();
              cachedLiveExp = Date.now() + 3500;
            }
          } catch {
            baseVehicles = cachedLiveVehicles || [];
          }
        }
        const allVehicles = hasCoord
          ? baseVehicles.map(v => ({ ...v, dist: haversineMeters(latParam, lonParam, v.lat, v.lon) }))
          : baseVehicles;
        return new Response(JSON.stringify({ ok: true, targeted: false, vehicles: allVehicles }), { headers: CORS_HEADERS });
      }

      if (action === 'routes') {
        return new Response(JSON.stringify({ ok: true, routes: await buildMergedRoutesList(catalog) }), { headers: CORS_HEADERS });
      }

      if (action === 'route' && routeIdParam) {
        const schedPath = url.searchParams.get('schedPath') || '';
        if (routeIdParam.startsWith('roz:')) {
          const parts = routeIdParam.split(':');
          const vType = parts[1] || 'bus', vRef = normalizeRefKey(parts.slice(2).join(':'));
          const baseNum = String(parseInt(vRef, 10));
          let baseDozorRoute = null;
          for (const r of catalog.routes.values()) if (r.type === vType && normalizeRefKey(r.ref) === baseNum) { baseDozorRoute = r; break; }
          const cookie = await ensureCookie(false);
          const [rawGroups, schedule] = await Promise.all([
            baseDozorRoute ? fetchDevicesBatch(cookie, [baseDozorRoute.dozorId]) : Promise.resolve([]),
            getRouteScheduleFromRozklad(vType, vRef, schedPath, catalog.groupedStops)
          ]);
          const kyivRouteNow = getKyivTimeInfo();
          const rozDeps = extractDayDepartureMins(schedule, kyivRouteNow.isWeekend);
          const rozLastDep = rozDeps.length ? rozDeps[rozDeps.length - 1] : null;
          const rozServiceEnded = isNightCurfewWindow(kyivRouteNow.totalMins) || (rozLastDep != null && kyivRouteNow.totalMins > rozLastDep + 52);
          const activeVehicles = [];
          for (const grp of rawGroups) {
            for (const dev of (grp.dvs || [])) {
              const gNb = String(dev.gNb || dev.bNb || '').trim(), board = extractBoardNumber(gNb);
              const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat, vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng;
              const vSpd = typeof dev.spd === 'number' ? dev.spd : 0;
              if (!board) continue;
              const fm = baseDozorRoute ? evaluateVehicleFreshness(baseDozorRoute, dev, vLat, vLon, board) : { atTerminus: false, signalAgeSec: 0, staleMin: 0, immobileSec: 0, inDepot: false, offRouteParked: false };
              if (shouldHideInactiveVehicle(fm, vSpd, kyivRouteNow)) continue;
              if (rozServiceEnded && vSpd < 5) continue;
              if (rozLastDep != null && kyivRouteNow.totalMins > rozLastDep + 15 && fm.atTerminus && vSpd <= 1) continue;
              const av = { board, plate: gNb, lat: vLat ?? null, lon: vLon ?? null, spd: vSpd, azi: typeof dev.azi === 'number' ? dev.azi : null, atTerminus: fm.atTerminus, signalAgeSec: fm.signalAgeSec, staleMin: fm.staleMin, hasAc: detectVehicleAc(dev) };
              av.dirLabel = baseDozorRoute ? resolveArrivalDirection(baseDozorRoute, null, av) : '';
              activeVehicles.push(av);
            }
          }
          let title = vRef === '41(В)' ? 'Міське кладовище — м-н "Каскад"' : vRef === '55*' ? 'АС-2 — с. Драгомирчани — Міське кладовище (вихідні дні)' : `Маршрут №${vRef}`;
          try { const idx = await getRozkladRouteIndex(); const hit = idx.byTypeAndRef.get(`${vType}:${vRef}`) || idx.byRefOnly.get(vRef); if (hit?.title) title = decodeHtmlEntities(hit.title); } catch {}
          const adherence = evaluateRouteScheduleAdherence(baseDozorRoute, activeVehicles, schedule);
          const rozPathPts = baseDozorRoute ? await getStreetAccurateSegments(baseDozorRoute) : [];
          return new Response(JSON.stringify({ ok: true, route: { id: routeIdParam, dozorId: baseDozorRoute ? baseDozorRoute.dozorId : null, ref: vRef, type: vType, title, stops: baseDozorRoute ? baseDozorRoute.stops : [], pathPts: rozPathPts, vehicles: activeVehicles, serviceEnded: rozServiceEnded && activeVehicles.length === 0, adherence, schedule } }), { headers: CORS_HEADERS });
        }

        const rt = catalog.routes.get(String(routeIdParam));
        if (!rt) return new Response(JSON.stringify({ ok: false, error: 'Маршрут не знайдено' }), { status: 404, headers: CORS_HEADERS });
        const cookie = await ensureCookie(false);
        const [rawGroups, schedule] = await Promise.all([
          fetchDevicesBatch(cookie, [rt.dozorId]),
          getRouteScheduleFromRozklad(rt.type, rt.ref, schedPath, catalog.groupedStops)
        ]);
        const kyivRouteNow = getKyivTimeInfo();
        const regDeps = extractDayDepartureMins(schedule, kyivRouteNow.isWeekend);
        const regLastDep = regDeps.length ? regDeps[regDeps.length - 1] : null;
        const regServiceEnded = isNightCurfewWindow(kyivRouteNow.totalMins) || (regLastDep != null && kyivRouteNow.totalMins > regLastDep + 52);
        const activeVehicles = [];
        for (const grp of rawGroups) {
          for (const dev of (grp.dvs || [])) {
            const gNb = String(dev.gNb || dev.bNb || '').trim(), board = extractBoardNumber(gNb);
            const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat, vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng;
            const vSpd = typeof dev.spd === 'number' ? dev.spd : 0;
            if (!board) continue;
            const fm = evaluateVehicleFreshness(rt, dev, vLat, vLon, board);
            if (shouldHideInactiveVehicle(fm, vSpd, kyivRouteNow)) continue;
            if (regServiceEnded && vSpd < 5) continue;
            if (regLastDep != null && kyivRouteNow.totalMins > regLastDep + 15 && fm.atTerminus && vSpd <= 1) continue;
            const av = { board, plate: gNb, lat: vLat ?? null, lon: vLon ?? null, spd: vSpd, azi: typeof dev.azi === 'number' ? dev.azi : null, atTerminus: fm.atTerminus, signalAgeSec: fm.signalAgeSec, staleMin: fm.staleMin, hasAc: detectVehicleAc(dev) };
            av.dirLabel = resolveArrivalDirection(rt, null, av);
            activeVehicles.push(av);
          }
        }
        const seenStopNames = new Set(), uniqueStops = [];
        for (const s of rt.stops) { const k = normText(s.name); if (!s.name || seenStopNames.has(k)) continue; seenStopNames.add(k); uniqueStops.push({ id: s.id, name: s.name, lat: s.lat, lon: s.lon }); }
        const adherence = evaluateRouteScheduleAdherence(rt, activeVehicles, schedule);
        const pathPts = await getStreetAccurateSegments(rt);
        return new Response(JSON.stringify({ ok: true, route: { id: rt.id, dozorId: rt.dozorId, ref: rt.ref, type: rt.type, title: rt.title, stops: uniqueStops, pathPts, vehicles: activeVehicles, serviceEnded: regServiceEnded && activeVehicles.length === 0, adherence, schedule } }), { headers: CORS_HEADERS });
      }

      if (action === 'all_stops') {
        const dedupedPlatforms = [];
        for (const st of catalog.stops) {
          if (!st.name || typeof st.lat !== 'number' || typeof st.lon !== 'number') continue;
          const dup = dedupedPlatforms.find(p => p.norm === st.norm && haversineMeters(p.lat, p.lon, st.lat, st.lon) <= 18);
          if (dup) {
            for (const rt of st.routes) {
              if (!dup.routes.some(x => x.key === rt.key)) dup.routes.push(rt);
            }
          } else {
            dedupedPlatforms.push({
              id: st.id,
              name: st.name,
              norm: st.norm,
              lat: Number(st.lat.toFixed(5)),
              lon: Number(st.lon.toFixed(5)),
              routes: [...st.routes]
            });
          }
        }
        const allOut = dedupedPlatforms.map(st => ({
          id: st.id,
          name: st.name,
          lat: st.lat,
          lon: st.lon,
          routes: st.routes
            .slice()
            .sort((a, b) => (a.type === b.type ? (parseInt(a.ref, 10) || 0) - (parseInt(b.ref, 10) || 0) : a.type === 'trolleybus' ? -1 : 1))
            .map(r => ({ type: r.type, ref: r.ref }))
        }));
        return new Response(JSON.stringify({ ok: true, stops: allOut }), { headers: CORS_HEADERS });
      }

      if (action === 'stops') {
        const q = normText(url.searchParams.get('q') || ''), hasCoords = Number.isFinite(latParam) && Number.isFinite(lonParam);
        let matches = catalog.groupedStops;
        if (q) {
          const tokens = q.split(' ').filter(Boolean);
          matches = matches.filter(st => tokens.every(t => st.norm.includes(t))).sort((a, b) => { const d = (a.norm.startsWith(q) ? 0 : 1) - (b.norm.startsWith(q) ? 0 : 1); return d || (b.routes.length - a.routes.length); });
        } else if (hasCoords) matches = [...matches].sort((a, b) => haversineMeters(latParam, lonParam, a.lat, a.lon) - haversineMeters(latParam, lonParam, b.lat, b.lon));
        else matches = [...matches].sort((a, b) => b.routes.length - a.routes.length);
        const out = matches.slice(0, 18).map(st => ({ id: st.id, name: st.name, lat: Number(st.lat.toFixed(5)), lon: Number(st.lon.toFixed(5)), dist: hasCoords ? haversineMeters(latParam, lonParam, st.lat, st.lon) : null, routes: st.routes.slice().sort((a, b) => (a.type === b.type ? Number(a.ref) - Number(b.ref) : a.type === 'trolleybus' ? -1 : 1)).map(r => ({ type: r.type, ref: r.ref })) }));
        return new Response(JSON.stringify({ ok: true, stops: out }), { headers: CORS_HEADERS });
      }

      let lat = latParam, lon = lonParam, manualStop = null;
      if (stopIdParam) {
        const found = catalog.stopsById.get(parseInt(stopIdParam, 10));
        if (!found) return new Response(JSON.stringify({ ok: false, error: 'Зупинку не знайдено' }), { status: 404, headers: CORS_HEADERS });
        manualStop = found; lat = found.lat; lon = found.lon;
      }
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return new Response(JSON.stringify({ ok: false, error: 'Передайте ?lat=...&lon=... або ?stopId=... або ?action=routes' }), { status: 400, headers: CORS_HEADERS });

      const radius = Math.min(1500, Math.max(80, parseInt(url.searchParams.get('r') || '550', 10)));
      const userHdg = parseFloat(url.searchParams.get('hdg')), userSpd = parseFloat(url.searchParams.get('spd'));
      const cookie = await ensureCookie(false);
      let nearestStop = null, stopIdsForBoard = [], candidateIds = [];

      if (manualStop) {
        const grp = catalog.groupedStops.find(g => g.norm === manualStop.norm);
        stopIdsForBoard.push(...(grp ? grp.ids : [manualStop.id]));
        nearestStop = { id: manualStop.id, name: manualStop.name, lat: manualStop.lat, lon: manualStop.lon, dist: (Number.isFinite(latParam) && Number.isFinite(lonParam)) ? haversineMeters(latParam, lonParam, manualStop.lat, manualStop.lon) : null, manual: true };
        const routeSet = new Set();
        for (const rt of (grp ? grp.routes : manualStop.routes)) routeSet.add(rt.id);
        candidateIds = Array.from(routeSet);
      } else {
        const stopsWithDist = catalog.stops.map(st => ({ ...st, dist: haversineMeters(lat, lon, st.lat, st.lon) })).sort((a, b) => a.dist - b.dist);
        const topStop = stopsWithDist[0] || null;
        if (topStop && topStop.dist <= 450) {
          nearestStop = { id: topStop.id, name: topStop.name, lat: topStop.lat, lon: topStop.lon, dist: topStop.dist, manual: false };
          stopIdsForBoard.push(topStop.id);
          for (const s of stopsWithDist.slice(1, 5)) if (s.dist <= topStop.dist + 55 && s.norm === topStop.norm) stopIdsForBoard.push(s.id);
        }
        for (const rt of catalog.routes.values()) if (rt.stops.some(s => haversineMeters(lat, lon, s.lat, s.lon) <= 650)) candidateIds.push(rt.dozorId);
      }

      if (!candidateIds.length) candidateIds = catalog.allDozorIds;
      const chunks = [];
      for (let i = 0; i < candidateIds.length; i += 5) chunks.push(candidateIds.slice(i, i + 5));
      const [batchResults, rawArrivals] = await Promise.all([Promise.all(chunks.map(ch => fetchDevicesBatch(cookie, ch))), fetchStopArrivalsByStop(cookie, stopIdsForBoard)]);

      const kyivNow = getKyivTimeInfo();
      const vehicles = [], deviceById = new Map(), routeDevicesMap = new Map();

      for (const groupList of batchResults) {
        for (const grp of groupList) {
          const rId = grp.rId ?? grp.aId ?? grp.id, rt = catalog.routes.get(String(rId));
          if (!rt) continue;
          for (const dev of (grp.dvs || [])) {
            const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat, vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng;
            if (typeof vLat !== 'number' || typeof vLon !== 'number') continue;
            const dist = haversineMeters(lat, lon, vLat, vLon), gNb = String(dev.gNb || dev.bNb || '').trim(), board = extractBoardNumber(gNb);
            if (!board) continue;
            const fm = evaluateVehicleFreshness(rt, dev, vLat, vLon, board);
            const vSpd = typeof dev.spd === 'number' ? dev.spd : 0;
            if (shouldHideInactiveVehicle(fm, vSpd, kyivNow)) continue;

            const vObj = {
              id: dev.id,
              rId,
              board,
              plate: gNb,
              route: rt.ref,
              type: rt.type,
              title: rt.title,
              lat: vLat,
              lon: vLon,
              dist,
              spd: vSpd,
              azi: typeof dev.azi === 'number' ? dev.azi : null,
              atTerminus: fm.atTerminus,
              signalAgeSec: fm.signalAgeSec,
              staleMin: fm.staleMin,
              immobileSec: fm.immobileSec,
              hasAc: detectVehicleAc(dev)
            };
            vObj.dirLabel = resolveArrivalDirection(rt, null, vObj);
            if (dev.id != null) deviceById.set(dev.id, vObj);
            const rKeyStr = String(rId);
            if (!routeDevicesMap.has(rKeyStr)) routeDevicesMap.set(rKeyStr, []);
            routeDevicesMap.get(rKeyStr).push(vObj);

            if (dist > radius) continue;
            let rankDist = dist;
            if (!manualStop && Number.isFinite(userHdg) && userSpd > 2.2 && vObj.azi !== null && angleDiff(userHdg, vObj.azi) > 110) rankDist += 120;
            vehicles.push({ ...vObj, rankDist });
          }
        }
      }
      vehicles.sort((a, b) => a.rankDist - b.rankDist);

      const arrivals = [], seenBoardStop = new Set(), seenFallback = new Set();
      const targetStopNorm = nearestStop?.name ? normText(nearestStop.name) : '';

      // У вечірній/нічний/ранковий час (21:10 – 06:30) підвантажуємо й кешуємо реальні вікна курсування маршрутів цієї зупинки з if.rozklad.in.ua
      const needStrictScheduleCheck = kyivNow.totalMins >= (21 * 60 + 10) || kyivNow.totalMins < (6 * 60 + 30);
      const activeCandidateRouteIds = new Set();
      for (const item of rawArrivals) {
        const rId = item.rId ?? item.aId;
        if (rId != null) activeCandidateRouteIds.add(String(rId));
      }
      for (const rIdStr of routeDevicesMap.keys()) activeCandidateRouteIds.add(rIdStr);

      const routeWindowsMap = new Map();
      if (!isNightCurfewWindow(kyivNow.totalMins) && activeCandidateRouteIds.size > 0) {
        const rList = Array.from(activeCandidateRouteIds).map(id => catalog.routes.get(id)).filter(Boolean).slice(0, 10);
        await Promise.all(rList.map(async rt => {
          const win = await getRouteOperatingWindow(rt, kyivNow.isWeekend, needStrictScheduleCheck);
          if (win) routeWindowsMap.set(String(rt.id), win);
        }));
      }

      if (!isNightCurfewWindow(kyivNow.totalMins)) {
        // 1. Обробляємо прогнози DozoR t=3 з обов'язковою перевіркою живого борту та годин роботи маршруту
        for (const item of rawArrivals) {
          const rId = item.rId ?? item.aId, rIdStr = String(rId), rt = catalog.routes.get(rIdStr);
          if (!rt) continue;
          const dozorEta = parseInt(item.t, 10);
          if (!Number.isFinite(dozorEta) || dozorEta < 0 || dozorEta > 75) continue;

          let dev = null;
          let gpsCalc = null;

          if (item.dId != null) {
            dev = deviceById.get(item.dId) || null;
            // Якщо dId вказував на відфільтрований борт із депо/відстою — ігноруємо цей фантомний рейс!
            if (!dev) continue;
            gpsCalc = computeLiveGpsEta(rt, dev, item._stopId);
          } else {
            const rDevs = routeDevicesMap.get(rIdStr) || [];
            // Якщо на всьому маршруті немає жодного живого борту, не показуємо статичні «привиди» t=3 без dId
            if (!rDevs.length) continue;
            let bestDiff = Infinity;
            for (const cand of rDevs) {
              const cCalc = computeLiveGpsEta(rt, cand, item._stopId);
              if (!cCalc) continue;
              const diff = Math.abs(cCalc.eta - dozorEta);
              if (diff <= 22 && diff < bestDiff) {
                bestDiff = diff;
                dev = cand;
                gpsCalc = cCalc;
              }
            }
            // Без підтвердженого борту, що реально їде до цієї зупинки, у вечірній/нічний час статичний слот t=3 відкидаємо
            if (!dev && needStrictScheduleCheck) continue;
          }

          if (dev) {
            if ((dev.staleMin || 0) >= 4) continue;
            // Якщо борт уже проїхав зупинку або стоїть осторонь траси (gpsCalc === null), не прив'язуємо його до прогнозу
            if (!gpsCalc) continue;
            // Борт, який стоїть на кінцевій без руху понад 18 хв — на перерві або завершив зміну
            if (gpsCalc.atTerminus && (dev.spd || 0) <= 1 && (dev.immobileSec || 0) >= 18 * 60) continue;
          }

          const dirLabel = resolveArrivalDirection(rt, item._stopId, dev);
          let finalEta = dozorEta;
          let etaSource = 'dozor';
          let routeDist = dev?.dist ?? null;

          if (gpsCalc && dev) {
            routeDist = gpsCalc.routeDistMeters;
            const stationaryAtTerminus = (dev.spd || 0) <= 1 && gpsCalc.atTerminus;
            if (stationaryAtTerminus) {
              finalEta = Math.max(dozorEta, gpsCalc.eta + 2);
              etaSource = 'terminus';
            } else if ((dev.spd || 0) <= 1 && (dev.staleMin || 0) >= 2) {
              // Стоїть поза кінцевою понад 2 хв — не видаємо за активний GPS-рух
              continue;
            } else {
              finalEta = gpsCalc.eta;
              etaSource = 'gps';
            }
          }

          const win = routeWindowsMap.get(rIdStr) || null;
          if (!isArrivalWithinOperatingHours(rt, win, targetStopNorm, finalEta, dev, gpsCalc, kyivNow)) {
            continue;
          }

          const bKey = dev?.board ? `${rIdStr}:${item._stopId}:${dev.board}` : '';
          const fKey = `${rIdStr}:${item._stopId}:${finalEta}`;
          if (bKey && seenBoardStop.has(bKey)) continue;
          if (!bKey && seenFallback.has(fKey)) continue;
          if (bKey) seenBoardStop.add(bKey);
          else seenFallback.add(fKey);

          const adh1 = evaluateArrivalAdherence(rt, dev, gpsCalc, dozorEta, finalEta, etaSource, item._stopId, kyivNow);
          arrivals.push({
            rId: rIdStr,
            route: rt.ref,
            type: rt.type,
            title: dirLabel || rt.title,
            fullTitle: rt.title,
            stopId: item._stopId,
            dirLabel,
            eta: finalEta,
            dozorEta,
            etaSource,
            delayMin: adh1.delayMin,
            schedStatus: adh1.schedStatus,
            plannedTime: adh1.plannedTime,
            expectedTime: adh1.expectedTime,
            spd: dev?.spd ?? null,
            azi: dev?.azi ?? null,
            lat: dev?.lat ?? null,
            lon: dev?.lon ?? null,
            board: dev?.board || '',
            staleMin: dev?.staleMin || 0,
            atTerminus: dev?.atTerminus || false,
            hasAc: !!dev?.hasAc,
            dist: routeDist
          });
        }

        // 2. Додаємо лише реально РУХОМІ живі машини на маршруті, які наближаються до зупинки по GPS, але ще не потрапили у t=3
        for (const sid of stopIdsForBoard) {
          for (const [rIdStr, rDevs] of routeDevicesMap.entries()) {
            const rt = catalog.routes.get(rIdStr);
            if (!rt || !rt.stops.some(s => s.id === sid)) continue;
            const win = routeWindowsMap.get(rIdStr) || null;

            for (const dev of rDevs) {
              const bKey = `${rIdStr}:${sid}:${dev.board}`;
              if (seenBoardStop.has(bKey)) continue;
              // Не додаємо стоячі або застарілі борти, яких немає у прогнозі t=3!
              const activelyMoving = (dev.spd || 0) >= 4 || ((dev.spd || 0) >= 2 && (dev.immobileSec || 0) < 60);
              if (!activelyMoving || (dev.staleMin || 0) >= 1) continue;

              const gpsCalc = computeLiveGpsEta(rt, dev, sid);
              if (!gpsCalc || gpsCalc.atTerminus || gpsCalc.eta > 22 || gpsCalc.routeDistMeters > 8500) continue;
              if (!isArrivalWithinOperatingHours(rt, win, targetStopNorm, gpsCalc.eta, dev, gpsCalc, kyivNow)) continue;

              seenBoardStop.add(bKey);
              const dirLabel = resolveArrivalDirection(rt, sid, dev);
              const adh2 = evaluateArrivalAdherence(rt, dev, gpsCalc, null, gpsCalc.eta, 'gps', sid, kyivNow);
              arrivals.push({
                rId: rIdStr,
                route: rt.ref,
                type: rt.type,
                title: dirLabel || rt.title,
                fullTitle: rt.title,
                stopId: sid,
                dirLabel,
                eta: gpsCalc.eta,
                dozorEta: null,
                etaSource: 'gps',
                delayMin: adh2.delayMin,
                schedStatus: adh2.schedStatus,
                plannedTime: adh2.plannedTime,
                expectedTime: adh2.expectedTime,
                spd: dev.spd ?? null,
                azi: dev.azi ?? null,
                lat: dev.lat ?? null,
                lon: dev.lon ?? null,
                board: dev.board,
                staleMin: dev.staleMin || 0,
                atTerminus: dev.atTerminus || false,
                hasAc: !!dev.hasAc,
                dist: gpsCalc.routeDistMeters
              });
            }
          }
        }
      }

      arrivals.sort((a, b) => a.eta - b.eta);
      const serviceEndedNow = arrivals.length === 0 && (isNightCurfewWindow(kyivNow.totalMins) || kyivNow.totalMins >= (22 * 60 + 15) || kyivNow.totalMins < (5 * 60 + 50));

      const finalArrivals = arrivals.slice(0, 12);
      const boardRouteIds = Array.from(new Set(finalArrivals.map(a => a.rId).filter(Boolean).map(String)));
      const boardRoutes = (await Promise.all(boardRouteIds.map(async brId => {
        const brt = catalog.routes.get(brId);
        if (!brt || !Array.isArray(brt.stops) || brt.stops.length < 2) return null;
        const segments = await getStreetAccurateSegments(brt);
        return { rId: brt.dozorId, route: brt.ref, type: brt.type, segments, pts: segments };
      }))).filter(Boolean);
      return new Response(JSON.stringify({ ok: true, city: CITY_SLUG, checkedRoutes: candidateIds.length, stop: nearestStop, serviceEnded: serviceEndedNow, vehicles: vehicles.slice(0, 24), arrivals: finalArrivals, boardRoutes }), { headers: CORS_HEADERS });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err.message || err) }), { status: 502, headers: CORS_HEADERS });
    }
  }
};
