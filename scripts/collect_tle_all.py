#!/usr/bin/env python3
"""전체 우주물체 TLE 수집 → data/tle_all.json

- 기본: CelesTrak 활성 위성 + 주요 잔해군 (계정 불필요)
- 선택: 환경변수 SPACETRACK_USER / SPACETRACK_PASS 가 있으면 Space-Track 전체 카탈로그
        (최근 30일 내 TLE가 있고 소멸하지 않은 모든 추적 물체)도 함께 수집
- 출력 형식: {"at": ms, "count": N, "sources": [...], "sats": {"NORAD": [이름, 1행, 2행], ...}}
- 모든 소스가 실패하면 기존 파일을 건드리지 않고 비정상 종료한다.
"""
import json, os, sys, time, urllib.request, urllib.parse, http.cookiejar

CELESTRAK = "https://celestrak.org/NORAD/elements/gp.php?FORMAT=tle&GROUP="
GROUPS = ["active", "cosmos-2251-debris", "fengyun-1c-debris", "iridium-33-debris", "cosmos-1408-debris"]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "tle_all.json")
UA = {"User-Agent": "spacenews-tle-collector/1.0"}


def fetch(url, timeout=120, opener=None):
    req = urllib.request.Request(url, headers=UA)
    op = opener.open if opener else urllib.request.urlopen
    with op(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def parse_3le(text):
    lines = [x.rstrip() for x in text.splitlines() if x.strip()]
    out, i = {}, 0
    while i + 2 < len(lines):
        if lines[i + 1].startswith("1 ") and lines[i + 2].startswith("2 "):
            try:
                norad = str(int(lines[i + 1][2:7]))
            except ValueError:
                i += 1
                continue
            name = lines[i][2:] if lines[i].startswith("0 ") else lines[i]
            out[norad] = [name.strip(), lines[i + 1], lines[i + 2]]
            i += 3
        else:
            i += 1
    return out


def from_celestrak():
    sats, ok = {}, []
    for g in GROUPS:
        try:
            got = parse_3le(fetch(CELESTRAK + g))
            if got:
                sats.update(got)
                ok.append(f"celestrak:{g}={len(got)}")
        except Exception as e:  # 일부 그룹 실패는 허용
            print(f"[warn] CelesTrak {g}: {e}", file=sys.stderr)
        time.sleep(1.0)
    return sats, ok


def from_spacetrack(user, pw):
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    data = urllib.parse.urlencode({"identity": user, "password": pw}).encode()
    op.open(urllib.request.Request("https://www.space-track.org/ajaxauth/login", data=data, headers=UA), timeout=60).read()
    q = ("https://www.space-track.org/basicspacedata/query/class/gp/decay_date/null-val/"
         "epoch/%3Enow-30/orderby/NORAD_CAT_ID/format/3le")
    got = parse_3le(fetch(q, timeout=300, opener=op))
    return got, [f"space-track:gp={len(got)}"]


def main():
    sats, src = from_celestrak()
    u, p = os.environ.get("SPACETRACK_USER"), os.environ.get("SPACETRACK_PASS")
    if u and p:
        try:
            st, s2 = from_spacetrack(u, p)
            sats.update(st)  # 같은 NORAD는 Space-Track 값을 우선
            src += s2
        except Exception as e:
            print(f"[warn] Space-Track: {e}", file=sys.stderr)
    if not sats:
        print("[error] 수집된 TLE가 없어 기존 파일을 유지합니다.", file=sys.stderr)
        sys.exit(1)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump({"at": int(time.time() * 1000), "count": len(sats), "sources": src, "sats": sats},
                  f, ensure_ascii=False, separators=(",", ":"))
    print(f"saved {len(sats)} objects · {', '.join(src)}")


if __name__ == "__main__":
    main()
