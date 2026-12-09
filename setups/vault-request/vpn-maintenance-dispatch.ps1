# Dispatch only, not an SSH endpoint. The caller supplies the three fixed local
# actions, never an action name, argument or script from the SSH client.
function Invoke-VpnMaintenanceDispatch {
    param(
        [AllowNull()][AllowEmptyString()][string] $Token,
        [Parameter(Mandatory)][scriptblock] $Status,
        [Parameter(Mandatory)][scriptblock] $RestartAgent,
        [Parameter(Mandatory)][scriptblock] $RestartEdge
    )
    if ([string]::Equals($Token, 'status', [StringComparison]::Ordinal)) { & $Status; return }
    if ([string]::Equals($Token, 'restart-agent', [StringComparison]::Ordinal)) { & $RestartAgent; return }
    if ([string]::Equals($Token, 'restart-edge', [StringComparison]::Ordinal)) { & $RestartEdge; return }
    [Console]::WriteLine('DENIED')
    exit 2
}
