"""
Assembly — API key storage backends (TECH_STACK.md section 5, BYOK).

Keys are wrapped in pydantic SecretStr from the moment they enter the
backend: repr() and str() show '**********', never the value. The raw
value is revealed only at the single call site that talks to a provider.

Backends (selected by APP_MODE):
- dev:     EnvKeyStore — live process environment (developer only;
           refuses to even construct when app_env is production).
- web:     RequestKeyStore — keys arrive per execution request, live in
           memory for that run only, and are wiped in a finally path.
- desktop: KeyringKeyStore — Windows Credential Manager via `keyring`;
           keys never touch plain files or .env.
"""

from abc import ABC, abstractmethod
from collections.abc import Mapping
from threading import Lock, RLock

from pydantic import SecretStr

KeyValue = str | SecretStr | None
KeyMap = dict[str, SecretStr]

# os.environ is shared process state across all EnvKeyStore instances.
_ENV_KEYSTORE_LOCK = Lock()


def reveal(value: KeyValue) -> str:
    """Unwrap a key for the single provider call site. Never log the result."""
    if value is None:
        return ""
    if isinstance(value, SecretStr):
        return value.get_secret_value()
    return value


#: Invisible characters users pick up when copying keys from dashboards.
_ZERO_WIDTH_CHARS = ("\u200b", "\u200c", "\u200d", "\ufeff")


def clean_key(value: KeyValue) -> str:
    """Trim a pasted key: surrounding whitespace/newlines + zero-width chars.

    Pure function (never logs). Copy-paste from provider dashboards
    routinely adds a trailing newline or space; without this a valid
    key authenticates as invalid.
    """
    raw = reveal(value)
    for char in _ZERO_WIDTH_CHARS:
        raw = raw.replace(char, "")
    return raw.strip()


def wrap_keys(raw: Mapping[str, KeyValue]) -> KeyMap:
    """Normalize incoming keys to SecretStr, silently dropping empties."""
    wrapped: KeyMap = {}
    for provider, key in raw.items():
        value = clean_key(key)
        if value:
            wrapped[provider] = SecretStr(value)
    return wrapped


class KeyringAccessError(RuntimeError):
    """The OS keyring itself could not be read (locked, denied, unavailable).

    Deliberately distinct from a genuinely absent key: API surfaces must
    answer a retryable "keyring access failed" instead of a misleading
    "no stored key" (issue #39 review: missing key ≠ keyring failure).
    """


class CatalogUnavailableError(RuntimeError):
    """The provider catalog (models.yaml) could not be loaded.

    Deliberately distinct from KeyringAccessError so API surfaces can
    diagnose *why* a strict operation failed: an unreadable catalog is a
    server configuration problem ("repair the catalog"), while a
    KeyringAccessError is an OS-keyring problem ("retry the keyring").
    Wrapping catalog failures as keyring failures sends users down the
    wrong repair path (PR #207 codex review).
    """


class KeyStore(ABC):
    """Key storage backend interface."""

    @abstractmethod
    def get_keys(self) -> KeyMap:
        """Return provider id → SecretStr for every key held."""

    @abstractmethod
    def set_key(self, provider: str, key: KeyValue) -> None:
        """Store (or replace) one key."""

    @abstractmethod
    def has(self, provider: str) -> bool:
        """Check whether a usable key is held, without revealing it."""

    def providers(self) -> list[str]:
        """Ids with a usable key, sorted. Names only — never values."""
        return sorted(self.get_keys())

    def get_key_strict(self, provider: str) -> str | None:
        """Current value for one provider, with explicit OS-failure semantics.

        Returns None when no usable key is stored. Backends backed by an
        OS service (keyring) override this to raise KeyringAccessError
        when the service itself fails, so callers can distinguish a
        genuinely absent key from an unreadable key store.
        """
        value = clean_key(self.get_keys().get(provider))
        return value or None

    @abstractmethod
    def clear(self) -> None:
        """Drop everything held (memory wipe / delete from backend)."""


