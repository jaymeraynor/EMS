"""FQ-01 streaming samples, FQ-02 includes_vat, FQ-03 reading query bounds."""
from datetime import datetime, timedelta, timezone

import pytest
import yaml

from app import models
from app.services.energy import (
    daily_kwh, day_window, demand_blocks, integrate, integrate_windows, year_window,
)
from app.services.readings import iter_samples, load_samples
from app.services.tariff import TariffError, load_tariff_file, TARIFF_DIR

UTC = timezone.utc


def _seed(db, meter_id, pts):
    for ts, p, e in pts:
        db.add(models.Reading(meter_id=meter_id, ts=ts, power_kw=p, energy_kwh_total=e, source="api"))
    db.commit()


def _series():
    """2026-01-01 Taipei day: 5-min points, a 40 min gap, a power-only stretch (no register)."""
    t0 = datetime(2025, 12, 31, 15, 0, tzinfo=UTC)   # = 23:00 Taipei Dec 31 (before window)
    pts, kwh, t = [], 0.0, t0
    while t <= datetime(2026, 1, 1, 18, 0, tzinfo=UTC):
        if not (datetime(2026, 1, 1, 3, 0, tzinfo=UTC) < t < datetime(2026, 1, 1, 3, 40, tzinfo=UTC)):
            reg = None if datetime(2026, 1, 1, 9, 0, tzinfo=UTC) <= t < datetime(2026, 1, 1, 10, 0, tzinfo=UTC) else kwh
            pts.append((t, 50.0 + (t.minute % 7), reg))
        kwh += 4.5
        t += timedelta(minutes=5)
    return pts


@pytest.fixture()
def seeded(client, world, meter_a, db_session):
    mid = meter_a[0]["id"]
    _seed(db_session, mid, _series())
    return mid


@pytest.mark.parametrize("batch", [1, 2, 3, 7, 50, 288, 10_000])
def test_stream_equals_list(db_session, seeded, batch):
    lo, hi = day_window(datetime(2026, 1, 1).date())
    old = load_samples(db_session, seeded, lo, hi)
    assert old and list(iter_samples(db_session, seeded, lo, hi, batch)) == old


def test_batch_boundary_exactly_on_points(db_session, seeded):
    lo, hi = day_window(datetime(2026, 1, 1).date())
    n = len(load_samples(db_session, seeded, lo, hi))
    for batch in (n, n - 1, n + 1, n // 2):   # len == batch forces an extra empty/short fetch
        assert list(iter_samples(db_session, seeded, lo, hi, batch)) == load_samples(db_session, seeded, lo, hi)


def test_integrate_stream_matches_old_incl_gap_and_clip(db_session, seeded):
    lo, hi = day_window(datetime(2026, 1, 1).date())
    # window edges mid-segment (clip) and across the gap
    for s, e in [(lo, hi), (lo + timedelta(minutes=2), hi - timedelta(minutes=3)),
                 (datetime(2026, 1, 1, 2, 57, tzinfo=UTC), datetime(2026, 1, 1, 3, 50, tzinfo=UTC))]:
        old = integrate(load_samples(db_session, seeded, s, e), s, e, 15)
        for batch in (1, 4, 13, 500):
            new = integrate(iter_samples(db_session, seeded, s, e, batch), s, e, 15)
            assert new == old
    assert old.gap_seconds > 0


def test_daily_and_demand_accept_stream(db_session, seeded):
    d = datetime(2026, 1, 1).date()
    lo, hi = day_window(d)
    old = daily_kwh(load_samples(db_session, seeded, lo, hi), d, d, 15)
    assert daily_kwh(iter_samples(db_session, seeded, lo, hi, 5), d, d, 15) == old
    ob = demand_blocks(load_samples(db_session, seeded, lo, hi), d, 15)
    assert demand_blocks(iter_samples(db_session, seeded, lo, hi, 5), d, 15) == ob


def test_empty_and_single_point_streams(db_session, client, world, meter_a):
    mid = meter_a[0]["id"]
    s, e = year_window(2026)
    assert list(iter_samples(db_session, mid, s, e, 2)) == []
    assert integrate(iter_samples(db_session, mid, s, e, 2), s, e, 15).kwh == 0.0
    _seed(db_session, mid, [(datetime(2026, 3, 1, tzinfo=UTC), 10.0, None)])
    assert len(list(iter_samples(db_session, mid, s, e, 1))) == 1


def test_annual_scope2_api_unchanged_with_small_batches(client, world, seeded, monkeypatch):
    url = f"/api/v1/meters/{seeded}/scope2?year=2026"
    base = client.get(url, headers=world.h_oa_a)
    assert base.status_code == 200, base.text
    monkeypatch.setattr("app.services.readings.iter_samples.__defaults__", (3,))
    assert client.get(url, headers=world.h_oa_a).json() == base.json()


# --- FQ-02 ---------------------------------------------------------------------

def test_tariff_rejects_includes_vat_false(tmp_path):
    f = next(TARIFF_DIR.glob("*.yaml"))
    data = yaml.safe_load(f.read_text(encoding="utf-8"))
    assert load_tariff_file(f).includes_vat is True
    data["includes_vat"] = False
    bad = tmp_path / "bad.yaml"
    bad.write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    with pytest.raises(TariffError, match="includes_vat: false 尚不支援"):
        load_tariff_file(bad)


# --- FQ-03 ---------------------------------------------------------------------

@pytest.mark.parametrize("param", ["start", "end"])
@pytest.mark.parametrize("value", ["0001-01-01T00:00:00+08:00", "9999-12-31T23:59:59-08:00"])
def test_readings_extreme_time_is_422(client, world, meter_a, param, value):
    r = client.get(f"/api/v1/meters/{meter_a[0]['id']}/readings", headers=world.h_oa_a,
                   params={param: value})
    assert r.status_code == 422, r.text


def test_readings_future_bound_still_allowed(client, world, meter_a):
    r = client.get(f"/api/v1/meters/{meter_a[0]['id']}/readings", headers=world.h_oa_a,
                   params={"end": "2099-01-01T00:00:00+08:00"})
    assert r.status_code == 200 and r.json()["total"] == 0
