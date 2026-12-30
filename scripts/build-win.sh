#!/usr/bin/env bash
# WSL -> Windows x64 免安装目录和 NSIS 安装包，共用经自检的独立后端。
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/desktop-env.sh"
desktop_env
dir_only=''
for arg in "$@"; do
  case $arg in
    --dir-only) dir_only=1 ;;
    *) fail "未知参数：$arg" ;;
  esac
done
require bun pnpm python3 mountpoint sha256sum "$BIN/electron-builder"
exec 8>"$STATE/build-win.lock"
flock -n 8 || fail '已有 Windows 构建在运行'
mountpoint -q /mnt/d || fail 'Windows D 盘没有挂载到 /mnt/d'
out=/mnt/d/editvmd
target="$out/win-unpacked"
[[ ! -L $out && ! -L $target ]] || fail '输出目录不能是符号链接'
mkdir -p "$out"
[[ -w $out ]] || fail 'D 盘输出目录不可写'
ps=(/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)
if [[ -x /init && -S ${WSL_INTEROP:-} ]]; then ps=(/init "${ps[@]}"); fi
check_process() {
  local result
  result=$(EDITVMD_CLOSE="$1" WSLENV="${WSLENV:+$WSLENV:}EDITVMD_CLOSE" "${ps[@]}" -NoProfile -NonInteractive -Command '
    $ErrorActionPreference="Stop"
    $path="D:\editvmd\win-unpacked\editVMD.exe"
    $me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    function Targets {
      foreach ($p in (Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "editVMD.exe" })) {
        if (!$p.ExecutablePath) { throw "Unresolved editVMD path" }
        if ($p.ExecutablePath -ne $path) { continue }
        if ((Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -ne $me) { throw "Other user owns editVMD" }
        $p
      }
    }
    $apps=@(Targets)
    if ($apps.Count -and $env:EDITVMD_CLOSE -eq "yes") {
      foreach ($p in $apps) {
        $proc=Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
        if ($proc -and $proc.Path -eq $path -and $proc.MainWindowHandle -ne 0) { [void]$proc.CloseMainWindow() }
      }
      for ($i=0; $i -lt 30 -and $apps.Count; $i++) { Start-Sleep -Milliseconds 500; $apps=@(Targets) }
    }
    if ($apps.Count) { throw "Target still running" }
    Write-Output "TARGET_COUNT=0"
  ') || fail 'Windows 进程查询或关闭失败，请保存工作并退出免安装版'
  [[ ${result//$'\r'/} == TARGET_COUNT=0 ]] || fail '未确认目标进程已退出'
  echo '[editVMD] Windows 目标进程数：0'
}
version=$(node -p 'require(process.argv[1]).version' "$FRONT/node_modules/electron/package.json")
zip="electron-v$version-win32-x64.zip"
digest=$(node -p 'require(process.argv[1])[process.argv[2]]' "$FRONT/node_modules/electron/checksums.json" "$zip")
cache=${ELECTRON_CACHE:-${XDG_CACHE_HOME:-$USER_DIR/.cache}/electron}
runtime=''
for file in "$cache/$zip" "$cache"/*/"$zip"; do
  [[ -f $file ]] || continue
  if printf '%s  %s\n' "$digest" "$file" | sha256sum -c -; then runtime=$file; break; fi
done
[[ -n $runtime ]] || fail "缺少校验通过的 $zip，请设置 ELECTRON_CACHE 指向缓存目录"
check_process yes
require wslpath
build_path=$("${ps[@]}" -NoProfile -NonInteractive -Command 'Write-Output "$env:LOCALAPPDATA\editvmd-build"')
build_path=$(wslpath -u "${build_path//$'\r'/}")
backend="$build_path/dist/editvmd-backend"
WSLENV="${WSLENV:+$WSLENV:}EDITVMD_SOURCE/p" EDITVMD_SOURCE="$ROOT/backend" "${ps[@]}" -NoProfile -NonInteractive -Command '
  $ErrorActionPreference="Stop"
  $b="$env:LOCALAPPDATA\editvmd-build"
  $src=$env:EDITVMD_SOURCE
  if (!(Test-Path "$src\desktop.spec")) { throw "Missing backend source" }
  $py="$b\cp311\Scripts\python.exe"
  if (!(Test-Path $py)) { uv venv --python 3.11 "$b\cp311"; if ($LASTEXITCODE) {exit $LASTEXITCODE} }
  uv pip install --python $py -r "$src\requirements-windows.txt"
  if ($LASTEXITCODE) {exit $LASTEXITCODE}
  & $py -I -m PyInstaller --clean --log-level WARN --noconfirm --workpath "$b\work" --distpath "$b\dist" "$src\desktop.spec"
  if ($LASTEXITCODE) {exit $LASTEXITCODE}
  $env:PATH="$env:SystemRoot\System32;$env:SystemRoot"
  & "$b\dist\editvmd-backend\editvmd-backend.exe" --self-test
  exit $LASTEXITCODE
' || fail 'Windows 独立后端构建或自检失败'
[[ -s $backend/editvmd-backend.exe ]] || fail '找不到独立后端'
mkdir -p "$STATE/windows"
if [[ -e $STATE/windows/editvmd-backend ]]; then
  mv -T "$STATE/windows/editvmd-backend" "$(mktemp -d "$STATE/previous-XXXXXXXX")/editvmd-backend"
fi
cp -r -- "$backend" "$STATE/windows/"
export npm_config_offline=true COREPACK_ENABLE_NETWORK=0 CSC_IDENTITY_AUTO_DISCOVERY=false
node -e 'require("node:child_process").execFileSync("bun",["run","build:desktop"],{cwd:process.argv[1],stdio:"inherit"})' "$FRONT"
stage=$(mktemp -d "$out/.build-XXXXXXXX")
echo "[editVMD] 临时目录：$stage"
targets=(dir)
[[ $dir_only ]] || targets+=(nsis)
"$BIN/electron-builder" --projectDir "$FRONT" --win "${targets[@]}" --x64 --publish never \
  --config.directories.output="$stage" --config.electronDist="$runtime" \
  --config.npmRebuild=false
new="$stage/win-unpacked"
python3 - "$new" "$FRONT" <<'PY'
import json, mmap, struct, sys
from pathlib import Path
package, front = map(Path, sys.argv[1:])
with (package / 'editVMD.exe').open('rb') as exe:
    exe.seek(60)
    exe.seek(int.from_bytes(exe.read(4), 'little'))
    if exe.read(6) != b'PE\0\0\x64\x86':
        sys.exit('Windows x64 PE 检查失败')
    # rcedit 将 ICO 目录中的各尺寸图像原样写入 EXE。
    ico = (front / 'build/icon.ico').read_bytes()
    reserved, kind, count = struct.unpack_from('<HHH', ico)
    if (reserved, kind) != (0, 1) or not count:
        sys.exit('无效的 Windows 图标')
    with mmap.mmap(exe.fileno(), 0, access=mmap.ACCESS_READ) as image:
        for i in range(count):
            size, offset = struct.unpack_from('<II', ico, 6 + i * 16 + 8)
            if not size or offset + size > len(ico) or image.find(ico[offset:offset + size]) < 0:
                sys.exit('editVMD.exe 未嵌入项目图标')
    print('MATCH build/icon.ico')
with (package / 'resources/app.asar').open('rb') as f:
    _, size, _, length = struct.unpack('<IIII', f.read(16))
    root = json.loads(f.read(length))
    for name in ('dist-electron/main.js', 'dist-electron/runtime-log.js', 'dist-electron/preload.cjs', 'dist/index.html'):
        entry = root
        for part in name.split('/'):
            entry = entry['files'][part]
        f.seek(8 + size + int(entry['offset']))
        if f.read(entry['size']) != (front / name).read_bytes():
            sys.exit('包内文件不一致：' + name)
        print('MATCH', name)
PY
setup="editVMD_Setup_$(node -p 'require(process.argv[1]).version' "$FRONT/package.json").exe"
[[ $dir_only ]] || [[ -s $stage/$setup ]] || fail '缺少 NSIS 安装包'
diff -qr "$STATE/windows/editvmd-backend" "$new/resources/editvmd-backend" || fail '后端资源不完整'
WSLENV="${WSLENV:+$WSLENV:}EDITVMD_TEST_EXE/p" EDITVMD_TEST_EXE="$new/resources/editvmd-backend/editvmd-backend.exe" "${ps[@]}" -NoProfile -NonInteractive -Command '
  $ErrorActionPreference="Stop"
  $env:PATH="$env:SystemRoot\System32;$env:SystemRoot"
  $out = & $env:EDITVMD_TEST_EXE --self-test
  $code = $LASTEXITCODE
  foreach ($line in $out) { Write-Host $line }
  if ($code -ne 0 -or ($out -join "`n") -notmatch "L1_DUAL_REFERENCE_OK") { exit 1 }
  exit 0
' || fail '发布包自检失败（退出非0或缺少 L1_DUAL_REFERENCE_OK）'
# 只切换打包目录，不动 D:\editvmd 下的其他文件。保留旧目录以便回退。
check_process no
if [[ -e $target ]]; then
  # Only carry diagnostics into the portable build after the installer is sealed.
  if [[ -d $target/log && ! -L $target/log ]]; then
    mkdir -p "$new/log"
    for logfile in "$target"/log/{desktop,backend,renderer}.log{,.1,.2,.3}; do
      if [[ -f $logfile && ! -L $logfile ]]; then cp -- "$logfile" "$new/log/"; fi
    done
  fi
  mv -T -- "$target" "$stage/previous"
  echo "[editVMD] 旧版备份：$stage/previous"
fi
if ! mv -T -- "$new" "$target"; then
  if [[ -d $stage/previous && ! -e $target ]]; then mv -T -- "$stage/previous" "$target"; fi
  fail '替换失败，请检查目录占用和备份'
fi
[[ -s $target/editVMD.exe && -s $target/resources/app.asar && -s $target/resources/editvmd-backend/editvmd-backend.exe ]] || fail '最终产物不完整'
if ! [[ $dir_only ]]; then
  mkdir -p "$FRONT/release"
  for file in "$setup" "$setup.blockmap"; do
    [[ -s $stage/$file ]] || continue
    if [[ -e $FRONT/release/$file ]]; then cp -- "$FRONT/release/$file" "$stage/previous-$file"; fi
    cp -- "$stage/$file" "$FRONT/release/$file.tmp"
    mv -T -- "$FRONT/release/$file.tmp" "$FRONT/release/$file"
  done
  echo "安装包：$FRONT/release/$setup"
fi
echo '免安装版已更新：D:\editvmd\win-unpacked\editVMD.exe（必须保留整个 win-unpacked 目录）'
