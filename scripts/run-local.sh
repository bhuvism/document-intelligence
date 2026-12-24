#!/bin/sh
# Builds and starts the service. All settings come from .env.
set -eu
cd "$(dirname "$0")/.."
npm run build --silent
exec npm start
