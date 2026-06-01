"""Export the OpenAPI spec to a static `openapi.json` next to the package.

Run with:
    python -m mt5_broker.tools.export_openapi

Used so the spec is browsable via the static `swagger.html` page even when
the sidecar isn't running. CI can also diff this file against a fresh export
to catch undocumented schema drift.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path


def main() -> int:
    # Avoid importing MetaTrader5 at module-load by stubbing it in sys.modules
    # before importing api. (export_openapi runs on Linux CI too.)
    import types

    sys.modules.setdefault("MetaTrader5", types.ModuleType("MetaTrader5"))

    from mt5_broker.api import create_app

    app = create_app()
    spec = app.openapi()

    repo_root = Path(__file__).resolve().parents[2]
    out = repo_root / "openapi.json"
    out.write_text(json.dumps(spec, indent=2, sort_keys=True), encoding="utf-8")
    print(f"wrote {out} ({len(spec.get('paths', {}))} paths, {len(spec.get('components', {}).get('schemas', {}))} schemas)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
