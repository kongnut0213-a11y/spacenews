// Waterfall 이력 누적 (근접접근(SOCRATES) 수집 워크플로에서 cdm.mjs 다음에 실행)
//   1) data/cdm-history.json : 근접접근 사건(같은 두 물체·같은 TCA)마다 수집 회차별 최소거리·충돌확률
//        { at, keepDays, runs:[수집시각...], ev:[{ p,pn,s,sn,ss,tca, h:[[수집시각(분), 최소거리km, 충돌확률], ...] }] }
//   2) data/geo-history.json  : 정지궤도 물체의 위성직하점 경도 스냅샷 (data/tle_all.json이 갱신될 때마다 1회)
//        { at, keepDays, names:{NORAD:이름}, snaps:[[시각(분), {NORAD:경도×100}], ...] }
// - 파일이 없으면(처음 실행) 저장소 커밋 이력에서 지난 cdm.json·tle_all.json 버전을 받아 과거 구간을 채운다.
// - 외부 패키지 없이 동작한다(정지궤도 경도는 TLE 평균요소 + J2 영년변화 2체 전파, 오차 0.05° 안팎).
import fs from "node:fs/promises";

const ROOT = new URL("../", import.meta.url), OUT = new URL("data/", ROOT);
const REPO = process.env.GITHUB_REPOSITORY || "kongnut0213-a11y/spacenews";
const TOKEN = process.env.GITHUB_TOKEN || "";
const now = Date.now();
const CDM_KEEP_DAYS = 5;      // TCA가 지난 뒤 며칠까지 보관
const CDM_BACKFILL_DAYS = 8;  // 처음 실행 때 거슬러 올라갈 기간(SOCRATES 계산구간 7일 + 여유)
const GEO_KEEP_DAYS = 60;
const MAX_BACKFILL = 120;

const readJson = async (name, dflt = null) => { try { return JSON.parse(await fs.readFile(new URL(name, OUT), "utf8")); } catch { return dflt; } };

async function getJson(url, ms = 90000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try {
    const h = { "User-Agent": "SpaceTrendDashboard-Waterfall/1.0", Accept: "application/vnd.github+json" };
    if (TOKEN && url.startsWith("https://api.github.com/")) h.Authorization = "Bearer " + TOKEN;
    const r = await fetch(url, { signal: ac.signal, headers: h });
    if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
    return await r.json();
  } finally { clearTimeout(t); }
}
// path 파일을 바꾼 커밋들(오래된 순) — since 이후
async function commitsOf(path, sinceMs) {
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const a = await getJson(`https://api.github.com/repos/${REPO}/commits?path=${encodeURIComponent(path)}&since=${new Date(sinceMs).toISOString()}&per_page=100&page=${page}`);
    out.push(...a.map(c => ({ sha: c.sha, at: Date.parse(c.commit.committer.date) })));
    if (a.length < 100) break;
  }
  return out.sort((a, b) => a.at - b.at);
}
const rawAt = (sha, path) => getJson(`https://raw.githubusercontent.com/${REPO}/${sha}/${path}`);
function thin(list, n) {   // 너무 많으면 고르게 n개만
  if (list.length <= n) return list;
  const step = list.length / n;
  return Array.from({ length: n }, (_, i) => list[Math.floor(i * step)]).concat(list.slice(-1));
}

