"""Regression tests for code-review round 5 (codex-r5-findings)."""
import pytest

from app.services.billing import Contracts, over_contract
from tests.test_bill import _by_period, rates


def _two(summer, demand, c):
    return _by_period(over_contract("two_stage", summer, demand, c,
                                    rates("high", "two_stage", summer).basic))


@pytest.mark.parametrize("summer", [True, False])
def test_two_stage_sat_offpeak_thresholds_include_non_summer(summer):
    # reg 100, ns 20, sat 20, off 10: sat cum 140, off cum 150 in BOTH seasons
    c = Contracts(100, 20, 0, 20, 10)
    items = _two(summer, {"peak": 0, "sat_semi_peak": 130, "off_peak": 145}, c)
    assert items["sat_semi_peak"].cumulative_contract_kw == pytest.approx(140)
    assert items["off_peak"].cumulative_contract_kw == pytest.approx(150)
    assert items["sat_semi_peak"].amount == 0
    assert items["off_peak"].amount == 0


def test_two_stage_peak_threshold_unchanged_by_fix():
    c = Contracts(100, 20, 0, 20, 10)
    assert _two(True, {}, c)["peak"].cumulative_contract_kw == pytest.approx(100)
    assert _two(False, {}, c)["peak"].cumulative_contract_kw == pytest.approx(120)


def test_two_stage_summer_sat_excess_and_tier_split_use_full_cumulative():
    # sat demand 160 vs cum 140 -> raw 20 ; 10% of 140 = 14 -> 14 @2x, 6 @3x
    c = Contracts(100, 20, 0, 20, 10)
    it = _two(True, {"peak": 0, "sat_semi_peak": 160}, c)["sat_semi_peak"]
    assert (it.raw_excess_kw, it.excess_kw) == (pytest.approx(20), pytest.approx(20))
    assert (it.tier1_kw, it.tier2_kw) == (pytest.approx(14), pytest.approx(6))


def test_two_stage_non_duplication_uses_raw_excess_of_higher_priority():
    # summer peak 130 -> raw 30 ; sat 160 -> raw 20 (<30) -> net 0 ; off 170 vs 150 -> raw 20 -> net 0
    c = Contracts(100, 20, 0, 20, 10)
    items = _two(True, {"peak": 130, "sat_semi_peak": 160, "off_peak": 185}, c)
    assert items["sat_semi_peak"].excess_kw == 0
    # off raw 35 minus max(30, 20) = 5
    assert items["off_peak"].raw_excess_kw == pytest.approx(35)
    assert items["off_peak"].excess_kw == pytest.approx(5)


def test_three_stage_ignores_non_summer_contract():
    # Three-stage has no non-summer capacity (basic_charge ignores it too): a stray value
    # must not enter any threshold.
    c = Contracts(100, 20, 50, 20, 10)
    items = _by_period(over_contract("three_stage", False, {}, c,
                                     rates("high", "three_stage", False).basic))
    assert items["semi_peak"].cumulative_contract_kw == pytest.approx(150)
    assert items["sat_semi_peak"].cumulative_contract_kw == pytest.approx(170)
    assert items["off_peak"].cumulative_contract_kw == pytest.approx(180)


# ---------------------------------------------------------------------------------------------
# R5 P2 (1): batched register lookups + CSV row limit
# ---------------------------------------------------------------------------------------------
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import event, insert

from app import models
from app.schemas import ReadingIn
from app.services import ingest as ingest_svc
from app.services.ingest import IngestRejected, store_readings

UTC = timezone.utc
T0 = datetime(2026, 1, 1, tzinfo=UTC)


def _mins(n, secs=0):
    return T0 + timedelta(minutes=n, seconds=secs)


def _ri(ts, kwh=None, kvarh=None, kw=1.0):
    return ReadingIn(ts=ts, power_kw=kw, energy_kwh_total=kwh, kvarh_total=kvarh)


def _stored(db, meter, rows):
    """rows: (ts, kwh, kvarh)"""
    db.execute(insert(models.Reading), [
        {"meter_id": meter.id, "ts": t, "power_kw": 1.0, "energy_kwh_total": a, "kvarh_total": b,
         "source": "api", "received_at": T0} for t, a, b in rows])
    db.commit()


@pytest.fixture()
def meter_row(db_session, meter_a):
    return db_session.get(models.Meter, meter_a[0]["id"])


