"""A Python client of the kit's connect service (`spec/connect-service/api.md`), standard library only.

The service holds the VTA session, the client identity and the access tokens; this client holds a URL, a secret and
connection ids. A connection id is not a token. Nothing here reads, logs or stores a token, because none ever arrives.

Python applications use this until the Python Trust Tasks library exists and the native client (plan step 12) replaces
it (see the README).
"""

from .client import ConnectClient, ConnectError

__all__ = ["ConnectClient", "ConnectError"]
