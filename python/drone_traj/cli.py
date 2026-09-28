"""The `drone-traj` command: one entry point for running and checking the project.

`drone-traj serve` runs the planner service and the BFF in one process, each
on its own loopback port, and stops both when either stops or on Ctrl+C.
Use `--only` to run one of them, for example under a process manager.

`drone-traj check` runs the repository checks: Rust, frontend and Python.
"""

import argparse
import asyncio
import contextlib
import ipaddress
import os
import subprocess
import sys
from pathlib import Path

import uvicorn

DEFAULT_PORT = 8080


def loopback(host: str) -> str:
    """Argument type that accepts only loopback addresses."""
    try:
        if host == "localhost" or ipaddress.ip_address(host).is_loopback:
            return host
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("the services must bind to a loopback address")


def port(value: str) -> int:
    number = int(value)
    if not 0 < number < 65536:
        raise argparse.ArgumentTypeError("ports run from 1 to 65535")
    return number


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(prog="drone-traj", description=__doc__.splitlines()[0])
    commands = root.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve", help="run the planner service and the BFF")
    serve.add_argument("--host", type=loopback, default="127.0.0.1")
    serve.add_argument("--port", type=port, default=DEFAULT_PORT, help="BFF port (default 8080)")
    serve.add_argument(
        "--planner-port", type=port, help="planner service port (default: the BFF port + 1)"
    )
    serve.add_argument(
        "--only", choices=["planner", "bff"], help="run just one service in this process"
    )
    serve.add_argument(
        "--planner-url",
        help="with --only bff: where the planner runs (default: --host and --planner-port)",
    )
    check = commands.add_parser("check", help="run the repository checks")
    check.add_argument(
        "groups",
        nargs="*",
        choices=[*CHECKS, []],
        metavar="GROUP",
        help=f"any of {', '.join(CHECKS)} (default: all)",
    )
    return root


# Each step is a command run from the repository root. Frontend checks need
# `npm --prefix frontend ci` first; Rust checks need Cargo on PATH.
CHECKS: dict[str, list[list[str]]] = {
    "rust": [
        ["cargo", "fmt", "--all", "--", "--check"],
        ["cargo", "clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"],
        ["cargo", "test", "--workspace", "--locked"],
        ["cargo", "run", "--locked", "--quiet", "--example", "basic_trajectory"],
        ["cargo", "run", "--locked", "--quiet", "--example", "advanced_trajectory"],
        ["cargo", "doc", "--workspace", "--no-deps", "--locked"],
    ],
    "frontend": [
        ["npm", "--prefix", "frontend", "run", "check"],
        ["npm", "--prefix", "frontend", "test"],
        ["npm", "--prefix", "frontend", "run", "format:check"],
        ["npm", "--prefix", "frontend", "run", "build"],
    ],
    "python": [
        ["uv", "lock", "--check"],
        [sys.executable, "-m", "ruff", "check", "python"],
        [sys.executable, "-m", "ruff", "format", "--check", "python"],
        [sys.executable, "-m", "pytest", "-q"],
    ],
}


def repository_root(start: Path) -> Path:
    """The nearest directory holding the Cargo workspace and the frontend."""
    for directory in (start, *start.parents):
        if (directory / "Cargo.toml").is_file() and (directory / "frontend").is_dir():
            return directory
    raise SystemExit("drone-traj: run checks from inside the repository")


def check(groups: list[str]) -> int:
    root = repository_root(Path.cwd())
    environment = {**os.environ, "RUSTDOCFLAGS": "-D warnings"}
    for group in groups or list(CHECKS):
        for step in CHECKS[group]:
            print(f"drone-traj check: {' '.join(step)}", file=sys.stderr, flush=True)
            result = subprocess.run(step, cwd=root, env=environment)
            if result.returncode != 0:
                print(f"drone-traj check: failed ({group})", file=sys.stderr)
                return result.returncode
    print("drone-traj check: all checks passed", file=sys.stderr)
    return 0


def servers(args: argparse.Namespace) -> list[uvicorn.Server]:
    """Configured servers for the `serve` arguments. Apps are built here so
    configuration errors surface before anything binds."""
    from drone_traj import bff, planner_service

    planner_port = args.planner_port or args.port + 1
    if planner_port == args.port and args.only is None:
        raise SystemExit("drone-traj: the planner and the BFF need different ports")
    planner_url = args.planner_url or f"http://{args.host}:{planner_port}"

    def server(app, bind: int) -> uvicorn.Server:
        return uvicorn.Server(
            uvicorn.Config(app, host=args.host, port=bind, server_header=False, log_level="info")
        )

    built = []
    if args.only in (None, "planner"):
        built.append(server(planner_service.create_app(), planner_port))
    if args.only in (None, "bff"):
        built.append(server(bff.create_app(planner_url=planner_url), args.port))
    return built


async def run(running: list[uvicorn.Server]) -> None:
    """Serve until one server stops, then stop the others."""
    tasks = [asyncio.create_task(server.serve()) for server in running]
    _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    for server in running:
        server.should_exit = True
    await asyncio.gather(*pending)


def main(argv: list[str] | None = None) -> None:
    args = parser().parse_args(argv)
    if args.command == "check":
        raise SystemExit(check(args.groups))
    if args.command == "serve":
        running = servers(args)
        print(
            f"drone-traj: open http://{args.host}:{args.port}"
            if args.only != "planner"
            else f"drone-traj: planner on port {args.planner_port or args.port + 1}",
            file=sys.stderr,
        )
        with contextlib.suppress(KeyboardInterrupt):
            asyncio.run(run(running))
