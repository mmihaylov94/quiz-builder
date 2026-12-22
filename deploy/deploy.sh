#!/usr/bin/env bash
# Deploy the quiz generator's container on the server (the same flow as the other sites).
#
#   ./deploy.sh <sha>          run the image CI built from commit <sha> (all 40 characters)
#   ./deploy.sh --rollback     go back to the image that ran before the last deploy
#   ./deploy.sh status         the deployed tags and the container's state
#
# Run it where it sits next to docker-compose.yml and .env. A deploy:
#   1. pulls the image (a re-run of the workflow publishes a new build of the same commit under the same
#      tag, so it always asks the registry, and uses the local copy only when the registry fails);
#   2. pins the tag in .env, so a reboot or a later `docker compose up` keeps what was deployed, and keeps
#      the tag it replaces as PREVIOUS_TAG if that container was healthy;
#   3. recreates the container and waits up to two minutes for its health check. If the new container is
#      not healthy, the image that ran before starts again;
#   4. after a healthy deploy, removes the other images except the previous one.
#
# Exit codes: 0 deployed, or nothing to do · 1 the deploy failed (the image that ran before runs again
# when there was one) · 2 wrong usage, incomplete setup, or another deploy running
set -euo pipefail

cd "$(dirname "$0")"

readonly ENV_FILE=.env
readonly HEALTH_TIMEOUT=120
readonly SERVICE=web
readonly CONTAINER=quiz-builder

die() {
	local code=$1
	shift
	echo "deploy: $*" >&2
	exit "$code"
}

usage() {
	cat >&2 <<'EOF'
Usage: ./deploy.sh <sha>          run the image built from commit <sha> (40 characters)
       ./deploy.sh --rollback     go back to the image that ran before the last deploy
       ./deploy.sh status         show the deployed tags and the container's state
EOF
	exit 2
}

