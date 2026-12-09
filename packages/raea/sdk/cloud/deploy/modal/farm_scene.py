"""What's in a frame, for raea goal check's frames and place packs (sdk/goal): where people are (a mask, hands and arms included),
their faces, and the things a person holds or a shot is about (a dog, a phone, a cup), so text isn't laid over them and
a clear place for it can be found (11-29, Shane on Dutch: "text being weirdly placed over footage where it blocks a
person or place, dont we have methods of correctly guessing where text needs to go based on the scene?").

Four small ONNX models from OpenCV's zoo, on the CPU through cv2.dnn, each pinned by its hash in farm.py's image:
  PP-HumanSeg (2023mar, Apache-2.0): people, as a mask, at 192x192
  YOLOX-S (2022nov, Apache-2.0): COCO's 80 things, as boxes, at 640x640
  PP-OCRv3 DB (2023may, Apache-2.0): words in the shot (a sign someone holds, a shop's name), as boxes labelled "text"
  YuNet (2023mar, MIT): faces, as boxes (the frames pack's)
And RapidOCR's PP-OCRv4 (1.4.4, Apache-2.0), which reads each line of text, for the captions pack.

A frame's answer: its size, a grid of how much of each cell is a person (0-9, a cell ~1/27 of the shorter side), the
faces and the things as [x, y, w, h, label, score] in the frame's pixels."""

import numpy as np

SEG = "/opt/pphumanseg.onnx"
DET = "/opt/yolox_s.onnx"
WORDS = "/opt/ppocr_det.onnx"
FACE = "/opt/yunet.onnx"

# COCO's classes, YOLOX's order
COCO = ("person bicycle car motorcycle airplane bus train truck boat traffic_light fire_hydrant stop_sign parking_meter "
        "bench bird cat dog horse sheep cow elephant bear zebra giraffe backpack umbrella handbag tie suitcase frisbee skis "
        "snowboard sports_ball kite baseball_bat baseball_glove skateboard surfboard tennis_racket bottle wine_glass cup "
        "fork knife spoon bowl banana apple sandwich orange broccoli carrot hot_dog pizza donut cake chair couch "
        "potted_plant bed dining_table toilet tv laptop mouse remote keyboard cell_phone microwave oven toaster sink "
        "refrigerator book clock vase scissors teddy_bear hair_drier toothbrush").split()
# what a shot is about or a person holds: text over these hides them. Furniture, vehicles and the like are the place
KEEP = {"person", "bird", "cat", "dog", "horse", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
        "sports_ball", "bottle", "wine_glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich",
        "orange", "broccoli", "carrot", "hot_dog", "pizza", "donut", "cake", "laptop", "mouse", "remote", "keyboard",
        "cell_phone", "book", "clock", "vase", "scissors", "teddy_bear", "hair_drier", "toothbrush"}

# grid cells along the frame's shorter side (40 px cells in a 1080-wide frame)
CELLS = 27


