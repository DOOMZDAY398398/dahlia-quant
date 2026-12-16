#!/bin/zsh
# 构建 Dahlia Quant.app 并安装到 ~/Applications，同时在桌面放置替身
#   ./macapp/build.sh            构建 + 安装 + 桌面图标
#   ./macapp/build.sh --no-install  只构建到 macapp/build/
set -euo pipefail
HERE="${0:A:h}"
ROOT="${HERE:h}"
NAME="Dahlia Quant"
BUILD="$HERE/build"
APP="$BUILD/$NAME.app"

rm -rf "$BUILD" && mkdir -p "$BUILD"

echo "▸ 绘制图标"
swift "$HERE/icon/DrawIcon.swift" "$BUILD/icon_1024.png" >/dev/null
ICONSET="$BUILD/AppIcon.iconset"; mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s "$BUILD/icon_1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$BUILD/icon_1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$BUILD/AppIcon.icns"

echo "▸ 编译原生外壳"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -O -target arm64-apple-macos13.0 -o "$APP/Contents/MacOS/DahliaQuant" "$HERE/Sources/main.swift" \
  -framework AppKit -framework WebKit
cp "$BUILD/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleIdentifier</key><string>com.dahlia.quant</string>
  <key>CFBundleExecutable</key><string>DahliaQuant</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.finance</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>Dahlia Quant · 本地量化研究与模拟盘</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>DQProjectPath</key><string>$ROOT</string>
</dict></plist>
PLIST

codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
echo "✓ 已构建 $APP"

[[ "${1:-}" == "--no-install" ]] && exit 0

echo "▸ 安装到 ~/Applications"
mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/$NAME.app"
cp -R "$APP" "$HOME/Applications/"
touch "$HOME/Applications/$NAME.app"

echo "▸ 更新桌面图标"
# 旧的 HTML 替身移到废纸篓（可恢复）
OLD="$HOME/Desktop/quant_command_center.html的替身"
[[ -e "$OLD" ]] && osascript -e "tell application \"Finder\" to delete (POSIX file \"$OLD\" as alias)" >/dev/null 2>&1 || true
rm -f "$HOME/Desktop/$NAME"
osascript >/dev/null <<OSA
tell application "Finder"
  set a to make new alias file at (POSIX file "$HOME/Desktop" as alias) to (POSIX file "$HOME/Applications/$NAME.app" as alias)
  set name of a to "$NAME"
end tell
OSA
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$HOME/Applications/$NAME.app" >/dev/null 2>&1 || true
echo "✓ 完成：桌面已放置「$NAME」"
