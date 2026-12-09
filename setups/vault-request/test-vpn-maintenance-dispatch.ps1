# Run locally in a disposable PowerShell process. No real handlers or SSH.
param([switch] $Child)
$ErrorActionPreference = 'Stop'
if ($Child) {
    . (Join-Path $PSScriptRoot 'vpn-maintenance-dispatch.ps1')
    Invoke-VpnMaintenanceDispatch -Token $env:VPN_FAKE_TOKEN `
        -Status { 'fake-status' } -RestartAgent { 'fake-agent' } -RestartEdge { 'fake-edge' }
    exit 0
}
$exe = (Get-Process -Id $PID).Path
$before = $env:VPN_FAKE_TOKEN
function Assert-Dispatch([string] $token, [string] $line, [int] $code) {
    $env:VPN_FAKE_TOKEN = $token
    $actual = @(& $exe -NoProfile -NonInteractive -File $PSCommandPath -Child)
    if ($LASTEXITCODE -ne $code -or $actual.Count -ne 1 -or $actual[0] -cne $line) {
        throw 'unexpected dispatch result'
    }
}
try {
    Assert-Dispatch 'status' 'fake-status' 0
    Assert-Dispatch 'restart-agent' 'fake-agent' 0
    Assert-Dispatch 'restart-edge' 'fake-edge' 0
    foreach ($bad in @('', 'Status', ' status', 'status ', "status`n", 'relogin', 'status;restart-edge', '*')) {
        Assert-Dispatch $bad 'DENIED' 2
    }
} finally {
    $env:VPN_FAKE_TOKEN = $before
}
'PASS maintenance dispatch'
