$ErrorActionPreference = 'Stop'

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$metadata = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
if ($metadata.version -notmatch '^\d+\.\d+\.\d+$') { throw '软件版本格式无效。' }
$runtime = Join-Path $root 'runtime'
$hashes = @{
  'node.exe' = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
  'ffmpeg.exe' = 'ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07'
}
foreach ($binary in $hashes.Keys) {
  $file = Join-Path $runtime $binary
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hashes[$binary]) {
    throw "随包组件校验不匹配 $binary"
  }
}

$output = Join-Path $root 'release'
$scratch = Join-Path $root '.qa'
New-Item -ItemType Directory -Path @($output, $scratch) -Force | Out-Null
$stage = Join-Path $scratch ('portable-v' + $metadata.version)
$target = Join-Path $output ('suno-free-grabber-v' + $metadata.version + '-windows-x64.zip')
if (Test-Path -LiteralPath $target) { throw '该版本 ZIP 已存在，请先将它移出 release。' }
if (Test-Path -LiteralPath $stage) { throw '该版本的打包临时目录已存在。' }
$app = Join-Path $stage 'suno-free-grabber'
New-Item -ItemType Directory -Path @($stage, $app, (Join-Path $app 'runtime')) | Out-Null
foreach ($file in @('启动.cmd','README.md','CHANGELOG.md','LICENSE','package.json','suno-free-grabber.mjs','suno-grab.mjs')) {
  Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $app $file)
}
Copy-Item -LiteralPath (Join-Path $root 'app') -Destination (Join-Path $app 'app') -Recurse
foreach ($file in @('node.exe','Node-LICENSE.txt','ffmpeg.exe','FFmpeg-LICENSE.txt','FFmpeg-README.txt')) {
  Copy-Item -LiteralPath (Join-Path $runtime $file) -Destination (Join-Path $app ('runtime/' + $file))
}
tar.exe -a -cf $target -C $stage 'suno-free-grabber'
if ($LASTEXITCODE -ne 0) { throw '生成 ZIP 失败。' }
$artifact = Get-Item -LiteralPath $target
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $artifact.FullName).Hash.ToLowerInvariant()
"$hash  $($artifact.Name)" | Set-Content -LiteralPath ($artifact.FullName + '.sha256') -Encoding ascii
[pscustomobject]@{ Zip = $artifact.FullName; Bytes = $artifact.Length; SHA256 = $hash } | Format-List