// ─────────────── 1) 근접접근 이력 ───────────────
function cdmIngest(hist, j) {
  if (!j || !Array.isArray(j.events) || !j.at) return false;
  if (hist.runs.includes(j.at)) return false;
  const byPair = new Map();
  for (const e of hist.ev) { const k = e.p + "|" + e.s; if (!byPair.has(k)) byPair.set(k, []); byPair.get(k).push(e); }
  const tMin = Math.round(j.at / 60000);
  for (const x of j.events) {
    const tca = Date.parse(x.tca);
    if (!Number.isFinite(tca) || tca < j.at - 3600e3) continue;          // 이미 지난 접근은 갱신하지 않는다
    const k = x.p + "|" + x.s, cand = byPair.get(k) || [];
    let ev = cand.find(e => Math.abs(Date.parse(e.tca) - tca) <= 15 * 60000);   // TLE 갱신으로 TCA가 조금 움직여도 같은 사건
    if (!ev) {
      ev = { p: x.p, pn: x.pn, s: x.s, sn: x.sn, ss: x.ss, tca: x.tca, h: [] };
      hist.ev.push(ev); cand.push(ev); byPair.set(k, cand);
    }
    ev.tca = x.tca; ev.pn = x.pn || ev.pn; ev.sn = x.sn || ev.sn; ev.ss = x.ss || ev.ss;
    if (ev.h.length && ev.h[ev.h.length - 1][0] === tMin) continue;
    ev.h.push([tMin, Math.round(x.rng * 1000) / 1000, Number.isFinite(x.prob) ? +Number(x.prob).toPrecision(4) : null]);
  }
  hist.runs.push(j.at); hist.runs.sort((a, b) => a - b);
  return true;
}
async function updateCdmHistory() {
  let hist = await readJson("cdm-history.json");
  const st = { added: 0, backfill: 0, err: null };
  if (!hist || !Array.isArray(hist.ev)) {
    hist = { at: 0, keepDays: CDM_KEEP_DAYS, runs: [], ev: [] };
    try {
      const cs = thin(await commitsOf("data/cdm.json", now - CDM_BACKFILL_DAYS * 864e5), MAX_BACKFILL);
      for (const c of cs) {
        try { if (cdmIngest(hist, await rawAt(c.sha, "data/cdm.json"))) st.backfill++; } catch (e) { st.err = e.message; }
      }
    } catch (e) { st.err = "이력 조회 실패: " + e.message; }
  }
  if (cdmIngest(hist, await readJson("cdm.json"))) st.added++;
  const cut = now - CDM_KEEP_DAYS * 864e5;
  hist.ev = hist.ev.filter(e => Date.parse(e.tca) >= cut).sort((a, b) => a.tca.localeCompare(b.tca) || a.p - b.p);
  hist.runs = hist.runs.filter(t => t >= cut - 8 * 864e5);
  hist.at = now;
  const body = hist.ev.map(e => JSON.stringify(e)).join(",\n");
  await fs.writeFile(new URL("cdm-history.json", OUT),
    `{"at":${hist.at},"keepDays":${CDM_KEEP_DAYS},"runs":${JSON.stringify(hist.runs)},"ev":[\n${body}\n]}\n`);
  return { ...st, events: hist.ev.length, runs: hist.runs.length };
}

