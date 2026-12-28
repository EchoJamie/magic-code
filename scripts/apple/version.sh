#!/bin/bash
VERSION="$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')"
BUILD="${MAGIC_BUILD_NUMBER:-$(date +%Y%m%d%H%M)}"