# The value of a setting in .env (the last line that sets it), without surrounding quotes.
env_get() {
	local line
	line=$(grep -E "^$1=" "$ENV_FILE" | tail -n 1) || true
	line=${line#*=}
	line=${line%$'\r'}
	line=${line#\"}
	line=${line%\"}
	printf '%s' "$line"
}

# Set a setting in .env, replacing the line that sets it or adding one. Values are tags (hex) or empty.
env_set() {
	if grep -qE "^$1=" "$ENV_FILE"; then
		sed -i "s/^$1=.*/$1=$2/" "$ENV_FILE"
	else
		if [[ -n $(tail -c 1 "$ENV_FILE") ]]; then
			echo >> "$ENV_FILE"
		fi
		printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
	fi
}

image_name() {
	local image
	image=$(env_get IMAGE)
	[[ -n $image ]] || die 2 "IMAGE is not set in $ENV_FILE."
	echo "$image"
}

# "running healthy", "running starting", "exited ", ... or "missing".
container_state() {
	docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER" 2> /dev/null || echo missing
}

running_image() {
	docker inspect --format '{{.Image}}' "$CONTAINER" 2> /dev/null || true
}

image_id() {
	docker image inspect --format '{{.Id}}' "$1" 2> /dev/null || true
}

# Start the container with the tag in .env and wait for its health check to pass.
start_and_wait() {
	local deadline state=missing
	docker compose up --detach "$SERVICE" || return 1
	deadline=$((SECONDS + HEALTH_TIMEOUT))
	while ((SECONDS < deadline)); do
		state=$(container_state)
		case $state in
			"running healthy") return 0 ;;
			*unhealthy | exited* | dead* | missing) break ;;
		esac
		sleep 2
	done
	echo "deploy: $CONTAINER is not healthy (state: $state). Its last log lines:" >&2
	docker compose logs --tail 40 "$SERVICE" >&2 || true
	return 1
}

# Remove the images other than the running and the previous one.
prune_images() {
	local image=$1 keep=$2 keep_previous=$3 tag
	while read -r tag; do
		if [[ $tag != "$keep" && $tag != "$keep_previous" && $tag != "<none>" ]]; then
			if docker image rm "$image:$tag" > /dev/null; then
				echo "deploy: removed $image:$tag"
			fi
		fi
	done < <(docker image ls "$image" --format '{{.Tag}}')
}

# Remove an image that no tag names any more: the earlier build of a re-published tag.
remove_if_untagged() {
	[[ -n $1 ]] || return 0
	if [[ $(docker image inspect --format '{{len .RepoTags}}' "$1" 2> /dev/null) == 0 ]]; then
		docker image rm "$1" > /dev/null 2>&1 || true
	fi
}

deploy() {
	local tag=$1 image ref current previous old_id old_state new_id
	image=$(image_name)
	ref=$image:$tag
	current=$(env_get TAG)
	previous=$(env_get PREVIOUS_TAG)
	old_id=$(running_image)
	old_state=$(container_state)

	echo "deploy: pulling $ref"
	if ! docker pull "$ref"; then
		[[ -n $(image_id "$ref") ]] || die 1 "could not pull $ref. Is the commit's image published, and is this server logged in to ghcr.io?"
		echo "deploy: the registry did not answer; using the local copy of $ref." >&2
	fi
	new_id=$(image_id "$ref")

	if [[ $tag == "$current" && $new_id == "$old_id" && $old_state == "running healthy" ]]; then
		echo "deploy: already running $tag."
		return 0
	fi

	env_set TAG "$tag"
	# Only an image that ran healthy is worth going back to.
	if [[ -n $current && $current != "$tag" && $old_state == "running healthy" ]]; then
		env_set PREVIOUS_TAG "$current"
	fi

	if start_and_wait; then
		echo "deploy: running $tag."
		prune_images "$image" "$tag" "$(env_get PREVIOUS_TAG)"
		remove_if_untagged "$old_id"
		return 0
	fi

	if [[ $old_state != "running healthy" ]]; then
		env_set TAG "$current"
		env_set PREVIOUS_TAG "$previous"
		die 1 "$tag is not healthy, and no healthy image ran before it."
	fi
	echo "deploy: going back to the image that ran before." >&2
	if [[ $tag == "$current" ]]; then
		# A new build under the same tag: point the tag at the earlier build again.
		docker tag "$old_id" "$ref"
	else
		env_set TAG "$current"
		env_set PREVIOUS_TAG "$previous"
	fi
	if start_and_wait; then
		remove_if_untagged "$new_id"
		die 1 "$tag was not healthy; the image that ran before runs again."
	fi
	die 1 "$tag was not healthy, and neither is the image that ran before. See: docker compose logs $SERVICE"
}

rollback() {
	local previous
	previous=$(env_get PREVIOUS_TAG)
	[[ -n $previous ]] || die 2 "there is no earlier image to go back to (PREVIOUS_TAG is empty)."
	echo "deploy: rolling back to $previous."
	deploy "$previous"
}

status() {
	printf 'tag: %s (previous: %s), container: %s\n' "$(env_get TAG)" "$(env_get PREVIOUS_TAG)" "$(container_state)"
}

main() {
	command -v docker > /dev/null || die 2 "docker is not installed."
	docker compose version > /dev/null 2>&1 || die 2 "the docker compose plugin is not installed."
	[[ -f docker-compose.yml ]] || die 2 "no docker-compose.yml next to deploy.sh."
	[[ -f $ENV_FILE ]] || die 2 "no $ENV_FILE next to deploy.sh: copy .env.example to $ENV_FILE and fill it in."

	[[ $# -eq 1 ]] || usage
	case $1 in
		status) status ;;
		*)
			# One deploy at a time: two would race on .env.
			if command -v flock > /dev/null; then
				exec 9> .deploy.lock
				flock -n 9 || die 2 "another deploy is running."
			fi
			if [[ $1 == --rollback ]]; then
				rollback
			elif [[ $1 =~ ^[0-9a-f]{40}$ ]]; then
				deploy "$1"
			else
				die 2 "\"$1\" is not a full commit SHA: 40 hex characters (git rev-parse <commit> prints it)."
			fi
			;;
	esac
}

main "$@"