def _reject(db, meter, items):
    with pytest.raises(IngestRejected) as ei:
        store_readings(db, meter, items, "api")
    return ei.value.errors


def test_batched_decrease_vs_stored_earlier(db_session, meter_row):
    _stored(db_session, meter_row, [(_mins(0), 100.0, None)])
    errs = _reject(db_session, meter_row, [_ri(_mins(5), kwh=50.0)])
    assert errs == [{"index": 0, "error": "energy_kwh_total 50.0 is lower than the earlier value 100.0"}]


def test_batched_incoming_above_later_stored(db_session, meter_row):
    _stored(db_session, meter_row, [(_mins(10), 100.0, None)])
    errs = _reject(db_session, meter_row, [_ri(_mins(5), kwh=150.0)])
    assert errs == [{"index": 0,
                     "error": "energy_kwh_total 150.0 is higher than the later stored value 100.0"}]


def test_batched_out_of_order_interleaved_with_stored(db_session, meter_row):
    _stored(db_session, meter_row, [(_mins(2), 20.0, None), (_mins(6), 60.0, None)])
    items = [_ri(_mins(7), kwh=70.0), _ri(_mins(1), kwh=10.0), _ri(_mins(4), kwh=30.0),
             _ri(_mins(5), kwh=10.0)]           # idx 3 is below the 30 before it (and below stored 20)
    errs = _reject(db_session, meter_row, items)
    assert [e["index"] for e in errs] == [3]
    assert errs[0]["error"] == "energy_kwh_total 10.0 is lower than the earlier value 30.0"
    # same batch with a valid ordering is accepted
    ok = [_ri(_mins(7), kwh=70.0), _ri(_mins(1), kwh=10.0), _ri(_mins(4), kwh=30.0), _ri(_mins(5), kwh=50.0)]
    assert store_readings(db_session, meter_row, ok, "api")["inserted"] == 4


def test_batched_only_one_register_populated(db_session, meter_row):
    _stored(db_session, meter_row, [(_mins(0), 100.0, 5.0)])
    # kvarh only, ok; kwh absent so kwh=100 stored must not be compared
    assert store_readings(db_session, meter_row, [_ri(_mins(3), kvarh=6.0)], "api")["inserted"] == 1
    errs = _reject(db_session, meter_row, [_ri(_mins(4), kvarh=1.0), _ri(_mins(5), kwh=200.0)])
    assert errs == [{"index": 0, "error": "kvarh_total 1.0 is lower than the earlier value 6.0"}]


def test_batched_null_stored_register_values_are_ignored(db_session, meter_row):
    # A stored reading with NULL kwh between must not act as a neighbour (nor as 0).
    _stored(db_session, meter_row, [(_mins(0), 100.0, None), (_mins(5), None, 1.0), (_mins(10), 200.0, None)])
    assert store_readings(db_session, meter_row, [_ri(_mins(6), kwh=150.0)], "api")["inserted"] == 1
    errs = _reject(db_session, meter_row, [_ri(_mins(7), kwh=90.0)])
    assert errs[0]["error"] == "energy_kwh_total 90.0 is lower than the earlier value 150.0"


def test_batched_chunk_boundary(db_session, meter_row, monkeypatch):
    monkeypatch.setattr(ingest_svc, "_CHUNK", 3)
    # stored 25 at minute 3.5 sits between incoming rows that land in different chunks (3 | 4)
    _stored(db_session, meter_row, [(_mins(3, 30), 25.0, None), (_mins(20), 1000.0, None)])
    items = [_ri(_mins(i), kwh=float(i * 10)) for i in range(10)]
    errs = _reject(db_session, meter_row, items)
    assert errs == [{"index": 3, "error": "energy_kwh_total 30.0 is higher than the later stored value 25.0"}]
    ok = [_ri(_mins(i), kwh=float(i * 5 if i < 4 else 30 + i)) for i in range(10)]   # 15 < 25 < 34
    assert store_readings(db_session, meter_row, ok, "api")["inserted"] == 10


def _count_statements(engine, fn):
    n = []
    def hook(conn, cur, stmt, params, ctx, many):
        n.append(stmt)
    event.listen(engine, "before_cursor_execute", hook)
    try:
        fn()
    finally:
        event.remove(engine, "before_cursor_execute", hook)
    return len(n)


