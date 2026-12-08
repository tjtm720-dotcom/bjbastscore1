import https from "node:https";

// API route: GET /api/lookup?id=<soop_bj_id>
//
// Pulls PUBLIC, unauthenticated JSON sources at request time:
//   1. SOOP's own channel dashboard API     (official numbers: 애청자 수, 누적 방송시간, 방송 시작일)
//   2. SOOP's own channel VOD list API      (official counts: "업로드 VOD" 개수, "다시보기" 개수 — the
//                                             same endpoint the station page itself calls when you open
//                                             the VOD tab and filter to "3개월"; found via network
//                                             inspection, so no headless browser is needed for these)
//   3. poong.today's per-day stats API      (third-party estimate: daily "concurrent viewer" figure,
//                                             used as a stand-in for "평균 동접" — see caveat in the
//                                             response and in the UI)
//
// All are called directly with fetch() from this serverless function — no headless browser needed,
// so this stays fast and works on Vercel's free tier.
//
// Note on "다시보기 유지율": SOOP's official metric is "% of the last 3 months' broadcast days that
// still have a 다시보기 VOD", which isn't something the VOD-list API exposes directly (it only gives a
// raw count of VOD entries, and one broadcast day can have 0, 1, or multiple VODs). We estimate it as
// (다시보기 VOD count ÷ 3개월 방송일수), clearly labeled as an estimate — the UI keeps it editable.

const SOOP_DASHBOARD_URL = (id) => `https://api-channel.sooplive.com/v1.1/channel/${encodeURIComponent(id)}/dashboard`;
const VOD_PER_PAGE = 60;
const SOOP_VOD_URL = (id, category, startDate, endDate, page = 1) =>
  `https://api-channel.sooplive.com/v1.1/channel/${encodeURIComponent(id)}/vod/${category}` +
  `?startDate=${startDate}&endDate=${endDate}&keyword=&orderBy=reg_date&perPage=${VOD_PER_PAGE}&page=${page}&field=title,contents,user_nick,user_id`;
const POONG_TODAY_URL = (id, year, month) =>
  `https://static.poong.today/bj/detail/get?id=${encodeURIComponent(id)}&year=${year}&month=${month}`;

// "최근 3개월" as YYYY-MM-DD strings, matching how the SOOP station page itself filters the VOD tab
// (오늘 날짜 기준으로 정확히 3개월 전 같은 날짜부터).
function threeMonthDateRange(from = new Date()) {
  const end = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const start = new Date(end);
  start.setUTCMonth(start.getUTCMonth() - 3);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return { startDate: fmt(start), endDate: fmt(end) };
}

const COMMON_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36",
  Accept: "application/json,text/plain,*/*",
};

function describeFetchError(err) {
  // undici/fetch wraps the real low-level reason (ETIMEDOUT, ECONNREFUSED, ENOTFOUND, certificate
  // errors, ...) in `err.cause`; the top-level message is almost always just "fetch failed".
  const parts = [];
  let e = err;
  let depth = 0;
  while (e && depth < 4) {
    const code = e.code ? `[${e.code}] ` : "";
    parts.push(`${code}${e.message || String(e)}`);
    e = e.cause;
    depth += 1;
  }
  return parts.join(" <- ");
}

async function fetchJson(url, { timeoutMs = 8000, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { ...COMMON_HEADERS, ...headers }, signal: controller.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const text = await res.text();
    if (!text) return { ok: false, status: res.status, data: null };
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: false, status: res.status, data: null };
    }
  } catch (err) {
    return { ok: false, status: 0, data: null, error: describeFetchError(err) };
  } finally {
    clearTimeout(timer);
  }
}

