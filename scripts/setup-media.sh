#!/usr/bin/env bash
# Set up the media helper venv used for voice-message transcription and GIF
# previews (scripts/media_tools.py). Idempotent. Without it the bot still runs:
# voice messages show as "could not be transcribed" and GIFs pass through as-is.
#
#   sudo scripts/setup-media.sh            # venv at /opt/nanoclaw-media
#   MEDIA_DIR=~/.nanoclaw-media scripts/setup-media.sh
set -euo pipefail

MEDIA_DIR="${MEDIA_DIR:-/opt/nanoclaw-media}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODEL="${WHISPER_MODEL:-base.en}"

if ! python3 -c 'import ensurepip' 2>/dev/null; then
  echo "python3 venv support missing; installing (Debian/Ubuntu)…"
  apt-get install -y python3-venv
fi

[ -x "$MEDIA_DIR/bin/python" ] || python3 -m venv "$MEDIA_DIR"
"$MEDIA_DIR/bin/pip" install -q --upgrade pip
"$MEDIA_DIR/bin/pip" install -q -r "$SCRIPT_DIR/media-requirements.txt"
mkdir -p "$MEDIA_DIR/models"

# Pre-download the Whisper model so the first voice message isn't slow.
"$MEDIA_DIR/bin/python" -I -c "
from faster_whisper import WhisperModel
WhisperModel('$MODEL', device='cpu', compute_type='int8', download_root='$MEDIA_DIR/models')
print('Whisper model ready: $MODEL')
"
echo "Media tools ready. Set MEDIA_PYTHON=$MEDIA_DIR/bin/python in .env if you used a non-default MEDIA_DIR."