def _history(db, meter):
    # stored before, inside (offset by 30 s) and after the 2,000 minute batch span; value = minutes
    rows = [(_mins(m), float(m), float(m)) for m in range(-600, -10, 30)]
    rows += [(_mins(m, 30), m + 0.5, m + 0.5) for m in range(0, 2000, 97)]
    rows += [(_mins(m), float(m), float(m)) for m in range(2100, 2700, 30)]
    _stored(db, meter, rows)


@pytest.mark.parametrize("n", [200, 2000])
def test_register_validation_query_count_is_bounded(engine, db_session, meter_row, n):
    _history(db_session, meter_row)
    items = [_ri(_mins(i), kwh=float(i), kvarh=float(i)) for i in range(n)]
    calls = _count_statements(engine, lambda: store_readings(db_session, meter_row, items, "api"))
    # per-row lookups would be 4*n statements; batched stays a small constant per 500-1000 rows
    assert calls < 30, calls


def test_register_validation_query_count_does_not_grow_linearly(engine, db_session, meter_row):
    _history(db_session, meter_row)
    small = [_ri(_mins(i), kwh=float(i), kvarh=float(i)) for i in range(200)]
    c_small = _count_statements(engine, lambda: store_readings(db_session, meter_row, small, "api"))
    big = [_ri(_mins(i), kwh=float(i), kvarh=float(i)) for i in range(200, 2000)]
    c_big = _count_statements(engine, lambda: store_readings(db_session, meter_row, big, "api"))
    assert c_big <= c_small + 12, (c_small, c_big)


# --- row limit -------------------------------------------------------------------------------
def _csv(n, blank_every=0):
    lines = ["ts,power_kw"]
    for i in range(n):
        lines.append(f"{(_mins(i)).isoformat()},1.0")
        if blank_every and i % blank_every == 0:
            lines.append("")
    return ("\n".join(lines) + "\n").encode()


def _upload(client, headers, mid, content):
    return client.post(f"/api/v1/meters/{mid}/readings/csv", headers=headers,
                       files={"file": ("r.csv", content, "text/csv")})


def _count(db, mid):
    db.expire_all()
    return db.query(models.Reading).filter_by(meter_id=mid).count()


def test_max_csv_rows_setting_default(monkeypatch):
    from app.config import get_settings
    monkeypatch.delenv("MAX_CSV_ROWS", raising=False)
    assert get_settings().max_csv_rows == 50000
    monkeypatch.setenv("MAX_CSV_ROWS", "7")
    assert get_settings().max_csv_rows == 7


def test_csv_exactly_limit_rows_ok_and_blank_lines_not_counted(client, world, meter_a, db_session, monkeypatch):
    monkeypatch.setenv("MAX_CSV_ROWS", "20")
    r = _upload(client, world.h_oa_a, meter_a[0]["id"], _csv(20, blank_every=2))
    assert r.status_code == 200, r.text
    assert r.json()["inserted"] == 20


def test_csv_over_limit_returns_413_and_inserts_nothing(client, world, meter_a, db_session, monkeypatch):
    monkeypatch.setenv("MAX_CSV_ROWS", "20")
    r = _upload(client, world.h_oa_a, meter_a[0]["id"], _csv(21))
    assert r.status_code == 413
    assert "20" in r.json()["detail"] and "分批" in r.json()["detail"]
    assert _count(db_session, meter_a[0]["id"]) == 0


def test_parse_csv_stops_at_limit_without_parsing_rest(monkeypatch):
    from app.services.csv_import import CsvTooManyRows, parse_csv
    monkeypatch.setenv("MAX_CSV_ROWS", "5")
    raw = _csv(6) + b"garbage,row,with,wrong,columns\n" * 1000
    with pytest.raises(CsvTooManyRows):          # not CsvRowErrors: rows after the limit never parsed
        parse_csv(raw)