// Fallback for hosts where Vercel's fetch (undici) fails at the connection/TLS level — uses
// Node's plain https module instead, which has a different HTTP client implementation and
// sometimes succeeds where undici's fetch() does not (e.g. certain TLS/ALPN negotiation quirks).
function nodeHttpsGetJson(url, { timeoutMs = 8000, headers = {} } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const { hostname, pathname, search } = new URL(url);
      const req = https.get(
        {
          hostname,
          path: pathname + search,
          headers: { ...COMMON_HEADERS, ...headers },
          timeout: timeoutMs,
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => {
            const status = res.statusCode || 0;
            if (status < 200 || status >= 300) return finish({ ok: false, status, data: null });
            try {
              finish({ ok: true, status, data: JSON.parse(body) });
            } catch {
              finish({ ok: false, status, data: null });
            }
          });
        }
      );
      req.on("timeout", () => {
        req.destroy(new Error("timeout"));
      });
      req.on("error", (err) => {
        finish({ ok: false, status: 0, data: null, error: describeFetchError(err) });
      });
    } catch (err) {
      finish({ ok: false, status: 0, data: null, error: describeFetchError(err) });
    }
  });
}

// Tries undici's fetch() first (fast path); if that fails at the network/TLS level (not a plain
// HTTP error status), retries once via Node's https module as a fallback with a different client
// implementation. Returns whichever attempt succeeded, tagging which path was used for diagnosis.
async function fetchJsonWithFallback(url, opts) {
  const viaFetch = await fetchJson(url, opts);
  if (viaFetch.ok) return { ...viaFetch, via: "fetch" };
  const viaHttps = await nodeHttpsGetJson(url, opts);
  if (viaHttps.ok) return { ...viaHttps, via: "node-https" };
  return { ...viaFetch, via: "both-failed", fetchError: viaFetch.error, httpsError: viaHttps.error };
}

