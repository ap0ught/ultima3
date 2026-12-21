// SPDX-License-Identifier: GPL-3.0-or-later
# Bundler / reference image for the Ultima III port: node 22, esbuild and typescript (pinned), and SDL2 + SDL2_image
# headers for the x86 headless build of the u3 host (Phase 1); Skia (@napi-rs/canvas) and DejaVu fonts to paint at
# build time the art upstream paints with Canvas 2D at run time (Phase 4: js/tools/prebake.ts).
FROM node:22
RUN apt-get update && apt-get install -y --no-install-recommends libsdl2-dev libsdl2-image-dev fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/js && cd /opt/js && npm init -y >/dev/null \
 && npm install --no-audit --no-fund esbuild@0.25.10 typescript@5.9.3 @napi-rs/canvas@0.1.80 >/dev/null \
 && ln -s /opt/js/node_modules/.bin/esbuild /usr/local/bin/esbuild \
 && ln -s /opt/js/node_modules/.bin/tsc /usr/local/bin/tsc
ENV NODE_PATH=/opt/js/node_modules
