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

    const { html, url } = await fetchRozkladHtml(targetPath);
    const parsed = parseRozkladSchedulePage(html, url, normRef);

    return {
      found: true,
      sourceUrl: parsed.sourceUrl,
      directionTitle: parsed.directionTitle,
      stopName: parsed.stopName,
      reversePath: parsed.reversePath,
      bannerNote: parsed.bannerNote,
      linkedRef: parsed.linkedRef,
      days: parsed.days,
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

function extractDozorRoadLines(r) {
  const raw = r.lns || r.pns || r.track || r.pts || null;
  if (!Array.isArray(raw) || !raw.length) return null;
  const pts = [];
  const pushPt = p => {
    const lat = p?.lat ?? (Array.isArray(p) ? p[0] : null);
    const lon = p?.lng ?? p?.lon ?? (Array.isArray(p) ? p[1] : null);
    if (typeof lat === 'number' && typeof lon === 'number') {
      pts.push([Number(lat.toFixed(5)), Number(lon.toFixed(5))]);
    }
  };
  for (const item of raw) {
    if (Array.isArray(item)) item.forEach(pushPt);
    else if (Array.isArray(item?.pts)) item.pts.forEach(pushPt);
    else pushPt(item);
  }
  return pts.length >= 6 ? pts : null;
}

async function getStreetAccuratePath(rt) {
  if (!rt) return [];
  if (Array.isArray(rt.dozorLines) && rt.dozorLines.length >= 6) return rt.dozorLines;

  const cacheKey = String(rt.id);
  const hit = cachedRoadPaths.get(cacheKey);
  if (hit && Date.now() < hit.exp) return hit.pts;

  const stops = Array.isArray(rt.stops) ? rt.stops : [];
  if (stops.length < 2) return [];

  try {
    const fullPts = [];
    const step = 21;
    for (let i = 0; i < stops.length - 1; i += step) {
      const slice = stops.slice(i, Math.min(stops.length, i + step + 1));
      if (slice.length < 2) continue;
      const coordsStr = slice.map(s => `${s.lon.toFixed(5)},${s.lat.toFixed(5)}`).join(';');
      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${coordsStr}?overview=full&geometries=geojson&continue_straight=true`;
      const resp = await fetchWithTimeout(osrmUrl, { headers: { 'User-Agent': UA } }, 4200);
      if (!resp.ok) throw new Error('osrm_http');
      const data = safeJsonParse(await resp.text());
      const coords = data?.routes?.[0]?.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) throw new Error('osrm_empty');
      for (let k = 0; k < coords.length; k++) {
        if (i > 0 && k === 0) continue;
        fullPts.push([Number(coords[k][1].toFixed(5)), Number(coords[k][0].toFixed(5))]);
      }
    }
    if (fullPts.length >= 4) {
      cachedRoadPaths.set(cacheKey, { pts: fullPts, exp: Date.now() + 12 * 60 * 60 * 1000 });
      return fullPts;
    }
  } catch {}

  return stops.map(s => [Number(s.lat.toFixed(5)), Number(s.lon.toFixed(5))]);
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
      routeStops.push({ id: z.id, name: cleanName, lat: sLat, lon: sLon });
      if (!stopsMap.has(z.id)) stopsMap.set(z.id, { id: z.id, name: cleanName, norm: normText(cleanName), lat: sLat, lon: sLon, routes: [] });
      const st = stopsMap.get(z.id), rKey = `${type}:${ref}`;
      if (!st.routes.some(x => x.key === rKey)) st.routes.push({ key: rKey, type, ref, id: r.id });
    }
    routes.set(String(r.id), { id: String(r.id), dozorId: r.id, ref, type, title, stops: routeStops, dozorLines: extractDozorRoadLines(r), schedPath: '' });
  }

  const groupedByName = new Map();
  for (const st of stopsMap.values()) {
    if (!st.name) continue;
    const key = st.norm;
    if (!groupedByName.has(key)) groupedByName.set(key, { id: st.id, ids: [st.id], name: st.name, norm: st.norm, lat: st.lat, lon: st.lon, routes: [...st.routes] });
    else {
      const grp = groupedByName.get(key);
      grp.ids.push(st.id);
      for (const rt of st.routes) if (!grp.routes.some(x => x.key === rt.key)) grp.routes.push(rt);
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
    merged.set(key, { id: String(r.id), ref: nRef, type: r.type, title: decodeHtmlEntities(r.title), stopsCount: r.stops.length, schedPath: r.schedPath || '', badgeNote: rule?.noWeekend && rule?.noWork ? 'Тимчасово не курсує' : (rule?.noWeekend ? 'Тільки будні' : '') });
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
          merged.set(key, { id: `roz:${ex.type}:${nRef}`, ref: nRef, type: ex.type, title: decodeHtmlEntities(ex.title || (nRef === '41(В)' ? 'Міське кладовище — м-н "Каскад"' : nRef === '55*' ? 'АС-2 — с. Драгомирчани — Міське кладовище' : `Маршрут №${nRef}`)), stopsCount: 0, schedPath: ex.path, badgeNote: rule?.noWork && !rule?.noWeekend ? 'Тільки вихідні' : (rule?.noWork && rule?.noWeekend ? 'Не працює' : '') });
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

async function fetchDevicesBatch(cookie, idsBatch) {
  if (!idsBatch.length) return [];
  try {
    const r = await fetchWithTimeout(`${DOZOR_BASE}/data?t=2&p=${idsBatch.join(',')}`, { headers: { 'Cookie': cookie, 'Referer': `${DOZOR_BASE}/ua`, 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': UA } }, 6000);
    const parsed = safeJsonParse(await r.text());
    return Array.isArray(parsed?.data) ? parsed.data : [];
  } catch {
    return [];
  }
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
  if (!proj || proj.distToNearestStop > 1200) return null;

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

  const liveSpd = typeof dev.spd === 'number' ? dev.spd : 0;
  let effSpeedKmh = 21;
  if (liveSpd >= 4) {
    const clamped = Math.max(12, Math.min(42, liveSpd));
    effSpeedKmh = 0.45 * clamped + 0.55 * 22;
  } else {
    effSpeedKmh = 18.5;
  }

  const travelMin = routeDistMeters / ((effSpeedKmh * 1000) / 60);
  const dwellMin = Math.max(0, stepsForward - 1) * 0.25;
  let etaMin = Math.round(travelMin + dwellMin);
  if (directDist <= 130 && stepsForward <= 1) etaMin = 0;

  const geo = getRouteGeometry(rt);
  const atTerminus = vIdx <= 1 || Math.abs(vIdx - geo.turnIdx) <= 1 || vIdx >= N - 2;

  return {
    eta: Math.max(0, etaMin),
    routeDistMeters: Math.round(routeDistMeters),
    stopsBetween: stepsForward,
    vIdx,
    atTerminus
  };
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

      if (action === 'live') {
        let baseVehicles = cachedLiveVehicles;
        if (!baseVehicles || Date.now() >= cachedLiveExp) {
          try {
            const cookie = await ensureCookie(false);
            const ids = catalog.allDozorIds;
            const chunks = [];
            for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
            const batchResults = await Promise.all(chunks.map(ch => fetchDevicesBatch(cookie, ch)));
            const fresh = [];
            for (const groupList of batchResults) {
              for (const grp of groupList) {
                const rId = grp.rId ?? grp.aId ?? grp.id, rt = catalog.routes.get(String(rId));
                if (!rt) continue;
                for (const dev of (grp.dvs || [])) {
                  const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat, vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng;
                  if (typeof vLat !== 'number' || typeof vLon !== 'number') continue;
                  const gNb = String(dev.gNb || dev.bNb || '').trim(), board = extractBoardNumber(gNb);
                  if (!board) continue;
                  const liveDev = { id: dev.id, rId, board, plate: gNb, route: rt.ref, type: rt.type, title: rt.title, lat: vLat, lon: vLon, dist: null, spd: typeof dev.spd === 'number' ? dev.spd : 0, azi: typeof dev.azi === 'number' ? dev.azi : null };
                  liveDev.dirLabel = resolveArrivalDirection(rt, null, liveDev);
                  fresh.push(liveDev);
                }
              }
            }
            if (fresh.length > 0 || !cachedLiveVehicles) {
              baseVehicles = fresh;
              cachedLiveVehicles = fresh;
              cachedLiveExp = Date.now() + 6000;
            }
          } catch {
            baseVehicles = cachedLiveVehicles || [];
          }
        }
        const hasCoord = Number.isFinite(latParam) && Number.isFinite(lonParam);
        const allVehicles = hasCoord
          ? baseVehicles.map(v => ({ ...v, dist: haversineMeters(latParam, lonParam, v.lat, v.lon) }))
          : baseVehicles;
        return new Response(JSON.stringify({ ok: true, vehicles: allVehicles }), { headers: CORS_HEADERS });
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
          const activeVehicles = [];
          for (const grp of rawGroups) for (const dev of (grp.dvs || [])) { const gNb = String(dev.gNb || dev.bNb || '').trim(), board = extractBoardNumber(gNb); const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat, vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng; if (board) { const av = { board, plate: gNb, lat: vLat ?? null, lon: vLon ?? null, spd: typeof dev.spd === 'number' ? dev.spd : 0, azi: typeof dev.azi === 'number' ? dev.azi : null }; av.dirLabel = baseDozorRoute ? resolveArrivalDirection(baseDozorRoute, null, av) : ''; activeVehicles.push(av); } }
          let title = vRef === '41(В)' ? 'Міське кладовище — м-н "Каскад"' : vRef === '55*' ? 'АС-2 — с. Драгомирчани — Міське кладовище (вихідні дні)' : `Маршрут №${vRef}`;
          try { const idx = await getRozkladRouteIndex(); const hit = idx.byTypeAndRef.get(`${vType}:${vRef}`) || idx.byRefOnly.get(vRef); if (hit?.title) title = decodeHtmlEntities(hit.title); } catch {}
          const rozPathPts = baseDozorRoute ? await getStreetAccuratePath(baseDozorRoute) : [];
          return new Response(JSON.stringify({ ok: true, route: { id: routeIdParam, ref: vRef, type: vType, title, stops: baseDozorRoute ? baseDozorRoute.stops : [], pathPts: rozPathPts, vehicles: activeVehicles, schedule } }), { headers: CORS_HEADERS });
        }

        const rt = catalog.routes.get(String(routeIdParam));
        if (!rt) return new Response(JSON.stringify({ ok: false, error: 'Маршрут не знайдено' }), { status: 404, headers: CORS_HEADERS });
        const cookie = await ensureCookie(false);
        const [rawGroups, schedule] = await Promise.all([
          fetchDevicesBatch(cookie, [rt.dozorId]),
          getRouteScheduleFromRozklad(rt.type, rt.ref, schedPath, catalog.groupedStops)
        ]);
        const activeVehicles = [];
        for (const grp of rawGroups) for (const dev of (grp.dvs || [])) { const gNb = String(dev.gNb || dev.bNb || '').trim(), board = extractBoardNumber(gNb); const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat, vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng; if (board) { const av = { board, plate: gNb, lat: vLat ?? null, lon: vLon ?? null, spd: typeof dev.spd === 'number' ? dev.spd : 0, azi: typeof dev.azi === 'number' ? dev.azi : null }; av.dirLabel = resolveArrivalDirection(rt, null, av); activeVehicles.push(av); } }
        const seenStopNames = new Set(), uniqueStops = [];
        for (const s of rt.stops) { const k = normText(s.name); if (!s.name || seenStopNames.has(k)) continue; seenStopNames.add(k); uniqueStops.push({ id: s.id, name: s.name, lat: s.lat, lon: s.lon }); }
        const pathPts = await getStreetAccuratePath(rt);
        return new Response(JSON.stringify({ ok: true, route: { id: rt.id, ref: rt.ref, type: rt.type, title: rt.title, stops: uniqueStops, pathPts, vehicles: activeVehicles, schedule } }), { headers: CORS_HEADERS });
      }

      if (action === 'stops') {
        const q = normText(url.searchParams.get('q') || ''), hasCoords = Number.isFinite(latParam) && Number.isFinite(lonParam);
        let matches = catalog.groupedStops;
        if (q) {
          const tokens = q.split(' ').filter(Boolean);
          matches = matches.filter(st => tokens.every(t => st.norm.includes(t))).sort((a, b) => { const d = (a.norm.startsWith(q) ? 0 : 1) - (b.norm.startsWith(q) ? 0 : 1); return d || (b.routes.length - a.routes.length); });
        } else if (hasCoords) matches = [...matches].sort((a, b) => haversineMeters(latParam, lonParam, a.lat, a.lon) - haversineMeters(latParam, lonParam, b.lat, b.lon));
        else matches = [...matches].sort((a, b) => b.routes.length - a.routes.length);
        const out = matches.slice(0, 18).map(st => ({ id: st.id, name: st.name, dist: hasCoords ? haversineMeters(latParam, lonParam, st.lat, st.lon) : null, routes: st.routes.slice().sort((a, b) => (a.type === b.type ? Number(a.ref) - Number(b.ref) : a.type === 'trolleybus' ? -1 : 1)).map(r => ({ type: r.type, ref: r.ref })) }));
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

      const vehicles = [], deviceById = new Map(), closestByRoute = new Map(), routeDevicesMap = new Map();
      for (const groupList of batchResults) {
        for (const grp of groupList) {
          const rId = grp.rId ?? grp.aId ?? grp.id, rt = catalog.routes.get(String(rId));
          if (!rt) continue;
          for (const dev of (grp.dvs || [])) {
            const vLat = dev.loc?.lat ?? dev.lat ?? dev.pt?.lat, vLon = dev.loc?.lng ?? dev.loc?.lon ?? dev.lng ?? dev.lon ?? dev.pt?.lng;
            if (typeof vLat !== 'number' || typeof vLon !== 'number') continue;
            const dist = haversineMeters(lat, lon, vLat, vLon), gNb = String(dev.gNb || dev.bNb || '').trim(), board = extractBoardNumber(gNb);
            if (!board) continue;
            const vObj = { id: dev.id, rId, board, plate: gNb, route: rt.ref, type: rt.type, title: rt.title, lat: vLat, lon: vLon, dist, spd: typeof dev.spd === 'number' ? dev.spd : 0, azi: typeof dev.azi === 'number' ? dev.azi : null };
            vObj.dirLabel = resolveArrivalDirection(rt, null, vObj);
            if (dev.id != null) deviceById.set(dev.id, vObj);
            const rKeyStr = String(rId); if (!routeDevicesMap.has(rKeyStr)) routeDevicesMap.set(rKeyStr, []); routeDevicesMap.get(rKeyStr).push(vObj);
            if (!closestByRoute.has(rId) || dist < closestByRoute.get(rId).dist) closestByRoute.set(rId, vObj);
            if (dist > radius) continue;
            let rankDist = dist;
            if (!manualStop && Number.isFinite(userHdg) && userSpd > 2.2 && vObj.azi !== null && angleDiff(userHdg, vObj.azi) > 110) rankDist += 120;
            vehicles.push({ ...vObj, rankDist });
          }
        }
      }
      vehicles.sort((a, b) => a.rankDist - b.rankDist);

      const arrivals = [], seenBoardStop = new Set(), seenFallback = new Set();

      // 1. Обробляємо прогнози DozoR t=3 та підтягуємо реальну геопозицію машини для точного GPS ETA
      for (const item of rawArrivals) {
        const rId = item.rId ?? item.aId, rt = catalog.routes.get(String(rId));
        if (!rt) continue;
        const dozorEta = parseInt(item.t, 10);
        if (!Number.isFinite(dozorEta) || dozorEta < 0 || dozorEta > 90) continue;

        let dev = item.dId != null ? deviceById.get(item.dId) : null;
        let gpsCalc = dev ? computeLiveGpsEta(rt, dev, item._stopId) : null;

        // Якщо dId не прийшов — шукаємо найближчий борт, який реально їде маршрутом до цієї сторони зупинки
        if (!dev) {
          const rDevs = routeDevicesMap.get(String(rId)) || [];
          let bestDiff = Infinity;
          for (const cand of rDevs) {
            const cCalc = computeLiveGpsEta(rt, cand, item._stopId);
            if (!cCalc) continue;
            const diff = Math.abs(cCalc.eta - dozorEta);
            if (diff < bestDiff) {
              bestDiff = diff;
              dev = cand;
              gpsCalc = cCalc;
            }
          }
          if (!dev) dev = closestByRoute.get(rId) || null;
        }

        const dirLabel = resolveArrivalDirection(rt, item._stopId, dev);
        let finalEta = dozorEta;
        let etaSource = 'dozor';
        let routeDist = dev?.dist ?? null;

        if (gpsCalc) {
          routeDist = gpsCalc.routeDistMeters;
          const waitingAtTerminus = (dev.spd || 0) <= 1 && gpsCalc.atTerminus && dozorEta > gpsCalc.eta + 3;
          if (waitingAtTerminus) {
            finalEta = dozorEta;
            etaSource = 'terminus';
          } else {
            finalEta = gpsCalc.eta;
            etaSource = 'gps';
          }
        }

        const bKey = dev?.board ? `${rId}:${item._stopId}:${dev.board}` : '';
        const fKey = `${rId}:${item._stopId}:${finalEta}`;
        if (bKey && seenBoardStop.has(bKey)) continue;
        if (!bKey && seenFallback.has(fKey)) continue;
        if (bKey) seenBoardStop.add(bKey);
        else seenFallback.add(fKey);

        arrivals.push({
          rId: String(rId),
          route: rt.ref,
          type: rt.type,
          title: dirLabel || rt.title,
          fullTitle: rt.title,
          stopId: item._stopId,
          dirLabel,
          eta: finalEta,
          dozorEta,
          etaSource,
          spd: dev?.spd ?? null,
          azi: dev?.azi ?? null,
          lat: dev?.lat ?? null,
          lon: dev?.lon ?? null,
          board: dev?.board || '',
          dist: routeDist
        });
      }

      // 2. Додаємо живі машини на маршруті, які реально наближаються до зупинки по GPS, але ще не потрапили у t=3
      for (const sid of stopIdsForBoard) {
        for (const [rIdStr, rDevs] of routeDevicesMap.entries()) {
          const rt = catalog.routes.get(rIdStr);
          if (!rt || !rt.stops.some(s => s.id === sid)) continue;
          for (const dev of rDevs) {
            const bKey = `${rIdStr}:${sid}:${dev.board}`;
            if (seenBoardStop.has(bKey)) continue;
            const gpsCalc = computeLiveGpsEta(rt, dev, sid);
            if (!gpsCalc || gpsCalc.eta > 28 || gpsCalc.routeDistMeters > 10000) continue;
            if ((dev.spd || 0) <= 1 && gpsCalc.atTerminus) continue;
            seenBoardStop.add(bKey);
            const dirLabel = resolveArrivalDirection(rt, sid, dev);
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
              spd: dev.spd ?? null,
              azi: dev.azi ?? null,
              lat: dev.lat ?? null,
              lon: dev.lon ?? null,
              board: dev.board,
              dist: gpsCalc.routeDistMeters
            });
          }
        }
      }

      arrivals.sort((a, b) => a.eta - b.eta);
      if (!arrivals.length && vehicles.length) {
        for (const v of vehicles.slice(0, 6)) {
          const rt = catalog.routes.get(String(v.rId));
          const dirLabel = rt ? resolveArrivalDirection(rt, stopIdsForBoard[0] || null, v) : v.title;
          arrivals.push({ rId: String(v.rId), route: v.route, type: v.type, title: dirLabel || v.title, fullTitle: v.title, stopId: null, dirLabel, eta: Math.max(1, Math.round(v.dist / 330)), dozorEta: null, etaSource: 'gps', spd: v.spd ?? null, azi: v.azi ?? null, lat: v.lat ?? null, lon: v.lon ?? null, board: v.board, dist: v.dist });
        }
      }

      const finalArrivals = arrivals.slice(0, 12);
      const boardRouteIds = Array.from(new Set(finalArrivals.map(a => a.rId).filter(Boolean).map(String)));
      const boardRoutes = (await Promise.all(boardRouteIds.map(async brId => {
        const brt = catalog.routes.get(brId);
        if (!brt || !Array.isArray(brt.stops) || brt.stops.length < 2) return null;
        const pts = await getStreetAccuratePath(brt);
        return { route: brt.ref, type: brt.type, pts };
      }))).filter(Boolean);
      return new Response(JSON.stringify({ ok: true, city: CITY_SLUG, checkedRoutes: candidateIds.length, stop: nearestStop, vehicles: vehicles.slice(0, 24), arrivals: finalArrivals, boardRoutes }), { headers: CORS_HEADERS });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err.message || err) }), { status: 502, headers: CORS_HEADERS });
    }
  }
};
