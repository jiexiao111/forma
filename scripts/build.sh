#!/bin/bash
# Build a self-contained resource bundle. Node and the Codex app are runtime dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
out="$root/build"
name=Forma
identifier=com.github.jiexiao111.forma
if [[ $# == 1 && $1 == --test ]]; then
  name="Forma Test"
  identifier="$identifier.test"
elif [[ $# != 0 ]]; then
  echo "Usage: scripts/build.sh [--test]" >&2
  exit 1
fi
bundle="$out/$name.app"
mkdir -p "$out"
stage=$(mktemp -d "$out/.stage.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/$name.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Helpers" "$contents/Resources" "$stage/Forma.iconset"
export COPYFILE_DISABLE=1
arch=$(uname -m)
swift=(/usr/bin/xcrun --sdk macosx swiftc -swift-version 5 -target "$arch-apple-macosx13.0" -module-cache-path "$out/ModuleCache")
if [[ "$name" == "Forma Test" ]]; then swift+=(-D FORMA_TEST); fi
"${swift[@]}" -O mac/Icon.swift mac/Service.swift mac/CodexMove.swift mac/PreviewWindow.swift mac/FileEditor.swift mac/HoverName.swift mac/FilesWindow.swift mac/Forma.swift -o "$contents/MacOS/$name"
"${swift[@]}" mac/Icon.swift mac/MakeIcon.swift -o "$stage/MakeIcon"
"$stage/MakeIcon" "$stage/Forma.iconset"
/usr/bin/iconutil -c icns "$stage/Forma.iconset" -o "$contents/Resources/Forma.icns"
cp mac/Info.plist "$contents/"
dirs=(service web)
required=(service/profile.mjs service/file-sync.mjs)
if [[ "$name" == "Forma Test" ]]; then
  for key in CFBundleName CFBundleDisplayName CFBundleExecutable; do
    /usr/bin/plutil -replace "$key" -string "$name" "$contents/Info.plist"
  done
  /usr/bin/plutil -replace CFBundleIdentifier -string "$identifier" "$contents/Info.plist"
else
  "${swift[@]}" -O mac/Trash.swift -o "$contents/Helpers/FormaTrash"
  dirs+=(bin skills)
  required+=(service/cli.mjs service/codex.mjs service/comment-wake.mjs bin/forma skills/forma/SKILL.md)
fi
/usr/bin/plutil -lint "$contents/Info.plist"
for dir in "${dirs[@]}"; do
  /usr/bin/rsync -r --exclude='.*' --exclude='node_modules' --exclude='test' --exclude='tests' --exclude='*.test.*' "$dir" "$contents/Resources/"
done
if [[ "$name" == "Forma Test" ]]; then
  # Test builds contain neither a production launcher nor a live Codex bridge.
  cp scripts/test-profile.mjs "$contents/Resources/service/profile.mjs"
  cp scripts/test-file-sync.mjs "$contents/Resources/service/file-sync.mjs"
  rm "$contents/Resources/service/cli.mjs" "$contents/Resources/service/codex.mjs" "$contents/Resources/service/comment-wake.mjs"
else
  chmod 755 "$contents/Resources/bin/forma" "$contents/Resources/skills/forma/scripts/forma"
fi
for path in "${required[@]}" service/main.mjs service/comments.mjs service/desktop-move.mjs service/addresses.mjs service/agent-documents.mjs service/workspace.mjs service/rename.mjs service/materials.mjs web/index.html web/names.js web/editor.js web/chatmarks.js web/images.js web/zoom.html web/zoom.js web/reader.html web/reader.js web/tables.js web/tablemenu.js web/tablewidths.js web/tableorder.js web/vendor.js web/app.js web/styles.css web/workspace.js web/materials.js web/materials.css web/fonts/font.css web/fonts/public-sans.woff2 web/fonts/OFL.txt; do
  if [[ ! -s "$contents/Resources/$path" ]]; then echo "Missing required resource $path" >&2; exit 1; fi
done
if [[ "$name" == "Forma Test" ]]; then
  /usr/bin/codesign --force --sign - --identifier "$identifier" "$app"
else
  # Sign the release input digest along with the app. An older bundle without
  # this record needs one normal verified install before it can be recognized.
  node --input-type=module -e 'import {inputs} from "./scripts/update-checks.mjs"; console.log(inputs(".").app)' > "$contents/Resources/forma-inputs"
  node scripts/signing.mjs "$app"
fi
/usr/bin/codesign --verify --deep --strict "$app"
if [[ -e "$bundle" ]]; then
  if [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$bundle/Contents/Info.plist")" != "$identifier" ]]; then
    echo "Refusing to replace another app at $bundle" >&2
    exit 1
  fi
  mv "$bundle" "$stage/previous.app"
fi
mv "$app" "$bundle"
echo "$bundle"
