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


# ---------------------------------------------------------------------------------------------
# R6 P2 (2): site summary keeps real and simulated meters apart
# ---------------------------------------------------------------------------------------------
from datetime import timedelta  # noqa: E402


def _feed(client, key, minutes, power):
    """Readings every 5 min from Taipei 2026-07-02 00:00 for `minutes` minutes (inclusive)."""
    t0 = U(2026, 7, 1, 16)
    items = [{"ts": (t0 + timedelta(minutes=i)).isoformat(), "power_kw": power}
             for i in range(0, minutes + 1, 5)]
    r = client.post(f"{API}/ingest", headers={"X-API-Key": key}, json={"readings": items})
    assert r.status_code == 200, r.text


def _meter_with_key(client, world, name, is_demo):
    r = client.post(f"{API}/meters", headers=world.h_oa_a, json={
        "site_id": world.site_a.id, "name": name, "voltage": "high", "scheme": "two_stage",
        "customer_category": "industrial", "is_demo": is_demo})
    assert r.status_code == 201, r.text
    return r.json()["api_key"]


def _summary(client, world):
    r = client.get(f"{API}/sites/{world.site_a.id}/summary?date=2026-07-02", headers=world.h_oa_a)
    assert r.status_code == 200, r.text
    return r.json()


def test_summary_top_level_is_real_only_and_simulated_is_separate(client, world):
    _feed(client, _meter_with_key(client, world, "real", False), 60, 100.0)
    _feed(client, _meter_with_key(client, world, "sim", True), 60, 40.0)
    s = _summary(client, world)
    assert len(s["meters"]) == 2 and {m["is_demo"] for m in s["meters"]} == {True, False}
    assert s["kwh"] == pytest.approx(100.0)
    assert s["max_simultaneous_demand_kw"] == pytest.approx(100.0)
    assert s["max_demand_block_start"].startswith("2026-07-02T0")  # ties: last complete block
    assert s["simulated_kwh"] == pytest.approx(40.0)
    assert s["simulated_max_simultaneous_demand_kw"] == pytest.approx(40.0)
    assert s["simulated_max_demand_block_start"].startswith("2026-07-02T0")
    assert s["incomplete_blocks"] == s["simulated_incomplete_blocks"] == 96 - 4


def test_demo_gap_does_not_suppress_real_peak(client, world):
    _feed(client, _meter_with_key(client, world, "real", False), 60, 100.0)
    _feed(client, _meter_with_key(client, world, "sim", True), 15, 40.0)   # demo stops at 00:15
    s = _summary(client, world)
    assert s["incomplete_blocks"] == 96 - 4                  # unaffected by the demo gap
    assert s["max_simultaneous_demand_kw"] == pytest.approx(100.0)
    assert s["kwh"] == pytest.approx(100.0)
    assert s["simulated_incomplete_blocks"] == 96 - 1
    assert s["simulated_kwh"] == pytest.approx(10.0)


def test_only_demo_meters_leaves_real_totals_empty(client, world):
    _feed(client, _meter_with_key(client, world, "sim", True), 60, 40.0)
    s = _summary(client, world)
    assert (s["kwh"], s["max_simultaneous_demand_kw"], s["max_demand_block_start"],
            s["incomplete_blocks"]) == (0, 0.0, None, 0)
    assert s["simulated_kwh"] == pytest.approx(40.0)
    assert s["simulated_max_simultaneous_demand_kw"] == pytest.approx(40.0)


def test_only_real_meters_leaves_simulated_totals_empty(client, world):
    _feed(client, _meter_with_key(client, world, "real", False), 60, 100.0)
    s = _summary(client, world)
    assert s["kwh"] == pytest.approx(100.0)
    assert (s["simulated_kwh"], s["simulated_max_simultaneous_demand_kw"],
            s["simulated_max_demand_block_start"], s["simulated_incomplete_blocks"]) == (0, 0.0, None, 0)


# ---------------------------------------------------------------------------------------------
# R6 P2 (3): duplicate tariff version identifiers
# ---------------------------------------------------------------------------------------------
import yaml  # noqa: E402

from app.services import tariff as tariff_mod  # noqa: E402
from app.services.billing import compute_bill  # noqa: E402
from app.services.tariff import TariffBook, TariffError, load_default_book, load_tariff_file  # noqa: E402
from tests.test_bill import meter, month_samples  # noqa: E402


def _two_versions(v1_name, v2_name):
    """v1 = shipped rates until 2026-07-15; v2 from 07-16 with energy rates x2."""
    base = load_default_book().version_for(datetime(2026, 7, 1).date())
    v1 = base.model_copy(deep=True, update={"version": v1_name, "effective_to": datetime(2026, 7, 15).date()})
    v2 = base.model_copy(deep=True, update={"version": v2_name, "effective_from": datetime(2026, 7, 16).date(),
                                            "effective_to": None})
    for volt in v2.tables.values():
        for scheme in (volt.two_stage, volt.three_stage):
            for season in (scheme.summer, scheme.non_summer):
                for f in ("peak", "semi_peak", "sat_semi_peak", "off_peak"):
                    if getattr(season.energy, f) is not None:
                        setattr(season.energy, f, getattr(season.energy, f) * 2)
    return v1, v2


def test_book_rejects_duplicate_version_with_disjoint_dates():
    v1, v2 = _two_versions("same", "same")
    with pytest.raises(TariffError, match="same"):
        TariffBook([v1, v2])


def test_book_rejects_duplicate_version_after_strip():
    v1, v2 = _two_versions("same", " same ")
    with pytest.raises(TariffError, match="電價版本識別重複"):
        TariffBook([v1, v2])


