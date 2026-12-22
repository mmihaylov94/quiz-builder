#!/usr/bin/env bash
# Starts the image under the server's limits (deploy/docker-compose.yml) and checks what the site needs:
# healthy, pages and engine served with the right types, the engine compressed, the security headers set,
# and nothing in the image that must not be published (fonts, example projects, audio/video files).
#
#   deploy/smoke-test.sh <image>      (CI runs it on every build; PORT=18080 by default)
set -euo pipefail

readonly IMAGE=${1:?usage: deploy/smoke-test.sh <image>}
readonly NAME=quiz-builder-smoke
readonly PORT=${PORT:-18080}
readonly BASE=http://127.0.0.1:$PORT

cleanup() { docker rm -f "$NAME" > /dev/null 2>&1 || true; }
trap cleanup EXIT
fail() {
	echo "smoke test: $*" >&2
	docker logs --tail 30 "$NAME" >&2 || true
	exit 1
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
# header <name> [curl options] <url>: the value of one response header.
header() {
	local name=$1
	shift
	curl -s -o /dev/null -D - "$@" | tr -d '\r' | grep -i "^$name:" | head -n 1 | cut -d' ' -f2-
}

cleanup
docker run --detach --name "$NAME" --publish "127.0.0.1:$PORT:8080" \
	--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 64m \
	"$IMAGE" > /dev/null
status=starting
for _ in $(seq 1 30); do
	status=$(docker inspect --format '{{.State.Health.Status}}' "$NAME")
	[[ $status == healthy ]] && break
	sleep 1
done
[[ $status == healthy ]] || fail "the container is not healthy ($status)"

[[ $(code "$BASE/") == 200 ]] || fail "/ does not answer 200"
curl -fsS "$BASE/" | grep -q 'Генератор на куизове' || fail "/ is not the generator"
for path in app/editor.js app/engine.js app/build.js template/quiz.html template/quiz_scoreboard.html \
	vendor/ffmpeg/worker.js vendor/ffmpeg/ffmpeg-core.js vendor/ffmpeg/README.txt; do
	[[ $(code "$BASE/$path") == 200 ]] || fail "/$path does not answer 200"
done
[[ $(header content-security-policy "$BASE/") == *"connect-src 'self'"* ]] || fail "no Content-Security-Policy"
[[ $(header content-type "$BASE/app/editor.js") == *javascript* ]] || fail "JavaScript is not served as JavaScript"
[[ $(header content-type "$BASE/vendor/ffmpeg/ffmpeg-core.wasm") == application/wasm ]] || fail "the engine is not served as application/wasm"
[[ $(header content-encoding -H 'Accept-Encoding: gzip' "$BASE/vendor/ffmpeg/ffmpeg-core.wasm") == gzip ]] || fail "the engine is not sent compressed"
size=$(curl -s -H 'Accept-Encoding: gzip' -o /dev/null -w '%{size_download}' "$BASE/vendor/ffmpeg/ffmpeg-core.wasm")
((size < 20000000)) || fail "the compressed engine is $size bytes"
[[ $(code "$BASE/examples/") == 404 && $(code "$BASE/README.md") == 404 ]] || fail "files outside site/ are served"

found=$(docker run --rm --entrypoint sh "$IMAGE" -c \
	"find / -xdev \( -iname '*aptos*' -o -iname '*.ttf' -o -iname '*.otf' -o -iname '*.zip' -o -iname '*.mp3' -o -iname '*.mp4' -o -iname '*.m4a' \) -print 2> /dev/null" || true)
[[ -z $found ]] || fail "files that must not be published are in the image: $found"

echo "smoke test: passed"
