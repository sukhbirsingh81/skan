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


def test_check_runs_the_selected_groups_from_the_repository_root(monkeypatch, tmp_path):
    (tmp_path / "Cargo.toml").touch()
    (tmp_path / "frontend").mkdir()
    nested = tmp_path / "python" / "tests"
    nested.mkdir(parents=True)
    monkeypatch.chdir(nested)
    calls = []

    def run(step, cwd, env):
        calls.append((step, cwd, env["RUSTDOCFLAGS"]))
        return type("Result", (), {"returncode": 3 if step[:2] == ["npm", "--prefix"] else 0})

    monkeypatch.setattr(cli.subprocess, "run", run)
    assert cli.check(["python"]) == 0
    assert [step for step, _, _ in calls] == cli.CHECKS["python"]
    assert {cwd for _, cwd, _ in calls} == {tmp_path}
    calls.clear()
    assert cli.check([]) == 3, "stops at the first failure"
    assert calls[-1][0] == cli.CHECKS["frontend"][0]
    assert cli.parser().parse_args(["check"]).groups == []
    with pytest.raises(SystemExit):
        cli.parser().parse_args(["check", "docs"])


def test_check_outside_the_repository_fails(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    with pytest.raises(SystemExit):
        cli.check([])
