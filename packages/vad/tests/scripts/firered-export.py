# Export the FireRedVAD streaming model (Apache-2.0, HF FireRedTeam/FireRedVAD) to ONNX with CMVN folded in and the
# FSMN caches as inputs and outputs, check it against the PyTorch model, and write the JS test reference.
#   firered-vad.onnx: feat [1, T, 80] (Kaldi fbank of int16-scale samples) and cache_0..cache_7 [1, 128, 19]
#                     -> probs [1, T] and new_cache_0..new_cache_7 [1, 128, 19].
# Usage: python firered-export.py <Stream-VAD dir> <out dir> <speech wav> <reference json>
# cspell:ignore fireredvad dfsmn istd opset dynamo
import json, math, sys
import numpy as np, onnxruntime as ort, soundfile as sf, torch, torch.nn as nn
from fireredvad.core.audio_feat import CMVN, KaldifeatFbank
from fireredvad.core.detect_model import DetectModel
from fireredvad.core.stream_vad_postprocessor import StreamVadPostprocessor

model_dir, out, speech_path, reference_path = sys.argv[1:5]
model = DetectModel.from_pretrained(model_dir).eval()
cmvn = CMVN(f'{model_dir}/cmvn.ark')
blocks = 1 + len(model.dfsmn.fsmns)
cache_len = model.dfsmn.fsmn1.lookback_padding
projection = model.dfsmn.fsmn1.lookback_filter.in_channels


class Step(nn.Module):
    def __init__(self):
        super().__init__()
        self.model = model
        self.register_buffer('mean', torch.tensor(cmvn.means, dtype=torch.float32))
        self.register_buffer('istd', torch.tensor(cmvn.inverse_std_variances, dtype=torch.float32))

    def forward(self, feat, *caches):
        probs, new_caches = self.model((feat - self.mean) * self.istd, caches=list(caches))
        return (probs[..., 0], *new_caches)


names = [f'cache_{i}' for i in range(blocks)]
with torch.inference_mode():
    torch.onnx.export(Step().eval(), (torch.zeros(1, 10, 80), *[torch.zeros(1, projection, cache_len) for _ in names]), f'{out}/firered-vad.onnx',
                      input_names=['feat', *names], output_names=['probs', *[f'new_{n}' for n in names]],
                      dynamic_axes={'feat': {1: 'frames'}, 'probs': {1: 'frames'}}, opset_version=17, dynamo=False)

fbank = KaldifeatFbank(num_mel_bins=80, frame_length=25, frame_shift=10, dither=0)
speech, rate = sf.read(speech_path, dtype='int16')
assert rate == 16000
speech = speech[:16000 * 30]
feats = fbank((16000, speech))
with torch.inference_mode():
    reference = model(torch.from_numpy(cmvn(feats)).float()[None])[0][0, :, 0].numpy()

# The ONNX model in 100 ms chunks, carrying the caches, as the browser runs it.
session = ort.InferenceSession(f'{out}/firered-vad.onnx')
caches = {n: np.zeros((1, projection, cache_len), np.float32) for n in names}
probs = []
for t in range(0, len(feats), 10):
    outputs = session.run(None, {'feat': feats[None, t:t + 10].astype(np.float32), **caches})
    probs.append(outputs[0][0])
    caches = dict(zip(names, outputs[1:]))
probs = np.concatenate(probs)
print('frames', len(probs), 'max difference to PyTorch', float(np.abs(probs - reference).max()))


def synthetic(samples):
    """Deterministic int16-scale test signal that the JS test makes the same way."""
    seed, out = 12345, []
    for n in range(samples):
        seed = (seed * 1103515245 + 12345) % 2147483648
        t = n / 16000
        value = 3000 * math.sin(2 * math.pi * 220 * t) * (0.5 + 0.5 * math.sin(2 * math.pi * 3 * t)) + 1000 * math.sin(2 * math.pi * 1234 * t) + (seed / 2147483648 - 0.5) * 400
        out.append(round(value))
    return np.array(out, np.int16)


# Official segments with the default streaming settings, in 0-based frames; the end includes the closing silence.
postprocessor = StreamVadPostprocessor(smooth_window_size=5, speech_threshold=0.4, pad_start_frame=5, min_speech_frame=8, max_speech_frame=2000, min_silence_frame=20)
segments, start = [], None
for p in reference:
    r = postprocessor.process_one_frame(float(p))
    if r.is_speech_start:
        start = r.speech_start_frame - 1
    if r.is_speech_end:
        segments.append([start, r.speech_end_frame])
        start = None

synthetic_feats = fbank((16000, synthetic(16000)))
json.dump({
    'source': 'packages/vad/tests/scripts/firered-export.py',
    'model': 'FireRedTeam/FireRedVAD Stream-VAD 7990aaccc6b7aec1e527743bd30201f2c4a03b8c',
    'cacheLength': cache_len,
    'blocks': blocks,
    'projection': projection,
    'syntheticFbank': {'frames': [0, 1, 2, 50, 97], 'values': [[round(float(v), 4) for v in synthetic_feats[i]] for i in (0, 1, 2, 50, 97)], 'count': len(synthetic_feats)},
    'speech': {'file': '0-four-speakers-zh.wav', 'seconds': 30, 'probs': [round(float(p), 5) for p in reference], 'segments': segments},
}, open(reference_path, 'w'))
print('reference', reference_path)
