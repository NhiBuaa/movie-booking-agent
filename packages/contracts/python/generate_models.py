from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
JSON_SCHEMA_DIR = (ROOT.parent / "generated" / "jsonschema").resolve()
OUT_DIR = (ROOT / "generated").resolve()
BARREL_PATH = OUT_DIR / "profile_password_models.py"


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    cmd = [
        "datamodel-codegen",
        "--input",
        str(JSON_SCHEMA_DIR),
        "--input-file-type",
        "jsonschema",
        "--output-model-type",
        "pydantic_v2.BaseModel",
        "--keep-model-order",
        "--use-annotated",
        "--use-standard-collections",
        "--target-python-version",
        "3.13",
        "--disable-timestamp",
        "--output",
        str(OUT_DIR),
    ]
    subprocess.run(cmd, check=True)

    schema_names = sorted(p.stem for p in JSON_SCHEMA_DIR.glob("*.json"))
    lines = [
        "# Generated barrel re-exporting all 42 Pydantic v2 models from Draft-07 JSON Schemas.",
        "from __future__ import annotations",
        "",
    ]
    for name in schema_names:
        lines.append(f"from .{name} import Model as {name}")
    lines.extend(
        [
            "",
            "SCHEMA_MODELS: dict[str, type] = {",
            *[f'    "{name}": {name},' for name in schema_names],
            "}",
            "",
            "__all__ = [",
            '    "SCHEMA_MODELS",',
            *[f'    "{name}",' for name in schema_names],
            "]",
            "",
        ]
    )
    BARREL_PATH.write_text("\n".join(lines), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
