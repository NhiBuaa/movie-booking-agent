import pydantic


def test_agent_python_runtime_ready() -> None:
    assert int(pydantic.__version__.split(".", maxsplit=1)[0]) >= 2
