#!/usr/bin/env bash
# Deploy the quiz generator on the server, the way glotsmith is deployed: the files live in
# /opt/quiz-builder (this script, docker-compose.yml, .env) and /usr/local/bin has links to this script:
#
#   deploy-quiz-builder              run the newest image CI published from main (the :main tag)
#   deploy-quiz-builder <sha>        run the image built from commit <sha> (all 40 characters)
#   deploy-quiz-builder set-login    set the site's user name and password (first, and to change them)
#   rollback-quiz-builder            go back to the image that ran before the last deploy (also: --rollback)
#   status-quiz-builder              the deployed commit, the login's user, the container and the site (also: status)
#
# Install, once:  sudo ln -sf /opt/quiz-builder/deploy.sh /usr/local/bin/deploy-quiz-builder
# (and the same for rollback-quiz-builder and status-quiz-builder). ./deploy.sh works too.
#
# A deploy:
#   1. finds the commit: the newest one is read from the :main image's label;
#   2. pulls the commit's image (a re-run of the workflow publishes a new build of the same commit under
#      the same tag, so it always asks the registry, and uses the local copy only when the registry fails);
#   3. pins the commit in .env (TAG), so a reboot or a later `docker compose up` keeps what was deployed,
#      and keeps the one it replaces as PREVIOUS_TAG if that container was healthy;
#   4. recreates the container and waits up to two minutes for its health check. If the new container is
#      not healthy, the image that ran before starts again;
#   5. after a healthy deploy, removes the other images except the previous one and :main, and checks that
#      https://SITE_HOST answers (a warning only: DNS, Traefik or Cloudflare, not the image).
#
# Exit codes: 0 deployed, or nothing to do · 1 the deploy failed (the image that ran before runs again
# when there was one) · 2 wrong usage, incomplete setup, or another deploy running
set -euo pipefail

readonly ENV_FILE=.env
readonly HEALTH_TIMEOUT=120
readonly SERVICE=web
readonly CONTAINER=quiz-builder
readonly LATEST=main
readonly REVISION_LABEL=org.opencontainers.image.revision
# How often the site is tried from outside after a deploy, 5 s apart (the CI test sets 1).
readonly SITE_CHECK_TRIES=${QUIZ_BUILDER_SITE_CHECK_TRIES:-6}

die() {
	local code=$1
	shift
	echo "deploy: $*" >&2
	exit "$code"
}

usage() {
	cat >&2 <<'EOF'
Usage: deploy-quiz-builder              run the newest image published from main
       deploy-quiz-builder <sha>        run the image built from commit <sha> (40 characters)
       deploy-quiz-builder set-login    set the site's user name and password
       rollback-quiz-builder            go back to the image that ran before the last deploy
       status-quiz-builder              show what runs, the login and whether the site answers
EOF
	exit 2
}

# The deploy directory: $QUIZ_BUILDER_DIR, else the folder this script is in (also when it is run
# through a link in /usr/local/bin), else /opt/quiz-builder.
deploy_dir() {
	local here
	here=$(dirname "$(readlink -f "$0")")
	if [[ -n ${QUIZ_BUILDER_DIR:-} ]]; then
		echo "$QUIZ_BUILDER_DIR"
	elif [[ -f $here/docker-compose.yml ]]; then
		echo "$here"
	else
		echo /opt/quiz-builder
	fi
}

