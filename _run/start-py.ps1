# -*- coding: utf-8 -*-
# تشغيل خدمة الاستخراج Python (FastAPI) على المنفذ 8000
$ErrorActionPreference = 'Continue'
$root = 'C:\Users\Ahmad\Desktop\final-extruct'
$app = Join-Path $root 'extruct\mini-services\py-extractor'
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$busy = (Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue | Measure-Object).Count
if ($busy -gt 0) {
  Write-Output "SKIP: port 8000 already in use"
  exit 0
}

# ملاحظة: أمر "python" على Windows قد يكون اختصاراً وهمياً من المتجر (لا يشغّل شيئاً).
# نفضّل مشغّل "py" الرسمي مع التحقق من وجوده، وإلا نستخدم python الحقيقي.
$pythonExe = 'py'
$pythonPre = @('-3')
$pyCmd = Get-Command py -ErrorAction SilentlyContinue
if (-not $pyCmd) {
  $pyCmd = Get-Command python -ErrorAction SilentlyContinue
  if ($pyCmd -and $pyCmd.Source -notmatch '\\WindowsApps\\') { $pythonExe = $pyCmd.Source; $pythonPre = @() }
  else { Write-Output 'ERROR: no real Python interpreter found (py/python)'; exit 1 }
}

$p = Start-Process -FilePath $pythonExe `
  -ArgumentList ($pythonPre + @('-m','uvicorn','main:app','--host','0.0.0.0','--port','8000')) `
  -WorkingDirectory $app `
  -RedirectStandardOutput (Join-Path $logDir 'py.out.log') `
  -RedirectStandardError  (Join-Path $logDir 'py.err.log') `
  -WindowStyle Hidden -PassThru
$p.Id | Set-Content -Encoding ascii (Join-Path $logDir 'py.pid')
Write-Output ("STARTED py-extractor PID=" + $p.Id)
