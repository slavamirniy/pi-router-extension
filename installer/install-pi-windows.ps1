$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# A parent PowerShell 7 process can pass its module path to Windows PowerShell.
$env:PSModulePath = $env:PSModulePath + ';' + (Join-Path $PSHOME 'Modules')
function Get-InstallerSHA256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose(); $stream.Dispose() }
}
$PackageName = '@earendil-works/pi-coding-agent'
$PackageVersion = '0.84.4'
$MinimumNodeVersion = [Version]'22.19.0'
$UserNpmPrefix = Join-Path $env:APPDATA 'npm'
$TaskKey = $env:PI_API_KEY
$TaskBase = $env:PI_BASE_URL
$TaskProvider = if ($env:PI_PROVIDER_NAME) { $env:PI_PROVIDER_NAME } else { 'router' }
$TaskDefault = $env:PI_DEFAULT_MODEL
$TaskConfigDir = $env:PI_CODING_AGENT_DIR
Remove-Item Env:PI_API_KEY,Env:PI_BASE_URL,Env:PI_PROVIDER_NAME,Env:PI_DEFAULT_MODEL -ErrorAction SilentlyContinue
$TaskSource = 'https://raw.githubusercontent.com/slavamirniy/pi-router-extension/d57afcc1642b64b6ed398529e684029ff29625b5'
if ([string]::IsNullOrWhiteSpace($TaskBase)) { throw 'Set PI_BASE_URL to your API address, including /v1.' }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
function Write-Ok([string]$Message) {
    Write-Host "[OK] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "[!] $Message" -ForegroundColor Yellow
}

function Write-Err([string]$Message) {
    Write-Host "[ERR] $Message" -ForegroundColor Red
}

function Write-Step([string]$Message) {
    Write-Host "`n>>> $Message" -ForegroundColor Cyan
}

function Refresh-ProcessPath {
    $currentPath = $env:Path
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = @($currentPath, $machinePath, $userPath) -join ';'

    $nodePath = Join-Path $env:ProgramFiles 'nodejs'
    if ((Test-Path -LiteralPath $nodePath) -and ($env:Path -notlike "*$nodePath*")) {
        $env:Path = "$nodePath;$env:Path"
    }
}

function Get-NpmCommand {
    $command = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $command) {
        $command = Get-Command npm -ErrorAction SilentlyContinue
    }
    return $command
}

function Get-PiCommand {
    $command = Get-Command pi.cmd -ErrorAction SilentlyContinue
    if (-not $command) {
        $command = Get-Command pi -ErrorAction SilentlyContinue
    }
    return $command
}

function Get-InstalledNodeVersion {
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) {
        return $null
    }

    try {
        $raw = (& $node.Source --version).Trim().TrimStart('v')
        return [Version]$raw
    }
    catch {
        return $null
    }
}