// ─────────────── 2) 정지궤도 경도 이력 ───────────────
const MU = 398600.4418, RE = 6378.137, J2 = 1.08262668e-3, D2R = Math.PI / 180;
function tleEpochMs(l1) {
  const yy = parseInt(l1.substring(18, 20), 10), doy = parseFloat(l1.substring(20, 32));
  return Date.UTC(yy < 57 ? 2000 + yy : 1900 + yy, 0, 1) + (doy - 1) * 864e5;
}
function gmstRad(ms) {
  const jd = ms / 864e5 + 2440587.5, T = (jd - 2451545.0) / 36525;
  const g = 280.46061837 + 360.98564736629 * (jd - 2451545.0) + 0.000387933 * T * T - T * T * T / 38710000;
  return (((g % 360) + 360) % 360) * D2R;
}
// TLE → 시각 ms의 위성직하점 경도(도, -180~180). 정지궤도 근처가 아니면 null
function geoLon(l1, l2, ms) {
  const mm = parseFloat(l2.substring(52, 63)), ecc = parseFloat("0." + l2.substring(26, 33).trim());
  if (!(mm > 0.9 && mm < 1.1) || !(ecc < 0.05)) return null;
  const inc = parseFloat(l2.substring(8, 16)) * D2R, raan0 = parseFloat(l2.substring(17, 25)) * D2R;
  const argp0 = parseFloat(l2.substring(34, 42)) * D2R, M0 = parseFloat(l2.substring(43, 51)) * D2R;
  const n = mm * 2 * Math.PI / 86400, a = Math.cbrt(MU / (n * n)), p = a * (1 - ecc * ecc);
  const dt = (ms - tleEpochMs(l1)) / 1000, k = 1.5 * n * J2 * (RE / p) ** 2;
  const raan = raan0 - k * Math.cos(inc) * dt, argp = argp0 + 0.5 * k * (5 * Math.cos(inc) ** 2 - 1) * dt;
  const M = M0 + n * dt;
  let E = M; for (let i = 0; i < 8; i++) E -= (E - ecc * Math.sin(E) - M) / (1 - ecc * Math.cos(E));
  const nu = 2 * Math.atan2(Math.sqrt(1 + ecc) * Math.sin(E / 2), Math.sqrt(1 - ecc) * Math.cos(E / 2)), u = argp + nu;
  const x = Math.cos(raan) * Math.cos(u) - Math.sin(raan) * Math.sin(u) * Math.cos(inc);
  const y = Math.sin(raan) * Math.cos(u) + Math.cos(raan) * Math.sin(u) * Math.cos(inc);
  let lon = (Math.atan2(y, x) - gmstRad(ms)) / D2R;
  lon = ((lon % 360) + 540) % 360 - 180;
  return Number.isFinite(lon) ? lon : null;
}
function geoSnapshot(cat, names) {
  const t = cat.at || now, lon = {};
  for (const [k, v] of Object.entries(cat.sats || {})) {
    const [nm, l1, l2] = Array.isArray(v) ? v : [v.n, v.l1, v.l2];
    if (!l1 || !l2) continue;
    if (Math.abs(t - tleEpochMs(l1)) > 30 * 864e5) continue;   // 30일 넘은 TLE는 위치를 믿기 어렵다
    const g = geoLon(l1, l2, t);
    if (g == null) continue;
    lon[k] = Math.round(g * 100);
    if (nm) names[k] = String(nm).trim();
  }
  return [Math.round(t / 60000), lon];
}
async function updateGeoHistory() {
  let hist = await readJson("geo-history.json");
  const st = { added: 0, backfill: 0, err: null };
  if (!hist || !Array.isArray(hist.snaps)) {
    hist = { at: 0, keepDays: GEO_KEEP_DAYS, names: {}, snaps: [] };
    try {
      const cs = thin(await commitsOf("data/tle_all.json", now - GEO_KEEP_DAYS * 864e5), 60);
      for (const c of cs) {
        try {
          const cat = await rawAt(c.sha, "data/tle_all.json");
          const s = geoSnapshot(cat, hist.names);
          if (!hist.snaps.some(x => x[0] === s[0])) { hist.snaps.push(s); st.backfill++; }
        } catch (e) { st.err = e.message; }
      }
    } catch (e) { st.err = "이력 조회 실패: " + e.message; }
  }
  const cur = await readJson("tle_all.json");
  if (cur && cur.sats) {
    const s = geoSnapshot(cur, hist.names);
    if (!hist.snaps.some(x => x[0] === s[0])) { hist.snaps.push(s); st.added++; }
  }
  const cut = Math.round((now - GEO_KEEP_DAYS * 864e5) / 60000);
  hist.snaps = hist.snaps.filter(x => x[0] >= cut).sort((a, b) => a[0] - b[0]);
  const used = new Set(hist.snaps.flatMap(x => Object.keys(x[1])));
  hist.names = Object.fromEntries(Object.entries(hist.names).filter(([k]) => used.has(k)));
  hist.at = now;
  const body = hist.snaps.map(x => JSON.stringify(x)).join(",\n");
  await fs.writeFile(new URL("geo-history.json", OUT),
    `{"at":${hist.at},"keepDays":${GEO_KEEP_DAYS},"names":${JSON.stringify(hist.names)},"snaps":[\n${body}\n]}\n`);
  return { ...st, snaps: hist.snaps.length, objects: used.size };
}

await fs.mkdir(OUT, { recursive: true });
const result = {};
try { result.cdm = await updateCdmHistory(); } catch (e) { result.cdm = { err: e.message }; }
try { result.geo = await updateGeoHistory(); } catch (e) { result.geo = { err: e.message }; }
console.log(JSON.stringify(result, null, 1));
