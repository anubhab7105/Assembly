"""Tests for the OpenRouter free-model filter in scripts/list_models.py.

All offline: the helpers take plain catalogue data, and the one
end-to-end test intercepts the catalogue request with respx.
"""

from types import SimpleNamespace
from typing import Any

import httpx
import pytest
import respx

import scripts.list_models as list_models

CATALOGUE_URL = "https://openrouter.ai/api/v1/models"


def entry(model_id: Any, prompt: Any, completion: Any) -> dict[str, Any]:
    return {"id": model_id, "pricing": {"prompt": prompt, "completion": completion}}


@pytest.mark.parametrize("zero", ["0", "0.0", "0.000000", 0, 0.0])
def test_zero_prompt_and_completion_is_free(zero: Any) -> None:
    assert list_models.free_openrouter_ids([entry("a/m", zero, zero)]) == ["a/m"]


@pytest.mark.parametrize(
    ("prompt", "completion"),
    [
        ("0", "0.000002"),
        (0, 0.000002),
        ("0.000001", "0"),
        ("0.000001", "0.000002"),
        ("1e-400", "0"),  # float() would round this to zero
        ("0", "1e-400"),
        ("-1", "-1"),  # OpenRouter's marker for variable pricing
    ],
)
def test_any_non_zero_price_is_not_free(prompt: Any, completion: Any) -> None:
    assert list_models.free_openrouter_ids([entry("a/m", prompt, completion)]) == []


@pytest.mark.parametrize(
    "bad",
    [
        None,
        "",
        "free",
        "nan",
        "sNaN",
        "0__0",
        " 0 ",
        "\u0660",
        "1e-99999999999999999999",
        False,
        [],
        {},
        10**400,
    ],
    ids=lambda v: str(v)[:8],
)
def test_malformed_price_is_not_free(bad: Any) -> None:
    entries = [entry("a/prompt", bad, "0"), entry("a/completion", "0", bad)]
    assert list_models.free_openrouter_ids(entries) == []


@pytest.mark.parametrize(
    "model",
    [
        {"id": "a/m"},
        {"id": "a/m", "pricing": None},
        {"id": "a/m", "pricing": "0"},
        {"id": "a/m", "pricing": []},
        {"id": "a/m", "pricing": {}},
        {"id": "a/m", "pricing": {"prompt": "0"}},
        {"id": "a/m", "pricing": {"completion": "0"}},
    ],
)
def test_missing_or_malformed_pricing_is_not_free(model: dict[str, Any]) -> None:
    assert list_models.free_openrouter_ids([model]) == []


@pytest.mark.parametrize("pricing", [None, {}, {"prompt": "0", "completion": "1"}])
def test_free_suffix_is_free_whatever_the_pricing(pricing: Any) -> None:
    model = {"id": "a/m:free", "pricing": pricing}
    assert list_models.free_openrouter_ids([model]) == ["a/m:free"]


@pytest.mark.parametrize("model_id", ["a/m:free-trial", "a/m:free:beta", "a:free/m"])
def test_free_elsewhere_in_the_id_is_not_free(model_id: str) -> None:
    assert list_models.free_openrouter_ids([entry(model_id, "1", "1")]) == []


def test_malformed_entries_are_skipped_individually() -> None:
    entries = [
        entry("z/free", "0", "0"),
        None,
        "a/string:free",
        42,
        [],
        {},
        {"pricing": {"prompt": "0", "completion": "0"}},
        entry(None, "0", "0"),
        entry(7, "0", "0"),
        entry("", "0", "0"),
        entry("  ", "0", "0"),
        entry("a/free", 0, 0),
    ]
    assert list_models.free_openrouter_ids(entries) == ["a/free", "z/free"]


@respx.mock
async def test_listing_prints_only_free_models(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(
        list_models, "settings", SimpleNamespace(has_provider=lambda _name: False)
    )
    # Raw JSON, so numeric prices go through the script's own response parsing.
    respx.get(CATALOGUE_URL).mock(
        return_value=httpx.Response(
            200,
            content=b"""{"data": [
                {"id": "z/zero", "pricing": {"prompt": "0", "completion": "0"}},
                {"id": "b/numeric", "pricing": {"prompt": 0, "completion": 0.0}},
                {"id": "a/paid", "pricing": {"prompt": "0", "completion": "0.000002"}},
                {"id": "a/tiny", "pricing": {"prompt": 1e-400, "completion": 0}},
                {"id": "a/out-of-range",
                 "pricing": {"prompt": 1e-99999999999999999999, "completion": 0}},
                {"id": "a/no-pricing", "pricing": null},
                {"pricing": {"prompt": "0", "completion": "0"}},
                {"id": "a/suffix:free"}
            ]}""",
        )
    )

    await list_models.main()

    assert capsys.readouterr().out == (
        "openrouter free (3):\n  a/suffix:free\n  b/numeric\n  z/zero\n"
    )
