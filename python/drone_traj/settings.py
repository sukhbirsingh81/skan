"""Local runtime settings without shell evaluation or process-environment mutation.

Process variables take precedence, including explicitly empty values. The
fallback is the `.env` file named by `DRONE_ENV_FILE`, or `.env` in the working
directory. The file is read once; restart the services after editing it.
"""

import os
import re
from functools import lru_cache
from pathlib import Path

MAX_FILE_BYTES = 64 * 1024
_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


class SettingsError(ValueError):
    """The local settings file is unreadable or malformed. Values are never echoed."""


def parse(text: str) -> dict[str, str]:
    """Parses literal assignments; no variable expansion, escapes or commands."""
    values: dict[str, str] = {}
    for index, line in enumerate(text.removeprefix("﻿").splitlines(), start=1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        line = line.removeprefix("export ").strip()
        invalid = SettingsError(f"Invalid .env assignment at line {index}. Values were not logged.")
        name, separator, value = line.partition("=")
        name = name.strip()
        if not separator or not _NAME.fullmatch(name):
            raise invalid
        value = value.strip()
        if value[:1] in ("'", '"'):
            if len(value) < 2 or value[-1] != value[0]:
                raise invalid
            value = value[1:-1]
        elif value.startswith("#"):
            value = ""
        else:
            value = value.split(" #", 1)[0].rstrip()
        values[name] = value
    return values


def env_file() -> Path:
    """Path of the local settings file."""
    return Path(os.environ.get("DRONE_ENV_FILE") or ".env")


@lru_cache(maxsize=1)
def local_values() -> dict[str, str]:
    """Reads and parses the local file once. A missing file means no values."""
    try:
        with env_file().open("rb") as file:
            data = file.read(MAX_FILE_BYTES + 1)
    except FileNotFoundError:
        return {}
    except OSError as error:
        raise SettingsError("Could not read the project .env file.") from error
    if len(data) > MAX_FILE_BYTES:
        raise SettingsError("The project .env file exceeds 64 KiB.")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise SettingsError("The project .env file must contain UTF-8 text.") from error
    return parse(text)


def resolve(name: str, process: str | None, file: dict[str, str] | None) -> str | None:
    """Process value first, then the file value."""
    if process is not None:
        return process
    return None if file is None else file.get(name)


def value(name: str) -> str | None:
    """Reads one setting. Call `local_values()` at startup to surface file errors."""
    try:
        file = local_values()
    except SettingsError:
        file = None
    return resolve(name, os.environ.get(name), file)
