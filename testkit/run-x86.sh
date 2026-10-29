#!/bin/sh
# Run the x86 headless host on a script: run-x86.sh SCRIPT [game args...]; shots and saves under build/run/.
W=$(cd "$(dirname "$0")/../../.." && pwd); P=/w/ports/ultima3-rg35xx
S=$1; shift
docker run --rm -u "$(id -u):$(id -g)" -v "$W":/w -w $P u3-js sh -c "mkdir -p build/run/saves build/run/shots &&
  build/u3-x86 --headless --fast --data build/data --save build/run/saves --shots build/run/shots build/u3.qbc -- --script $S $*"
