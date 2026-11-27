#!/bin/bash

set -eo pipefail

SCRIPT_DIR=$( cd -- "$( dirname -- "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )
cd "$SCRIPT_DIR"

command -v node > /dev/null
command -v npm > /dev/null

if node "$SCRIPT_DIR/scripts/opencv-inventory.mjs"; then
  echo "OpenCV.js is already built and up-to-date."
  exit 0
fi

echo "OpenCV verification failed; rebuilding."
mkdir -p "$SCRIPT_DIR/extern"

EMSCRIPTEN_REV=4.0.17
[[ -d "$SCRIPT_DIR/extern/emsdk" ]] || git clone https://github.com/emscripten-core/emsdk.git "$SCRIPT_DIR/extern/emsdk"
cd "$SCRIPT_DIR/extern/emsdk"
./emsdk install "$EMSCRIPTEN_REV"
./emsdk activate "$EMSCRIPTEN_REV"

source "$SCRIPT_DIR/extern/emsdk/emsdk_env.sh"
emcc --version

## The build recipe verifies the exact commit and rejects tracked source changes.
OPENCV_REV=5.0.0
[[ -d "$SCRIPT_DIR/extern/opencv" ]] || git clone --branch "$OPENCV_REV" --depth 1 https://github.com/opencv/opencv.git "$SCRIPT_DIR/extern/opencv"
cd "$SCRIPT_DIR/extern/opencv"
git checkout --detach "tags/$OPENCV_REV"

export OPENCV_SOURCE="$SCRIPT_DIR/extern/opencv"
OPENCV_BUILD_DIR=$(mktemp -d "$SCRIPT_DIR/extern/opencv-build-XXXXXXXX")
export OPENCV_BUILD_DIR
echo "Build directory (retained on failure): $OPENCV_BUILD_DIR"

cd "$SCRIPT_DIR"
npm run build:opencv

node "$SCRIPT_DIR/scripts/validate-opencv.mjs"

rm -rf -- "$OPENCV_BUILD_DIR"
