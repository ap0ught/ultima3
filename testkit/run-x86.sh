#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Run the x86 headless host on a script: run-x86.sh SCRIPT [game args...]; shots and saves under build/run/.
R=$(cd "$(dirname "$0")/.." && pwd); JS_IMAGE=${JS_IMAGE:-u3-js}
S=$1; shift
docker run --rm -u "$(id -u):$(id -g)" -v "$R":/src -w /src "$JS_IMAGE" sh -c "mkdir -p build/run/saves build/run/shots &&
  build/u3-x86 --headless --fast --data build/data --save build/run/saves --shots build/run/shots build/u3.qbc -- --script $S $*"
