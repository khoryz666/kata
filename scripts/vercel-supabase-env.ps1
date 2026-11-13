# Copies Kata's Supabase settings from .env.local to the Vercel project, without
# printing the secret. Run it from the repo folder in your own terminal:
#
#   powershell -ExecutionPolicy Bypass -File scripts\vercel-supabase-env.ps1
#
# It needs the Vercel CLI signed in to the company account (it asks you to log in if
# not), links this folder to kata-seventh-axis, and replaces three variables in
# Production and Preview. A new deployment picks them up (pushing to main makes one).

$ErrorActionPreference = "Stop"
$Scope = "seventhaxisrobots-4243"
$Project = "kata-seventh-axis"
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

# Signed in as the company?
$who = (& vercel whoami 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $who) {
  Write-Host "Log in to Vercel as the company account (seventhaxisrobots)."
  & vercel login
  $who = (& vercel whoami)
}
Write-Host "Vercel user: $who"

& vercel link --yes --project $Project --scope $Scope
if ($LASTEXITCODE -ne 0) { throw "Couldn't link to $Scope/$Project. Is this Vercel user on that team?" }

$tmp = New-TemporaryFile
try {
  foreach ($name in $Names) {
    # Written without a trailing newline, so the stored value is exactly the value.
    [IO.File]::WriteAllText($tmp.FullName, $values[$name])
    foreach ($target in $Targets) {
      & vercel env rm $name $target --yes --scope $Scope 2>$null | Out-Null
      cmd /c "vercel env add $name $target --scope $Scope < `"$($tmp.FullName)`"" | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Couldn't set $name for $target." }
      Write-Host "Set $name ($target)"
    }
  }
} finally {
  Remove-Item $tmp.FullName -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. The next deployment uses the new values: tell Claude to push, or redeploy in Vercel."
