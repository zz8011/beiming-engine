#!/usr/bin/env python3
"""A take's faces, twice a second, for framing it (12-05, Shane: "the ai fucks up the composition of subjects in frame all
the time"). The agent placed each 9:16 crop by a number it guessed (objectPosition), and cut the speaker off at the edge
while the middle held a bench. This finds where the faces are, so components/Framed.tsx places the crop on them.

  faces.py TAKE... -o OUT.json     one JSON object, by each take's name without its extension:
                                   {"w": W, "h": H, "t": [seconds, ...], "s": [[[cx, ey, fw, fh, score], ...], ...]}

cx: the face's centre across, ey: its eyes down, fw and fh: its size, all in shares of the picture; a sample's faces
largest first, at most 3, those YuNet scores 0.7 or more, at each of the take's keyframes (a phone's come about once a
second: only they are decoded, so a take is read many times faster than played; 12-05, every frame took 343 s for
a 36-take street shoot). A take it can't read is left out (the component then centres).
YuNet (opencv_zoo face_detection_yunet_2023mar, MIT) on the CPU: a 640-wide frame in a few ms.
"""
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

MODEL = os.environ.get("RAEA_YUNET", "/opt/yunet.onnx")
WIDE = 640
LEAST = 0.7
MOST = 3


def size(take):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation", "-of", "json", take], capture_output=True, text=True, stdin=subprocess.DEVNULL)
    s = (json.loads(r.stdout or "{}").get("streams") or [{}])[0]
    w, h = int(s.get("width") or 0), int(s.get("height") or 0)
    rot = next((abs(int(d.get("rotation", 0))) for d in s.get("side_data_list") or [] if "rotation" in d), 0)
    return (h, w) if rot in (90, 270) else (w, h)


def keytimes(take):
    """the keyframes' times, from the packets' flags (nothing decoded): the frames -skip_frame nokey gives, in order"""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", take], capture_output=True, text=True, stdin=subprocess.DEVNULL)
    ts = []
    for line in r.stdout.splitlines():
        f = line.split(",")
        if len(f) >= 2 and "K" in f[1]:
            try:
                ts.append(round(float(f[0]), 2))
            except ValueError:
                pass
    return sorted(ts)


def faces(take):
    w, h = size(take)
    if not w or not h:
        return None
    ts = keytimes(take)
    sw, sh = WIDE, max(2, round(WIDE * h / w / 2) * 2)
    det = cv2.FaceDetectorYN.create(MODEL, "", (sw, sh), LEAST, 0.3, 50)
    p = subprocess.Popen(["ffmpeg", "-nostdin", "-v", "error", "-skip_frame", "nokey", "-i", take, "-fps_mode", "passthrough", "-vf", f"scale={sw}:{sh}", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"], stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
    n = sw * sh * 3
    out = []
    while True:
        b = p.stdout.read(n)
        if len(b) < n:
            break
        im = np.frombuffer(b, np.uint8).reshape(sh, sw, 3)
        _, got = det.detect(im)
        fs = []
        for f in got if got is not None else []:
            x, y, fw, fh = (float(v) for v in f[:4])
            ey = (float(f[5]) + float(f[7])) / 2  # the right eye's y and the left's
            fs.append([round((x + fw / 2) / sw, 3), round(ey / sh, 3), round(fw / sw, 3), round(fh / sh, 3), round(float(f[14]), 2)])
        fs.sort(key=lambda f: -f[2] * f[3])
        out.append(fs[:MOST])
    p.wait()
    k = min(len(ts), len(out))
    return {"w": w, "h": h, "t": ts[:k], "s": out[:k]}


def main(a):
    if "-o" not in a or a.index("-o") + 1 >= len(a):
        print(__doc__, file=sys.stderr)
        return 2
    o = a[a.index("-o") + 1]
    takes = [x for i, x in enumerate(a) if x != "-o" and (i == 0 or a[i - 1] != "-o")]
    cv2.setNumThreads(1)
    res = {}
    with ThreadPoolExecutor(os.cpu_count() or 2) as ex:
        for take, got in zip(takes, ex.map(lambda t: (lambda: faces(t))() if os.path.exists(t) else None, takes)):
            if got and any(got["s"]):
                res[os.path.splitext(os.path.basename(take))[0]] = got
    with open(o + ".part", "w") as f:
        json.dump(res, f, separators=(",", ":"))
    os.replace(o + ".part", o)
    print(f"faces: {len(res)} of {len(takes)} takes", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