@pytest.mark.parametrize("name", ["", "   "])
def test_blank_version_rejected(name, tmp_path):
    base = load_default_book().versions[0]
    data = yaml.safe_load((tariff_mod.TARIFF_DIR / "taipower-2025-10-01.yaml").read_text(encoding="utf-8"))
    data["version"] = name
    f = tmp_path / "blank.yaml"
    f.write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    with pytest.raises(TariffError):
        load_tariff_file(f)
    assert base.version  # shipped file is untouched


def test_distinct_versions_bill_each_day_at_own_rates():
    v1, v2 = _two_versions("v1", "v2")
    b = compute_bill(meter(), month_samples(2026, 7), "2026-07", book=TariffBook([v1, v2]))
    assert b["energy_charge"] == pytest.approx(518328.00)
    assert b["tariff_versions"] == ["v1", "v2"]


def test_billing_never_overwrites_even_if_duplicate_check_is_bypassed():
    v1, v2 = _two_versions("dup", "dup")
    book = object.__new__(TariffBook)     # bypass __init__ (hypothetical corrupt book)
    book.versions = [v1, v2]
    b = compute_bill(meter(), month_samples(2026, 7), "2026-07", book=book)
    assert b["energy_charge"] == pytest.approx(518328.00)   # NOT charged all-v2 (x2 everywhere)
    assert b["tariff_version"] == "dup"


def test_bill_api_returns_422_for_duplicate_book(client, world, meter_a, monkeypatch, tmp_path):
    src = yaml.safe_load((tariff_mod.TARIFF_DIR / "taipower-2025-10-01.yaml").read_text(encoding="utf-8"))
    a, b2 = dict(src), dict(src)
    a["effective_to"] = datetime(2026, 7, 15).date()
    b2["effective_from"] = datetime(2026, 7, 16).date()
    b2["effective_to"] = None
    for name, d in (("a.yaml", a), ("b.yaml", b2)):
        (tmp_path / name).write_text(yaml.safe_dump(d, allow_unicode=True), encoding="utf-8")
    monkeypatch.setattr(tariff_mod, "TARIFF_DIR", tmp_path)
    r = client.get(f"{API}/meters/{meter_a[0]['id']}/bill?month=2026-07", headers=world.h_oa_a)
    assert r.status_code == 422
    assert "電價版本識別重複" in r.json()["detail"]


def test_shipped_tariff_book_loads_with_unique_versions():
    names = [v.version for v in load_default_book().versions]
    assert len(names) == len(set(names)) and all(n.strip() for n in names)


def test_startup_fails_fast_on_broken_tariff_book(monkeypatch, tmp_path):
    from app.main import create_app
    src = yaml.safe_load((tariff_mod.TARIFF_DIR / "taipower-2025-10-01.yaml").read_text(encoding="utf-8"))
    a, b2 = dict(src), dict(src)
    a["effective_to"] = datetime(2026, 7, 15).date()
    b2["effective_from"] = datetime(2026, 7, 16).date()
    b2["effective_to"] = None
    for name, d in (("a.yaml", a), ("b.yaml", b2)):
        (tmp_path / name).write_text(yaml.safe_dump(d, allow_unicode=True), encoding="utf-8")
    monkeypatch.setattr(tariff_mod, "TARIFF_DIR", tmp_path)
    monkeypatch.setenv("EMS_ENV", "production")
    monkeypatch.setenv("JWT_SECRET", "s" * 40)
    monkeypatch.setenv("DATABASE_URL", "postgresql+psycopg://ems:secret@db/ems")
    with pytest.raises(TariffError, match="電價版本識別重複"):
        create_app()


# ---------------------------------------------------------------------------------------------
# R6 P3: over-contract assumption wording matches the computed thresholds
# ---------------------------------------------------------------------------------------------
def _over_items(bill, period, season="summer"):
    return [i for i in bill["over_contract"]["items"] if i["period"] == period and i["season"] == season]


def test_two_stage_note_matches_thresholds():
    # reg 50 + non-summer 20 + sat 10 + off 10 ; 100 kW flat in July -> over in summer peak/sat/off
    b = compute_bill(meter(reg=50, ns=20, sat=10, off=10), month_samples(2026, 7), "2026-07")
    text = "\n".join(b["assumptions"])
    assert "夏月不計非夏月契約" not in text
    assert "兩段式：非夏月契約僅於夏月平日尖峰之超約門檻不計入" in text
    assert "週六半尖峰與離峰之累計契約容量（夏月與非夏月）均含非夏月契約" in text
    assert "週六半尖峰與離峰超約用週六半尖峰/離峰契約單價" in text      # unit-price sentence kept
    # the computed thresholds agree with that wording
    (peak,) = _over_items(b, "peak")
    (sat,) = _over_items(b, "sat_semi_peak")
    (off,) = _over_items(b, "off_peak")
    assert peak["cumulative_contract_kw"] == pytest.approx(50)           # excludes non-summer 20
    assert sat["cumulative_contract_kw"] == pytest.approx(50 + 20 + 10)  # includes it
    assert off["cumulative_contract_kw"] == pytest.approx(50 + 20 + 10 + 10)


def test_three_stage_note_does_not_claim_two_stage_rule():
    b = compute_bill(meter(scheme="three_stage", reg=50, semi=20, sat=10, off=10),
                     month_samples(2026, 7), "2026-07")
    text = "\n".join(b["assumptions"])
    assert "夏月不計非夏月契約" not in text and "兩段式" not in text
    assert "週六半尖峰與離峰超約用週六半尖峰/離峰契約單價" in text
