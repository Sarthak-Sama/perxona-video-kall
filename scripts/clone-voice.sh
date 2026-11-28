#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || ! -f "$1" ]]; then
  echo 'Usage: bash scripts/clone-voice.sh voice.m4a [voice-name]' >&2
  exit 2
fi

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
api_key="$(node --env-file-if-exists="$root/.env" -p 'process.env.ELEVENLABS_API_KEY || ""')"
if [[ -z "$api_key" ]]; then
  echo 'Set ELEVENLABS_API_KEY in .env first.' >&2
  exit 2
fi

audio="${1//\\/\\\\}"
audio="${audio//\"/\\\"}"
printf 'xi-api-key: %s\n' "$api_key" | curl --silent --show-error --fail-with-body \
  --max-time 60 --header @- \
  --form-string "name=${2:-Perxona caller}" --form "files=@\"$audio\"" \
  'https://api.elevenlabs.io/v1/voices/add' |
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const result = JSON.parse(readFileSync(0, "utf8"));
    if (!result.voice_id) {
      console.error("Voice cloning failed:", result.detail ?? "No voice ID returned");
      process.exit(1);
    }
    console.log("ELEVEN_VOICE_ID=" + result.voice_id);
    if (result.requires_verification) {
      console.error("Complete voice verification in ElevenLabs before using this voice.");
    }
  '
