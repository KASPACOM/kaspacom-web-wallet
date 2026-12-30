"""Update only this application's immutable asset image in the frontend deployment."""
import copy
import os
import re
from pathlib import Path
import yaml

IMAGE = "us-east4-docker.pkg.dev/kaspacom-prod-202612/production/kaspacom/web-wallet-dev"
CONTAINER = "copy-wallet-assets"
MANIFEST = "gcp/development/frontends/deployment.yaml"


def update(content, digest):
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise ValueError("Invalid image digest")
    doc = yaml.safe_load(content)
    if doc.get("kind") != "Deployment" or doc.get("metadata", {}).get("name") != "dev-static-frontends" or doc["metadata"].get("namespace") != "kaspa":
        raise ValueError("Unexpected frontend deployment")
    containers = doc["spec"]["template"]["spec"]["initContainers"]
    matches = [c for c in containers if c.get("name") == CONTAINER]
    if len(matches) != 1:
        raise ValueError("Expected exactly one application asset container")
    old = matches[0]["image"]
    if not re.fullmatch(re.escape(IMAGE) + r"@sha256:[a-f0-9]{64}", old):
        raise ValueError("Unexpected previous asset image")
    new = IMAGE + "@" + digest
    # YAML source marks identify the selected scalar without reformatting the file.
    def field(node, key):
        values = [value for name, value in node.value if name.value == key]
        if len(values) != 1:
            raise ValueError("Missing or duplicate YAML field: " + key)
        return values[0]

    tree = yaml.compose(content)
    sequence = field(field(field(field(tree, "spec"), "template"), "spec"), "initContainers")
    selected = [node for node in sequence.value if field(node, "name").value == CONTAINER]
    if len(selected) != 1:
        raise ValueError("Ambiguous asset container")
    scalar = field(selected[0], "image")
    if scalar.value != old or scalar.style not in (None, "'", '"'):
        raise ValueError("Unsupported image scalar")
    quote = scalar.style or ""
    result = content[:scalar.start_mark.index] + quote + new + quote + content[scalar.end_mark.index:]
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
