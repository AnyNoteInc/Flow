#!/bin/zsh
set -eu
exec "${0:A:h}/Поток.command" --comms "$@"
