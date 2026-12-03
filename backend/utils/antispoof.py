import cv2
import numpy as np
import onnxruntime as ort

class AntiSpoofDetector:
    def __init__(self, model_2_7_path: str, model_4_0_path: str):
        # Uses CPUExecutionProvider for fast, low-memory inference.
        providers = ["CPUExecutionProvider"]
        self.sess_2_7 = ort.InferenceSession(model_2_7_path, providers=providers)
        self.sess_4_0 = ort.InferenceSession(model_4_0_path, providers=providers)
        self.input_2_7 = self.sess_2_7.get_inputs()[0].name
        self.input_4_0 = self.sess_4_0.get_inputs()[0].name

    @staticmethod
    def _crop_with_scale(img: np.ndarray, bbox: np.ndarray, scale: float, out_size: int = 80) -> np.ndarray:
        h, w, _ = img.shape
        x1, y1, x2, y2 = bbox[:4]
        box_w = x2 - x1
        box_h = y2 - y1

        # Expand bounding box around center by scale factor
        scale = min((h - 1) / box_h, min((w - 1) / box_w, scale))
        new_w = box_w * scale
        new_h = box_h * scale
        cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0

        left = max(0, int(cx - new_w / 2.0))
        top = max(0, int(cy - new_h / 2.0))
        right = min(w - 1, int(cx + new_w / 2.0))
        bottom = min(h - 1, int(cy + new_h / 2.0))

        cropped = img[top:bottom + 1, left:right + 1]
        resized = cv2.resize(cropped, (out_size, out_size))
        blob = np.transpose(resized, (2, 0, 1)).astype(np.float32)
        return np.expand_dims(blob, axis=0)

    @staticmethod
    def _softmax(logits: np.ndarray) -> np.ndarray:
        exp = np.exp(logits - np.max(logits))
        return exp / exp.sum(axis=-1, keepdims=True)

    def predict(self, img_bgr: np.ndarray, bbox: np.ndarray) -> tuple[bool, float]:
        crop_2_7 = self._crop_with_scale(img_bgr, bbox, scale=2.7)
        crop_4_0 = self._crop_with_scale(img_bgr, bbox, scale=4.0)

        out_2_7 = self.sess_2_7.run(None, {self.input_2_7: crop_2_7})[0][0]
        out_4_0 = self.sess_4_0.run(None, {self.input_4_0: crop_4_0})[0][0]

        probs = (self._softmax(out_2_7) + self._softmax(out_4_0)) / 2.0
        real_score = float(probs[1])
        is_real = real_score >= 0.85  # Recommended starting threshold for attendance
        return is_real, real_score