# --- timing sanity: 50,000-row import into a meter with history --------------------------------
def test_import_50000_rows_with_history_is_fast(client, world, meter_a, db_session):
    mid = meter_a[0]["id"]
    meter = db_session.get(models.Meter, mid)
    n = 50000
    # history before / inside (30 s offset) / after the span; value == minutes since T0
    hist = [(_mins(m), float(m), float(m)) for m in range(-60 * 24 * 90, 0, 60)]
    hist += [(_mins(m, 30), m + 0.5, m + 0.5) for m in range(0, n, 60)]
    hist += [(_mins(m), float(m), float(m)) for m in range(n + 60, n + 60 * 24 * 90, 60)]
    _stored(db_session, meter, hist)
    lines = ["ts,power_kw,energy_kwh_total,kvarh_total"] + [
        f"{_mins(i).isoformat()},1.5,{i},{i}" for i in range(n)]
    t = time.perf_counter()
    r = _upload(client, world.h_oa_a, mid, ("\n".join(lines) + "\n").encode())
    secs = time.perf_counter() - t
    print(f"\nIMPORT_50000_SECONDS={secs:.2f}")
    assert r.status_code == 200, r.text[:300]
    assert r.json()["inserted"] == n
    assert secs < 30


# ---------------------------------------------------------------------------------------------
# R5 P2 (2): explicit timezone required; Unix epoch timestamps rejected
# ---------------------------------------------------------------------------------------------
import re
from pathlib import Path

from app import schemas

BAD_TS = [1700000000, 1700000000.5, True, "1700000000", "1700000000.5", " 1700000000 ", "-1", "1e9",
          "2026-07-01T08:00:00", "2026-07-01 08:00:00", "2026-07-01", "", "   ", None]
GOOD_TS = ["2026-07-01T08:00:00+08:00", "2026-07-01T00:00:00Z", "2026-07-01T00:00:00.250Z",
           "2026-07-01 08:00:00+08:00", "2026-07-01T08:00+0800", "2026-07-01T00:00:00z"]


@pytest.mark.parametrize("ts", BAD_TS, ids=repr)
def test_reading_in_rejects_epoch_numbers_naive_and_empty(ts):
    from pydantic import ValidationError
    with pytest.raises(ValidationError) as ei:
        ReadingIn(ts=ts, power_kw=1)
    if ts is not None and ts != "" and ts != "   ":
        assert "explicit timezone offset" in str(ei.value) or "ISO 8601" in str(ei.value)


@pytest.mark.parametrize("ts", GOOD_TS)
def test_reading_in_accepts_iso_with_offset(ts):
    r = ReadingIn(ts=ts, power_kw=1)
    assert r.ts.utcoffset() == timedelta(0)
    assert r.ts.year == 2026


def test_reading_in_accepts_aware_datetime_and_rejects_naive_datetime():
    from pydantic import ValidationError
    assert ReadingIn(ts=datetime(2026, 7, 1, tzinfo=UTC), power_kw=1)
    with pytest.raises(ValidationError):
        ReadingIn(ts=datetime(2026, 7, 1), power_kw=1)


@pytest.mark.parametrize("ts", [1700000000, 1700000000.5, "1700000000"], ids=repr)
def test_json_ingest_rejects_epoch_and_stores_nothing(client, meter_a, db_session, ts):
    body, key = meter_a
    r = client.post("/api/v1/ingest", headers={"X-API-Key": key},
                    json={"readings": [{"ts": ts, "power_kw": 1.0}]})
    assert r.status_code == 422
    assert _count(db_session, body["id"]) == 0


def test_json_ingest_accepts_z_and_offset(client, meter_a, db_session):
    body, key = meter_a
    r = client.post("/api/v1/ingest", headers={"X-API-Key": key}, json={"readings": [
        {"ts": "2026-07-01T00:00:00Z", "power_kw": 1.0},
        {"ts": "2026-07-01T08:01:00+08:00", "power_kw": 1.0}]})
    assert r.status_code == 200 and r.json()["inserted"] == 2


def test_csv_numeric_ts_cell_rejected_with_row_number(client, world, meter_a, db_session):
    csv_ = ("ts,power_kw\n2026-07-01T00:00:00Z,1\n1700000000,2\n2026-07-01T00:02:00Z,3\n"
            "1700000000.5,4\n").encode()
    r = _upload(client, world.h_oa_a, meter_a[0]["id"], csv_)
    assert r.status_code == 422
    errs = r.json()["detail"]
    assert [e["row"] for e in errs] == [3, 5]
    assert "timezone" in errs[0]["error"]
    assert _count(db_session, meter_a[0]["id"]) == 0