// Last N calendar months as {year, month} pairs, most recent first, e.g. N=3 for "최근 3개월".
function lastNMonths(n, from = new Date()) {
  const out = [];
  let y = from.getUTCFullYear();
  let m = from.getUTCMonth() + 1; // 1-12
  for (let i = 0; i < n; i++) {
    out.push({ year: y, month: m });
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}

async function getSoopDashboard(id) {
  const { ok, data } = await fetchJson(SOOP_DASHBOARD_URL(id));
  if (!ok || !data || !data.station) return null;
  const totalBroadTimeSeconds = Number(data.station.totalBroadTime || 0);
  return {
    nickname: data.station.userNick || null,
    stationId: id,
    fanCnt: Number(data.upd && data.upd.fanCnt) || 0,
    totalBroadTimeHours: Math.round((totalBroadTimeSeconds / 3600) * 10) / 10,
    firstBroadDate: (data.station.firstBroadDate || "").split(" ")[0] || null,
    joinDate: (data.station.joinTime || "").split(" ")[0] || null,
    totalViewCnt: Number(data.upd && data.upd.totalViewCnt) || null,
    subscriberCnt: Number(data.subscription && data.subscription.total) || null,
  };
}

// Fetches every page of a VOD category list within the date range (not just page 1), so the
// item dates fully cover the 3-month window even for very active BJs with 60+ VODs in that span.
// Capped at 5 pages (300 items) as a sanity limit — far more than any realistic 3-month volume.
async function fetchAllVodItems(id, category, startDate, endDate) {
  const first = await fetchJson(SOOP_VOD_URL(id, category, startDate, endDate, 1));
  if (!first.ok || !first.data || !first.data.meta) return { ok: false, totalItems: null, items: [] };

  const totalItems = Number.isFinite(first.data.meta.totalItems) ? first.data.meta.totalItems : null;
  const items = Array.isArray(first.data.contents) ? first.data.contents.slice() : [];

  const totalPages = totalItems ? Math.min(5, Math.ceil(totalItems / VOD_PER_PAGE)) : 1;
  if (totalPages > 1) {
    const rest = await Promise.all(
      Array.from({ length: totalPages - 1 }, (_, i) =>
        fetchJson(SOOP_VOD_URL(id, category, startDate, endDate, i + 2))
      )
    );
    for (const r of rest) {
      if (r.ok && r.data && Array.isArray(r.data.contents)) items.push(...r.data.contents);
    }
  }

  return { ok: true, totalItems, items };
}

function uniqueDates(items) {
  const set = new Set();
  for (const item of items) {
    const d = item && item.regDate ? String(item.regDate).slice(0, 10) : null;
    if (d) set.add(d);
  }
  return set;
}

async function getVodCounts(id) {
  const { startDate, endDate } = threeMonthDateRange();
  const [reviewRes, normalRes] = await Promise.all([
    fetchAllVodItems(id, "review", startDate, endDate),
    fetchAllVodItems(id, "normal", startDate, endDate),
  ]);

  const replayCount = reviewRes.ok ? reviewRes.totalItems : null;
  const vodCount = normalRes.ok ? normalRes.totalItems : null;

  if (replayCount === null && vodCount === null) return null;

  // Broadcast-day estimate derived straight from SOOP's own VOD lists: a broadcast day almost
  // always leaves behind at least one VOD (an auto "다시보기" or a manually-edited "업로드 VOD"
  // highlight), so the number of distinct calendar dates across both lists stands in for
  // "최근 3개월 방송일수" without depending on the third-party poong.today service.
  const reviewDates = reviewRes.ok ? uniqueDates(reviewRes.items) : new Set();
  const normalDates = normalRes.ok ? uniqueDates(normalRes.items) : new Set();
  const hasDateInfo = reviewDates.size > 0 || normalDates.size > 0;
  const allDates = new Set([...reviewDates, ...normalDates]);

  return {
    replayCount,
    vodCount,
    startDate,
    endDate,
    estimatedBroadcastDays: hasDateInfo ? allDates.size : null,
    replayRetainedDays: hasDateInfo ? reviewDates.size : null,
  };
}

async function getPoongTodayAvgConcurrent(id) {
  const months = lastNMonths(3);
  const results = await Promise.all(
    months.map((m) =>
      fetchJsonWithFallback(POONG_TODAY_URL(id, m.year, m.month), {
        timeoutMs: 15000,
        // poong.today's site itself sends these when its own page loads this endpoint; added in
        // case the plain server-to-server request (no Referer/Origin) is what's getting blocked.
        headers: { Referer: "https://poong.today/", Origin: "https://poong.today" },
      }).then((r) => ({ ...r, _month: m }))
    )
  );

  let sum = 0;
  let broadcastDays = 0;
  let anyOk = false;

  const debug = results.map((r) => ({
    year: r._month.year,
    month: r._month.month,
    ok: r.ok,
    via: r.via || null,
    status: r.status,
    hasData: !!(r.data && Array.isArray(r.data.d)),
    error: r.error || null,
    fetchError: r.fetchError || null,
    httpsError: r.httpsError || null,
  }));

  for (const r of results) {
    if (!r.ok || !r.data || !Array.isArray(r.data.d)) continue;
    anyOk = true;
    for (const day of r.data.d) {
      const m = Number(day.m || 0);
      if (m > 0) {
        sum += m;
        broadcastDays += 1;
      }
    }
  }

  if (!anyOk) return { avgConcurrent: null, broadcastDays: null, _notFound: true, debug };
  if (broadcastDays === 0) return { avgConcurrent: null, broadcastDays: 0, debug };

  return {
    avgConcurrent: Math.round((sum / broadcastDays) * 10) / 10,
    broadcastDays,
    debug,
  };
}

// Needs Node's https module (used as a fallback below), so this must run on Vercel's Node.js
// serverless runtime rather than the Edge runtime.
export const runtime = "nodejs";

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const id = (searchParams.get("id") || "").trim();

  if (!id) {
    return Response.json({ error: "id 쿼리 파라미터가 필요합니다. 예: /api/lookup?id=<SOOP 아이디>" }, { status: 400 });
  }
  if (!/^[a-zA-Z0-9_]{2,20}$/.test(id)) {
    return Response.json({ error: "올바른 SOOP 아이디 형식이 아닙니다." }, { status: 400 });
  }

  const [dashboard, poong, vod] = await Promise.all([
    getSoopDashboard(id),
    getPoongTodayAvgConcurrent(id),
    getVodCounts(id),
  ]);

  if (!dashboard) {
    return Response.json(
      { error: `SOOP에서 "${id}" 채널을 찾을 수 없습니다. 아이디를 다시 확인해주세요.`, found: false },
      { status: 404 }
    );
  }

  const poongFound = poong && !poong._notFound;

  // Broadcast-day estimate: prefer SOOP's own VOD-list-derived figure (vod.estimatedBroadcastDays)
  // over poong.today's, since it's sourced directly from SOOP and doesn't depend on a third-party
  // service that may be unreachable. Fall back to poong.today only if the VOD-based figure is
  // unavailable (e.g. SOOP's VOD API itself failed for this channel).
  const vodBroadcastDays = vod && vod.estimatedBroadcastDays != null ? vod.estimatedBroadcastDays : null;
  const broadcastDays3mo = vodBroadcastDays != null ? vodBroadcastDays : poongFound ? poong.broadcastDays : null;
  const broadcastDaysSource = vodBroadcastDays != null ? "vod" : poongFound ? "poong" : null;

  const replayRateNumerator = vod && vod.replayRetainedDays != null ? vod.replayRetainedDays : vod ? vod.replayCount : null;
  const replayRateEstimate =
    replayRateNumerator !== null && broadcastDays3mo
      ? Math.min(100, Math.round((replayRateNumerator / broadcastDays3mo) * 100))
      : null;

  return Response.json({
    found: true,
    id,
    nickname: dashboard.nickname,
    fanCnt: dashboard.fanCnt,
    totalBroadTimeHours: dashboard.totalBroadTimeHours,
    firstBroadDate: dashboard.firstBroadDate,
    joinDate: dashboard.joinDate,
    concurrent: {
      avgConcurrent: poongFound ? poong.avgConcurrent : null,
      avgConcurrentSource: poongFound
        ? "poong.today (제3자, 일별 최고 동접으로 추정되는 값의 평균 — SOOP 공식 평균 동접과 다를 수 있음)"
        : "poong.today에서 데이터를 찾지 못했습니다 (등록되지 않은 채널이거나 활동이 적을 수 있음)",
      broadcastDays3mo,
      broadcastDaysSource:
        broadcastDaysSource === "vod"
          ? "확정 소스 기반 추정 · SOOP 공식 VOD(업로드 VOD·다시보기) 목록의 고유 날짜 수"
          : broadcastDaysSource === "poong"
          ? "추정 · poong.today 일별 기록"
          : "방송일수를 추정하지 못했습니다. 직접 입력해주세요.",
      debug: poong ? poong.debug : null,
    },
    vod: vod
      ? {
          vodCount: vod.vodCount,
          vodCountSource: "확정 · SOOP 공식 (방송국 > VOD 탭 > 업로드 VOD, 최근 3개월)",
          replayCount: vod.replayCount,
          replayRateEstimate,
          replayRateSource:
            replayRateEstimate !== null
              ? broadcastDaysSource === "vod"
                ? "추정 · SOOP 공식 VOD 목록에서 다시보기가 남아있는 날짜 수 ÷ 전체 방송일수(둘 다 SOOP VOD 목록 기준) — 실제 SOOP 유지율 산출식과는 다를 수 있음"
                : "추정 · SOOP 공식 다시보기 개수 ÷ poong.today 추정 방송일수 — 실제 SOOP 유지율(방송일 기준 %) 산출식과 다를 수 있음"
              : "다시보기 개수는 확인했지만 방송일수 추정치가 없어 유지율은 계산하지 못했습니다.",
        }
      : {
          vodCount: null,
          vodCountSource: "SOOP VOD API 조회에 실패했습니다. 직접 확인 후 입력해주세요.",
          replayCount: null,
          replayRateEstimate: null,
          replayRateSource: "SOOP VOD API 조회에 실패했습니다. 직접 확인 후 입력해주세요.",
        },
    sources: {
      soop: "https://api-channel.sooplive.com (SOOP 공식, 애청자 수·누적 방송시간·VOD 개수)",
      poongToday: "https://poong.today (제3자, 동시 시청자 추정치)",
    },
    fetchedAt: new Date().toISOString(),
  });
}
