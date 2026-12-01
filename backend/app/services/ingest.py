"""Validated, idempotent storage of readings (shared by the ingest API and CSV import)."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Sequence

from sqlalchemy import column, func, insert, select, values
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app import models
from app.schemas import ReadingIn

REGISTERS = ("energy_kwh_total", "kvarh_total")
_TOL = 1e-9
_CHUNK = 500   # timestamps per lookup query (keeps bound parameters and statement size small)


class IngestRejected(Exception):
    """Batch refused; ``errors`` is a list of {"index": int, "error": str} (0-based item index)."""

    def __init__(self, errors: list[dict]):
        super().__init__(f"{len(errors)} invalid item(s)")
        self.errors = errors


def _utc(ts: datetime) -> datetime:
    return ts.astimezone(timezone.utc)


def _neighbour_ts(db: Session, meter_id: int, col, times: list[datetime]) -> set[datetime]:
    """Nearest stored (col IS NOT NULL) timestamp before and after each of ``times``: one query.

    Correlated max/min subqueries on the partial index (meter_id, ts) WHERE col IS NOT NULL.
    """
    R = models.Reading
    if db.get_bind().dialect.name == "sqlite":
        # SQLite has no "VALUES ... AS v(t)"; json_each yields one row per element. Timestamps are
        # stored as 'YYYY-MM-DD HH:MM:SS.ffffff' text, so pass them in exactly that form.
        v = func.json_each(json.dumps([t.strftime("%Y-%m-%d %H:%M:%S.%f") for t in times])
                           ).table_valued("value", name="v")
        tcol = v.c.value
    else:
        v = values(column("t", models.UTCDateTime), name="v").data([(t,) for t in times])
        tcol = v.c.t
    prev_q = select(func.max(R.ts)).where(R.meter_id == meter_id, col.is_not(None), R.ts < tcol)
    next_q = select(func.min(R.ts)).where(R.meter_id == meter_id, col.is_not(None), R.ts > tcol)
    found: set[datetime] = set()
    for prev_ts, next_ts in db.execute(select(prev_q.scalar_subquery(), next_q.scalar_subquery())
                                       .select_from(v)):
        found.update(t for t in (prev_ts, next_ts) if t is not None)
    return found


def _register_errors(db: Session, meter_id: int, fresh: list[tuple[int, ReadingIn]]) -> list[dict]:
    """Cumulative registers must not decrease along time (vs stored readings and inside the batch)."""
    if not fresh:
        return []
    R = models.Reading
    errors: dict[int, str] = {}
    for field in REGISTERS:
        col = getattr(R, field)
        if not any(getattr(r, field) is not None for _, r in fresh):
            continue
        points: list[tuple[datetime, float, int | None]] = []   # (ts, value, item index or None)
        # Only the stored readings adjacent (in time) to an incoming one can matter. Find the nearest
        # stored neighbour on each side of every incoming point in batches (2 queries per chunk).
        times = sorted({_utc(r.ts) for _, r in fresh if getattr(r, field) is not None})
        neighbours: set[datetime] = set()
        for i in range(0, len(times), _CHUNK):
            neighbours.update(_neighbour_ts(db, meter_id, col, times[i:i + _CHUNK]))
        neighbour_list = sorted(neighbours)
        for i in range(0, len(neighbour_list), _CHUNK):
            for ts, val in db.execute(select(R.ts, col).where(
                    R.meter_id == meter_id, col.is_not(None), R.ts.in_(neighbour_list[i:i + _CHUNK]))):
                points.append((ts, val, None))
        for idx, r in fresh:
            v = getattr(r, field)
            if v is not None:
                points.append((_utc(r.ts), v, idx))
        points.sort(key=lambda p: p[0])
        last_val, last_idx = None, None
        for _ts, val, idx in points:
            if last_val is not None and val < last_val - _TOL:
                if idx is not None:       # this new item is below an earlier reading
                    msg = f"{field} {val} is lower than the earlier value {last_val}"
                    culprit = idx
                else:                     # an earlier new item is above a later stored reading
                    msg = f"{field} {last_val} is higher than the later stored value {val}"
                    culprit = last_idx
                if culprit is not None and culprit not in errors:
                    errors[culprit] = msg
                if idx is not None:
                    continue  # keep comparing later items against the last good value
            last_val, last_idx = val, idx
    return [{"index": i, "error": e} for i, e in sorted(errors.items())]


def store_readings(db: Session, meter: models.Meter, items: Sequence[ReadingIn], source: str,
                   user_id: int | None = None) -> dict:
    """Insert new readings; duplicates (same meter+ts) are skipped and counted."""
    for attempt in (1, 2):
        try:
            return _store_once(db, meter, items, source, user_id)
        except IntegrityError:   # concurrent insert of the same ts: recompute duplicates once
            db.rollback()
            if attempt == 2:
                raise
    raise AssertionError("unreachable")


def lock_meter(db: Session, meter_id: int) -> None:
    """Serialise writers per meter: hold the meter row lock until commit/rollback.

    The cumulative-register check reads existing readings, so two concurrent batches
    could otherwise each validate against the same committed data and together break
    monotonicity. SELECT ... FOR UPDATE is a no-op on SQLite, so there we take the database
    write lock up front (BEGIN IMMEDIATE) so validation and insert are one serialised unit.
    """
    if db.get_bind().dialect.name == "sqlite":
        raw = db.connection().connection.dbapi_connection
        if not raw.in_transaction:
            db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    db.execute(select(models.Meter.id).where(models.Meter.id == meter_id).with_for_update())


_lock_meter = lock_meter    # backwards-compatible alias


def _store_once(db, meter, items, source, user_id) -> dict:
    lock_meter(db, meter.id)
    received = len(items)
    seen: set[datetime] = set()
    fresh: list[tuple[int, ReadingIn]] = []
    for idx, r in enumerate(items):
        key = _utc(r.ts)
        if key in seen:
            continue
        seen.add(key)
        fresh.append((idx, r))
    existing: set[datetime] = set()    # exact-timestamp lookup: cost follows the batch, not the history
    wanted = list(seen)
    for i in range(0, len(wanted), 500):
        existing.update(_utc(t) for t in db.scalars(select(models.Reading.ts).where(
            models.Reading.meter_id == meter.id, models.Reading.ts.in_(wanted[i:i + 500]))))
    fresh = [(i, r) for i, r in fresh if _utc(r.ts) not in existing]

    errors = _register_errors(db, meter.id, fresh)
    if errors:
        raise IngestRejected(errors)

    now = datetime.now(timezone.utc)
    if fresh:
        db.execute(insert(models.Reading), [
            {"meter_id": meter.id, "ts": _utc(r.ts), "power_kw": r.power_kw,
             "energy_kwh_total": r.energy_kwh_total, "kvarh_total": r.kvarh_total,
             "source": source, "received_at": now} for _, r in fresh])
    inserted = len(fresh)
    db.add(models.IngestBatch(meter_id=meter.id, source=source, user_id=user_id, received=received,
                              inserted=inserted, duplicates=received - inserted))
    db.commit()
    return {"received": received, "inserted": inserted, "duplicates": received - inserted}
