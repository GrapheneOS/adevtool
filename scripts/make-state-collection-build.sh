#!/usr/bin/env bash

set -e
export ANDROID_QUIET_BUILD=true
source build/envsetup.sh
export OFFICIAL_BUILD=true
# Equivalent to 2025-06-29 12:00 UTC+0
export BUILD_DATETIME=1751155200
export BUILD_NUMBER=2025062900
export OUT_DIR=$2
# State collection targets are defined in Make, they aren't available in Soong-only builds
export SOONG_ONLY=false
lunch ${1}-cur-user
m "${@:3}"
