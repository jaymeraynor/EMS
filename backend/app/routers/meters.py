from typing import Optional

from fastapi import APIRouter, HTTPException, Query

from sqlalchemy import exists, select

from app import models, schemas, security
from app.deps import DB, CurrentUser, MeterOfUser, WritableMeter, WriterUser, get_site_for
from app.services.ingest import lock_meter

router = APIRouter(tags=["meters"])


@router.post("/meters", response_model=schemas.MeterCreated, status_code=201)
def create_meter(body: schemas.MeterCreate, db: DB, user: WriterUser):
    get_site_for(db, user, body.site_id)
    key = security.generate_api_key()
    data = body.model_dump(exclude={"site_id"})
    meter = models.Meter(site_id=body.site_id, api_key_hash=security.hash_api_key(key),
                         api_key_prefix=key[:8], **data)
    db.add(meter)
    db.commit()
    # the plaintext key is returned here and nowhere else
    return schemas.MeterCreated(**schemas.MeterOut.model_validate(meter).model_dump(), api_key=key)


@router.get("/meters", response_model=list[schemas.MeterOut])
def list_meters(db: DB, user: CurrentUser, site_id: Optional[int] = Query(default=None)):
    q = select(models.Meter).join(models.Site).order_by(models.Meter.id)
    if user.role != "admin":
        q = q.where(models.Site.org_id == user.org_id)
    if site_id is not None:
        q = q.where(models.Meter.site_id == site_id)
    return db.scalars(q).all()


@router.get("/meters/{meter_id}", response_model=schemas.MeterOut)
def get_meter(meter: MeterOfUser):
    return meter


@router.patch("/meters/{meter_id}", response_model=schemas.MeterOut)
def update_meter(body: schemas.MeterUpdate, meter: WritableMeter, db: DB):
    # Simulated/real provenance lives on the meter only (readings carry no flag), so it must not
    # change once any reading exists, in either direction. Checked before anything is applied.
    # Take the ingestion meter lock first (SQLite: BEGIN IMMEDIATE, Postgres: FOR UPDATE) so an
    # in-flight first upload commits before we look, then re-read the meter so the comparison
    # uses the committed value. The lock is held until the commit below. The dependency only
    # SELECTed (pysqlite opens no transaction for reads), so the write lock can be taken here.
    if body.is_demo is not None:
        lock_meter(db, meter.id)
        db.refresh(meter)
    if (body.is_demo is not None and body.is_demo != meter.is_demo
            and db.scalar(select(exists().where(models.Reading.meter_id == meter.id)))):
        raise HTTPException(409, "電表已有讀數，不可變更模擬/真實標記；請另建新電表")
    for field in body.model_fields_set:
        value = getattr(body, field)
        if value is None and field != "industry_adjustment_coef" and field != "taipower_account_no":
            continue  # other columns are NOT NULL; ignore explicit nulls
        setattr(meter, field, value)
    db.commit()
    return meter


@router.post("/meters/{meter_id}/rotate-key")
def rotate_key(meter: WritableMeter, db: DB):
    key = security.generate_api_key()
    meter.api_key_hash = security.hash_api_key(key)
    meter.api_key_prefix = key[:8]
    db.commit()
    return {"id": meter.id, "api_key": key, "api_key_prefix": key[:8]}
