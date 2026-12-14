# start-all.ps1 — تشغيل Backend (Python FastAPI) + Frontend (Next.js) معاً محلياً.
#
# الاستخدام (من داخل extruct):
#   powershell -ExecutionPolicy Bypass -File _run\start-all.ps1
#
# يُشغّل:
#   1. Python FastAPI على http://127.0.0.1:8000
#   2. Next.js dev على http://localhost:3001 (اتصال مباشر بالbackend على 8000)
#
# ملاحظة: نستخدم المنفذ 3001 لأن المنفذ 3000 قد يكون محجوزاً بمشروع آخر.
# لتغيير منفذ الواجهة عدّل المتغير $WEB_PORT أدناه.
#
# لوقفها: رُنّ `powershell -File _run\stop-all.ps1` أو أغلق نوافذها.

$ErrorActionPreference = "Stop"

# ── منفذ الواجهة (عدّله إن أردت) ──
$WEB_PORT = 3001

$ROOT = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ROOT = Resolve-Path (Join-Path $ROOT "..")
$PY_DIR = Join-Path $ROOT "mini-services\py-extractor"
$WEB_DIR = $ROOT
$LOG_DIR = Join-Path $ROOT "logs"
New-Item -ItemType Directory -Force -Path $LOG_DIR | Out-Null

Write-Host "=== extruct local stack ===" -ForegroundColor Cyan
Write-Host "ROOT: $ROOT" -ForegroundColor DarkGray

# ── كشف مشغّل Python حقيقي ──
# ملاحظة Windows: أمر "python" قد يكون مجرد اختصار وهمي من Microsoft Store
# (App Execution Alias) لا يشغّل شيئاً ويطبع رسالة توجيه للمتجر. نفضّل مشغّل
# "py" الرسمي، ونتحقق فعلياً من أن الأمر يشغّل Python قبل استخدامه.
function Resolve-Python {
    $py = Get-Command py -ErrorAction SilentlyContinue
    if ($py) {
        try {
            & $py.Source -3 -c "import sys" 2>$null
            if ($LASTEXITCODE -eq 0) { return @{ Exe = $py.Source; Pre = @('-3') } }
        } catch {}
    }
    $py = Get-Command python -ErrorAction SilentlyContinue
    if ($py -and $py.Source -notmatch '\\WindowsApps\\') {
        try {
            & $py.Source -c "import sys" 2>$null
            if ($LASTEXITCODE -eq 0) { return @{ Exe = $py.Source; Pre = @() } }
        } catch {}
    }
    throw "لم يُعثر على مشغّل Python حقيقي. ثبّت Python ثم أعد المحاولة (أمر 'py' أو 'python')."
}

# 1) Backend Python
$pyPortBusy = (Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue | Measure-Object).Count
if ($pyPortBusy -gt 0) {
    Write-Host "[1/2] Backend already running on port 8000" -ForegroundColor Green
    $py = $null
} else {
    $PY = Resolve-Python
    Write-Host ("[1/2] Starting Python FastAPI on http://127.0.0.1:8000 ... (python: {0})" -f $PY.Exe) -ForegroundColor Yellow
    $pyArgs = $PY.Pre + @("-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", "8000")
    $py = Start-Process -FilePath $PY.Exe `
        -ArgumentList $pyArgs `
        -WorkingDirectory $PY_DIR `
        -RedirectStandardOutput (Join-Path $LOG_DIR "py.out.log") `
        -RedirectStandardError  (Join-Path $LOG_DIR "py.err.log") `
        -WindowStyle Hidden -PassThru
    $py.Id | Set-Content -Encoding ascii (Join-Path $LOG_DIR "py.pid")
}

# 2) Frontend Next.js — على المنفذ $WEB_PORT
$webPortBusy = (Get-NetTCPConnection -LocalPort $WEB_PORT -State Listen -ErrorAction SilentlyContinue | Measure-Object).Count
if ($webPortBusy -gt 0) {
    Write-Host "[2/2] Frontend already running on port $WEB_PORT" -ForegroundColor Green
    $web = $null
} else {
    Write-Host "[2/2] Starting Next.js dev on http://localhost:$WEB_PORT ..." -ForegroundColor Yellow
    # scripts/dev.js يقرأ PORT من البيئة ويمرّره لـ Next.js
    $env:PORT = "$WEB_PORT"
    if (-not $env:NEXT_PUBLIC_PY_BASE) { $env:NEXT_PUBLIC_PY_BASE = "http://127.0.0.1:8000/api" }
    $web = Start-Process -FilePath "node" `
        -ArgumentList "scripts\dev.js" `
        -WorkingDirectory $WEB_DIR -WindowStyle Hidden -PassThru
}

# انتظار حتى يستجيب الـ Backend والـ Frontend
$okPy = $false
$okWeb = $false
for ($i = 0; $i -lt 30; $i++) {
    if (-not $okPy) {
        try {
            $r = Invoke-WebRequest -Uri "http://127.0.0.1:8000/api/health" -UseBasicParsing -TimeoutSec 2
            if ($r.StatusCode -eq 200) { $okPy = $true }
        } catch {}
    }
    if (-not $okWeb) {
        try {
            $r = Invoke-WebRequest -Uri "http://localhost:$WEB_PORT/" -UseBasicParsing -TimeoutSec 2
            if ($r.StatusCode -eq 200) { $okWeb = $true }
        } catch {}
    }
    if ($okPy -and $okWeb) { break }
    Start-Sleep -Seconds 1
}

if ($okPy) {
    Write-Host "Backend ready:  http://127.0.0.1:8000/api/health" -ForegroundColor Green
} else {
    Write-Host "Backend not responding - check logs\py.err.log" -ForegroundColor Red
}
if ($okWeb) {
    Write-Host "Frontend ready: http://localhost:$WEB_PORT" -ForegroundColor Green
} else {
    Write-Host "Frontend not responding yet - check dev.log" -ForegroundColor Yellow
}

$pyId = if ($py) { $py.Id } else { "-" }
$webId = if ($web) { $web.Id } else { "-" }
Write-Host ("Backend PID: {0} | Frontend PID: {1}" -f $pyId, $webId) -ForegroundColor Gray
Write-Host "Stop: powershell -File _run\stop-all.ps1" -ForegroundColor Gray
