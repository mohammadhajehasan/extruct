# stop-all.ps1 — إيقاف Backend + Frontend محلياً.
#
# الاستخدام:
#   powershell -ExecutionPolicy Bypass -File _run\stop-all.ps1
#
# يوقف: خدمة Python (uvicorn main:app) + واجهة Next.js (scripts/dev.js) على أي منفذ.

$ErrorActionPreference = "SilentlyContinue"

# ── منفذ الواجهة (يطابق $WEB_PORT في start-all.ps1) ──
$WEB_PORT = 3001

Write-Host "Stopping local stack..." -ForegroundColor Yellow

# 1) واجهة Next.js: أوقف أي node يشغّل scripts/dev.js (سواء 3000 أو 3001)
Get-Process node -ErrorAction SilentlyContinue | ForEach-Object {
    try {
        $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)" -ErrorAction SilentlyContinue).CommandLine
        if ($cmd -match "scripts[\\/]dev\.js") {
            Write-Host "Stopping frontend PID $($_.Id)" -ForegroundColor Gray
            Stop-Process -Id $_.Id -Force
        }
    } catch {}
}

# 2) احتياط: أوقف العملية المستمعة على منفذ الواجهة إن كانت من هذا المشروع
$conns = Get-NetTCPConnection -LocalPort $WEB_PORT -State Listen -ErrorAction SilentlyContinue
foreach ($c in $conns) {
    try {
        $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue).CommandLine
        if ($cmd -match "final-extruct") {
            Write-Host "Stopping frontend on port $WEB_PORT PID $($c.OwningProcess)" -ForegroundColor Gray
            Stop-Process -Id $c.OwningProcess -Force
        }
    } catch {}
}

# 3) خدمة Python (uvicorn main:app)
Get-Process python -ErrorAction SilentlyContinue | ForEach-Object {
    try {
        $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)" -ErrorAction SilentlyContinue).CommandLine
        if ($cmd -match "uvicorn.*main:app") {
            Write-Host "Stopping backend PID $($_.Id)" -ForegroundColor Gray
            Stop-Process -Id $_.Id -Force
        }
    } catch {}
}

Write-Host "Done." -ForegroundColor Green