class RequestKeyStore(KeyStore):
    """Web mode: keys live in memory for one execution only."""

    def __init__(self, keys: Mapping[str, KeyValue] | None = None) -> None:
        self._keys: KeyMap = wrap_keys(keys or {})

    def get_keys(self) -> KeyMap:
        return dict(self._keys)

    def set_key(self, provider: str, key: KeyValue) -> None:
        value = clean_key(key)
        if value:
            self._keys[provider] = SecretStr(value)
        else:
            self._keys.pop(provider, None)

    def has(self, provider: str) -> bool:
        return provider in self._keys

    def clear(self) -> None:
        self._keys.clear()


#: Search keys share the keyring with the provider keys, but models.yaml
#: lists only model providers, so they are named here.
SEARCH_KEY_PROVIDERS = ("tavily",)

#: On Windows, `keyring` moves an existing entry aside on every write. Two
#: writes at the same time can lose a key, so all of them share one lock.
_KEYRING_WRITE_LOCK = RLock()


class KeyringKeyStore(KeyStore):
    """Desktop mode: OS-encrypted storage (Windows Credential Manager)."""

    def __init__(self, service: str = "Assembly") -> None:
        self._service = service

    def _backend(self):  # type: ignore[no-untyped-def]
        """Lazy import so the backend is only required in desktop mode."""
        try:
            import keyring
        except ImportError as exc:
            raise RuntimeError(
                "The 'keyring' library is not installed; desktop key storage "
                "needs it (pip install keyring, plus pywin32 on Windows)."
            ) from exc
        return keyring

    def _catalog_ids(self) -> list[str]:
        try:
            from src.providers.config import load_models_config

            return list(load_models_config().providers)
        except Exception:  # noqa: BLE001 — catalog trouble means no keyring listing
            return []

    def get_keys(self) -> KeyMap:
        backend = self._backend()
        keys: KeyMap = {}
        for provider in self._catalog_ids():
            value = backend.get_password(self._service, provider)
            if value:
                keys[provider] = SecretStr(value)
        return keys

    def set_key(self, provider: str, key: KeyValue) -> None:
        value = clean_key(key)
        if not value:
            self.delete(provider)
            return
        try:
            with _KEYRING_WRITE_LOCK:
                self._backend().set_password(self._service, provider, value)
        except Exception as exc:  # noqa: BLE001 — the OS service failed, not us
            raise KeyringAccessError(f"OS keyring write failed: {exc}") from exc

    def delete(self, provider: str) -> None:
        try:
            with _KEYRING_WRITE_LOCK:
                self._backend().delete_password(self._service, provider)
        except Exception:  # noqa: BLE001, S110 — deleting a missing entry is fine
            pass

    def delete_strict(self, provider: str) -> None:
        """Remove one entry, failing loudly when the OS keyring itself fails.

        Deleting an entry that is already gone is success (idempotent); a
        keyring backend error raises KeyringAccessError so callers can
        never report success while the credential still exists. The
        deletion is verified afterwards — a backend that silently keeps
        the entry also raises.
        """
        with _KEYRING_WRITE_LOCK:
            self._delete_verified(provider)

    def _delete_verified(self, provider: str) -> None:
        try:
            backend = self._backend()
        except RuntimeError as exc:
            raise KeyringAccessError(str(exc)) from exc
        try:
            exists = bool(backend.get_password(self._service, provider))
        except Exception as exc:  # noqa: BLE001 — the OS service failed, not us
            raise KeyringAccessError(f"OS keyring read failed: {exc}") from exc
        if not exists:
            return
        try:
            backend.delete_password(self._service, provider)
        except Exception as exc:  # noqa: BLE001 — the OS service failed, not us
            raise KeyringAccessError(f"OS keyring delete failed: {exc}") from exc
        try:
            still_present = bool(backend.get_password(self._service, provider))
        except Exception as exc:  # noqa: BLE001 — the OS service failed, not us
            raise KeyringAccessError(f"OS keyring read failed: {exc}") from exc
        if still_present:
            raise KeyringAccessError(
                f"The OS keyring still reports a stored entry for "
                f"{provider!r} after deletion"
            )

    def has(self, provider: str) -> bool:
        try:
            return bool(self._backend().get_password(self._service, provider))
        except Exception:  # noqa: BLE001 — an unreadable keyring reads as "no key"
            return False

    def get_key_strict(self, provider: str) -> str | None:
        """One credential, failing loudly when the OS keyring itself fails.

        None means the entry genuinely does not exist; KeyringAccessError
        means the keyring could not be read (locked, access denied, or the
        backend library is missing) — callers must never confuse the two.
        """
        try:
            backend = self._backend()
        except RuntimeError as exc:
            raise KeyringAccessError(str(exc)) from exc
        try:
            value = backend.get_password(self._service, provider)
        except Exception as exc:  # noqa: BLE001 — the OS service failed, not us
            raise KeyringAccessError(f"OS keyring read failed: {exc}") from exc
        return clean_key(value) if value else None

    def clear(self) -> None:
        for provider in [*self._catalog_ids(), *SEARCH_KEY_PROVIDERS]:
            self.delete_strict(provider)

    def clear_strict(self) -> None:
        """Drop every provider and search key, failing loud and complete.

        Three honesty rules (PR #207 review: bulk deletion must not report
        success over an unknown or partly-failed keyring):

        1. The provider catalog is loaded strictly — an unreadable
           catalog makes enumeration impossible, and answering "all keys
           deleted" over an unknown keyring is a lie by omission.
        2. One failing entry never stops the sweep: every entry gets its
           delete attempt so a retry after a transient lock maximizes
           what actually got removed.
        3. Any failure (backend error or an entry that survived its
           delete) raises a single aggregated KeyringAccessError naming the
           providers that may still be stored.
        """
        from src.providers.config import load_models_config

        try:
            providers = [*load_models_config().providers, *SEARCH_KEY_PROVIDERS]
        except Exception as exc:  # noqa: BLE001 — the catalog failed, not us
            # Catalog trouble is not keyring trouble: keep the failure
            # reason distinguishable so callers diagnose the right repair
            # path (PR #207 codex review: preserve catalog failure class).
            raise CatalogUnavailableError(
                f"Provider catalog unavailable; stored keys could not be "
                f"enumerated for deletion: {exc}"
            ) from exc
        failed: list[str] = []
        last_error: Exception | None = None
        # One lock for the whole sweep: a save waits until everything is gone.
        with _KEYRING_WRITE_LOCK:
            for provider in providers:
                try:
                    self.delete_strict(provider)
                except KeyringAccessError as exc:
                    failed.append(provider)
                    last_error = exc
        if failed:
            raise KeyringAccessError(
                f"Failed to delete stored keys for: {', '.join(sorted(failed))} "
                f"(last error: {last_error})"
            )


