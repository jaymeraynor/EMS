"""Regression tests for code-review round 6 (codex-r6-findings)."""
from datetime import datetime, timezone

import pytest

from app import models

API = "/api/v1"
U = lambda *a: datetime(*a, tzinfo=timezone.utc)  # noqa: E731


# ---------------------------------------------------------------------------------------------
# R6 P2 (1): is_demo is immutable once a meter has readings
# ---------------------------------------------------------------------------------------------
def _mk_meter(client, world, name, is_demo):
    r = client.post(f"{API}/meters", headers=world.h_oa_a, json={
        "site_id": world.site_a.id, "name": name, "voltage": "high", "scheme": "two_stage",
        "contract_regular_kw": 100, "customer_category": "industrial", "is_demo": is_demo})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _add_reading(db, meter_id):
    db.add(models.Reading(meter_id=meter_id, ts=U(2026, 1, 1, 0), power_kw=10.0, source="api"))
    db.commit()


@pytest.mark.parametrize("start,new", [(True, False), (False, True)])
def test_is_demo_locked_with_readings_and_patch_is_atomic(client, world, db_session, start, new):
    mid = _mk_meter(client, world, "orig", start)
    _add_reading(db_session, mid)
    r = client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"is_demo": new, "name": "changed"})
    assert r.status_code == 409
    assert "讀數" in r.json()["detail"]
    got = client.get(f"{API}/meters/{mid}", headers=world.h_oa_a).json()
    assert got["is_demo"] is start and got["name"] == "orig"


def test_locked_is_demo_keeps_org_scope2_real_total(client, world, db_session):
    mid = _mk_meter(client, world, "sim", True)
    _add_reading(db_session, mid)
    url = f"{API}/orgs/{world.org_a.id}/scope2?year=2026"
    before = client.get(url, headers=world.h_oa_a).json()
    assert client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"is_demo": False}).status_code == 409
    after = client.get(url, headers=world.h_oa_a).json()
    assert after["kwh"] == before["kwh"] == 0
    assert after["scope2_tco2e"] == before["scope2_tco2e"]


@pytest.mark.parametrize("start", [True, False])
def test_is_demo_flips_freely_without_readings(client, world, start):
    mid = _mk_meter(client, world, "empty", start)
    r = client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"is_demo": not start})
    assert r.status_code == 200 and r.json()["is_demo"] is (not start)


def test_same_value_is_demo_with_readings_is_ok_and_other_fields_patch(client, world, db_session):
    mid = _mk_meter(client, world, "m", True)
    _add_reading(db_session, mid)
    r = client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"is_demo": True, "name": "renamed"})
    assert r.status_code == 200 and r.json()["name"] == "renamed" and r.json()["is_demo"] is True
    r = client.patch(f"{API}/meters/{mid}", headers=world.h_oa_a, json={"contract_regular_kw": 150})
    assert r.status_code == 200
