#!/bin/sh
# Ultima III port builds. JS in the u3-js image (esbuild, tsc, gcc + SDL2 for x86), ARM in koriki-soh (/opt/rg35xx).
#   build.sh u3                  bake the Canvas art (and build/data/graphics), type-check + bundle js/u3, the u3 host for x86 (headless) and ARM, bytecode
#   build.sh u3js|u3x86|u3arm|qbc   one step of it        (OPT=-O3 build.sh u3arm for another level; default -O2)
#   build.sh release             the pak: stripped -O3 host, bytecode, the data it reads, README -> build/pak/Ultima III.pak
#   build.sh catalogue           Phase 6: every English string the screen can show -> i18n/catalogue.json
#   build.sh i18ncheck           Phase 6: i18n/es.json through i18n.ts: what has no Spanish, what overflows -> build/i18n/check.md
#   build.sh audiotest           the mixer's offline checks (testkit/audiotest.c, then testkit/audiocheck.py on the host)
#   build.sh bench|x86|arm       Phase 0: the bench bundles and the u3bench runner
set -e
W=$(cd "$(dirname "$0")/../.." && pwd)   # workspace
P=/w/ports/ultima3-rg35xx
OPT=${OPT:-"-O2"}
mkdir -p "$W/ports/ultima3-rg35xx/build"
QJS="third_party/quickjs-ng"
QSRC="$QJS/quickjs.c $QJS/libregexp.c $QJS/libunicode.c $QJS/dtoa.c"
CDEFS="-D_GNU_SOURCE -I$QJS"
ARMCC=/opt/rg35xx/bin/arm-buildroot-linux-gnueabihf-gcc
ARMFLAGS="-marm -mcpu=cortex-a9 -mfpu=neon-fp16 -mfloat-abi=hard"
ESB="esbuild --bundle --format=esm --target=es2022 --platform=neutral --log-level=warning"

js() { docker run --rm -u "$(id -u):$(id -g)" -v "$W":/w -w $P u3-js sh -c "$1"; }
armc() { docker run --rm -u "$(id -u):$(id -g)" -v "$W":/w -w $P koriki-soh sh -c "$1"; }

# QuickJS objects, built once per architecture and level (they take most of the compile time)
qjs_objs() { # $1 = x86|arm
  D=build/obj-$1$OPT; CC=gcc; F=""
  [ "$1" = arm ] && CC=$ARMCC && F="$ARMFLAGS"
  echo "mkdir -p $D; for s in $QSRC; do o=$D/\$(basename \$s .c).o; [ -f \$o ] || $CC $OPT $F $CDEFS -c \$s -o \$o; done"
}

