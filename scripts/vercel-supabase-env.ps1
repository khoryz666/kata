# Copies Kata's Supabase settings from .env.local to the Vercel project, without
# printing the secret. Run it from the repo folder in your own terminal:
#
#   powershell -ExecutionPolicy Bypass -File scripts\vercel-supabase-env.ps1
#
# It needs the Vercel CLI signed in to the company account (it asks you to log in if
# not), links this folder to the Vercel project "kata", and replaces three variables in
# Production and Preview. A new deployment picks them up (pushing to main makes one).

# Not "Stop": Windows PowerShell 5.1 turns any stderr text from a native CLI into a
# terminating error. Failures are caught from exit codes instead.
$ErrorActionPreference = "Continue"
$Scope = "seventhaxisrobots-4243"
$Project = "kata"  # the Vercel project (its domain is kata-seventh-axis.vercel.app)
$Names = @("SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY")
$Targets = @("production", "preview")

Set-Location (Split-Path -Parent $PSScriptRoot)
if (-not (Test-Path ".env.local")) { throw "No .env.local here. Run this from the Kata repo folder." }

# Read the values from .env.local (KEY=value lines).
$values = @{}
foreach ($line in Get-Content ".env.local") {
  if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*)\s*$') { $values[$Matches[1]] = $Matches[2] }
}
foreach ($name in $Names) {
  if (-not $values[$name]) { throw "$name is empty in .env.local." }
}
if ($values["SUPABASE_URL"] -notmatch '^https://[a-z0-9]{20}\.supabase\.co$') { throw "SUPABASE_URL doesn't look like a Supabase project URL." }
Write-Host "Project in .env.local: $($values['SUPABASE_URL'])"

# The Vercel CLI: on the path, or in npm's global folder (often not on PowerShell's path).
# The .cmd shim, because `cmd /c` below can't run the .ps1 one.
$cmd = Get-Command vercel.cmd -ErrorAction SilentlyContinue
$npmVercel = Join-Path (Join-Path $env:APPDATA "npm") "vercel.cmd"
$Vercel = if ($cmd) { $cmd.Source } elseif (Test-Path $npmVercel) { $npmVercel } else { $null }
if (-not $Vercel) { throw "Can't find the Vercel CLI. Install it with: npm install -g vercel" }
Write-Host "Vercel CLI: $Vercel"

# Signed in, and on the company's team? Otherwise sign in as the company.
function OnTeam { (& $Vercel teams ls 2>$null | Out-String) -match [regex]::Escape($Scope) }
$who = (& $Vercel whoami 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $who -or -not (OnTeam)) {
  if ($who) { Write-Host "The Vercel CLI is signed in as '$who', which isn't on $Scope." }
  $answer = Read-Host "Sign in to Vercel as the company account (seventhaxisrobots) now? [y/N]"
  if ($answer -notmatch '^[yY]') { throw "Stopped. Nothing was changed on Vercel." }
  & $Vercel login
  $who = (& $Vercel whoami 2>$null)
  if (-not (OnTeam)) { throw "'$who' still isn't on $Scope. Sign in with the account that owns kata-seventh-axis." }
}
Write-Host "Vercel user: $who"

& $Vercel link --yes --project $Project --scope $Scope
if ($LASTEXITCODE -ne 0) { throw "Couldn't link to $Scope/$Project. Is this Vercel user on that team?" }

$tmp = New-TemporaryFile
try {
  foreach ($name in $Names) {
    # Written without a trailing newline, so the stored value is exactly the value.
    [IO.File]::WriteAllText($tmp.FullName, $values[$name])
    foreach ($target in $Targets) {
      & $Vercel env rm $name $target --yes --scope $Scope 2>$null | Out-Null
      cmd /c "`"$Vercel`" env add $name $target --scope $Scope < `"$($tmp.FullName)`"" | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Couldn't set $name for $target." }
      Write-Host "Set $name ($target)"
    }
  }
} finally {
  Remove-Item $tmp.FullName -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. The next deployment uses the new values: tell Claude to push, or redeploy in Vercel."