class EnvKeyStore(KeyStore):
    """Developer mode: keys from the live process environment.

    Settings remains a startup snapshot; process environment entries override
    its .env-loaded values and are read on each get_keys() call. An empty
    environment value explicitly masks a startup key after runtime deletion.
    Refuses to construct when app_env is production — production must use
    per-request (web) or OS-keyring (desktop) keys, never env keys.
    """

    def __init__(self) -> None:
        from src.core.config import settings

        if settings.is_production:
            raise RuntimeError(
                "EnvKeyStore is developer-mode only and refuses to start when "
                "APP_ENV is production. Use web (per-request keys) or desktop "
                "(OS keyring) mode instead."
            )
        self._owned: set[str] = set()

    @staticmethod
    def _key_attrs() -> dict[str, str]:
        return {
            "gemini": "gemini_api_key",
            "groq": "groq_api_key",
            "cerebras": "cerebras_api_key",
            "openrouter": "openrouter_api_key",
            "mistral": "mistral_api_key",
            "nvidia": "nvidia_api_key",
            "huggingface": "huggingface_api_key",
        }

    def get_keys(self) -> KeyMap:
        import os

        from src.core.config import settings

        keys: KeyMap = {}
        with _ENV_KEYSTORE_LOCK:
            for provider, attr in self._key_attrs().items():
                env_name = f"{provider.upper()}_API_KEY"
                raw = os.environ.get(env_name)
                if raw is None:
                    raw = getattr(settings, attr, SecretStr(""))
                value = clean_key(raw)
                if value:
                    keys[provider] = SecretStr(value)
        return keys

    def set_key(self, provider: str, key: KeyValue) -> None:
        import os

        if provider not in self._key_attrs():
            raise ValueError(f"unknown provider {provider!r}")
        env_name = f"{provider.upper()}_API_KEY"
        with _ENV_KEYSTORE_LOCK:
            os.environ[env_name] = clean_key(key)
            self._owned.add(provider)

    def has(self, provider: str) -> bool:
        return provider in self.get_keys()

    def clear(self) -> None:
        import os

        from src.core.config import settings

        key_attrs = self._key_attrs()
        with _ENV_KEYSTORE_LOCK:
            for provider in self._owned:
                env_name = f"{provider.upper()}_API_KEY"
                startup_key = getattr(settings, key_attrs[provider], SecretStr(""))
                if clean_key(startup_key):
                    os.environ[env_name] = ""
                else:
                    os.environ.pop(env_name, None)
            self._owned.clear()