def test_readme_json_ingest_example_parses_with_ingest_body():
    import json
    readme = (Path(__file__).resolve().parents[2] / "README.md").read_text(encoding="utf-8")
    sec = readme.split("## 電表資料上傳 API", 1)[1]
    block = re.search(r"```http\n(.*?)```", sec, re.S).group(1)
    payload = block.split("\n\n", 1)[1].strip()
    body = schemas.IngestBody.model_validate(json.loads(payload))
    assert body.readings[0].ts == datetime(2026, 7, 1, 0, 0, tzinfo=UTC)
    assert "Unix" in sec and "epoch" in sec          # README states epoch numbers are rejected


# ---------------------------------------------------------------------------------------------
# R5 P3: admin bootstrap must keep the password off the command line
# ---------------------------------------------------------------------------------------------
import io
import sys

from sqlalchemy.orm import Session as _Session

LONG_PW = "a-very-long-password"


@pytest.fixture()
def cli_main(engine, db_session, monkeypatch):
    from app import cli
    monkeypatch.setattr(cli, "get_engine", lambda: engine)
    return cli.main


def _login_ok(client, email, pw):
    return client.post("/api/v1/auth/login", data={"username": email, "password": pw}).status_code == 200


def test_cli_password_stdin_creates_admin(cli_main, client, monkeypatch):
    monkeypatch.setattr(sys, "stdin", io.StringIO(LONG_PW + "\n"))
    assert cli_main(["create-admin", "--email", "s@x.test", "--password-stdin"]) == 0
    assert _login_ok(client, "s@x.test", LONG_PW)          # exactly one trailing newline stripped


def test_cli_password_stdin_keeps_other_whitespace(cli_main, client, monkeypatch):
    monkeypatch.setattr(sys, "stdin", io.StringIO(LONG_PW + " \n\n"))
    assert cli_main(["create-admin", "--email", "w@x.test", "--password-stdin"]) == 0
    assert _login_ok(client, "w@x.test", LONG_PW + " \n")


def test_cli_password_stdin_short_password_rejected(cli_main, db_session, monkeypatch, capsys):
    monkeypatch.setattr(sys, "stdin", io.StringIO("short\n"))
    assert cli_main(["create-admin", "--email", "t@x.test", "--password-stdin"]) != 0
    assert "error" in capsys.readouterr().err
    assert db_session.query(models.User).filter_by(email="t@x.test").count() == 0


def test_cli_password_flag_is_deprecated_and_warns(cli_main, client, capsys):
    assert cli_main(["create-admin", "--email", "d@x.test", "--password", LONG_PW]) == 0
    err = capsys.readouterr().err
    assert "deprecated" in err.lower() and "--password-stdin" in err
    assert LONG_PW not in err
    assert _login_ok(client, "d@x.test", LONG_PW)


def test_cli_password_and_password_stdin_are_mutually_exclusive(cli_main):
    with pytest.raises(SystemExit) as ei:
        cli_main(["create-admin", "--email", "m@x.test", "--password", LONG_PW, "--password-stdin"])
    assert ei.value.code == 2


def test_cli_prompt_asks_twice_and_creates(cli_main, client, monkeypatch):
    import getpass
    answers = iter([LONG_PW, LONG_PW])
    calls = []
    monkeypatch.setattr(getpass, "getpass", lambda prompt="": calls.append(prompt) or next(answers))
    assert cli_main(["create-admin", "--email", "p@x.test"]) == 0
    assert len(calls) == 2
    assert _login_ok(client, "p@x.test", LONG_PW)


def test_cli_prompt_mismatch_fails(cli_main, db_session, monkeypatch, capsys):
    import getpass
    answers = iter([LONG_PW, LONG_PW + "x"])
    monkeypatch.setattr(getpass, "getpass", lambda prompt="": next(answers))
    assert cli_main(["create-admin", "--email", "q@x.test"]) != 0
    assert "error" in capsys.readouterr().err
    assert db_session.query(models.User).filter_by(email="q@x.test").count() == 0


def test_readme_admin_setup_has_no_password_on_command_line():
    readme = (Path(__file__).resolve().parents[2] / "README.md").read_text(encoding="utf-8")
    assert "create-admin" in readme and "--password-stdin" in readme
    assert not re.search(r"--password[ =]\S", readme)          # no `--password VALUE` example
    for m in re.finditer(r"""(?:--password[ =]|ADMIN_PASSWORD=)(['"])(.+?)\1""", readme):
        assert len(m.group(2)) >= 10, m.group(0)                     # any quoted example is long enough
    assert re.search(r"(至少|>=|≥)\s*10", readme)                    # minimum length is stated
