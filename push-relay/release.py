"""Validate tag-driven image releases; never publish or read runtime credentials."""
import json
import os
import re
import subprocess
import sys


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def dockerhub_image(env):
    repository = env.get("PUSH_RELAY_DOCKERHUB_REPO", "")
    if repository.startswith("docker.io/"):
        repository = repository.removeprefix("docker.io/")
    # Use the publishing account's own namespace; organization delegation needs
    # a separately reviewed policy rather than an arbitrary registry destination.
    match = re.fullmatch(r"([a-z0-9]{4,30})/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)", repository)
    if not match or len(f"docker.io/{repository}") > 255:
        raise ValueError("configure PUSH_RELAY_DOCKERHUB_REPO as a Docker Hub namespace/repository")
    username = env.get("DOCKERHUB_USERNAME", "")
    if not re.fullmatch(r"[a-z0-9]{4,30}", username) or match[1] != username:
        raise ValueError("Docker Hub repository namespace must equal DOCKERHUB_USERNAME")
    token = env.get("DOCKERHUB_TOKEN", "")
    if not token or any(character.isspace() or ord(character) < 32 or ord(character) == 127
                        for character in token):
        raise ValueError("configure the protected DOCKERHUB_TOKEN before publishing")
    return f"docker.io/{repository}"


def release_metadata(env):
    if env.get("GITHUB_EVENT_NAME") != "push" or env.get("GITHUB_REF_TYPE") != "tag":
        raise ValueError("only tag pushes may publish")
    if env.get("GITHUB_REPOSITORY") != "yongman/multica":
        raise ValueError("image publication is limited to the configured repository")
    if env.get("PUSH_RELEASE_ENABLED") != "true":
        raise ValueError("configure the approved push-release environment before publishing")
    image = dockerhub_image(env)
    ref = env.get("GITHUB_REF", "")
    match = re.fullmatch(r"refs/tags/(push-relay-v(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2}))", ref)
    if not match or int(match[2]) > 2099:
        raise ValueError("expected push-relay-vX.Y.Z (major <= 2099, minor/patch <= 999)")
    tag = match[1]
    sha = env.get("GITHUB_SHA", "")
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or git("rev-parse", "HEAD") != sha:
        raise ValueError("checkout differs from the event commit")
    options = ["--unshallow"] if git("rev-parse", "--is-shallow-repository") == "true" else []
    git("fetch", "--no-tags", *options, "origin",
        "+refs/heads/android:refs/remotes/origin/android",
        f"+refs/tags/{tag}:refs/push-relay-release/tag")
    if git("rev-parse", "refs/push-relay-release/tag^{commit}") != sha:
        raise ValueError("release tag no longer points to the event commit")
    git("merge-base", "--is-ancestor", sha, "refs/remotes/origin/android")
    return {"image": image, "version": f"v{match[2]}.{match[3]}.{match[4]}",
            "tag": tag, "source": sha, "tags": f"{image}:{tag},{image}:sha-{sha}"}


if __name__ == "__main__":
    try:
        metadata = release_metadata(os.environ)
    except (ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Relay release refused: {error}")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.writelines(f"{key}={value}\n" for key, value in metadata.items())
    print(json.dumps(metadata, indent=2))
