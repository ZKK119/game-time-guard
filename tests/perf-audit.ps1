param([string]$OutputDirectory = (Join-Path $env:TEMP 'sg-perf-benchmark'))
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$exe = Join-Path $OutputDirectory 'PerfAudit.exe'
& $csc /nologo /target:exe /main:PerfAudit "/out:$exe" /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Management.dll /r:System.Web.Extensions.dll (Join-Path $repoRoot 'desktop/Guard.cs') (Join-Path $PSScriptRoot 'PerfAudit.cs')
if ($LASTEXITCODE -ne 0) { throw 'Performance fixture compilation failed.' }
& $exe $OutputDirectory
if ($LASTEXITCODE -ne 0) { throw 'Performance fixture failed.' }
