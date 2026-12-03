#!/usr/bin/env python3
"""Fetch a Bilibili video's DASH audio through the public web API.

No login, no cookies, no third-party packages: stdlib only, then the local
ffmpeg converts the m4a stream to mp3.

Usage: fetch-bilibili-audio.py BV1xxxxxxxx [out.mp3]
"""

import json
import os
import subprocess
import sys
import urllib.parse
import urllib.request

UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": UA,
    "Referer": "https://www.bilibili.com/",
    "Accept": "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9",
}


def get_json(url):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if payload.get("code") != 0:
        raise SystemExit(f"API error {payload.get('code')}: {payload.get('message')}")
    return payload["data"]


def fetch(bvid, out_path):
    info = get_json(
        "https://api.bilibili.com/x/web-interface/view?bvid=" + urllib.parse.quote(bvid)
    )
    cid = (info.get("pages") or [{}])[0].get("cid") or info.get("cid")
    print(f"{bvid}: {info.get('title')} (aid {info.get('aid')}, cid {cid})")

    query = urllib.parse.urlencode(
        {"bvid": bvid, "cid": cid, "fnval": 16, "fnver": 0, "fourk": 1}
    )
    play = get_json("https://api.bilibili.com/x/player/playurl?" + query)
    audios = ((play.get("dash") or {}).get("audio")) or []
    if not audios:
        raise SystemExit("no DASH audio stream returned (maybe login-gated)")
    best = max(audios, key=lambda a: (a.get("bandwidth") or 0))
    url = best.get("baseUrl") or (best.get("backupUrl") or [None])[0]
    print(f"  audio id {best.get('id')} bandwidth {best.get('bandwidth')}")

    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=60) as resp, open(out_path, "wb") as fh:
        while True:
            chunk = resp.read(1 << 16)
            if not chunk:
                break
            fh.write(chunk)
    size = os.path.getsize(out_path)
    print(f"  saved {out_path} ({size / 1024 / 1024:.2f} MiB)")
    return out_path


def to_mp3(src, dst):
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", src,
         "-vn", "-acodec", "libmp3lame", "-q:a", "2", dst],
        check=True,
    )
    print(f"  mp3 {dst} ({os.path.getsize(dst) / 1024 / 1024:.2f} MiB)")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    bvid = sys.argv[1]
    dst = sys.argv[2] if len(sys.argv) > 2 else f"{bvid}.mp3"
    raw = os.path.join(os.path.dirname(os.path.abspath(dst)), f".{bvid}.m4a")
    try:
        fetch(bvid, raw)
        to_mp3(raw, dst)
    finally:
        if os.path.exists(raw):
            os.remove(raw)
