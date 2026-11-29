#!/bin/bash
set -e
# Exercise ordinary global extension discovery while reusing the isolated live-proof harness.
args=()
while (( $# )); do
  case "$1" in
    --no-extensions) shift ;;
    -e|--extension) shift 2 ;;
    --extension=*) shift ;;
    *) args+=("$1"); shift ;;
  esac
done
# OMP_PEERS_OMP picks the binary; otherwise the omp on PATH, the one new sessions run.
exec "${OMP_PEERS_OMP:-omp}" "${args[@]}"