function Install-NodeIfNeeded {
    Write-Step 'Checking Node.js and npm'
    Refresh-ProcessPath

    $nodeVersion = Get-InstalledNodeVersion
    $npm = Get-NpmCommand

    if ($nodeVersion -and $npm -and $nodeVersion -ge $MinimumNodeVersion) {
        Write-Ok "Node.js v$nodeVersion, npm $((& $npm.Source --version).Trim())"
        return
    }

    Write-Step 'Installing a private Node.js runtime with npm'
    $taskArch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
    $taskRuntimeName = "node-v22.22.2-win-$taskArch"
    $taskRuntimeRoot = Join-Path $env:LOCALAPPDATA 'pi-runtime'
    $taskRuntimePath = Join-Path $taskRuntimeRoot $taskRuntimeName
    New-Item -ItemType Directory -Path $taskRuntimeRoot -Force | Out-Null
    $taskArchive = Join-Path $taskRuntimeRoot "$taskRuntimeName.zip"
    try {
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v22.22.2/$taskRuntimeName.zip" -OutFile $taskArchive
        $taskSums = (Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/v22.22.2/SHASUMS256.txt').Content
        $taskHashLine = $taskSums -split "`n" | Where-Object { $_.Trim().EndsWith(" $taskRuntimeName.zip") } | Select-Object -First 1
        if (-not $taskHashLine -or (Get-InstallerSHA256 $taskArchive) -ne ($taskHashLine.Trim() -split '\s+')[0]) { throw 'Node.js integrity check failed.' }
        Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Archive/Microsoft.PowerShell.Archive.psd1') -ErrorAction Stop
        Expand-Archive -LiteralPath $taskArchive -DestinationPath $taskRuntimeRoot -Force
    } finally { if (Test-Path -LiteralPath $taskArchive) { Remove-Item -LiteralPath $taskArchive -Force } }
    Add-UserPathEntry -Entry $taskRuntimePath
    $env:Path = "$taskRuntimePath;$env:Path"
    $nodeVersion = Get-InstalledNodeVersion
    $npm = Get-NpmCommand
    if (-not $nodeVersion -or -not $npm -or $nodeVersion -lt $MinimumNodeVersion) { throw 'Private Node.js runtime could not be initialized.' }
    Write-Ok "Node.js v$nodeVersion, npm $((& $npm.Source --version).Trim())"
}

function Add-UserPathEntry([string]$Entry) {
    if (-not (Test-Path -LiteralPath $Entry)) {
        New-Item -ItemType Directory -Path $Entry -Force | Out-Null
    }

    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @()
    if (-not [string]::IsNullOrWhiteSpace($userPath)) {
        $entries = $userPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }

    $alreadyInUserPath = $false
    foreach ($existingEntry in $entries) {
        if ($existingEntry.TrimEnd('\') -ieq $Entry.TrimEnd('\')) {
            $alreadyInUserPath = $true
            break
        }
    }

    if (-not $alreadyInUserPath) {
        $newUserPath = if ([string]::IsNullOrWhiteSpace($userPath)) {
            $Entry
        }
        else {
            "$userPath;$Entry"
        }
        [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
    }

    $processEntries = $env:Path -split ';'
    $alreadyInProcessPath = $false
    foreach ($existingEntry in $processEntries) {
        if ($existingEntry.TrimEnd('\') -ieq $Entry.TrimEnd('\')) {
            $alreadyInProcessPath = $true
            break
        }
    }

    if (-not $alreadyInProcessPath) {
        $env:Path = "$Entry;$env:Path"
    }
}

function Install-OrUpdatePi {
    Write-Step 'Installing or updating Pi'

    $npm = Get-NpmCommand
    if (-not $npm) {
        throw 'npm was not found.'
    }

    Add-UserPathEntry -Entry $UserNpmPrefix

    $taskExistingPi = Get-PiCommand
    if ($taskExistingPi) {
        # Read the process to completion: Select-Object -First inside the native
        # pipeline can terminate pi.cmd early and report exit -1 on Windows.
        $taskVersionOutput = @(& $taskExistingPi.Source --version 2>$null)
        $taskVersionExit = $LASTEXITCODE
        $taskInstalledVersion = $taskVersionOutput | Select-Object -First 1
        if ($taskVersionExit -eq 0 -and ([string]$taskInstalledVersion).Trim() -match '^\d+\.\d+\.\d+') {
            Write-Ok "Using installed Pi $taskInstalledVersion. Updating connection and plugins only."
            return
        }
    }

    & $npm.Source install `
        --global `
        --prefix $UserNpmPrefix `
        "${PackageName}@${PackageVersion}" `
        --ignore-scripts `
        --no-audit `
        --no-fund `
        --no-progress `
        --loglevel=warn

    if ($LASTEXITCODE -ne 0) {
        throw "npm could not install $PackageName. Exit code: $LASTEXITCODE"
    }

    Refresh-ProcessPath
    Add-UserPathEntry -Entry $UserNpmPrefix

    $pi = Get-PiCommand
    if (-not $pi) {
        throw 'Pi was installed, but the pi command could not be found.'
    }

    $version = (& $pi.Source --version 2>$null | Select-Object -First 1)
    if ([string]::IsNullOrWhiteSpace($version)) {
        $version = 'version unavailable'
    }
    Write-Ok "Pi installed: $version"
}


if ($env:PI_SKIP_INSTALL -ne '1') {
    Install-NodeIfNeeded
    Install-OrUpdatePi
} elseif ((Get-InstalledNodeVersion) -lt $MinimumNodeVersion) { throw 'Node.js >=22.19 is required.' }
$TaskTempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$TaskTemp = Join-Path $TaskTempRoot ('pi-router-install.' + [guid]::NewGuid().ToString('N'))
$TaskManifest = @{
    'index.ts' = '96cf696860a00cddc2723ab9bdee323a3c6e6afdb801b62b5bfd21ac33019788'
    'models.mjs' = 'fe484ac7229d50a343ec06e810bca31eba722abdb84d5bb803d8267839ffbe8a'
    'progress.mjs' = '3590b43cb261209a4cc4eb36de959e6112802286e2750ee778380341b31e0dc0'
    'safety.mjs' = '76bdeccad825b281882456f7d69a7352b964f5df1dc6ab969b0b2301c2c135ba'
    'installer/configure.mjs' = '5e66f379f994e499e45b5f6d612172284e16a2c306fb45e021b1c22d03db32d1'
    'installer/friendly.mjs' = '819bcc275aade2a62e817bb170f1640dac1935ad99d3125d6b8327f0c8d8b398'
    'installer/autoupdate/index.ts' = '80da32f295a23886f76b0ac0d2fd25c2662ce47ceca520bb8623d21be44ad856'
    'installer/autoupdate/update.mjs' = '7dc23c9ade8a379debe873aa230ae6890253ab90a29983f1f3640e73d17843ab'
    'installer/autoupdate/worker.mjs' = '069e1ca196a040236a6f77446058c0ceb0581d1677c546e179432c87ecc5bb44'
    'installer/autoupdate/trust.mjs' = '3e5956795d64574ae1065dc3fe03788e7a750e28ebb0e9e9681f621ddf450417'
    'installer/pi-friendly/bundle.json' = 'd559dd79017602c2484684568d503d871958e28978a77c692644ba9e03e61d03'
    'installer/pi-friendly/LICENSE' = '7619509f890e5995b858f525a59dad4346b788c598db54b6ad8f4e51cda7c1bd'
    'installer/pi-friendly/activity.mjs' = '753079e60811b8d61986db4da0a973ea91ea2e6b446095656a1e9650bd345821'
    'installer/pi-friendly/billing-panel.mjs' = '626d873c355d466d45c33b190dabaeeae5c5dd7153195421336c292f7019abda'
    'installer/pi-friendly/billing.mjs' = '56f91c1bd5488043f69ba27f6620105aff9bcd397b704f0fc73ad14e8872c255'
    'installer/pi-friendly/brief.mjs' = 'b48182277d3bee51d757d6bc1e0ebd2289bdaa625dd5e7ad41156a27e637094a'
    'installer/pi-friendly/browser-start.mjs' = '6ffa2d55b04df8b84cf06b7e53d412960bc0f8ec78223a8be2edbd889404a872'
    'installer/pi-friendly/buttons.mjs' = 'db08e99863e394f573d40d2a3578b45a1eed5fa3ef255c6e0bf13ff1d8fe4993'
    'installer/pi-friendly/clipboard.mjs' = 'b46c0110745d169f4bab11b20f7c40dd82356476499ab39ebcb7983b42529aae'
    'installer/pi-friendly/errors.mjs' = '7c8dd4288b9153c89d21dd3f91902b8052a21421776e80b6b259c84e8d439f06'
    'installer/pi-friendly/exit-dialog.mjs' = '490c9ee135ea508c79bc671b3c92d89bd8b626bba960186e576c55b1a8d438d4'
    'installer/pi-friendly/folder-picker.mjs' = 'f4c3f6c8f6fee168b0f4aa17adfdac6b1f625853e31c7dd7bbf8cf03b90578fe'
    'installer/pi-friendly/friendly-app.mjs' = 'd35bac6c882c826d3b4b4c0aab93a2705274bcbdbb6167bbd754b7675d3f9e47'
    'installer/pi-friendly/friendly.mjs' = '59019385b3a76db2e17f5b2721dce5e6d3bd8d520727182c6b55f0b18742a39e'
    'installer/pi-friendly/hover.mjs' = '1e7a997b044de13322ef46b2332ed010c1e630ad161ef7bc3cd94b2bc5dcad48'
    'installer/pi-friendly/image-history.mjs' = '834cdf6eaeb125ab911679a4c32e8400678652df6bd5749e3b2f7915d72d378e'
    'installer/pi-friendly/image-tool.mjs' = '958bff597bb371eed6815a07dadcecf2b412714a72b213ea6a28b454a184f2ff'
    'installer/pi-friendly/index.ts' = '869eed918e6ecf9a34c7405addf7d7f464a5961b0179138b57dbbc207a9ff54c'
    'installer/pi-friendly/install-local.mjs' = '1d7f681ba5e6c3d8985f967368d31a4fcfb0507227512ddcb2d474ce439ee7f5'
    'installer/pi-friendly/legal.mjs' = '4863b553ef2e4ac9717093be4a42411522d15520a7d9e2d54a8ae66afe1dc938'
    'installer/pi-friendly/menu.mjs' = '9ca8cadc393640c5b8982db2348ed6afa188875d02b8e8fb9a5e1c5deb766c19'
    'installer/pi-friendly/model-picker.mjs' = 'b1780b708aea29663432a48b89401530e60b9016dc09a1227f960d65d586c689'
    'installer/pi-friendly/model-preference.mjs' = '91ab8ecfa8c38ab0dc103fadd60de50993d435ebb77a38408a5eb5a220cfd2af'
    'installer/pi-friendly/mouse.mjs' = '4f5c6433c8a8cd97020364a0777e650edb8552b4a8f5fd8ad0c51d1651e258e0'
    'installer/pi-friendly/package.json' = '29b61933e890055f9613f984e5be0268bc59bcaf9cbf20070561e665a8024768'
    'installer/pi-friendly/project-form.mjs' = '990d61dab347a589bfe9c6bdd5f066c082b1d02f1b1487f92d4e41df573bc6c0'
    'installer/pi-friendly/projects.mjs' = '9f005f4662b9102ba536e58b1cdd35c78c1cc0121cb0465f1de83008f7a18394'
    'installer/pi-friendly/prompts.mjs' = '90fc5fcf11971215a7edb395bfa47d2dd5f53b5bdd43b4614ce794bb4be3b932'
    'installer/pi-friendly/prompts/app-builder.md' = 'cfcea72fa561816c2567f7cf3826faef5f36b14d0ce2116064ef05ecd9a27ebe'
    'installer/pi-friendly/prompts/interview.md' = '6c0816684f11b244901023bf3dfb934a3b17e756e3a10936aedfd41a419946ea'
    'installer/pi-friendly/reasoning-history.mjs' = 'b38a27ae8df66ba51be7f8a86374c7eb11b9951fdf1e295a1e0f26bc7774868e'
    'installer/pi-friendly/request-shaping.mjs' = 'b054e1207cf1a43d687abf41bd0b83acb5c2730ffa950418adb25f533f7278df'
    'installer/pi-friendly/router/LICENSE' = '7aeb0fefd5b229a189394de001b6125e3e59a43135647b82c74cf739ca38a710'
    'installer/pi-friendly/router/index.ts' = '386c717605f57f509ef78d23781f7d0801231435c18654522f5a9fa86aa0be56'
    'installer/pi-friendly/router/models.mjs' = 'c0d5032900db5e0e1870a81b7a2aff8d05d2ce60da49987aff8f006816a548a6'
    'installer/pi-friendly/router/progress.mjs' = 'd97e968712dbdf7e7f9ef0ff2ea63b324b3716f3a71cf969d70d7b786ea89d21'
    'installer/pi-friendly/router/safety.mjs' = '76bdeccad825b281882456f7d69a7352b964f5df1dc6ab969b0b2301c2c135ba'
    'installer/pi-friendly/selection.mjs' = '38dfe2e4073550980a7b985e14e9a57ca16f0f8264ff4642578df3b8a077249a'
    'installer/pi-friendly/subagents.mjs' = '4701d968e7582822e147efce134e030a53d9f9b713d9c33da592cba718d376b1'
    'installer/pi-friendly/subagents/agents/planner.md' = '55265d3aec094332584b1a9e8d89a73f79edc6ed11ad487df40f3639f9fd5943'
    'installer/pi-friendly/subagents/agents/reviewer.md' = '42cb070abddf2eafa4a48cbecdc6db5ecd05945a6acb07759fe9fbcb61f670a0'
    'installer/pi-friendly/subagents/agents/scout.md' = '0459a65d4262abb60dbee0fba3618e458493d96158085bb64221e228cb548a51'
    'installer/pi-friendly/subagents/agents/worker.md' = '62f4ec4cff4ca9ca9ea70717e531cf23745a9425750ab581204bae740317059d'
    'installer/pi-friendly/surface.mjs' = '042c5b5cf9f46d62e9e0d71aa5461033d030e4b60aaaa4fe1a44e480adaf247e'
    'installer/pi-friendly/templates.mjs' = 'aa1ed0c434ab50ce652f05467825b683cdac317edb0c4dd8f5ef5a21ab154407'
    'installer/pi-friendly/text-history.mjs' = 'f09dd41ba2f03afffa0ade97866d4e693dae011a64416fe054b6e57474c96d70'
    'installer/pi-friendly/title.mjs' = '3e7cb5a72b8a53c75cf4a8f251a586abbc66d4c6e57d99ce0e3bd91b786bb94a'
    'installer/pi-friendly/turn-history.mjs' = 'fde79cf60e889849cb469b77140c3f74f600d0141db7aac164de5c4d129426fb'
    'installer/pi-friendly/uploads.mjs' = '618b6823070e88c842fe6269f662e46e2bf16a61200ccfd32c9cb9bfd92a36c2'
    'installer/pi-friendly/voice-setup.mjs' = 'd880ed57c78da937f911d7c62eefc71115f0daa21c373335f9cbb568ef29b900'
    'installer/pi-friendly/voice-worker.py' = '85b5a6390ccaa8b8bee5ed3e5908355d7546c7c8e0c91b1a8926066744705d04'
    'installer/pi-friendly/voice.mjs' = 'e03ed2462aac84ac3dd9c8df44a0dbc2134db501977a5ce19239da81b0f6a825'
    'installer/pi-friendly/voice_audio.py' = '5dc8e5b2f236e6c32eee6c4aa6115f26e191929f31b9bd1e0a281f5d7306b70d'
    'installer/pi-friendly/web-host.mjs' = '3c01f338d3dc6e4f90be04c367e47d0936bfda0fe8e4d2efee894d0d250b61a0'
    'installer/pi-friendly/web-messages.mjs' = 'adafd0d6ed97106947fe6ad5c699c7745514e0039204fb0c0d93fd2114403e32'
    'installer/pi-friendly/web-rpc.mjs' = '2980995a7f726b41522f0264f9d0f0f821b363ac2e44ed2ad4971e57aa8211a6'
    'installer/pi-friendly/web-server.mjs' = 'ebf92a67c7c93459a4b66c015b442c7076b31b2302cb197d7d5054fd8a4d7106'
    'installer/pi-friendly/web/ai-diy.png' = 'ce353036890960615073158ff65bb5dc392104371e3110e3c1bb42c40f0c83dd'
    'installer/pi-friendly/web/app.css' = '07cb74c98744a427ea950a75cccbf3bd90ca6cc9e7851e01aaf7507420036061'
    'installer/pi-friendly/web/app.js' = 'b5e643ebbd5e648a5474dd7290f077867caf3cf0fea473342ba42cddb16ed306'
    'installer/pi-friendly/web/attachments.js' = '49366bf020821f68ff0f96395d1f8c9e12d8d4b0a8075ecdf65561a095ec8d5e'
    'installer/pi-friendly/web/billing-issue.js' = '54f0b10d2d401a82ca08f6e1bae8f8c471b3b8f8b875556e65d4770c919f5fb1'
    'installer/pi-friendly/web/billing-ui.js' = '3d80a0f2c48e98bbdf4c1cca9722e4a9a341b5a229f0872d22b5cd298f5d2169'
    'installer/pi-friendly/web/brief.js' = '784ff35cbba17eed61c6d2e31ca9e0226036b0c3674a4769e57379395c5e9603'
    'installer/pi-friendly/web/chrome.js' = '6a3018e92ad07fe310d67c10e3f82bde59ef205b920ef5b44289f0805b4d07f8'
    'installer/pi-friendly/web/fonts/OFL-Geist-Mono.txt' = 'cc815ed4fc045f0e991abb10395b7932bd028c6a067deb13316d6002105074e6'
    'installer/pi-friendly/web/fonts/OFL-Geist.txt' = '71609cbb5c78b5870d712eab73a31d76622635c6ed034ab5cee3b9ecbda8685f'
    'installer/pi-friendly/web/fonts/geist-cyrillic.woff2' = '6894439694946a589d157ece003086960a6a4013d74a813dab7602efdb3d8c09'
    'installer/pi-friendly/web/fonts/geist-latin.woff2' = '19f9c92546aa300c312235e3125af1b81394d8db9a4bc4a425cd5b641d2d54e1'
    'installer/pi-friendly/web/fonts/geist-mono-cyrillic.woff2' = '4866787fc952dbdbd591d6923d67bc21c2d894b93f34ab69d0cdf25d47bfb2df'
    'installer/pi-friendly/web/fonts/geist-mono-latin.woff2' = '684ad5b531f81d43c1e8c7038262d5db7cdc1f68006e04d6c7769efa8d33c8cc'
    'installer/pi-friendly/web/index.html' = '457579858378fa48a65fc1b59a81b6348dd6603f4a8064467ce9d217f9aa4b8f'
    'installer/pi-friendly/web/message-versions.js' = 'b6648f6b4ba3968a4d0df0ba06ba27135581cbfbaf4d828c1299fdf6b4f1a7fa'
    'installer/pi-friendly/web/onboarding.js' = '6e3d52f6c0a884ba8af10905f483630b0da3122400dc430c96c8b8828029fb8c'
    'installer/pi-friendly/web/sounds/done.mp3' = 'cfe22294469460f0cef050cbf533c8f66074cc8e63982d7ec0bbb3d2f7b57ab4'
    'installer/pi-friendly/web/templates.css' = 'dbef9d07be3717893d9b202df49538d720b742ad5ba4614421d1d5b6a67f57d7'
    'installer/pi-friendly/web/templates.js' = '2dedca89fff55f217f915b89ad3d5a9a3bf9417280bf679e0aa4fbc49357caa9'
    'installer/pi-friendly/web/work-path.css' = '370f3f0415ad0aa40989b5c336843e863d4050cf30d8b50ab5ec6060daccbc22'
    'installer/pi-friendly/web/work-path.js' = 'cb9f4d5ab49b2df68132ce6b9a77ac264bbb25ba58bcbaf23e7d1ee9a0d5f2ea'
    'installer/pi-friendly/workspace.mjs' = 'd08cbc9e280207dcf05ba038cd164823ab292b3213599423984736b9dc3c2941'
}
try {
    foreach ($TaskFile in $TaskManifest.Keys) {
        $TaskTarget = Join-Path $TaskTemp $TaskFile
        New-Item -ItemType Directory -Path (Split-Path -Parent $TaskTarget) -Force | Out-Null
        Invoke-WebRequest -UseBasicParsing -Uri "$TaskSource/$TaskFile" -OutFile $TaskTarget
        if ((Get-InstallerSHA256 $TaskTarget) -ne $TaskManifest[$TaskFile]) { throw 'Extension integrity check failed.' }
    }
    $TaskPayload = @{ apiKey=$TaskKey; baseURL=$TaskBase; provider=$TaskProvider; defaultModel=$TaskDefault; configDir=$TaskConfigDir } | ConvertTo-Json -Compress
    # Windows PowerShell can use an inherited ASCII pipeline encoding inside a
    # function invoked through iex. ASCII JSON escapes preserve Unicode paths
    # and credentials regardless of the caller's console/pipeline code page.
    $TaskPayload = [regex]::Replace($TaskPayload, '[^\x00-\x7F]', { param($match) '\u{0:x4}' -f [int][char]$match.Value[0] })
    $TaskNode = Get-Command node.exe -ErrorAction Stop
    $TaskPreviousEncoding = $OutputEncoding
    try {
        $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
        $TaskPayload | & $TaskNode.Source (Join-Path $TaskTemp 'installer/configure.mjs')
        if ($LASTEXITCODE -ne 0) { throw 'Could not configure pi. Check the API address, key and existing JSON configuration.' }
    } finally { $OutputEncoding = $TaskPreviousEncoding; $TaskPayload=$null; $TaskKey=$null }
} finally {
    $TaskResolved = [IO.Path]::GetFullPath($TaskTemp)
    if (!$TaskResolved.StartsWith($TaskTempRoot,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path -Leaf $TaskResolved) -notlike 'pi-router-install.*') { throw 'Unexpected temporary directory.' }
    if (Test-Path -LiteralPath $TaskResolved) { Remove-Item -LiteralPath $TaskResolved -Recurse -Force }
    $TaskKey=$null
}
function Install-DesktopShortcut {
    $taskBrandRoot = Join-Path $env:LOCALAPPDATA 'AI-DIY'
    $taskProjects = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'AI DIY Projects'
    $taskDesktop = [Environment]::GetFolderPath('DesktopDirectory')
    New-Item -ItemType Directory -Path $taskBrandRoot,$taskProjects,$taskDesktop -Force | Out-Null
    $taskIcon = Join-Path $taskBrandRoot 'ai-diy.ico'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/slavamirniy/pi-router-extension/cc566974dd517f4c438aa84ca6ac05a3eb5defac/assets/ai-diy.ico' -OutFile $taskIcon
    if ((Get-InstallerSHA256 $taskIcon) -ne '6075a4bc83a2dfb866c778ebab36ea49ea45647ba2dabb0d45484088a904db6a') { throw 'Desktop icon integrity check failed.' }
    $taskNodeFolder = Split-Path -Parent (Get-Command node.exe -ErrorAction Stop).Source
    $taskPiCommand = (Get-PiCommand).Source
    if (!$taskPiCommand) { throw 'Pi command is unavailable for the desktop shortcut.' }
    $taskLauncher = Join-Path $taskBrandRoot 'launch.cmd'
    $taskLaunchText = "@echo off`r`nsetlocal`r`nset `"PATH=" + $taskNodeFolder.Replace('%','%%') + ";" + $UserNpmPrefix.Replace('%','%%') + ";%PATH%`"`r`ncd /d `"" + $taskProjects.Replace('%','%%') + "`"`r`ncall `"" + $taskPiCommand.Replace('%','%%') + "`"`r`nif errorlevel 1 pause`r`n"
    # cmd reads the system code page; generated paths may contain Cyrillic.
    [IO.File]::WriteAllText($taskLauncher, "@chcp 65001 >nul`r`n" + $taskLaunchText, [Text.UTF8Encoding]::new($false))
    $taskShell = New-Object -ComObject WScript.Shell
    $taskLink = $taskShell.CreateShortcut((Join-Path $taskDesktop 'AI DIY.lnk'))
    $taskLink.TargetPath = $env:ComSpec
    $taskLink.Arguments = '/d /c ""' + $taskLauncher + '""'
    $taskLink.WorkingDirectory = $taskProjects
    $taskLink.IconLocation = $taskIcon + ',0'
    $taskLink.Description = 'AI DIY'
    $taskLink.Save()
    $taskLegacyLink = Join-Path $taskDesktop 'AI своими руками.lnk'
    if (Test-Path -LiteralPath $taskLegacyLink) {
        $taskOldLink = $taskShell.CreateShortcut($taskLegacyLink)
        if ($taskOldLink.TargetPath -eq $taskLink.TargetPath -and $taskOldLink.Arguments -eq $taskLink.Arguments) {
            Remove-Item -LiteralPath $taskLegacyLink
        }
    }
    Write-Ok 'Desktop shortcut created. Projects: Documents/AI DIY Projects'
}
if ($env:PI_NO_SHORTCUT -ne '1') { Install-DesktopShortcut }
if ($env:PI_NO_START -ne '1') {
    Refresh-ProcessPath
    $TaskPi = Get-PiCommand
    if (!$TaskPi) { throw 'Pi is installed. Open a new terminal and run: pi' }
    Set-Location -LiteralPath (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'AI DIY Projects')
    & $TaskPi.Source
}
