// 발사 관련 항행경보 수집 (GitHub Actions에서 3시간마다 실행)
//   출처 1) 일본 해상보안청 NAVAREA XI · NAVTEX (북서태평양·동중국해·동해 — 북한·중국·일본 발사 통보가 실림)
//   출처 2) 미국 NGA MSI HYDROPAC/NAVAREA IV·XII (선택, 응답이 없으면 건너뜀)
//   출력: data/navwarn.json  { at, src:[...], items:[{id,src,no,title,issued,cancel,text,zones:[...]}] }
//         data/navwarn-status.json (출처별 성공/실패, 전체·발사관련 건수)
//   zones: {label, poly:[[lat,lon],...]} | {label, line:[[lat,lon],...]} | {label, circle:{lat,lon,nm}} | {label, point:[lat,lon]}
// - 모든 출처가 실패하면 기존 navwarn.json을 바꾸지 않는다.
import fs from "node:fs/promises";

const ROOT = new URL("../", import.meta.url), OUT = new URL("data/", ROOT);
const UA = "Mozilla/5.0 (compatible; SpaceTrendDashboard-NavWarn/1.0; GitHub Actions)";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = Date.now();
const JCG = "https://www1.kaiho.mlit.go.jp/TUHO/keiho/cgi/";

// 발사·낙하물 관련 판정 (본문 영문 / 표제 일문)
const LAUNCH_RE = /ROCKET|LAUNCH|SPACE\s*DEBRIS|SATELLITE|SPACECRAFT|MISSILE|FALLING\s+(?:OBJECTS?|DEBRIS)|REENTRY|RE-ENTRY/i;
const TITLE_RE = /ロケット|打ち?上げ|人工衛星|落下物|ミサイル|宇宙|発射/;
// 자위대 사격훈련(ミサイル射撃 등)은 발사체 경보가 아니므로 제외 — 로켓·우주 언급이 함께 있으면 유지
const isExercise = (title, body) => /射撃|GUNNERY|FIRING EXERCISE/i.test(title + " " + body) && !/ロケット|宇宙|人工衛星|ROCKET|SPACE|SATELLITE/i.test(title + " " + body);

