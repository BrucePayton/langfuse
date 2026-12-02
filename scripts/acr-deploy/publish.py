#!/usr/bin/env python3
"""Verify and publish a Compose release made from images already in ACR."""

import argparse
from ipaddress import IPv4Network
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from update import (
    COMPOSE_FILES, DIGEST, SERVICES, compose_command, compose_environment,
    release_config, run, validate_config,
)

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent


def inspect(reference, template):
    for delay in (2, 5, 10, 0):
        result = subprocess.run(
            ("docker", "buildx", "imagetools", "inspect", reference, "--format", template),
            text=True, capture_output=True,
        )
        if result.returncode == 0:
            return json.loads(result.stdout)
        if not delay or "429" not in result.stderr:
            raise RuntimeError(result.stderr.strip())
        print(f"ACR rate limited {reference}; retrying in {delay}s", flush=True)
        time.sleep(delay)


def verified_digest(reference):
    manifest = inspect(reference, "{{json .Manifest}}")
    if "manifests" in manifest:
        platforms = [item.get("platform", {}) for item in manifest["manifests"]]
    else:
        platforms = [inspect(reference, "{{json .Image}}")]
    if not any(platform.get("os") == "linux" and platform.get("architecture") == "amd64"
               for platform in platforms) or not DIGEST.fullmatch(manifest["digest"]):
        raise ValueError(f"No linux/amd64 image manifest for {reference}")
    return manifest["digest"]


def smoke_test(release_dir, scratch, images, subnet):
    env_file = scratch / "smoke.env"
    env_file.write_text(
        "NEXTAUTH_URL=http://localhost:3000\nTELEMETRY_ENABLED=false\n"
        "LANGFUSE_AI_GATEWAY_SERVICE_KEY=\n"
    )
    # Drop published ports so the test stack never binds a host port.
    overrides = scratch / "smoke.yml"
    contents = "services:\n" + "".join(
        f"  {name}:\n    ports: !reset []\n"
        + ("    healthcheck:\n      start_period: 120s\n" if name == "clickhouse" else "")
        for name in SERVICES
    )
    if subnet:
        contents += (
            "networks:\n  default:\n    ipam:\n      config:\n"
            f"        - subnet: {subnet}\n"
        )
    overrides.write_text(contents)
    compose = compose_command(release_dir, scratch, env_file, scratch.name)
    compose += ["-f", str(overrides)]
    env = {
        key: value for key, value in compose_environment().items()
        if key in {"PATH", "HOME", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"}
        or key.startswith(("DOCKER_", "SSL_CERT_"))
    }
    validate_config(compose, images, env)
    run(*compose, "pull", "--policy", "missing", env=env)
    try:
        run(*compose, "up", "-d", "--pull", "never", "--no-build", "--wait",
            "--wait-timeout", "600", env=env)
        run(*compose, "exec", "-T", "langfuse-web", "node", "-e",
            "fetch('http://127.0.0.1:3000/langfuse/api/public/health"
            "?failIfDatabaseUnavailable=true', { redirect: 'error' })"
            ".then(r => { if (r.status !== 200) throw new Error('HTTP ' + r.status); "
            "console.log('Langfuse health returned HTTP 200'); })"
            ".catch(e => { console.error(e); process.exitCode = 1; })", env=env)
        pricing = run(
            *compose, "exec", "-T", "postgres", "psql", "-X", "-At",
            "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-c",
            "SELECT EXISTS (SELECT 1 FROM models m JOIN pricing_tiers t "
            "ON t.model_id = m.id WHERE m.scope = 'LANGFUSE' AND t.is_default)",
            env=env, capture=True,
        )
        if pricing.strip() != "t":
            raise ValueError("Worker did not populate default model prices in the migrated database")
    except Exception:
        run(*compose, "ps", "-a", env=env)
        run(*compose, "logs", "--tail", "35", env=env)
        subprocess.run([
            *compose, "exec", "-T", "clickhouse", "tail", "-n", "30",
            "/var/log/clickhouse-server/clickhouse-server.err.log",
        ], env=env, check=False)
        raise
    finally:
        run(*compose, "down", "--volumes", env=env)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image-root", default=os.getenv("ACR_IMAGE_ROOT"), required=not os.getenv("ACR_IMAGE_ROOT"))
    parser.add_argument("--app-tag", required=True)
    parser.add_argument("--web-tag")
    parser.add_argument("--smoke-subnet", type=IPv4Network, help="Unused subnet for the isolated smoke test network")
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    commit = run("git", "-C", str(ROOT), "rev-parse", "HEAD", capture=True).strip()
    if run("git", "-C", str(ROOT), "status", "--porcelain", capture=True).strip():
        parser.error("Commit the release source before publishing")
    infrastructure = json.loads((HERE / "infrastructure.json").read_text())
    references = {}
    for service, repo in SERVICES.items():
        tag = args.web_tag or args.app_tag if service == "langfuse-web" else args.app_tag
        version = f"@{infrastructure[service]}" if service in infrastructure else f":{tag}"
        references[service] = f"{args.image_root}/{repo}{version}"
    digests = [verified_digest(reference) for reference in references.values()]
    images = {service: f"{args.image_root}/{repo}@{digest}"
              for (service, repo), digest in zip(SERVICES.items(), digests)}
    with tempfile.TemporaryDirectory(prefix="langfuse-acr-smoke-") as temp:
        scratch = Path(temp)
        directory = scratch / "release"
        directory.mkdir()
        for name in COMPOSE_FILES:
            shutil.copyfile(ROOT / name, directory / name)
        for source in (HERE / "update.py", *HERE.glob("langfuse-acr-update.*"),
                       HERE / "langfuse-acr-update-alert.service"):
            shutil.copyfile(source, directory / source.name)
        (directory / "release.json").write_text(json.dumps({
            "schema": 1, "commit": commit, "images": images,
        }, indent=2) + "\n")
        release_config(directory, args.image_root)
        smoke_test(directory, scratch, images, args.smoke_subnet)
        (directory / "images.env").unlink()
        (directory / "images.override.json").unlink()
        if args.verify_only:
            return
        repository = f"{args.image_root}/langfuse-deploy"
        candidate = f"{repository}:{commit}"
        dockerfile = scratch / "release.Dockerfile"
        dockerfile.write_text("FROM scratch\nCOPY . /release/\n")
        run("docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false",
            "-f", str(dockerfile), "--tag", candidate, "--push", str(directory))
        digest = verified_digest(candidate)
        run("docker", "buildx", "imagetools", "create", "--prefer-index=false",
            "--tag", f"{repository}:stable", f"{repository}@{digest}")
        if verified_digest(f"{repository}:stable") != digest:
            raise ValueError("Published stable digest differs from the tested release")
        print(f"Published {repository}:stable at {digest}", flush=True)


if __name__ == "__main__":
    main()