class Scene:
    def __init__(self, seg=SEG, det=DET, face=FACE, words=WORDS):
        import cv2

        self.cv2 = cv2
        self.seg = cv2.dnn.readNet(seg)
        self.det = cv2.dnn.readNet(det)
        self.words_model = cv2.dnn_TextDetectionModel_DB(words)
        self.words_model.setBinaryThreshold(0.3)
        self.words_model.setPolygonThreshold(0.5)
        self.words_model.setMaxCandidates(200)
        self.words_model.setUnclipRatio(2.0)
        self.ocr = None
        self.face_path = face
        self.face, self.face_size = None, None

    def people(self, im):
        """the share of each pixel that's a person, at the frame's size (PP-HumanSeg: RGB, 192x192, (x/255 - 0.5)/0.5)"""
        cv2 = self.cv2
        h, w = im.shape[:2]
        x = cv2.resize(cv2.cvtColor(im, cv2.COLOR_BGR2RGB), (192, 192)).astype(np.float32) / 255.0
        x = (x - 0.5) / 0.5
        self.seg.setInput(x.transpose(2, 0, 1)[None])
        out = self.seg.forward()[0]  # [2, 192, 192], logits of background and person
        e = np.exp(out - out.max(axis=0, keepdims=True))
        p = e[1] / e.sum(axis=0)
        return cv2.resize(p, (w, h), interpolation=cv2.INTER_LINEAR)

    def things(self, im, least=0.35):
        """COCO things as [x, y, w, h, label, score] (YOLOX-S: BGR as is, letterboxed into 640x640 on grey 114)"""
        cv2 = self.cv2
        h, w = im.shape[:2]
        r = min(640 / h, 640 / w)
        pad = np.full((640, 640, 3), 114, np.uint8)
        pad[: int(h * r), : int(w * r)] = cv2.resize(im, (int(w * r), int(h * r)))
        self.det.setInput(pad.transpose(2, 0, 1)[None].astype(np.float32))
        out = self.det.forward()[0]  # [8400, 85]: x, y, w, h, objectness, 80 classes, on the strides' grids
        grids, strides = [], []
        for s in (8, 16, 32):
            n = 640 // s
            yv, xv = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
            grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
            strides.append(np.full((n * n, 1), s))
        grids, strides = np.concatenate(grids), np.concatenate(strides)
        xy = (out[:, :2] + grids) * strides
        wh = np.exp(out[:, 2:4]) * strides
        scores = out[:, 4:5] * out[:, 5:]
        cls = scores.argmax(1)
        best = scores[np.arange(len(cls)), cls]
        keep = best > least
        boxes = np.concatenate([xy - wh / 2, wh], 1)[keep] / r
        cls, best = cls[keep], best[keep]
        idx = cv2.dnn.NMSBoxes(boxes.tolist(), best.tolist(), least, 0.45)
        found = []
        for i in np.array(idx).flatten() if len(idx) else []:
            label = COCO[int(cls[i])]
            if label not in KEEP:
                continue
            x, y, bw, bh = boxes[i]
            x0, y0 = max(0.0, x), max(0.0, y)
            found.append([round(float(x0), 1), round(float(y0), 1), round(float(min(w, x + bw) - x0), 1), round(float(min(h, y + bh) - y0), 1), label, round(float(best[i]), 3)])
        return found

    def words(self, im, least=0.6):
        """words in the shot as [x, y, w, h, "text", score] (PP-OCRv3 DB at the frame's size, rounded to 32s)"""
        cv2 = self.cv2
        h, w = im.shape[:2]
        size = (max(32, round(w / 32) * 32), max(32, round(h / 32) * 32))
        self.words_model.setInputParams(1.0 / 255.0, size, (122.67891434, 116.66876762, 104.00698793))
        boxes, conf = self.words_model.detect(im)
        out = []
        for b, c in zip(boxes, conf):
            if float(c) < least:
                continue
            x, y, bw, bh = cv2.boundingRect(np.array(b, np.int32))
            out.append([float(max(0, x)), float(max(0, y)), float(bw), float(bh), "text", round(float(c), 3)])
        return out

    def faces(self, im):
        cv2 = self.cv2
        h, w = im.shape[:2]
        if self.face is None or self.face_size != (w, h):
            self.face, self.face_size = cv2.FaceDetectorYN.create(self.face_path, "", (w, h), 0.6, 0.3, 5000), (w, h)
        _, found = self.face.detect(im)
        return [[round(float(f[0]), 1), round(float(f[1]), 1), round(float(f[2]), 1), round(float(f[3]), 1), "face", round(float(f[14]), 3)] for f in (found if found is not None else [])]

    def texts(self, im, least=0.5):
        """each line of text in the frame, read, as [x, y, w, h, "the text", score] (11-30, the captions pack: what an
        export shows, held to what it says). RapidOCR's PP-OCRv4 (Apache-2.0, its ONNX models in the wheel), on the
        CPU; it reads 540-wide frames' captions word for word in about 0.13 s a frame, where OpenCV's zoo CRNN dropped
        spaces and misread them. Loaded on first use"""
        if self.ocr is None:
            from rapidocr_onnxruntime import RapidOCR

            self.ocr = RapidOCR()
        found, _ = self.ocr(im, use_cls=False)
        out = []
        for box, text, score in found or []:
            if float(score) < least:
                continue
            xs, ys = [p[0] for p in box], [p[1] for p in box]
            out.append([round(float(min(xs)), 1), round(float(min(ys)), 1), round(float(max(xs) - min(xs)), 1), round(float(max(ys) - min(ys)), 1), str(text), round(float(score), 3)])
        return out

    def read(self, im, texts=True):
        h, w = im.shape[:2]
        p = self.people(im)
        out = {"w": w, "h": h, "grid": grid(p, w, h), "things": self.things(im) + self.words(im), "faces": self.faces(im)}
        if texts:
            out["texts"] = self.texts(im)
        return out


def grid(p, w, h):
    """a person mask (0-1 a pixel) as a grid of digits, a row a string: how much of each cell is a person, 0-9"""
    cell = min(w, h) / CELLS
    cols, rows = max(1, round(w / cell)), max(1, round(h / cell))
    out = []
    for r in range(rows):
        y0, y1 = int(r * h / rows), int((r + 1) * h / rows)
        row = ""
        for c in range(cols):
            x0, x1 = int(c * w / cols), int((c + 1) * w / cols)
            v = float(p[y0:y1, x0:x1].mean()) if y1 > y0 and x1 > x0 else 0.0
            row += str(min(9, int(v * 10)))
        out.append(row)
    return {"cols": cols, "rows": rows, "people": out}