async function get(url, opt = {}, ms = 45000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { ...opt, signal: ac.signal, headers: { "User-Agent": UA, ...(opt.headers || {}) } });
    const s = await r.text();
    if (!r.ok) throw new Error("HTTP " + r.status);
    return s;
  } catch (e) { throw new Error(e.name === "AbortError" ? "시간 초과" : e.message); }
  finally { clearTimeout(t); }
}
const strip = s => s.replace(/\r/g, "").replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "")
  .replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
  .replace(/[ \t　]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
// 전각 숫자·기호(２６−４４．９９Ｎ)를 반각으로, 일문 구두점을 영문식으로
const norm = s => s.normalize("NFKC").replace(/[−‐-―－]/g, "-").replace(/、/g, ", ").replace(/。/g, ". ");

// ── 좌표 파서: 36-04.0N 124-15.0E / 28-15-15N 146-29-47E / 3604N 12415E / 36.07N 124.25E ──
const COORD_RE = /(\d{1,2})(?:-(\d{1,2}(?:\.\d+)?)(?:-(\d{1,2}(?:\.\d+)?))?|(\d{2}(?:\.\d+)?)|(\.\d+))?\s*([NS])[\s,]*(\d{1,3})(?:-(\d{1,2}(?:\.\d+)?)(?:-(\d{1,2}(?:\.\d+)?))?|(\d{2}(?:\.\d+)?)|(\.\d+))?\s*([EW])/g;
function dms(d, m, s, mm, frac, h) {
  let v = parseInt(d, 10);
  if (frac) v += parseFloat(frac);
  if (m) v += parseFloat(m) / 60 + (s ? parseFloat(s) / 3600 : 0);
  else if (mm) v += parseFloat(mm) / 60;            // 3604N 형식(도+분 붙여쓰기)
  return (h === "S" || h === "W") ? -v : v;
}
function parseZones(text) {
  const T = text.toUpperCase().replace(/\r/g, "");
  const hits = [];
  let m; COORD_RE.lastIndex = 0;
  while ((m = COORD_RE.exec(T))) {
    // 3604N(4자리)과 같은 붙여쓰기는 도 2자리 + 분 2자리로 재해석
    let [, d1, m1, s1, mm1, f1, h1, d2, m2, s2, mm2, f2, h2] = m;
    if (!m1 && !mm1 && !f1 && d1.length > 2) { mm1 = d1.slice(2); d1 = d1.slice(0, 2); }
    if (!m2 && !mm2 && !f2 && d2.length > 3) { mm2 = d2.slice(-2); d2 = d2.slice(0, -2); }
    const lat = dms(d1, m1, s1, mm1, f1, h1), lon = dms(d2, m2, s2, mm2, f2, h2);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    hits.push({ lat, lon, s: m.index, e: m.index + m[0].length });
  }
  // 좌표 사이에 구분자(쉼표·공백·AND·TO)만 있으면 같은 구역, 그 밖의 글자가 있으면 새 구역
  const groups = [];
  let cur = null;
  hits.forEach((h, i) => {
    const gap = i ? T.slice(hits[i - 1].e, h.s) : "";
    const joined = i && /^[\s,.\-]*(?:(?:AND|TO|THEN)[\s,.\-]*)?$/.test(gap) && !/\.\s*\n/.test(gap) && !/\.\s+[A-Z]/.test(gap);
    if (!joined) {
      const before = T.slice(Math.max(0, h.s - 140), h.s);
      const lab = (before.match(/\((\d{1,2})\)\s*$/) || before.match(/(?:^|\n|\s)([A-Z])\.\s*(?:[^\n]*)$/) || [])[1];
      const circ = before.match(/WITHIN\s+(\d+(?:\.\d+)?)\s*(?:NAUTICAL\s+)?(?:MILES?|NM|N\.?M\.?)\s+(?:RADIUS\s+)?OF\s*$/);
      cur = { label: lab ? "구역 " + lab : "", pts: [], circleNm: circ ? parseFloat(circ[1]) : null };
      groups.push(cur);
    }
    cur.pts.push([+h.lat.toFixed(4), +h.lon.toFixed(4)]);
  });
  return groups.map((g, i) => {
    const label = g.label || `구역 ${i + 1}`;
    if (g.circleNm && g.pts.length === 1) return { label, circle: { lat: g.pts[0][0], lon: g.pts[0][1], nm: g.circleNm } };
    if (g.pts.length >= 3) return { label, poly: g.pts };
    if (g.pts.length === 2) return { label, line: g.pts };
    return { label, point: g.pts[0] };
  });
}
// "CANCEL THIS MSG 311000Z DEC." / "CANCEL THIS MSG 311000Z DEC 26."
const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
function parseCancel(text, issuedMs) {
  const m = text.toUpperCase().match(/CANCEL THIS (?:MSG|MESSAGE)\s+(\d{2})(\d{2})(\d{2})Z\s+([A-Z]{3})(?:\s+(\d{2,4}))?/);
  if (!m || !(m[4] in MON)) return parseJpEnd(text, issuedMs);
  const iy = new Date(issuedMs || now).getUTCFullYear();
  let y = m[5] ? (m[5].length === 2 ? 2000 + parseInt(m[5], 10) : parseInt(m[5], 10)) : iy;
  let t = Date.UTC(y, MON[m[4]], +m[1], +m[2], +m[3]);
  if (!m[5] && issuedMs && t < issuedMs - 30 * 864e5) t = Date.UTC(y + 1, MON[m[4]], +m[1], +m[2], +m[3]);
  return t;
}
// 일문 경보의 기간 "12月16日1100-1700" / "12月1日-31日毎日0700-1900" (일본 시각) → 마지막 날 24시(JST)를 해제 추정시각으로
function parseJpEnd(text, issuedMs) {
  const days = [];
  for (const m of text.matchAll(/(\d{1,2})月(\d{1,2})日(?:\s*-\s*(?:(\d{1,2})月)?(\d{1,2})日)?/g)) {
    days.push([+m[1], +m[2]]);
    if (m[4]) days.push([m[3] ? +m[3] : +m[1], +m[4]]);
  }
  if (!days.length) return null;
  const iy = new Date(issuedMs || now).getUTCFullYear();
  const ts = days.map(([mo, d]) => {
    let t = Date.UTC(iy, mo - 1, d + 1) - 9 * 3600e3;
    if (issuedMs && t < issuedMs - 60 * 864e5) t = Date.UTC(iy + 1, mo - 1, d + 1) - 9 * 3600e3;
    return t;
  });
  return Math.max(...ts);
}
// "発表日時：2026年11月26日 21時" (JST)
function parseIssuedJST(s) {
  const m = s.match(/(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日\s*(\d{1,2})時/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) - 9 * 3600e3 : null;
}

// ── 출처 1: 해상보안청 (NAVAREA XI 전체 본문 확인 + NAVTEX는 표제가 발사 관련인 것만) ──
async function fromJCG(type, label, status) {
  const items = [];
  const y = new Date(now).getUTCFullYear();
  for (const year of [y, y - 1]) {
    let xml;
    try {
      xml = await get(JCG + "warnings.cgi", { method: "POST", body: `YEAR=${year}&TYPE=${type}&LANG=JP`,
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", Referer: "https://www1.kaiho.mlit.go.jp/TUHO/keiho/navarea11.html" } });
    } catch (e) { status.fail[`${label} ${year}`] = e.message; continue; }
    const members = [...xml.matchAll(/<Member>([\s\S]*?)<\/Member>/g)].map(x => {
      const g = k => ((x[1].match(new RegExp(`<${k}>([\\s\\S]*?)</${k}>`)) || [])[1] || "").trim();
      return { tana: g("tana"), no: g("number"), cat: g("categoly"), title: g("title") };
    }).filter(x => x.tana);
    status.total[label] = (status.total[label] || 0) + members.length;
    for (const it of members) {
      if (type !== "NAVAREA11" && !TITLE_RE.test(it.title)) continue;   // NAVTEX는 표제로 1차 선별
      if (/有効一覧|IN FORCE/i.test(it.title)) continue;
      let body;
      try { body = strip(await get(`${JCG}disp_warnings.cgi?TYPE=${type}&TANA=${it.tana}&LANG=JP`)); }
      catch (e) { status.fail[`${label} ${it.tana}`] = e.message; continue; }
      await sleep(700);
      if (!LAUNCH_RE.test(body) && !TITLE_RE.test(it.title)) continue;
      if (isExercise(it.title, body)) { status.skipped = (status.skipped || 0) + 1; continue; }
      const issued = parseIssuedJST(body);
      const text = norm(body.replace(/^.*?発表日時[^\n]*\n?/s, "")).trim();
      items.push({ id: `${label}-${it.tana}`, src: label, no: `${label} ${String(year).slice(2)}-${it.no}`,
        title: it.title, cat: it.cat, issued, cancel: parseCancel(text, issued), text, zones: parseZones(text) });
    }
    await sleep(1000);
  }
  return items;
}

// ── 출처 2(선택): NGA MSI broadcast warnings (HYDROPAC 등) ──
async function fromNGA(status) {
  const txt = await get("https://msi.nga.mil/api/publications/broadcast-warn?output=json&status=active", {}, 60000);
  const j = JSON.parse(txt);
  const arr = j["broadcast-warn"] || j.broadcastWarn || [];
  status.total.NGA = arr.length;
  return arr.filter(w => LAUNCH_RE.test(String(w.text || ""))).map(w => {
    const area = { P: "HYDROPAC", A: "HYDROLANT", "4": "NAVAREA IV", "12": "NAVAREA XII" }[String(w.navArea)] || ("NGA " + w.navArea);
    const issued = Date.parse(String(w.issueDate || "").replace(/(\d{2})(\d{2})(\d{2})Z (\w{3}) (\d{4})/, "$5 $4 $1 $2:$3 UTC")) || null;
    const text = String(w.text || "").trim();
    return { id: `NGA-${w.navArea}-${w.msgYear}-${w.msgNumber}`, src: area, no: `${area} ${w.msgNumber}/${String(w.msgYear).slice(2)}`,
      title: (text.split("\n")[0] || "").slice(0, 80), cat: w.subregion || "", issued, cancel: parseCancel(text, issued), text, zones: parseZones(text) };
  });
}

// 파서만 시험: NAVWARN_PARSE=본문.txt node scripts/navwarn.mjs
if (process.env.NAVWARN_PARSE) {
  const t = norm(await fs.readFile(process.env.NAVWARN_PARSE, "utf8"));
  console.log(JSON.stringify({ cancel: parseCancel(t, now) && new Date(parseCancel(t, now)).toISOString(), zones: parseZones(t) }, null, 1));
  process.exit(0);
}

const status = { at: now, ok: [], fail: {}, total: {}, launch: 0 };
let items = [];
for (const [type, label] of [["NAVAREA11", "NAVAREA XI"], ["NAVTEX", "NAVTEX"]]) {
  try { const got = await fromJCG(type, label, status); items.push(...got); status.ok.push(`${label}=${got.length}`); }
  catch (e) { status.fail[label] = e.message; }
}
try { const got = await fromNGA(status); items.push(...got); status.ok.push(`NGA=${got.length}`); }
catch (e) { status.fail.NGA = e.message; }

// 같은 본문 중복 제거, 해제시각이 지난 것 제외
const seen = new Set();
items = items.filter(x => {
  const k = x.text.replace(/\s+/g, " ").slice(0, 400);
  if (seen.has(k)) return false; seen.add(k);
  return !(x.cancel && x.cancel < now);
}).sort((a, b) => (b.issued || 0) - (a.issued || 0));
status.launch = items.length;

await fs.mkdir(OUT, { recursive: true });
let old = null;
try { old = JSON.parse(await fs.readFile(new URL("navwarn.json", OUT), "utf8")); } catch {}
if (!status.ok.length && old) {
  console.error("모든 출처 조회가 실패해 navwarn.json을 바꾸지 않습니다.");
} else {
  await fs.writeFile(new URL("navwarn.json", OUT),
    JSON.stringify({ at: now, src: status.ok, items }, null, 0).replace(/\},\{"id"/g, '},\n{"id"') + "\n");
}
await fs.writeFile(new URL("navwarn-status.json", OUT), JSON.stringify(status) + "\n");
console.log(JSON.stringify(status, null, 1));
if (process.env.NAVWARN_SHOW) for (const x of items) console.log("\n--", x.no, x.title, "\n", x.text.slice(0, 300), "\n zones:", JSON.stringify(x.zones));
