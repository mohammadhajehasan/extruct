#Requires -Version 5.1
<#
  scripts/build-desktop.ps1
  يبني تطبيق سطح المكتب (Tauri/Rust) كاملاً على Windows:
    1) يبني خدمة Python (FastAPI) كـ onedir عبر PyInstaller
    2) ينسخ dist/py-extractor إلى src-tauri/binaries/py-extractor
    3) ينفّذ npx tauri build (يستدعي npm run build:desktop تلقائياً ثم يبني EXE + مثبّت NSIS)

  الاستخدام:
    powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
    powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1 -SkipBackend   # إعادة استخدام dist الحالي
#>
param(
  [switch]$SkipBackend
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$pyDir = Join-Path $root "mini-services\py-extractor"
$distDir = Join-Path $pyDir "dist\py-extractor"
$targetDir = Join-Path $root "src-tauri\binaries\py-extractor"

if (-not $SkipBackend) {
  Write-Host "==> [1/3] PyInstaller: building py-extractor (onedir)..." -ForegroundColor Cyan
  $pyArgs = @(
    "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir", "--console",
    "--name", "py-extractor", "--paths", ".",
    "--collect-submodules", "uvicorn", "--collect-submodules", "core",
    "--collect-all", "pyzbar", "--collect-all", "arabic_reshaper", "--collect-all", "pytesseract",
    "--collect-data", "reportlab", "--collect-data", "certifi",
    "--add-data", "assets;assets",
    "--hidden-import", "uvicorn.logging",
    "--hidden-import", "uvicorn.loops.auto",
    "--hidden-import", "uvicorn.protocols.http.auto",
    "--hidden-import", "uvicorn.protocols.http.h11_impl",
    "--hidden-import", "uvicorn.protocols.websockets.auto",
    "--hidden-import", "uvicorn.lifespan.on",
    # استثناءات اختيارية ضخمة (pytesseract/pymupdf/openpyxl/openai تستوردها داخل try/except)
    "--exclude-module", "pandas", "--exclude-module", "pyarrow", "--exclude-module", "scipy",
    "--exclude-module", "torch", "--exclude-module", "torchvision", "--exclude-module", "torchaudio",
    "--exclude-module", "tensorflow", "--exclude-module", "onnxruntime", "--exclude-module", "matplotlib",
    "--exclude-module", "fsspec", "--exclude-module", "win32com", "--exclude-module", "cryptography",
    "--exclude-module", "sklearn", "--exclude-module", "skimage", "--exclude-module", "transformers",
    "--exclude-module", "IPython", "--exclude-module", "pytest",
    "desktop_server.py"
  )
  Push-Location $pyDir
  try {
    & python @pyArgs
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }
}

if (-not (Test-Path (Join-Path $distDir "py-extractor.exe"))) {
  throw "Backend build not found at $distDir\py-extractor.exe"
}

Write-Host "==> [2/3] Copying backend into src-tauri/binaries/py-extractor..." -ForegroundColor Cyan
Remove-Item -Recurse -Force $targetDir -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force (Split-Path -Parent $targetDir) | Out-Null
Copy-Item -Recurse $distDir $targetDir

Write-Host "==> [3/3] tauri build (Next static export + Rust release + NSIS installer)..." -ForegroundColor Cyan
Push-Location $root
try {
  & npx tauri build
  if ($LASTEXITCODE -ne 0) { throw "tauri build failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "DONE. Installer:" -ForegroundColor Green
Write-Host "  $root\src-tauri\target\release\bundle\nsis\" -ForegroundColor Green
