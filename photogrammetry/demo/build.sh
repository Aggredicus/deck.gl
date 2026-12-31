#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
out="$PWD/dist/field-atlas"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$out"
# Use an explicit allowlist. Never publish local projects, logs or original photos.
cp photogrammetry/demo/{index.html,demo.js,demo.css,brighton.webp,cloud.bin,cameras.webp,flight.json,DATA-LICENSE.txt} "$tmp/"
cp photogrammetry/static/{editor.js,editor.css} "$tmp/"
cp LICENSE "$tmp/DECK-LICENSE.txt"
(
  cd "$tmp"
  npm pack --silent --ignore-scripts deck.gl@10.0.0-rc.3
  echo '762803033a5628dbee2e67682c4cca3730108507f7784728f4bcb55ffa211fa3  deck.gl-10.0.0-rc.3.tgz' | sha256sum -c -
  tar -xOf deck.gl-10.0.0-rc.3.tgz package/dist.min.js > deck.min.js
  node --input-type=module --check < demo.js
  node --input-type=module --check < editor.js
  node -e "const f=require('./flight.json'); if(f.centers.length!==18||f.bounds.length!==4||require('fs').statSync('cloud.bin').size!==60000*13)process.exit(1)"
)
git archive --format=zip -o "$tmp/Field-Atlas.zip" HEAD LICENSE \
  photogrammetry/{.dockerignore,.gitignore,Dockerfile,compose.yaml,README.md,PLAN.md,Start-Field-Atlas.cmd,Start-Field-Atlas.sh,engine.py,review.py,media.py,alignment.py,static/editor.js,static/editor.css,static/exif.js,server.py,test_atlas.py,static/app.js,static/index.html,static/style.css}
unzip -tq "$tmp/Field-Atlas.zip"
for file in index.html demo.js demo.css editor.js editor.css cameras.webp brighton.webp cloud.bin flight.json DATA-LICENSE.txt DECK-LICENSE.txt deck.min.js Field-Atlas.zip; do
  test -s "$tmp/$file"
  cp "$tmp/$file" "$out/"
done
