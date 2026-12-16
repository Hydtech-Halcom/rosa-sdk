"""hydtech-rosa-sdk public API."""

from .adapters import mount_fastapi, mount_flask
from .gateway import RosaError, RosaResponse, RosaSDK, normalize_payload
from .manifest import ManifestError, load_manifest, validate_manifest, write_manifest

__version__ = "0.1.0"

__all__ = [
    "ManifestError",
    "RosaError",
    "RosaResponse",
    "RosaSDK",
    "load_manifest",
    "mount_fastapi",
    "mount_flask",
    "normalize_payload",
    "validate_manifest",
    "write_manifest",
    "__version__",
]