# the art upstream paints with Canvas at run time, painted here by its own code on Skia (js/tools/prebake.ts)
bake() {
  rm -rf build/baked
  js "$ESB js/tools/prebake.ts --platform=node --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/prebake.mjs && node build/prebake.mjs ../ultima3/web/public build/baked"
  graphics build/data/graphics
}
# every graphic the host reads, into $1: upstream's PNGs as they are (not the Apple II minis, which nothing draws, nor
# the dungeon mask, painted into the baked sheets), the baked art and converted GIF/JPG, the Castilian fonts (Standard's
# made by hand, the others by tools/spanishfonts.py)
graphics() {
  mkdir -p "$1"
  for f in ../ultima3/web/public/graphics/*.png; do
    case "$f" in *-Mini.png|*/Standard-DungeonMasks.png) ;; *) cp "$f" "$1/" ;; esac
  done
  cp build/baked/*.png fonts/*.png Standard-Font-Spa.png "$1/"
}

u3js() {
  js "tsc -p js/u3/tsconfig.json && echo typecheck ok &&
      $ESB js/u3/main.ts --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/u3.js && ls -l build/u3.js"
}
u3x86() {
  js "$(qjs_objs x86) && gcc $OPT $CDEFS -Wall -Wno-unused-parameter -Wno-format-truncation \$(sdl2-config --cflags) -o build/u3-x86 host/u3.c host/raster.c host/audio.c build/obj-x86$OPT/*.o \
      \$(sdl2-config --libs) -lSDL2_image -lm -lpthread && echo built build/u3-x86"
}
u3arm() {
  armc "S=\$($ARMCC -print-sysroot) && $(qjs_objs arm) &&
    $ARMCC $OPT $ARMFLAGS $CDEFS -DU3_GL -Wall -Wno-unused-parameter -Wno-format-truncation -I\$S/usr/include/SDL2 -D_REENTRANT -o build/u3-arm$OPT host/u3.c host/raster.c host/audio.c \
      build/obj-arm$OPT/*.o -lSDL2 -lSDL2_image -lGLESv2 -lm -lpthread &&
    /opt/rg35xx/bin/arm-buildroot-linux-gnueabihf-strip -o build/u3-arm$OPT.s build/u3-arm$OPT && echo built build/u3-arm$OPT"
}
qbc() { js "build/u3-x86 --compile build/u3.js build/u3.qbc"; }
# Phase 6: every English string the screen can show -> i18n/catalogue.json (with the last harvest, testkit/harvest.sh)
catalogue() {
  H=build/i18n/h$(cat build/i18n/last-harvest 2>/dev/null)
  js "$ESB js/tools/catalogue.ts --platform=node --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/catalogue.mjs &&
      node build/catalogue.mjs ../ultima3/web/public ../ultima3/web/src . $H i18n/catalogue.json"
}
# Phase 6: the Castilian tables through i18n.ts: coverage of the catalogue, the composed lines, each string's room
i18ncheck() {
  js "$ESB js/tools/i18ncheck.ts --platform=node --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/i18ncheck.mjs &&
      node build/i18ncheck.mjs i18n/catalogue.json > build/i18n/check.md; s=\$?; head -c 6000 build/i18n/check.md; exit \$s"
}
audiotest() {
  js "mkdir -p build/audiotest && gcc -O2 -Wall -Wno-unused-parameter \$(sdl2-config --cflags) -o build/audiotest/audiotest testkit/audiotest.c host/audio.c \$(sdl2-config --libs) -lm && build/audiotest/audiotest build/audiotest"
  python3 testkit/audiocheck.py build/audiotest
}

release() {
  OPT=-O3; bake; u3arm
  K="build/pak/Ultima III.pak"
  rm -rf build/pak && mkdir -p "$K/data/data" "$K/data/graphics"
  cp build/u3-arm-O3.s "$K/u3"; cp build/u3.qbc "$K/u3.qbc"; cp pak/README.md "$K/README.md"
  cp ../ultima3/web/public/data/resources.json "$K/data/data/"
  graphics "$K/data/graphics"   # the twelve tile sets, the baked art, the Castilian fonts
  # sound: the Standard effects, the Lairware (Mac) effects, the QuickTime tunes
  mkdir -p "$K/data/sounds/standard" "$K/data/music"
  cp ../ultima3/web/public/sounds/*.wav "$K/data/sounds/"; cp ../ultima3/web/public/sounds/standard/*.wav "$K/data/sounds/standard/"
  cp ../ultima3/web/public/music/*.mov "$K/data/music/"
  du -sh "$K"
}

# Phase 0
bench() {
  js "for e in bench startup viewbench soak; do
        $ESB js/\$e.ts --alias:node:fs=./js/shims/fs.ts --alias:node:path=./js/shims/path.ts --alias:node:url=./js/shims/url.ts --outfile=build/\$e.js
      done; cp js/bridge.js build/bridge.js; cp ../ultima3/web/public/data/resources.json build/resources.json; ls -l build/*.js"
}
x86() { js "gcc $OPT $CDEFS -o build/u3bench-x86 $QSRC host/u3bench.c -lm -lpthread && echo built build/u3bench-x86"; }
arm() {
  armc "$ARMCC $OPT $ARMFLAGS $CDEFS -o build/u3bench-arm$OPT $QSRC host/u3bench.c -lm -lpthread &&
    /opt/rg35xx/bin/arm-buildroot-linux-gnueabihf-strip -o build/u3bench-arm$OPT.s build/u3bench-arm$OPT && echo built build/u3bench-arm$OPT"
}

case ${1:-u3} in
  u3) bake; u3js; u3x86; qbc; u3arm ;;
  bake) bake ;; u3js) u3js ;; u3x86) u3x86 ;; u3arm) u3arm ;; qbc) qbc ;; release) release ;; audiotest) audiotest ;; catalogue) catalogue ;; i18ncheck) i18ncheck ;;
  bench) bench ;; x86) x86 ;; arm) arm ;;
  *) echo "unknown target $1" >&2; exit 2 ;;
esac
