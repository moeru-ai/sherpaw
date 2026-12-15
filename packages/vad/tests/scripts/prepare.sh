#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
# The FireRedVAD ONNX model needs PyTorch to export; models/firered-vad/build.sh makes it. The speech fixture is the one
# that tests/reference/firered-vad.json was made from.
mkdir -p packages/vad/tests/fixtures
cd packages/vad/tests/fixtures
AUDIO_SHA256=bedf036caed208386c67b4ef4b11f83d74dd0d420b102163a1c33cd09cde7010
if [[ ! -s 0-four-speakers-zh.wav ]]; then
  curl --fail --location --retry 3 --output 0-four-speakers-zh.wav \
    https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/0-four-speakers-zh.wav
fi
echo "$AUDIO_SHA256  0-four-speakers-zh.wav" | shasum -a 256 --check --status || {
  echo "SHA-256 mismatch for 0-four-speakers-zh.wav" >&2
  rm -f 0-four-speakers-zh.wav
  exit 1
}
