"""Atlas v2 — Graphiti projector sidecar package.

Python 3.11+. Reads `stream:setup_lineage` from Redis, projects into FalkorDB
via graphiti-core, exposes a small HTTP API the TS critic uses for pattern
lookup. See README.md for architecture.
"""

__version__ = "0.1.0"
