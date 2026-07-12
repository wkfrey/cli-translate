# run_detector.ps1 -- start the local detection sidecar (models stay resident;
# cold load 5-20s, then ~2s per page). Run scripts\setup_dt_ocr.ps1 first.
# Env knobs: DT_OCR_PORT (default 8792), DT_OCR_HOME (default C:\dt_ocr).
$ErrorActionPreference = "Stop"

$dtHome = $env:DT_OCR_HOME
if (-not $dtHome) { $dtHome = "C:\dt_ocr" }
$venvPy = Join-Path $dtHome "venv\Scripts\python.exe"
if (-not (Test-Path $venvPy)) {
    throw "$venvPy not found -- run scripts\setup_dt_ocr.ps1 first"
}

$detector = Join-Path $PSScriptRoot "..\sidecar\detector.py"
& $venvPy $detector