def get_keystore(mode: str | None = None) -> KeyStore:
    """Select the backend for an APP_MODE (dev | web | desktop)."""
    from src.core.config import settings

    resolved = mode or settings.app_mode
    if resolved == "dev":
        return EnvKeyStore()
    if resolved == "web":
        return RequestKeyStore()
    if resolved == "desktop":
        return KeyringKeyStore()
    raise ValueError(f"unknown APP_MODE {resolved!r}; expected dev, web, or desktop")


def provider_key_env_names() -> list[str]:
    """Server-side provider-key variable names (never values)."""
    return [f"{provider.upper()}_API_KEY" for provider in EnvKeyStore._key_attrs()]


def server_keys_present() -> list[str]:
    """Provider/search key variable names set in this process (names only).

    Checks the process environment and the loaded settings (which may have
    read a dotenv file). Never returns values.
    """
    import os

    from src.core.config import settings

    found: list[str] = []
    for name in provider_key_env_names():
        if os.environ.get(name):
            found.append(name)
            continue
        try:
            configured = bool(reveal(getattr(settings, name.lower(), None)))
        except Exception:  # noqa: BLE001 — one unreadable field reads as unset
            configured = False
        if configured:
            found.append(name)
    return found


def enforce_web_key_policy() -> None:
    """Fail web-mode startup when server-side provider keys are configured.

    Web mode is BYOK: provider keys must arrive per request, never from the
    server environment or files. Raises RuntimeError naming the offending
    variables (names only, never values). Desktop/dev modes are unaffected.

    A server-side Tavily key is not fatal: it is ignored unless
    ALLOW_SERVER_SEARCH_KEY is set (see resolve_tavily_key), with one
    startup warning here.
    """
    from src.core.config import settings
    from src.core.logging_config import logger

    if not settings.is_web:
        return
    offenders = server_keys_present()
    if offenders:
        raise RuntimeError(
            "Web mode is BYOK: server-side provider keys are configured "
            f"({', '.join(sorted(offenders))}). Unset them; clients send "
            "keys per request."
        )
    import os

    tavily_set = bool(os.environ.get("TAVILY_API_KEY")) or bool(
        reveal(settings.tavily_api_key)
    )
    if tavily_set and not settings.allow_server_search_key:
        logger.warning(
            "Server   │ TAVILY_API_KEY is set but ALLOW_SERVER_SEARCH_KEY "
            "is false — the server key will be ignored in web mode."
        )


def resolve_tavily_key(explicit: KeyValue = None) -> SecretStr:
    """Per-request Tavily key if given, else the server key where allowed.

    Web mode ignores the server-side key unless ALLOW_SERVER_SEARCH_KEY is
    set. Never logs the value; callers must treat the result as secret.
    """
    if reveal(explicit):
        if isinstance(explicit, SecretStr):
            return explicit
        return SecretStr(reveal(explicit))
    from src.core.config import settings

    if settings.is_web and not settings.allow_server_search_key:
        return SecretStr("")
    return settings.tavily_api_key
