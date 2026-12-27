"""Database access for calculation services."""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Iterator

from sqlalchemy import select
from sqlalchemy.orm import Session

from app import models
from app.config import get_settings
from app.services.energy import Sample


def load_samples(db: Session, meter_id: int, start: datetime, end: datetime) -> list[Sample]:
    """Readings covering [start, end] plus one max-gap margin on each side (bounding samples)."""
    pad = timedelta(minutes=get_settings().max_gap_minutes)
    R = models.Reading
    rows = db.execute(
        select(R.ts, R.power_kw, R.energy_kwh_total, R.kvarh_total)
        .where(R.meter_id == meter_id, R.ts >= start - pad, R.ts <= end + pad)
        .order_by(R.ts))
    return [Sample(ts, p, e, k) for ts, p, e, k in rows]


SAMPLE_BATCH = 5000


def iter_samples(db: Session, meter_id: int, start: datetime, end: datetime,
                 batch_size: int = SAMPLE_BATCH) -> Iterator[Sample]:
    """Same samples as ``load_samples``, streamed in ts order with keyset paging.

    Each batch asks for ``ts > last_ts`` (never OFFSET), so concurrent ingest cannot cause
    skipped or repeated points, and (meter_id, ts) uniqueness makes batch edges exact.
    Consumers pair consecutive samples, so the previous point across a batch boundary is
    preserved simply by the stream being continuous. Memory is O(batch_size).
    Single-use: do not iterate twice (call again instead).
    """
    pad = timedelta(minutes=get_settings().max_gap_minutes)
    R = models.Reading
    lo, hi = start - pad, end + pad
    last_ts = None
    while True:
        cond = [R.meter_id == meter_id, R.ts <= hi,
                R.ts >= lo if last_ts is None else R.ts > last_ts]
        rows = db.execute(
            select(R.ts, R.power_kw, R.energy_kwh_total, R.kvarh_total)
            .where(*cond).order_by(R.ts).limit(batch_size)).all()
        for ts, p, e, k in rows:
            yield Sample(ts, p, e, k)
        if len(rows) < batch_size:
            return
        last_ts = rows[-1][0]
