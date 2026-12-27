# 測試結果

日期：2026-12-02　Python 3.12.16（code review R7 P1 處理後）

## PostgreSQL 17.12（TEST_DATABASE_URL=postgresql+psycopg://postgres@127.0.0.1:5432/ems_test）
```
305 passed, 3 skipped
```

## SQLite（未設定 TEST_DATABASE_URL）
```
306 passed, 2 skipped
```
略過的 1 項是 `test_store_readings_waits_for_meter_row_lock`（需 Postgres 的列鎖，SQLite 的 `FOR UPDATE` 為 no-op）。

R1 新增測試：`backend/tests/test_review_r1.py`（15 項）。前端無自動測試（僅 `node --check`）。

R2 新增測試：`backend/tests/test_review_r2.py`（9 項）。前端與 nginx 設定無自動測試（僅 `node --check`；nginx 設定未實際載入驗證）。

R3 新增測試：`backend/tests/test_review_r3.py`（8 個測試函式、11 個案例含參數化；修正前 8 個案例失敗）。前端變更僅 `node --check`。

R4 新增測試：`backend/tests/test_review_r4.py`（19 個案例；修正前 16 個失敗，其餘為上限邊界與 9999 年已被未來時間檢查擋下的案例）。SQLite 略過 1 項（Postgres 列鎖測試）；Postgres 略過 2 項（SQLite 專屬的並行寫入與查詢計畫測試）。前端另以 node 腳本驗證不會 append(null)，並執行 `node --check`。

R5 P1 新增測試：`backend/tests/test_review_r5.py`（兩段式夏／非夏參數化共 6 個案例；修正前 3 個失敗）。既有測試未修改。

R5 P2（批次查詢暫存器＋CSV 列數上限）新增測試：`backend/tests/test_review_r5.py`（14 個案例；修正前 7 個失敗：分批邊界、查詢數上限 ×3、`MAX_CSV_ROWS` 設定、超過上限回 413、parse_csv 超過即停止；其餘為與舊行為一致的正確性回歸測試）。既有測試未修改。

50,000 列（含兩個暫存器）匯入已有歷史資料的電表（`test_import_50000_rows_with_history_is_fast`，含 CSV 解析、驗證與寫入，經 API）實測：SQLite 2.92 秒；PostgreSQL 17 6.71 秒（nginx 逾時為 60 秒）。

R5 P2（明確時區／拒收 epoch）新增測試：`backend/tests/test_review_r5.py`（27 個案例，含參數化；修正前 16 個失敗）：ReadingIn 拒收 JSON 整數／浮點／布林／數字字串／無時區字串／空字串，接受 `Z`、`+08:00`；JSON API 與 CSV（含列號）皆驗證且不寫入；README 的 JSON 範例以 `IngestBody` 解析。既有測試未修改。

R5 P3（管理員密碼不上命令列）新增測試：`backend/tests/test_review_r5.py`（8 個案例；修正前 7 個失敗，互斥測試因 argparse 縮寫比對在修正前亦以退出碼 2 通過）：`--password-stdin` 建立管理員／只去掉一個結尾換行／短密碼拒絕、`--password` 棄用警告、兩旗標互斥、提示輸入兩次與不一致失敗、README 無 `--password 值` 範例且所列範例密碼 ≥ 10 字元。既有測試未修改。

R5 合計新增 49 個案例（P2 批次 14、P2 時區 27、P3 8）。

R6 P2（`is_demo` 鎖定）新增測試：`backend/tests/test_review_r6.py`（6 個案例；修正前 3 個失敗：兩個方向有讀數時 PATCH 應回 409 且同請求其他欄位不套用、組織範疇二不變；其餘為無讀數可翻轉／同值允許的正確性回歸）。既有測試未修改。

R6 P2（據點 summary 分離模擬電表）新增測試：`backend/tests/test_review_r6.py`（4 個案例；修正前 4 個全失敗：真實＋模擬混合、模擬電表缺口不影響真實尖峰、僅模擬、僅真實）。既有測試未修改。

R6 P2（重複電價版本識別）新增測試：`backend/tests/test_review_r6.py`（9 個案例；修正前 7 個失敗：重複版本拒收、strip 後重複、空白版本 ×2、繞過檢查的帳單不得覆寫、帳單 API 422、啟動快速失敗；其餘為既有行為的回歸：相異版本逐日分段計費、隨附電價檔版本唯一）。既有測試未修改。

R6 P3（超約說明文字）新增測試：`backend/tests/test_review_r6.py`（2 個案例；修正前 2 個皆失敗：兩段式說明含新文字且同一測試驗證夏月尖峰門檻不含、週六半尖峰／離峰門檻含非夏月契約；三段式不得出現兩段式規則）。既有測試未修改。

R7 P1（變更 `is_demo` 前先鎖電表）新增測試：`backend/tests/test_review_r7.py`（3 個測試函式；修正前各後端 2 個失敗：PATCH 未呼叫電表鎖［兩後端］、SQLite 未於讀數檢查前取得 BEGIN IMMEDIATE、PostgreSQL 首次上傳進行中 PATCH 未等待鎖而回 200 而非 409；各後端另有 1 項因方言不同而略過）。既有測試未修改。