# The value of a setting in .env (the last line that sets it), without surrounding quotes.
env_get() {
	local line
	line=$(grep -E "^$1=" "$ENV_FILE" | tail -n 1) || true
	line=${line#*=}
	line=${line%$'\r'}
	line=${line#[\"\']}
	line=${line%[\"\']}
	printf '%s' "$line"
}

# Set a setting in .env: replace the line that sets it, or add one. The value is written as given (a
# password hash has "$" and "/" in it, so no sed). Writing into the file keeps its owner and mode.
env_set() {
	local tmp
	tmp=$(mktemp)
	KEY=$1 VALUE=$2 awk '
		BEGIN { key = ENVIRON["KEY"]; line = key "=" ENVIRON["VALUE"] }
		index($0, key "=") == 1 { if (!done) print line; done = 1; next }
		{ print }
		END { if (!done) print line }' "$ENV_FILE" > "$tmp"
	cat "$tmp" > "$ENV_FILE"
	rm -f "$tmp"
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

# Remove the images other than the running and the previous one (and :main, which the next deploy reads).
prune_images() {
	local image=$1 keep=$2 keep_previous=$3 tag
	while read -r tag; do
		if [[ $tag != "$keep" && $tag != "$keep_previous" && $tag != "$LATEST" && $tag != "<none>" ]]; then
			if docker image rm "$image:$tag" > /dev/null; then
				echo "deploy: removed $image:$tag"
			fi
		fi
	done < <(docker image ls "$image" --format '{{.Tag}}')
}

# The commit of the newest image CI published from main: the :main tag carries it as a label.
latest_commit() {
	local image=$1 sha
	echo "deploy: looking up the newest image ($image:$LATEST)" >&2
	if ! docker pull --quiet "$image:$LATEST" > /dev/null; then
		[[ -n $(image_id "$image:$LATEST") ]] || die 1 "could not pull $image:$LATEST. Has CI published an image from main yet?"
		echo "deploy: the registry did not answer; using the local copy of $image:$LATEST." >&2
	fi
	sha=$(docker image inspect --format "{{index .Config.Labels \"$REVISION_LABEL\"}}" "$image:$LATEST" 2> /dev/null) || true
	[[ $sha =~ ^[0-9a-f]{40}$ ]] ||
		die 1 "$image:$LATEST does not say which commit it was built from: deploy one by its SHA (deploy-quiz-builder <sha>)."
	echo "$sha"
}

# After a deploy: does the site answer from outside (Cloudflare, Traefik, DNS)? 401 = it asks for the login.
site_check() {
	local host code=000 try
	host=$(env_get SITE_HOST)
	[[ -n $host ]] && command -v curl > /dev/null || return 0
	for ((try = 1; try <= SITE_CHECK_TRIES; try++)); do
		code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "https://$host/") || true
		[[ $code == 401 ]] && break
		((try < SITE_CHECK_TRIES)) && sleep 5
	done
	if [[ $code == 401 ]]; then
		echo "deploy: https://$host answers and asks for the login."
	else
		echo "deploy: warning: https://$host answers $code, not 401. The container is healthy, so check the DNS record, Traefik and Cloudflare." >&2
	fi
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
	[[ -n $(env_get AUTH_USER) && -n $(env_get AUTH_PASSWORD_HASH) ]] ||
		die 2 "the site has no login yet: run deploy-quiz-builder set-login first."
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
		site_check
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

# Ask for the site's user name and password and keep them in .env: the password only as a hash (SHA-512
# crypt), in single quotes so that docker compose leaves its "$" signs alone. A running container starts
# again with the new login. Reads from stdin too, without a terminal (the CI test does that).
set_login() {
	local user pass again hash made=
	command -v openssl > /dev/null || die 2 "openssl is needed to hash the password."
	read -r -p "User name: " user || true
	[[ $user =~ ^[A-Za-z0-9._@-]+$ ]] || die 2 "the user name may only have letters, digits and . _ @ - (nothing changed)."
	IFS= read -r -s -p "Password (press Enter alone to get a random one): " pass || true
	echo >&2
	if [[ -z $pass ]]; then
		pass=$(openssl rand -base64 30 | tr -dc 'A-Za-z0-9')
		pass=${pass:0:20}
		made=1
	else
		IFS= read -r -s -p "The same password again: " again || true
		echo >&2
		[[ $pass == "$again" ]] || die 2 "the two passwords differ (nothing changed)."
		((${#pass} >= 10)) || die 2 "use at least 10 characters (nothing changed)."
	fi
	# OpenSSL 1.0 has no SHA-512 crypt; nginx also checks Apache's MD5 hash ($apr1$).
	hash=$(printf '%s\n' "$pass" | openssl passwd -6 -stdin 2> /dev/null) ||
		hash=$(printf '%s\n' "$pass" | openssl passwd -apr1 -stdin) ||
		die 1 "openssl could not hash the password (nothing changed)."
	env_set AUTH_USER "$user"
	env_set AUTH_PASSWORD_HASH "'$hash'"
	echo "deploy: the login is user \"$user\"."
	if [[ -n $made ]]; then
		echo "deploy: its password, shown only now (keep it in a password manager): $pass"
	fi
	if [[ -n $(env_get TAG) && $(container_state) != missing ]]; then
		echo "deploy: starting the container again with the new login."
		start_and_wait || die 1 "the container did not start with the new login. See: docker compose logs $SERVICE"
		echo "deploy: done."
	else
		echo "deploy: the site will use it from the first deploy: deploy-quiz-builder"
	fi
}

status() {
	local user host code=-
	user=$(env_get AUTH_USER)
	host=$(env_get SITE_HOST)
	if [[ -n $host ]] && command -v curl > /dev/null; then
		code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "https://$host/") || true
	fi
	printf 'commit: %s (previous: %s)\nlogin: %s\ncontainer: %s\nsite: https://%s answers %s%s\n' \
		"$(env_get TAG)" "$(env_get PREVIOUS_TAG)" "${user:-none (run deploy-quiz-builder set-login)}" \
		"$(container_state)" "$host" "$code" "$([[ $code == 401 ]] && echo ' (asks for the login)')"
}

main() {
	local cmd dir image sha
	# The links rollback-quiz-builder and status-quiz-builder name their command and take no argument.
	case $(basename "$0") in
		rollback-quiz-builder)
			[[ $# -eq 0 ]] || usage
			cmd=--rollback
			;;
		status-quiz-builder)
			[[ $# -eq 0 ]] || usage
			cmd=status
			;;
		*)
			[[ $# -le 1 ]] || usage
			cmd=${1:-$LATEST}
			;;
	esac

	dir=$(deploy_dir)
	cd "$dir" 2> /dev/null || die 2 "no deploy directory $dir (or set QUIZ_BUILDER_DIR)."
	command -v docker > /dev/null || die 2 "docker is not installed."
	docker compose version > /dev/null 2>&1 || die 2 "the docker compose plugin is not installed."
	[[ -f docker-compose.yml ]] || die 2 "no docker-compose.yml in $dir."
	[[ -f $ENV_FILE ]] || die 2 "no $ENV_FILE in $dir: copy .env.example to $ENV_FILE and fill it in."

	case $cmd in
		status) status ;;
		-h | --help | help) usage ;;
		*)
			# One change at a time: two would race on .env.
			if command -v flock > /dev/null; then
				exec 9> .deploy.lock
				flock -n 9 || die 2 "another deploy is running."
			fi
			if [[ $cmd == set-login ]]; then
				set_login
			elif [[ $cmd == --rollback ]]; then
				rollback
			elif [[ $cmd == "$LATEST" ]]; then
				# Assignments, so that a failed lookup stops here (set -e ignores one inside an argument).
				image=$(image_name)
				sha=$(latest_commit "$image")
				deploy "$sha"
			elif [[ $cmd =~ ^[0-9a-f]{40}$ ]]; then
				deploy "$cmd"
			else
				die 2 "\"$cmd\" is not a full commit SHA: 40 hex characters (git rev-parse <commit> prints it)."
			fi
			;;
	esac
}

main "$@"
