#!/bin/bash
# Usage: ./update_version.sh <new_version>
# FORMAT IS <0.0.0>

if [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  find . -name 'package.json' -not -path '*/node_modules/*' -exec bash -c '
    # Parse the version from package.json
    current_version=$(grep -o "\"version\": \"[^\"]*" "$0" | cut -d"\"" -f4)

    # Update the version
    perl -i -pe"s/$current_version/'$1'/" "$0"
  '  {} \;

  if [[ -f "site/index.html" ]]; then
    perl -i -pe 's{(<span class="badge-dot" aria-hidden="true"></span>\s*)v[0-9]+\.[0-9]+\.[0-9]+}{${1}v'"$1"'}' site/index.html
  fi

  echo "Updated versions to $1";
else
  echo "Version format <$1> isn't correct, proper format is <0.0.0>";
fi
