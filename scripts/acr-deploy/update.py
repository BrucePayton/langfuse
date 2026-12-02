#!/usr/bin/env python3
"""Deploy the release selected by the private ACR stable channel."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import urlsplit

SERVICES = {
    "langfuse-web": "langfuse",
    "langfuse-worker": "langfuse-worker",
    "langfuse-ai-gateway": "ai-gateway",
    "postgres": "postgres",
    "clickhouse": "clickhouse-server",
    "minio": "minio",
    "redis": "redis",
}
COMPOSE_FILES = ("docker-compose.yml", "docker-compose.acr.yml")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
LOCAL_HEALTH = "http://127.0.0.1:3000/langfuse/api/public/health"


def run(*arguments, capture=False, env=None):
    return subprocess.run(
        arguments, check=True, text=True, env=env,
        stdout=subprocess.PIPE if capture else None,
    ).stdout


def unpack_release(image, destination):
    container = run("docker", "create", "--platform", "linux/amd64", "--network",
                    "none", image, "/export-only", capture=True).strip()
    try:
        run("docker", "cp", f"{container}:/release/.", str(destination))
    finally:
        run("docker", "rm", container, capture=True)


def read_regular(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected regular release file: {path.name}")
    return path.read_text()


def release_config(directory, image_root):
    release = json.loads(read_regular(directory / "release.json"))
    if release["schema"] != 1 or not re.fullmatch(r"[0-9a-f]{40}", release["commit"]):
        raise ValueError("Unsupported release metadata")
    images = release["images"]
    if images.keys() != SERVICES.keys():
        raise ValueError("Release must contain all seven services")
    for service, repository in SERVICES.items():
        prefix = f"{image_root}/{repository}@"
        reference = images[service]
        if not reference.startswith(prefix) or not DIGEST.fullmatch(reference[len(prefix):]):
            raise ValueError(f"Invalid image reference for {service}")
    for file in COMPOSE_FILES:
        read_regular(directory / file)
    (directory / "images.override.json").write_text(json.dumps({
        "services": {
            service: {"image": reference, "platform": "linux/amd64"}
            for service, reference in images.items()
        }
    }))
    # The base ACR Compose file still interpolates its manual deployment values.
    (directory / "images.env").write_text(
        f"ACR_IMAGE_ROOT={image_root}\nACR_IMAGE_PLATFORM=linux/amd64\n"
        + "".join(f"{variable}=managed\n" for variable in (
            "ACR_LANGFUSE_TAG", "ACR_LANGFUSE_WEB_TAG", "ACR_CLICKHOUSE_TAG",
            "ACR_MINIO_TAG", "ACR_REDIS_TAG", "ACR_POSTGRES_TAG",
        ))
    )
    return release


def compose_command(directory, project_dir, env_file, project_name):
    return [
        "docker", "compose", "--project-directory", str(project_dir),
        "--project-name", project_name, "--env-file", str(env_file),
        "--env-file", str(directory / "images.env"),
        "-f", str(directory / COMPOSE_FILES[0]),
        "-f", str(directory / COMPOSE_FILES[1]),
        "-f", str(directory / "images.override.json"),
    ]


def compose_environment():
    return {key: value for key, value in os.environ.items()
            if not key.startswith(("ACR_", "COMPOSE_"))}


def validate_config(compose, images, env):
    effective = run(*compose, "config", "--images", capture=True, env=env)
    if sorted(effective.splitlines()) != sorted(images.values()):
        raise ValueError("Compose resolved an unexpected image set")


def save_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        json.dump(state, stream)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(stream.name, path)


def check_health(url):
    result = run("curl", "--silent", "--show-error", "--output", "/dev/null",
                 "--write-out", "%{http_code}", "--max-time", "15",
                 "--retry", "4", "--retry-all-errors", "--fail", url, capture=True)
    if result != "200":
        raise ValueError(f"Health check did not return HTTP 200: {url}")


def update(args):
    stable = f"{args.image_root}/langfuse-deploy:stable"
    repository = stable.removesuffix(":stable")
    reference = f"{repository}@{args.release_digest}" if args.release_digest else stable
    pull_output = run("docker", "pull", "--platform", "linux/amd64", reference,
                      capture=True)
    digest = re.search(r"^Digest: (sha256:[0-9a-f]{64})$", pull_output, re.MULTILINE)
    if not digest or (args.release_digest and digest[1] != args.release_digest):
        raise ValueError("Could not verify the downloaded release digest")
    reference = f"{repository}@{digest[1]}"
    state_file = args.state_dir / "state.json"
    state = json.loads(state_file.read_text()) if state_file.exists() else {}
    pending = state.get("attempted")
    if pending and not args.retry and not args.prepare:
        print(f"Deployment is paused after an unsuccessful or interrupted attempt: {pending}",
              flush=True)
        return
    if reference == state.get("current") and not args.prepare and not args.retry:
        print(f"Already deployed: {reference}", flush=True)
        return

    # Keep release files and the previous successful deployment available for diagnosis.
    release_dir = args.state_dir / "releases" / reference.split("@sha256:")[1]
    if not release_dir.exists():
        with tempfile.TemporaryDirectory(dir=release_dir.parent) as scratch:
            candidate = Path(scratch) / "candidate"
            candidate.mkdir()
            unpack_release(reference, candidate)
            release_config(candidate, args.image_root)
            candidate.rename(release_dir)
    release = release_config(release_dir, args.image_root)
    compose = compose_command(release_dir, args.project_dir, args.project_dir / ".env",
                              args.project_name)
    env = compose_environment()
    validate_config(compose, release["images"], env)
    run(*compose, "pull", "--policy", "missing", env=env)
    if args.prepare:
        print(f"Validated and pulled release {release['commit']} ({reference})", flush=True)
        return

    state["attempted"] = reference
    save_state(state_file, state)
    run(*compose, "up", "-d", "--pull", "never", "--no-build",
        "--wait", "--wait-timeout", "600", env=env)
    check_health(LOCAL_HEALTH)
    if args.public_health_url:
        check_health(args.public_health_url)
    if state.get("current") != reference:
        state["previous"] = state.get("current")
    state["current"] = reference
    del state["attempted"]
    save_state(state_file, state)
    print(f"Deployed {release['commit']} ({reference})", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image-root", default=os.getenv("ACR_IMAGE_ROOT"))
    parser.add_argument("--project-dir", type=Path, default=Path("/data/pei/langfuse"))
    parser.add_argument("--project-name", default=os.getenv("COMPOSE_PROJECT_NAME", "langfuse"))
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/langfuse-acr"))
    parser.add_argument("--public-health-url", default=os.getenv("ACR_PUBLIC_HEALTH_URL"))
    parser.add_argument("--release-digest")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prepare", action="store_true")
    mode.add_argument("--retry", action="store_true")
    args = parser.parse_args()
    if not args.image_root or not re.fullmatch(r"[a-z0-9][a-z0-9.:-]*/[a-z0-9][a-z0-9_-]*", args.image_root):
        parser.error("--image-root must be registry/namespace")
    if args.release_digest and (not DIGEST.fullmatch(args.release_digest)
                                or not (args.retry or args.prepare)):
        parser.error("--release-digest requires a sha256 digest and --retry or --prepare")
    if args.public_health_url:
        url = urlsplit(args.public_health_url)
        if (url.scheme != "https" or not url.hostname or url.username or url.password
                or url.path != "/langfuse/api/public/health" or url.query or url.fragment):
            parser.error("--public-health-url must be the HTTPS Langfuse health endpoint")
    os.umask(0o077)
    (args.state_dir / "releases").mkdir(parents=True, exist_ok=True)
    with (args.state_dir / "update.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Another deployment is running", flush=True)
            return
        update(args)


if __name__ == "__main__":
    main()
