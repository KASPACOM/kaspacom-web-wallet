"""Update only this application's immutable asset image in the frontend deployment."""
import copy
import os
import re
from pathlib import Path
import yaml

IMAGE = "us-east4-docker.pkg.dev/kaspacom-prod-202612/production/kaspacom/web-wallet-prod"
CONTAINER = "copy-wallet-assets"
MANIFEST = "gcp/production/frontends/deployment.yaml"


def update(content, digest):
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise ValueError("Invalid image digest")
    doc = yaml.safe_load(content)
    if doc.get("kind") != "Deployment" or doc.get("metadata", {}).get("name") != "stage-frontends" or doc["metadata"].get("namespace") != "kaspa":
        raise ValueError("Unexpected frontend deployment")
    containers = doc["spec"]["template"]["spec"]["initContainers"]
    matches = [c for c in containers if c.get("name") == CONTAINER]
    if len(matches) != 1:
        raise ValueError("Expected exactly one application asset container")
    old = matches[0]["image"]
    if not re.fullmatch(re.escape(IMAGE) + r"@sha256:[a-f0-9]{64}", old):
        raise ValueError("Unexpected previous asset image")
    new = IMAGE + "@" + digest
    pattern = r"(?m)^(\s*image: )" + re.escape(old) + r"$"
    result, count = re.subn(pattern, lambda m: m[1] + new, content)
    if count != 1:
        raise ValueError("Expected exactly one matching image line")
    expected = copy.deepcopy(doc)
    for c in expected["spec"]["template"]["spec"]["initContainers"]:
        if c["name"] == CONTAINER:
            c["image"] = new
    if yaml.safe_load(result) != expected:
        raise ValueError("Unexpected changes outside application asset image")
    return result


if __name__ == "__main__":
    manifest = Path("gitops") / MANIFEST
    manifest.write_text(update(manifest.read_text(), os.environ["DIGEST"]))
