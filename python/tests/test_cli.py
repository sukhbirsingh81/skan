"""The drone-traj command line."""

import pytest

from drone_traj import cli


def config(server):
    return server.config.host, server.config.port


def test_serve_runs_both_services_on_adjacent_loopback_ports(monkeypatch):
    monkeypatch.setenv("DRONE_ALLOW_FREE_SPACE", "1")
    planner, frontend = cli.servers(cli.parser().parse_args(["serve", "--port", "9000"]))
    assert config(planner) == ("127.0.0.1", 9001)
    assert config(frontend) == ("127.0.0.1", 9000)
    assert planner.config.server_header is False


def test_serve_can_run_one_service():
    args = cli.parser().parse_args(["serve", "--only", "bff", "--planner-url", "http://[::1]:7000"])
    (only,) = cli.servers(args)
    assert config(only) == ("127.0.0.1", 8080)


@pytest.mark.parametrize(
    "argv",
    [
        ["serve", "--host", "0.0.0.0"],
        ["serve", "--host", "example.test"],
        ["serve", "--port", "70000"],
        ["serve", "--only", "both"],
        [],
    ],
)
def test_invalid_arguments_are_rejected(argv):
    with pytest.raises(SystemExit):
        cli.parser().parse_args(argv)


def test_ports_must_differ():
    args = cli.parser().parse_args(["serve", "--port", "9000", "--planner-port", "9000"])
    with pytest.raises(SystemExit):
        cli.servers(args)
