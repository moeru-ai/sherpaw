#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Export the FireRedVAD streaming model (Apache-2.0) to firered-vad.onnx for @sherpaw/vad/firered.
# Needs uv and about 2 GB for PyTorch. The export checks the ONNX model against PyTorch and rewrites the test reference.
REVISION="7990aaccc6b7aec1e527743bd30201f2c4a03b8c"
WORK="$(pwd)/.build"
mkdir -p "$WORK/Stream-VAD"
for file in cmvn.ark model.pth.tar; do
  if [[ ! -s "$WORK/Stream-VAD/$file" ]]; then
    curl --fail --location --retry 3 --output "$WORK/Stream-VAD/$file" \
      "https://huggingface.co/FireRedTeam/FireRedVAD/resolve/$REVISION/Stream-VAD/$file"
  fi
done
if [[ ! -d "$WORK/venv" ]]; then
  uv venv -q -p 3.11 "$WORK/venv"
fi
VIRTUAL_ENV="$WORK/venv" uv pip install -q torch fireredvad==0.0.2 soundfile numpy onnx onnxruntime
../../packages/vad/tests/scripts/prepare.sh
"$WORK/venv/bin/python" ../../packages/vad/tests/scripts/firered-export.py "$WORK/Stream-VAD" . \
  ../../packages/vad/tests/fixtures/0-four-speakers-zh.wav ../../packages/vad/tests/reference/firered-vad.json
