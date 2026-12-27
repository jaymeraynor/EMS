"""Regression tests for code-review round 7 (codex-r7-findings)."""
import threading
import time
from datetime import datetime, timezone

import pytest
from sqlalchemy import event

from app import models
from tests.test_review_r6 import _mk_meter

API = "/api/v1"


def _is_demo_change_body():
    return {"is_demo": False}


def test_patch_is_demo_takes_meter_lock(client, world, monkeypatch):
    """Changing is_demo must take the ingestion meter lock (dialect-independent spy)."""
    from app.routers import meters as mr
    calls = []
    real = getattr(mr, "lock_meter", None)
    monkeypatch.setattr(mr, "lock_meter", lambda db, mid: (calls.append(mid), real(db, mid))[1]
                        if real else calls.append(mid), raising=False)
    mid = _mk_meter(client, world, "m", True)
    r = client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"is_demo": False})
    assert r.status_code == 200, r.text
    assert calls == [mid]


def test_sqlite_patch_is_demo_takes_write_lock_before_exists_check(client, world, engine):
    if engine.dialect.name != "sqlite":
        pytest.skip("BEGIN IMMEDIATE is SQLite-specific")
    mid = _mk_meter(client, world, "m", True)
    seen = []

    def spy(conn, cursor, statement, params, context, executemany):
        seen.append(statement)

    event.listen(engine, "before_cursor_execute", spy)
    try:
        r = client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"is_demo": False})
    finally:
        event.remove(engine, "before_cursor_execute", spy)
    assert r.status_code == 200, r.text
    begin = next(i for i, s in enumerate(seen) if s.strip().upper() == "BEGIN IMMEDIATE")
    check = next(i for i, s in enumerate(seen) if "FROM readings" in s)
    assert begin < check


def test_patch_is_demo_waits_for_inflight_first_upload(client, world, engine):
    """PATCH racing a first upload must see the committed readings (-> 409), not a stale none."""
    if engine.dialect.name != "postgresql":
        pytest.skip("deterministic two-session interleaving needs row locks (PostgreSQL)")
    from sqlalchemy.orm import Session

    from app.services.ingest import _lock_meter

    mid = _mk_meter(client, world, "m", True)
    a = Session(engine)
    _lock_meter(a, mid)
    a.add(models.Reading(meter_id=mid, ts=datetime(2026, 1, 1, tzinfo=timezone.utc),
                         power_kw=1.0, source="api"))
    a.flush()
    out = {}

    def patch():
        out["r"] = client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"is_demo": False})

    t = threading.Thread(target=patch)
    t.start()
    try:
        time.sleep(0.8)
        blocked = t.is_alive()
    finally:
        a.commit()
        a.close()
    t.join(10)
    assert blocked, "PATCH did not wait for the ingest transaction's meter lock"
    assert out["r"].status_code == 409, out["r"].text
    assert client.get(f"{API}/meters/{mid}", headers=world.h_oa_a).json()["is_demo"] is True
