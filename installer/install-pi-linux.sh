#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
PACKAGE_NAME="@earendil-works/pi-coding-agent"
PACKAGE_VERSION="0.84.4"
NVM_VERSION="v0.40.3"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=19
MIN_NODE_PATCH=0
TASK_API_KEY="${PI_API_KEY:-}"
TASK_BASE_URL="${PI_BASE_URL:-}"
TASK_PROVIDER="${PI_PROVIDER_NAME:-router}"
TASK_DEFAULT_MODEL="${PI_DEFAULT_MODEL:-}"
TASK_CONFIG_DIR="${PI_CODING_AGENT_DIR:-}"
unset PI_API_KEY PI_BASE_URL PI_PROVIDER_NAME PI_DEFAULT_MODEL
TASK_SOURCE="https://raw.githubusercontent.com/slavamirniy/pi-router-extension/bdc10c2966b46737cbf0819f2f6495ceda220afd"
[[ -n "$TASK_BASE_URL" ]] || { echo 'Set PI_BASE_URL to your API address, including /v1.' >&2; exit 1; }
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
CYAN='\033[0;36m'
GRAY='\033[0;90m'
NC='\033[0m'

ok()   { printf "${GREEN}[OK]${NC} %s\n" "$1"; }
warn() { printf "${YELLOW}[!]${NC} %s\n" "$1"; }
err()  { printf "${RED}[ERR]${NC} %s\n" "$1" >&2; }
step() { printf "\n${CYAN}>>> %s${NC}\n" "$1"; }

as_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    err "Root privileges are required to install a system package, but sudo was not found."
    exit 1
  fi
}

on_error() {
  local code=$?
  err "Installation stopped with exit code $code."
  exit "$code"
}
trap on_error ERR

if [[ "$(id -u)" -eq 0 && -n "${SUDO_USER:-}" ]]; then
  err "Do not run the entire script with sudo. Use: curl -fsSL <URL> | env PI_API_KEY='<key>' bash"
  exit 1
fi

choose_profile() {
  if [[ -n "${ZSH_VERSION:-}" || "${SHELL:-}" == */zsh ]]; then
    printf '%s' "$HOME/.zshrc"
  elif [[ -n "${BASH_VERSION:-}" || "${SHELL:-}" == */bash ]]; then
    printf '%s' "$HOME/.bashrc"
  else
    printf '%s' "$HOME/.profile"
  fi
}

install_curl_if_missing() {
  command -v curl >/dev/null 2>&1 && return 0

  step "Installing curl"
  if command -v apt-get >/dev/null 2>&1; then
    as_root apt-get update
    as_root apt-get install -y curl ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    as_root dnf install -y curl ca-certificates
  elif command -v yum >/dev/null 2>&1; then
    as_root yum install -y curl ca-certificates
  elif command -v pacman >/dev/null 2>&1; then
    as_root pacman -Sy --noconfirm curl ca-certificates
  elif command -v apk >/dev/null 2>&1; then
    as_root apk add --no-cache curl ca-certificates bash
  else
    err "curl was not found and the package manager could not be detected. Install curl manually and run the installer again."
    exit 1
  fi
}

load_nvm() {
  export NVM_DIR="$HOME/.nvm"
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then
    set +u
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    set -u
  fi
}

node_version_supported() {
  command -v node >/dev/null 2>&1 || return 1

  local version major minor patch
  version="$(node --version 2>/dev/null | sed 's/^v//')"
  IFS='.' read -r major minor patch <<< "$version"
  patch="${patch%%[^0-9]*}"

  [[ "$major" =~ ^[0-9]+$ ]] || return 1
  [[ "$minor" =~ ^[0-9]+$ ]] || return 1
  [[ "$patch" =~ ^[0-9]+$ ]] || patch=0

  (( major > MIN_NODE_MAJOR )) && return 0
  (( major < MIN_NODE_MAJOR )) && return 1
  (( minor > MIN_NODE_MINOR )) && return 0
  (( minor < MIN_NODE_MINOR )) && return 1
  (( patch >= MIN_NODE_PATCH ))
}

