# setup_dt_ocr.ps1 -- one-shot, idempotent deployment of the local detection
# stack (comic-text-detector onnx + manga-ocr) into C:\dt_ocr\.
#
# Scripted from the five pitfalls in detector_test/RESULTS.md:
#   1. Windows long-path: install under the short path C:\dt_ocr\ (torch's
#      header paths blow past 260 chars in deep directories).
#   2. numpy 2.x removed np.bool8/np.float_/np.int_: patch utils/io_utils.py.
#   3. setuptools >= 81 removed pkg_resources (yolov5_utils.py imports it):
#      pin setuptools < 81.
#   4. Hidden import-time deps of basemodel.py: wandb + torchsummary
#      (training-only, but import crashes without them).
#   5. transformers 5.x breaks manga-ocr 0.1.x (no pinned version upstream):
#      pin transformers == 4.46.3.
#
# PowerShell 5.1 compatible (no &&); safe to re-run at any time.
$ErrorActionPreference = "Stop"

$root = "C:\dt_ocr"
$venvPy = Join-Path $root "venv\Scripts\python.exe"
$repo = Join-Path $root "comic-text-detector"
$models = Join-Path $root "models"
$onnx = Join-Path $models "comictextdetector.pt.onnx"
$onnxUrl = "https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.2.1/comictextdetector.pt.onnx"

if (-not (Test-Path $root)) {
    New-Item -ItemType Directory -Force $root | Out-Null
    Write-Host "created $root"
}

if (-not (Test-Path $venvPy)) {
    Write-Host "creating venv..."
    python -m venv (Join-Path $root "venv")
    if (-not (Test-Path $venvPy)) { throw "venv creation failed" }
}

Write-Host "installing python packages (pip is idempotent; this is fast on re-runs)..."
& $venvPy -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed" }
& $venvPy -m pip install onnxruntime opencv-python numpy pillow
if ($LASTEXITCODE -ne 0) { throw "base packages failed" }
& $venvPy -m pip install manga-ocr
if ($LASTEXITCODE -ne 0) { throw "manga-ocr failed" }
# pitfall 4: wandb/torchsummary are imported by basemodel.py at import time
& $venvPy -m pip install torchvision shapely pyclipper wandb torchsummary sentencepiece
if ($LASTEXITCODE -ne 0) { throw "detector deps failed" }
# pitfall 3: pkg_resources removed in setuptools >= 81
& $venvPy -m pip install "setuptools<81"
if ($LASTEXITCODE -ne 0) { throw "setuptools pin failed" }
# pitfall 5: manga-ocr does not pin transformers; 5.x breaks AutoTokenizer
& $venvPy -m pip install "transformers==4.46.3"
if ($LASTEXITCODE -ne 0) { throw "transformers pin failed" }

if (-not (Test-Path $repo)) {
    Write-Host "cloning comic-text-detector..."
    git clone --depth 1 https://github.com/dmMaze/comic-text-detector.git $repo
    if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
}

if (-not (Test-Path $models)) { New-Item -ItemType Directory -Force $models | Out-Null }
if (-not (Test-Path $onnx)) {
    Write-Host "downloading comictextdetector.pt.onnx (~90MB)..."
    curl.exe -L -o $onnx $onnxUrl
    if ($LASTEXITCODE -ne 0) { throw "onnx download failed" }
}

# pitfall 2: numpy 2.x compatibility patch (no-op when already patched)
$ioUtils = Join-Path $repo "utils\io_utils.py"
if (Test-Path $ioUtils) {
    $content = Get-Content $ioUtils -Raw
    $patched = $content -replace "np\.bool8", "np.bool_"
    $patched = $patched -replace "np\.float_", "np.float64"
    $patched = $patched -replace "np\.int_", "np.int64"
    if ($patched -ne $content) {
        $patched | Out-File $ioUtils -Encoding utf8 -NoNewline
        Write-Host "patched utils\io_utils.py for numpy 2.x"
    } else {
        Write-Host "io_utils.py already numpy-2.x clean"
    }
} else {
    throw "io_utils.py not found under $repo -- clone incomplete?"
}

Write-Host ""
Write-Host "setup complete. Start the sidecar with scripts\run_detector.ps1"
Write-Host "(first start downloads the manga-ocr HF model, ~848MB, one time)"
