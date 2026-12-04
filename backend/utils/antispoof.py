from dataclasses import dataclass

import cv2
import numpy as np
import onnxruntime as ort

# ── Tunables (log the values in SpoofResult and adjust from real data) ──────
REAL_THRESHOLD    = 0.85   # averaged "real" probability required
MIN_PER_MODEL     = 0.50   # each model must also individually lean "real"

# Face size = sqrt(box_w * box_h) / short side of the image
MIN_FACE_RATIO    = 0.25   # below → too_far
MAX_FACE_RATIO    = 0.60   # above → too_close (blocks the zoomed-in replay)

# Fraction of the requested 2.7x context that actually exists in the crop.
# When the face fills the frame the crop is clamped and the bezel/background
# the model relies on disappears, so the score is meaningless.
MIN_CONTEXT_2_7   = 1.7


@dataclass
class SpoofResult:
    status: str        # "ok" | "spoof" | "too_close" | "too_far" | "off_center"
    is_real: bool
    score: float
    face_ratio: float
    context_2_7: float
    p_2_7: float = 0.0
    p_4_0: float = 0.0


class AntiSpoofDetector:
    def __init__(self, model_2_7_path: str, model_4_0_path: str):
        # Uses CPUExecutionProvider for fast, low-memory inference.
        providers = ["CPUExecutionProvider"]
        self.sess_2_7 = ort.InferenceSession(model_2_7_path, providers=providers)
        self.sess_4_0 = ort.InferenceSession(model_4_0_path, providers=providers)
        self.input_2_7 = self.sess_2_7.get_inputs()[0].name
        self.input_4_0 = self.sess_4_0.get_inputs()[0].name

    @staticmethod
    def _crop_with_scale(img: np.ndarray, bbox: np.ndarray, scale: float, out_size: int = 80):
        """Returns (blob, context) where context is the context scale actually obtained."""
        h, w, _ = img.shape
        x1, y1, x2, y2 = bbox[:4]
        box_w = max(float(x2 - x1), 1.0)
        box_h = max(float(y2 - y1), 1.0)

        # Expand bounding box around center by scale factor (clamped to the image)
        scale = min((h - 1) / box_h, (w - 1) / box_w, scale)
        new_w = box_w * scale
        new_h = box_h * scale
        cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0

        left   = max(0, int(cx - new_w / 2.0))
        top    = max(0, int(cy - new_h / 2.0))
        right  = min(w - 1, int(cx + new_w / 2.0))
        bottom = min(h - 1, int(cy + new_h / 2.0))

        # Context really available around the face (also drops when the face
        # is near an image edge and the crop gets cut off on one side)
        context = min((right - left) / box_w, (bottom - top) / box_h)

        cropped = img[top:bottom + 1, left:right + 1]
        resized = cv2.resize(cropped, (out_size, out_size))
        blob = np.transpose(resized, (2, 0, 1)).astype(np.float32)
        return np.expand_dims(blob, axis=0), float(context)

    @staticmethod
    def _softmax(logits: np.ndarray) -> np.ndarray:
        exp = np.exp(logits - np.max(logits))
        return exp / exp.sum(axis=-1, keepdims=True)

    def predict(self, img_bgr: np.ndarray, bbox: np.ndarray) -> SpoofResult:
        h, w, _ = img_bgr.shape
        x1, y1, x2, y2 = [float(v) for v in bbox[:4]]
        box_w, box_h = x2 - x1, y2 - y1

        if box_w <= 1 or box_h <= 1:
            return SpoofResult("too_far", False, 0.0, 0.0, 0.0)

        face_ratio = float(np.sqrt(box_w * box_h) / min(h, w))

        # ── 1. Distance band: don't even run the model outside it ──
        if face_ratio > MAX_FACE_RATIO:
            return SpoofResult("too_close", False, 0.0, face_ratio, 0.0)
        if face_ratio < MIN_FACE_RATIO:
            return SpoofResult("too_far", False, 0.0, face_ratio, 0.0)

        crop_2_7, ctx_2_7 = self._crop_with_scale(img_bgr, bbox, scale=2.7)
        crop_4_0, _       = self._crop_with_scale(img_bgr, bbox, scale=4.0)

        # ── 2. Context gate: the crop was squeezed, so the score can't be trusted ──
        if ctx_2_7 < MIN_CONTEXT_2_7:
            return SpoofResult("off_center", False, 0.0, face_ratio, ctx_2_7)

        out_2_7 = self.sess_2_7.run(None, {self.input_2_7: crop_2_7})[0][0]
        out_4_0 = self.sess_4_0.run(None, {self.input_4_0: crop_4_0})[0][0]

        p_2_7 = float(self._softmax(out_2_7)[1])
        p_4_0 = float(self._softmax(out_4_0)[1])
        real_score = (p_2_7 + p_4_0) / 2.0

        is_real = real_score >= REAL_THRESHOLD and min(p_2_7, p_4_0) >= MIN_PER_MODEL
        return SpoofResult(
            status="ok" if is_real else "spoof",
            is_real=is_real,
            score=real_score,
            face_ratio=face_ratio,
            context_2_7=ctx_2_7,
            p_2_7=p_2_7,
            p_4_0=p_4_0,
        )