install_node_if_needed() {
  if command -v npm >/dev/null 2>&1 && node_version_supported; then
    ok "Node.js $(node --version), npm $(npm --version)"
    return 0
  fi

  if command -v node >/dev/null 2>&1; then
    warn "Node.js $(node --version) is too old. Pi requires Node.js 22.19.0 or newer."
  fi

  install_curl_if_missing
  step "Installing the current Node.js LTS with nvm"

  local profile
  profile="$(choose_profile)"
  touch "$profile"

  export NVM_DIR="$HOME/.nvm"
  if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh" | PROFILE="$profile" bash
  fi

  load_nvm
  if ! command -v nvm >/dev/null 2>&1; then
    err "nvm could not be loaded. Open a new terminal and run the installer again."
    exit 1
  fi

  # nvm is not always compatible with `set -u`, so disable nounset while
  # running nvm functions and enable it again afterwards.
  set +u
  nvm install --lts
  nvm alias default 'lts/*'
  nvm use --lts
  set -u

  command -v npm >/dev/null 2>&1 || { err "npm was not installed."; exit 1; }
  node_version_supported || { err "The installed Node.js version is still too old."; exit 1; }
  ok "Node.js $(node --version), npm $(npm --version)"
}

ensure_npm_bin_on_path() {
  local prefix bin_dir profile
  prefix="$(npm config get prefix)"
  bin_dir="$prefix/bin"

  if [[ -d "$bin_dir" ]]; then
    export PATH="$bin_dir:$PATH"
  elif [[ -d "$prefix" ]]; then
    export PATH="$prefix:$PATH"
  fi

  profile="$(choose_profile)"
  if [[ "$prefix" == "$HOME/.local" ]] && ! grep -Fq 'export PATH="$HOME/.local/bin:$PATH"' "$profile" 2>/dev/null; then
    printf '\n# User npm binaries\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$profile"
  fi

  hash -r
}

