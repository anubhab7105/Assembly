.PHONY: test lint run run-web install-dev

install-dev:
	python -m pip install -r requirements.txt -r requirements-dev.txt

test:
	python -m pytest -q

lint:
	python -m ruff check .
	python -m ruff format --check .

run:
	python -m uvicorn src.main:app --reload --timeout-graceful-shutdown 5

run-web:
	python scripts/dev_web.py
