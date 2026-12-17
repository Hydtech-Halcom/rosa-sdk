"""HTTP framework adapters."""

from .fastapi import mount_fastapi
from .flask import mount_flask

__all__ = ["mount_fastapi", "mount_flask"]