install_or_update_pi() {
  local installed_version
  if command -v pi >/dev/null 2>&1 && installed_version="$(pi --version 2>/dev/null)" && [[ "$installed_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
    ok "Using installed Pi $installed_version. Updating connection and plugins only."
    return 0
  fi
  step "Installing or updating Pi"

  local log_file
  log_file="$(mktemp)"

  local -a npm_install_args=(
    install
    --global
    "${PACKAGE_NAME}@${PACKAGE_VERSION}"
    --ignore-scripts
    --no-audit
    --no-fund
    --no-progress
    --loglevel=warn
  )

  if ! npm "${npm_install_args[@]}" 2>&1 | tee "$log_file"; then
    if grep -qiE 'EACCES|permission denied' "$log_file"; then
      warn "No permission to use the system npm directory. Switching global packages to $HOME/.local"
      npm config set prefix "$HOME/.local"
      mkdir -p "$HOME/.local/bin"
      ensure_npm_bin_on_path
      npm "${npm_install_args[@]}"
    else
      rm -f "$log_file"
      err "npm could not install ${PACKAGE_NAME}."
      exit 1
    fi
  fi

  rm -f "$log_file"
  ensure_npm_bin_on_path

  if ! command -v pi >/dev/null 2>&1; then
    err "Pi was installed, but the pi command was not found in PATH. Open a new terminal and run: pi"
    exit 1
  fi

  ok "Pi installed: $(pi --version 2>/dev/null | head -n 1 || printf 'version unavailable')"
}


if [[ "${PI_SKIP_INSTALL:-0}" != 1 ]]; then
  load_nvm
  install_node_if_needed
  install_or_update_pi
else
  node_version_supported || { err 'Node.js >=22.19 is required.'; exit 1; }
fi
command -v curl >/dev/null 2>&1 || { err 'curl is required.'; exit 1; }
TASK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/pi-router-install.XXXXXXXX")"
cleanup() { if [[ -n "${TASK_TMP:-}" && "${TASK_TMP##*/}" == pi-router-install.* ]]; then rm -rf -- "$TASK_TMP"; fi; return 0; }
trap cleanup EXIT
while read -r file checksum; do
  mkdir -p "$TASK_TMP/$(dirname "$file")"
  curl --retry 2 --retry-all-errors --retry-delay 1 --connect-timeout 10 --max-time 90 --fail --silent --show-error --location --proto '=https' --tlsv1.2 "$TASK_SOURCE/$file" -o "$TASK_TMP/$file"
  actual="$(node -e 'const fs=require("fs"),crypto=require("crypto"); process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$TASK_TMP/$file")"
  [[ "$actual" == "$checksum" ]] || { err 'Extension integrity check failed.'; exit 1; }
done <<'MANIFEST'
index.ts 96cf696860a00cddc2723ab9bdee323a3c6e6afdb801b62b5bfd21ac33019788
models.mjs fe484ac7229d50a343ec06e810bca31eba722abdb84d5bb803d8267839ffbe8a
progress.mjs 3590b43cb261209a4cc4eb36de959e6112802286e2750ee778380341b31e0dc0
safety.mjs 76bdeccad825b281882456f7d69a7352b964f5df1dc6ab969b0b2301c2c135ba
installer/configure.mjs 5e66f379f994e499e45b5f6d612172284e16a2c306fb45e021b1c22d03db32d1
installer/friendly.mjs 819bcc275aade2a62e817bb170f1640dac1935ad99d3125d6b8327f0c8d8b398
installer/autoupdate/index.ts 80da32f295a23886f76b0ac0d2fd25c2662ce47ceca520bb8623d21be44ad856
installer/autoupdate/update.mjs 7dc23c9ade8a379debe873aa230ae6890253ab90a29983f1f3640e73d17843ab
installer/autoupdate/worker.mjs 069e1ca196a040236a6f77446058c0ceb0581d1677c546e179432c87ecc5bb44
installer/autoupdate/trust.mjs 3e5956795d64574ae1065dc3fe03788e7a750e28ebb0e9e9681f621ddf450417
installer/pi-friendly/bundle.json 4479e53818f6b3fada820c58bab3de53a7b5fd980864d4b446c651df84736206
installer/pi-friendly/LICENSE 7619509f890e5995b858f525a59dad4346b788c598db54b6ad8f4e51cda7c1bd
installer/pi-friendly/activity.mjs 753079e60811b8d61986db4da0a973ea91ea2e6b446095656a1e9650bd345821
installer/pi-friendly/billing-panel.mjs 626d873c355d466d45c33b190dabaeeae5c5dd7153195421336c292f7019abda
installer/pi-friendly/billing.mjs 56f91c1bd5488043f69ba27f6620105aff9bcd397b704f0fc73ad14e8872c255
installer/pi-friendly/brief.mjs b48182277d3bee51d757d6bc1e0ebd2289bdaa625dd5e7ad41156a27e637094a
installer/pi-friendly/browser-start.mjs 6ffa2d55b04df8b84cf06b7e53d412960bc0f8ec78223a8be2edbd889404a872
installer/pi-friendly/buttons.mjs db08e99863e394f573d40d2a3578b45a1eed5fa3ef255c6e0bf13ff1d8fe4993
installer/pi-friendly/clipboard.mjs b46c0110745d169f4bab11b20f7c40dd82356476499ab39ebcb7983b42529aae
installer/pi-friendly/errors.mjs 7c8dd4288b9153c89d21dd3f91902b8052a21421776e80b6b259c84e8d439f06
installer/pi-friendly/exit-dialog.mjs 490c9ee135ea508c79bc671b3c92d89bd8b626bba960186e576c55b1a8d438d4
installer/pi-friendly/folder-picker.mjs f4c3f6c8f6fee168b0f4aa17adfdac6b1f625853e31c7dd7bbf8cf03b90578fe
installer/pi-friendly/friendly-app.mjs d35bac6c882c826d3b4b4c0aab93a2705274bcbdbb6167bbd754b7675d3f9e47
installer/pi-friendly/friendly.mjs 59019385b3a76db2e17f5b2721dce5e6d3bd8d520727182c6b55f0b18742a39e
installer/pi-friendly/hover.mjs 1e7a997b044de13322ef46b2332ed010c1e630ad161ef7bc3cd94b2bc5dcad48
installer/pi-friendly/image-history.mjs 834cdf6eaeb125ab911679a4c32e8400678652df6bd5749e3b2f7915d72d378e
installer/pi-friendly/image-tool.mjs 958bff597bb371eed6815a07dadcecf2b412714a72b213ea6a28b454a184f2ff
installer/pi-friendly/index.ts 869eed918e6ecf9a34c7405addf7d7f464a5961b0179138b57dbbc207a9ff54c
installer/pi-friendly/install-local.mjs 1d7f681ba5e6c3d8985f967368d31a4fcfb0507227512ddcb2d474ce439ee7f5
installer/pi-friendly/legal.mjs 4863b553ef2e4ac9717093be4a42411522d15520a7d9e2d54a8ae66afe1dc938
installer/pi-friendly/menu.mjs 9ca8cadc393640c5b8982db2348ed6afa188875d02b8e8fb9a5e1c5deb766c19
installer/pi-friendly/model-picker.mjs b1780b708aea29663432a48b89401530e60b9016dc09a1227f960d65d586c689
installer/pi-friendly/model-preference.mjs 91ab8ecfa8c38ab0dc103fadd60de50993d435ebb77a38408a5eb5a220cfd2af
installer/pi-friendly/mouse.mjs 4f5c6433c8a8cd97020364a0777e650edb8552b4a8f5fd8ad0c51d1651e258e0
installer/pi-friendly/package.json c6f32feb0c54894bc73a260c8ab044c7a321ae2b7ff715c6763d190bbe2cc547
installer/pi-friendly/project-form.mjs 990d61dab347a589bfe9c6bdd5f066c082b1d02f1b1487f92d4e41df573bc6c0
installer/pi-friendly/projects.mjs 9f005f4662b9102ba536e58b1cdd35c78c1cc0121cb0465f1de83008f7a18394
installer/pi-friendly/prompts.mjs 90fc5fcf11971215a7edb395bfa47d2dd5f53b5bdd43b4614ce794bb4be3b932
installer/pi-friendly/prompts/app-builder.md 433e1b29971527cf447934503a733bcc9c3c88db3582b5f08e59e918801a69a6
installer/pi-friendly/prompts/interview.md 6c0816684f11b244901023bf3dfb934a3b17e756e3a10936aedfd41a419946ea
installer/pi-friendly/reasoning-history.mjs b38a27ae8df66ba51be7f8a86374c7eb11b9951fdf1e295a1e0f26bc7774868e
installer/pi-friendly/request-shaping.mjs b054e1207cf1a43d687abf41bd0b83acb5c2730ffa950418adb25f533f7278df
installer/pi-friendly/router/LICENSE 7aeb0fefd5b229a189394de001b6125e3e59a43135647b82c74cf739ca38a710
installer/pi-friendly/router/index.ts 386c717605f57f509ef78d23781f7d0801231435c18654522f5a9fa86aa0be56
installer/pi-friendly/router/models.mjs c0d5032900db5e0e1870a81b7a2aff8d05d2ce60da49987aff8f006816a548a6
installer/pi-friendly/router/progress.mjs d97e968712dbdf7e7f9ef0ff2ea63b324b3716f3a71cf969d70d7b786ea89d21
installer/pi-friendly/router/safety.mjs 76bdeccad825b281882456f7d69a7352b964f5df1dc6ab969b0b2301c2c135ba
installer/pi-friendly/selection.mjs 38dfe2e4073550980a7b985e14e9a57ca16f0f8264ff4642578df3b8a077249a
installer/pi-friendly/subagents.mjs 4701d968e7582822e147efce134e030a53d9f9b713d9c33da592cba718d376b1
installer/pi-friendly/subagents/agents/planner.md 55265d3aec094332584b1a9e8d89a73f79edc6ed11ad487df40f3639f9fd5943
installer/pi-friendly/subagents/agents/reviewer.md 42cb070abddf2eafa4a48cbecdc6db5ecd05945a6acb07759fe9fbcb61f670a0
installer/pi-friendly/subagents/agents/scout.md 0459a65d4262abb60dbee0fba3618e458493d96158085bb64221e228cb548a51
installer/pi-friendly/subagents/agents/worker.md 62f4ec4cff4ca9ca9ea70717e531cf23745a9425750ab581204bae740317059d
installer/pi-friendly/surface.mjs 042c5b5cf9f46d62e9e0d71aa5461033d030e4b60aaaa4fe1a44e480adaf247e
installer/pi-friendly/templates.mjs aa1ed0c434ab50ce652f05467825b683cdac317edb0c4dd8f5ef5a21ab154407
installer/pi-friendly/text-history.mjs f09dd41ba2f03afffa0ade97866d4e693dae011a64416fe054b6e57474c96d70
installer/pi-friendly/title.mjs 3e7cb5a72b8a53c75cf4a8f251a586abbc66d4c6e57d99ce0e3bd91b786bb94a
installer/pi-friendly/turn-history.mjs fde79cf60e889849cb469b77140c3f74f600d0141db7aac164de5c4d129426fb
installer/pi-friendly/uploads.mjs 618b6823070e88c842fe6269f662e46e2bf16a61200ccfd32c9cb9bfd92a36c2
installer/pi-friendly/voice-setup.mjs d880ed57c78da937f911d7c62eefc71115f0daa21c373335f9cbb568ef29b900
installer/pi-friendly/voice-worker.py 85b5a6390ccaa8b8bee5ed3e5908355d7546c7c8e0c91b1a8926066744705d04
installer/pi-friendly/voice.mjs e03ed2462aac84ac3dd9c8df44a0dbc2134db501977a5ce19239da81b0f6a825
installer/pi-friendly/voice_audio.py 5dc8e5b2f236e6c32eee6c4aa6115f26e191929f31b9bd1e0a281f5d7306b70d
installer/pi-friendly/web-host.mjs 3c01f338d3dc6e4f90be04c367e47d0936bfda0fe8e4d2efee894d0d250b61a0
installer/pi-friendly/web-messages.mjs adafd0d6ed97106947fe6ad5c699c7745514e0039204fb0c0d93fd2114403e32
installer/pi-friendly/web-rpc.mjs 2980995a7f726b41522f0264f9d0f0f821b363ac2e44ed2ad4971e57aa8211a6
installer/pi-friendly/web-server.mjs ebf92a67c7c93459a4b66c015b442c7076b31b2302cb197d7d5054fd8a4d7106
installer/pi-friendly/web/ai-diy.png ce353036890960615073158ff65bb5dc392104371e3110e3c1bb42c40f0c83dd
installer/pi-friendly/web/app.css 07cb74c98744a427ea950a75cccbf3bd90ca6cc9e7851e01aaf7507420036061
installer/pi-friendly/web/app.js 0d38ddfd77b31cbdbe911501d135849fcbb7271d42aa45fc23e81c8bc403f489
installer/pi-friendly/web/attachments.js 49366bf020821f68ff0f96395d1f8c9e12d8d4b0a8075ecdf65561a095ec8d5e
installer/pi-friendly/web/billing-issue.js 54f0b10d2d401a82ca08f6e1bae8f8c471b3b8f8b875556e65d4770c919f5fb1
installer/pi-friendly/web/billing-ui.js 3d80a0f2c48e98bbdf4c1cca9722e4a9a341b5a229f0872d22b5cd298f5d2169
installer/pi-friendly/web/brief.js 56768fa74cd9de314d371f2d3f6d3bcc471309463515c4b3a4fa6cb74d94370a
installer/pi-friendly/web/chrome.js 6a3018e92ad07fe310d67c10e3f82bde59ef205b920ef5b44289f0805b4d07f8
installer/pi-friendly/web/fonts/OFL-Geist-Mono.txt cc815ed4fc045f0e991abb10395b7932bd028c6a067deb13316d6002105074e6
installer/pi-friendly/web/fonts/OFL-Geist.txt 71609cbb5c78b5870d712eab73a31d76622635c6ed034ab5cee3b9ecbda8685f
installer/pi-friendly/web/fonts/geist-cyrillic.woff2 6894439694946a589d157ece003086960a6a4013d74a813dab7602efdb3d8c09
installer/pi-friendly/web/fonts/geist-latin.woff2 19f9c92546aa300c312235e3125af1b81394d8db9a4bc4a425cd5b641d2d54e1
installer/pi-friendly/web/fonts/geist-mono-cyrillic.woff2 4866787fc952dbdbd591d6923d67bc21c2d894b93f34ab69d0cdf25d47bfb2df
installer/pi-friendly/web/fonts/geist-mono-latin.woff2 684ad5b531f81d43c1e8c7038262d5db7cdc1f68006e04d6c7769efa8d33c8cc
installer/pi-friendly/web/index.html 457579858378fa48a65fc1b59a81b6348dd6603f4a8064467ce9d217f9aa4b8f
installer/pi-friendly/web/message-versions.js b6648f6b4ba3968a4d0df0ba06ba27135581cbfbaf4d828c1299fdf6b4f1a7fa
installer/pi-friendly/web/onboarding.js e3c46fb8b96bff6ee323e82146a681274a96d9f6c11bcd6e57df16c2ae57421c
installer/pi-friendly/web/sounds/done.mp3 cfe22294469460f0cef050cbf533c8f66074cc8e63982d7ec0bbb3d2f7b57ab4
installer/pi-friendly/web/templates.css dbef9d07be3717893d9b202df49538d720b742ad5ba4614421d1d5b6a67f57d7
installer/pi-friendly/web/templates.js 2dedca89fff55f217f915b89ad3d5a9a3bf9417280bf679e0aa4fbc49357caa9
installer/pi-friendly/web/work-path.css 370f3f0415ad0aa40989b5c336843e863d4050cf30d8b50ab5ec6060daccbc22
installer/pi-friendly/web/work-path.js cb9f4d5ab49b2df68132ce6b9a77ac264bbb25ba58bcbaf23e7d1ee9a0d5f2ea
installer/pi-friendly/workspace.mjs d08cbc9e280207dcf05ba038cd164823ab292b3213599423984736b9dc3c2941
MANIFEST
printf '%s\0%s\0%s\0%s\0%s\0' "$TASK_API_KEY" "$TASK_BASE_URL" "$TASK_PROVIDER" "$TASK_DEFAULT_MODEL" "$TASK_CONFIG_DIR" | node "$TASK_TMP/installer/configure.mjs"
unset TASK_API_KEY
cleanup
TASK_TMP=''
if [[ "${PI_NO_START:-0}" != 1 ]]; then
  if [[ -r /dev/tty && -w /dev/tty ]]; then exec pi </dev/tty >/dev/tty 2>&1
  else echo 'Installation complete. Open a terminal and run: pi'; fi
fi
